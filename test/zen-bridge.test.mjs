import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { geckoURI, deferred, loadActor, tabIn, chromeDocument } from "../tools/gecko-fixture.mjs";
import { runInNewContext } from "node:vm";

const windows = [];
const contexts = new Map();
const mouse = [];
const keys = [];
const progress = { STATE_START: 1, STATE_STOP: 2, STATE_IS_WINDOW: 4, STATE_IS_NETWORK: 8 };
const files = new Map();
const streams = [];

class LocalFile {
  constructor(path) { this.path = path; }
  clone() { return new LocalFile(this.path); }
  append(name) { this.path += `/${name}`; }
  get leafName() { return this.path.split("/").at(-1); }
  get parent() { return new LocalFile(this.path.slice(0, this.path.lastIndexOf("/"))); }
  exists() { return files.has(this.path); }
  create(type, mode) { files.set(this.path, { mode, bytes: Buffer.alloc(0) }); }
  createUnique(type, mode) { this.path += "-unique"; this.create(type, mode); }
  set permissions(mode) { files.get(this.path).mode = mode; }
  moveTo(parent, name) {
    const file = files.get(this.path);
    files.delete(this.path);
    this.path = `${parent.path}/${name}`;
    files.set(this.path, file);
  }
  remove() { files.delete(this.path); }
}

globalThis.gecko = {
  HttpServer: class {
    identity = { primaryPort: 19222 };
    registerPathHandler() {}
    start() {}
    stop(callback) { callback(); }
  },
  capture: { canvas: async (win, bc, x, y, width, height, { scale }) => ({ width: width * scale, height: height * scale }), toBase64: () => "test" },
  wdEvent: {
    synthesizeMouseAtPoint: async (x, y, event, win) => { mouse.push({ x, y, event, win }); },
    sendKeys: (text, win) => keys.push({ text, win }),
  },
};
globalThis.JSWindowActorChild = class {};
globalThis.BrowsingContext = { get: (id) => contexts.get(id) };
globalThis.Ci = { nsIWebProgressListener: progress, nsIFile: { DIRECTORY_TYPE: 1, NORMAL_FILE_TYPE: 0 } };
globalThis.Cc = {
  "@mozilla.org/binaryoutputstream;1": { createInstance: () => ({
    setOutputStream(stream) { this.stream = stream; },
    writeByteArray(bytes) { this.stream.put(bytes); },
    flush() {},
  }) },
  "@mozilla.org/binaryinputstream;1": { createInstance: () => ({
    setInputStream(stream) { this.stream = stream; },
    readByteArray(size) { return this.stream.read(size); },
  }) },
  "@mozilla.org/network/file-output-stream;1": { createInstance: () => ({
    init(file) { this.file = file; streams.push(this); },
    put(bytes) { files.get(this.file.path).bytes = Buffer.from(bytes); },
    close() { this.closed = true; },
  }) },
  "@mozilla.org/network/file-input-stream;1": { createInstance: () => ({
    init(file) { this.bytes = files.get(file.path).bytes; streams.push(this); },
    available() { return this.bytes.length; },
    read(size) { return this.bytes.subarray(0, size); },
    close() { this.closed = true; },
  }) },
};
globalThis.Services = {
  appinfo: { OS: "Darwin", processID: 2048 },
  console: { logStringMessage() {} },
  dirsvc: { get: () => new LocalFile("/test-home") },
  io: { newURI: geckoURI },
  obs: { addObserver() {}, removeObserver() {} },
  scriptSecurityManager: { createNullPrincipal: (attrs) => ({ nullPrincipal: attrs }) },
  uuid: { generateUUID: () => "{01234567-89ab-cdef-0123-456789abcdef}" },
  wm: { getEnumerator: () => windows, getMostRecentWindow: () => windows[0] },
};

const { ZenAgentBridgeImpl } = await loadActor("Server");
const { ZenAgentChild, safeClone } = await loadActor("Child");

function fixture(t) {
  windows.length = 0;
  const bridge = new ZenAgentBridgeImpl();
  const win = { gBrowser: { tabs: [] }, document: chromeDocument() };
  bridge._getMainWindow = () => win;
  windows.push(win);
  t.after(() => bridge.stop());
  return { bridge, win };
}

async function rpc(bridge, { headers = {}, body = "{}", method = "POST", size } = {}) {
  const map = new Map(Object.entries({ Host: "127.0.0.1:19222", Authorization: `Bearer ${bridge.token}`, ...headers }));
  const request = {
    method,
    hasHeader: (key) => map.has(key) && map.get(key) !== undefined,
    getHeader: (key) => map.get(key),
    bodyInputStream: { available: () => size ?? Buffer.byteLength(body), read: () => Buffer.from(body) },
  };
  const response = {
    headers: new Map(),
    setStatusLine(version, status) { this.status = status; },
    setHeader(key, value) { this.headers.set(key, value); },
    chunks: [],
    bodyOutputStream: { put(bytes) { response.chunks.push(Buffer.from(bytes)); } },
  };
  await bridge._handleRpc(request, response);
  const raw = Buffer.concat(response.chunks);
  assert.equal(Number(response.headers.get("Content-Length")), raw.length);
  return { status: response.status, body: JSON.parse(raw.toString("utf8")) };
}

test("RPC checks Host, Origin, bearer, method, payload shape and byte limit", async (t) => {
  const { bridge } = fixture(t);
  bridge.token = "same-length-test-token";
  let calls = 0;
  bridge._dispatch = async (method, params) => { calls++; return { method, params, title: "跨域\0🙂" }; };
  for (const host of [undefined, "www.test", "localhost.evil.test", "127.0.0.1, evil", "127.0.0.1@evil.test"]) {
    assert.equal((await rpc(bridge, { headers: { Host: host } })).status, 403);
  }
  assert.equal((await rpc(bridge, { headers: { Origin: "null" } })).status, 403);
  assert.equal((await rpc(bridge, { headers: { Origin: "" } })).status, 403);
  for (const auth of [undefined, "Bearer xame-length-test-token", "Bearer same-length-test-tokeN", `Bearer ${bridge.token}x`]) {
    assert.equal((await rpc(bridge, { headers: { Authorization: auth } })).status, 401);
  }
  assert.equal((await rpc(bridge, { method: "GET" })).status, 405);
  for (const body of ["{", "null", "[]", '{"method":"ok","params":[]}', '{"method":"ok","params":true}']) {
    assert.equal((await rpc(bridge, { body })).status, 400);
  }
  assert.equal((await rpc(bridge, { headers: { "Content-Length": String(16 * 1024 * 1024 + 1) } })).status, 413);
  assert.equal((await rpc(bridge, { size: 16 * 1024 * 1024 + 1 })).status, 413);
  assert.equal(calls, 0);
  for (const host of ["127.0.0.1:19222", "LOCALHOST:19222", "[::1]:19222"]) {
    assert.deepEqual(await rpc(bridge, { headers: { Host: host }, body: '{"method":"test","params":null}' }), {
      status: 200, body: { ok: true, result: { method: "test", params: {}, title: "跨域\0🙂" } },
    });
  }
  const large = "中文".repeat(20000);
  bridge._dispatch = async () => large;
  assert.equal((await rpc(bridge, { body: '{"method":"large"}' })).body.result, large);
});

test("strict frame refs never fall back, even after frame navigation or adoption", async (t) => {
  const { bridge } = fixture(t);
  const topActor = {};
  const childActor = {};
  const top = { currentWindowGlobal: { getActor: () => topActor } };
  const browser = { browsingContext: top };
  const child = { top, currentWindowGlobal: { getActor: () => childActor } };
  const original = child.currentWindowGlobal;
  assert.equal(await bridge._getActorForTarget(browser, "@3"), topActor);
  await assert.rejects(bridge._getActorForTarget(browser, "@f1_3"), /Stale frame/);
  bridge.frameMaps.set(browser, new Map([["f1", { id: 7, windowGlobal: original }]]));
  await assert.rejects(bridge._getActorForTarget(browser, "@f1_3"), /Stale frame/);
  contexts.set(7, child);
  assert.equal(await bridge._getActorForTarget(browser, "@f1_3"), childActor);
  child.currentWindowGlobal = null;
  await assert.rejects(bridge._getActorForTarget(browser, "@f1_3"), /Stale frame/);
  child.currentWindowGlobal = { getActor: () => childActor };
  await assert.rejects(bridge._getActorForTarget(browser, "@f1_3"), /Stale frame/);
  child.currentWindowGlobal = original;
  child.top = {};
  await assert.rejects(bridge._getActorForTarget(browser, "@f1_3"), /Stale frame/);
  contexts.delete(7);
});

test("child records scan prefix and rejects foreign and stale refs", () => {
  const child = new ZenAgentChild();
  const link = { isConnected: true };
  child.document = { body: { nodeType: 11 } };
  child.contentWindow = {};
  child._refs.set("3", new WeakRef(link));
  assert.equal(child._resolveTarget("@3"), link);
  assert.throws(() => child._resolveTarget("@f1_3"), /prefix mismatch/);
  child._scan({ framePrefix: "f1" });
  child._refs.set("3", new WeakRef(link));
  assert.equal(child._resolveTarget("@f1_3"), link);
  assert.throws(() => child._resolveTarget("@3"), /prefix mismatch/);
  assert.throws(() => child._resolveTarget("@f2_3"), /prefix mismatch/);
  link.isConnected = false;
  assert.throws(() => child._resolveTarget("@f1_3"), /Stale or unknown/);
});

test("scan skips hidden cross-origin frames before cap and compares each parent", async (t) => {
  const { bridge, win } = fixture(t);
  const make = (id, origin, visible, children = []) => ({
    id, children,
    currentWindowGlobal: { documentPrincipal: { originNoSuffix: origin }, getActor: () => ({
      sendQuery: async (message) => {
        if (message === "ZenAgent:VisibleSubframes") return visible;
        return { text: "content", elements: [], url: origin };
      },
    }) },
  });
  const nested = make(90, "https://top.test", []);
  const cross = make(9, "https://child.test", [90], [nested]);
  const inline = make(10, "https://top.test", []);
  const top = make(1, "https://top.test", [9, 10], [...Array.from({ length: 7 }, (_, id) => make(20 + id, "https://hidden.test", [])), cross, inline]);
  assert.deepEqual(await bridge._collectCrossOriginSubframes(top), [cross, nested]);
  const tab = tabIn(win);
  tab.linkedBrowser.browsingContext = top;
  const originalActor = cross.currentWindowGlobal.getActor;
  let childArgs;
  cross.currentWindowGlobal.getActor = () => ({ sendQuery: async (message, params) => {
    if (message === "ZenAgent:Scan") childArgs = params;
    return originalActor().sendQuery(message, params);
  } });
  const result = await bridge._dispatch("page.scan", { tabId: bridge._ensureTabId(tab), within: "#top", framePrefix: "f99" });
  assert.match(result.text, /iframe f1/);
  assert.equal(childArgs.framePrefix, "f1");
  assert.equal(Object.hasOwn(childArgs, "within"), false);
});

test("child visible-subframe query filters tiny tracking frames, hidden and out-of-viewport frames", () => {
  const child = new ZenAgentChild();
  const embed = (id, left, width, height, visible = true) => ({
    nodeType: 1, localName: "iframe",
    browsingContext: { id },
    getBoundingClientRect: () => ({ left, right: left + width, top: 10, bottom: 10 + height, width, height }),
    checkVisibility: (opts) => opts.checkOpacity && opts.checkVisibilityCSS && visible,
  });
  const frames = [embed(1, 1, 1, 1), embed(2, 10, 150, 200, false), embed(3, 500, 80, 50), embed(4, 20, 100, 100)];
  child.document = { body: { nodeType: 1, childNodes: frames } };
  child.contentWindow = { innerWidth: 120, innerHeight: 120 };
  assert.deepEqual(child._visibleSubframeIds({ bufferPx: 0 }), [4]);
  assert.deepEqual(child._visibleSubframeIds({ viewportOnly: false }), [3, 4]);
});

