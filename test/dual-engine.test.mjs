import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startHttp } from "../host/http.mjs";
import { isolatedTemp } from "../tools/probe-native.mjs";

async function dual(context, { deployed = true, offline = false, disconnect = false, loadInfo, namedWorkspaces = false } = {}) {
  const temp = isolatedTemp("helm-dual-");
  context.after(temp.cleanup);
  const calls = [], secrets = [], connectionHeaders = [];
  for (const engine of ["zen", "firefox"]) {
    const { server, info } = await startHttp({ preferredPort: 0, dispatch: async (method, params) => {
      calls.push({ engine, method, params });
      if (disconnect && engine === "zen" && method === "status") server.close();
      if (method === "debug.console") return { ok: false, error: `oops ${info.token}` };
      if (method === "status") return { ok: true, result: { token: info.token, nested: { message: info.token }, defaultMode: engine === "zen" ? "workspace" : "group" } };
      if (method === "workspace.enter") {
        return { ok: true, result: { workspaceId: namedWorkspaces ? params.name : engine + "-id", ephemeral: true } };
      }
      if (method === "workspace.keep") return { ok: true, result: { kept: true } };
      if (method === "tab.open") return { ok: true, result: { tabId: 11, workspaceId: params.workspaceId, loadInfo } };
      if (method === "page.navigate") return { ok: true, result: { loadInfo } };
      if (method === "page.screenshot") return { ok: true, result: { format: "png", base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" } };
      return { ok: true, result: { ok: true } };
    } });
    server.prependListener("request", request => connectionHeaders.push(request.headers.connection));
    secrets.push(info.token);
    const folder = join(temp.directory, `.${engine}-agent-bridge`);
    mkdirSync(folder);
    writeFileSync(join(folder, "bridge.json"), JSON.stringify(info));
    if (engine === "firefox" && deployed) writeFileSync(join(folder, "zen-state.json"), JSON.stringify({ zenEnabled: true }));
    if (engine === "zen" && offline) await new Promise(resolve => server.close(resolve));
    else context.after(() => server.close());
  }
  const run = async (script, backend = "auto", flag = null) => {
    const path = join(temp.directory, "batch.js");
    writeFileSync(path, script);
    const runner = fileURLToPath(new URL("../skill/scripts/runner.mjs", import.meta.url));
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [runner, ...(flag ? [flag, script] : [path])], { windowsHide: true, timeout: 10000,
      env: { ...process.env, HOME: temp.directory, USERPROFILE: temp.directory, FIREFOX_HELM_BACKEND: backend } });
    for (const secret of secrets) assert.equal((stdout + stderr).includes(secret), false, "Leaked bridge credentials");
    return { output: JSON.parse(stdout), stderr };
  };
  return { run, calls, connectionHeaders };
}

test("runner supports both eval flags, sends Connection close, releases its lease and exits", async (context) => {
  const { run, calls, connectionHeaders } = await dual(context);
  assert.deepEqual(await run("return 42", "auto", "-e"), { output: 42, stderr: "" });
  assert.deepEqual(await run("await enterWorkspace('Kept', { autoClose: false }); return 43", "zen", "--eval"), { output: 43, stderr: "" });
  assert.deepEqual(calls.map(call => call.method), ["workspace.enter", "workspace.complete"]);
  assert.equal(calls[0].params.ephemeral, false);
  assert.equal(calls[1].params.keepWorkspace, true);
  assert.ok(connectionHeaders.length >= calls.length);
  assert.ok(connectionHeaders.every(value => value === "close"));
});

test("upload helper routes absolute paths to Zen and rejects extension or relative paths without sending upload", async (context) => {
  const { run, calls } = await dual(context);
  const path = process.platform === "win32" ? "C:\\fixtures\\document.txt" : "/fixtures/document.txt";
  const script = "return await uploadFiles('#file', [" + JSON.stringify(path) + "]).catch(error => ({ error: error.message }))";
  assert.deepEqual((await run(script, "zen")).output, { ok: true });
  assert.match((await run(script, "extension")).output.error, /WebExtensions/);
  const invalid = await run("return await uploadFiles('#file', ['relative']).catch(error => ({ error: error.message }))", "zen");
  assert.match(invalid.output.error, /absolute paths/);
  const actions = calls.filter(({ method }) => method === "page.uploadFiles");
  assert.equal(actions.length, 1);
  assert.deepEqual([actions[0].engine, actions[0].params.target, actions[0].params.files], ["zen", "#file", [path]]);
});

test("native navigation exposes readiness without losing loadInfo or reporting cancelled tabs as loaded", async context => {
  const loadInfo = { loaded: true, timedOut: false, readyState: "interactive", settledAfterInteractive: true };
  const { run } = await dual(context, { loadInfo });
  const script = `return [await openTab('https://example.test/', { waitLoad: true }), await navigate('https://example.test/next', { waitLoad: true })]`;
  const { output } = await run(script);
  for (const result of output) {
    assert.deepEqual(result.loadInfo, loadInfo);
    assert.equal(result.readyState, "interactive");
    assert.equal(result.settledAfterInteractive, true);
  }
  Object.assign(loadInfo, { loaded: false, cancelled: true });
  assert.ok((await run(script)).output.every(result => !result.loaded));
});

test("both engines receive waitUntil through all navigation helpers", async context => {
  const { run, calls } = await dual(context);
  for (const backend of ["zen", "extension"]) {
    calls.length = 0;
    await run(`
      await openTab('https://example.test/', { waitLoad: true, waitUntil: 'auto' })
      await navigate('https://example.test/next', { waitLoad: true, waitUntil: 'interactive' })
      await back({ waitLoad: true, waitUntil: 'complete' })
      await forward({ waitLoad: true, waitUntil: 'domcontentloaded' })
      await reload({ waitLoad: true, waitUntil: 'auto' })
      return await waitForLoad({ timeoutMs: 3000, waitUntil: 'complete' })`, backend);
    assert.deepEqual(calls.filter(call => call.params.waitUntil).map(call => [call.method, call.params.waitUntil]), [
      ["tab.open", "auto"], ["page.navigate", "interactive"], ["page.back", "complete"],
      ["page.forward", "domcontentloaded"], ["page.reload", "auto"], ["page.waitForLoad", "complete"],
    ]);
    assert.ok(calls.every(call => call.engine === (backend === "zen" ? "zen" : "firefox")));
  }
});

test("dual live endpoints prefer Zen, use native leases, redact credentials and validate PNG fallback", async context => {
  const { run, calls } = await dual(context);
  const { output, stderr } = await run(`
    const info = await readBridgeInfo()
    const native = await status()
    const tab = await openTab('https://example.test/', { mode: 'workspace' })
    await click('button', { trusted: true })
    const image = await screenshot(null, { format: 'jpeg' })
    await keepWorkspace()
    return [info, native, tab.mode, image.format, await debugConsole().catch(error => error.message)]`);
  assert.equal(stderr, "");
  assert.equal(output[0].engine, "zen-native");
  assert.equal(output[1].engine, "zen-native");
  assert.ok(!("token" in output[0]) && !("token" in output[1]));
  assert.deepEqual(output.slice(2), ["workspace", "png", "oops [redacted]"]);
  assert.ok(calls.every(call => call.engine === "zen" && !("mode" in call.params)));
  assert.equal(calls.find(call => call.method === "tab.open").params.workspaceId, "zen-id");
  assert.equal(calls.at(-1).method, "workspace.complete");
  assert.equal(calls.at(-1).params.keepWorkspace, true);
});

test("offline Zen falls back once with both diagnostics, workspace mapping and strict trusted rejection", async context => {
  const { run, calls } = await dual(context, { offline: true });
  const { output, stderr } = await run(`
    const info = await Promise.all([status(), readBridgeInfo(), status()])
    const workspace = await enterWorkspace({ mode: 'workspace' })
    const tab = await openTab('about:blank', { mode: 'workspace' })
    return [info, workspace.note, tab.note, await click('body', {trusted: true}).catch(error => error.message)]`);
  assert.ok(output[0].every(info => info.engine === "extension" && info.fallbackFromZen));
  assert.match(output[1], /extension/);
  assert.match(output[2], /extension/);
  assert.match(output[3], /debugger/);
  assert.equal(stderr.trim().split("\n").length, 1);
  assert.match(stderr, /install_(win|linux|mac)\.mjs --zen/);
  assert.ok(calls.every(call => call.engine === "firefox" && !call.params.mode && call.method !== "page.click"));
});

test("backend locks and setBackend override auto without false recovery warnings", async context => {
  const { run } = await dual(context);
  const { output, stderr } = await run(`
    const locked = await status()
    setBackend('zen')
    const native = await enterWorkspace('Agent', { mode: 'workspace' })
    await complete()
    setBackend('extension')
    return [locked, native.mode, (await status()).engine]`, "extension");
  assert.equal(output[0].engine, "extension");
  assert.ok(!output[0].fallbackFromZen);
  assert.deepEqual(output.slice(1), ["workspace", "extension"]);
  assert.equal(stderr, "");
});

test("a live Zen shutdown reroutes status without sending stale tab IDs or native input to Firefox", async context => {
  const { run, calls } = await dual(context, { disconnect: true });
  const { output, stderr } = await run(`
    await openTab('https://example.test/')
    const native = await status()
    const fallback = await status()
    const error = await click('button', { trusted: true }).catch(error => error.message)
    return [native.engine, fallback.engine, fallback.fallbackFromZen, error]`);
  assert.deepEqual(output.slice(0, 3), ["zen-native", "extension", true]);
  assert.match(output[3], /debugger/);
  assert.equal(stderr.trim().split("\n").length, 1);
  const fallbackCalls = calls.filter(call => call.engine === "firefox");
  assert.ok(fallbackCalls.every(call => call.params.tabId == null && call.params.leaseWorkspaceId == null && call.method !== "page.click"));
});

test("explicit Zen refuses offline endpoint; vanilla auto is quiet", async context => {
  const { run, calls } = await dual(context, { deployed: false, offline: true });
  const forced = await run("return { message: await status().catch(error => error.message) }", "zen");
  assert.match(forced.output.message, /Zen native bridge unavailable/);
  assert.equal(calls.length, 0);
  const { output, stderr } = await run("return await status()");
  assert.equal(output.engine, "extension");
  assert.ok(!output.fallbackFromZen);
  assert.equal(stderr, "");
});

test("runner drains 2 MB of stdout and stderr to pipes and exits zero", { timeout: 10000 }, async () => {
  const runner = fileURLToPath(new URL("../skill/scripts/runner.mjs", import.meta.url));
  const size = 2_100_000;
  const child = spawn(process.execPath, [runner, "-e", 'console.error("e".repeat(' + size + ')); return "x".repeat(' + size + ')'],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 8000 });
  const stdout = [], stderr = [];
  child.stdout.on("data", chunk => stdout.push(chunk));
  child.stderr.on("data", chunk => stderr.push(chunk));
  assert.deepEqual(await once(child, "close"), [0, null]);
  assert.equal(Buffer.concat(stdout).toString(), "x".repeat(size) + "\n");
  assert.equal(Buffer.concat(stderr).toString(), "e".repeat(size) + "\n");
});

