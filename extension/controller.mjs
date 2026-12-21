import { VERSION, LEASE_MS, safeUrl, pausedError, readOnly } from "./shared.mjs";
import { Workspaces, emptyState } from "./workspaces.mjs";
import { PageController, isTransientNavError } from "./page.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const INTERACTIVE_SETTLE_MS = 1_200;
const checkWaitUntil = (waitUntil = "auto") => {
  if (!["auto", "domcontentloaded", "interactive", "complete"].includes(waitUntil)) {
    throw new Error("waitUntil must be auto, domcontentloaded, interactive or complete");
  }
};
const idOf = (value, label) => {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(`${label} is required`);
  return number;
};
const idsOf = (value) => [...new Set((Array.isArray(value) ? value : [value]).map((part) => idOf(part, "tabId")))];
const nameOf = (value) => String(value || "Agent").replace(/^(?:[\p{Extended_Pictographic}\uFE0F\u200D]|\s)+/u, "").trim().slice(0, 60) || "Agent";
const missingTab = (error) => /(?:No tab with id|Invalid tab ID)/i.test(error?.message || "");

export class Controller {
  constructor(api, now = Date.now) {
    this.api = api;
    this.supportsTabGroups = typeof api.tabs?.group === "function" && typeof api.tabGroups?.update === "function";
    this.defaultMode = this.supportsTabGroups ? "group" : "window";
    this.now = now;
    this.state = emptyState();
    this.selected = new Map();
    this.pillTabs = new Set();
    this.queue = Promise.resolve();
    this.ownerWrites = Promise.resolve();
    this.generation = 0;
    this.ownerStamp = 0;
    this.pages = new PageController(api, () => this.guard(), () => this.generation, (tabId) => this.pill(tabId));
    this.workspaces = new Workspaces(this.state, (id, workspace, requireOwner) => this.removeOwnedTab(id, workspace, requireOwner), () => this.save(), now);
    this.ready = this.restore();
  }
  async restore() {
    const [session, local] = await Promise.all([this.api.storage.session.get("workspaces"), this.api.storage.local.get(["ownership", "ownerStamp"])]);
    this.state.workspaces = session.workspaces || [];
    this.state.owner = local.ownership === "user" ? "user" : "agent";
    this.ownerStamp = local.ownerStamp || 0;
  }
  save() { return this.api.storage.session.set({ workspaces: this.state.workspaces }); }
  guard() { if (this.state.owner === "user") throw pausedError(); }
  enqueue(task) {
    const handled = this.queue.then(task);
    this.queue = handled.catch(() => {});
    return handled;
  }
  async removeOwnedTab(tabId, workspace, requireOwner) {
    if (this.state.owner === "user") return false;
    try {
      const tab = await this.api.tabs.get(tabId);
      if (this.state.owner === "user" || this.workspaces.forTab(tabId) !== workspace ||
          (requireOwner && !workspace.tabOwners?.[tabId])) return false;
      // Drop stale membership when the user has dragged the tab out of the workspace.
      if (tab.incognito || (workspace.windowId != null && tab.windowId !== workspace.windowId) ||
          (workspace.mode === "group" && workspace.groupId != null && tab.groupId !== workspace.groupId)) return true;
      await this.api.tabs.remove(tabId);
      return true;
    } catch (error) { return missingTab(error); }
  }
  pill(tabId) {
    return { ownership: this.state.owner, ownerStamp: this.ownerStamp,
      visible: this.state.owner === "user" || this.pillTabs.has(tabId) || Boolean(this.workspaces.forTab(tabId)) };
  }
  async showPill(tabId) {
    this.pillTabs.add(tabId);
    await this.pushPill(tabId);
  }
  async pushPill(tabId) {
    try { await this.api.tabs.sendMessage(tabId, { channel: "firefox-agent-pill", ...this.pill(tabId) }); }
    catch {}
  }
  async changeOwner(owner) {
    if (owner === this.state.owner) return this.pill();
    this.state.owner = owner;
    this.generation++;
    const ownerStamp = this.ownerStamp = Math.max(Date.now(), this.ownerStamp + 1);
    const persist = this.ownerWrites.then(() => this.api.storage.local.set({ ownership: owner, ownerStamp }));
    this.ownerWrites = persist.catch(() => {});
    const tabs = await this.api.tabs.query({});
    await Promise.all([persist, ...tabs.filter((tab) => !tab.incognito).map((tab) => this.pushPill(tab.id))]);
    if (owner === "agent") void this.tick().catch(() => {});
    return this.pill();
  }
  async fromContent(message, sender) {
    await this.ready;
    if (sender.id !== this.api.runtime.id || !sender.tab || sender.tab.incognito ||
        !/^https?:\/\//i.test(sender.url || "")) throw new Error("Invalid capsule sender");
    if (message?.action === "state") return this.pill(sender.tab.id);
    if (sender.frameId !== 0 || message.ownerStamp !== this.ownerStamp) throw new Error("Stale capsule action");
    if (message?.action !== "take" && message?.action !== "return") throw new Error("Invalid capsule action");
    const frames = await this.api.webNavigation.getAllFrames({ tabId: sender.tab.id });
    const active = frames?.find((frame) => frame.frameId === 0 && (frame.documentLifecycle == null || frame.documentLifecycle === "active"));
    if (!active || (sender.documentId ? active.documentId !== sender.documentId : active.url !== sender.url)) {
      throw new Error("Capsule document is no longer active");
    }
    if (active.documentId) this.pages.documentIdsSeen = true;
    if (message.ownerStamp !== this.ownerStamp) throw new Error("Stale capsule action");
    this.pillTabs.add(sender.tab.id);
    await this.changeOwner(message.action === "take" ? "user" : "agent");
    return this.pill(sender.tab.id);
  }
  async tick() {
    await this.ready;
    await this.enqueue(() => this.workspaces.sweep());
  }
  async onTabCreated(tab) {
    if (!tab || tab.incognito || !Number.isSafeInteger(tab.id) || !Number.isSafeInteger(tab.openerTabId)) return;
    await this.ready;
    await this.enqueue(async () => {
      if (this.state.owner === "user") return;
      const parent = this.workspaces.forTab(tab.openerTabId);
      if (!parent || !parent.leases.some((entry) => entry.expires > this.workspaces.now())) return;
      parent.tabOwners ??= {};
      const ownerClient = parent.tabOwners[String(tab.openerTabId)];
      if (ownerClient && !parent.leases.some((entry) => entry.clientId === ownerClient && entry.expires > this.now())) return;
      if (!parent.tabs.includes(tab.id) || (ownerClient && parent.tabOwners[String(tab.id)] !== ownerClient)) {
        if (!parent.tabs.includes(tab.id)) parent.tabs.push(tab.id);
        if (ownerClient) parent.tabOwners[String(tab.id)] = ownerClient;
        await this.save();
      }
      if (!this.supportsTabGroups || parent.mode !== "group" || tab.pinned) return;
      try {
        const current = await this.tab(tab.id);
        if (current.pinned) return;
        if (current.windowId !== parent.windowId) {
          const window = await this.api.windows.get(current.windowId);
          if (window.type !== "normal" || window.incognito) return;
          await this.agentGroup({ ...parent, groupId: null }, current);
        } else await this.agentGroup(parent, current);
      } catch (error) {
        if (!missingTab(error)) throw error;
        this.workspaces.forget(tab.id);
      }
      await this.save();
    });
  }
  async onTabReplaced(added, removed) {
    await this.ready;
    this.pillTabs.delete(removed);
    this.pages.clearTab(removed);
    for (const [client, item] of this.selected) if (item.id === removed) this.selected.delete(client);
    await this.enqueue(async () => {
      const parent = this.workspaces.forTab(removed);
      if (parent && Number.isSafeInteger(added)) {
        parent.tabOwners ??= {};
        const ownerClient = parent.tabOwners[String(removed)];
        if (!parent.tabs.includes(added)) parent.tabs.push(added);
        if (ownerClient) parent.tabOwners[String(added)] = ownerClient;
      }
      this.workspaces.forget(removed);
      await this.save();
    });
  }
  async onTabRemoved(id) {
    await this.ready;
    this.pillTabs.delete(id);
    this.pages.clearTab(id);
    for (const [client, item] of this.selected) if (item.id === id) this.selected.delete(client);
    await this.enqueue(async () => { this.workspaces.forget(id); this.workspaces.pruneEmpty(); await this.save(); });
  }
  async tab(id) {
    const tab = await this.api.tabs.get(idOf(id, "tabId"));
    if (tab.incognito) throw new Error("Incognito tabs are outside this bridge");
    return tab;
  }
  client(args) {
    const client = args.clientId;
    if (typeof client !== "string" || !/^[\w-]{8,100}$/.test(client)) throw new Error("A runner clientId is required");
    return client;
  }
  view(item) {
    return { workspaceId: item.id, id: item.id, uuid: item.id, name: item.name, label: `🤖 ${item.name}`, mode: item.mode,
      groupId: item.groupId, windowId: item.windowId, ephemeral: !item.keep, tabIds: [...item.tabs] };
  }
  async listTabs(args, client) {
    const all = (await this.api.tabs.query({})).filter((tab) => !tab.incognito);
    const item = args.workspaceId != null ? this.resolve(args.workspaceId) : null;
    const [active, groups] = await Promise.all([this.api.windows.getLastFocused().catch(() => null), this.supportsTabGroups ? this.api.tabGroups.query({}) : []]);
    const labels = new Map(groups.map((group) => [group.id, group.title]));
    return {
      selectedTabId: all.find((tab) => tab.active && tab.windowId === active?.id)?.id ?? null,
      agentTabId: client ? this.getSelection(client) : null,
      tabs: all.filter((tab) => !item || item.tabs.includes(tab.id)).map((tab) => ({ ...this.tabView(tab), folderLabel: labels.get(tab.groupId) ?? null })),
    };
  }
  getSelection(client) {
    const entry = this.selected.get(client);
    if (!entry || entry.expires <= Date.now()) { this.selected.delete(client); return null; }
    entry.expires = Date.now() + LEASE_MS;
    return entry.id;
  }
  select(client, id) {
    for (const [key, item] of this.selected) if (item.expires <= Date.now()) this.selected.delete(key);
    if (this.selected.size >= 512 && !this.selected.has(client)) this.selected.delete(this.selected.keys().next().value);
    this.selected.set(client, { id, expires: Date.now() + LEASE_MS });
  }
  tabView(tab) {
    return { id: tab.id, tabId: tab.id, url: tab.url || tab.pendingUrl || "", title: tab.title || "", active: tab.active,
      pinned: tab.pinned, discarded: tab.discarded, essential: false, status: tab.status, windowId: tab.windowId,
      groupId: tab.groupId >= 0 ? tab.groupId : null, folderId: tab.groupId >= 0 ? tab.groupId : null,
      workspaceId: this.workspaces.forTab(tab.id)?.id ?? null };
  }
  resolve(key) {
    const item = this.workspaces.find(key);
    if (!item) throw new Error("Unknown FirefoxHelm workspace; native Firefox has no separate workspaces");
    return item;
  }
  async normalWindow() {
    const found = await this.api.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
    if (found && !found.incognito && found.type === "normal") return found;
    return (await this.api.windows.getAll({ windowTypes: ["normal"] })).find((window) => !window.incognito && window.type === "normal");
  }
  async agentGroup(item, tab, onGrouped) {
    let existing = [];
    if (item.groupId != null) existing = await this.api.tabs.query({ groupId: item.groupId });
    const reusable = existing.some((entry) => entry.id !== tab.id && item.tabs.includes(entry.id) && entry.windowId === tab.windowId);
    this.guard();
    const alreadyGrouped = reusable && tab.groupId === item.groupId;
    if (!alreadyGrouped) {
      if (reusable) await this.api.tabs.group({ tabIds: [tab.id], groupId: item.groupId });
      else item.groupId = await this.api.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
    }
    if (onGrouped) await onGrouped();
    if (alreadyGrouped && tab.active) return;
    this.guard();
    if (!reusable) await this.api.tabGroups.update(item.groupId, { title: `🤖 ${item.name}`, color: "blue", collapsed: !tab.active });
    else if (!tab.active && existing.every((entry) => item.tabs.includes(entry.id) && !entry.active)) {
      await this.api.tabGroups.update(item.groupId, { collapsed: true });
    }
  }
  async open(args, client) {
    const url = safeUrl(args.url === undefined ? "about:blank" : args.url);
    const mode = args.mode ?? this.defaultMode;
    if (!["group", "window"].includes(mode)) throw new Error("mode must be group or window");
    const item = args.workspaceId ? this.resolve(args.workspaceId) : this.workspaces.enter("Agent", mode, client);
    if (args.mode && item.mode !== mode) throw new Error("mode must match the selected workspace");
    this.workspaces.renew(item, client, true);
    let window = item.windowId == null ? null : await this.api.windows.get(item.windowId).catch(() => null);
    if (window?.incognito || window?.type !== "normal") window = null;
    if (!window && item.mode === "group") window = await this.normalWindow();
    this.guard();
    let tab;
    if (!window) {
      window = await this.api.windows.create({ focused: false, type: "normal", width: 1280, height: 800, url });
      tab = window?.tabs?.[0];
      if (!tab?.id && window?.id != null) {
        const candidates = await this.api.tabs.query({ windowId: window.id });
        if (candidates.length === 1 && (candidates[0].pendingUrl || candidates[0].url) === url) tab = candidates[0];
      }
      if (!tab?.id) throw new Error("Firefox did not identify the newly created tab; no tab was enrolled for cleanup");
    } else tab = await this.api.tabs.create({ windowId: window.id, active: args.active === true, url });
    item.windowId = window.id;
    item.tabs.push(tab.id);
    item.tabOwners ??= {};
    const keptClient = item.leases.some((entry) => entry.clientId === client && entry.keep === true);
    if (args.keepWorkspace === true) this.workspaces.promote(item, client);
    else if (args.keep === true) item.keep = true;
    else if (!keptClient) item.tabOwners[String(tab.id)] = client;
    this.select(client, tab.id);
    await this.save();
    if (item.mode === "group") {
      await this.agentGroup(item, tab);
      await this.save();
    }
    if (args.active === true) {
      this.guard();
      await this.api.windows.update(tab.windowId, { focused: true });
    }
    await this.pushPill(tab.id);
    return { ...this.tabView(await this.tab(tab.id)), mode: item.mode };
  }
  async activate(tab) {
    this.guard();
    await this.api.tabs.update(tab.id, { active: true });
    this.guard();
    await this.api.windows.update(tab.windowId, { focused: true });
  }
  async switchWorkspace(key) {
    const item = this.resolve(key);
    if (item.tabs.length) await this.activate(await this.tab(item.tabs.at(-1)));
    return this.view(item);
  }
  async moveTabs(args) {
    const item = this.resolve(args.workspaceId ?? args.workspace);
    const tabs = await Promise.all(idsOf(args.tabIds).map((id) => this.tab(id)));
    if (item.windowId == null || !(await this.api.windows.get(item.windowId).catch(() => null))) {
      if (item.mode === "window") throw new Error("Open a bridge-created tab in the target window workspace before moving tabs");
      item.windowId = (await this.normalWindow())?.id;
    }
    if (item.windowId == null) throw new Error("No destination Firefox window");
    for (let tab of tabs) {
      if (tab.windowId !== item.windowId) {
        this.guard();
        await this.api.tabs.move(tab.id, { windowId: item.windowId, index: -1 });
        this.workspaces.moveTab(tab.id, item);
        await this.save();
        tab = await this.tab(tab.id);
      }
      if (item.mode === "group" && !tab.pinned) {
        await this.agentGroup(item, tab, async () => {
          this.workspaces.moveTab(tab.id, item);
          await this.save();
        });
      } else this.workspaces.moveTab(tab.id, item);
    }
    await this.save();
    return { workspaceId: item.id, movedTabIds: tabs.map((tab) => tab.id), note: "User tabs moved explicitly are never enrolled for automatic cleanup." };
  }
  async unload(ids) {
    const result = { unloadedCount: 0, unloadedTabIds: [], failedTabIds: [], skippedTabIds: [] };
    for (const id of ids) {
      this.guard();
      try {
        const tab = await this.tab(id);
        if (tab.discarded || tab.active) { result.skippedTabIds.push(id); continue; }
        this.guard();
        await this.api.tabs.discard(id);
        const observed = await this.tab(id);
        (observed.discarded ? result.unloadedTabIds : result.failedTabIds).push(id);
      } catch (error) { if (error.pausedByUser) throw error; result.failedTabIds.push(id); }
    }
    result.unloadedCount = result.unloadedTabIds.length;
    return result;
  }
  async groupView(group) {
    const tabs = (await this.api.tabs.query({ groupId: group.id })).filter((tab) => !tab.incognito);
    if (!tabs.length) throw new Error("Firefox tab group has no accessible tabs");
    const item = this.state.workspaces.find((entry) => entry.groupId === group.id && tabs.some((tab) => entry.tabs.includes(tab.id)));
    const ids = tabs.map((tab) => tab.id);
    return { folderId: group.id, groupId: group.id, token: group.id, label: group.title ?? "", title: group.title ?? "",
      kind: "tab-group", color: group.color, collapsed: group.collapsed, windowId: group.windowId, workspaceId: item?.id ?? null,
      parentFolderId: null, tabIds: ids, allTabIds: ids, tabs: ids.map((tabId) => ({ tabId })) };
  }
  groupProps(args) {
    return { ...(args.label != null || args.title != null ? { title: String(args.label ?? args.title).slice(0, 120) } : {}),
      ...(args.collapsed != null ? { collapsed: Boolean(args.collapsed) } : {}), ...(args.color != null ? { color: args.color } : {}) };
  }
  async groups(method, args) {
    if (method === "folder.list") {
      const groups = await this.api.tabGroups.query({});
      const views = (await Promise.all(groups.map((group) => this.groupView(group).catch(() => null)))).filter(Boolean);
      const filter = args.workspaceId ?? args.workspace ?? args.space;
      const workspace = filter == null ? null : this.resolve(filter);
      return { folders: workspace ? views.filter((entry) => entry.workspaceId === workspace.id || entry.tabIds.some((id) => workspace.tabs.includes(id))) : views };
    }
    if (method === "folder.create" || method === "folder.removeTabs") {
      const ids = idsOf(args.tabIds);
      if (!ids.length) throw new Error("Firefox tab groups need at least one existing, unpinned tab");
      const tabs = await Promise.all(ids.map((id) => this.tab(id)));
      this.guard();
      if (method === "folder.removeTabs") {
        const grouped = tabs.filter((tab) => tab.groupId >= 0).map((tab) => tab.id);
        if (grouped.length) await this.api.tabs.ungroup(grouped);
        return { removed: grouped.length, removedCount: grouped.length };
      }
      const workspace = args.workspaceId ?? args.workspace;
      if (workspace != null && tabs.some((tab) => !this.resolve(workspace).tabs.includes(tab.id))) {
        throw new Error("Move tabs into the specified workspace first or omit workspace to organize user tabs in place");
      }
      if (tabs.some((tab) => tab.pinned || tab.windowId !== tabs[0].windowId)) throw new Error("Firefox groups require unpinned tabs in one window");
      const id = await this.api.tabs.group({ tabIds: ids, createProperties: { windowId: tabs[0].windowId } });
      this.guard();
      const view = await this.groupView(await this.api.tabGroups.update(id, this.groupProps(args)));
      const downgraded = args.parentFolderId != null || (args.kind != null && args.kind !== "tab-group");
      return { ...view, settled: true, ...(downgraded ? { downgraded: true, warning: "Firefox does not support nested Zen folders; created a flat tab group." } : {}) };
    }
    const id = idOf(args.folderId ?? args.groupId ?? args.token, "groupId");
    const view = await this.groupView(await this.api.tabGroups.get(id));
    this.guard();
    switch (method) {
      case "folder.update": return this.groupView(await this.api.tabGroups.update(id, this.groupProps(args)));
      case "folder.addTabs": {
        const tabs = await Promise.all(idsOf(args.tabIds).map((tabId) => this.tab(tabId)));
        if (tabs.some((tab) => tab.pinned || tab.windowId !== view.windowId)) throw new Error("Firefox groups require unpinned tabs in one window");
        const ids = tabs.filter((tab) => tab.groupId !== id).map((tab) => tab.id);
        this.guard();
        if (ids.length) await this.api.tabs.group({ tabIds: ids, groupId: id });
        return { ...await this.groupView(await this.api.tabGroups.get(id)), addedCount: ids.length, added: ids.length };
      }
      case "folder.ungroup":
        await this.api.tabs.ungroup(view.tabIds);
        return { removed: true, ungroupedFolderId: id, token: id, ungrouped: true };
      case "folder.delete":
        await this.api.tabs.remove(view.tabIds);
        return { removed: true, deletedFolderId: id, token: id, closed: true };
      case "folder.unload": {
        const result = await this.unload(view.tabIds);
        if (args.collapse !== false) {
          this.guard();
          const now = await this.api.tabs.query({ groupId: id });
          if (now.length && now.every((tab) => !tab.active)) {
            this.guard();
            await this.api.tabGroups.update(id, { collapsed: true });
            result.collapsed = true;
          } else result.collapsed = false;
        }
        return result;
      }
      case "folder.moveToWorkspace": {
        const item = this.resolve(args.workspace ?? args.workspaceId);
        const window = await this.api.windows.get(item.windowId).catch(() => null);
        if (!window || window.incognito) throw new Error("Open a bridge-created tab in the destination workspace first");
        this.guard();
        if (window.id !== view.windowId) await this.api.tabGroups.move(id, { windowId: window.id, index: -1 });
        for (const tabId of view.tabIds) {
          this.workspaces.moveTab(tabId, item);
        }
        await this.save();
        if (args.switchTo === true) await this.activate(await this.tab(view.tabIds[0]));
        return { ...await this.groupView(await this.api.tabGroups.get(id)), workspaceId: item.id };
      }
      default: throw new Error("Unknown Firefox group operation");
    }
  }
  async waitLoad(tabId, timeoutMs, expected, waitUntil = "auto", targetUrl) {
    checkWaitUntil(waitUntil);
    const end = this.now() + Math.min(40_000, Math.max(0, Number(timeoutMs ?? 20_000) || 0));
    const committed = (tab) => tab.url && !tab.pendingUrl && (!expected || tab.url !== expected) &&
      (!/^https?:\/\//i.test(targetUrl) || /^https?:\/\//i.test(tab.url));
    let interactiveSince, interactiveUrl, interactiveDocument;
    do {
      let tab, readyState, documentId;
      try {
        tab = await this.tab(tabId);
        if (committed(tab) && tab.status === "complete") readyState = "complete";
        else if (committed(tab) && waitUntil !== "complete" && /^https?:\/\//i.test(tab.url)) {
          const frame = await this.pages.main(tab);
          const info = await this.pages.send(tabId, frame, "info");
          if (info?.url === tab.url && ["interactive", "complete"].includes(info.readyState)) {
            const current = await this.tab(tabId);
            if (committed(current) && current.url === tab.url && frame.documentId === (await this.pages.main(current)).documentId) {
              documentId = frame.documentId;
              readyState = current.status === "complete" ? "complete" : info.readyState;
            }
          }
        }
      } catch (error) {
        if (!isTransientNavError(error)) throw error;
      }
      let deadline = end;
      if (readyState) {
        const loaded = { loaded: true, readyState, tabId, url: tab.url };
        if (readyState === "complete" || waitUntil !== "auto") return loaded;
        if (interactiveUrl !== tab.url || interactiveDocument !== documentId) interactiveSince = undefined;
        interactiveUrl = tab.url;
        interactiveDocument = documentId;
        interactiveSince ??= this.now();
        const stableAt = interactiveSince + INTERACTIVE_SETTLE_MS;
        if (stableAt <= end && this.now() >= stableAt) return { ...loaded, settledAfterInteractive: true };
        deadline = Math.min(end, stableAt);
      } else interactiveSince = undefined;
      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      await pause(Math.min(100, remaining));
    } while (true);
    return { loaded: false, timedOut: true, tabId };
  }
  async dispatch(method, args = {}) {
    await this.ready;
    if (!this.supportsTabGroups && (method.startsWith("folder.") || args.mode === "group")) {
      throw new Error("Tab groups require Firefox 139+ with tabGroups enabled; use mode: 'window'");
    }
    if (method.startsWith("page.") && (args.trusted === true || method === "page.uploadFiles")) {
      throw new Error("Firefox WebExtensions have no debugger input or file upload API. Omit trusted: true for DOM events, or use manual input or a privileged Gecko bridge.");
    }
    const client = args.clientId;
    if (method === "ownership.set") {
      if (args.owner !== "user") throw new Error("RPC cannot unlock ownership; click 「交还 Agent」 in the capsule");
      if (Number.isInteger(args.tabId)) this.pillTabs.add(args.tabId);
      return this.changeOwner("user");
    }
    if (method === "ui.hidePill") return { hidden: false, reason: "The ownership capsule cannot be disabled by RPC" };
    if (method === "runner.release" || method === "workspace.complete") {
      return this.enqueue(() => this.workspaces.release(this.client(args), args.workspaceId, args.keepWorkspace === true, args.keepWorkspaceIds));
    }
    if (method === "runner.heartbeat" || method === "workspace.keep") {
      return this.enqueue(async () => {
        if (method === "workspace.keep") this.guard();
        const runner = this.client(args);
        const workspace = args.workspaceId ? this.resolve(args.workspaceId) : null;
        let renewed = 0;
        for (const item of workspace ? [workspace] : this.state.workspaces) {
          if (this.workspaces.renew(item, runner)) { renewed++; if (method === "workspace.keep") this.workspaces.promote(item, runner); }
        }
        await this.save();
        return { renewed, kept: method === "workspace.keep" && renewed > 0 };
      });
    }
    const epoch = this.generation;
    if (!readOnly(method, args)) this.guard();
    if (args.waitLoad === true) checkWaitUntil(args.waitUntil);
    const current = this.workspaces.find(args.leaseWorkspaceId);
    if (client && this.workspaces.renew(current, client)) await this.save();
    if (method === "status") {
      if (!this.pages.documentIdsSeen) {
        const tabs = await this.api.tabs.query({});
        const probe = tabs.find((tab) => !tab.incognito && /^https?:/.test(tab.url)) || tabs.find((tab) => !tab.incognito);
        if (probe) await this.pages.documents(probe).catch(() => {});
      }
      return { bridgeVersion: VERSION, ownership: this.state.owner, tabId: args.tabId ?? (client ? this.getSelection(client) : null),
        defaultMode: this.defaultMode, leaseTtlMs: LEASE_MS, capabilities: { tabGroups: this.supportsTabGroups,
          documentId: this.pages.documentIdsSeen, backgroundScreenshot: typeof this.api.tabs.captureTab === "function",
          trustedInput: false, debuggerBanner: false } };
    }
    if (method === "workspace.list") return { workspaces: this.state.workspaces.map((item) => this.view(item)) };
    if (method === "tab.list") return this.listTabs(args, client);
    if (method === "folder.list") return this.groups(method, args);
    if (method === "debug.console") return { entries: [], supported: false, note: "Console history is not collected by this bridge" };
    if (method === "tab.select" && args.activate !== true) return this.selectTab(args, false);
    let result;
    if (method.startsWith("page.") && !["page.navigate", "page.back", "page.forward", "page.reload"].includes(method)) {
      const tab = await this.tab(args.tabId ?? this.getSelection(client));
      if (method === "page.waitForLoad") return this.waitLoad(tab.id, args.timeoutMs, undefined, args.waitUntil);
      if (!readOnly(method, args) && epoch !== this.generation) throw pausedError();
      return this.pages.dispatch(method, tab, args);
    }
    result = await this.enqueue(() => {
      if (epoch !== this.generation) throw pausedError();
      return this.mutate(method, args);
    });
    if (args.waitLoad === true && result?.tabId != null) {
      const loaded = await this.waitLoad(result.tabId, args.timeoutMs, result.previousUrl, args.waitUntil, args.url);
      return { ...result, ...loaded };
    }
    return result;
  }
  async selectTab(args, activate) {
    const client = this.client(args);
    const tab = await this.tab(args.tabId ?? this.getSelection(client));
    if (activate) await this.activate(tab);
    this.select(client, tab.id);
    return this.tabView(tab);
  }
  async mutate(method, args) {
    this.guard();
    const client = args.clientId;
    switch (method) {
      case "workspace.enter": {
        const mode = args.mode ?? this.defaultMode;
        if (!["group", "window"].includes(mode)) throw new Error("mode must be group or window");
        const item = this.workspaces.enter(nameOf(args.name), mode, this.client(args), { create: args.create !== false, keep: args.ephemeral === false || args.autoClose === false });
        await this.save();
        if (args.switchTo === true) return this.switchWorkspace(item.id);
        return this.view(item);
      }
      case "workspace.switch": return this.switchWorkspace(args.uuid ?? args.name ?? args.workspaceId);
      case "workspace.remove": {
        const item = this.resolve(args.uuid ?? args.name ?? args.workspaceId);
        const removed = await this.workspaces.remove(item);
        return { removed, removedUuid: removed ? item.id : null };
      }
      case "tab.open": return this.open(args, this.client(args));
      case "tab.select": return this.selectTab(args, true);
      case "tab.close": {
        const tab = await this.tab(args.tabId ?? this.getSelection(client));
        this.guard();
        await this.api.tabs.remove(tab.id);
        this.workspaces.forget(tab.id);
        this.workspaces.pruneEmpty();
        await this.save();
        return { closedTabId: tab.id };
      }
      case "tab.moveToWorkspace": return this.moveTabs(args);
      case "tab.pin": {
        const ids = idsOf(args.tabIds ?? this.getSelection(client));
        await Promise.all(ids.map((id) => this.tab(id)));
        const pinned = args.pinned !== false;
        for (const id of ids) { this.guard(); await this.api.tabs.update(id, { pinned }); }
        return { tabIds: ids, pinned };
      }
      case "tab.unload": return this.unload(idsOf(args.tabIds ?? this.getSelection(client)));
      case "page.navigate": case "page.back": case "page.forward": case "page.reload": {
        const tab = await this.tab(args.tabId ?? this.getSelection(client));
        this.guard();
        if (method === "page.navigate") await this.api.tabs.update(tab.id, { url: safeUrl(args.url) });
        if (method === "page.back") await this.api.tabs.goBack(tab.id);
        if (method === "page.forward") await this.api.tabs.goForward(tab.id);
        if (method === "page.reload") await this.api.tabs.reload(tab.id, { bypassCache: args.bypassCache === true });
        this.pages.clearTab(tab.id);
        return { tabId: tab.id, ...(["page.back", "page.forward"].includes(method) ? { previousUrl: tab.url } : {}) };
      }
      default: if (method.startsWith("folder.")) return this.groups(method, args);
    }
    throw new Error("Unknown Firefox RPC method");
  }
}