test("UI takeover locks control plane and retains hand-back in every window", async (t) => {
  const { bridge, win } = fixture(t);
  const second = { document: chromeDocument(), gBrowser: {} };
  windows.push(second);
  const tab = tabIn(win);
  tab.linkedBrowser.browsingContext = { currentWindowGlobal: { getActor: () => ({ sendQuery: async () => ({ found: true }) }) } };
  win.gBrowser.selectedTab = tab;
  bridge._updatePill(win, "test");
  const pill = win.document.getElementById("zen-agent-bridge-pill");
  pill.querySelector(".zab-toggle").click();
  assert.equal(bridge.ownership, "user");
  const otherPill = second.document.getElementById(pill.id);
  for (const [method, params] of [
    ["page.eval", {}], ["page.scroll", {}], ["page.waitFor", { expr: "" }],
    ["tab.select", { activate: true }], ["ownership.set", { owner: "agent" }], ["ui.hidePill", {}],
  ]) await assert.rejects(bridge._dispatch(method, params), { pausedByUser: true });
  assert.deepEqual(await bridge._dispatch("page.waitFor", { selector: "#read-only" }), { found: true });
  assert.equal(otherPill.querySelector(".zab-close").disabled, true);
  otherPill.querySelector(".zab-close").click();
  assert.equal(second.document.getElementById(pill.id), otherPill);
  otherPill.querySelector(".zab-toggle").click();
  assert.equal(bridge.ownership, "agent");
  await bridge._dispatch("ui.hidePill", {});
  assert.equal(win.document.getElementById(pill.id), undefined);
  assert.equal(second.document.getElementById(pill.id), undefined);
});

test("RPC takeover is idempotent and only a trusted pill click can hand back control", async (t) => {
  const { bridge, win } = fixture(t);
  bridge.token = "test-takeover-token";
  const setOwner = (owner) => rpc(bridge, { body: JSON.stringify({ method: "ownership.set", params: { owner } }) });
  assert.equal((await setOwner("agent")).body.ok, false);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual((await setOwner("user")).body, { ok: true, result: { ownership: "user" } });
    const refused = (await setOwner("agent")).body;
    assert.equal(refused.ok, false);
    assert.equal(refused.pausedByUser, true);
  }
  const toggle = win.document.getElementById("zen-agent-bridge-pill").querySelector(".zab-toggle");
  toggle.click(false);
  assert.equal(bridge.ownership, "user");
  toggle.click();
  assert.equal(bridge.ownership, "agent");
});

test("URL whitelist parses first, uses null principal and cancels failed navigation", async (t) => {
  const { bridge, win } = fixture(t);
  const tab = tabIn(win);
  const tabId = bridge._ensureTabId(tab);
  let createdWaiters = 0;
  let cancelled = 0;
  let load;
  bridge._waitForTabNavigation = () => {
    createdWaiters++;
    return { promise: Promise.resolve({ url: "https://example.test/ok" }), cancel: () => cancelled++ };
  };
  win.gBrowser.addTab = (url, options) => { load = { url, options }; return tab; };
  tab.linkedBrowser.loadURI = (uri, options) => { load = { url: uri.spec, options }; };
  for (const url of ["file:///etc/passwd", "javaScript:1", "data:text/plain,a", "about:config", "about:logins", "about:blank?bad", "chrome://browser/", "resource://gre/", "https://", "https://[bad", {}]) {
    await assert.rejects(bridge._dispatch("page.navigate", { tabId, url }));
    await assert.rejects(bridge._dispatch("tab.open", { url, waitLoad: false }));
  }
  assert.equal(createdWaiters, 0);
  assert.equal(load, undefined);
  for (const url of ["http://example.test/", " HTTPS://EXAMPLE.TEST/ok ", "about:blank"]) {
    await bridge._dispatch("tab.open", { url, waitLoad: false });
    assert.equal(load.url, new URL(url.trim()).href);
    assert.deepEqual(load.options.triggeringPrincipal, { nullPrincipal: { userContextId: 0 } });
    await bridge._dispatch("page.navigate", { tabId, url });
    assert.equal(load.url, new URL(url.trim()).href);
    assert.deepEqual(load.options.triggeringPrincipal, { nullPrincipal: {} });
  }
  tab.linkedBrowser.loadURI = () => { throw new Error("load failed"); };
  await assert.rejects(bridge._dispatch("page.navigate", { tabId, url: "https://example.test/a" }), /load failed/);
  assert.equal(createdWaiters, 4);
  assert.equal(cancelled, 4);
});

test("workspace main window wins over the recent 590px popup; only the selected window starts", (context) => {
  const { bridge, win } = fixture(context);
  delete bridge._getMainWindow;
  const popup = { gBrowser: { tabs: Array(5) }, outerWidth: 590, outerHeight: 904, toolbar: { visible: false },
    gZenWorkspaces: { workspaceEnabled: true, getWorkspaces: () => [] } };
  let starts = 0;
  win.gBrowserInit = { _boundDelayedStartup: true, _loadHandled: true, _delayedStartup() { starts++; } };
  win.gZenWorkspaces = { workspaceEnabled: true, getWorkspaces: () => [{ uuid: "main" }] };
  windows.unshift(popup, { ...win, closed: true }, { ...win, gBrowser: null });
  assert.equal(bridge._getMainWindow(), win);
  assert.equal(starts, 1);
  win.closed = true;
  assert.equal(bridge._getMainWindow(), popup);
});

test("Zen auto waits 1200ms on the committed interactive document despite slow subresources", async (context) => {
  const { bridge, win } = fixture(context);
  const tab = tabIn(win);
  const browser = tab.linkedBrowser;
  browser.webProgress.isLoadingDocument = true;
  let firstProbe;
  browser.browsingContext = { currentWindowGlobal: { getActor: () => ({ sendQuery: async () => {
    firstProbe ??= Date.now();
    return { readyState: "interactive", url: browser.currentURI.spec };
  } }) } };
  const tabId = bridge._ensureTabId(tab);
  const result = await bridge._dispatch("page.waitForLoad", { tabId, timeoutMs: 3000 });
  assert.ok(Date.now() - firstProbe >= 1200);
  assert.equal(result.loaded, true);
  assert.equal(result.readyState, "interactive");
  assert.equal(result.settledAfterInteractive, true);
  assert.equal(result.timedOut, false);
  for (const waitUntil of ["interactive", "domcontentloaded"]) {
    assert.equal((await bridge._waitForBrowserLoad(win, tab, 300, null, waitUntil)).loaded, true);
  }
  for (const waitUntil of ["complete", "auto"]) {
    assert.equal((await bridge._waitForBrowserLoad(win, tab, 50, null, waitUntil)).timedOut, true);
  }
  assert.equal(bridge.navigationCancels.size, 0);
});

test("Zen navigation ignores old global and stale actor replies, prefers complete and validates before writes", async (context) => {
  const { bridge, win } = fixture(context);
  const tab = tabIn(win);
  const tabId = bridge._ensureTabId(tab);
  const browser = tab.linkedBrowser;
  const url = browser.currentURI.spec;
  const actor = sendQuery => ({ getActor: () => ({ sendQuery }) });
  let listener, probes = 0;
  win.gBrowser.addTabsProgressListener = value => { listener = value; };
  win.gBrowser.removeTabsProgressListener = () => { listener = null; };
  browser.browsingContext = { currentWindowGlobal: actor(() => ({ readyState: "complete", url })) };
  browser.reload = () => listener.onStateChange(browser, { isTopLevel: true }, null, progress.STATE_START | progress.STATE_IS_WINDOW);
  const reload = bridge._dispatch("page.reload", { tabId, timeoutMs: 1500, waitUntil: "auto" });
  await sleep(40);
  assert.ok(listener);
  browser.browsingContext.currentWindowGlobal = actor(() => {
    browser.browsingContext.currentWindowGlobal = actor(() => ({ readyState: ++probes === 1 ? "interactive" : "complete", url }));
    return { readyState: "complete", url };
  });
  const { loadInfo } = await reload;
  assert.equal(probes, 2);
  assert.equal(loadInfo.readyState, "complete");
  assert.equal(loadInfo.loaded, true);
  assert.equal(listener, null);
  for (const method of ["tab.open", "page.navigate", "page.reload", "page.back", "page.forward", "page.waitForLoad"]) {
    await assert.rejects(bridge._dispatch(method, { tabId, url, waitUntil: "idle" }), /waitUntil must be/);
  }
});

test("navigation does not return old same-host page, sees same-URL reload and detachment", async (t) => {
  const { bridge, win } = fixture(t);
  const tab = tabIn(win);
  const browser = tab.linkedBrowser;
  const listeners = new Set();
  win.gBrowser.addTabsProgressListener = (listener) => listeners.add(listener);
  win.gBrowser.removeTabsProgressListener = (listener) => listeners.delete(listener);
  browser.browsingContext = { currentWindowGlobal: { getActor: () => ({ sendQuery: async () => ({ readyState: "complete", url: browser.currentURI.spec }) }) } };
  const waiter = bridge._waitForTabNavigation(win, tab, 1000);
  let resolved = false;
  waiter.promise.then(() => { resolved = true; });
  const state = (flags) => [...listeners].forEach((listener) => listener.onStateChange(browser, { isTopLevel: true }, null, flags));
  state(progress.STATE_STOP | progress.STATE_IS_WINDOW);
  await sleep(150);
  assert.equal(resolved, false);
  browser.currentURI.spec = "https://example.test/new";
  assert.equal((await waiter.promise).url, browser.currentURI.spec);
  assert.equal(listeners.size, 0);
  const reload = bridge._waitForBrowserLoad(win, tab, 1000, () => {
    state(progress.STATE_START | progress.STATE_IS_WINDOW);
    state(progress.STATE_STOP | progress.STATE_IS_WINDOW);
  });
  assert.equal((await reload).timedOut, false);
  const closed = bridge._waitForTabNavigation(win, tab, 3000);
  tab.isConnected = false;
  assert.equal((await closed.promise).closed, true);
  assert.equal(listeners.size, 0);
  tab.isConnected = true;
  const blocked = deferred();
  browser.browsingContext.currentWindowGlobal.getActor = () => ({ sendQuery: () => blocked.promise });
  const timeout = bridge._waitForTabNavigation(win, tab, 180, { acceptCurrent: true });
  assert.equal((await timeout.promise).timedOut, true);
  assert.equal(listeners.size, 0);
  assert.equal(bridge.pendingSleeps.size, 0);
  blocked.resolve({ readyState: "complete" });
});

test("stop cancels process timers and pending navigation listeners", async (t) => {
  const { bridge, win } = fixture(t);
  const tab = tabIn(win);
  let removals = 0;
  win.gBrowser.addTabsProgressListener = () => {};
  win.gBrowser.removeTabsProgressListener = () => { removals++; };
  const waiter = bridge._waitForTabNavigation(win, tab, 30000);
  const delay = assert.rejects(bridge._sleep(30000), /cancelled/);
  bridge.stop();
  assert.equal((await waiter.promise).cancelled, true);
  await delay;
  assert.equal(removals, 1);
  assert.equal(bridge.navigationCancels.size, 0);
  assert.equal(bridge.pendingSleeps.size, 0);
});

test("no tab fallback across windows or after losing agent tab; protects Essentials", async (t) => {
  const { bridge, win } = fixture(t);
  const home = tabIn(win);
  const agent = tabIn(win);
  const other = tabIn({});
  const removals = [];
  win.gBrowser.selectedTab = home;
  win.gBrowser.tabs = [home, agent];
  win.gBrowser.removeTab = (tab, opts) => { removals.push([tab, opts]); tab.closing = true; };
  await assert.rejects(bridge._dispatch("tab.close", {}), /requires a tabId/);
  await assert.rejects(bridge._dispatch("tab.select", { tabId: "NaN" }), /Invalid tabId/);
  await assert.rejects(bridge._dispatch("tab.close", { tabId: bridge._ensureTabId(other) }), /different browser window/);
  const agentId = bridge._ensureTabId(agent);
  agent.setAttribute("zen-essential", "true");
  await assert.rejects(bridge._dispatch("tab.close", { tabId: agentId }), /essential/i);
  agent.removeAttribute("zen-essential");
  await bridge._dispatch("tab.select", { clientId: "runner-a", tabId: agentId });
  await assert.rejects(bridge._dispatch("tab.close", { clientId: "runner-b" }), /requires a tabId/);
  await bridge._dispatch("tab.close", { clientId: "runner-a" });
  await bridge._dispatch("tab.list", {});
  await assert.rejects(bridge._dispatch("page.info", { clientId: "runner-a" }), /not found or closed/);
  await assert.rejects(bridge._dispatch("tab.close", { tabId: agentId }), /not found or closed/);
  assert.deepEqual(removals, [[agent, { skipPermitUnload: true }]]);
  assert.equal(win.gBrowser.selectedTab, home);
});

