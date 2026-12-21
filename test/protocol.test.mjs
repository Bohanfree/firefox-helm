import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, request } from "node:http";
import { fileURLToPath } from "node:url";
import { FrameDecoder, encodeFrame, nativePeer } from "../host/native.mjs";
import { startHttp } from "../host/http.mjs";
import { MAX_BODY, safeUrl, postResult } from "../extension/shared.mjs";
import { probeNative } from "../tools/probe-native.mjs";

test("Native framing handles split headers, Unicode, and coalesced frames", () => {
  const expected = [{ text: "测试🧪" }, { text: "مرحبا" }, null];
  const data = Buffer.concat(expected.map((item) => encodeFrame(item)));
  const read = [];
  const decoder = new FrameDecoder((message) => read.push(message));
  for (let offset = 0; offset < data.length; offset += 3) decoder.push(data.subarray(offset, offset + 3));
  decoder.end();
  assert.deepEqual(read, expected);
  assert.equal(data.readUInt32LE(), Buffer.byteLength(JSON.stringify(expected[0])));
});

test("Native framing rejects bad lengths, malformed UTF-8, and truncated streams", () => {
  assert.throws(() => new FrameDecoder(() => {}).push(Buffer.alloc(4)), /length/);
  assert.throws(() => new FrameDecoder(() => {}, 16).push(Buffer.from([17, 0, 0, 0])), /length/);
  assert.throws(() => new FrameDecoder(() => {}).push(Buffer.from([3, 0, 0, 0, 34, 255, 34])), /UTF-8/i);
  const truncated = new FrameDecoder(() => {});
  truncated.push(Buffer.from([10, 0, 0, 0, 3]));
  assert.throws(() => truncated.end(), /Truncated/);
  assert.throws(() => encodeFrame({ data: "x".repeat(1024 * 1024) }), /size/);
});

test("Native peer chunks large requests, correlates replies, and releases pending calls on disconnect", async () => {
  const messages = [];
  const frame = new FrameDecoder((message) => messages.push(message));
  const peer = nativePeer({ write: (data) => frame.push(data) });
  const text = "中🖋".repeat(138_928);
  const pending = peer.dispatch("page.type", { text });
  const last = messages.at(-1);
  assert.ok(messages.length > 3);
  assert.equal(last.end, true);
  assert.deepEqual(JSON.parse(messages.map((message) => message.part).join("")), { method: "page.type", params: { text } });
  peer.receive({ kind: "result", id: last.id, ok: false, pausedByUser: true, error: "locked" });
  assert.deepEqual(await pending, { ok: false, pausedByUser: true, error: "locked" });
  const disconnected = peer.dispatch("status", {});
  peer.close();
  assert.equal((await disconnected).ok, false);
});

test("Unicode result parts round-trip, interleave and retain single-frame compatibility", async () => {
  const peer = nativePeer({ write() {} });
  const first = peer.dispatch("page.scan", {}), second = peer.dispatch("status", {});
  const result = "测试🧪".repeat(90_000);
  const messages = [];
  const link = { postMessage(message) { messages.push(message); } };
  postResult(link, { kind: "result", id: 1, ok: true, result });
  postResult(link, { kind: "result", id: 2, ok: true, result: 2 });
  assert.equal(messages.at(-1).kind, "result");
  peer.receive(messages.pop());
  assert.equal((await second).result, 2);
  assert.ok(messages.length > 1 && messages.at(-1).end);
  for (const message of messages) {
    assert.equal(message.kind, "result_part");
    new FrameDecoder(peer.receive).push(encodeFrame(message));
  }
  assert.equal((await first).result, result);
});

