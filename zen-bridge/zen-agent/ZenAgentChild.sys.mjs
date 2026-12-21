// ZenAgentChild.sys.mjs - Content-process JSWindowActorChild for Zen Agent Bridge
// Runs natively in Gecko content processes: zero navigator.webdriver, full Shadow DOM
// + same-origin iframe traversal, and true isTrusted:true input via Mozilla Event.sys.mjs.

import { event as wdEvent } from "chrome://remote/content/shared/webdriver/Event.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const CLICKABLE_ROLE = /^(button|link|tab|menuitem|menuitemcheckbox|menuitemradio|option|checkbox|radio|switch|combobox|listbox|textbox|searchbox|slider|spinbutton|treeitem)$/i;
const CONTAINER_ROLE = /^(combobox|listbox|menu|tablist|tree|radiogroup)$/i;
const UPLOAD_TOKEN_TTL_MS = 15_000;
const SKIP_TAG = new Set(["script", "style", "noscript", "template", "svg", "path", "meta", "link", "head"]);
const challengePattern = /captcha|turnstile|challenges\.cloudflare\.com|(?:arkose|funcaptcha)\.com|challenge-platform/i;
function challengeNode(el) {
  if (!el?.getAttribute) return false;
  if (["iframe", "frame"].includes(el.localName)) return challengePattern.test(["src", "title", "name", "id", "class"].map(k => el.getAttribute(k)).join(" "));
  return /(?:^|\s)(?:g-recaptcha|h-captcha|cf-turnstile|recaptcha-badge|grecaptcha-badge)(?:\s|$)/i.test(el.getAttribute("class") || "") || /^(?:cf-chl-|cf-turnstile|recaptcha-|hcaptcha-)/i.test(el.id || "");
}
function blocked(el) {
  for (let node = el; node;) {
    if (challengeNode(node)) return true;
    const parent = node.parentElement;
    const root = parent?.openOrClosedShadowRoot || parent?.shadowRoot;
    const slot = node.assignedSlot || (root && [...(root.querySelectorAll?.("slot") ?? [])].find(candidate =>
      candidate.assignedNodes().includes(node)));
    node = slot || parent || node.getRootNode?.()?.host;
  }
  return false;
}

function clean(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

export function safeClone(val, depth = 0, state = { remaining: 5000, ancestors: new WeakSet() }) {
  if (--state.remaining < 0) return "[max-nodes]";
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === "boolean" || t === "number" || t === "string") return val;
  if (t === "bigint") return String(val);
  if (t !== "object") return `[${t}]`;
  if (state.ancestors.has(val)) return "[Circular]";
  if (depth > 8) return "[max-depth]";
  state.ancestors.add(val);
  try {
    if (Array.isArray(val)) {
      const out = [];
      const length = Math.min(val.length, 500);
      for (let index = 0; index < length && state.remaining > 0; index++) {
        out.push(safeClone(val[index], depth + 1, state));
      }
      if (out.length < length) out.push("[max-nodes]");
      return out;
    }
    const entries = [];
    for (const key of Object.keys(val).slice(0, 200)) {
      if (state.remaining <= 0) { entries.push(["[max-nodes]", true]); break; }
      try {
        entries.push([key, safeClone(val[key], depth + 1, state)]);
      } catch (_) {
        state.remaining--;
        entries.push([key, "[unreadable]"]);
      }
    }
    return Object.fromEntries(entries);
  } catch (_) {
    return "[unreadable]";
  } finally {
    state.ancestors.delete(val);
  }
}

function frameOffset(frame) {
  const rect = frame.getBoundingClientRect();
  const style = frame.ownerDocument.defaultView.getComputedStyle(frame);
  return {
    x: rect.left + frame.clientLeft + (parseFloat(style.paddingLeft) || 0),
    y: rect.top + frame.clientTop + (parseFloat(style.paddingTop) || 0),
  };
}