function workspaceFixture(t) {
  const { bridge, win } = fixture(t);
  const base = { uuid: "home", name: "1 Work" };
  const spaces = new Map([[base.uuid, base]]);
  const removed = [];
  let active = base;
  let created = 0;
  win.gZenWorkspaces = {
    workspaceEnabled: true,
    workspaceElement: () => ({}),
    getWorkspaces: () => [...spaces.values()],
    getActiveWorkspace: () => active,
    changeWorkspace: async (ws) => { active = ws; },
    createAndSaveWorkspace: async (name, icon) => {
      const ws = { uuid: `temp-${++created}`, name, icon };
      spaces.set(ws.uuid, ws);
      return ws;
    },
    removeWorkspace: async (id) => { removed.push(id); spaces.delete(id); },
  };
  return { bridge, win, removed, spaces };
}

test("Zen native status, silent workspace, default cookie jar and nested folder capability", async (context) => {
  const { bridge, win } = workspaceFixture(context);
  win.gBrowser.selectedTab = tabIn(win);
  const status = await bridge._dispatch("status", {});
  assert.equal(status.engine, "zen-native");
  assert.equal(status.defaultMode, "workspace");
  assert.deepEqual(status.capabilities, { nativeWorkspaces: true, nestedFolders: true, tabGroups: true,
    backgroundScreenshot: true, trustedInput: true, debuggerBanner: false });
  const clientId = "test";
  const space = await bridge._dispatch("workspace.enter", { clientId });
  assert.deepEqual([space.name, space.icon, space.ephemeral, space.switched], ["Agent", "🤖", true, false]);
  win.gBrowser.addTab = (url, options) => {
    assert.equal(options.userContextId, 0);
    assert.equal(options.inBackground, true);
    return tabIn(win);
  };
  win.gZenWorkspaces.moveTabToWorkspace = (tab, id) => tab.setAttribute("zen-workspace-id", id);
  const opened = await bridge._dispatch("tab.open", { clientId, workspaceId: space.workspaceId, waitLoad: false });
  assert.equal(opened.workspaceId, space.workspaceId);
  assert.equal(win.gZenWorkspaces.getActiveWorkspace().uuid, "home");
});

test("Zen waitFor reacquires actors across navigation; text, URL, selector, expression and timeout", async (context) => {
  const { bridge, win } = fixture(context);
  const tab = tabIn(win);
  const tabId = bridge._ensureTabId(tab);
  const child = new ZenAgentChild();
  child.document = { body: { nodeType: 1, childNodes: [{ nodeType: 3, textContent: "状态   OK" }] }, querySelector: selector => selector === "#done" };
  child._eval = async () => ({ value: 123 });
  for (const condition of [{ text: "状态 ok", ignoreCase: true }, { selector: "#done" }, { expr: "ready" }]) {
    let attempts = 0;
    bridge._getActorForTarget = async () => {
      if (++attempts === 1) throw new Error("Tab has no active windowGlobal");
      if (attempts === 2) return { sendQuery() { throw new Error("actor destroyed before query"); } };
      return { sendQuery: (name, data) => child.receiveMessage({ name, data }) };
    };
    assert.equal((await bridge._dispatch("page.waitFor", { ...condition, tabId, timeoutMs: 600, pollMs: 10 })).found, true);
    assert.equal(attempts, 3);
  }
  let reads = 0;
  Object.defineProperty(tab.linkedBrowser, "currentURI", { get() {
    if (!reads++) throw new Error("NS_ERROR_NOT_AVAILABLE");
    return { spec: "https://example.test/done" };
  } });
  assert.equal((await bridge._dispatch("page.waitFor", { tabId, url: "/done", pollMs: 10 })).found, true);
  assert.equal((await bridge._dispatch("page.waitFor", { tabId, urlRegex: "/done$" })).found, true);
  assert.equal((await bridge._dispatch("page.waitFor", { tabId, text: "missing", timeoutMs: 50 })).timedOut, true);
  await assert.rejects(bridge._dispatch("page.waitFor", { tabId, expr: "1", text: "two" }), /Specify one/);
  bridge._getActorForTarget = async () => { throw new Error("Invalid selector"); };
  await assert.rejects(bridge._dispatch("page.waitFor", { tabId, selector: "[" }), /Invalid selector/);
  bridge.ownership = "user";
  await assert.rejects(bridge._dispatch("page.waitFor", { tabId, expr: "1" }), { pausedByUser: true });
});

test("Zen selectOption routes to child; value wins over label and missing choices never mutate", async (context) => {
  const { bridge, win } = fixture(context);
  const tabId = bridge._ensureTabId(tabIn(win));
  const child = new ZenAgentChild();
  const events = [];
  const element = { tagName: "SELECT", focus() {}, options: [{ index: 0, value: "a", text: "b" }, { index: 1, value: "b", text: "上   海" }],
    get value() { return this.options[this.selectedIndex].value; }, dispatchEvent(event) { events.push(event.type); } };
  child._ensureVisibleAndCoords = async () => ({ el: element, elWin: {} });
  child._nextFrame = async () => {};
  globalThis.Cu = { Sandbox: () => ({ Event }), evalInSandbox: runInNewContext, nukeSandbox() {} };
  context.after(() => { delete globalThis.Cu; });
  bridge._getActorForTarget = async () => ({ sendQuery: (name, data) => child.receiveMessage({ name, data }) });
  const choose = value => bridge._dispatch("page.selectOption", { tabId, target: "#city", value });
  assert.equal((await choose("b")).value, "b");
  assert.equal((await choose(" 上 海 ")).value, "b");
  assert.equal((await bridge._dispatch("page.fill", { tabId, target: "#city", value: "a" })).value, "a");
  await assert.rejects(choose("missing"), /No matching/);
  assert.equal(element.value, "a");
  assert.deepEqual(events, ["input", "change", "input", "change", "input", "change"]);
  element.tagName = "INPUT";
  await assert.rejects(choose("a"), /Expected a select/);
});

test("Zen compact form state hides password values in both text and structured fields", () => {
  const child = new ZenAgentChild();
  const make = (tagName, props = {}, attrs = {}) => ({ tagName, nodeType: 1, ...props,
    getBoundingClientRect: () => ({ top: 1, left: 1, bottom: 10, right: 10, width: 9, height: 9 }),
    getAttribute: name => attrs[name] ?? null, hasAttribute: name => Object.hasOwn(attrs, name), querySelector() {} });
  const nodes = [make("input", { type: "checkbox", checked: true }), make("input", { value: "测试", readOnly: true }),
    make("input", { type: "password", value: "hidden-123" }), make("select", { selectedOptions: [{ text: "上海" }] }),
    make("button", {}, { "aria-expanded": "true" }), make("button", {}, { "aria-expanded": "false" })];
  nodes.forEach((node, index) => node.nextSibling = nodes[index + 1]);
  child.document = { body: make("div", { childNodes: nodes }) };
  child.contentWindow = { innerWidth: 100, innerHeight: 100, getComputedStyle: () => ({}) };
  const scan = child._scan();
  for (const suffix of ["checked", 'val="测试"', 'selected="上海"', "readonly", "password", "expanded", "collapsed"]) {
    assert.ok(scan.text.includes(`[${suffix}]`), scan.text);
  }
  assert.ok(!JSON.stringify(scan).includes("hidden-123"));
});

test("Zen reader recognizes Chinese article containers and screenshot reports actual PNG fallback", async (context) => {
  const child = new ZenAgentChild();
  for (const container of ["#js_content", ".TRS_Editor", ".article-content", ".Post-RichText"]) {
    const article = { innerText: "文章正文".repeat(80), querySelectorAll: () => [], cloneNode() { return this; } };
    child.document = { body: { innerText: "导航" }, querySelectorAll: selector => selector === container ? [article] : [] };
    assert.equal(child._readerArticle().text, article.innerText);
  }
  const { bridge, win } = fixture(context);
  const tab = tabIn(win);
  tab.linkedBrowser.browsingContext = { currentWindowGlobal: {} };
  const tabId = bridge._ensureTabId(tab);
  assert.equal((await bridge._dispatch("page.screenshot", { tabId, format: "jpeg" })).format, "png");
});

test("concurrent enters coalesce, and only the last real lease removes temporary workspace", async (t) => {
  const { bridge, removed } = workspaceFixture(t);
  assert.equal(bridge._normalizeWsName("👩‍💻 2026"), "2026");
  assert.equal(bridge._normalizeWsName("1 Work"), "1 work");
  const [first, second] = await Promise.all([
    bridge._dispatch("workspace.enter", { name: "🤖 2026", clientId: "one" }),
    bridge._dispatch("workspace.enter", { name: "2026", clientId: "two" }),
  ]);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.workspaceId, second.workspaceId);
  const workspaceId = first.workspaceId;
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId, clientId: "unknown" })).reason, "not_lease_holder");
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId, clientId: "one" })).remainingLeases, 1);
  assert.deepEqual(removed, []);
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId, clientId: "two" })).removed, true);
  assert.deepEqual(removed, [workspaceId]);
  const home = await bridge._dispatch("workspace.enter", { name: "1 Work", clientId: "three" });
  assert.equal(home.ephemeral, false);
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId: "home", clientId: "three" })).removed, false);
});

test("unrelated RPC cannot renew expired leases; takeover defers cleanup until hand-back", async (t) => {
  const { bridge, win, removed } = workspaceFixture(t);
  const { workspaceId } = await bridge._dispatch("workspace.enter", { name: "Temp", clientId: "one", idleTtlMs: 100 });
  const meta = bridge.ephemeralWorkspaces.get(workspaceId);
  const original = meta.leases.get("one").deadline;
  await bridge._dispatch("workspace.list", { clientId: "unrelated", leaseWorkspaceId: workspaceId });
  await bridge._dispatch("workspace.list", { clientId: "one", leaseWorkspaceId: "unrelated" });
  assert.equal(meta.leases.get("one").deadline, original);
  await sleep(20);
  await bridge._dispatch("workspace.list", { clientId: "one", leaseWorkspaceId: workspaceId });
  assert.ok(meta.leases.get("one").deadline > original);
  await bridge._dispatch("ownership.set", { owner: "user" });
  assert.equal(meta.timer, null);
  await sleep(150);
  assert.deepEqual(removed, []);
  win.document.getElementById("zen-agent-bridge-pill").querySelector(".zab-toggle").click();
  await sleep(35);
  assert.deepEqual(removed, [workspaceId]);
});

