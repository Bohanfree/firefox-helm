import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXTENSION_ID, HOST_NAME } from "../extension/shared.mjs";
import { startHttp } from "../host/http.mjs";
import { checkInstall, firefoxManifest, registryKey, extensionPlan, installFiles, linuxNativeManifestDir, macNativeManifestDir, safePath, skillTargets, uninstallFiles, verifyRegistration, wrapNode, wrapPosixNode } from "../install-checks.mjs";
import { isolatedTemp } from "../tools/probe-native.mjs";
import { browserTarget } from "../install-checks.mjs";
import { runInNewContext } from "node:vm";

const runner = fileURLToPath(new URL("../skill/scripts/runner.mjs", import.meta.url));

async function fakeRunner(t, code, respond) {
  const temp = isolatedTemp("firefox-agent-client-");
  t.after(temp.cleanup);
  const calls = [];
  const { server, info } = await startHttp({ preferredPort: 0, dispatch: async (method, params) => {
    calls.push({ method, params });
    return { ok: true, result: await respond(method, params) };
  } });
  t.after(() => { server.close(); server.closeAllConnections?.(); });
  mkdirSync(join(temp.directory, ".firefox-agent-bridge"));
  writeFileSync(join(temp.directory, ".firefox-agent-bridge", "bridge.json"), JSON.stringify(info));
  const child = spawn(process.execPath, [runner], { env: { ...process.env, USERPROFILE: temp.directory, HOME: temp.directory }, windowsHide: true });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (part) => { stdout += part; });
  child.stderr.setEncoding("utf8").on("data", (part) => { stderr += part; });
  child.stdin.end(code, "utf8");
  const [exit] = await once(child, "close");
  assert.equal(stdout.includes(info.token) || stderr.includes(info.token), false, "A runner printed credential material");
  return { stdout, stderr, exit, calls };
}

test("runner batches UTF-8, matches Zen/Phi helpers, diffs and caps snapshots, and releases its lease", { timeout: 12_000 }, async (t) => {
  let scans = 0;
  const outcome = await fakeRunner(t, `
await enterWorkspace('🤖 Agent')
await openTab('https://example.com')
await click('@f17_5')
await createTabGroup(32, { title: '测试', space: 'Agent' })
await unloadGroup(33)
const first = await viewportSnapshot()
const second = await compactSnapshot({ diff: true })
const capped = await viewportSnapshot({ maxChars: 30 })
const tokenExposed = 'token' in readBridgeInfo()
await keepWorkspace()
return { first, second, cap: capped.length, tokenExposed }
`, (method) => {
    if (method === "workspace.enter") return { workspaceId: "agent-demo", ephemeral: true };
    if (method === "workspace.keep") return { kept: true };
    if (method === "tab.open") return { workspaceId: "agent-demo", tabId: 32 };
    if (method === "page.scan") return { url: "https://example.com", title: "标题", text: (++scans > 1 ? "旧\n新" : "旧"), challenge: true };
    return {};
  });
  assert.equal(outcome.exit, 0, outcome.stderr);
  const output = JSON.parse(outcome.stdout);
  assert.match(output.first, /标题[\s\S]*验证码[\s\S]*可能来自嵌入组件[\s\S]*旧/);
  assert.ok(output.second.endsWith("\n新"));
  assert.equal(output.cap, 30);
  assert.equal(output.tokenExposed, false);
  const click = outcome.calls.find(({ method }) => method === "page.click").params;
  assert.ok(!click.trusted && click.tabId === 32 && click.leaseWorkspaceId === "agent-demo" && click.target === "@f17_5");
  const group = outcome.calls.find(({ method }) => method === "folder.create").params;
  assert.deepEqual([group.label, group.workspace, group.tabIds], ["测试", "Agent", [32]]);
  const release = outcome.calls.at(-1);
  assert.equal(release.method, "runner.release");
  assert.deepEqual(release.params.keepWorkspaceIds, ["agent-demo"]);
  assert.ok(outcome.calls.every(({ params }) => params.clientId === release.params.clientId));
});

