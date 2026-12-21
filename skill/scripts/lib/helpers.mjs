import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { request } from "node:http";

const root = join(homedir(), ".firefox-agent-bridge");
const zenRoot = join(homedir(), ".zen-agent-bridge");
const recovery = `node install_${process.platform === "win32" ? "win" : process.platform === "darwin" ? "mac" : "linux"}.mjs --zen`;
let backend, resolving, warned = false;
const clientId = randomUUID();
const state = { connection: null, workspace: null, mode: null, tab: null, used: false, released: false, closing: false,
  timer: null, pending: new Set(), snapshots: new Map(), leases: new Set(), keptWorkspaces: new Set() };

export function setBackend(mode = "auto") {
  if (!["auto", "zen", "extension"].includes(mode)) throw new Error("FIREFOX_HELM_BACKEND must be auto, zen or extension");
  if (resolving || state.pending.size || state.workspace || state.leases.size) throw new Error("Complete the current workspace before changing backend");
  backend = mode;
  state.connection = state.tab = state.mode = null;
  state.keptWorkspaces.clear();
  state.snapshots.clear();
}
setBackend(process.env.FIREFOX_HELM_BACKEND);

function credentials(engine) {
  let data;
  try { data = JSON.parse(readFileSync(join(engine === "zen-native" ? zenRoot : root, "bridge.json"), "utf8")); }
  catch { throw new Error("FirefoxHelm not ready. Open Firefox and enable the unpacked extension in your regular profile."); }
  if (!Number.isInteger(data?.port) || data.port < 1 || data.port > 65535 || typeof data.token !== "string" || !/^[a-f\d]{64}$/.test(data.token) ||
      (data.host && data.host !== "127.0.0.1")) throw new Error("Invalid local FirefoxHelm credentials file");
  return { port: data.port, token: data.token, pid: data.pid, bridgeVersion: data.bridgeVersion, engine };
}

function routeInfo(conn) {
  return { engine: conn.engine, ...(conn.fallbackFromZen ? { fallbackFromZen: true } : {}) };
}

async function probe(conn, timeoutMs) {
  const result = await localRequest(conn, "/health", null, timeoutMs);
  if (result.status !== 200 || result.data?.ok !== true) throw new Error(`Firefox bridge health failed (HTTP ${result.status})`);
  const { ok, bridgeVersion, port, pid, appName, appVersion, platformVersion, ownership } = result.data;
  return { ok, bridgeVersion, port, pid, appName, appVersion, platformVersion, ownership, ...routeInfo(conn) };
}

async function chooseConnection() {
  if (backend !== "extension") {
    try {
      const native = credentials("zen-native");
      await probe(native, 600);
      return native;
    } catch {
      if (backend === "zen") throw new Error(`Zen native bridge unavailable. Start Zen or rerun ${recovery}`);
    }
  }
  const extension = credentials("extension");
  let deployed = false;
  if (backend === "auto") {
    try { deployed = JSON.parse(readFileSync(join(root, "zen-state.json"), "utf8")).zenEnabled === true; } catch {}
  }
  if (deployed) {
    await probe(extension, 3000);
    extension.fallbackFromZen = true;
    if (!warned) console.error(`[FirefoxHelm] Zen native bridge offline; using extension. Restore Workspaces: ${recovery}`);
    warned = true;
  }
  return extension;
}

async function connection() {
  if (state.connection) return state.connection;
  resolving ??= chooseConnection().then(conn => state.connection = conn).finally(() => { resolving = null; });
  return resolving;
}

function publicInfo(conn) {
  return { host: "127.0.0.1", port: conn.port, pid: Number.isSafeInteger(conn.pid) ? conn.pid : undefined,
    bridgeVersion: typeof conn.bridgeVersion === "string" && /^\d+\.\d+\.\d+$/.test(conn.bridgeVersion) ? conn.bridgeVersion : undefined, ...routeInfo(conn) };
}