test("last lease restores and closes tabs in every window before workspace deletion", async (t) => {
  const { bridge, win, spaces, removed } = workspaceFixture(t);
  const { workspaceId } = await bridge._dispatch("workspace.enter", { name: "Shared", clientId: "one", switchTo: true });
  const other = { document: chromeDocument(), gBrowser: { tabs: [] } };
  windows.push(other);
  const order = [];
  let otherActive = spaces.get(workspaceId);
  const setupTabs = (owner, name) => {
    const tab = tabIn(owner);
    tab.setAttribute("zen-workspace-id", workspaceId);
    const safe = tabIn(owner);
    safe.setAttribute("zen-workspace-id", "home");
    owner.gBrowser.tabs = [tab, safe];
    owner.gBrowser.selectedTab = tab;
    bridge.tabOwners.set(tab, { wsId: workspaceId, clientId: "one", win: owner, promoted: false });
    owner.gBrowser.removeTab = (target, opts) => {
      assert.equal(target, tab);
      assert.notEqual(owner.gBrowser.selectedTab, tab);
      assert.equal(opts.skipPermitUnload, true);
      target.closing = true;
      order.push(name);
    };
  };
  setupTabs(win, "first");
  setupTabs(other, "second");
  other.gZenWorkspaces = {
    workspaceEnabled: true, getWorkspaces: () => [...spaces.values()],
    getActiveWorkspace: () => otherActive,
    changeWorkspace: async (workspace) => { otherActive = workspace; },
  };
  const originalRemove = win.gZenWorkspaces.removeWorkspace;
  win.gZenWorkspaces.removeWorkspace = async (id) => { order.push("remove"); return originalRemove(id); };
  const result = await bridge._dispatch("workspace.complete", { workspaceId, clientId: "one" });
  assert.equal(result.closedTabs, 2);
  assert.deepEqual(order, ["first", "second", "remove"]);
  assert.deepEqual(removed, [workspaceId]);
  assert.equal(win.gZenWorkspaces.getActiveWorkspace().uuid, "home");
  assert.equal(otherActive.uuid, "home");
});

test("shared workspace survives a keep request and stop only unlinks its own bridge file", async (t) => {
  const { bridge, spaces, win } = workspaceFixture(t);
  const file = "/test-home/.zen-agent-bridge/bridge.json";
  bridge.start();
  const published = JSON.parse(files.get(file).bytes);
  assert.equal(published.bridgeVersion, "1.3.0");
  assert.equal(files.get(file).mode, 0o600);
  assert.ok(streams.at(-1).closed);
  assert.ok([...files.keys()].every((name) => !name.includes(".tmp")));
  const { workspaceId } = await bridge._dispatch("workspace.enter", { name: "Keep", clientId: "one" });
  await bridge._dispatch("workspace.enter", { name: "Keep", clientId: "two" });
  await bridge._dispatch("workspace.complete", { workspaceId, clientId: "one", keepWorkspace: true });
  const result = await bridge._dispatch("workspace.complete", { workspaceId, clientId: "two" });
  assert.equal(result.keptReason, "requested");
  assert.ok(spaces.has(workspaceId));
  files.get(file).bytes = Buffer.from(JSON.stringify({ ...published, token: "a newer owner" }));
  bridge.stop();
  assert.ok(files.has(file));
  assert.equal(win.document.getElementById("zen-agent-bridge-pill"), undefined);
  assert.ok(streams.at(-1).closed);
  bridge.start();
  bridge.stop();
  assert.equal(files.has(file), false);
});

test("safeClone handles cycles, shared values, prototype keys and a global node budget", () => {
  const shared = { count: 4n };
  const raw = { shared, other: shared, list: [] };
  raw.self = raw;
  raw.list.push(raw.list, raw);
  Object.defineProperty(raw, "__proto__", { value: { injected: true }, enumerable: true });
  Object.defineProperty(raw, "bad", { get() { throw new Error("getter"); }, enumerable: true });
  const clone = safeClone(raw);
  assert.equal(clone.self, "[Circular]");
  assert.deepEqual(clone.list, ["[Circular]", "[Circular]"]);
  assert.deepEqual(clone.shared, { count: "4" });
  assert.deepEqual(clone.other, clone.shared);
  assert.equal(Object.getPrototypeOf(clone), Object.prototype);
  assert.ok(Object.hasOwn(clone, "__proto__"));
  assert.equal(clone.bad, "[unreadable]");
  const tree = Array.from({ length: 500 }, () => Array(500).fill(1));
  const serialized = JSON.stringify(safeClone(tree));
  assert.match(serialized, /max-nodes/);
  assert.ok(serialized.length < 11000);
});

test("eval timeout and fill failures nuke sandbox; select fill skips mouse", async () => {
  const child = new ZenAgentChild();
  const elWin = {};
  child.contentWindow = elWin;
  child._nextFrame = async () => {};
  const element = { tagName: "SELECT", focus() {}, value: "a" };
  child._ensureVisibleAndCoords = async () => ({ el: element, x: 1, y: 2, elWin });
  const nuked = [];
  globalThis.Cu = {
    Sandbox: () => ({}),
    evalInSandbox: (code) => {
      if (code === "slow") return new Promise(() => {});
      if (code === "success") return Promise.resolve({ answer: 42 });
      assert.match(code, /'delete' : 'insertText'/);
      throw new Error("fill failed");
    },
    nukeSandbox: (sb) => nuked.push(sb),
  };
  assert.deepEqual(await child._eval({ expr: "success" }), { ok: true, value: { answer: 42 } });
  await assert.rejects(child._eval({ expr: "slow", timeoutMs: 12 }), /timed out/);
  mouse.length = 0;
  await assert.rejects(child._fill({ target: "#select", value: "a" }), /fill failed/);
  assert.equal(mouse.length, 0);
  assert.equal(nuked.length, 3);
  delete globalThis.Cu;
});

test("selector searches same-origin frame and propagates invalid selector syntax", () => {
  const child = new ZenAgentChild();
  const hit = {};
  const root = { children: [], querySelector: (selector) => { if (selector === "[") throw new DOMException("invalid", "SyntaxError"); return null; } };
  root.childNodes = [{ nodeType: 1, localName: "iframe", matches: () => false, contentDocument: { querySelector: () => hit } }];
  assert.equal(child._deepQuerySelector(root, "#hit"), hit);
  assert.throws(() => child._deepQuerySelector(root, "["), { name: "SyntaxError" });
});

test("hidden form fields retain native values and dispatch input/change without relying on mouse focus", async (context) => {
  const child = new ZenAgentChild();
  const doc = { hidden: true };
  const events = [];
  class Field {
    ownerDocument = doc;
    type = "text";
    get value() { return this.text || ""; }
    set value(text) { this.text = text; }
    focus() { doc.activeElement = this; }
    dispatchEvent(event) { events.push(event.type); }
  }
  globalThis.Cu = { Sandbox: () => ({ HTMLInputElement: Field, HTMLTextAreaElement: Field, Event, InputEvent: Event }),
    evalInSandbox: runInNewContext, nukeSandbox() {} };
  context.after(() => { delete globalThis.Cu; });
  const field = new Field();
  child._ensureVisibleAndCoords = async () => ({ el: field, elWin: {} });
  child._nextFrame = async () => assert.fail("ordinary background fill must skip frame waits");
  mouse.length = 0;
  for (const [tagName, type, value] of [["INPUT", "text", "李明"], ["INPUT", "email", "a@example.test"], ["TEXTAREA", "textarea", "备注"]]) {
    Object.assign(field, { tagName, type });
    assert.equal((await child._fill({ target: "#field", value })).value, value);
    assert.equal(doc.activeElement, field);
  }
  assert.deepEqual(events, ["input", "change", "input", "change", "input", "change"]);
  assert.equal(mouse.length, 0);
  field.dispatchEvent = () => { field.value = ""; };
  await assert.rejects(child._fill({ target: "#field", value: "lost" }), /did not persist/);
});

test("hidden controls recover only dropped clicks, never replay submit or downgrade explicit trusted input", async (context) => {
  const child = new ZenAgentChild();
  const original = gecko.wdEvent.synthesizeMouseAtPoint;
  context.after(() => { gecko.wdEvent.synthesizeMouseAtPoint = original; });
  let activations = 0;
  const el = Object.assign(new EventTarget(), {
    tagName: "INPUT", type: "checkbox", checked: false, ownerDocument: { hidden: true }, isConnected: true,
    getAttribute() {}, matches() { return false; }, focus() { this.focused = true; },
    click() { activations++; this.checked = true; this.dispatchEvent(new Event("click")); },
  });
  child._ensureVisibleAndCoords = async () => ({ el, x: 1, y: 2 });
  const click = (trusted = false) => child._click({ target: "#control", trusted });
  await assert.rejects(click(true), /did not deliver/);
  assert.equal(activations, 0);
  for (const type of ["checkbox", "radio"]) {
    Object.assign(el, { type, checked: false });
    assert.equal((await click()).trusted, false);
    assert.ok(el.focused && el.checked);
  }
  Object.assign(el, { tagName: "BUTTON", type: "submit" });
  assert.equal((await click()).trusted, false);
  assert.equal(activations, 3);
  gecko.wdEvent.synthesizeMouseAtPoint = async (left, top, event) => { if (event.clickCount) el.click(); };
  assert.equal((await click(true)).trusted, true);
  assert.equal(activations, 4);
  Object.assign(el, { tagName: "INPUT", type: "checkbox", checked: true });
  await assert.rejects(click(), /did not retain/);
  assert.equal(activations, 5);
});

test("instant scrolling overrides smooth CSS for background windows and containers", async () => {
  const child = new ZenAgentChild();
  const calls = [];
  child._nextFrame = async () => assert.fail("instant scroll must skip frame waits");
  child.contentWindow = { scrollX: 2, scrollY: 5,
    scrollBy(options) { calls.push(options); this.scrollY += options.top; },
    scrollTo(options) { calls.push(options); this.scrollY = options.top; } };
  const container = { scrollLeft: 3, scrollTop: 10, scrollHeight: 900,
    scrollTo(options) { calls.push(options); this.scrollTop = options.top; } };
  child._resolveTarget = () => container;
  assert.equal((await child._scroll({ dx: 4, dy: 120 })).sy, 125);
  assert.equal((await child._scroll({ to: "top" })).sy, 0);
  assert.equal((await child._scroll({ target: "#box", dx: 5, by: 80 })).scrollTop, 90);
  assert.deepEqual(calls, [{ left: 4, top: 120, behavior: "instant" }, { left: 2, top: 0, behavior: "instant" },
    { left: 8, top: 90, behavior: "instant" }]);
});

test("click sends full double-click sequence; keyboard and scroll use their target", async () => {
  const child = new ZenAgentChild();
  child.contentWindow = {};
  child._nextFrame = async () => {};
  const nested = {};
  const target = { ownerDocument: { defaultView: nested }, focused: 0, focus() { this.focused++; }, scrollHeight: 800, clientHeight: 200 };
  child._resolveTarget = () => target;
  mouse.length = 0;
  keys.length = 0;
  await child._click({ target: { x: 30, y: 20 }, clickCount: 2 });
  assert.deepEqual(mouse.map(({ event }) => event.clickCount ?? event.type), ["mousemove", 1, 2]);
  await child._press({ key: "Enter", target: "@f1_9" });
  await child._type({ text: "hello", target: "@f1_9" });
  assert.deepEqual(keys, [{ text: "\uE007", win: nested }, { text: "hello", win: nested }]);
  assert.equal(target.focused, 2);
  assert.equal((await child._scroll({ target: "@f1_9", to: "bottom" })).scrollTop, 600);
  assert.equal((await child._scroll({ target: "@f1_9", to: "top" })).scrollTop, 0);
});

test("coordinate and untargeted keyboard input reject challenge controls through shadow roots", async () => {
  const child = new ZenAgentChild();
  child.contentWindow = {};
  child._nextFrame = async () => {};
  const element = (localName, attributes = {}, props = {}) => ({
    localName, getAttribute: name => attributes[name] ?? null, ...props,
  });
  const host = element("section");
  const wrapper = element("div", { class: "cf-turnstile" });
  const hiddenButton = element("button", {}, { parentElement: wrapper });
  const nestedHost = element("section");
  const challengeFrame = element("iframe", { title: "reCAPTCHA" });
  let active = host;
  let hit = host;
  host.openOrClosedShadowRoot = { elementFromPoint: () => nestedHost, activeElement: nestedHost };
  nestedHost.shadowRoot = { elementFromPoint: () => hiddenButton, activeElement: hiddenButton };
  child.document = { title: "Normal page", elementFromPoint: () => hit, get activeElement() { return active; } };
  const actions = [
    ["Click", { target: { x: 20, y: 30 } }], ["Hover", { target: { x: 20, y: 30 } }],
    ["Press", { key: "Enter" }], ["Type", { text: "hi" }],
  ];
  const mouseBefore = mouse.length, keysBefore = keys.length;
  for (const [action, data] of actions) await assert.rejects(child.receiveMessage({ name: "ZenAgent:" + action, data }), /Challenge interaction blocked/);
  active = hit = challengeFrame;
  for (const [action, data] of actions) await assert.rejects(child.receiveMessage({ name: "ZenAgent:" + action, data }), /Challenge interaction blocked/);
  assert.equal(mouse.length, mouseBefore);
  assert.equal(keys.length, keysBefore);
  active = hit = element("button");
  for (const [action, data] of actions) assert.equal((await child.receiveMessage({ name: "ZenAgent:" + action, data })).ok, true);
  assert.equal(mouse.length - mouseBefore, 3);
  assert.equal(keys.length - keysBefore, 2);
});