test("runner routes selectOption and waits, checks JPEG and PNG headers", async (context) => {
  const result = await fakeRunner(context, `
await selectOption('#city', '上海')
await waitFor({ text: 'OK', ignoreCase: true })
const shot = await screenshot(null, { format: 'jpeg' })
let refused = false
try { await screenshot() } catch { refused = true }
return [shot.format, shot.width, shot.bytes, refused]`, (method) => method === "page.screenshot"
    ? { format: "jpeg", base64: "/9j/", width: 20, height: 30 } : {});
  assert.equal(result.exit, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ["jpeg", 20, 3, true]);
  assert.equal(result.calls[0].method, "page.selectOption");
  assert.equal(result.calls[0].params.value, "上海");
  assert.equal(result.calls[1].params.ignoreCase, true);
});

test("Firefox helper refuses unsupported requests without connecting to a host", async (context) => {
  const result = await fakeRunner(context, `
const calls = [click('body', {trusted: true}), evalInPage('true', {trusted: true}), uploadFiles('input', [])]
return (await Promise.allSettled(calls)).every(item => item.status === 'rejected' && /debugger/.test(item.reason.message))`, () => ({}));
  assert.equal(result.stdout.trim(), "true");
  assert.deepEqual(result.calls, []);
});

test("popup detects missing HTTP(S) access and requests it only on a user gesture", async () => {
  const html = readFileSync(new URL("../extension/popup.html", import.meta.url), "utf8");
  const elements = Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => ({ id, dataset: {}, addEventListener(name, callback) { this[name] = callback; } }));
  const find = (id) => elements.find((item) => item.id === id);
  let granted = false;
  const permissions = { async contains() { return granted; }, async request({ origins }) {
    assert.deepEqual(Array.from(origins), ["http://*/*", "https://*/*"]);
    return granted = true;
  } };
  const runtime = { getManifest: () => ({ version: "1.0.0" }), getPlatformInfo: async () => ({ os: "win" }), sendMessage: async () => ({ connected: false }) };
  runInNewContext(readFileSync(new URL("../extension/popup.js", import.meta.url), "utf8"), {
    document: { querySelectorAll: () => elements }, browser: { permissions, runtime }, setInterval() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(granted, false);
  assert.equal(find("permission-notice").hidden, false);
  await find("grant-access").click();
  assert.equal(find("permission-notice").hidden, true);
});

test("runner waitForLoad accepts legacy numeric and options forms", { timeout: 12_000 }, async (t) => {
  const outcome = await fakeRunner(t, `
await waitForLoad()
await waitForLoad(10000)
await waitForLoad({ timeoutMs: 6000, waitUntil: 'interactive' })
await waitForLoad(7000, { waitUntil: 'complete' })
`, () => ({}));
  assert.equal(outcome.exit, 0, outcome.stderr);
  assert.deepEqual(outcome.calls.map(({ method, params }) => [method, params.timeoutMs, params.waitUntil]), [
    ["page.waitForLoad", 20_000, undefined], ["page.waitForLoad", 10_000, undefined],
    ["page.waitForLoad", 6_000, "interactive"], ["page.waitForLoad", 7_000, "complete"],
  ]);
});

test("snapshot challenge notices distinguish document-level vs aggregate/missing-info signals", { timeout: 12_000 }, async (t) => {
  let step = 0;
  const payloads = [
    { url: "https://example.com", title: "文档验证", text: "", info: { w: 800, h: 600, sy: 0, ph: 600, webdriver: false, challenge: true }, challenge: true },
    { url: "https://example.com", title: "嵌入组件", text: "正常正文", info: { w: 800, h: 600, sy: 0, ph: 600, webdriver: false, challenge: false }, challenge: true },
    { url: "https://example.com", title: "无Info", text: "兜底正文", challenge: true }
  ];
  const outcome = await fakeRunner(t, `
const docHit = await viewportSnapshot()
const aggHit = await viewportSnapshot()
const missingInfo = await viewportSnapshot()
return { docHit, aggHit, missingInfo }
`, () => payloads[step++]);
  assert.equal(outcome.exit, 0, outcome.stderr);
  const out = JSON.parse(outcome.stdout);
  assert.match(out.docHit, /当前文档检测到验证码或浏览器挑战：停止对此文档的操作/);
  assert.match(out.aggHit, /检测到验证码或浏览器挑战信号（可能来自嵌入组件）[\s\S]*正常正文/);
  assert.match(out.missingInfo, /检测到验证码或浏览器挑战信号（可能来自嵌入组件）[\s\S]*兜底正文/);
});

for (const [signal, expected] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  test(`runner ${signal} handler waits for an in-flight enter and releases before exit`, { timeout: 12_000 }, async (t) => {
    const outcome = await fakeRunner(t, `
const opening = enterWorkspace('Agent')
process.emit('${signal}')
await opening
await sleep(3500)
`, async (method) => {
      if (method === "workspace.enter") { await new Promise((resolve) => setTimeout(resolve, 150)); return { workspaceId: "agent-signal" }; }
      return {};
    });
    assert.equal(outcome.exit, expected, outcome.stderr);
    assert.deepEqual(outcome.calls.map(({ method }) => method), ["workspace.enter", "runner.release"]);
    assert.equal(outcome.calls.at(-1).params.leaseWorkspaceId, "agent-signal");
  });
}

test("fixed Firefox ID, exact extension, and UTF-8 wrapper / Windows skill paths", (t) => {
  const temp = isolatedTemp("firefox-agent-install-");
  t.after(temp.cleanup);
  const ext = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  assert.equal(ext.browser_specific_settings.gecko.id, EXTENSION_ID);
  assert.equal(ext.browser_specific_settings.gecko.strict_min_version, "128.0");
  assert.deepEqual(ext.background, { scripts: ["background.js"], type: "module" });
  assert.ok(!ext.permissions.includes("debugger"));
  assert.equal(registryKey, "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\com.bohan.firefox_agent_bridge");
  assert.equal(ext.manifest_version, 3);
  assert.equal(ext.content_scripts[0].all_frames, true);
  assert.equal(ext.background.type, "module");
  assert.deepEqual(ext.host_permissions, ["http://*/*", "https://*/*"]);
  const launcher = join(temp.directory, "host.cmd");
  assert.deepEqual(firefoxManifest(ext, launcher), { name: HOST_NAME, description: "FirefoxHelm Native Messaging Host", path: launcher, type: "stdio", allowed_extensions: [EXTENSION_ID] });
  assert.throws(() => firefoxManifest({ ...ext, version: "0.0.0" }, launcher), /identity/);
  const wrapper = wrapNode(readFileSync(new URL("../host/host.cmd", import.meta.url), "utf8"), join(temp.directory, "路径", "node.exe")).toString("utf8");
  assert.match(wrapper, /路径[\\/]node\.exe" "%~dp0main\.mjs"/);
  assert.match(wrapper, /chcp\.com" 65001 >nul\r\n/);
  assert.throws(() => wrapNode("@@NODE_EXE@@", "node.exe"), /absolute/);
  assert.equal(skillTargets(temp.directory).length, 5);
  const redirected = join(temp.directory, "pi-data");
  mkdirSync(redirected);
  symlinkSync(redirected, join(temp.directory, ".pi"), "junction");
  assert.ok(skillTargets(temp.directory).includes(join(redirected, "agent", "skills", "firefox-browser")));
  assert.throws(() => verifyRegistration(launcher, join(temp.directory, "other.cmd")), /another/);
  const posixWrapper = wrapPosixNode(readFileSync(new URL("../host/host.sh", import.meta.url), "utf8"), "/opt/homebrew/bin/node").toString("utf8");
  assert.match(posixWrapper, /^#!\/bin\/sh\n/);
  assert.match(posixWrapper, /exec '\/opt\/homebrew\/bin\/node' "\$\{0%\/\*}\/main\.mjs"/);
  assert.throws(() => wrapPosixNode("@@NODE_EXE@@", "node"), /absolute/);
  assert.throws(() => wrapPosixNode("@@NODE_EXE@@", "/tmp/bad'quote/node"), /safe/);
  assert.equal(macNativeManifestDir("home"), join("home", "Library", "Application Support", "Mozilla", "NativeMessagingHosts"));
  assert.equal(linuxNativeManifestDir("home"), join("home", ".mozilla", "native-messaging-hosts"));
  assert.equal(linuxNativeManifestDir("home", browserTarget(["--librewolf"])), join("home", ".librewolf", "native-messaging-hosts"));
  assert.throws(() => browserTarget(["--other"]), /Supported/);
  const nodejsWrapper = wrapPosixNode(readFileSync(new URL("../host/host.sh", import.meta.url), "utf8"), "/usr/bin/nodejs").toString("utf8");
  assert.match(nodejsWrapper, /exec '\/usr\/bin\/nodejs'/);
});

test("installer refuses traversal, redirected directories, and unowned changes; uninstall preserves edits", (t) => {
  const temp = isolatedTemp("firefox-agent-owned-");
  t.after(temp.cleanup);
  const root = join(temp.directory, "root");
  const outside = join(temp.directory, "outside");
  mkdirSync(outside);
  assert.throws(() => safePath(root, "../outside"), /Invalid/);
  installFiles(root, [["SKILL.md", "v1"], ["scripts/runner.mjs", "one"]]);
  installFiles(root, [["SKILL.md", "v2"], ["scripts/runner.mjs", "two"]]);
  symlinkSync(outside, join(root, "escape"), "junction");
  assert.throws(() => safePath(root, "escape/look.mjs"), /redirected/);
  writeFileSync(join(root, "SKILL.md"), "personal edit", "utf8");
  assert.throws(() => checkInstall(root, [["SKILL.md", "v3"]]), /unowned or modified/);
  writeFileSync(join(root, "extra.txt"), "personal file", "utf8");
  assert.deepEqual(uninstallFiles(root, ["SKILL.md", "scripts/runner.mjs"]), [join(root, "SKILL.md")]);
  assert.equal(existsSync(join(root, "scripts", "runner.mjs")), false);
  assert.equal(readFileSync(join(root, "SKILL.md"), "utf8"), "personal edit");
  assert.equal(readFileSync(join(root, "extra.txt"), "utf8"), "personal file");
});

test("popup and RGBA PNG icons match the manifest, installer and privacy policy", () => {
  const extensionFile = (entry) => readFileSync(new URL(`../extension/${entry}`, import.meta.url));
  const manifest = JSON.parse(extensionFile("manifest.json"));
  const icons = { 16: "icons/icon-16.png", 48: "icons/icon-48.png", 128: "icons/icon-128.png" };
  assert.deepEqual(manifest.icons, icons);
  assert.deepEqual(manifest.action, { default_icon: icons, default_title: "FirefoxHelm", default_popup: "popup.html" });
  assert.ok(["popup.html", "popup.js", ...Object.values(icons)].every((entry) => extensionPlan.includes(entry)));
  for (const [name, bytes] of Object.entries(icons).map(([size, entry]) => [size, extensionFile(entry)])) {
    const size = Number(name);
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(bytes.toString("ascii", 12, 16), "IHDR");
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20), bytes[25]], [size, size, 6]);
  }
  const html = extensionFile("popup.html").toString("utf8");
  assert.deepEqual(html.match(/<script\b[^>]*>[\s\S]*?<\/script>/g), ['<script src="popup.js" defer></script>']);
  assert.match(html, /https:\/\/github\.com\/Bohanfree\/firefox-helm\/blob\/main\/PRIVACY\.md/);
  const policy = readFileSync(new URL("../PRIVACY.md", import.meta.url), "utf8");
  for (const permission of [...manifest.permissions, ...manifest.host_permissions]) {
    assert.equal(policy.split(`\`${permission}\``).length - 1, 2, `Document ${permission} in both languages`);
  }
});

test("extension assets install as binary, update safely and uninstall with their empty icons directory", (t) => {
  const temp = isolatedTemp("firefox-agent-extension-");
  t.after(temp.cleanup);
  const root = join(temp.directory, "extension");
  const entries = extensionPlan.map((entry) => [entry, readFileSync(new URL(`../extension/${entry}`, import.meta.url))]);
  installFiles(root, entries);
  checkInstall(root, entries);
  for (const [entry, data] of entries) assert.ok(data.equals(readFileSync(join(root, entry))));
  const icon = "icons/icon-16.png";
  installFiles(root, [[icon, Buffer.from([1, 2, 3])]]);
  installFiles(root, entries);
  const personal = join(root, "icons", "personal.png");
  writeFileSync(personal, "personal icon");
  assert.deepEqual(uninstallFiles(root, extensionPlan), []);
  assert.equal(readFileSync(personal, "utf8"), "personal icon");
  assert.ok(extensionPlan.every((entry) => !existsSync(join(root, entry))));
  const clean = join(temp.directory, "clean-extension");
  installFiles(clean, entries);
  assert.deepEqual(uninstallFiles(clean, extensionPlan), []);
  assert.equal(existsSync(join(clean, "icons")), false);
});
