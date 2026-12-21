import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { test } from "node:test";
import { Controller } from "../extension/controller.mjs";
import { HOST_NAME, LEASE_MS, VERSION } from "../extension/shared.mjs";

globalThis.crypto ??= webcrypto;
const first = "runner-one";
const second = "runner-two";

function fakeFirefox() {
  let nextTab = 20, nextWindow = 10, nextGroup = 30;
  let focused = 1;
  const calls = [];
  const clone = (value) => structuredClone(value);
  const store = (data = {}) => ({
    async get(keys) { return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((key) => [key, clone(data[key])])); },
    async set(values) { Object.assign(data, clone(values)); },
  });
  const windows = new Map([[1, { id: 1, type: "normal", incognito: false }]]);
  const tabs = new Map([[1, { id: 1, windowId: 1, groupId: -1, incognito: false, active: true, status: "complete", url: "https://user.example/" }],
    [2, { id: 2, windowId: 1, groupId: -1, incognito: false, active: false, status: "complete", url: "https://user.example/keep" }]]);
  const groups = new Map();
  const docs = new Map();
  const contents = new Map();
  const get = (id) => {
    if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`);
    return tabs.get(id);
  };
  const focusTab = (id) => { for (const tab of tabs.values()) if (tab.windowId === get(id).windowId) tab.active = tab.id === id; };
  const makeTab = ({ active, url, windowId }) => {
    calls.push(["tabs.create", { active, url, windowId }]);
    const tab = { id: ++nextTab, active, windowId, url, incognito: false, discarded: false, pinned: false, groupId: -1, status: "complete", title: "Fixture" };
    tabs.set(tab.id, tab);
    if (active) focusTab(tab.id);
    return clone(tab);
  };
  const api = {
    runtime: { id: "test-extension" }, storage: { session: store(), local: store() },
    windows: {
      async get(id) { if (!windows.has(id)) throw new Error("No window"); return clone(windows.get(id)); },
      async getLastFocused() { return clone(windows.get(focused)); },
      async getAll() { return [...windows.values()].map(clone); },
      async create(props) { calls.push(["windows.create", props]); const window = { id: ++nextWindow, incognito: false, ...props };
        windows.set(window.id, window); return { ...window, tabs: [makeTab({ active: true, url: props.url, windowId: window.id })] }; },
      async update(id, props) { calls.push(["windows.update", id, props]); if (props.focused) focused = id; return clone(windows.get(id)); },
    },
    tabs: {
      async create(props) { return makeTab(props); },
      async get(id) { return clone(get(id)); },
      async query(query) { return [...tabs.values()].filter((tab) => Object.entries(query).every(([name, value]) => tab[name] === value)).map(clone); },
      async group({ tabIds, createProperties, groupId }) {
        const id = groupId ?? ++nextGroup;
        if (!groups.has(id)) groups.set(id, { id, title: "", color: "grey", collapsed: false, windowId: createProperties.windowId });
        for (const tabId of tabIds) get(tabId).groupId = id;
        return id;
      },
      async ungroup(ids) { for (const id of ids) get(id).groupId = -1; },
      async move(id, { windowId }) { get(id).windowId = windowId; get(id).groupId = -1; },
      async remove(ids) {
        for (const id of Array.isArray(ids) ? ids : [ids]) {
          if (!tabs.delete(id)) throw new Error(`No tab with id: ${id}`);
          calls.push(["tabs.remove", id]);
        }
      },
      async update(id, props) { calls.push(["tabs.update", id, props]); if (props.active) focusTab(id); return clone(Object.assign(get(id), props)); },
      async discard(id) { if (get(id).refuseDiscard) return clone(get(id)); return clone(Object.assign(get(id), { discarded: true })); },
      async sendMessage(id, message, route) {
        if (message.channel === "firefox-agent-pill") return true;
        calls.push(["page", id, message.operation, route, message.args]);
        const content = contents.get(route.documentId || route.frameId);
        if (!content) throw new Error("Document missing");
        return { ok: true, result: content(message.operation, message.args) };
      },
    },
    tabGroups: {
      async query() { return [...groups.values()].map(clone); },
      async get(id) { if (!groups.has(id)) throw new Error("No group"); return clone(groups.get(id)); },
      async update(id, props) { return clone(Object.assign(groups.get(id), props)); },
    },
    webNavigation: { async getAllFrames({ tabId }) { return clone(docs.get(tabId) || []); } },
  };
  return { api, calls, tabs, windows, groups, docs, contents };
}

test("popup reports a pong-backed connection and cannot unlock a persisted takeover", async (t) => {
  const { api, calls, tabs, docs } = fakeFirefox();
  const events = () => ({ addListener(listener) { this.listener = listener; } });
  const links = [];
  const schedule = globalThis.setTimeout;
  const timers = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    const timer = schedule(callback, delay, ...args);
    timers.push(timer);
    return timer;
  });
  t.mock.method(globalThis, "setInterval", () => undefined);
  t.after(() => {
    timers.forEach(clearTimeout);
    delete globalThis.browser;
  });
  Object.assign(api.runtime, {
    onStartup: events(), onInstalled: events(), onMessage: events(),
    connectNative(name) {
      assert.equal(name, HOST_NAME);
      const link = { onDisconnect: events(), onMessage: events(), sent: [], postMessage(message) { this.sent.push(message); } };
      links.push(link);
      return link;
    },
  });
  api.alarms = { onAlarm: events(), create() {} };
  for (const [target, names] of [[api.tabs, ["onCreated", "onRemoved", "onReplaced"]], [api.webNavigation, ["onCommitted"]]]) {
    for (const name of names) target[name] = events();
  }
  const query = api.tabs.query;
  api.tabs.query = (options) => query(options.active ? { active: true } : {});
  api.scripting = { async executeScript(details) { calls.push(["inject", details]); } };
  await api.storage.local.set({ ownership: "user", ownerStamp: 42 });
  globalThis.browser = api;
  await import("../extension/background.js");
  const sender = { id: api.runtime.id };
  const listener = api.runtime.onMessage.listener;
  const popup = (action, extra = {}) => new Promise((resolve) => {
    assert.equal(listener({ channel: "firefox-agent-popup", action, ...extra }, sender, resolve), true);
  });
  const expected = { connected: false, version: VERSION, ownership: "user", activeWorkspaces: 0, tabId: 1, tabSupported: true };
  assert.deepEqual(await popup("status"), expected);
  assert.deepEqual(links[0].sent, [{ kind: "ping" }]);
  links[0].onMessage.listener({ kind: "pong", token: "synthetic-placeholder" });
  assert.deepEqual(await popup("status"), { ...expected, connected: true });
  links[0].onDisconnect.listener();
  links[0].onMessage.listener({ kind: "pong" });
  assert.deepEqual(await popup("status"), expected);
  const reconnect = popup("reconnect");
  await Promise.resolve();
  assert.equal(links.length, 2);
  links[1].onMessage.listener({ kind: "pong" });
  assert.deepEqual(await reconnect, { ...expected, connected: true });

  assert.equal(listener({ channel: "firefox-agent-popup", action: "takeover" }, { id: "different-extension" }, assert.fail), false);
  assert.equal(listener({ channel: "firefox-agent-popup", action: "takeover" }, { ...sender, tab: { id: 1 } }, assert.fail), false);
  assert.equal(await popup("return"), null);
  assert.equal(await popup("ownership.set", { owner: "agent" }), null);
  assert.equal((await popup("takeover", { owner: "agent" })).ownership, "user");

  assert.equal((await popup("showPill", { tabId: 2 })).ownership, "user");
  assert.deepEqual(calls.filter(([kind]) => kind === "inject"), [["inject", {
    target: { tabId: 1, frameIds: [0] }, files: ["content-core.js", "content.js"],
  }]]);
  tabs.get(1).url = "firefox://settings/";
  assert.equal((await popup("showPill")).tabSupported, false);
  assert.equal(calls.filter(([kind]) => kind === "inject").length, 1);
  assert.equal((await api.storage.local.get("ownership")).ownership, "user");

  tabs.get(1).url = "https://user.example/";
  docs.set(1, [{ frameId: 0, documentId: "active-page" }]);
  const capsule = { ...sender, tab: tabs.get(1), frameId: 0, documentId: "active-page", url: tabs.get(1).url };
  assert.equal((await new Promise((resolve) => listener({ channel: "firefox-agent-content", action: "return", ownerStamp: 42 }, capsule, resolve))).ownership, "agent");
  assert.equal((await popup("takeover")).ownership, "user");
  assert.equal((await api.storage.local.get("ownership")).ownership, "user");
});

test("Firefox 128 fallback supports windows, tab lists, frameId injection and URL-checked capsules", async () => {
  const { api, tabs, docs, calls } = fakeFirefox();
  delete api.tabGroups;
  delete api.tabs.group;
  api.tabs.captureTab = async () => "data:image/png;base64,AAAA";
  const frame = { frameId: 0, url: tabs.get(1).url };
  docs.set(1, [frame]);
  const bridge = new Controller(api);
  const status = await bridge.dispatch("status");
  assert.equal(status.defaultMode, "window");
  assert.deepEqual(status.capabilities, { tabGroups: false, documentId: false, backgroundScreenshot: true, trustedInput: false, debuggerBanner: false });
  assert.equal((await bridge.dispatch("tab.open", { clientId: first })).mode, "window");
  assert.equal((await bridge.dispatch("tab.list")).tabs.length, 3);
  for (const method of ["folder.list", "folder.create", "workspace.enter", "tab.open"]) {
    await assert.rejects(bridge.dispatch(method, { clientId: first, mode: "group" }), /139\+/);
  }
  let injected = false;
  api.scripting = { async executeScript({ target }) {
    assert.deepEqual(target, { tabId: 1, frameIds: [0] });
    injected = true;
  } };
  api.tabs.sendMessage = async (id, message, channel) => {
    if (message.channel === "firefox-agent-pill") return true;
    assert.deepEqual(channel, { frameId: 0 });
    assert.equal(message.expectedUrl, frame.url);
    if (!injected) throw Error("Receiving end does not exist");
    return { ok: true, result: { w: 400 } };
  };
  assert.equal((await bridge.dispatch("page.info", { tabId: 1 })).w, 400);
  assert.ok(injected && calls.some(([name]) => name === "windows.create"));
  const sender = { id: api.runtime.id, frameId: 0, tab: tabs.get(1), url: frame.url };
  const take = { action: "take", ownerStamp: 0 };
  await assert.rejects(bridge.fromContent(take, { ...sender, url: "https://elsewhere.example/" }), /no longer/);
  await assert.rejects(bridge.fromContent(take, { ...sender, frameId: 1 }), /Stale/);
  frame.documentLifecycle = "cached";
  await assert.rejects(bridge.fromContent(take, sender), /no longer/);
  frame.documentLifecycle = "active";
  assert.equal((await bridge.fromContent(take, sender)).ownership, "user");
});

test("Firefox 153 documentId detection and screenshot options, limits and challenge guard", async () => {
  const fixture = loadFixture();
  const captures = [];
  fixture.api.tabs.captureTab = async (id, options) => {
    captures.push({ id, ...options });
    return `data:image/${options.format};base64,abcd`;
  };
  const bridge = new Controller(fixture.api);
  const info = { w: 700, h: 510, sx: 10, sy: 25, pw: 900, ph: 1600 };
  fixture.contents.set("load", () => info);
  const status = await bridge.dispatch("status");
  assert.deepEqual(status.capabilities, { tabGroups: true, documentId: true, backgroundScreenshot: true, trustedInput: false, debuggerBanner: false });
  const shot = (args) => bridge.dispatch("page.screenshot", { tabId: 1, ...args });
  assert.deepEqual(await shot(), { base64: "abcd", width: 700, height: 510, format: "png" });
  assert.deepEqual(captures[0], { id: 1, format: "png", scale: 1, rect: { x: 10, y: 25, width: 700, height: 510 } });
  assert.deepEqual(await shot({ fullPage: true, format: "jpeg", scale: 0.5 }), { base64: "abcd", width: 450, height: 800, format: "jpeg" });
  assert.deepEqual(captures[1], { id: 1, format: "jpeg", quality: 82, scale: 0.5, rect: { x: 0, y: 0, width: 900, height: 1600 } });
  for (const args of [{ scale: 3 }, { scale: 0 }, { quality: 101 }, { format: "webp" }]) await assert.rejects(shot(args), /must be/);
  info.ph = 40_000;
  await assert.rejects(shot({ fullPage: true }), /32 million/);
  info.challenge = true;
  await assert.rejects(shot(), /challenge/);
  assert.equal(captures.length, 2);
});

test("unsupported trusted actions and upload fail before resolving any tab or sending DOM events", async () => {
  const fixture = fakeFirefox();
  const bridge = new Controller(fixture.api);
  for (const action of ["click", "hover", "fill", "type", "press", "scroll", "eval", "selectOption", "uploadFiles"]) {
    await assert.rejects(bridge.dispatch(`page.${action}`, { trusted: action !== "uploadFiles" }), /debugger/);
  }
  assert.equal(fixture.calls.length, 0);
});

test("default group mode is silent, concurrent leases are independent, and auto-cleanup never removes user tabs", async () => {
  const fixture = fakeFirefox();
  let now = 100;
  const bridge = new Controller(fixture.api, () => now);
  const args = { clientId: first };
  assert.equal((await bridge.dispatch("status")).defaultMode, "group");
  const workspace = await bridge.dispatch("workspace.enter", { ...args, name: "🤖 Agent" });
  assert.equal(workspace.mode, "group");
  const tab = await bridge.dispatch("tab.open", { ...args, workspaceId: workspace.id, url: "https://example.com/" });
  assert.equal(tab.mode, "group");
  assert.equal(tab.active, false);
  assert.equal(fixture.tabs.get(1).active, true);
  assert.deepEqual(await fixture.api.tabGroups.get(tab.groupId), { id: tab.groupId, title: "🤖 Agent", color: "blue", collapsed: true, windowId: 1 });
  assert.equal((await bridge.dispatch("workspace.enter", { clientId: second, name: "Agent" })).id, workspace.id);
  await fixture.api.tabs.group({ tabIds: [2], groupId: tab.groupId });
  now += LEASE_MS - 1;
  assert.equal((await bridge.dispatch("runner.heartbeat", { clientId: second })).renewed, 1);
  now += 10;
  await bridge.tick();
  assert.equal(fixture.tabs.has(tab.tabId), false);
  assert.equal((await bridge.dispatch("workspace.complete", { clientId: second, workspaceId: workspace.id })).removed, true);
  assert.equal(fixture.tabs.has(tab.tabId), false);
  assert.equal(fixture.tabs.has(2), true);
  assert.equal(fixture.tabs.get(2).groupId, tab.groupId);
});

test("window mode explicitly asks for no focus and keepWorkspace prevents expiry cleanup", async () => {
  const fixture = fakeFirefox();
  let now = 0;
  const bridge = new Controller(fixture.api, () => now);
  assert.equal((await bridge.dispatch("workspace.enter", { clientId: first, mode: "window" })).mode, "window");
  const tab = await bridge.dispatch("tab.open", { clientId: first, mode: "window", url: "about:blank", waitLoad: true });
  assert.equal(tab.mode, "window");
  assert.equal(tab.loaded, true);
  assert.equal(tab.readyState, "complete");
  const create = fixture.calls.find(([event]) => event === "windows.create");
  assert.deepEqual(create[1], { focused: false, type: "normal", width: 1280, height: 800, url: "about:blank" });
  assert.equal(tab.groupId, null);
  assert.equal((await bridge.dispatch("workspace.keep", { clientId: first, workspaceId: tab.workspaceId })).kept, true);
  await bridge.dispatch("runner.release", { clientId: first });
  now += LEASE_MS * 2;
  await bridge.tick();
  assert.equal(fixture.tabs.has(tab.tabId), true);
  assert.equal((await bridge.dispatch("workspace.list")).workspaces[0].ephemeral, false);
});

function loadFixture() {
  const fixture = fakeFirefox();
  const tab = fixture.tabs.get(1);
  tab.status = "loading";
  fixture.docs.set(tab.id, [{ frameId: 0, parentFrameId: -1, documentId: "load", url: tab.url }]);
  const setInfo = (result) => fixture.contents.set("load", (operation) => {
    assert.equal(operation, "info");
    return { url: tab.url, readyState: result() };
  });
  return { ...fixture, tab, setInfo };
}

test("auto waits for a stable interactive document without waiting for slow resources", { timeout: 3000 }, async () => {
  const fixture = loadFixture();
  let now = 0, probes = 0;
  const bridge = new Controller(fixture.api, () => now);
  fixture.setInfo(() => { now = probes++ * 600; return "interactive"; });
  assert.deepEqual(await bridge.dispatch("page.waitForLoad", { tabId: 1 }), {
    loaded: true, readyState: "interactive", settledAfterInteractive: true, tabId: 1, url: fixture.tab.url,
  });
  assert.equal(probes, 3);
  assert.equal(fixture.tab.status, "loading");
});

test("auto prefers DOM complete but never truncates the stability window", { timeout: 3000 }, async () => {
  const fixture = loadFixture();
  let now = 0, probes = 0;
  const bridge = new Controller(fixture.api, () => now);
  fixture.setInfo(() => {
    now = probes * 100;
    return ++probes === 1 ? "interactive" : "complete";
  });
  assert.deepEqual(await bridge.waitLoad(1, 5000), {
    loaded: true, readyState: "complete", tabId: 1, url: fixture.tab.url,
  });
  assert.equal(now, 100);
  fixture.setInfo(() => { now += 10; return "interactive"; });
  assert.deepEqual(await bridge.waitLoad(1, 20), {
    loaded: false, timedOut: true, tabId: 1,
  });
  assert.equal(now, 120);
});

const bfcache = "The page keeping the extension port is moved into back/forward cache, so the message channel is closed.";
const missingMain = "Page content is available only in loaded HTTP(S) tabs";

test("waitLoad reacquires missing HTTP frames and BFCache channels but respects takeover", async () => {
  const fixture = loadFixture();
  const bridge = new Controller(fixture.api);
  const errors = [bfcache, missingMain];
  fixture.setInfo(() => {
    if (errors.length) throw new Error(errors.shift());
    return "interactive";
  });
  assert.equal((await bridge.waitLoad(1, 1500, undefined, "interactive")).loaded, true);
  fixture.setInfo(() => { throw Object.assign(new Error(bfcache), { pausedByUser: true }); });
  await assert.rejects(bridge.waitLoad(1, 200), { pausedByUser: true });
});

for (const reset of ["pendingUrl", "loading", "url change"]) {
  test(`auto restarts the stability window on ${reset}`, { timeout: 3000 }, async () => {
    const fixture = loadFixture();
    let now = 0, probes = 0, reads = 0;
    const bridge = new Controller(fixture.api, () => now);
    const getTab = fixture.api.tabs.get;
    fixture.api.tabs.get = async (id) => {
      if (++reads === 3 && reset === "url change") fixture.tab.url += "next";
      const tab = await getTab(id);
      if (tab.pendingUrl) delete fixture.tab.pendingUrl;
      return tab;
    };
    fixture.setInfo(() => {
      now = probes++ === 0 ? 0 : 600 * probes;
      if (probes === 2) {
        if (reset === "pendingUrl") fixture.tab.pendingUrl = fixture.tab.url;
        if (reset === "loading") return "loading";
      }
      return "interactive";
    });
    assert.deepEqual(await bridge.waitLoad(1, 5000), {
      loaded: true, readyState: "interactive", settledAfterInteractive: true, tabId: 1, url: fixture.tab.url,
    });
    assert.equal(probes, reset === "url change" ? 4 : 5);
  });
}

test("DOM readiness is immediate for standalone waits and navigation, tolerating unavailable page info", async () => {
  const fixture = loadFixture();
  const bridge = new Controller(fixture.api);
  const timedOut = { loaded: false, timedOut: true, tabId: 1 };
  assert.deepEqual(await bridge.dispatch("page.waitForLoad", { tabId: 1, timeoutMs: 0 }), timedOut);
  fixture.setInfo(() => "interactive");
  const result = { loaded: true, readyState: "interactive", tabId: 1, url: fixture.tab.url };
  assert.deepEqual(await bridge.dispatch("page.waitForLoad", { tabId: 1, waitUntil: "interactive" }), result);
  const url = "https://user.example/next";
  assert.deepEqual(await bridge.dispatch("page.navigate", { tabId: 1, url, waitLoad: true, waitUntil: "domcontentloaded" }), { ...result, url });
  assert.equal(fixture.calls.filter(([event]) => event === "page").length, 3);
});

test("strict waits require a completed tab, and pending, previous and blank URLs cannot use DOM readiness", async () => {
  const fixture = loadFixture();
  const bridge = new Controller(fixture.api);
  fixture.setInfo(() => "complete");
  const timedOut = { loaded: false, timedOut: true, tabId: 1 };
  assert.deepEqual(await bridge.dispatch("page.waitForLoad", { tabId: 1, waitUntil: "complete", timeoutMs: 20 }), timedOut);
  fixture.tab.status = "complete";
  fixture.tab.pendingUrl = "https://user.example/next";
  assert.deepEqual(await bridge.waitLoad(1, 0), timedOut);
  delete fixture.tab.pendingUrl;
  assert.deepEqual(await bridge.waitLoad(1, 0, fixture.tab.url), timedOut);
  assert.deepEqual(await bridge.waitLoad(1, 0, undefined, "complete"), {
    loaded: true, readyState: "complete", tabId: 1, url: fixture.tab.url,
  });
  Object.assign(fixture.tab, { status: "loading", url: "about:blank" });
  assert.deepEqual(await bridge.waitLoad(1, 0), timedOut);
  fixture.tab.status = "complete";
  assert.deepEqual(await bridge.waitLoad(1, 0, undefined, "auto", "https://example.test/"), timedOut);
  assert.ok(!fixture.calls.some(([event]) => event === "page"));
});

test("invalid load modes are rejected before navigation starts", async () => {
  const fixture = loadFixture();
  const bridge = new Controller(fixture.api);
  await assert.rejects(bridge.dispatch("page.waitForLoad", { tabId: 1, waitUntil: "networkidle" }), /waitUntil must be/);
  await assert.rejects(bridge.dispatch("page.navigate", { tabId: 1, url: "https://other.example/", waitLoad: true, waitUntil: null }), /waitUntil must be/);
  assert.ok(!fixture.calls.some(([event]) => event === "tabs.update"));
});

test("expression waits retry an initial about:blank and transient document errors", { timeout: 3000 }, async () => {
  const fixture = loadFixture();
  const bridge = new Controller(fixture.api);
  const url = fixture.tab.url;
  const [frame] = fixture.docs.get(1);
  fixture.tab.url = frame.url = "about:blank";
  fixture.setInfo(() => "interactive");
  const getFrames = fixture.api.webNavigation.getAllFrames;
  let frameReads = 0, evaluations = 0;
  fixture.api.webNavigation.getAllFrames = async (args) => {
    const frames = await getFrames(args);
    if (++frameReads === 1) fixture.tab.url = frame.url = url;
    return frames;
  };
  fixture.api.scripting = { async executeScript({ args, target }) {
    assert.deepEqual(target, { tabId: 1, documentIds: ["load"] });
    assert.deepEqual(args, ["document.readyState === 'interactive'"]);
    if (++evaluations === 1) throw new Error("Execution context was destroyed.");
    if (evaluations === 2) return [];
    return [{ result: { value: true } }];
  } };
  assert.deepEqual(await bridge.dispatch("page.waitFor", { tabId: 1, expr: "document.readyState === 'interactive'", timeoutMs: 1500 }),
    { found: true, value: true });
  assert.equal(frameReads, 4);
  assert.equal(evaluations, 3);
});

test("expression waits time out when the tab stays blank", { timeout: 1000 }, async () => {
  const fixture = loadFixture();
  const bridge = new Controller(fixture.api);
  fixture.tab.url = fixture.docs.get(1)[0].url = "about:blank";
  assert.deepEqual(await bridge.dispatch("page.waitFor", { tabId: 1, expr: "true", timeoutMs: 50 }), { found: false, timedOut: true });
});

test("expression waits fail immediately on takeover, challenge and invalid expressions", async () => {
  const fixture = loadFixture();
  const bridge = new Controller(fixture.api);
  let checks = 0;
  fixture.contents.set("load", () => { checks++; return { challenge: true }; });
  const wait = (expr) => bridge.dispatch("page.waitFor", { tabId: 1, expr, timeoutMs: 300 });
  await assert.rejects(wait(" "), /A page expression is required/);
  assert.equal(checks, 0);
  await assert.rejects(wait("true"), /Browser challenge detected/);
  assert.equal(checks, 1);
  fixture.contents.set("load", () => {
    checks++;
    throw Object.assign(new Error("No content response"), { pausedByUser: true });
  });
  await assert.rejects(wait("true"), (error) => error.pausedByUser === true);
  assert.equal(checks, 2);
  fixture.setInfo(() => "interactive");
  let evaluations = 0;
  fixture.api.scripting = { async executeScript() {
    evaluations++;
    return [{ result: { error: "Unexpected end of input" } }];
  } };
  await assert.rejects(wait("("), /Unexpected end of input/);
  assert.equal(evaluations, 1);
});

test("takeover blocks writes, expression waits, foreground selection and cleanup; only current capsule can restore", async () => {
  const fixture = fakeFirefox();
  const bridge = new Controller(fixture.api);
  const tab = await bridge.dispatch("tab.open", { clientId: first, mode: "group" });
  const frame = { frameId: 0, parentFrameId: -1, documentId: "a", url: "https://user.example" };
  fixture.docs.set(1, [frame]);
  fixture.contents.set("a", (operation) => operation === "hasSelector" ? true : { title: "User" });
  const held = await bridge.dispatch("ownership.set", { owner: "user" });
  assert.equal(held.ownership, "user");
  for (const [method, args] of [["tab.open", {}], ["page.eval", { expr: "location.href" }], ["page.waitFor", { expr: "true" }],
    ["tab.select", { activate: true }], ["page.screenshot", {}], ["tab.close", {}], ["workspace.keep", {}]]) {
    await assert.rejects(bridge.dispatch(method, { clientId: first, tabId: 1, ...args }), (error) => error.pausedByUser === true);
  }
  await assert.rejects(bridge.dispatch("ownership.set", { owner: "agent" }), /cannot unlock/);
  assert.equal((await bridge.dispatch("ui.hidePill")).hidden, false);
  assert.equal((await bridge.dispatch("tab.select", { clientId: first, tabId: 1 })).tabId, 1);
  assert.equal((await bridge.dispatch("page.waitFor", { tabId: 1, selector: "body" })).found, true);
  await bridge.dispatch("runner.release", { clientId: first });
  assert.ok(fixture.tabs.has(tab.tabId));
  const restored = new Controller(fixture.api);
  assert.equal((await restored.dispatch("status")).ownership, "user");
  const sender = { id: fixture.api.runtime.id, frameId: 0, tab: fixture.tabs.get(1), documentId: "a", url: frame.url };
  await assert.rejects(restored.fromContent({ action: "return", ownerStamp: held.ownerStamp }, { ...sender, id: "website" }), /Invalid/);
  await assert.rejects(restored.fromContent({ action: "return", ownerStamp: held.ownerStamp - 1 }, sender), /Stale/);
  await assert.rejects(restored.fromContent({ action: "return", ownerStamp: held.ownerStamp }, { ...sender, documentId: "old" }), /no longer/);
  assert.equal((await restored.fromContent({ action: "return", ownerStamp: held.ownerStamp }, sender)).ownership, "agent");
  await restored.tick();
  assert.equal(fixture.tabs.has(tab.tabId), false);
});

test("group adapters warn about nesting and discard returns observed results", async () => {
  const fixture = fakeFirefox();
  const bridge = new Controller(fixture.api);
  const tab = await bridge.dispatch("tab.open", { clientId: first, mode: "group" });
  fixture.tabs.get(tab.tabId).refuseDiscard = true;
  const group = await bridge.dispatch("folder.create", { label: "Phi", tabIds: [2, tab.tabId], kind: "zen-folder", parentFolderId: 99 });
  assert.equal(group.title, "Phi");
  assert.equal(group.token, group.folderId);
  assert.equal(group.parentFolderId, null);
  assert.equal(group.downgraded, true);
  assert.deepEqual(group.tabs.map((item) => item.tabId), [2, tab.tabId]);
  const result = await bridge.dispatch("tab.unload", { tabIds: [1, 2, tab.tabId, 12345] });
  assert.deepEqual(result, { unloadedCount: 1, unloadedTabIds: [2], failedTabIds: [tab.tabId, 12345], skippedTabIds: [1] });
  assert.equal((await bridge.dispatch("folder.unload", { folderId: group.token })).collapsed, true);
  assert.equal((await bridge.dispatch("folder.ungroup", { folderId: group.token })).ungrouped, true);
});

test("frame refs route by active document, filter challenges, without a debugger", async () => {
  const fixture = fakeFirefox();
  const bridge = new Controller(fixture.api);
  const main = { frameId: 0, parentFrameId: -1, documentId: "main", url: "https://user.example/" };
  const child = { frameId: 17, parentFrameId: 0, documentId: "child", url: "https://other.example/" };
  const challenge = { frameId: 24, parentFrameId: 0, documentId: "captcha", url: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/" };
  fixture.docs.set(1, [main, child, challenge]);
  const info = { url: main.url, title: "Main", w: 800, h: 600, challenge: false };
  const box = { index: 0, left: 100, top: 120, width: 400, height: 380, x: 101, y: 121, visible: true, transformed: false };
  fixture.contents.set("main", (operation) => operation === "framePoint" ? true : operation === "info" ? info : operation === "geometry" ? { info, frames: [box] }
    : { info, title: "Main", text: "Main", url: main.url, frames: [box], headings: [], elements: [] });
  fixture.contents.set("child", (operation, args) => {
    if (operation === "geometry") return { index: 0, info: { w: 398, h: 378 }, frames: [] };
    if (operation === "scan") return { info, url: child.url, text: `@${args.framePrefix}5 button Child`, frames: [], headings: [], elements: [{ ref: `${args.framePrefix}5` }] };
    assert.equal(args.target, "@5");
    return operation === "point" ? { x: 20, y: 30 } : { dispatched: true, trusted: false };
  });
  const params = { tabId: 1, clientId: first };
  const scan = await bridge.dispatch("page.scan", params);
  assert.match(scan.text, /@f17_5 button Child/);
  assert.equal(scan.challenge, true);
  assert.equal(fixture.calls.some((entry) => entry[3]?.documentId === "captcha"), false);
  await assert.rejects(bridge.dispatch("page.click", { ...params, clientId: second, target: "@f17_5" }), /foreign/);
  assert.equal((await bridge.dispatch("page.click", { ...params, target: "@f17_5" })).trusted, false);
  assert.equal(fixture.calls.some(([event]) => event === "attach"), false);
  fixture.docs.set(1, [main, { ...child, documentId: "next" }]);
  await assert.rejects(bridge.dispatch("page.click", { ...params, target: "@f17_5" }), /Stale/);
});

test("popup child tabs spawned from active agent tabs are tracked and cleaned up without touching user tabs", async () => {
  const fixture = fakeFirefox();
  let now = 100;
  const bridge = new Controller(fixture.api, () => now);
  const args = { clientId: first };
  const workspace = await bridge.dispatch("workspace.enter", { ...args, name: "🤖 Agent" });
  const parent = await bridge.dispatch("tab.open", { ...args, workspaceId: workspace.id, url: "https://sspai.com/" });
  const child = { id: 90, openerTabId: parent.tabId, windowId: 1, groupId: parent.groupId, incognito: false, active: false, status: "complete", url: "https://sspai.com/post/120108" };
  child.groupId = -1;
  fixture.tabs.set(child.id, child);
  await bridge.onTabCreated(child);
  assert.equal(child.groupId, parent.groupId);
  assert.equal(fixture.groups.get(parent.groupId).collapsed, true);
  await bridge.onTabCreated({ ...child, id: 92 });
  assert.ok(!bridge.workspaces.forTab(92));
  const userChild = { id: 91, openerTabId: 1, windowId: 1, groupId: parent.groupId, incognito: false, active: false, status: "complete", url: "https://user.example/child" };
  fixture.tabs.set(userChild.id, userChild);
  await bridge.onTabCreated(userChild);
  await bridge.dispatch("runner.release", { ...args, workspaceId: workspace.id });
  assert.equal(fixture.tabs.has(parent.tabId), false, "Agent parent tab should be closed");
  assert.equal(fixture.tabs.has(child.id), false, "Popup child tab from active agent tab should be closed");
  assert.equal(fixture.tabs.has(userChild.id), true, "User-opened tab must never be closed");
});

test("selector and visible text retry only navigation failures, even during lazy injection", async () => {
  for (const args of [{ selector: "#done" }, { text: "提交成功", ignoreCase: true }]) {
    const fixture = loadFixture();
    const bridge = new Controller(fixture.api);
    let sends = 0, injections = 0;
    fixture.api.tabs.sendMessage = async (id, message) => {
      assert.equal(message.operation, args.text ? "hasText" : "hasSelector");
      if (++sends === 1) throw Error(bfcache);
      if (sends === 2) throw Error("Could not establish connection. Receiving end does not exist.");
      if (sends === 3) throw Error("Frame with id 3 was removed");
      if (sends === 4) throw Error(missingMain);
      if (sends === 5) throw Error("The message port closed before a response was received");
      return { ok: true, result: true };
    };
    fixture.api.scripting = { async executeScript() { injections++; throw Error("No document with id x in tab with id 1"); } };
    const wait = () => bridge.dispatch("page.waitFor", { tabId: 1, ...args, timeoutMs: 1800 });
    assert.deepEqual(await wait(), { found: true });
    assert.equal(injections, 1);
    fixture.api.tabs.sendMessage = async () => ({ ok: false, error: "No frame with id 9", pausedByUser: true });
    await assert.rejects(wait(), (error) => error.pausedByUser);
    fixture.api.tabs.sendMessage = async () => { throw Error("Syntax error"); };
    await assert.rejects(wait(), /Syntax error/);
  }
});

test("URL waits poll tabs without scripting; declarative waits remain read-only during takeover", async () => {
  const fixture = loadFixture();
  const bridge = new Controller(fixture.api);
  await bridge.dispatch("ownership.set", { owner: "user" });
  const original = fixture.api.tabs.get;
  let count = 0;
  fixture.api.tabs.get = async (id) => {
    if (++count === 2) throw Error("No frame with id 0");
    if (count === 4) fixture.tab.url = "https://example.test/done";
    return original(id);
  };
  assert.deepEqual(await bridge.dispatch("page.waitFor", { tabId: 1, url: "/done", urlRegex: "done$", timeoutMs: 1500 }), { found: true });
  assert.equal(count, 4);
  fixture.contents.set("load", (operation) => operation === "hasText");
  assert.equal((await bridge.dispatch("page.waitFor", { tabId: 1, text: "成功" })).found, true);
  await assert.rejects(bridge.dispatch("page.waitFor", { tabId: 1, urlRegex: "[" }), SyntaxError);
});

test("shared extension workspace reclaims each client's tabs and popup on release or expiry, then prunes empty state", async () => {
  const fixture = fakeFirefox();
  let now = 0;
  const controller = new Controller(fixture.api, () => now);
  const one = { clientId: first };
  const two = { clientId: second };
  const { id: workspaceId } = await controller.dispatch("workspace.enter", { ...one, name: "Shared" });
  await controller.dispatch("workspace.enter", { ...two, name: "Shared" });
  const tabOne = await controller.dispatch("tab.open", { ...one, workspaceId });
  const tabTwo = await controller.dispatch("tab.open", { ...two, workspaceId });
  const popup = { ...fixture.tabs.get(tabOne.tabId), id: 500, openerTabId: tabOne.tabId };
  fixture.tabs.set(popup.id, popup);
  await controller.onTabCreated(popup);
  await controller.dispatch("workspace.complete", { ...one, workspaceId });
  assert.ok(controller.workspaces.find(workspaceId));
  assert.deepEqual([tabOne.tabId, popup.id, tabTwo.tabId, 1, 2].map(id => fixture.tabs.has(id)), [false, false, true, true, true]);
  now += LEASE_MS + 1;
  await controller.tick();
  assert.equal(fixture.tabs.has(tabTwo.tabId), false);
  assert.equal(controller.workspaces.find(workspaceId), undefined);
  assert.equal(fixture.tabs.get(1).active, true);
});

for (const keep of ["workspace.keep", "autoClose", "complete", "tab"]) {
  test("extension promotion preserves kept tabs via " + keep + " and prunes the workspace once empty", async () => {
    const fixture = fakeFirefox();
    const controller = new Controller(fixture.api);
    const one = { clientId: first };
    const two = { clientId: second };
    const { id: workspaceId } = await controller.dispatch("workspace.enter", { ...one, name: "Kept" });
    await controller.dispatch("workspace.enter", { ...two, name: "Kept" });
    const retained = await controller.dispatch("tab.open", { ...one, workspaceId, keep: keep === "tab" });
    const released = await controller.dispatch("tab.open", { ...two, workspaceId });
    if (keep === "workspace.keep") assert.equal((await controller.dispatch("workspace.keep", { ...one, workspaceId })).kept, true);
    if (keep === "autoClose") await controller.dispatch("workspace.enter", { ...one, name: "Kept", autoClose: false });
    await controller.dispatch("workspace.complete", { ...one, workspaceId, keepWorkspace: keep === "complete" });
    await controller.dispatch("workspace.complete", { ...two, workspaceId });
    assert.equal(fixture.tabs.has(retained.tabId), true);
    assert.equal(fixture.tabs.has(released.tabId), false);
    assert.equal(controller.workspaces.find(workspaceId).keep, true);
    await controller.dispatch("tab.close", { ...one, tabId: retained.tabId });
    assert.equal(controller.workspaces.find(workspaceId), undefined);
    assert.equal(fixture.tabs.get(1).active, true);
  });
}

test("extension moves transfer tab ownership and reclamation checks current membership", async () => {
  const { api, tabs } = fakeFirefox();
  const controller = new Controller(api);
  const args = { clientId: first };
  const { workspaceId: source } = await controller.dispatch("workspace.enter", { ...args, name: "Source" });
  const { workspaceId: kept } = await controller.dispatch("workspace.enter", { ...args, name: "Kept", autoClose: false });
  await controller.dispatch("tab.open", { ...args, workspaceId: kept });
  const { workspaceId: destination } = await controller.dispatch("workspace.enter", { ...args, name: "Destination" });
  const toKeep = await controller.dispatch("tab.open", { ...args, workspaceId: source });
  const toReclaim = await controller.dispatch("tab.open", { ...args, workspaceId: source });
  const byUser = await controller.dispatch("tab.open", { ...args, workspaceId: source });
  await controller.dispatch("tab.moveToWorkspace", { ...args, tabIds: [toKeep.tabId], workspaceId: kept });
  await controller.dispatch("tab.moveToWorkspace", { ...args, tabIds: [toReclaim.tabId], workspaceId: destination });
  tabs.get(byUser.tabId).groupId = controller.workspaces.find(kept).groupId;
  const item = controller.workspaces.find(source);
  assert.equal(item.tabOwners[toKeep.tabId], undefined);
  assert.equal(item.tabOwners[toReclaim.tabId], undefined);
  assert.equal(controller.workspaces.find(kept).tabOwners[toKeep.tabId], undefined);
  assert.equal(controller.workspaces.find(destination).tabOwners[toReclaim.tabId], first);
  // Persisted ownership left by a prior build must not close an already-moved tab.
  item.tabOwners[toKeep.tabId] = first;
  assert.equal((await controller.dispatch("workspace.complete", { ...args, workspaceId: source })).removed, true);
  assert.ok(tabs.has(toKeep.tabId) && tabs.has(toReclaim.tabId) && tabs.has(byUser.tabId));
  await controller.dispatch("workspace.complete", { ...args, workspaceId: destination });
  await controller.dispatch("workspace.complete", { ...args, workspaceId: kept });
  assert.ok(tabs.has(toKeep.tabId) && tabs.has(byUser.tabId));
  assert.equal(tabs.has(toReclaim.tabId), false);
});

test("extension group reclamation forgets tabs dragged to an ungrouped strip, personal group, or another window", async () => {
  for (const method of ["runner.release", "workspace.remove"]) {
    const { api, tabs, windows, calls } = fakeFirefox();
    const controller = new Controller(api);
    const args = { clientId: first };
    const { workspaceId } = await controller.dispatch("workspace.enter", { ...args, name: "Agent group", mode: "group" });
    const [ungrouped, personal, otherWindow, inGroup] = await Promise.all(Array.from({ length: 4 }, () =>
      controller.dispatch("tab.open", { ...args, workspaceId })));
    const item = controller.workspaces.find(workspaceId);
    const personalGroup = await api.tabs.group({ tabIds: [2], createProperties: { windowId: item.windowId } });
    windows.set(99, { id: 99, type: "normal", incognito: false });
    await api.tabs.ungroup([ungrouped.tabId]);
    await api.tabs.group({ tabIds: [personal.tabId], groupId: personalGroup });
    await api.tabs.move(otherWindow.tabId, { windowId: 99, index: -1 });
    // Matching group metadata cannot override the window boundary.
    tabs.get(otherWindow.tabId).groupId = item.groupId;
    assert.equal((await controller.dispatch(method, { ...args, workspaceId })).removed, true);
    assert.deepEqual(calls.filter(([operation]) => operation === "tabs.remove"), [["tabs.remove", inGroup.tabId]]);
    for (const tab of [ungrouped, personal, otherWindow]) {
      assert.ok(tabs.has(tab.tabId));
      assert.equal(controller.workspaces.forTab(tab.tabId), undefined);
      assert.equal(item.tabOwners[tab.tabId], undefined);
    }
  }
});

test("extension runner release keeps only the specified workspaces", async () => {
  const { api, tabs } = fakeFirefox();
  const controller = new Controller(api);
  const args = { clientId: first };
  const { workspaceId: keep } = await controller.dispatch("workspace.enter", { ...args, name: "Keep" });
  const { workspaceId: drop } = await controller.dispatch("workspace.enter", { ...args, name: "Release" });
  const keptTab = await controller.dispatch("tab.open", { ...args, workspaceId: keep });
  const droppedTab = await controller.dispatch("tab.open", { ...args, workspaceId: drop });
  await controller.dispatch("runner.release", { ...args, keepWorkspaceIds: [keep] });
  assert.ok(tabs.has(keptTab.tabId));
  assert.equal(tabs.has(droppedTab.tabId), false);
  assert.equal(controller.workspaces.find(keep).keep, true);
  assert.equal(controller.workspaces.find(drop), undefined);
});
