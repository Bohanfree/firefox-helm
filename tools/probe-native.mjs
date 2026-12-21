import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FrameDecoder, encodeFrame } from "../host/native.mjs";
import { VERSION, postResult } from "../extension/shared.mjs";

export function isolatedTemp(prefix) {
  const parent = realpathSync(tmpdir());
  const directory = mkdtempSync(join(parent, prefix));
  return { directory, cleanup() {
    const name = relative(parent, realpathSync(directory));
    if (!name.startsWith(prefix) || isAbsolute(name) || /[\\/]/.test(name)) throw new Error("Unsafe temporary path");
    rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  } };
}

export async function probeNative(launcher) {
  const temp = isolatedTemp("firefox-agent-probe-");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "path"));
  Object.assign(env, { USERPROFILE: temp.directory, HOME: temp.directory, Path: "" });
  const windows = launcher.toLowerCase().endsWith(".cmd");
  const posixShell = launcher.toLowerCase().endsWith(".sh");
  const child = windows
    ? spawn(process.env.ComSpec, ["/d", "/s", "/c", `""${launcher}""`], { env, windowsHide: true, windowsVerbatimArguments: true })
    : posixShell
      ? spawn(launcher, [], { env: { ...env, PATH: "" }, windowsHide: true })
      : spawn(process.execPath, [launcher], { env, windowsHide: true });
  const exit = once(child, "close");
  child.stderr.resume();
  const ready = Promise.withResolvers ? Promise.withResolvers() : (() => {
    let resolve, reject;
    const promise = new Promise((pass, fail) => { resolve = pass; reject = fail; });
    return { promise, resolve, reject };
  })();
  let assembled = [];
  const decoder = new FrameDecoder((message) => {
    if (message.kind === "pong") ready.resolve();
    if (message.kind === "request") {
      assembled.push(message.part);
      if (!message.end) return;
      const request = JSON.parse(assembled.join(""));
      assembled = [];
      postResult({ postMessage: (part) => child.stdin.write(encodeFrame(part)) },
        { kind: "result", id: message.id, ok: true, result: { method: request.method, text: request.params.text } });
    }
  });
  child.stdout.on("data", (chunk) => { try { decoder.push(chunk); } catch { ready.reject(new Error("Host stdout was not a valid Native Messaging stream")); } });
  child.stdin.on("error", () => ready.reject(new Error("Could not write Native Messaging input")));
  const timer = setTimeout(() => ready.reject(new Error("Native Host did not answer a framed ping")), 8000);
  try {
    child.stdin.write(encodeFrame({ kind: "ping" }));
    await Promise.race([ready.promise, exit.then(() => { throw new Error("Native Host exited before ping completed"); })]);
    const info = JSON.parse(readFileSync(join(temp.directory, ".firefox-agent-bridge", "bridge.json"), "utf8"));
    assert.equal(/^[a-f\d]{64}$/.test(info.token), true);
    const root = `http://127.0.0.1:${info.port}`;
    const headers = { Authorization: `Bearer ${info.token}` };
    const health = await fetch(`${root}/health`, { headers, signal: AbortSignal.timeout(5000) });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, bridgeVersion: VERSION, port: info.port, pid: info.pid });
    assert.equal((await fetch(`${root}/health`, { headers: { ...headers, Origin: "null" }, signal: AbortSignal.timeout(5000) })).status, 403);
    const text = "跨机🧪".repeat(170_001);
    const result = await fetch(`${root}/rpc`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(5000), body: JSON.stringify({ method: "status", params: { text } }) });
    const reply = await result.json();
    assert.equal(reply.ok && reply.result.method === "status" && reply.result.text === text, true, "Native Unicode round trip failed");
    child.stdin.end();
    const exitResult = await Promise.race([
      exit,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Native Host did not exit after stdin EOF")), 5000).unref())
    ]);
    assert.deepEqual(exitResult, [0, null]);
    decoder.end();
    return { port: info.port, bridgeVersion: info.bridgeVersion, nativeExit: 0 };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      await Promise.race([exit, new Promise((resolve) => setTimeout(resolve, 2000))]).catch(() => {});
      if (child.exitCode === null && child.signalCode === null) { try { child.kill("SIGKILL"); } catch {} }
    }
    temp.cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const launcher = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL("../host/main.mjs", import.meta.url));
  console.log(await probeNative(launcher));
}
