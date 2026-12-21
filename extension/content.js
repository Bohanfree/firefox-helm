(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  if (globalThis.__firefoxAgentContent) return;
  globalThis.__firefoxAgentContent = true;
  const dom = globalThis.__firefoxAgentDOM;
  const topFrame = window === window.top;
  let ownership = "user";
  let ownerStamp = -1;
  let capsule;
  let hostObserver;
  let button;
  let label;
  let visible = false;

  function paint(element, styles) {
    for (const [name, value] of Object.entries(styles)) {
      if (element.style.getPropertyValue(name) !== value || element.style.getPropertyPriority(name) !== "important") {
        element.style.setProperty(name, value, "important");
      }
    }
  }
  function mount() {
    if (!document.documentElement || !capsule) return;
    hostObserver?.disconnect();
    if (capsule.parentNode !== document.documentElement) document.documentElement.append(capsule);
    for (const attr of ["hidden", "inert", "aria-hidden", "popover", "id", "class"]) if (capsule.hasAttribute(attr)) capsule.removeAttribute(attr);
    const rules = { all: "initial", position: "fixed", right: "16px", bottom: "16px", left: "auto", top: "auto",
      display: visible ? "block" : "none", opacity: "1", visibility: "visible", "pointer-events": "auto", "z-index": "2147483647",
      transform: "none", direction: "ltr", "color-scheme": "dark" };
    for (const key of Array.from(capsule.style)) if (!Object.hasOwn(rules, key)) capsule.style.removeProperty(key);
    paint(capsule, rules);
    hostObserver?.observe(capsule, { attributes: true });
  }
  function apply(state) {
    if (!state || !["user", "agent"].includes(state.ownership) || !Number.isFinite(state.ownerStamp) || state.ownerStamp < ownerStamp) return;
    ownerStamp = state.ownerStamp;
    ownership = state.ownership;
    visible = state.visible === true;
    if (!topFrame) return;
    if (!capsule) {
      capsule = document.createElement("div");
      dom.capsule(capsule);
      const root = capsule.attachShadow({ mode: "closed" });
      const box = document.createElement("div");
      label = document.createElement("span");
      label.setAttribute("role", "status");
      button = document.createElement("button");
      button.type = "button";
      paint(box, { display: "flex", "align-items": "center", gap: "10px", padding: "7px 9px 7px 13px", background: "#172334",
        color: "#ffffff", border: "1px solid #5d7696", "border-radius": "24px", "box-shadow": "0 4px 16px #0005",
        font: "13px system-ui, sans-serif", "white-space": "nowrap" });
      paint(button, { cursor: "pointer", color: "#102236", background: "#bfe3ff", border: "0", padding: "6px 10px",
        "border-radius": "16px", font: "600 13px system-ui, sans-serif" });
      button.addEventListener("click", async (event) => {
        if (!event.isTrusted || button.disabled) return;
        event.stopPropagation();
        button.disabled = true;
        try {
          const answer = await api.runtime.sendMessage({ channel: "firefox-agent-content", action: ownership === "user" ? "return" : "take", ownerStamp });
          apply(answer);
        } catch {} finally { button.disabled = false; }
      });
      box.append(label, button);
      root.append(box);
      const rootObserver = new MutationObserver(() => {
        if (document.documentElement) rootObserver.observe(document.documentElement, { childList: true });
        mount();
      });
      rootObserver.observe(document, { childList: true });
      if (document.documentElement) rootObserver.observe(document.documentElement, { childList: true });
      hostObserver = new MutationObserver(mount);
    }
    label.textContent = ownership === "user" ? "👤 你正在接管" : "🤖 FirefoxHelm";
    button.textContent = ownership === "user" ? "交还 Agent" : "接管";
    mount();
  }

  api.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== api.runtime.id) return false;
    if (message?.channel === "firefox-agent-pill") { apply(message); respond(true); return false; }
    if (message?.channel !== "firefox-agent-page") return false;
    try {
      if (message.expectedUrl && location.href !== message.expectedUrl) throw new Error("Inspected target navigated");
      const { operation, args = {} } = message;
      let result;
      switch (operation) {
        case "info": result = dom.pageInfo(); break;
        case "geometry": result = { index: dom.frameIndex(), frames: dom.frames(), info: dom.pageInfo() }; break;
        case "framePoint": result = dom.verifyFramePoint(args); break;
        case "scan": result = dom.scan({ ...args, withinElement: args.within?.startsWith?.("@") ? dom.resolve(args.within) : null }); break;
        case "readerArticle": result = dom.readerArticle(); break;
        case "hasSelector": result = dom.hasSelector(args.selector); break;
        case "hasText": result = dom.hasText(args); break;
        default:
          if (ownership === "user") throw Object.assign(new Error("用户已接管"), { pausedByUser: true });
          result = dom.interact(operation, args);
      }
      respond({ ok: true, result });
    } catch (error) { respond({ ok: false, error: error.message, pausedByUser: error.pausedByUser === true }); }
    return false;
  });
  void api.runtime.sendMessage({ channel: "firefox-agent-content", action: "state" }).then(apply).catch(() => {});
})();