export function readBridgeInfo() {
  if (state.connection) return publicInfo(state.connection);
  if (backend === "extension" || (backend === "auto" && !existsSync(join(zenRoot, "bridge.json")) && !existsSync(join(root, "zen-state.json")))) {
    return publicInfo(credentials("extension"));
  }
  return connection().then(publicInfo);
}

function localRequest(connection, path, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: connection.port, path, method: body ? "POST" : "GET", agent: false,
      headers: { Connection: "close", Authorization: `Bearer ${connection.token}`, ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}) } }, (res) => {
      let size = 0;
      const chunks = [];
      res.on("data", (part) => {
        size += part.length;
        if (size > 64 * 1024 * 1024) req.destroy(new Error("Firefox bridge response too large"));
        else chunks.push(part);
      });
      res.on("error", reject);
      res.on("end", () => {
        let data;
        try { data = JSON.parse(Buffer.concat(chunks).toString("utf8").replaceAll(connection.token, "[redacted]")); } catch {}
        resolve({ status: res.statusCode, data });
      });
    });
    const timer = setTimeout(() => req.destroy(new Error("Firefox bridge request timed out")), timeoutMs);
    timer.unref();
    req.on("close", () => clearTimeout(timer));
    req.on("error", reject);
    req.end(body);
  });
}

async function reconnect(conn) {
  if (state.connection === conn) state.connection = null;
  const next = await connection();
  if (next.engine !== conn.engine) {
    state.tab = state.workspace = state.mode = null;
    state.keptWorkspaces.clear();
    state.leases.clear();
    state.snapshots.clear();
  }
  return next;
}

export async function health() {
  const conn = await connection();
  try { return await probe(conn, conn.engine === "zen-native" ? 600 : 3000); }
  catch { return probe(await reconnect(conn), 3000); }
}