test("nested frame coordinates include both borders/padding and display-contents fallback", async () => {
  const child = new ZenAgentChild();
  const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const style = (element) => element.style ?? {};
  const outer = { innerWidth: 300, innerHeight: 300, getComputedStyle: style };
  const middle = { ...outer, parent: outer };
  const inner = { ...outer, parent: middle };
  let scrolls = 0;
  const frame = (win, starting, final, clientLeft, clientTop, paddingLeft, paddingTop) => ({
    ownerDocument: { defaultView: win }, clientLeft, clientTop, style: { paddingLeft, paddingTop },
    getBoundingClientRect() { return this.scrolled ? final : starting; },
    scrollIntoView() { this.scrolled = true; scrolls++; },
  });
  middle.frameElement = frame(outer, rect(500, 600, 100, 100), rect(100, 120, 100, 100), 2, 3, "4px", "5px");
  inner.frameElement = frame(middle, rect(20, 40, 60, 80), null, 1, 2, "3px", "4px");
  const element = {
    style: { display: "contents" }, ownerDocument: { defaultView: inner },
    getBoundingClientRect: () => rect(0, 0, 0, 0),
    children: [{ getBoundingClientRect: () => rect(4, 8, 6, 12) }],
  };
  child.contentWindow = outer;
  child._nextFrame = async () => {};
  child._resolveTarget = () => element;
  const coords = await child._ensureVisibleAndCoords("#target");
  assert.equal(scrolls, 1);
  assert.equal(coords.elWin, inner);
  assert.deepEqual([coords.x, coords.y], [137, 188]);
});

test("snapshot records ARIA and onclick containers without swallowing icon children", () => {
  const child = new ZenAgentChild();
  const makeNode = (tagName, attrs = {}, nodes = [], innerText = "", selectors = {}) => ({
    tagName, nodeType: 1, innerText,
    childNodes: nodes,
    getBoundingClientRect: () => ({ top: 1, left: 1, bottom: 10, right: 10, width: 9, height: 9 }),
    getAttribute: (name) => attrs[name] ?? null,
    hasAttribute: (name) => Object.hasOwn(attrs, name),
    querySelector: (selector) => selectors[selector] ?? null,
  });
  const iconLink = makeNode("a", {}, [], "", { "img[alt]": { getAttribute: () => "Home image" } });
  const namedButton = makeNode("button", {}, [], "", { "svg title": { textContent: "Search icon" } });
  const anonymousButton = makeNode("button");
  iconLink.nextSibling = namedButton;
  namedButton.nextSibling = anonymousButton;
  const menu = makeNode("div", { role: "menu" }, [iconLink, namedButton, anonymousButton]);
  child.document = { body: makeNode("div", { onclick: "" }, [menu]) };
  child.contentWindow = { innerWidth: 100, innerHeight: 100, getComputedStyle: () => ({}) };
  assert.deepEqual(child._scan().elements.map(({ role, name }) => [role, name]), [
    ["control", "(unnamed)"], ["menu", "(unnamed)"], ["link", "Home image"],
    ["button", "Search icon"], ["button", "(icon button)"],
  ]);
});

test("keyboard RPCs route to OOPIF; only navigational input tolerates destroyed query", async (t) => {
  const { bridge, win } = fixture(t);
  const tab = tabIn(win);
  const top = { currentWindowGlobal: { getActor: () => assert.fail("Unexpected top actor") } };
  tab.linkedBrowser.browsingContext = top;
  const target = "@f2_3";
  const seen = [];
  const actor = { sendQuery: async (name, params) => {
    seen.push([name, params.target]);
    if (name !== "ZenAgent:Type") throw new Error("actor destroyed before query response");
    return { ok: true };
  } };
  const wg = { getActor: () => actor };
  contexts.set(123, { top, currentWindowGlobal: wg });
  t.after(() => contexts.delete(123));
  bridge.frameMaps.set(tab.linkedBrowser, new Map([["f2", { id: 123, windowGlobal: wg }]]));
  const tabId = bridge._ensureTabId(tab);
  assert.equal((await bridge._dispatch("page.press", { tabId, target })).navigated, true);
  assert.equal((await bridge._dispatch("page.type", { tabId, target })).ok, true);
  assert.equal((await bridge._dispatch("page.fill", { tabId, target, submit: true })).navigated, true);
  await assert.rejects(bridge._dispatch("page.fill", { tabId, target }), /destroyed before query/);
  assert.deepEqual(seen, ["Press", "Type", "Fill", "Fill"].map((name) => [`ZenAgent:${name}`, target]));
});

test("folder operations attach empty children, unpin before add, flush and select safely before move", async (t) => {
  const { bridge, win } = fixture(t);
  const order = [];
  const tab = tabIn(win, { pinned: true });
  const parent = {
    id: "parent", tagName: "zen-folder",
    getAttribute: () => "home", contains: (node) => node.parentElement === parent.groupContainer,
    groupContainer: { lastElementChild: null, appendChild(node) { node.parentElement = this; } },
  };
  const makeGroup = (id, tagName) => {
    const attrs = new Map([["zen-workspace-id", "home"]]);
    return { id, tagName, tabs: [], isConnected: true,
      getAttribute: (key) => attrs.get(key), setAttribute: (key, val) => attrs.set(key, val),
      addTabs(tabs) { order.push("group-add"); this.tabs = tabs; tabs.forEach((item) => { item.group = this; }); },
    };
  };
  const child = makeGroup("child", "zen-folder");
  const group = makeGroup("group", "tab-group");
  const destination = { uuid: "destination", name: "2 Work" };
  const destContainer = { appendChild(node) { order.push("move"); node.parentElement = this; } };
  win.gZenFolders = { createFolder: () => child };
  win.gBrowser.tabs = [tab];
  win.gBrowser.unpinTab = (item) => { order.push("unpin"); item.pinned = false; };
  win.gBrowser.ungroupTab = (item) => { item.group = null; group.tabs = []; };
  win.gZenWorkspaces = {
    workspaceEnabled: true, getActiveWorkspace: () => ({ uuid: "home" }),
    getWorkspaces: () => [destination], changeWorkspace: async () => { order.push("switch"); },
    workspaceElement: (id) => id === "destination" ? {
      tabsContainer: destContainer, contains: (node) => node.parentElement === destContainer,
    } : { contains: () => true },
  };
  const imports = [];
  globalThis.ChromeUtils = { importESModule: (path) => {
    imports.push(path);
    if (imports.length === 1) throw new Error("module moved in this Gecko version");
    return { TabStateFlusher: { flush: () => order.push("flush") } };
  } };
  t.after(() => delete globalThis.ChromeUtils);
  bridge._findGroup = (_, id) => id === "parent" ? parent : group;
  bridge._selectSafeFallbackTab = async () => { order.push("fallback"); };
  const created = await bridge._dispatch("folder.create", { label: "new", parentFolderId: "parent" });
  assert.equal(created.folderId, "child");
  assert.equal(child.parentElement, parent.groupContainer);
  const tabId = bridge._ensureTabId(tab);
  tab.setAttribute("zen-workspace-id", "home");
  assert.equal((await bridge._dispatch("folder.addTabs", { folderId: "group", tabIds: [tabId, tabId] })).addedCount, 1);
  assert.deepEqual(order, ["unpin", "group-add", "flush"]);
  assert.deepEqual(imports, ["resource:///modules/sessionstore/TabStateFlusher.sys.mjs", "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs"]);
  assert.equal((await bridge._dispatch("folder.addTabs", { folderId: "group", tabIds: [tabId] })).addedCount, 0);
  order.length = 0;
  await bridge._dispatch("folder.moveToWorkspace", { folderId: "group", workspace: "🤖 2 Work", switchTo: true });
  assert.deepEqual(order, ["fallback", "move", "flush", "switch"]);
  assert.equal((await bridge._dispatch("folder.removeTabs", { tabIds: [tabId, tabId] })).removedCount, 1);
  assert.equal((await bridge._dispatch("folder.removeTabs", { tabIds: [tabId] })).removedCount, 0);
});

test("native upload validates all paths before sending File objects to the child", async (context) => {
  const { bridge, win } = fixture(context);
  const tab = tabIn(win);
  const tabId = bridge._ensureTabId(tab);
  const originalFile = globalThis.File;
  const created = [];
  class ParentFile extends Blob {
    constructor(path) { super([path]); this.name = path.split("/").at(-1); }
    static async createFromFileName(path) { const file = new ParentFile(path); created.push(file); return file; }
  }
  Cc["@mozilla.org/file/local;1"] = { createInstance: () => ({
    initWithPath(path) { this.path = path; }, exists() { return this.path !== "/missing"; }, isFile() { return this.path !== "/directory"; },
  }) };
  globalThis.File = ParentFile;
  context.after(() => { delete Cc["@mozilla.org/file/local;1"]; globalThis.File = originalFile; });
  const events = [];
  const doc = {};
  doc.defaultView = { document: doc, Event };
  const input = { isConnected: true, tagName: "INPUT", type: "file", multiple: false, ownerDocument: doc,
    matches: () => false, mozSetFileArray(files) { this.files = files; }, dispatchEvent(event) { events.push([event.type, event.bubbles]); } };
  const child = new ZenAgentChild();
  child.document = doc;
  child._resolveTarget = () => input;
  context.after(() => child.didDestroy());
  let prepared = 0;
  let committed = 0;
  const actor = { sendQuery: (name, data) => {
    if (name === "ZenAgent:PrepareUpload") {
      assert.equal(data.target, "@f2_1");
      assert.equal(data.files, undefined);
      prepared++;
    } else {
      assert.equal(name, "ZenAgent:UploadFiles");
      assert.equal(data.target, undefined);
      assert.ok(data.files.every(file => file instanceof ParentFile));
      committed++;
    }
    return child.receiveMessage({ name, data });
  } };
  const browser = tab.linkedBrowser;
  const top = browser.browsingContext = { currentWindowGlobal: {} };
  const windowGlobal = { innerWindowId: 42, documentURI: { spec: "https://frame.example.test/" }, getActor: () => actor };
  contexts.set(42, { top, currentWindowGlobal: windowGlobal });
  context.after(() => contexts.delete(42));
  bridge.frameMaps.set(browser, new Map([["f2", { id: 42, windowGlobal }]]));
  const upload = files => bridge._dispatch("page.uploadFiles", { tabId, target: "@f2_1", files });
  for (const path of ["/directory", "/missing", "relative", "/nul\0file"]) await assert.rejects(upload(["/valid.txt", path]), /absolute|regular file/);
  await assert.rejects(upload([]), /non-empty/);
  assert.equal(created.length, 0);
  assert.equal(prepared, 0);
  assert.equal(committed, 0);
  assert.deepEqual(await upload(["/valid.txt"]), { ok: true, count: 1, names: ["valid.txt"] });
  assert.equal(input.files[0], created[0]);
  await assert.rejects(upload(["/valid.txt", "/second.txt"]), /file count/);
  input.multiple = true;
  assert.deepEqual((await upload(["/valid.txt", "/second.txt"])).names, ["valid.txt", "second.txt"]);
  input.disabled = true;
  await assert.rejects(upload(["/valid.txt"]), /enabled file input/);
  input.disabled = false;
  doc.title = "Just a moment…";
  doc.querySelector = () => ({});
  await assert.rejects(upload(["/valid.txt"]), /Challenge interaction blocked/);
  assert.deepEqual(events, [["input", true], ["change", true], ["input", true], ["change", true]]);
  assert.equal(created.length, 3);
  assert.equal(committed, 2);
});