function clickRect(element, win) {
  const style = win.getComputedStyle(element);
  if (style.display === "inline" && typeof element.getClientRects === "function") {
    const lineRects = Array.from(element.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    if (lineRects.length > 1) return lineRects[0];
  }
  const rect = element.getBoundingClientRect();
  if (rect.width && rect.height || style.display !== "contents") return rect;
  for (const child of element.children) {
    const childRect = clickRect(child, win);
    if (childRect.width && childRect.height) return childRect;
  }
  const range = element.ownerDocument.createRange();
  range.selectNodeContents(element);
  return range.getBoundingClientRect();
}

function sameOriginFrameDocument(frame) {
  let doc;
  try { doc = frame.contentDocument; } catch (err) { if (err.name !== "SecurityError") throw err; }
  const parentPrincipal = frame.ownerDocument?.nodePrincipal;
  const childPrincipal = doc?.nodePrincipal;
  return parentPrincipal && childPrincipal && !parentPrincipal.equals(childPrincipal) ? null : doc;
}

function isChallengeDocument(doc) {
  return /^(?:just a moment|attention required|checking your browser)[.!… ]*$/i.test(doc?.title || "") && Boolean(doc?.querySelector?.('#challenge-running, #challenge-form, #cf-challenge-running, #challenge-stage') || doc?.querySelector?.('script[src*="/cdn-cgi/challenge-platform/"]'));
}

function checkInputTarget(document, locate) {
  let scope = document;
  let element;
  while (scope) {
    const target = locate(scope);
    if (!target || target === element) return element;
    if (blocked(target)) throw new Error("Challenge interaction blocked");
    element = target;
    scope = element.openOrClosedShadowRoot || element.shadowRoot;
  }
  return element;
}

function checkInputPoint(document, x, y) {
  while (document) {
    const hit = checkInputTarget(document, scope => scope.elementFromPoint?.(x, y));
    if (hit?.localName !== "iframe" && hit?.localName !== "frame") return;
    document = sameOriginFrameDocument(hit);
    if (document?.elementFromPoint) {
      const offset = frameOffset(hit);
      x -= offset.x;
      y -= offset.y;
    }
  }
}

function checkFocusedInput(document) {
  while (document) {
    const focused = checkInputTarget(document, scope => scope.activeElement);
    if (focused?.localName !== "iframe" && focused?.localName !== "frame") return;
    document = sameOriginFrameDocument(focused);
  }
}

function composedChildren(node) {
  const assigned = node.localName === "slot" && node.assignedNodes?.({ flatten: true });
  if (assigned?.length) return assigned;
  const root = node.openOrClosedShadowRoot || node.shadowRoot || node;
  return root.childNodes || [];
}

function viewportBounds(win, doc) {
  const rawVw = win?.innerWidth || doc?.documentElement?.clientWidth || 0;
  const rawVh = win?.innerHeight || doc?.documentElement?.clientHeight || 0;
  const collapsed = rawVw < 50 || rawVh < 50;
  return { vw: collapsed ? 1280 : rawVw, vh: collapsed ? 800 : rawVh, collapsed };
}

const WD_KEY_CHAR = {
  Enter: "\uE007",
  Return: "\uE006",
  Escape: "\uE00C",
  Esc: "\uE00C",
  Tab: "\uE004",
  Backspace: "\uE003",
  Delete: "\uE017",
  Space: " ",
  " ": " ",
  ArrowUp: "\uE013",
  ArrowDown: "\uE015",
  ArrowLeft: "\uE012",
  ArrowRight: "\uE014",
  Home: "\uE011",
  End: "\uE010",
  PageUp: "\uE00E",
  PageDown: "\uE00F",
};

export class ZenAgentChild extends JSWindowActorChild {
  constructor() {
    super();
    this._refs = new Map(); // refKey (string, e.g. "12") -> WeakRef<Element>
    this._refCounter = 0;
    this._framePrefix = "";
    this._uploads = new Map();
    this._nextUploadToken = 0;
  }

  didDestroy() {
    for (const entry of this._uploads.values()) clearTimeout(entry.timer);
    this._uploads.clear();
  }

  _nextFrame() {
    const win = this.contentWindow;
    return new Promise((resolve) => {
      if (!win || win.closed) return resolve();
      if (this.document?.hidden) {
        setTimeout(resolve, 25);
        return;
      }
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };
      const timer = setTimeout(done, 80);
      win.requestAnimationFrame(() => win.requestAnimationFrame(done));
    });
  }

  _resolveTarget(target) {
    const doc = this.document;
    if (!doc) throw new Error("No document in frame");
    if (this._getPageInfo().challenge) throw new Error("Challenge interaction blocked");
    if (typeof target === "string") {
      const refMatch = target.match(/^@(?:(f\d+)_)?(\d+)$/);
      if (refMatch) {
        if ((refMatch[1] || "") !== this._framePrefix) {
          throw new Error(`Frame prefix mismatch for ref: ${target}`);
        }
        const wr = this._refs.get(refMatch[2]);
        const el = wr ? wr.deref() : null;
        if (!el || !el.isConnected) {
          throw new Error(`Stale or unknown ref: ${target} (run viewportSnapshot/observe again)`);
        }
        if (blocked(el)) throw new Error("Challenge interaction blocked");
        return el;
      }
      const el = this._deepQuerySelector(doc, target);
      if (!el) throw new Error(`Selector not found: ${target}`);
      if (blocked(el)) throw new Error("Challenge interaction blocked");
      return el;
    }
    throw new Error(`Invalid target: ${JSON.stringify(target)}`);
  }

  _deepQuerySelector(root, selector) {
    // Native queries preserve CSS scoping in each document and shadow root.
    const seen = new Set();
    const search = (scope, depth = 0) => {
      if (!scope || depth > 140 || seen.size >= 18000 || seen.has(scope)) return null;
      const hits = scope.querySelectorAll?.(selector) || [scope.querySelector(selector)];
      for (const hit of hits) if (hit && !blocked(hit)) return hit;
      return visit(scope, depth);
    };
    const visit = (node, depth) => {
      if (depth > 140 || seen.size >= 18000 || seen.has(node) || challengeNode(node)) return null;
      seen.add(node);
      const shadow = node.openOrClosedShadowRoot || node.shadowRoot;
      if (shadow) return search(shadow, depth + 1);
      for (const child of composedChildren(node)) {
        if (child.nodeType !== 1 || challengeNode(child)) continue;
        if (node.localName === "slot" && child.matches(selector) && !blocked(child)) return child;
        const frame = child.localName === "iframe" || child.localName === "frame";
        const hit = frame ? search(sameOriginFrameDocument(child), depth + 1)
          : node.localName === "slot" ? search(child, depth + 1) : visit(child, depth + 1);
        if (hit) return hit;
      }
      return null;
    };
    return search(root);
  }

  _visibleSubframeIds({ viewportOnly = true, bufferPx = 120 } = {}) {
    const ids = new Set();
    if (this._getPageInfo().challenge) return [];
    const { vw, vh } = viewportBounds(this.contentWindow, this.document);
    const buffer = Number.isFinite(bufferPx) ? bufferPx : 120;
    let visited = 0;
    const visit = (element, depth) => {
      if (!element || depth > 140 || ++visited > 18000 || challengeNode(element)) return;
      if (element.localName === "iframe" || element.localName === "frame") {
        const id = element.browsingContext?.id ?? element.frameLoader?.browsingContext?.id;
        if (id == null) return;
        const rect = element.getBoundingClientRect();
        if (rect.width <= 1 || rect.height <= 1) return;
        if (viewportOnly !== false && (rect.right < -buffer || rect.bottom < -buffer ||
            rect.left > vw + buffer || rect.top > vh + buffer)) return;
        if (element.checkVisibility && !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return;
        ids.add(id);
        return;
      }
      for (const child of composedChildren(element)) if (child.nodeType === 1) visit(child, depth + 1);
    };
    visit(this.document?.documentElement || this.document?.body, 0);
    return [...ids];
  }

  _getPageInfo() {
    const win = this.contentWindow;
    const doc = this.document;
    const de = doc?.documentElement;
    const body = doc?.body;
    const w = win?.innerWidth || de?.clientWidth || 0;
    const h = win?.innerHeight || de?.clientHeight || 0;
    const pw = Math.max(de?.scrollWidth || 0, body?.scrollWidth || 0, w);
    const ph = Math.max(de?.scrollHeight || 0, body?.scrollHeight || 0, h);
    let webdriver = false;
    try {
      webdriver = Boolean(win?.navigator?.webdriver);
    } catch (_) {}
    return {
      url: String(doc?.location?.href || win?.location?.href || ""),
      title: String(doc?.title || ""),
      readyState: String(doc?.readyState || ""),
      w,
      h,
      sx: Math.round(win?.scrollX || 0),
      sy: Math.round(win?.scrollY || 0),
      pw,
      ph,
      webdriver,
      challenge: isChallengeDocument(doc),
    };
  }

  _scan(opts = {}) {
    const win = this.contentWindow;
    const doc = this.document;
    if (!win || !doc) return { url: "", title: "", text: "", elements: [], headings: [] };

    const viewportOnly = opts.viewportOnly !== false;
    const bufferPx = Number.isFinite(opts.bufferPx) ? opts.bufferPx : 120;
    const compactLoc = opts.compactLoc !== false;
    const showHidden = Boolean(opts.showHidden);
    const withRects = Boolean(opts.withRects);
    const maxElements = Number.isFinite(opts.maxElements) ? opts.maxElements : 500;
    const framePrefix = opts.framePrefix ?? this._framePrefix;
    if (framePrefix !== "" && !/^f\d+$/.test(framePrefix)) throw new Error("Invalid scan frame prefix");

    const info = this._getPageInfo();
    if (info.challenge) {
      this._refs.clear();
      return { url: info.url, title: info.title, text: "", elements: [], headings: [], info };
    }

    let root = doc.body || doc.documentElement;
    if (opts.within) {
      root = this._resolveTarget(opts.within);
    }
    if (!root) return { url: String(doc.location?.href || ""), title: String(doc.title || ""), text: "", elements: [], headings: [] };

    // Reset ref map on fresh main scan so @1..@N stay compact and deterministic
    if (!opts.preserveRefs) {
      this._refs.clear();
      this._refCounter = 0;
    }
    this._framePrefix = framePrefix;

    const { vw, vh, collapsed } = viewportBounds(win, doc);

    const pushRef = (el) => {
      const id = String(++this._refCounter);
      this._refs.set(id, new WeakRef(el));
      return framePrefix ? `${framePrefix}_${id}` : id;
    };

    const visible = (el, elWin) => {
      try {
        const s = (elWin || win).getComputedStyle(el);
        if (!s || s.display === "none" || s.contentVisibility === "hidden" ||
            s.visibility === "hidden" || s.visibility === "collapse" || s.opacity === "0") {
          return false;
        }
        if (s.display === "contents" || collapsed) return true;
        const r = el.getBoundingClientRect();
        return !(r.width === 0 && r.height === 0);
      } catch (_) {
        return true;
      }
    };

    const inViewportRect = (r, ox, oy) => {
      if (!viewportOnly) return true;
      const top = r.top + oy;
      const bottom = r.bottom + oy;
      const left = r.left + ox;
      const right = r.right + ox;
      return bottom >= -bufferPx && top <= vh + bufferPx && right >= -bufferPx && left <= vw + bufferPx;
    };

    const inViewport = (el, ox, oy, elWin) => {
      if (!viewportOnly) return true;
      try {
        const s = (elWin || win).getComputedStyle(el);
        if (s?.display === "contents") return inViewportRect(clickRect(el, elWin || win), ox, oy);
        return inViewportRect(el.getBoundingClientRect(), ox, oy);
      } catch (_) {
        return !collapsed;
      }
    };

    const textInViewport = (textNode, ox, oy) => {
      if (!viewportOnly) return true;
      const range = textNode.ownerDocument?.createRange?.();
      if (range) {
        range.selectNodeContents(textNode);
        return inViewportRect(range.getBoundingClientRect(), ox, oy);
      }
      const rect = textNode.parentElement?.getBoundingClientRect();
      return rect ? inViewportRect(rect, ox, oy) : !collapsed;
    };

    const nameOf = (el) => {
      const aria = clean(el.getAttribute("aria-label"));
      if (aria) return aria;
      const lblId = el.getAttribute("aria-labelledby");
      if (lblId) {
        const parts = lblId.split(/\s+/).map((id) => clean(el.ownerDocument?.getElementById(id)?.innerText)).filter(Boolean);
        if (parts.length) return parts.join(" ");
      }
      if (el.id) {
        try {
          const lbl = el.ownerDocument?.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) {
            const t = clean(lbl.innerText);
            if (t) return t;
          }
        } catch (_) {}
      }
      return clean(el.placeholder || el.title || el.name || "");
    };

    const controlName = (el) => nameOf(el) || clean(el.innerText) ||
      clean(el.querySelector("img[alt]")?.getAttribute("alt")) ||
      clean(el.querySelector("svg title")?.textContent);

    const controlState = (el, item) => {
      const labels = [];
      const short = (value) => Array.from(clean(value)).slice(0, 60).join("");
      const tag = el.tagName.toLowerCase();
      const choice = tag === "input" && /^(checkbox|radio)$/.test(item.type);
      if (choice) item.checked = Boolean(el.checked);
      if (el.getAttribute("aria-checked") === "true") item.checked = true;
      if (item.checked) labels.push("checked");
      if (tag === "select") {
        item.value = short(el.value);
        const option = el.selectedOptions?.[0] ?? el.options?.[el.selectedIndex];
        item.selectedText = short(option?.textContent ?? option?.text);
        if (item.selectedText) labels.push(`selected=${JSON.stringify(item.selectedText)}`);
      } else if (item.type === "password") {
        labels.push("password");
      } else if (tag === "textarea" || (tag === "input" && !choice && !/^(file|submit|reset|button|image)$/.test(item.type))) {
        item.value = short(el.value);
        if (item.value) labels.push(`val=${JSON.stringify(item.value)}`);
      }
      const expanded = el.getAttribute("aria-expanded");
      if (expanded === "true" || expanded === "false") {
        item.expanded = expanded === "true";
        labels.push(item.expanded ? "expanded" : "collapsed");
      }
      if (el.readOnly || el.getAttribute("aria-readonly") === "true") {
        item.readonly = true;
        labels.push("readonly");
      }
      return labels.map((label) => ` [${label}]`).join("");
    };

    const out = [];
    const els = [];
    const headings = [];

    const record = (el, role, extra, ox, oy, hiddenNow) => {
      if (els.length >= maxElements) return null;
      const ref = pushRef(el);
      const rec = { ref: "@" + ref, role };
      if (extra) {
        for (const k of Object.keys(extra)) {
          let v = extra[k];
          if (v === "" || v === null || v === undefined) continue;
          if (compactLoc && k === "href" && typeof v === "string" && v.length > 96) {
            v = v.slice(0, 96) + "…";
          }
          rec[k] = v;
        }
      }
      if (hiddenNow) rec.hidden = true;
      if (withRects) {
        const r = el.getBoundingClientRect();
        rec.rect = {
          x: Math.round(r.left + ox),
          y: Math.round(r.top + oy),
          w: Math.round(r.width),
          h: Math.round(r.height),
        };
      }
      els.push(rec);
      return ref;
    };

    // Keep each control's ref and omit a name already emitted by its descendant.
    const namedLine = (text, name, replacement, covered) => {
      if (!name) {
        out.push(text);
        return covered;
      }
      for (let ancestor = covered; ancestor; ancestor = ancestor.outer) {
        if (ancestor.name === name) out[ancestor.index] = ancestor.replacement;
      }
      const index = out.push(text) - 1;
      return { name, index, replacement, outer: covered };
    };

    const controlLine = (ref, role, name, suffix, covered, verbose) => {
      const prefix = "@" + ref + " " + role;
      const line = compactLoc ? prefix + (name ? " " + name.slice(0, 180) : "")
        : verbose || '[@' + ref + ' ' + role + ' "' + name + '"]';
      const replacement = compactLoc ? prefix : '[@' + ref + ' ' + role + ']';
      out.push("\n");
      const next = namedLine(line + suffix, name, replacement + suffix, covered);
      out.push("\n");
      return next;
    };

    let visited = 0;
    const walk = (node, ox, oy, elWin, hiddenAncestor, covered = null, depth = 0) => {
      if (!node || ++visited > 18000 || depth > 140 || out.length > 12000) return;
      if (node.nodeType === 3) {
        if (hiddenAncestor || covered || !textInViewport(node, ox, oy)) return;
        const text = clean(node.textContent);
        if (text) out.push(text);
        return;
      }
      if (node.nodeType !== 1 && node.nodeType !== 11) return;
      if (node.nodeType === 11) {
        for (const child of composedChildren(node)) walk(child, ox, oy, elWin, hiddenAncestor, covered, depth + 1);
        return;
      }

      const el = node;
      const tag = (el.localName || el.tagName || "").toLowerCase();
      if (SKIP_TAG.has(tag) || challengeNode(el)) return;
      const hiddenNow = hiddenAncestor || !visible(el, elWin);
      if (hiddenNow && !showHidden) return;

      const role = el.getAttribute("role");
      const heading = /^h[1-6]$/.test(tag) || role === "heading";
      const isBlock = heading || /^(p|div|li|tr|section|article|main|header|footer|nav|aside|blockquote|pre|dt|dd)$/.test(tag);
      if (isBlock) out.push("\n");
      if (heading && !hiddenNow && inViewport(el, ox, oy, elWin)) {
        const name = clean(el.innerText);
        if (name) {
          const level = /^h[1-6]$/.test(tag) ? Number(tag[1]) : Number(el.getAttribute("aria-level")) || 2;
          const line = "H" + level + " " + name.slice(0, 500);
          headings.push(line);
          covered = namedLine(line, name, "", covered);
        }
      }

      const hasClick = el.hasAttribute("onclick") || typeof el.onclick === "function";
      const inputType = tag === "input" ? (el.type || "text").toLowerCase() : null;
      if (inputType === "hidden") return;
      const editable = el.isContentEditable && !el.parentElement?.isContentEditable;
      const nativeControl = ["a", "button", "input", "textarea", "select"].includes(tag);
      if ((nativeControl || editable || (role && (CLICKABLE_ROLE.test(role) || CONTAINER_ROLE.test(role))) || hasClick) &&
          inViewport(el, ox, oy, elWin)) {
        let controlRole = role || "control";
        let label = controlRole;
        let extra;
        if (tag === "a" || tag === "button") {
          controlRole = tag === "a" ? "link" : "button";
          label = tag;
          extra = { name: controlName(el) || "(icon " + controlRole + ")" };
          if (tag === "a") extra.href = el.href || "";
          else extra.disabled = el.disabled || undefined;
        } else if (nativeControl) {
          controlRole = tag;
          label = inputType ? "input:" + inputType : tag;
          extra = { name: nameOf(el), type: inputType };
        } else if (editable) {
          controlRole = label = "textbox";
          extra = { name: nameOf(el) || clean(el.innerText).slice(0, 80), contentEditable: true };
        } else {
          extra = { name: controlName(el) || "(unnamed)" };
        }
        const suffix = extra.contentEditable ? "" : controlState(el, extra);
        const ref = record(el, controlRole, extra, ox, oy, hiddenNow);
        if (ref) {
          const verbose = tag === "a" ? "[ref=@" + ref + " link: " + extra.name + " -> " + extra.href + "]" : null;
          covered = controlLine(ref, label, extra.name, suffix, covered, verbose);
        }
      }

      if (tag === "img") {
        const alt = clean(el.alt);
        if (!covered && alt && !hiddenNow && inViewport(el, ox, oy, elWin)) out.push("[img: " + alt + "]");
        return;
      }
      if (tag === "input" || tag === "select" || tag === "textarea") return;

      if (tag === "iframe" || tag === "frame") {
        if (!inViewport(el, ox, oy, elWin)) return;
        try {
          const iDoc = sameOriginFrameDocument(el);
          if (iDoc?.body) {
            const offset = frameOffset(el);
            out.push("\n[iframe]");
            walk(iDoc.body, ox + offset.x, oy + offset.y, el.contentWindow, hiddenNow, null, depth + 1);
            out.push("[/iframe]\n");
          }
        } catch (_) {
          // Cross-origin frames are handled by the parent actor.
        }
        return;
      }

      for (const child of composedChildren(el)) walk(child, ox, oy, elWin, hiddenNow, covered, depth + 1);
      if (isBlock) out.push("\n");
    };

    walk(root, 0, 0, win, false);

    const text = out
      .join(" ")
      .replace(/[ \t]*\n[ \t]*/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim().split("\n").map(line => line.slice(0, 500)).filter((line, i, lines) => !i || line !== lines[i - 1]).join("\n").slice(0, 48000);

    return {
      url: String(doc.location?.href || ""),
      title: String(doc.title || ""),
      text,
      elements: els,
      headings,
      info,
    };
  }

  _readerArticle() {
    const doc = this.document;
    if (!doc || !doc.body) {
      return { url: "", title: "", text: "", length: 0, bodyLength: 0, rung: "dom-reader" };
    }
    const cleanText = (t) =>
      String(t || "")
        .replace(/\r/g, "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    const bodyLen = (doc.body.innerText || "").trim().length;
    const selectors = [
      "#js_content",
      ".TRS_Editor",
      ".Post-RichText",
      "#article_content",
      ".rich_media_content",
      "article .markdown-body",
      ".markdown-body",
      "article",
      "main article",
      "#main-content",
      ".asset-content",
      ".entry-content",
      ".post-content",
      ".article-content",
      "main",
      '[role="main"]',
    ];
    let best = null;
    let bestScore = 0;
    for (const sel of selectors) {
      for (const el of doc.querySelectorAll(sel)) {
        const txt = (el.innerText || "").trim();
        if (txt.length < 40) continue;
        const pCount = el.querySelectorAll("p, pre, li, h2, h3").length;
        const score = txt.length + pCount * 80;
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
    }
    if (!best) best = doc.body;
    const clone = best.cloneNode(true);
    for (const bad of clone.querySelectorAll(
      "script,style,noscript,nav,aside,footer,header,.sidebar,.toc,.comments,#comments"
    )) {
      bad.remove();
    }
    // innerText on detached clone can be empty in Gecko; fallback to textContent formatting
    const raw = clone.innerText || clone.textContent || "";
    const text = cleanText(raw);
    return {
      url: String(doc.location?.href || ""),
      title: String(doc.title || ""),
      text,
      length: text.length,
      bodyLength: bodyLen,
      rung: "dom-reader",
    };
  }

  async _ensureVisibleAndCoords(target, noCoords = false) {
    const win = this.contentWindow;
    if (target && typeof target === "object" && Number.isFinite(target.x) && Number.isFinite(target.y)) {
      return { el: null, x: target.x, y: target.y, elWin: win };
    }
    const el = this._resolveTarget(target);
    const elWin = el.ownerDocument?.defaultView || win;
    if (noCoords) return { el, elWin };
    const scrollIfNeeded = (element, frameWin, rect) => {
      const vh = frameWin.innerHeight || 800;
      const vw = frameWin.innerWidth || 1280;
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      if (centerY >= 0 && centerY < vh && centerX >= 0 && centerX < vw) return false;
      element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      return true;
    };
    const frames = [];
    let moved = scrollIfNeeded(el, elWin, clickRect(el, elWin));
    for (let curWin = elWin; curWin !== win; curWin = curWin.parent) {
      const frame = curWin.frameElement;
      if (!frame) throw new Error("Cannot translate coordinates out of the target frame");
      frames.push(frame);
      moved = scrollIfNeeded(frame, curWin.parent, frame.getBoundingClientRect()) || moved;
    }
    if (moved) {
      await this._nextFrame();
    }
    const rect = clickRect(el, elWin);
    if (!rect.width || !rect.height) throw new Error(`Target has no clickable rectangle: ${target}`);
    let x = rect.left + rect.width / 2;
    let y = rect.top + rect.height / 2;
    for (const frame of frames) {
      const offset = frameOffset(frame);
      x += offset.x;
      y += offset.y;
    }
    return { el, x: Math.round(x), y: Math.round(y), elWin };
  }

  async _click({ target, button = 0, clickCount = 1, trusted = false }) {
    const win = this.contentWindow;
    const { el, x, y } = await this._ensureVisibleAndCoords(target);
    const meta = {
      ok: true,
      x,
      y,
      tag: el ? el.tagName.toLowerCase() : null,
      text: el?.type === "password" ? "[password]" : el ? clean(el.innerText || el.getAttribute("aria-label") || el.value).slice(0, 100) : null,
      href: el?.href || null,
      trusted: true,
    };
    if (!Number.isInteger(clickCount) || clickCount < 1 || clickCount > 10) throw new Error("clickCount must be an integer from 1 to 10");
    const toggle = meta.tag === "input" && ["checkbox", "radio"].includes(el.type);
    const control = button === 0 && clickCount === 1 && (toggle || meta.tag === "button" ||
      (meta.tag === "input" && ["submit", "button"].includes(el.type)));
    const checked = toggle && el.checked;
    let delivered = false;
    const onClick = () => { delivered = true; };
    if (control) {
      if (el.matches(":disabled")) throw new Error("Form control is disabled");
      if (el.ownerDocument.hidden) el.focus({ preventScroll: true });
      el.addEventListener("click", onClick, true);
    }
    try {
      checkInputPoint(this.document, x, y);
      await wdEvent.synthesizeMouseAtPoint(x, y, { type: "mousemove", button: 0 }, win);
      for (let count = 1; count <= clickCount; count++) {
        checkInputPoint(this.document, x, y);
        await wdEvent.synthesizeMouseAtPoint(x, y, { button, clickCount: count }, win);
      }
    } finally {
      if (control) el.removeEventListener("click", onClick, true);
    }
    if (control && !delivered && (!toggle || checked === el.checked)) {
      if (blocked(el)) throw new Error("Challenge interaction blocked");
      if (trusted || !el.ownerDocument.hidden || !el.isConnected || el.matches(":disabled")) {
        throw new Error("Gecko did not deliver the form click");
      }
      el.click();
      meta.trusted = false;
    }
    if (toggle && el.isConnected && el.checked !== (el.type === "radio" || !checked)) {
      throw new Error("Form control did not retain the requested state");
    }
    return meta;
  }

  async _hover({ target }) {
    const win = this.contentWindow;
    const { el, x, y } = await this._ensureVisibleAndCoords(target);
    checkInputPoint(this.document, x, y);
    await wdEvent.synthesizeMouseAtPoint(x, y, { type: "mousemove", button: 0 }, win);
    await this._nextFrame();
    return { ok: true, x, y, tag: el ? el.tagName.toLowerCase() : null };
  }

  async _fill({ target, value, clear = true, submit = false, trusted = false }, selectOnly = false) {
    const win = this.contentWindow;
    const { el, x, y, elWin } = await this._ensureVisibleAndCoords(target, !trusted);
    if (!el) throw new Error("fill requires an element target (@ref or selector)");

    const tag = el.tagName.toLowerCase();
    if (selectOnly && tag !== "select") throw new Error("Expected a select element");
    if (trusted && tag !== "select" && !el.ownerDocument?.hidden) {
      await wdEvent.synthesizeMouseAtPoint(x, y, { type: "mousemove", button: 0 }, win);
      await wdEvent.synthesizeMouseAtPoint(x, y, { button: 0, clickCount: 1 }, win);
    }
    try {
      el.focus({ preventScroll: true });
    } catch (_) {}
    const strVal = String(value ?? "");
    const expected = (clear ? "" : el.value) + strVal;
    const sb = Cu.Sandbox(elWin, { sandboxPrototype: elWin, wantXrays: false });
    try {
      sb.__targetEl = el.wrappedJSObject || el;
      sb.__val = strVal;
      sb.__clear = Boolean(clear);
      Cu.evalInSandbox(
      `(() => {
        const el = __targetEl;
        const val = __val;
        const tag = (el.tagName || '').toLowerCase();
        if (tag === 'select') {
          const options = Array.from(el.options);
          const compact = (text) => String(text).replace(/\\s+/g, ' ').trim();
          const option = options.find(entry => entry.value === val) ||
            options.find(entry => compact(entry.textContent ?? entry.text) === compact(val));
          if (!option) throw new Error('No matching option value or label');
          el.selectedIndex = option.index;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return;
        }
        if (el.isContentEditable) {
          el.focus();
          if (__clear) {
            try { document.execCommand('selectAll', false, null); } catch (_) {}
          }
          const deleting = __clear && val === '';
          const ok = (() => {
            try { return document.execCommand(deleting ? 'delete' : 'insertText', false, deleting ? null : val); } catch (_) { return false; }
          })();
          if (!ok) {
            el.textContent = __clear ? val : (el.textContent + val);
            el.dispatchEvent(new InputEvent('input', { bubbles: true, data: deleting ? null : val, inputType: deleting ? 'deleteContentBackward' : 'insertText' }));
          }
          return;
        }
        const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        const nextVal = __clear ? val : (String(el.value || '') + val);
        if (setter) setter.call(el, nextVal);
        else el.value = nextVal;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: val, inputType: 'insertText' }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`,
        sb
      );
    } finally {
      Cu.nukeSandbox(sb);
    }

    if (el.ownerDocument?.hidden && (tag === "textarea" || (tag === "input" && ["text", "email", "tel", "password", "search"].includes(el.type)))) {
      const normalized = tag === "textarea" ? expected.replace(/\r\n?/g, "\n") : expected.replace(/[\r\n]/g, "");
      if (el.value !== (el.type === "email" ? normalized.trim() : normalized)) throw new Error("Background form value did not persist");
    }
    if (submit) {
      if (el.ownerDocument?.activeElement !== el) el.focus({ preventScroll: true });
      if (el.ownerDocument && el.getRootNode().activeElement !== el) throw new Error("Cannot focus field for submission");
      wdEvent.sendKeys(WD_KEY_CHAR.Enter, elWin);
    }
    if (trusted || submit) await this._nextFrame();
    return {
      ok: true,
      tag,
      value: el.type === "password" ? "[password]" : String(el.value ?? el.textContent ?? "").slice(0, 120),
    };
  }

  _keyboardWindow(target) {
    if (target == null) {
      checkFocusedInput(this.document);
      return this.contentWindow;
    }
    const element = this._resolveTarget(target);
    element.focus();
    checkFocusedInput(element.ownerDocument);
    return element.ownerDocument.defaultView;
  }

  async _press({ key, target }) {
    const ch = WD_KEY_CHAR[key] ?? (typeof key === "string" && key.length === 1 ? key : null);
    if (!ch) throw new Error(`Unsupported key: ${key}`);
    wdEvent.sendKeys(ch, this._keyboardWindow(target));
    await this._nextFrame();
    return { ok: true, key };
  }

  async _type({ text, target }) {
    const s = String(text ?? "");
    wdEvent.sendKeys(s, this._keyboardWindow(target));
    await this._nextFrame();
    return { ok: true, length: s.length };
  }

  async _scroll({ by = null, dx = null, dy = null, to = null, x = null, y = null, target = null }) {
    const win = this.contentWindow;
    const el = target ? this._resolveTarget(target) : null;
    const relative = by !== null || dx !== null || dy !== null;
    const startX = el ? el.scrollLeft || 0 : win.scrollX;
    const startY = el ? el.scrollTop || 0 : win.scrollY;
    if (relative && !el) {
      win.scrollBy({ left: Number(dx ?? 0), top: Number(by ?? dy ?? 0), behavior: "instant" });
    } else if (relative || to !== null || x !== null || y !== null) {
      const left = relative ? startX + Number(dx ?? 0) : Number(x ?? startX);
      let top = relative ? startY + Number(by ?? dy ?? 0) : Number(to ?? y ?? startY);
      if (!relative && to === "top") top = 0;
      if (!relative && to === "bottom") top = el ? Math.max(0, el.scrollHeight - el.clientHeight)
        : Math.max(this.document?.body?.scrollHeight || 0, this.document?.documentElement?.scrollHeight || 0);
      if (el && !el.scrollTo) { el.scrollLeft = left; el.scrollTop = top; }
      else (el || win).scrollTo({ left, top, behavior: "instant" });
    }
    if (el) return { ok: true, scrollTop: Math.round(el.scrollTop), scrollHeight: el.scrollHeight };
    const { sx, sy, pw, ph, w, h } = this._getPageInfo();
    return { ok: true, sx, sy, pw, ph, w, h };
  }

  async _eval({ expr, timeoutMs = 5000 }) {
    const win = this.contentWindow;
    const sb = Cu.Sandbox(win, { sandboxPrototype: win, wantXrays: false });
    let timer;
    const timeout = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(30000, timeoutMs)) : 5000;
    try {
      let val = Cu.evalInSandbox(expr, sb);
      if (val && typeof val.then === "function") {
        val = await Promise.race([
          val,
          new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`Evaluation timed out after ${timeout}ms`)), timeout);
          }),
        ]);
      }
      return { ok: true, value: safeClone(val) };
    } finally {
      clearTimeout(timer);
      Cu.nukeSandbox(sb);
    }
  }

  _hasText({ text, ignoreCase }) {
    const normalize = (value) => ignoreCase ? clean(value).toLowerCase() : clean(value);
    const needle = normalize(text);
    if (!needle || this._getPageInfo().challenge) return false;
    let tail = "", joined = "", visited = 0;
    const visit = (node, depth) => {
      if (!node || ++visited > 18000 || depth > 140) return false;
      if (node.nodeType === 3) {
        const value = normalize(node.textContent);
        if (!value) return false;
        tail += " " + value;
        joined += value;
        if (tail.includes(needle) || joined.includes(needle)) return true;
        tail = tail.slice(-needle.length);
        joined = joined.slice(-needle.length);
        return false;
      }
      if (node.nodeType !== 1 && node.nodeType !== 11) return false;
      if (node.nodeType === 1) {
        if (challengeNode(node) || SKIP_TAG.has(node.localName)) return false;
        const style = node.ownerDocument?.defaultView?.getComputedStyle(node);
        if (style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" ||
            style.contentVisibility === "hidden" || style.opacity === "0")) return false;
      }
      for (const child of composedChildren(node)) if (visit(child, depth + 1)) return true;
      return false;
    };
    return visit(this.document.body, 0);
  }

  _checkUploadTarget(el, doc, win, fileCount) {
    if (!el?.isConnected || !doc || el.ownerDocument !== doc || !win || doc.defaultView !== win) {
      throw new Error("Upload aborted: target element or document changed");
    }
    let document = doc;
    let node = el;
    while (true) {
      const view = document.defaultView;
      if (!view || view.closed || view.document !== document) {
        throw new Error("Upload aborted: target document is no longer active");
      }
      if (blocked(node) || isChallengeDocument(document)) throw new Error("Challenge interaction blocked");
      if (document === this.document) break;
      const frame = view.frameElement;
      if (!frame?.isConnected || sameOriginFrameDocument(frame) !== document) {
        throw new Error("Upload aborted: target frame changed");
      }
      document = frame.ownerDocument;
      node = frame;
    }
    if (el.tagName?.toLowerCase() !== "input" || el.type !== "file" || el.disabled || el.matches?.(":disabled")) {
      throw new Error("Expected a connected enabled file input");
    }
    if (!Number.isSafeInteger(fileCount) || fileCount < 1 || (!el.multiple && fileCount > 1)) {
      throw new Error("File input does not accept this file count");
    }
  }

  _prepareUpload({ target, fileCount }) {
    const el = this._resolveTarget(target);
    const doc = el.ownerDocument;
    const win = doc.defaultView;
    this._checkUploadTarget(el, doc, win, fileCount);
    const uploadToken = ++this._nextUploadToken;
    this._uploads.set(uploadToken, {
      element: new WeakRef(el), document: new WeakRef(doc), window: new WeakRef(win), fileCount,
      expires: Date.now() + UPLOAD_TOKEN_TTL_MS,
      timer: setTimeout(() => this._uploads.delete(uploadToken), UPLOAD_TOKEN_TTL_MS),
    });
    return { uploadToken };
  }

  _uploadFiles({ uploadToken, files }) {
    const entry = this._uploads.get(uploadToken);
    if (!entry) throw new Error("Upload token is missing, expired, or already used");
    this._uploads.delete(uploadToken);
    clearTimeout(entry.timer);
    if (Date.now() >= entry.expires) throw new Error("Upload token expired");
    if (!Array.isArray(files) || files.length !== entry.fileCount) throw new Error("Upload file count changed");
    const el = entry.element.deref();
    const win = entry.window.deref();
    this._checkUploadTarget(el, entry.document.deref(), win, files.length);
    el.mozSetFileArray(files);
    const Event = win.Event;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, count: files.length, names: files.map(file => file.name) };
  }

  async _waitFor({ selector = null, expr = null, timeoutMs = 15000, pollMs = 120, once = false }) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (selector) {
        const el = this._deepQuerySelector(this.document, selector);
        if (el) return { ok: true, found: true };
      } else if (expr) {
        const res = await this._eval({ expr, timeoutMs: Math.min(5000, deadline - Date.now()) });
        if (res.value) return { ok: true, found: true, value: res.value };
      } else {
        return { ok: true, found: true };
      }
      if (once) return { found: false };
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(pollMs, deadline - Date.now()))));
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms (${selector || expr})`);
  }

  async receiveMessage(message) {
    const data = message.data || {};
    if (["ZenAgent:Click", "ZenAgent:Hover", "ZenAgent:Fill", "ZenAgent:SelectOption", "ZenAgent:Press", "ZenAgent:Type", "ZenAgent:Scroll"].includes(message.name) && this._getPageInfo().challenge) throw new Error("Challenge interaction blocked");
    switch (message.name) {
      case "ZenAgent:PrepareUpload": return this._prepareUpload(data);
      case "ZenAgent:UploadFiles": return this._uploadFiles(data);
      case "ZenAgent:Ping":
        return { ok: true, ...this._getPageInfo() };
      case "ZenAgent:PageInfo":
        return this._getPageInfo();
      case "ZenAgent:Scan":
        return this._scan(data);
      case "ZenAgent:VisibleSubframes":
        return this._visibleSubframeIds(data);
      case "ZenAgent:ReaderArticle":
        return this._readerArticle();
      case "ZenAgent:Click":
        return await this._click(data);
      case "ZenAgent:Hover":
        return await this._hover(data);
      case "ZenAgent:Fill":
        return await this._fill(data);
      case "ZenAgent:SelectOption":
        return await this._fill(data, true);
      case "ZenAgent:HasText":
        return this._hasText(data);
      case "ZenAgent:Press":
        return await this._press(data);
      case "ZenAgent:Type":
        return await this._type(data);
      case "ZenAgent:Scroll":
        return await this._scroll(data);
      case "ZenAgent:Eval":
        return await this._eval(data);
      case "ZenAgent:WaitFor":
        return await this._waitFor(data);
      default:
        throw new Error(`Unknown ZenAgentChild message: ${message.name}`);
    }
  }
}