async function rpc(method, params = {}, timeoutMs = 52_000, retry = true) {
  const conn = await connection();
  const native = conn.engine === "zen-native";
  if (!native && params.trusted === true) throw new Error("Firefox WebExtensions have no debugger input. Omit trusted: true for DOM events, or use the Zen native bridge.");
  const workspaceAction = method === "workspace.enter" || method === "tab.open";
  const args = { ...params, clientId, leaseWorkspaceId: params.leaseWorkspaceId ?? state.workspace };
  if (workspaceAction && args.mode === "workspace") delete args.mode;
  if (native && workspaceAction && args.mode != null) throw new Error("Zen native mode must be workspace; use the extension backend for group/window");
  if (native && method === "tab.open" && !args.workspaceId) {
    const entered = await enterWorkspace("Agent", { switchTo: false, trusted: params.trusted });
    if (state.connection !== conn) return rpc(method, { ...params, workspaceId: entered.workspaceId }, timeoutMs, false);
    if (!entered?.workspaceId) throw new Error("Zen Workspaces not available");
    args.workspaceId = args.leaseWorkspaceId = entered.workspaceId;
  }
  if (native && method === "runner.release") {
    const results = [];
    const deadline = Date.now() + timeoutMs;
    for (const workspaceId of [...state.leases].reverse()) {
      const keepWorkspace = params.keepWorkspace || state.keptWorkspaces.has(workspaceId);
      results.push(await rpc("workspace.complete", { workspaceId, keepWorkspace }, Math.max(100, deadline - Date.now())));
    }
    return { ok: true, removed: results.some(item => item.removed), results };
  }
  if (native && method === "runner.heartbeat") {
    for (const workspaceId of state.leases) await rpc("status", { leaseWorkspaceId: workspaceId }, timeoutMs);
    return;
  }
  if (method === "tab.open" && args.workspaceId) args.leaseWorkspaceId = args.workspaceId;
  if (method === "runner.release") args.keepWorkspaceIds = [...state.keptWorkspaces];
  const body = JSON.stringify({ method, params: args });
  let result;
  try { result = await localRequest(conn, "/rpc", body, timeoutMs); }
  catch (error) {
    if (error.code !== "ECONNREFUSED") throw error;
    result = { status: 0 };
  }
  if (result.status === 401 || result.status === 0) {
    if (retry) {
      const next = await reconnect(conn);
      if (next.engine !== conn.engine) {
        if (next.engine === "extension" && params.trusted === true) throw new Error("Firefox WebExtensions have no debugger input; trusted: true requires Zen");
        if (!["status", "workspace.enter", "tab.open", "workspace.list", "tab.list"].includes(method) || params.workspaceId) {
          throw new Error("Bridge changed; reopen the workspace and tab before continuing");
        }
        if (method === "status") params = {};
      }
      return rpc(method, params, timeoutMs, false);
    }
    if (state.connection === conn) state.connection = null;
    throw new Error(`Cannot connect to FirefoxHelm (${conn.engine})`);
  }
  if (result.status !== 200 || !result.data?.ok) {
    const text = result.data?.error || `RPC ${method} failed (HTTP ${result.status})`;
    throw Object.assign(new Error(String(text).replaceAll(conn.token, "[redacted]")), { pausedByUser: result.data?.pausedByUser === true });
  }
  const value = result.data.result;
  if (method === "status") {
    const { token, fallbackFromZen, ...status } = value ?? {};
    return { ...(native ? { defaultMode: "workspace" } : {}), ...status, ...routeInfo(conn) };
  }
  if (workspaceAction && value?.workspaceId) state.leases.add(value.workspaceId);
  if (method === "workspace.complete") {
    state.leases.delete(params.workspaceId);
    state.keptWorkspaces.delete(params.workspaceId);
  }
  if (method === "runner.release") {
    state.leases.clear();
    state.keptWorkspaces.clear();
  }
  if (native && value?.loadInfo) {
    const { loaded, timedOut, closed, cancelled, readyState, settledAfterInteractive } = value.loadInfo;
    return { ...value, ...(workspaceAction ? { mode: "workspace" } : {}),
      loaded: loaded ?? !(timedOut || closed || cancelled), readyState, timedOut, settledAfterInteractive };
  }
  if (native && workspaceAction) return { ...value, mode: "workspace" };
  if (workspaceAction && params.mode === "workspace") return { ...value, note: `Zen Workspaces unavailable; using extension ${value?.mode ?? "default"} mode` };
  return value;
}

function enroll(call) {
  if (state.closing) throw new Error("Runner cleanup has already started");
  state.used = true;
  state.released = false;
  const pending = call();
  state.pending.add(pending);
  const remove = () => state.pending.delete(pending);
  void pending.then(remove, remove);
  state.timer ??= setInterval(() => void rpc("runner.heartbeat", {}, 3000).catch(() => {}), 30_000).unref();
  return pending;
}

const page = (action, args = {}) => rpc(`page.${action}`, { tabId: state.tab, ...args });
const list = (value, fallback = state.tab) => Array.isArray(value) ? value : [value ?? fallback];
const keyFor = (value) => /^(?:agent-|\{?[a-f0-9-]{20,}\}?$)/i.test(value) ? { uuid: value } : { name: value };

