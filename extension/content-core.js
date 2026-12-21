(() => {
  if (globalThis.__firefoxAgentDOM) return;
  const compact = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
  const challenge = (value) => /captcha|turnstile|challenges\.cloudflare\.com|(?:arkose|funcaptcha)\.com|challenge-platform/i.test(value);
  const challengeNode = (element) => {
    if (!element?.getAttribute) return false;
    const { localName } = element;
    if (localName === "iframe" || localName === "frame") return challenge(["src", "title", "name", "id", "class"].map((key) => element.getAttribute(key)).join(" "));
    return /(?:^|\s)(?:g-recaptcha|h-captcha|cf-turnstile|recaptcha-badge|grecaptcha-badge)(?:\s|$)/i.test(element.getAttribute("class") || "") ||
      /^(?:cf-chl-|cf-turnstile|recaptcha-|hcaptcha-)/i.test(element.id || "");
  };
  const excluded = new Set(["script", "style", "noscript", "template", "svg", "path", "meta", "link", "head"]);
  const actions = new Set(["a", "button", "input", "select", "textarea", "summary", "label", "option"]);
  const roles = /^(button|link|tab|menuitem|menuitemcheckbox|menuitemradio|option|checkbox|radio|switch|combobox|listbox|textbox|searchbox|slider|spinbutton|treeitem)$/i;
  const maxCachedRefs = 8192;
  const refs = new Map();
  const ids = new WeakMap();
  let nextRef = 0;
  let capsule;
  const style = (element) => window.getComputedStyle(element);
  const parent = (element) => element.assignedSlot || element.parentElement || element.getRootNode?.()?.host || null;
  const blocked = (element) => {
    for (let cursor = element; cursor; cursor = parent(cursor)) if (cursor === capsule || challengeNode(cursor)) return true;
    return false;
  };
  const shadowOf = (element) => {
    if (!element || element === capsule || blocked(element)) return null;
    if (element.shadowRoot) return element.shadowRoot;
    try { if (element.openOrClosedShadowRoot) return element.openOrClosedShadowRoot; } catch {}
    if (!(element instanceof HTMLElement)) return null;
    try { return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) || null; }
    catch { return null; }
  };
  const rect = (element) => {
    const base = element.getBoundingClientRect();
    if ((base.width && base.height) || style(element).display !== "contents") return base;
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect();
  };
  function deepFind(root, selector) {
    if (!root) return null;
    for (const hit of root.querySelectorAll(selector)) if (!blocked(hit)) return hit;
    for (const element of root.querySelectorAll("*")) {
      const shadow = shadowOf(element);
      if (shadow) {
        const hit = deepFind(shadow, selector);
        if (hit) return hit;
      }
    }
    return null;
  }
  function hitAtPoint(x, y) {
    let element = document.elementFromPoint(x, y);
    let shadow;
    while ((shadow = shadowOf(element))?.elementFromPoint) {
      const nested = shadow.elementFromPoint(x, y);
      if (!nested || element === nested) break;
      element = nested;
    }
    return element;
  }
  function atPoint(x, y) {
    const element = hitAtPoint(x, y);
    if (!element || blocked(element) || ["iframe", "frame"].includes(element.localName)) {
      throw new Error("Coordinate has no accessible target; use a frame ref for iframe content");
    }
    return element;
  }
  function resolve(target) {
    if (typeof target === "string") {
      const match = target.match(/^@(\d+)$/);
      const element = match ? refs.get(Number(match[1]))?.deref() : deepFind(document, target);
      if (!element?.isConnected || blocked(element)) throw new Error("Unknown or stale ref/selector; scan the page again");
      return element;
    }
    if (Number.isFinite(target?.x) && Number.isFinite(target?.y)) return atPoint(target.x, target.y);
    throw new Error("A ref, selector, or { x, y } target is required");
  }
  function frameIndex() {
    if (window === window.top) return -1;
    try {
      for (let index = 0; index < window.parent.length; index++) if (window.parent.frames[index] === window) return index;
    } catch {}
    return null;
  }
  function frames({ scrollIndex } = {}) {
    const out = [];
    const visit = (root) => {
      for (const element of root.querySelectorAll("*")) {
        const shadow = shadowOf(element);
        if (shadow) visit(shadow);
        if (!["iframe", "frame"].includes(element.localName) || !element.contentWindow) continue;
        let index = null;
        for (let candidate = 0; candidate < window.length; candidate++) {
          if (window.frames[candidate] === element.contentWindow) { index = candidate; break; }
        }
        if (index === null) continue;
        if (blocked(element)) { out.push({ index, challenge: true }); continue; }
        const geometry = () => {
          const { left, top, width, height } = element.getBoundingClientRect();
          const computed = style(element);
          const transformed = computed.transform !== "none" || computed.perspective !== "none" ||
            Math.abs(width - element.offsetWidth) > 1 || Math.abs(height - element.offsetHeight) > 1;
          const paddingLeft = parseFloat(computed.paddingLeft) || 0, paddingTop = parseFloat(computed.paddingTop) || 0;
          return { index, left, top, width, height, transformed,
            x: left + element.clientLeft + paddingLeft, y: top + element.clientTop + paddingTop,
            visible: width > 1 && height > 1 && (element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ?? true) };
        };
        let box = geometry();
        if (index === scrollIndex && box.visible && !box.transformed) {
          element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
          box = geometry();
        }
        out.push(box);
      }
    };
    visit(document);
    return out;
  }
  function verifyFramePoint({ index, x, y }) {
    const hit = hitAtPoint(x, y);
    return Boolean(hit?.contentWindow && !blocked(hit) && hit.contentWindow === window.frames[index]);
  }
  function pageInfo() {
    const { innerWidth: w, innerHeight: h, scrollX: sx, scrollY: sy } = window;
    return { url: location.href, title: document.title, w, h, sx, sy, readyState: document.readyState,
      pw: Math.max(w, document.documentElement?.scrollWidth || 0), ph: Math.max(h, document.documentElement?.scrollHeight || 0),
      webdriver: Boolean(navigator.webdriver), visibility: document.visibilityState,
      challenge: /^(?:just a moment|attention required|checking your browser)[.!… ]*$/i.test(document.title) &&
        Boolean(document.querySelector("#challenge-running, #challenge-form, #cf-challenge-running, #challenge-stage") ||
          document.querySelector('script[src*="/cdn-cgi/challenge-platform/"]')) };
  }
  function controlState(node, item) {
    const labels = [];
    const short = (value) => Array.from(compact(value)).slice(0, 60).join("");
    const choice = node.localName === "input" && /^(checkbox|radio)$/.test(node.type);
    if ((choice && node.checked) || node.getAttribute("aria-checked") === "true") {
      item.checked = true;
      labels.push("checked");
    }
    if (node.localName === "select") {
      const text = short(node.selectedOptions[0]?.textContent);
      if (text) { item.selectedText = text; labels.push(`selected=${JSON.stringify(text)}`); }
    } else if (node.localName === "textarea" || (node.localName === "input" && !choice && !/^(file|hidden|submit|reset|button|image)$/.test(node.type))) {
      if (node.type === "password") {
        if (node.value) labels.push("password");
      } else {
        const value = short(node.value);
        if (value) { item.value = value; labels.push(`val=${JSON.stringify(value)}`); }
      }
    }
    const expanded = node.getAttribute("aria-expanded");
    if (expanded === "true" || expanded === "false") {
      item.expanded = expanded === "true";
      labels.push(item.expanded ? "expanded" : "collapsed");
    }
    if (node.readOnly || node.getAttribute("aria-readonly") === "true") { item.readonly = true; labels.push("readonly"); }
    return labels.map((label) => ` [${label}]`).join("");
  }
  function hasText({ text, ignoreCase }) {
    if (pageInfo().challenge) return false;
    const normalize = (value) => ignoreCase ? compact(value).toLowerCase() : compact(value);
    const needle = normalize(text);
    let tail = "", joined = "";
    const visit = (node) => {
      if (node.nodeType === 3) {
        const value = normalize(node.nodeValue);
        if (!value) return false;
        const range = document.createRange();
        range.selectNodeContents(node);
        if (!Array.from(range.getClientRects()).some((box) => box.width && box.height)) return false;
        tail = `${tail} ${value}`;
        joined += value;
        if (tail.includes(needle) || joined.includes(needle)) return true;
        tail = tail.slice(-needle.length);
        joined = joined.slice(-needle.length);
        return false;
      }
      if (node.nodeType !== 1 || node === capsule || excluded.has(node.localName) || challengeNode(node)) return false;
      const computed = style(node);
      if (computed.display === "none" || computed.contentVisibility === "hidden" || computed.visibility !== "visible" || Number(computed.opacity) === 0) return false;
      const assigned = node.localName === "slot" && node.assignedNodes({ flatten: true });
      for (const child of assigned?.length ? assigned : (shadowOf(node) || node).childNodes) if (visit(child)) return true;
      return false;
    };
    return Boolean(needle && document.body && visit(document.body));
  }
  function scan(options = {}) {
    const info = pageInfo();
    const frameList = frames();
    const prefix = options.framePrefix || "";
    const bounds = options.bounds || { left: 0, top: 0, right: info.w, bottom: info.h };
    const buffer = Number.isFinite(options.bufferPx) ? Math.max(0, Math.min(1600, options.bufferPx)) : 120;
    const viewport = options.viewportOnly !== false && (options.bounds || (info.w >= 50 && info.h >= 50));
    const showHidden = options.showHidden === true;
    const maxElements = Math.min(1000, Math.max(1, Number(options.maxElements) || 500));
    const elements = [], headings = [], lines = [];
    let visited = 0, chars = 0;
    const intersects = (box) => !viewport || (box.width > 0 && box.height > 0 && box.right >= bounds.left - buffer &&
      box.left <= bounds.right + buffer && box.bottom >= bounds.top - buffer && box.top <= bounds.bottom + buffer);
    const add = (line) => {
      const trimmed = compact(line).slice(0, 500);
      if (!trimmed || lines.at(-1) === trimmed || chars >= 48_000) return;
      lines.push(trimmed);
      chars += trimmed.length;
      return lines.length - 1;
    };
    const renderedText = (node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return Array.from(range.getClientRects()).some(intersects);
    };
    const visit = (node, depth, covered) => {
      if (++visited > 18_000 || depth > 140 || chars >= 48_000) return;
      if (node.nodeType === 3) {
        const text = compact(node.nodeValue);
        if (!covered && text && (!viewport || renderedText(node))) add(text);
        return;
      }
      if (node.nodeType === 11) { for (const child of node.childNodes) visit(child, depth + 1, covered); return; }
      if (node.nodeType !== 1 || node === capsule || challengeNode(node) || excluded.has(node.localName)) return;
      const computed = style(node);
      if (!showHidden && (computed.display === "none" || computed.contentVisibility === "hidden" || Number(computed.opacity) === 0)) return;
      const visible = showHidden || !["hidden", "collapse"].includes(computed.visibility);
      const tag = node.localName;
      if (tag === "iframe" || tag === "frame") return;
      const role = node.getAttribute("role") || "";
      const focused = node.hasAttribute("tabindex") && node.tabIndex >= 0;
      const interactive = actions.has(tag) || roles.test(role) || focused || node.isContentEditable || node.hasAttribute("onclick");
      const heading = /^h[1-6]$/.test(tag) || role === "heading";
      const box = (interactive || heading) && visible ? rect(node) : null;
      if (box && (showHidden && !viewport || intersects(box))) {
        const tagName = role || tag;
        const buttonValue = tag === "input" && /^(submit|button|reset)$/.test(node.type) ? node.value : "";
        const name = (compact(node.getAttribute("aria-label")) || compact(node.getAttribute("title")) || compact(node.getAttribute("placeholder")) ||
          compact(node.getAttribute("alt")) || compact(interactive ? node.labels?.[0]?.innerText : "") || compact(buttonValue) ||
          compact(node.innerText || node.textContent)).slice(0, 180);
        const namedLines = [];
        if (heading && name) {
          headings.push({ level: Number(tag[1]) || Number(node.getAttribute("aria-level")) || 2, text: name });
          namedLines.push([add(`H${headings.at(-1).level} ${name}`), ""]);
        }
        if (interactive && elements.length < maxElements) {
          let id = ids.get(node);
          if (id === undefined) { id = ++nextRef; ids.set(node, id); }
          refs.delete(id);
          refs.set(id, new WeakRef(node));
          if (refs.size > maxCachedRefs) refs.delete(refs.keys().next().value);
          const ref = `${prefix}${id}`;
          const item = { ref, tag, role, name, disabled: Boolean(node.disabled || node.getAttribute("aria-disabled") === "true") };
          if (options.withRects) item.rect = { x: box.left, y: box.top, width: box.width, height: box.height };
          if (options.compactLoc === false) Object.assign(item, { id: node.id || null, type: node.getAttribute("type") });
          elements.push(item);
          const marker = `@${ref} ${tagName}`, suffix = (item.disabled ? " [disabled]" : "") + controlState(node, item);
          const line = add(`${marker}${name ? ` ${name}` : ""}${suffix}`);
          if (name && line !== undefined) {
            for (let ancestor = { name, namedLines, outer: covered }; ancestor; ancestor = ancestor.outer) {
              if (ancestor.name !== name) continue;
              for (const [index, replacement] of ancestor.namedLines) if (index !== undefined) {
                chars += replacement.length - lines[index].length;
                lines[index] = replacement;
              }
            }
            namedLines.push([line, marker + suffix]);
          }
        }
        if (name && namedLines.length) covered = { name, namedLines, outer: covered };
      }
      if (tag === "slot" && node.assignedNodes?.().length) {
        for (const child of node.assignedNodes({ flatten: true })) if (visible || child.nodeType !== 3) visit(child, depth + 1, covered);
        return;
      }
      const shadow = shadowOf(node);
      if (shadow) { visit(shadow, depth + 1, covered); return; }
      for (const child of node.childNodes) if (visible || child.nodeType !== 3) visit(child, depth + 1, covered);
    };
    for (const [id, ref] of refs) if (!ref.deref()?.isConnected) refs.delete(id);
    if (!info.challenge) {
      const root = options.within ? (typeof options.within === "string" && options.within.startsWith("@")
        ? options.withinElement : deepFind(document, options.within)) : document.body ?? document.documentElement;
      if (options.within && !root) throw new Error("Unknown snapshot scope");
      if (root) visit(root, 0);
    }
    return { url: info.url, title: info.title, info, text: lines.filter(Boolean).join("\n"), elements, headings, frames: frameList, index: frameIndex(),
      challenge: info.challenge || frameList.some((frame) => frame.challenge) };
  }
  function readerArticle() {
    const info = pageInfo();
    if (info.challenge) return { url: info.url, title: info.title, text: "", challenge: true };
    const noise = 'header, footer, aside, nav, iframe, frame, form, [role="navigation"], [role="banner"], [role="complementary"], [role="contentinfo"]';
    const candidates = [...document.querySelectorAll("article, main, [role=main], #js_content, #main-content, .article-content, .post-content, .entry-content, .TRS_Editor, .Post-RichText")]
      .filter((node) => !blocked(node) && !node.closest(noise));
    candidates.sort((left, right) => (right.innerText?.length || 0) - (left.innerText?.length || 0));
    const root = candidates[0] || document.body;
    const lines = [];
    const visit = (node) => {
      if (!node || node === capsule || challengeNode(node) || excluded.has(node.localName) ||
        node.matches?.(noise) || lines.length > 3000) return;
      if (node.nodeType === 3) { if (compact(node.nodeValue)) lines.push(compact(node.nodeValue)); return; }
      if (node.nodeType !== 1 && node.nodeType !== 11) return;
      if (node.nodeType === 1) {
        const computed = style(node);
        if (computed.display === "none" || computed.visibility === "hidden" || computed.opacity === "0") return;
      }
      if (/^(p|h[1-6]|li|blockquote|pre)$/i.test(node.localName) && !node.querySelector(`${noise}, .cf-turnstile, .g-recaptcha, .h-captcha`)) {
        if (compact(node.innerText)) lines.push(compact(node.innerText));
      } else for (const child of (node.nodeType === 1 && shadowOf(node) || node).childNodes) visit(child);
    };
    visit(root);
    return { url: info.url, title: info.title, text: lines.join("\n").slice(0, 120_000) };
  }
  function focus(target) {
    let element = target == null ? document.activeElement : resolve(target);
    if (target == null) {
      let nested;
      while ((nested = shadowOf(element)?.activeElement)) element = nested;
    }
    if (blocked(element) || ["iframe", "frame"].includes(element?.localName)) throw new Error("Focus target is protected or belongs to a different frame");
    if (target != null) element.focus({ preventScroll: true });
    return element || document.body;
  }
  function setValue(element, value) {
    if (element.disabled || element.readOnly) throw new Error("Target is disabled or read-only");
    const proto = element instanceof HTMLInputElement ? HTMLInputElement.prototype : element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : null;
    const init = { bubbles: true, composed: true, inputType: "insertText", data: value };
    if (element instanceof HTMLSelectElement) {
      const options = Array.from(element.options);
      const option = options.find((entry) => entry.value === value) || options.find((entry) => compact(entry.textContent) === compact(value));
      if (!option) throw new Error("No matching option value or label");
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "selectedIndex").set.call(element, option.index);
    } else if (proto) Object.getOwnPropertyDescriptor(proto, "value").set.call(element, value);
    else if (element.isContentEditable) {
      if (!element.dispatchEvent(new InputEvent("beforeinput", { ...init, cancelable: true }))) throw new Error("beforeinput canceled");
      element.textContent = value;
    }
    else throw new Error("Target is not editable");
    element.dispatchEvent(element.isContentEditable ? new InputEvent("input", init) : new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  }
  function keyEvent(element, key, options) {
    const init = { key, code: options.code || (key.length === 1 ? `Key${key.toUpperCase()}` : key), bubbles: true, composed: true, cancelable: true,
      altKey: !!options.altKey, ctrlKey: !!options.ctrlKey, metaKey: !!options.metaKey, shiftKey: !!options.shiftKey };
    const allowed = element.dispatchEvent(new KeyboardEvent("keydown", init));
    if (allowed) element.dispatchEvent(new KeyboardEvent("keypress", init));
    element.dispatchEvent(new KeyboardEvent("keyup", init));
    return { dispatched: true, trusted: false, defaultAction: false };
  }
  function interact(action, args) {
    if (pageInfo().challenge) throw new Error("Browser challenge detected; stop and ask the user to take over");
    if (action === "frameScroll") {
      const box = frames({ scrollIndex: args.index }).find((entry) => entry.index === args.index);
      return { box, info: pageInfo() };
    }
    if (action === "point") {
      const target = resolve(args.target);
      if (typeof args.target === "object") return { x: args.target.x, y: args.target.y };
      let box = rect(target);
      if (box.right <= 0 || box.bottom <= 0 || box.left >= innerWidth || box.top >= innerHeight) {
        if (args.scrollIntoView !== false) target.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        box = rect(target);
      }
      if (!box.width || !box.height) throw new Error("Target has no clickable rectangle");
      const x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2;
      const y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2;
      const hit = atPoint(x, y);
      for (let current = hit; current; current = parent(current)) if (current === target) return { x, y };
      throw new Error("Target is obscured; no trusted click was sent");
    }
    if (action === "focus") { focus(args.target); return { focused: true }; }
    if (action === "click" || action === "hover") {
      const element = resolve(args.target);
      if (action === "click") {
        const box = rect(element);
        const init = { bubbles: true, cancelable: true, composed: true, button: 0, pointerType: "mouse", isPrimary: true,
          clientX: args.target?.x ?? box.left + box.width / 2, clientY: args.target?.y ?? box.top + box.height / 2 };
        if (box.width && box.height && !element.disabled) {
          for (const event of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
            if (!element.isConnected) break;
            const EventClass = event.startsWith("pointer") ? PointerEvent : MouseEvent;
            element.dispatchEvent(new EventClass(event, { ...init, buttons: event.endsWith("down") ? 1 : 0 }));
          }
        }
        if (element.isConnected && typeof element.click === "function") element.click();
        else if (element.isConnected) element.dispatchEvent(new MouseEvent("click", init));
      } else {
        const box = rect(element);
        const init = { bubbles: true, composed: true, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
        if (typeof PointerEvent === "function") element.dispatchEvent(new PointerEvent("pointerover", init));
        element.dispatchEvent(new MouseEvent("mouseover", init));
        element.dispatchEvent(new MouseEvent("mouseenter", { ...init, bubbles: false }));
        element.dispatchEvent(new MouseEvent("mousemove", init));
      }
      return { dispatched: true, trusted: false };
    }
    if (action === "selectOption" || action === "fill" || action === "type") {
      const element = focus(args.target);
      if (action === "selectOption" && !(element instanceof HTMLSelectElement)) throw new Error("Expected a select element");
      const text = String(action === "type" ? args.text ?? "" : args.value ?? "");
      const previous = String(element.value ?? element.textContent ?? "");
      setValue(element, element instanceof HTMLSelectElement || (action === "fill" && args.clear !== false) ? text : previous + text);
      if (args.submit === true) {
        const form = element.form || element.closest?.("form");
        if (form) HTMLFormElement.prototype.requestSubmit.call(form);
        else keyEvent(element, "Enter", {});
      }
      return { filled: true, trusted: false };
    }
    if (action === "press") return keyEvent(focus(args.target), String(args.key), args);
    if (action === "scroll") {
      const element = args.target == null ? window : resolve(args.target);
      if (args.to === "top" || args.to === "bottom" || Number.isFinite(args.to)) {
        element.scrollTo({ top: args.to === "top" ? 0 : args.to === "bottom" ? (element.scrollHeight || document.documentElement.scrollHeight) : args.to, behavior: "instant" });
      } else element.scrollBy({ left: Number(args.dx) || 0, top: Number(args.by ?? args.dy) || 0, behavior: "instant" });
      return { sx: element.scrollX ?? element.scrollLeft, sy: element.scrollY ?? element.scrollTop, trusted: false };
    }
    throw new Error("Unknown content operation");
  }
  Object.defineProperty(globalThis, "__firefoxAgentDOM", { value: Object.freeze({ scan, pageInfo, readerArticle, frameIndex, frames, verifyFramePoint, resolve, interact,
    hasText, hasSelector: (selector) => !!deepFind(document, selector), capsule: (element) => { capsule = element; }, challenge }) });
})();
