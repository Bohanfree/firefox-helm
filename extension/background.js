import { Controller } from "./controller.mjs";
import { HOST_NAME, MAX_BODY, VERSION, postResult } from "./shared.mjs";

const api = globalThis.browser ?? globalThis.chrome;
const controller = new Controller(api);
const requests = new Map();
let port;
let heartbeat;
let retry;
let retryDelay = 500;
let nativeConnected = false;

function ping() {
  try { port?.postMessage({ kind: "ping" }); } catch {}
}

function connect() {
  if (port) return;
  clearTimeout(retry);
  try {
    const link = api.runtime.connectNative(HOST_NAME);
    port = link;
    link.onDisconnect.addListener(() => {
      void api.runtime.lastError;
      if (port !== link) return;
      port = undefined;
      nativeConnected = false;
      requests.clear();
      clearInterval(heartbeat);
      retry = setTimeout(connect, retryDelay);
      retryDelay = Math.min(30_000, retryDelay * 2);
    });
    link.onMessage.addListener((message) => {
      if (port !== link) return;
      if (message?.kind === "pong") { nativeConnected = true; retryDelay = 500; return; }
      if (message?.kind !== "request" || !Number.isSafeInteger(message.id) || typeof message.part !== "string") return;
      const entry = requests.get(message.id) || { size: 0, parts: [] };
      entry.size += message.part.length;
      if (entry.size > MAX_BODY * 2 || (!requests.has(message.id) && requests.size >= 32)) {
        requests.delete(message.id);
        link.postMessage({ kind: "result", id: message.id, ok: false, error: "RPC exceeds Native Messaging limits" });
        return;
      }
      entry.parts.push(message.part);
      if (!message.end) { requests.set(message.id, entry); return; }
      requests.delete(message.id);
      void (async () => {
        const response = { kind: "result", id: message.id };
        try {
          const { method, params } = JSON.parse(entry.parts.join(""));
          response.result = await controller.dispatch(method, params);
          response.ok = true;
        } catch (error) {
          response.ok = false;
          response.error = String(error?.message || error).slice(0, 4000);
          response.pausedByUser = error?.pausedByUser === true;
        }
        if (port !== link) return;
        try { postResult(link, response); } catch {
          try { link.postMessage({ kind: "result", id: message.id, ok: false, error: "Firefox result exceeds the Native Messaging limit" }); } catch {}
        }
      })();
    });
    ping();
    heartbeat = setInterval(ping, 15_000);
  } catch { retry = setTimeout(connect, 5000); }
}

async function fromPopup(action) {
  await controller.ready;
  switch (action) {
    case "status": break;
    case "reconnect":
      if (port) ping();
      else connect();
      await new Promise((resolve) => setTimeout(resolve, 500));
      break;
    case "showPill": break;
    case "takeover": await controller.changeOwner("user"); break;
    default: return null;
  }
  const [tab] = await api.tabs.query({ active: true, lastFocusedWindow: true });
  const tabId = Number.isSafeInteger(tab?.id) && tab.id >= 0 ? tab.id : null;
  const tabSupported = tabId !== null && !tab.incognito && /^https?:\/\//i.test(tab.url || "");
  if (action === "showPill" && tabSupported) {
    await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ["content-core.js", "content.js"] });
    await controller.showPill(tabId);
  }
  return { connected: nativeConnected, version: VERSION, ownership: controller.state.owner,
    activeWorkspaces: controller.state.workspaces.length, tabId, tabSupported };
}

api.runtime.onStartup.addListener(connect);
api.runtime.onInstalled.addListener(connect);
api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "firefox-agent-leases") return;
  connect();
  void controller.tick().catch(() => {});
});
api.tabs.onCreated.addListener((tab) => void controller.onTabCreated(tab).catch(() => {}));
api.tabs.onRemoved.addListener((id) => void controller.onTabRemoved(id).catch(() => {}));
api.tabs.onReplaced?.addListener((added, removed) => void controller.onTabReplaced(added, removed).catch(() => {}));
api.webNavigation.onCommitted.addListener(({ tabId }) => controller.pages.clearTab(tabId));
api.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.channel === "firefox-agent-popup") {
    if (sender.id !== api.runtime.id || sender.tab) return false;
    fromPopup(message.action).then(respond, () => respond(null));
    return true;
  }
  if (message?.channel !== "firefox-agent-content") return false;
  connect();
  controller.fromContent(message, sender).then(respond, () => respond(null));
  return true;
});
void api.alarms.create("firefox-agent-leases", { periodInMinutes: 0.5 });
connect();