export function status() { return rpc("status", { tabId: state.tab }); }
export function debugConsole(limit = 40) { return rpc("debug.console", { tabId: state.tab, limit }); }
export function listWorkspaces() { return rpc("workspace.list"); }
export function enterWorkspace(nameOrOpts = "Agent", opts = {}) {
  const args = typeof nameOrOpts === "string" ? { name: nameOrOpts, ...opts } : nameOrOpts;
  return enroll(async () => {
    const keep = args?.autoClose === false || args?.ephemeral === false;
    const result = await rpc("workspace.enter", { ...args, ephemeral: !keep });
    if (keep && result?.workspaceId) state.keptWorkspaces.add(result.workspaceId);
    state.workspace = result?.workspaceId ?? state.workspace;
    state.mode = result?.mode ?? args?.mode ?? "group";
    return result;
  });
}
export function keepWorkspace() {
  if (state.closing) throw new Error("Runner cleanup has already started");
  const workspaceId = state.workspace;
  if (!workspaceId) throw new Error("Enter a workspace before keeping it");
  return enroll(async () => {
    const result = await rpc("workspace.keep", { workspaceId }, 3000);
    if (result?.kept) state.keptWorkspaces.add(workspaceId);
    return result;
  });
}
export async function complete({ workspaceId, keepWorkspace: keep = false } = {}) {
  const keepWorkspace = keep || Boolean(workspaceId && state.keptWorkspaces.has(workspaceId));
  const done = await rpc(workspaceId ? "workspace.complete" : "runner.release", { workspaceId, keepWorkspace });
  if (!workspaceId) { state.released = true; clearInterval(state.timer); state.timer = null; }
  if (!workspaceId || state.workspace === workspaceId) { state.workspace = null; state.mode = null; state.tab = null; state.snapshots.clear(); }
  return done;
}
export async function __autoCleanup(timeoutMs = 4500) {
  if (state.closing) return;
  state.closing = true;
  clearInterval(state.timer);
  if (!state.used || (state.released && !state.pending.size)) return;
  const deadline = Date.now() + timeoutMs;
  let timer;
  try {
    await Promise.race([Promise.allSettled(state.pending), new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, timeoutMs - 1000)); })]);
  } finally { clearTimeout(timer); }
  await rpc("runner.release", {}, Math.max(100, deadline - Date.now())).catch(() => {});
}
export async function switchWorkspace(nameOrUuid) {
  const result = await rpc("workspace.switch", keyFor(nameOrUuid));
  state.workspace = result.workspaceId;
  state.mode = result.mode;
  return result;
}
export async function removeWorkspace(nameOrUuid) {
  const result = await rpc("workspace.remove", keyFor(nameOrUuid));
  if (result.removed) {
    state.leases.delete(result.removedUuid);
    state.keptWorkspaces.delete(result.removedUuid);
  }
  if (state.workspace === result.removedUuid) { state.workspace = null; state.mode = null; }
  if (result.removed) state.snapshots.clear();
  return result;
}
export function listTabs(opts = {}) { return rpc("tab.list", opts); }
export function openTab(url = "about:blank", opts = {}) {
  return enroll(async () => {
    const workspaceId = opts.mode && opts.mode !== "workspace" && opts.mode !== state.mode ? null : state.workspace;
    const result = await rpc("tab.open", { workspaceId, url, ...opts });
    if (result?.tabId != null) state.tab = result.tabId;
    if (result?.workspaceId) state.workspace = result.workspaceId;
    if (result?.mode) state.mode = result.mode;
    return result;
  });
}
export async function selectTab(tabId = state.tab, opts = {}) {
  const result = await rpc("tab.select", { ...opts, tabId });
  if (result?.tabId != null) state.tab = result.tabId;
  return result;
}
export async function closeTab(tabId = state.tab, opts = {}) {
  if (tabId == null) throw new Error("closeTab requires a tabId or selected tab");
  const result = await rpc("tab.close", { ...opts, tabId });
  if (result.closedTabId === state.tab) state.tab = null;
  for (const key of state.snapshots.keys()) if (key.startsWith(`${result.closedTabId}:`)) state.snapshots.delete(key);
  return result;
}
export function moveTabsToWorkspace(tabIds, workspace, opts = {}) { return rpc("tab.moveToWorkspace", { ...opts, tabIds: list(tabIds), workspace }); }
export function pinTab(tabIds, opts = {}) { return rpc("tab.pin", { ...opts, tabIds: list(tabIds), pinned: true }); }
export function unpinTab(tabIds, opts = {}) { return rpc("tab.pin", { ...opts, tabIds: list(tabIds), pinned: false }); }
export function unloadTabs(tabIds) { return rpc("tab.unload", { tabIds: list(tabIds) }); }
export function listFolders(opts = {}) { return rpc("folder.list", opts); }
export function createFolder(label, tabIds = [], opts = {}) { return rpc("folder.create", { ...opts, label, tabIds: list(tabIds) }); }
export function updateFolder(folderId, opts = {}) { return rpc("folder.update", { ...opts, folderId }); }
export function addTabsToFolder(folderId, tabIds, opts = {}) { return rpc("folder.addTabs", { ...opts, folderId, tabIds: list(tabIds) }); }
export function removeTabsFromFolder(tabIds, opts = {}) { return rpc("folder.removeTabs", { ...opts, tabIds: list(tabIds) }); }
export function moveFolderToWorkspace(folderId, workspace, opts = {}) { return rpc("folder.moveToWorkspace", { ...opts, folderId, workspace }); }
export function ungroupFolder(folderId, opts = {}) { return rpc("folder.ungroup", { ...opts, folderId }); }
export function deleteFolder(folderId) { return rpc("folder.delete", { folderId }); }
export function unloadFolder(folderId, opts = {}) { return rpc("folder.unload", { ...opts, folderId }); }
export async function listTabGroups(opts = {}) { return (await listFolders({ ...opts, workspace: opts.workspace ?? opts.space })).folders; }
export function createTabGroup(tabIds, opts = {}) { return createFolder(opts.label ?? opts.title ?? "New Group", tabIds, { ...opts, workspace: opts.workspace ?? opts.space }); }
export const updateTabGroup = updateFolder;
export const addTabsToGroup = addTabsToFolder;
export const removeTabsFromGroup = removeTabsFromFolder;
export const ungroupTabGroup = ungroupFolder;
export const closeTabGroup = deleteFolder;
export const unloadGroup = unloadFolder;

