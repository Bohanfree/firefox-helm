import { challengeFrame, pausedError } from "./shared.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const http = (url) => /^https?:\/\//i.test(url || "");
const childUrl = (url) => http(url) || /^about:(?:blank|srcdoc)(?:[?#].*)?$/i.test(url || "");
const sameDocument = (left, right) => left.frameId === right.frameId && left.documentId === right.documentId && (left.documentId || left.url === right.url);
const missingReceiver = /receiving end does not exist|could not establish connection/i;
const navigationErrors = [
  /^Page content is available only in loaded HTTP\(S\) tabs$/,
  /^(?:Document missing|No content response|Page evaluation (?:failed|timed out))$/,
  /execution context (?:was destroyed|is not available)|cannot find context with specified id|context (?:was |has been )?invalidated|inspected target navigated/i,
  /no (?:document|frame) with id|frame(?: with id .+)? (?:was removed|is not ready)/i,
  missingReceiver, /message (?:port|channel) (?:is |was )?closed|back\/forward cache/i,
];
export function isTransientNavError(error) {
  return !error?.pausedByUser && navigationErrors.some((pattern) => pattern.test(error?.message || String(error)));
}

function imageOptions({ format = "png", quality = 82, scale = 1 }) {
  if (!["png", "jpeg"].includes(format)) throw new Error("format must be png or jpeg");
  if (!Number.isInteger(quality) || quality < 1 || quality > 100) throw new Error("quality must be an integer from 1 to 100");
  if (!Number.isFinite(scale) || scale < 0.1 || scale > 2) throw new Error("scale must be between 0.1 and 2");
  return { format, scale, ...(format === "jpeg" ? { quality } : {}) };
}
function framePath(docs, frame) {
  const path = [];
  let current = docs.find((entry) => sameDocument(entry, frame));
  while (current?.frameId) {
    if (!childUrl(current.url) || challengeFrame(current.url) || path.includes(current)) return [];
    path.push(current);
    current = docs.find((entry) => entry.frameId === current.parentFrameId);
  }
  return current && http(current.url) ? [...path, current] : [];
}
export class PageController {
  constructor(api, guard, generation, pillState) {
    this.api = api;
    this.guard = guard;
    this.generation = generation;
    this.pillState = pillState;
    this.refs = new Map();
    this.documentIdsSeen = false;
    this.queues = new Map();
  }
  clearTab(id) { for (const key of this.refs.keys()) if (key.startsWith(`${id}:`)) this.refs.delete(key); }
  serial(tabId, task) {
    const prior = this.queues.get(tabId) || Promise.resolve();
    const current = prior.then(task);
    const tail = current.catch(() => {});
    this.queues.set(tabId, tail);
    void tail.then(() => { if (this.queues.get(tabId) === tail) this.queues.delete(tabId); });
    return current;
  }
  async documents(tab) {
    const frames = await this.api.webNavigation.getAllFrames({ tabId: tab.id });
    if (frames?.some((frame) => frame.documentId)) this.documentIdsSeen = true;
    return (frames || []).filter((frame) => frame.documentLifecycle == null || frame.documentLifecycle === "active");
  }
  async main(tab) {
    const frame = (await this.documents(tab)).find((entry) => entry.frameId === 0 && http(entry.url));
    if (!frame) throw new Error("Page content is available only in loaded HTTP(S) tabs");
    return frame;
  }
  channel(frame) { return frame.documentId ? { documentId: frame.documentId } : { frameId: frame.frameId }; }
  async send(tabId, frame, operation, args = {}, epoch) {
    const options = this.channel(frame);
    const message = { channel: "firefox-agent-page", operation, args, expectedUrl: frame.documentId ? undefined : frame.url };
    const check = () => { if (epoch !== undefined) this.check(epoch); };
    const send = async () => {
      check();
      if (epoch !== undefined) await this.api.tabs.sendMessage(tabId, { channel: "firefox-agent-pill", ...this.pillState(tabId) }, options);
      check();
      return this.api.tabs.sendMessage(tabId, message, options);
    };
    let reply;
    try { reply = await send(); }
    catch (error) {
      if (error.pausedByUser || !missingReceiver.test(error.message)) throw error;
      check();
      await this.api.scripting.executeScript({ target: { tabId, ...(frame.documentId ? { documentIds: [frame.documentId] } : { frameIds: [frame.frameId] }) },
        files: ["content-core.js", "content.js"] });
      reply = await send();
    }
    if (reply?.pausedByUser) throw pausedError();
    if (!reply?.ok) throw new Error(reply?.error || "No content response");
    return reply.result;
  }
  check(epoch) { this.guard(); if (epoch !== this.generation()) throw pausedError(); }
  async scan(tab, args) {
    const docs = await this.documents(tab);
    const root = docs.find((frame) => frame.frameId === 0 && http(frame.url));
    if (!root) return { url: tab.url || "", title: tab.title || "", text: "", info: null, elements: [], headings: [], challenge: false };
    const key = `${tab.id}:${args.clientId || "anonymous"}`;
    const previous = this.refs.get(key);
    const within = args.within;
    let scope = root, scopeRef = within;
    if (typeof within === "string" && within.startsWith("@")) {
      const route = previous?.get(within.slice(1));
      scope = route && framePath(docs, route.frame)[0];
      if (!scope) {
        throw new Error("Stale snapshot scope; scan the page again");
      }
      scopeRef = within.replace(/^@f\d+_/, "@");
    }
    const scanFrame = (frame, options) => this.send(tab.id, frame, "scan", { ...options, framePrefix: frame.frameId ? `f${frame.frameId}_` : "" });
    const main = await scanFrame(scope, { ...args, within: scopeRef });
    const all = [{ frame: scope, result: main }];
    const routes = new Map();
    let challenge = main.challenge;
    let scanCount = 0;
    const buffer = Number.isFinite(args.bufferPx) ? Math.max(0, Math.min(1600, args.bufferPx)) : 120;
    const viewport = args.viewportOnly !== false && main.info.w >= 50 && main.info.h >= 50;
    const descend = async (parent, result, clip) => {
      if (result.info.challenge || scanCount >= 24) return;
      for (const child of docs.filter((entry) => entry.parentFrameId === parent.frameId).slice(0, 40)) {
        if (scanCount >= 24) break;
        if (!childUrl(child.url)) continue;
        if (challengeFrame(child.url)) { challenge = true; continue; }
        scanCount++;
        const geometry = await this.send(tab.id, child, "geometry").catch(() => null);
        const box = result.frames.find((entry) => entry.index === geometry?.index);
        if (!box || box.challenge) { if (box?.challenge) challenge = true; continue; }
        if (!box.visible) continue;
        if (viewport && (box.left > clip.right + buffer || box.top > clip.bottom + buffer ||
            box.left + box.width < clip.left - buffer || box.top + box.height < clip.top - buffer)) continue;
        const bounds = !viewport ? null : { left: Math.max(0, clip.left - box.x), top: Math.max(0, clip.top - box.y),
          right: Math.min(geometry.info.w, clip.right - box.x), bottom: Math.min(geometry.info.h, clip.bottom - box.y) };
        const childResult = await scanFrame(child, { ...args, within: null, bounds }).catch(() => null);
        if (!childResult) continue;
        challenge ||= childResult.challenge;
        all.push({ frame: child, result: childResult });
        await descend(child, childResult, bounds);
      }
    };
    if (!within && args.includeSubframes !== false) await descend(root, main, { left: 0, top: 0, right: main.info.w, bottom: main.info.h });
    const elements = [], headings = [], text = [];
    const max = Math.min(1000, Math.max(1, Number(args.maxElements) || 500));
    for (const { frame, result } of all) {
      const emitted = new Set();
      for (const element of result.elements) {
        if (elements.length >= max) break;
        emitted.add(element.ref);
        routes.set(element.ref, { frame });
        elements.push(frame.frameId ? { ...element, frameId: frame.frameId } : element);
      }
      headings.push(...result.headings);
      const lines = result.text.split("\n").filter((line) => !line.startsWith("@") || emitted.has(line.split(" ", 1)[0].slice(1)));
      if (frame.frameId && lines.some(Boolean)) text.push(`[frame f${frame.frameId}]`);
      text.push(...lines);
    }
    if (this.refs.size >= 128 && !this.refs.has(key)) this.refs.delete(this.refs.keys().next().value);
    this.refs.set(key, routes);
    return { title: main.title, url: main.url, info: main.info, elements, headings, text: text.join("\n").slice(0, 240_000), challenge };
  }
  async target(tab, args) {
    const ref = typeof args.target === "string" && args.target.match(/^@((?:f\d+_)?\d+)$/);
    if (!ref) return { frame: await this.main(tab), args };
    const route = this.refs.get(`${tab.id}:${args.clientId || "anonymous"}`)?.get(ref[1]);
    const frame = route && framePath(await this.documents(tab), route.frame)[0];
    if (!frame) {
      throw new Error("Stale or foreign frame ref; run viewportSnapshot/observe again");
    }
    return { frame, args: { ...args, target: args.target.replace(/^@f\d+_/, "@") } };
  }
  async capture(tab, args, info, epoch) {
    const options = imageOptions(args);
    const { w: width, h: height, sx, sy, pw, ph } = info;
    const rect = args.fullPage ? { x: 0, y: 0, width: pw, height: ph } : { x: sx, y: sy, width, height };
    if (!Object.values(rect).every(Number.isFinite) || rect.width <= 0 || rect.height <= 0 ||
        Math.ceil(rect.width * options.scale) * Math.ceil(rect.height * options.scale) > 32_000_000) {
      throw new Error("Invalid screenshot size or more than 32 million pixels; reduce scale");
    }
    if (typeof this.api.tabs.captureTab !== "function") throw new Error("Firefox tabs.captureTab is unavailable");
    this.check(epoch);
    const data = await this.api.tabs.captureTab(tab.id, { ...options, rect });
    this.check(epoch);
    const prefix = `data:image/${options.format};base64,`;
    if (!data?.startsWith(prefix) || data.length === prefix.length) throw new Error("Unexpected Firefox screenshot format");
    return { base64: data.slice(prefix.length), format: options.format,
      width: Math.round(rect.width * options.scale), height: Math.round(rect.height * options.scale) };
  }
  async evaluate(tab, args, epoch) {
    if (typeof args.expr !== "string" || !args.expr.trim()) throw new Error("A page expression is required");
    const frame = await this.main(tab);
    const info = await this.send(tab.id, frame, "info");
    if (info.challenge) throw new Error("Browser challenge detected; ask the user to take over");
    this.check(epoch);
    const timeout = Math.min(35_000, Math.max(50, Number(args.timeoutMs) || 8000));
    let timer;
    try {
      const result = await Promise.race([
        this.api.scripting.executeScript({ target: { tabId: tab.id, ...(frame.documentId ? { documentIds: [frame.documentId] } : { frameIds: [0] }) }, world: "MAIN",
          func: async (expression, expectedUrl) => {
            if (expectedUrl && location.href !== expectedUrl) return { error: "Inspected target navigated" };
            try {
              const value = await (0, eval)(expression);
              return { value: typeof value === "bigint" ? String(value) : value === undefined ? null : JSON.parse(JSON.stringify(value)) };
            } catch (error) { return { error: String(error?.message || error) }; }
          }, args: frame.documentId ? [args.expr] : [args.expr, frame.url] }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Page evaluation timed out")), timeout); }),
      ]);
      this.check(epoch);
      const response = result[0]?.result;
      if (!response || response.error) throw new Error(response?.error || "Page evaluation failed");
      return response;
    } finally { clearTimeout(timer); }
  }
  async wait(tab, args, epoch) {
    if (typeof args.expr === "string" && !args.expr.trim()) throw new Error("A page expression is required");
    const modes = [args.expr, args.selector, args.text, args.url ?? args.urlRegex].filter((value) => value != null);
    if (modes.length !== 1 || typeof modes[0] !== "string" || !modes[0].trim() ||
        (args.urlRegex != null && typeof args.urlRegex !== "string")) throw new Error("Specify one selector, text, url/urlRegex or expression");
    const pattern = args.urlRegex == null ? null : new RegExp(args.urlRegex);
    const deadline = Date.now() + Math.min(40_000, Math.max(50, Number(args.timeoutMs) || 15_000));
    do {
      try {
        if (args.expr != null) {
          this.check(epoch);
          const result = await this.evaluate(tab, { ...args, timeoutMs: Math.max(50, deadline - Date.now()) }, epoch);
          this.check(epoch);
          if (result.value) return { found: true, value: result.value };
        } else if (args.url != null || pattern) {
          const url = (await this.api.tabs.get(tab.id)).url || "";
          if (url && (!args.url || url.includes(args.url)) && (!pattern || pattern.test(url))) return { found: true };
        } else {
          const frame = await this.main(tab);
          const found = args.text != null
            ? await this.send(tab.id, frame, "hasText", { text: args.text, ignoreCase: args.ignoreCase === true })
            : await this.send(tab.id, frame, "hasSelector", { selector: args.selector });
          if (found) return { found: true };
        }
      } catch (error) {
        if (!isTransientNavError(error)) throw error;
        if (args.expr != null) this.check(epoch);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(120, remaining));
    } while (Date.now() < deadline);
    return { found: false, timedOut: true };
  }
  async dispatch(method, tab, args) {
    if (args.trusted === true || method === "page.uploadFiles") throw new Error("Firefox WebExtensions have no debugger input or uploads. Use DOM events without trusted: true or a privileged bridge.");
    const epoch = this.generation();
    if (method === "page.info" || method === "page.readerArticle") {
      const frame = await this.main(tab).catch((error) => {
        if (!isTransientNavError(error)) throw error;
        return null;
      });
      if (!frame) return { url: tab.url || "", title: tab.title || "", text: "", supported: false };
      return this.send(tab.id, frame, method.slice(5));
    }
    if (method === "page.scan") return this.serial(tab.id, () => this.scan(tab, args));
    if (method === "page.waitFor" && args.expr == null) return this.wait(tab, args, epoch);
    return this.serial(tab.id, async () => {
      this.check(epoch);
      if (method === "page.detach") return { detached: false };
      if (method === "page.waitFor") return this.wait(tab, args, epoch);
      if (method === "page.eval") return this.evaluate(tab, args, epoch);
      if (method === "page.screenshot") {
        const frame = await this.main(tab);
        const info = await this.send(tab.id, frame, "info");
        if (info.challenge) throw new Error("Browser challenge detected; ask the user to take over");
        return this.capture(tab, args, info, epoch);
      }
      const action = method.slice(5);
      if (!["click", "hover", "fill", "press", "type", "scroll", "selectOption"].includes(action)) throw new Error("Unknown page operation");
      const target = await this.target(tab, args);
      if (target.frame.frameId) {
        const info = await this.send(tab.id, await this.main(tab), "info");
        if (info.challenge) throw new Error("Browser challenge detected; ask the user to take over");
      }
      return this.send(tab.id, target.frame, action, target.args, epoch);
    });
  }
}