test("native upload sends no files after navigation, a frame swap, or an actor change", async (t) => {
  const { bridge, win } = fixture(t);
  const tab = tabIn(win);
  const tabId = bridge._ensureTabId(tab);
  const originalFile = globalThis.File;
  Cc["@mozilla.org/file/local;1"] = { createInstance: () => ({
    initWithPath(path) { this.path = path; }, exists: () => true, isFile: () => true,
  }) };
  t.after(() => { delete Cc["@mozilla.org/file/local;1"]; globalThis.File = originalFile; contexts.delete(27); });
  const browser = tab.linkedBrowser;
  const sent = [];
  const makeGlobal = (innerWindowId, host) => {
    const actor = { sendQuery: (name, data) => {
      if (name === "ZenAgent:PrepareUpload") {
        assert.equal(data.fileCount, 1);
        assert.equal(data.files, undefined);
        return { uploadToken: 1 };
      }
      sent.push([name, data]);
    } };
    return { innerWindowId, documentURI: { spec: "https://" + host + ".test/" }, getActor: () => actor };
  };
  for (const mode of ["top navigation", "frame navigation", "frame remap", "inner window ID", "document URI", "actor identity"]) {
    const started = deferred();
    const file = deferred();
    globalThis.File = { createFromFileName() { started.resolve(); return file.promise; } };
    const initial = makeGlobal(1, "initial");
    const top = browser.browsingContext = { currentWindowGlobal: makeGlobal(2, "top") };
    const frame = { top, currentWindowGlobal: initial };
    contexts.set(27, frame);
    const map = new Map([["f7", { id: 27, windowGlobal: initial }]]);
    bridge.frameMaps.set(browser, map);
    const target = mode === "top navigation" ? "#file" : "@f7_1";
    const upload = bridge._dispatch("page.uploadFiles", { tabId, target, files: ["/fixture.txt"] });
    await started.promise;
    const next = makeGlobal(3, "new-origin");
    if (mode === "top navigation") top.currentWindowGlobal = next;
    if (mode === "frame navigation") frame.currentWindowGlobal = next;
    if (mode === "frame remap") contexts.set(27, { top, currentWindowGlobal: initial });
    if (mode === "inner window ID") initial.innerWindowId++;
    if (mode === "document URI") initial.documentURI.spec = next.documentURI.spec;
    if (mode === "actor identity") initial.getActor = next.getActor;
    file.resolve(new Blob(["fixture"]));
    await assert.rejects(upload, /Upload aborted.*document changed/, mode);
  }
  assert.deepEqual(sent, []);
});

test("Zen selector upload rejects a same-origin iframe navigation or replacement before commit", async (t) => {
  const { bridge, win } = fixture(t);
  const tab = tabIn(win);
  const tabId = bridge._ensureTabId(tab);
  const originalFile = globalThis.File;
  Cc["@mozilla.org/file/local;1"] = { createInstance: () => ({
    initWithPath(path) { this.path = path; }, exists: () => true, isFile: () => true,
  }) };
  const child = new ZenAgentChild();
  t.after(() => {
    delete Cc["@mozilla.org/file/local;1"];
    globalThis.File = originalFile;
    child.didDestroy();
  });

  const calls = [];
  const makeDocument = (view, label) => {
    const doc = { defaultView: view, querySelectorAll: (selector) => selector === "#file" ? [input] : [] };
    const input = { isConnected: true, ownerDocument: doc, tagName: "INPUT", type: "file",
      mozSetFileArray: () => calls.push(label), dispatchEvent: (event) => calls.push(event.type) };
    view.document = doc;
    return doc;
  };
  const topDoc = { querySelectorAll: () => [] };
  topDoc.defaultView = { document: topDoc, Event };
  child.document = topDoc;
  child.contentWindow = topDoc.defaultView;
  const makeFrame = () => ({ nodeType: 1, localName: "iframe", isConnected: true, ownerDocument: topDoc });
  let commit;
  const actor = { sendQuery: (name, data) => {
    if (name === "ZenAgent:UploadFiles") commit = data;
    return child.receiveMessage({ name, data });
  } };
  const windowGlobal = { innerWindowId: 1, getActor: () => actor };
  tab.linkedBrowser.browsingContext = { currentWindowGlobal: windowGlobal };

  for (const mode of ["navigation", "replacement", "input replacement", "unchanged"]) {
    const frame = makeFrame();
    const view = { frameElement: frame, Event };
    frame.contentDocument = makeDocument(view, "original");
    const input = frame.contentDocument.querySelectorAll("#file")[0];
    topDoc.childNodes = [frame];
    const started = deferred();
    const file = deferred();
    globalThis.File = { createFromFileName() { started.resolve(); return file.promise; } };
    const uploading = bridge._dispatch("page.uploadFiles", { tabId, target: "#file", files: ["/fixture.txt"] });
    await started.promise;
    if (mode === "navigation") {
      frame.contentDocument = makeDocument(view, "navigated");
    } else if (mode === "replacement") {
      frame.isConnected = false;
      const nextFrame = makeFrame();
      nextFrame.contentDocument = makeDocument({ frameElement: nextFrame, Event }, "replacement");
      topDoc.childNodes = [nextFrame];
    } else if (mode === "input replacement") {
      input.isConnected = false;
      const nextInput = { ...input, isConnected: true, mozSetFileArray: () => calls.push("replacement input") };
      frame.contentDocument.querySelectorAll = () => [nextInput];
    }
    file.resolve(Object.assign(new Blob(["fixture"]), { name: "fixture.txt" }));
    if (mode === "unchanged") {
      assert.deepEqual(await uploading, { ok: true, count: 1, names: ["fixture.txt"] });
      assert.deepEqual(calls, ["original", "input", "change"]);
    } else {
      await assert.rejects(uploading, /Upload aborted/, mode);
      assert.deepEqual(calls, [], mode);
    }
    await assert.rejects(child.receiveMessage({ name: "ZenAgent:UploadFiles", data: commit }), /already used/);
  }
});

function browserTabs(win) {
  const listeners = new Map();
  Object.assign(win, {
    addEventListener(type, fn) { assert.ok(!listeners.has(type)); listeners.set(type, fn); },
    removeEventListener(type, fn) { assert.equal(listeners.get(type), fn); listeners.delete(type); },
  });
  const emit = (type, target, detail, isTrusted = false) => listeners.get(type)?.({ target, detail, isTrusted });
  const make = (wsId, props = {}) => {
    const tab = tabIn(win, props);
    tab.linkedBrowser.browsingContext ??= { opener: null };
    tab.setAttribute("zen-workspace-id", wsId);
    win.gBrowser.tabs.push(tab);
    return tab;
  };
  let selected;
  const closed = [];
  Object.assign(win.gBrowser, { tabContainer: {},
    addTab: () => make(win.gZenWorkspaces.getActiveWorkspace().uuid),
    removeTab(tab, options) {
      assert.equal(options.closeWindowWithLastTab, false);
      assert.equal(tab.closing, false);
      tab.closing = true;
      closed.push(tab);
      emit("TabClose", tab);
    },
  });
  Object.defineProperty(win.gBrowser, "selectedTab", { get: () => selected, set(tab) {
    const previousTab = selected;
    selected = tab;
    emit("TabSelect", tab, { previousTab });
  } });
  win.gZenWorkspaces.moveTabToWorkspace = (tab, wsId) => tab.setAttribute("zen-workspace-id", wsId);
  return { make, emit, closed, listeners };
}

async function openIn(bridge, workspaceId, clientId, options = {}) {
  const { tabId } = await bridge._dispatch("tab.open", { workspaceId, clientId, waitLoad: false, ...options });
  return bridge.tabsById.get(tabId).deref();
}

test("Zen keeps an ephemeral workspace containing untracked tabs or Essentials in any window", async (t) => {
  const { bridge, win, spaces, removed } = workspaceFixture(t);
  const { make, closed } = browserTabs(win);
  win.gBrowser.selectedTab = make("home");
  const second = { document: chromeDocument(), gBrowser: { tabs: [] }, gZenWorkspaces: { ...win.gZenWorkspaces } };
  windows.push(second);
  const other = browserTabs(second);
  for (const type of ["untracked", "essential"]) {
    const { workspaceId } = await bridge._dispatch("workspace.enter", { name: type, clientId: "one" });
    const owned = await openIn(bridge, workspaceId, "one");
    const user = other.make(workspaceId);
    if (type === "essential") user.setAttribute("zen-essential", "true");
    second.gZenWorkspaces.allStoredTabs = [user];
    second.gBrowser.tabs.length = 0;
    const result = await bridge._dispatch("workspace.complete", { workspaceId, clientId: "one" });
    assert.deepEqual(result, { ok: true, removed: false, removedUuid: null, keptReason: "user_tabs_present" });
    assert.equal(owned.closing, true);
    assert.equal(user.closing, false);
    assert.ok(spaces.has(workspaceId));
  }
  assert.equal(closed.length, 2);
  assert.deepEqual(other.closed, []);
  assert.deepEqual(removed, []);
});

test("Zen rechecks workspace contents after switching away and before native deletion", async (t) => {
  const { bridge, win, spaces, removed } = workspaceFixture(t);
  const { make } = browserTabs(win);
  win.gBrowser.selectedTab = make("home");
  const change = win.gZenWorkspaces.changeWorkspace;
  const { workspaceId } = await bridge._dispatch("workspace.enter", { name: "Racing close", clientId: "one", switchTo: true });
  const owned = await openIn(bridge, workspaceId, "one");
  let user;
  win.gZenWorkspaces.changeWorkspace = async (workspace) => { await change(workspace); user = make(workspaceId); };
  const result = await bridge._dispatch("workspace.complete", { workspaceId, clientId: "one" });
  assert.equal(result.keptReason, "user_tabs_present");
  assert.equal(owned.closing, true);
  assert.equal(user.closing, false);
  assert.ok(spaces.has(workspaceId));
  assert.deepEqual(removed, []);
});

test("Zen tab moves transfer ownership and source cleanup checks live membership", async (t) => {
  const { bridge, win, spaces, removed } = workspaceFixture(t);
  const { make, closed } = browserTabs(win);
  win.gBrowser.selectedTab = make("home");
  const { workspaceId: source } = await bridge._dispatch("workspace.enter", { name: "Source", clientId: "one" });
  const { workspaceId: destination } = await bridge._dispatch("workspace.enter", { name: "Destination", clientId: "one" });
  const toKeep = await openIn(bridge, source, "one");
  const toLease = await openIn(bridge, source, "one");
  const movedInUi = await openIn(bridge, source, "one");
  await bridge._dispatch("tab.moveToWorkspace", { tabIds: [bridge._ensureTabId(toKeep)], workspaceId: "home" });
  await bridge._dispatch("tab.moveToWorkspace", { tabIds: [bridge._ensureTabId(toLease)], workspaceId: destination });
  win.gZenWorkspaces.moveTabToWorkspace(movedInUi, "home");
  assert.deepEqual([bridge.tabOwners.get(toKeep).wsId, bridge.tabOwners.get(toKeep).promoted], ["home", true]);
  assert.deepEqual([bridge.tabOwners.get(toLease).wsId, bridge.tabOwners.get(toLease).promoted], [destination, false]);
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId: source, clientId: "one" })).removed, true);
  assert.deepEqual(closed, []);
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId: destination, clientId: "one" })).removed, true);
  assert.deepEqual(closed, [toLease]);
  assert.ok(spaces.has("home"));
  assert.deepEqual(removed, [source, destination]);
});