test("oversized, mismatched and expired native parts cannot complete pending calls", async () => {
  const peer = nativePeer({ write() {} }, { timeoutMs: 40, maxResultBytes: 64 });
  const send = (id, part, end) => peer.receive({ kind: "result_part", id, part, end });
  const oversized = peer.dispatch("status", {});
  send(1, "中".repeat(22), false);
  assert.match((await oversized).error, /oversized/);
  const mismatch = peer.dispatch("status", {});
  send(2, JSON.stringify({ kind: "result", id: 3, ok: true }), true);
  assert.equal((await mismatch).ok, false);
  const incomplete = peer.dispatch("status", {});
  send(3, "{", false);
  await assert.rejects(incomplete, /timed out/);
  send(3, "}", true);
  peer.close();
});

test("loopback endpoint authenticates health and RPC, rejects Origin and forged Host", async (t) => {
  let dispatched = 0;
  const { server, info } = await startHttp({ preferredPort: 0, dispatch: (method, params) => { dispatched++; return { ok: true, result: { method, params } }; } });
  t.after(() => { server.close(); server.closeAllConnections?.(); });
  const base = `http://127.0.0.1:${info.port}`;
  const auth = { Authorization: `Bearer ${info.token}` };
  assert.equal((await fetch(`${base}/health`)).status, 401);
  assert.equal((await fetch(`${base}/health`, { headers: auth })).status, 200);
  for (const origin of ["", "null", "https://example.com"]) {
    assert.equal((await fetch(`${base}/health`, { headers: { ...auth, Origin: origin } })).status, 403);
  }
  const forgedHost = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: info.port, path: "/health", headers: { ...auth, Host: `example.com:${info.port}` } }, (reply) => {
      reply.resume(); resolve(reply.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(forgedHost, 403);
  const rpc = (method, params) => fetch(`${base}/rpc`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ method, params }) });
  for (const url of ["firefox://extensions", "file:///C:/Windows/", "javascript:alert(0)", "data:text/plain,a", "about:blank#other", "https://user@example.com/"]) {
    assert.equal((await rpc("tab.open", { url })).status, 400);
    assert.equal((await rpc("page.navigate", { url })).status, 400);
  }
  assert.equal(dispatched, 0);
  assert.equal((await rpc("tab.open", { url: "about:blank" })).status, 200);
  assert.equal((await rpc("page.navigate", { url: "https://example.com" })).status, 200);
  assert.equal((await rpc("tab.open", { url: "http://example.com" })).status, 200);
  assert.equal((await rpc("status", [])).status, 400);
  assert.equal(dispatched, 3);
  assert.throws(() => safeUrl("vbscript:1"), /HTTP/);
});

test("body limits reject declared length and chunked oversize, and an occupied port falls back", async (t) => {
  assert.equal(MAX_BODY, 16 * 1024 * 1024);
  const busy = createServer();
  await new Promise((resolve) => busy.listen(0, "127.0.0.1", resolve));
  t.after(() => busy.close());
  const { server, info } = await startHttp({ preferredPort: busy.address().port, maxBody: 64, dispatch: () => assert.fail("oversize dispatch") });
  t.after(() => { server.close(); server.closeAllConnections?.(); });
  assert.notEqual(info.port, busy.address().port);
  const result = await fetch(`http://127.0.0.1:${info.port}/rpc`, { method: "POST", body: "a".repeat(65),
    headers: { Authorization: `Bearer ${info.token}`, "Content-Type": "application/json" } });
  assert.equal(result.status, 413);
  const chunked = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: info.port, method: "POST", path: "/rpc", headers: {
      Authorization: `Bearer ${info.token}`, "Content-Type": "application/json",
    } }, (response) => { response.resume(); resolve(response.statusCode); });
    req.on("error", reject);
    req.write("a".repeat(37));
    req.end("b".repeat(32));
  });
  assert.equal(chunked, 413);
});

test("Native Host subprocess serves authenticated health and round-trips a large Unicode RPC", { timeout: 20_000 }, async () => {
  const result = await probeNative(fileURLToPath(new URL("../host/main.mjs", import.meta.url)));
  assert.equal(result.nativeExit, 0);
});