async function navigateAction(method, opts) {
  for (const key of state.snapshots.keys()) if (key.startsWith(`${opts.tabId ?? state.tab}:`)) state.snapshots.delete(key);
  return page(method, opts);
}
export function navigate(url, opts = {}) { return navigateAction("navigate", { ...opts, url }); }
export function back(opts = {}) { return navigateAction("back", opts); }
export function forward(opts = {}) { return navigateAction("forward", opts); }
export function reload(opts = {}) { return navigateAction("reload", opts); }
export function waitForLoad(timeoutOrOpts = 20_000, opts = {}) {
  const { timeoutMs = 20_000, waitUntil } = typeof timeoutOrOpts === "object" && timeoutOrOpts !== null
    ? timeoutOrOpts : { timeoutMs: timeoutOrOpts, ...opts };
  return page("waitForLoad", { timeoutMs, waitUntil });
}
export function pageInfo() { return page("info"); }
export function observe({ compact = true, viewportOnly = true, bufferPx = 120, ...opts } = {}) {
  return page("scan", { ...opts, viewportOnly, bufferPx, compactLoc: compact });
}
export async function viewportSnapshot({ maxChars = 16_000, bufferPx = 120, fullPage = false, diff = false, ...opts } = {}) {
  const data = await observe({ ...opts, bufferPx, viewportOnly: !fullPage });
  const lines = String(data.text || "").split("\n").map((line) => line.trim()).filter((line, index, all) => line && line !== all[index - 1]);
  const key = `${opts.tabId ?? state.tab}:${opts.within ?? ""}:${fullPage}`;
  const previous = state.snapshots.get(key);
  state.snapshots.set(key, { url: data.url, lines });
  const oldLines = previous?.url === data.url ? new Set(previous.lines) : null;
  const body = diff && oldLines ? lines.filter((line) => !oldLines.has(line)).join("\n") || "(no visible viewport changes)" : lines.join("\n");
  const { info } = data;
  const challengeNotice = data.info?.challenge === true
    ? "[当前文档检测到验证码或浏览器挑战：停止对此文档的操作；若任务受阻，按移交规则处理。]"
    : data.challenge
      ? "[检测到验证码或浏览器挑战信号（可能来自嵌入组件）：严禁操作验证框；若目标内容已正常显示且无需验证可继续只读，若目标受阻则停止并按移交规则处理。]"
      : null;
  const header = [`# ${data.title || "(untitled)"}`, `URL: ${data.url || ""}`,
    info && `Viewport: ${info.w}x${info.h} scrollY=${info.sy}/${info.ph} webdriver=${info.webdriver}`,
    challengeNotice].filter(Boolean).join("\n");
  const text = `${header}\n---\n${body}`;
  const cap = Math.max(1, Math.min(240_000, Number(maxChars) || 16_000));
  if (text.length <= cap) return text;
  const suffix = `\n…[truncated at ${cap} chars]`;
  return cap > suffix.length ? text.slice(0, cap - suffix.length) + suffix : text.slice(0, cap);
}
export const compactSnapshot = viewportSnapshot;
export function readerArticle() { return page("readerArticle"); }
export function click(target, opts = {}) { return page("click", { ...opts, target }); }
export function hover(target, opts = {}) { return page("hover", { ...opts, target }); }
export function fill(target, value, opts = {}) { return page("fill", { ...opts, target, value }); }
export const fillInput = fill;
export function selectOption(target, value, opts = {}) { return page("selectOption", { ...opts, target, value }); }
export async function uploadFiles(target, files, opts = {}) {
  if (backend === "extension") throw new Error("Firefox WebExtensions do not expose debugger uploads; use the manual file picker or a privileged bridge");
  if (!Array.isArray(files) || !files.length || files.some(path => typeof path !== "string" || !isAbsolute(path) || path.includes("\0"))) throw new Error("debugger uploads require a non-empty array of absolute paths without NUL");
  const conn = await connection();
  if (conn.engine !== "zen-native") throw new Error("Firefox WebExtensions do not expose debugger uploads; use the manual file picker or a privileged bridge");
  return page("uploadFiles", { ...opts, target, files });
}
export function press(key, opts = {}) { return page("press", { ...opts, key }); }
export function type(text, opts = {}) { return page("type", { ...opts, text }); }
export function scroll(opts = {}) { return page("scroll", typeof opts === "number" ? { by: opts } : opts); }
export async function evalInPage(expr, opts = {}) { return (await page("eval", { ...opts, expr }))?.value; }
export function waitFor(selectorOrOpts, timeoutMs = 15_000) {
  return page("waitFor", typeof selectorOrOpts === "string" ? { selector: selectorOrOpts, timeoutMs } : { timeoutMs, ...selectorOrOpts });
}
export async function screenshot(filePath = null, opts = {}) {
  const result = await page("screenshot", opts);
  const buffer = Buffer.from(result.base64, "base64");
  const png = buffer.length >= 24 && buffer.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
  const width = png ? buffer.readUInt32BE(16) : result.width;
  const height = png ? buffer.readUInt32BE(20) : result.height;
  const format = result.format ?? "png";
  const jpeg = buffer.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
  const nativePng = state.connection?.engine === "zen-native" && format === "png" && opts.format === "jpeg";
  if ((!nativePng && format !== (opts.format ?? "png")) || !(format === "png" ? png : format === "jpeg" && jpeg)) throw new Error("Invalid screenshot format or image header");
  const metadata = { width, height, bytes: buffer.length, format };
  if (filePath) { mkdirSync(dirname(filePath), { recursive: true }); writeFileSync(filePath, buffer); return { path: filePath, ...metadata }; }
  return { buffer, ...metadata };
}
export function detach(opts = {}) { return page("detach", opts); }
export function setOwnership(owner) { return rpc("ownership.set", { owner, tabId: state.tab }); }
export function hidePill() { return rpc("ui.hidePill"); }
export function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