test("runner scopes autoClose and keepWorkspace across concurrent workspaces and completion", async (t) => {
  const { run, calls } = await dual(t, { namedWorkspaces: true });
  const script = [
    'await Promise.all([enterWorkspace("auto", { autoClose: false }), enterWorkspace("temp")]);',
    'await enterWorkspace("manual"); await keepWorkspace();',
    'await enterWorkspace("complete-me", { autoClose: false }); await complete({ workspaceId: "complete-me" });',
    'await enterWorkspace("complete-me"); await enterWorkspace("final"); return true;',
  ].join("\n");
  for (const backend of ["zen", "extension"]) {
    calls.length = 0;
    assert.equal((await run(script, backend)).output, true);
    const releases = calls.filter(call => ["workspace.complete", "runner.release"].includes(call.method));
    assert.deepEqual([releases[0].params.workspaceId, releases[0].params.keepWorkspace], ["complete-me", true]);
    if (backend === "zen") {
      const flags = Object.fromEntries(releases.slice(1).map(call => [call.params.workspaceId, call.params.keepWorkspace]));
      assert.deepEqual(flags, { auto: true, manual: true, temp: false, "complete-me": false, final: false });
    } else {
      assert.equal(releases.length, 2);
      assert.deepEqual(releases[1].params.keepWorkspaceIds, ["auto", "manual"]);
    }
  }
});