test("Zen folder moves transfer Agent tabs before the destination lease is released", async (t) => {
  const { bridge, win, removed } = workspaceFixture(t);
  const { make, closed } = browserTabs(win);
  win.gBrowser.selectedTab = make("home");
  for (const [kind, switchTo] of [["zen-folder", true], ["zen-folder", false], ["tab-group", false]]) {
    const { workspaceId: source } = await bridge._dispatch("workspace.enter", { name: "Source", clientId: "one" });
    const { workspaceId: destination } = await bridge._dispatch("workspace.enter", { name: "Destination", clientId: "one" });
    const moved = [await openIn(bridge, source, "one"), await openIn(bridge, source, "one")];
    const staying = await openIn(bridge, source, "one");
    const folder = tabIn(win, { id: "group", tagName: kind, tabs: moved });
    folder.setAttribute("zen-workspace-id", source);
    for (const tab of moved) tab.group = folder;
    win.document.querySelectorAll = (tag) => tag === kind ? [folder] : [];
    const container = { insertBefore(node) { node.parentElement = this; }, appendChild(node) { node.parentElement = this; } };
    win.gZenWorkspaces.workspaceElement = (id) => id === destination ? {
      pinnedTabsContainer: container, tabsContainer: container,
      contains: (node) => node.parentElement === container || node.group?.parentElement === container,
    } : {};
    win.gZenFolders = { changeFolderToSpace(group, wsId, { hasDndSwitch }) {
      if (!hasDndSwitch) container.insertBefore(group);
      group.setAttribute("zen-workspace-id", wsId);
      for (const tab of group.tabs) tab.setAttribute("zen-workspace-id", wsId);
    } };
    await bridge._dispatch("folder.moveToWorkspace", { folderId: folder.id, workspaceId: destination, switchTo });
    for (const tab of moved) assert.deepEqual(bridge.tabOwners.get(tab), { wsId: destination, clientId: "one", win, promoted: false });
    assert.equal(bridge.tabOwners.get(staying).wsId, source);
    assert.equal((await bridge._dispatch("workspace.complete", { workspaceId: destination, clientId: "one" })).removed, true);
    assert.deepEqual(closed.splice(0), moved);
    assert.equal((await bridge._dispatch("workspace.complete", { workspaceId: source, clientId: "one" })).removed, true);
    assert.deepEqual(closed.splice(0), [staying]);
    assert.deepEqual(removed.splice(0), [destination, source]);
    win.gZenWorkspaces.workspaceElement = () => ({});
  }
});

test("explicit Zen opens enroll a lease in existing user and temporary workspaces", async (t) => {
  const { bridge, win, spaces, removed } = workspaceFixture(t);
  const { make, closed } = browserTabs(win);
  win.gBrowser.selectedTab = make("home");
  const inHome = await openIn(bridge, "home", "one");
  assert.equal(bridge.tabOwners.get(inHome).promoted, false);
  assert.ok(bridge.ephemeralWorkspaces.get("home").leases.has("one"));
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId: "home", clientId: "one" })).keptReason, "not_bridge_owned");
  assert.deepEqual(closed, [inHome]);
  assert.ok(spaces.has("home"));
  assert.deepEqual(removed, []);
  const { workspaceId } = await bridge._dispatch("workspace.enter", { name: "Shared", clientId: "one" });
  const inShared = await openIn(bridge, workspaceId, "two");
  assert.equal(bridge.tabOwners.get(inShared).promoted, false);
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId, clientId: "two" })).remainingLeases, 1);
  assert.deepEqual(closed, [inHome, inShared]);
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId, clientId: "one" })).removed, true);
});

test("Zen tracks web popups by opener context and ignores relatedToCurrent tabs", async (t) => {
  const { bridge, win } = workspaceFixture(t);
  const { make, emit, closed } = browserTabs(win);
  const { workspaceId } = await bridge._dispatch("workspace.enter", { name: "Agent", clientId: "one", switchTo: true });
  const parent = await openIn(bridge, workspaceId, "one");
  win.gBrowser.selectedTab = parent;
  const related = make(workspaceId, { openerTab: parent });
  emit("TabOpen", related);
  assert.equal(bridge.tabOwners.has(related), false);
  const webPopup = make("home");
  webPopup.linkedBrowser.browsingContext.opener = { top: parent.linkedBrowser.browsingContext };
  emit("TabOpen", webPopup);
  await bridge.workspaceQueue;
  assert.equal(webPopup.getAttribute("zen-workspace-id"), workspaceId);
  assert.equal(bridge.tabOwners.get(webPopup).clientId, "one");
  await bridge._dispatch("workspace.complete", { workspaceId, clientId: "one" });
  assert.deepEqual(closed, [parent, webPopup]);
  assert.equal(related.closing, false);
});

test("Zen isolates an implicit-noopener popup before native foreground routing", async (t) => {
  const { bridge, win } = workspaceFixture(t);
  const { make, emit, closed } = browserTabs(win);
  const personal = make("home");
  win.gBrowser.selectedTab = personal;
  const foregroundSelections = [];
  let seenAtTabOpen;
  const nativeAddTab = win.gBrowser.addTab = (_, options) => {
    const popup = make("home", { openerTab: options.openerBrowser ? parent :
      options.relatedToCurrent ? win.gBrowser.selectedTab : null });
    emit("TabOpen", popup, { ...options.eventDetail, fromExternal: options.fromExternal });
    seenAtTabOpen = popup.getAttribute("zen-workspace-id");
    if (!options.inBackground || !options.skipRoute) {
      foregroundSelections.push(popup);
      win.gBrowser.selectedTab = popup;
    }
    return popup;
  };
  const { workspaceId } = await bridge._dispatch("workspace.enter", { name: "Agent", clientId: "one" });
  const parent = await openIn(bridge, workspaceId, "one");
  const popup = win.gBrowser.addTab("https://agent.example/child", {
    openWindowInfo: { parent: { top: parent.linkedBrowser.browsingContext }, forceNoOpener: true },
    openerBrowser: parent.linkedBrowser,
    inBackground: false,
    relatedToCurrent: true,
  });

  assert.equal(popup.linkedBrowser.browsingContext.opener, null);
  assert.equal(seenAtTabOpen, workspaceId);
  assert.equal(bridge.tabOwners.get(popup).clientId, "one");
  assert.deepEqual(foregroundSelections, []);
  assert.equal(win.gBrowser.selectedTab, personal);
  assert.equal(win.gZenWorkspaces.getActiveWorkspace().uuid, "home");
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId, clientId: "one" })).removed, true);
  assert.deepEqual(closed, [parent, popup]);
  assert.equal(win.gBrowser.selectedTab, personal);
  bridge.stop();
  assert.equal(win.gBrowser.addTab, nativeAddTab);
});

test("Zen leaves a relatedToCurrent user HTTPS tab alone during an active 30s eval", async (t) => {
  const { bridge, win } = workspaceFixture(t);
  const { make, emit, closed } = browserTabs(win);
  const home = make("home");
  win.gBrowser.selectedTab = home;
  const addTab = win.gBrowser.addTab;
  const seenOptions = [];
  win.gBrowser.addTab = (uri, options) => {
    if (!uri.startsWith("https://user.example/")) return addTab(uri, options);
    seenOptions.push(options);
    const related = make("home", { openerTab: win.gBrowser.selectedTab });
    related.linkedBrowser.currentURI.spec = uri;
    emit("TabOpen", related, { fromExternal: options.fromExternal });
    return related;
  };
  const { workspaceId } = await bridge._dispatch("workspace.enter", { name: "Agent", clientId: "one", switchTo: true });
  const parent = await openIn(bridge, workspaceId, "one");
  win.gBrowser.selectedTab = parent;
  const started = deferred();
  const evaluation = deferred();
  const actor = { sendQuery: (name, data) => {
    assert.equal(name, "ZenAgent:Eval");
    assert.equal(data.timeoutMs, 30_000);
    started.resolve();
    return evaluation.promise;
  } };
  parent.linkedBrowser.browsingContext.currentWindowGlobal = { getActor: () => actor };
  const evaluating = bridge._dispatch("page.eval", { tabId: bridge._ensureTabId(parent), expr: "pending", timeoutMs: 30_000 });
  await started.promise;
  const foregroundOptions = { relatedToCurrent: true, triggeringPrincipal: { isSystemPrincipal: true }, inBackground: false };
  const user = win.gBrowser.addTab("https://user.example/ordinary", foregroundOptions);
  const middleClickOptions = { relatedToCurrent: true, openerBrowser: parent.linkedBrowser,
    triggeringPrincipal: { isContentPrincipal: true }, inBackground: true, referrerInfo: { originalReferrer: {} } };
  const userMiddleClick = win.gBrowser.addTab("https://user.example/middle-click", middleClickOptions);
  await win.gZenWorkspaces.changeWorkspace(win.gZenWorkspaces.getWorkspaces().find(space => space.uuid === "home"));
  win.gBrowser.selectedTab = home;
  const userFromHome = win.gBrowser.addTab("https://user.example/from-home", foregroundOptions);
  const userTabs = [user, userMiddleClick, userFromHome];
  const claimedDuringEval = userTabs.some(tab => bridge.tabOwners.has(tab));
  evaluation.resolve({ ok: true });
  await evaluating;
  assert.equal(claimedDuringEval, false);
  for (const [index, options] of [foregroundOptions, middleClickOptions, foregroundOptions].entries()) {
    assert.equal(seenOptions[index], options);
  }

  await bridge.workspaceQueue;
  await bridge._dispatch("workspace.complete", { workspaceId, clientId: "one" });
  assert.deepEqual(closed, [parent]);
  for (const tab of userTabs) {
    assert.equal(tab.getAttribute("zen-workspace-id"), "home");
    assert.equal(tab.closing, false);
  }
});

test("Zen popup isolation respects tab and workspace switches during the wait", async (t) => {
  const { bridge, win, spaces } = workspaceFixture(t);
  const { make, emit } = browserTabs(win);
  const personal = make("home"), anotherHome = make("home");
  win.gBrowser.selectedTab = personal;
  const { workspaceId } = await bridge._dispatch("workspace.enter", { name: "Origin", clientId: "one" });
  const parent = await openIn(bridge, workspaceId, "one");
  const route = { uuid: "route" }, work = { uuid: "work" };
  spaces.set(route.uuid, route);
  spaces.set(work.uuid, work);
  const workTab = make(work.uuid);
  for (const [destination, selection] of [[work, workTab], [spaces.get("home"), anotherHome], [work, null]]) {
    await win.gZenWorkspaces.changeWorkspace(spaces.get("home"));
    win.gBrowser.selectedTab = personal;
    const popup = make(route.uuid, { openerTab: parent });
    popup.linkedBrowser.browsingContext.opener = parent.linkedBrowser.browsingContext;
    emit("TabOpen", popup);
    await win.gZenWorkspaces.changeWorkspace(route);
    win.gBrowser.selectedTab = popup;
    await win.gZenWorkspaces.changeWorkspace(destination);
    if (selection) win.gBrowser.selectedTab = selection;
    await bridge.workspaceQueue;
    assert.equal(win.gZenWorkspaces.getActiveWorkspace().uuid, destination.uuid);
    assert.equal(win.gBrowser.selectedTab, selection ?? popup);
    assert.equal(popup.getAttribute("zen-workspace-id"), workspaceId);
  }
});

test("Zen cancels popup restoration when the user activates the pending popup", async (t) => {
  const { bridge, win, spaces } = workspaceFixture(t);
  const { make, emit } = browserTabs(win);
  const personal = make("home");
  win.gBrowser.selectedTab = personal;
  const { workspaceId } = await bridge._dispatch("workspace.enter", { name: "Origin", clientId: "one" });
  const parent = await openIn(bridge, workspaceId, "one");
  const route = { uuid: "route" };
  spaces.set(route.uuid, route);
  for (const activate of ["later TabSelect", "click already-selected popup"]) {
    await win.gZenWorkspaces.changeWorkspace(spaces.get("home"));
    win.gBrowser.selectedTab = personal;
    const popup = make(route.uuid);
    popup.linkedBrowser.browsingContext.opener = parent.linkedBrowser.browsingContext;
    const waiting = deferred();
    const resume = deferred();
    const nativeSleep = bridge._sleep;
    bridge._sleep = async (ms) => {
      assert.equal(ms, 0);
      waiting.resolve();
      await resume.promise;
    };
    emit("TabOpen", popup);
    const routing = win.gZenWorkspaces.changeWorkspace(route);
    if (activate === "click already-selected popup") win.gBrowser.selectedTab = popup;
    await routing;
    await waiting.promise;
    if (activate === "later TabSelect") win.gBrowser.selectedTab = popup;
    else emit("mousedown", { closest: () => popup }, null, true);
    resume.resolve();
    await bridge.workspaceQueue;
    bridge._sleep = nativeSleep;
    assert.equal(win.gZenWorkspaces.getActiveWorkspace().uuid, route.uuid, activate);
    assert.equal(win.gBrowser.selectedTab, popup, activate);
    assert.equal(popup.getAttribute("zen-workspace-id"), workspaceId);
  }
});

