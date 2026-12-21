import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { DEFAULT_PORT, MAX_BODY, VERSION, safeUrl } from "../extension/shared.mjs";

const HOST = "127.0.0.1";

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(port, HOST, () => {
      server.off("error", onError);
      resolve(server.address().port);
    });
  });
}

export async function startHttp({ dispatch, preferredPort = DEFAULT_PORT, maxBody = MAX_BODY } = {}) {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const server = createServer({ requestTimeout: 20_000, headersTimeout: 10_000 }, (request, response) => {
    const reply = (status, value, close = false) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff", ...(close ? { Connection: "close" } : {}),
      });
      response.end(JSON.stringify(value));
    };
    const reject = (status, error) => { request.resume(); reply(status, { ok: false, error }, true); };
    const countHeader = (name) => request.rawHeaders.filter((part, index) => index % 2 === 0 && part.toLowerCase() === name).length;
    const port = server.address()?.port;
    const host = request.headers.host?.toLowerCase();
    if (request.socket.remoteAddress !== HOST || countHeader("host") !== 1 ||
        ![`${HOST}:${port}`, `localhost:${port}`].includes(host) || countHeader("origin")) {
      reject(403, "Loopback Host required; Origin is forbidden");
      return;
    }
    const auth = Buffer.from(request.headers.authorization || "");
    if (countHeader("authorization") !== 1 || auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      reject(401, "Unauthorized");
      return;
    }
    if (request.url === "/health" && request.method === "GET") {
      reply(200, { ok: true, bridgeVersion: VERSION, port, pid: process.pid });
      return;
    }
    if (request.url !== "/rpc" || request.method !== "POST") {
      reject(404, "Unknown endpoint");
      return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) {
      reject(415, "Expected application/json");
      return;
    }
    if (Number(request.headers["content-length"]) > maxBody) {
      reject(413, "Request body exceeds size limit");
      return;
    }
    let size = 0;
    let chunks = [];
    request.on("error", () => { chunks = null; });
    request.on("data", (chunk) => {
      if (!chunks) return;
      size += chunk.length;
      if (size > maxBody) {
        chunks = null;
        reject(413, "Request body exceeds size limit");
      } else chunks.push(chunk);
    });
    request.on("end", async () => {
      if (!chunks) return;
      let method, params;
      try {
        const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        ({ method, params = {} } = data);
        if (typeof method !== "string" || !/^[a-zA-Z]+(?:\.[a-zA-Z]+)?$/.test(method) ||
            !params || typeof params !== "object" || Array.isArray(params)) throw new Error();
      } catch { reject(400, "Invalid JSON-RPC request"); return; }
      if (["tab.open", "page.navigate"].includes(method)) {
        try { params.url = safeUrl(method === "tab.open" && params.url === undefined ? "about:blank" : params.url); }
        catch (error) { reject(400, error.message); return; }
      }
      try { reply(200, await dispatch(method, params)); }
      catch { reply(503, { ok: false, error: "Firefox Native Messaging unavailable or timed out" }); }
    });
  });
  server.maxConnections = 32;
  let port;
  try { port = await listen(server, preferredPort); }
  catch (error) {
    if (!["EADDRINUSE", "EACCES"].includes(error.code)) throw error;
    port = await listen(server, 0);
  }
  return { server, info: { host: HOST, port, token, bridgeVersion: VERSION, pid: process.pid } };
}