test("runner releases explicit existing Zen tab leases in complete and auto-cleanup", async (t) => {
  const { run, calls } = await dual(t);
  assert.equal((await run([
    'await openTab("about:blank", { workspaceId: "existing-one" }); await complete();',
    'await openTab("about:blank", { workspaceId: "existing-two" }); return true;',
  ].join("\n"), "zen")).output, true);
  assert.deepEqual(calls.map(call => [call.method, call.params.workspaceId]), [
    ["tab.open", "existing-one"], ["workspace.complete", "existing-one"],
    ["tab.open", "existing-two"], ["workspace.complete", "existing-two"],
  ]);
  assert.ok(calls.every(call => call.params.clientId === calls[0].params.clientId));
});

test("self-check accepts the Zen 1.3.0 health and status versions", async (t) => {
  const temp = isolatedTemp("helm-self-check-");
  t.after(temp.cleanup);
  const methods = [];
  let closed = false;
  const server = createServer(async (request, response) => {
    response.setHeader("Connection", "close");
    if (request.url === "/health") {
      response.end(JSON.stringify({ ok: true, bridgeVersion: "1.3.0", port: server.address().port }));
      return;
    }
    const parts = [];
    for await (const part of request) parts.push(part);
    const { method } = JSON.parse(Buffer.concat(parts));
    methods.push(method);
    if (method === "workspace.complete") closed = true;
    const results = {
      status: { engine: "zen-native", bridgeVersion: "1.3.0", ownership: "agent" },
      "workspace.enter": { workspaceId: "test-space" },
      "tab.open": { tabId: 42, workspaceId: "test-space", loadInfo: { loaded: true } },
      "page.scan": { url: "https://example.com/", text: "Example Domain" },
      "tab.list": { tabs: closed ? [] : [{ tabId: 42, active: false }] },
      "workspace.complete": { removed: true },
    };
    response.end(JSON.stringify({ ok: true, result: results[method] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const credentials = join(temp.directory, ".zen-agent-bridge");
  mkdirSync(credentials);
  writeFileSync(join(credentials, "bridge.json"), JSON.stringify({ port: server.address().port, token: "f".repeat(64) }));
  const script = fileURLToPath(new URL("../self-check.mjs", import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [script], { timeout: 5000,
    env: { ...process.env, HOME: temp.directory, USERPROFILE: temp.directory, FIREFOX_HELM_BACKEND: "zen" } });
  assert.match(stdout, /PASS: bridge 1\.3\.0/);
  assert.equal(stderr, "");
  assert.deepEqual(methods, ["status", "workspace.enter", "tab.open", "page.scan", "tab.list", "workspace.complete", "tab.list"]);
});