test("TabOpen isolates popups after Zen routes and selects them; existing and new windows detach all listeners", async (context) => {
  const { bridge, win, spaces } = workspaceFixture(context);
  const route = { uuid: "route", name: "Route" };
  spaces.set(route.uuid, route);
  const { make, emit, closed, listeners } = browserTabs(win);
  const personal = make("home"), fallback = make("home"), essential = make("home");
  essential.setAttribute("zen-essential", "true");
  win.gBrowser.selectedTab = personal;
  const observer = new Map();
  context.mock.method(Services.obs, "addObserver", (entry, topic) => observer.set(topic, entry));
  context.mock.method(Services.obs, "removeObserver", (entry, topic) => {
    assert.equal(observer.get(topic), entry);
    observer.delete(topic);
  });
  bridge.start();
  const { workspaceId } = await bridge._dispatch("workspace.enter", { name: "Popups", clientId: "first" });
  await bridge._dispatch("workspace.enter", { name: "Popups", clientId: "second" });
  const parent = await openIn(bridge, workspaceId, "first");
  const other = await openIn(bridge, workspaceId, "second");
  const userChild = make("home", { owner: parent, openerTab: personal });
  const unrelated = make("home", { owner: parent });
  const essentialPopup = make("home", { openerTab: parent });
  essentialPopup.setAttribute("zen-essential", "true");
  for (const tab of [userChild, unrelated, essentialPopup]) emit("TabOpen", tab);
  assert.ok([userChild, unrelated, essentialPopup].every(tab => !bridge.tabOwners.has(tab)));

  const popup = make("home", { openerTab: parent, owner: personal });
  popup.linkedBrowser.browsingContext.opener = { top: parent.linkedBrowser.browsingContext };
  emit("TabOpen", popup);
  // Gecko adds the tab before selecting it. Zen may route it again before switching spaces.
  popup.setAttribute("zen-workspace-id", route.uuid);
  const routing = win.gZenWorkspaces.changeWorkspace(route);
  win.gBrowser.selectedTab = popup;
  await routing;
  await bridge.workspaceQueue;
  assert.equal(popup.getAttribute("zen-workspace-id"), workspaceId);
  assert.equal(bridge.tabOwners.get(popup).clientId, "first");
  assert.equal(win.gZenWorkspaces.getActiveWorkspace().uuid, "home");
  assert.equal(win.gBrowser.selectedTab, personal);

  const sameSpacePopup = make("home", { openerTab: popup });
  sameSpacePopup.linkedBrowser.browsingContext.opener = popup.linkedBrowser.browsingContext;
  emit("TabOpen", sameSpacePopup);
  win.gBrowser.selectedTab = sameSpacePopup;
  await bridge.workspaceQueue;
  assert.equal(win.gBrowser.selectedTab, personal);
  const staleId = bridge._ensureTabId(sameSpacePopup);
  win.gBrowser.removeTab(sameSpacePopup, { closeWindowWithLastTab: false });
  assert.equal(bridge.tabOwners.has(sameSpacePopup), false);
  assert.equal(bridge.tabsById.has(staleId), false);

  const alreadySelected = make(route.uuid, { openerTab: parent });
  await win.gZenWorkspaces.changeWorkspace(route);
  win.gBrowser.selectedTab = alreadySelected;
  alreadySelected.linkedBrowser.browsingContext.opener = parent.linkedBrowser.browsingContext;
  emit("TabOpen", alreadySelected);
  await bridge.workspaceQueue;
  assert.equal(win.gZenWorkspaces.getActiveWorkspace().uuid, "home");
  assert.equal(win.gBrowser.selectedTab, personal);
  assert.equal(alreadySelected.getAttribute("zen-workspace-id"), workspaceId);

  const secondWindow = { gBrowser: { tabs: [] }, document: chromeDocument(), gZenWorkspaces: { ...win.gZenWorkspaces } };
  const secondTabs = browserTabs(secondWindow);
  const secondPersonal = secondTabs.make("home");
  secondWindow.gBrowser.selectedTab = secondPersonal;
  windows.push(secondWindow);
  const newWindow = observer.get("browser-delayed-startup-finished");
  newWindow.observe(secondWindow);
  newWindow.observe(secondWindow);
  const secondPopup = secondTabs.make("home", { openerTab: parent });
  secondPopup.linkedBrowser.browsingContext.opener = parent.linkedBrowser.browsingContext;
  secondTabs.emit("TabOpen", secondPopup);
  await bridge.workspaceQueue;
  assert.equal(secondPopup.getAttribute("zen-workspace-id"), workspaceId);
  assert.equal(bridge.tabOwners.get(secondPopup).win, secondWindow);
  assert.equal(secondWindow.gBrowser.selectedTab, secondPersonal);

  const queued = make("home", { openerTab: parent });
  queued.linkedBrowser.browsingContext.opener = parent.linkedBrowser.browsingContext;
  emit("TabOpen", queued);
  await bridge._dispatch("ownership.set", { owner: "user" });
  win.gBrowser.selectedTab = fallback;
  const duringTakeover = make("home", { openerTab: parent });
  duringTakeover.linkedBrowser.browsingContext.opener = parent.linkedBrowser.browsingContext;
  emit("TabOpen", duringTakeover);
  await bridge.workspaceQueue;
  assert.equal(queued.getAttribute("zen-workspace-id"), "home");
  assert.ok(!bridge.tabOwners.has(duringTakeover));
  assert.equal(win.gBrowser.selectedTab, fallback);
  await assert.rejects(bridge._dispatch("workspace.complete", { workspaceId, clientId: "first" }), { pausedByUser: true });
  win.document.getElementById("zen-agent-bridge-pill").querySelector(".zab-toggle").click();
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId, clientId: "first" })).remainingLeases, 1);
  assert.deepEqual(closed, [sameSpacePopup, parent, popup, alreadySelected]);
  assert.equal(queued.closing, false);
  assert.deepEqual(secondTabs.closed, [secondPopup]);
  assert.ok([personal, fallback, essential, essentialPopup, userChild, unrelated, other, duringTakeover].every(tab => !tab.closing));

  const pending = make("home", { openerTab: other });
  pending.linkedBrowser.browsingContext.opener = other.linkedBrowser.browsingContext;
  emit("TabOpen", pending);
  bridge.stop();
  await bridge.workspaceQueue;
  assert.equal(pending.getAttribute("zen-workspace-id"), "home");
  assert.equal(bridge.tabOwners.size, 0);
  assert.equal(listeners.size, 0);
  assert.equal(secondTabs.listeners.size, 0);
  assert.equal(observer.size, 0);
});

for (const mode of ["workspace.keep", "keepWorkspace", "autoClose: false", "tab.open keep"]) {
  test("Zen promotion preserves tabs and workspace via " + mode, async (context) => {
    const { bridge, win, spaces } = workspaceFixture(context);
    const { make, closed } = browserTabs(win);
    win.gBrowser.selectedTab = make("home");
    const { workspaceId } = await bridge._dispatch("workspace.enter", { name: "Promoted", clientId: "first" });
    await bridge._dispatch("workspace.enter", { name: "Promoted", clientId: "second" });
    const first = await openIn(bridge, workspaceId, "first", { keep: mode === "tab.open keep" });
    const second = await openIn(bridge, workspaceId, "second");
    if (mode === "workspace.keep") {
      assert.deepEqual(await bridge._dispatch("workspace.keep", { workspaceId, clientId: "first" }), { kept: true });
    } else if (mode === "autoClose: false") {
      await bridge._dispatch("workspace.enter", { uuid: workspaceId, clientId: "first", autoClose: false });
    }
    // A normal re-enter renews the lease without undoing an earlier promotion.
    await bridge._dispatch("workspace.enter", { uuid: workspaceId, clientId: "first" });
    const keepNew = mode === "workspace.keep" || mode === "autoClose: false";
    const newer = await openIn(bridge, workspaceId, "first");
    const meta = bridge.ephemeralWorkspaces.get(workspaceId);
    meta.leases.get("second").deadline = Date.now() - 1;
    await bridge._queueWorkspace(() => bridge._reclaimWorkspace(workspaceId, meta));
    assert.deepEqual(closed, [second]);
    const result = await bridge._dispatch("workspace.complete", { workspaceId, clientId: "first", keepWorkspace: mode === "keepWorkspace" });
    assert.equal(result.keptReason, mode === "tab.open keep" ? "kept_tabs_present" : "requested");
    assert.equal(first.closing, false);
    assert.equal(newer.closing, !keepNew && mode !== "keepWorkspace");
    assert.ok(spaces.has(workspaceId));
    assert.equal(bridge.ephemeralWorkspaces.has(workspaceId), false);
  });
}

test("Zen persistent user workspace reclaims only runner tabs and can prune a separate empty bridge workspace", async (context) => {
  const { bridge, win, spaces, removed } = workspaceFixture(context);
  const { make, closed } = browserTabs(win);
  const personal = make("home");
  win.gBrowser.selectedTab = personal;
  const workspaceId = "home";
  await bridge._dispatch("workspace.enter", { uuid: workspaceId, clientId: "first" });
  await bridge._dispatch("workspace.enter", { uuid: workspaceId, clientId: "second" });
  const first = await openIn(bridge, workspaceId, "first");
  const second = await openIn(bridge, workspaceId, "second");
  const separate = await bridge._dispatch("workspace.enter", { name: "Separate", clientId: "first" });
  const separateTab = await openIn(bridge, separate.workspaceId, "first");
  const essential = await openIn(bridge, workspaceId, "second");
  essential.setAttribute("zen-essential", "true");
  await bridge._dispatch("workspace.complete", { workspaceId, clientId: "first" });
  assert.deepEqual(closed, [first]);
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId, clientId: "second" })).keptReason, "not_bridge_owned");
  assert.deepEqual(closed, [first, second]);
  assert.equal(separateTab.closing, false);
  assert.ok(spaces.has(workspaceId));
  assert.equal(win.gBrowser.selectedTab, personal);
  const empty = await bridge._dispatch("workspace.enter", { name: "Empty", clientId: "first" });
  assert.equal((await bridge._dispatch("workspace.complete", { workspaceId: empty.workspaceId, clientId: "first" })).closedTabs, 0);
  assert.deepEqual(removed, [empty.workspaceId]);
});

test("Zen trusted fill and submit share a single settling wait and clean up the sandbox", async (context) => {
  const child = new ZenAgentChild();
  const order = [];
  const document = { hidden: false };
  class Field {
    ownerDocument = document;
    tagName = "INPUT";
    type = "text";
    get value() { return this.current || ""; }
    set value(value) { this.current = value; }
    focus() { document.activeElement = this; }
    getRootNode() { return document; }
    dispatchEvent(event) { order.push(event.type); }
  }
  const field = new Field();
  child.contentWindow = {};
  child._ensureVisibleAndCoords = async (target, noCoords) => {
    assert.equal(noCoords, false);
    return { el: field, x: 12, y: 20, elWin: child.contentWindow };
  };
  child._nextFrame = async () => order.push("frame");
  globalThis.Cu = { Sandbox: () => ({ HTMLInputElement: Field, Event, InputEvent: Event }),
    evalInSandbox: runInNewContext, nukeSandbox: () => order.push("nuke") };
  context.after(() => { delete globalThis.Cu; });
  context.mock.method(gecko.wdEvent, "sendKeys", () => order.push("submit"));
  context.mock.method(gecko.wdEvent, "synthesizeMouseAtPoint", async (x, y, event) => order.push(event.type || "click"));
  assert.equal((await child._fill({ target: "#field", value: "value", trusted: true, submit: true })).value, "value");
  assert.deepEqual(order, ["mousemove", "click", "input", "change", "nuke", "submit", "frame"]);
});
