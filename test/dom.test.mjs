import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { existsSync } from "node:fs";
import { isolatedTemp } from "../tools/probe-native.mjs";

const engine = [process.env.DOM_TEST_CHROMIUM, ...[process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean).map(path => join(path, "Google", "Chrome", "Application", "chrome.exe")),
  "/usr/bin/chromium", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(path => path && existsSync(path));

test("DOM fixture in Chromium with simulated Firefox privileged shadow getter and runtime", {
  timeout: 35_000, skip: !engine && "No Chromium engine for the isolated DOM fixture",
}, async (t) => {
  const temp = isolatedTemp("firefox-agent-dom-");
  t.after(temp.cleanup);
  const core = readFileSync(new URL("../extension/content-core.js", import.meta.url), "utf8");
  const content = readFileSync(new URL("../extension/content.js", import.meta.url), "utf8");
  const fixture = join(temp.directory, "fixture.html");
  writeFileSync(fixture, `<!doctype html><meta charset="utf-8"><title>DOM Probe</title>
<h1>Browser DOM</h1><div id="contents" style="display:contents">Contents text<button id="flattened" style="display:contents">Flat button</button></div>
<svg width="0" height="0"><path d="M0 0"/></svg>
<div id="shadow-host"></div><input id="react" value="old"><div style="position:absolute;top:1500px">Below viewport</div>
<h2><a id="article-title" href="#article">Nested article title</a></h2>
<div id="container" tabindex="0" onclick=""><span><button id="nested">Nested control</button></span></div>
<input type="submit" value="Save form"><input type="reset" value="Reset form"><input type="button" value="Plain button">
<label for="labelled">Explicit label</label><input id="labelled" type="button" value="Fallback value">
<input type="button" aria-label="ARIA label" value="Another fallback"><input id="private" type="text" value="hidden input value">
<main><div id="closed-host"></div><div class="cf-turnstile" id="blocked-host"></div></main>
<div id="buffer" style="position:absolute;top:0">Buffered Range</div>
<iframe title="reCAPTCHA" style="width:100px;height:40px" srcdoc="&lt;button&gt;Protected&lt;/button&gt;"></iframe>
<iframe id="offscreen-frame" style="position:absolute;top:1700px;width:180px;height:60px" srcdoc="fixture"></iframe>
<pre id="result"></pre>
<script>
const relayed = [];
let listen;
const closed = new WeakMap();
const attachShadow = Element.prototype.attachShadow;
Element.prototype.attachShadow = function (init) { const shadow = attachShadow.call(this, init); closed.set(this, shadow); return shadow; };
const shadowLookups = new Set();
Object.defineProperty(HTMLElement.prototype, 'openOrClosedShadowRoot', { get() { shadowLookups.add(this); return closed.get(this); } });
globalThis.browser = {
  runtime: { id: 'probe', onMessage: { addListener: fn => { listen = fn } },
  sendMessage: async (message) => { if (message.action !== 'state') relayed.push(message.action); return { ownership: 'agent', ownerStamp: 1, visible: true } } } };
const root = document.querySelector('#shadow-host').attachShadow({ mode: 'open' });
root.innerHTML = '<button id="shadow">Shadow button</button>';
const closedHost = document.querySelector('#closed-host');
const closedRoot = closedHost.attachShadow({ mode: 'closed' });
closedRoot.innerHTML = '<p>Closed article prose</p><input id="closed-input" aria-label="Closed editor"><button id="closed-button">Closed button</button>';
const blockedHost = document.querySelector('#blocked-host');
blockedHost.attachShadow({ mode: 'closed' }).innerHTML = '<button id="blocked-button">Protected shadow control</button>';
document.querySelector('#buffer').style.top = (innerHeight + 80) + 'px';
const assert = (value, name) => { if (!value) throw Error(name) };
</script>
<script>${core}</script><script>${content}</script><script>
queueMicrotask(() => {
  try {
    const dom = globalThis.__firefoxAgentDOM;
    const snapshot = dom.scan({ viewportOnly: true });
    assert(snapshot.text.includes('Contents text'), 'display:contents text');
    assert(snapshot.elements.some(item => item.name === 'Flat button'), 'display:contents control');
    assert(snapshot.elements.some(item => item.name === 'Shadow button'), 'open shadow control');
    const named = name => snapshot.elements.find(item => item.name === name);
    assert(named('Nested article title')?.tag === 'a' && snapshot.headings.some(item => item.text === 'Nested article title'), 'heading child gets ref');
    assert(snapshot.text.split('Nested article title').length === 2, 'heading title emitted once');
    assert(snapshot.elements.some(item => item.tag === 'div' && item.name === 'Nested control') &&
      snapshot.elements.some(item => item.tag === 'button' && item.name === 'Nested control'), 'interactive parent and child get refs');
    assert(snapshot.text.split('Nested control').length === 2, 'interactive parent name emitted once');
    for (const name of ['Save form', 'Reset form', 'Plain button', 'Explicit label', 'ARIA label']) {
      assert(snapshot.elements.some(item => item.tag === 'input' && item.name === name), name);
    }
    assert(!named('hidden input value'), 'text input value stays out of names');
    const form = document.createElement('section');
    form.id = 'controls';
    form.innerHTML = '<input type="password" value="secret-never-show"><input type="checkbox" checked><textarea readonly>中文   输入</textarea><select id="city"><option value="1">广州</option><option value="2">深  圳</option></select><button id="spa" aria-expanded="false">展开</button><div id="editor" contenteditable></div><div hidden>不可见文字</div>';
    document.body.append(form);
    const state = dom.scan({ within: '#controls', viewportOnly: false });
    assert(!JSON.stringify(state).includes('secret-never-show') && state.text.includes('[password]'), 'masked password');
    assert(state.text.includes('[checked]') && state.text.includes('[readonly]') && state.text.includes('[val="中文 输入"]') && state.text.includes('[selected="广州"]') && state.text.includes('[collapsed]'), 'state markers');
    assert(state.elements.some(item => item.expanded === false) && state.elements.some(item => item.checked) && state.elements.some(item => item.selectedText === '广州'), 'structured state');
    assert(dom.hasText({ text: 'closed ARTICLE', ignoreCase: true }) && !dom.hasText({ text: '不可见文字' }), 'visible shadow text');
    const events = [];
    const spa = document.querySelector('#spa');
    for (const type of ['pointerdown','mousedown','pointerup','mouseup','click']) spa.addEventListener(type, event => events.push(event.type));
    dom.interact('click', { target: '#spa' });
    assert(events.join() === 'pointerdown,mousedown,pointerup,mouseup,click', 'SPA pointer order');
    dom.interact('selectOption', { target: '#city', value: '深 圳' });
    assert(document.querySelector('#city').value === '2', 'option by label');
    dom.interact('fill', { target: '#city', value: '1' });
    let rejected = false;
    try { dom.interact('fill', { target: '#city', value: 'missing' }); } catch { rejected = true; }
    assert(rejected && document.querySelector('#city').value === '1', 'unmatched option preserved');
    const changes = [];
    for (const type of ['beforeinput','input','change']) document.querySelector('#editor').addEventListener(type, event => changes.push(event.type + ':' + (event.data || '')));
    dom.interact('fill', { target: '#editor', value: '中文' });
    assert(changes.join() === 'beforeinput:中文,input:中文,change:', 'contenteditable InputEvent');
    form.innerHTML = '<div class="TRS_Editor"><div role="navigation">导航</div><p>政务正文示例</p></div>';
    const mainNode = document.querySelector('main');
    mainNode.replaceWith(form);
    assert(dom.readerArticle().text === '政务正文示例', 'Chinese article and role exclusions');
    form.replaceWith(mainNode);
    const closedButton = closedRoot.querySelector('#closed-button');
    assert(!closedHost.shadowRoot && named('Closed button') && dom.resolve('#closed-button') === closedButton, 'closed scan and selector');
    const buttonRect = closedButton.getBoundingClientRect();
    const buttonPoint = { x: buttonRect.x + buttonRect.width / 2, y: buttonRect.y + buttonRect.height / 2 };
    assert(dom.resolve(buttonPoint) === closedButton && dom.interact('point', { target: '#closed-button' }).x === buttonPoint.x, 'closed point hit');
    assert(dom.readerArticle().text.includes('Closed article prose'), 'closed article reader');
    assert(!dom.hasSelector('#blocked-button') && !shadowLookups.has(blockedHost), 'blocked shadow never opened');
    dom.interact('focus', { target: '#closed-input' });
    dom.interact('type', { text: 'typed inside' });
    assert(closedRoot.querySelector('#closed-input').value === 'typed inside', 'closed focus resolution');
    const firstClient = dom.scan({ clientId: 'first', within: '#container' });
    const nestedRef = '@' + firstClient.elements.find(item => item.tag === 'button').ref;
    dom.scan({ clientId: 'second', within: '#closed-button' });
    const nestedButton = document.querySelector('#nested');
    assert(dom.resolve(nestedRef) === nestedButton, 'another client scan preserves connected ref');
    nestedButton.remove();
    dom.scan({ clientId: 'second', within: '#closed-button' });
    let stale = false;
    try { dom.resolve(nestedRef); } catch { stale = true; }
    assert(stale, 'disconnected ref pruned');
    document.querySelector('#container span').append(nestedButton);
    assert('@' + dom.scan({ clientId: 'first', within: '#container' }).elements.find(item => item.tag === 'button').ref === nestedRef, 'stable ID on reconnect');
    assert(snapshot.text.includes('Buffered Range'), '120px text buffer');
    assert(!dom.scan({ viewportOnly: true, bufferPx: 0 }).text.includes('Buffered Range'), 'Range rejects off-screen text without buffer');
    assert(!snapshot.text.includes('Below viewport') && dom.scan({ viewportOnly: false }).text.includes('Below viewport'), 'viewport vs. full page');
    assert(![...document.querySelectorAll('svg, path')].some(element => shadowLookups.has(element)), 'SVG nodes never reach Firefox shadow API');
    assert(snapshot.challenge && snapshot.frames.some(frame => frame.challenge), 'CAPTCHA detected and omitted');
    assert(!snapshot.text.includes('Protected') && !dom.hasSelector('iframe[title="reCAPTCHA"]'), 'CAPTCHA omitted in text and selector');
    const input = document.querySelector('#react');
    let calls = 0;
    Object.defineProperty(input, 'value', { configurable: true, get: () => 'wrapped', set: () => { throw Error('framework own setter invoked') } });
    input.addEventListener('input', () => calls++);
    input.addEventListener('change', () => calls++);
    dom.interact('fill', { target: '#react', value: '新值' });
    assert(Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').get.call(input) === '新值' && calls === 2, 'native setter + events');
    const pill = [...document.documentElement.children].find(item => item.style.zIndex === '2147483647');
    assert(pill && pill.shadowRoot === null, 'closed capsule');
    const pillButton = closed.get(pill).querySelector('button');
    const pillRect = pillButton.getBoundingClientRect();
    let pillBlocked = false;
    try { dom.resolve({ x: pillRect.x + pillRect.width / 2, y: pillRect.y + pillRect.height / 2 }); } catch { pillBlocked = true; }
    assert(pillBlocked && !dom.hasSelector('span[role="status"]') && !shadowLookups.has(pill), 'capsule shadow never opened');
    pillButton.click();
    pill.click();
    assert(relayed.length === 0, 'synthetic host click did not relay unlock');
    pill.remove();
    queueMicrotask(() => {
      try {
        assert(pill.isConnected, 'capsule restored after removal');
        pill.style.display = 'none';
        queueMicrotask(() => {
          try {
            assert(pill.style.display === 'block', 'capsule restored after style change');
            listen({ channel: 'firefox-agent-pill', ownership: 'user', ownerStamp: 2, visible: true }, { id: 'probe' }, () => {});
            let response;
            listen({ channel: 'firefox-agent-page', operation: 'click', args: { target: '#flattened' } }, { id: 'probe' }, value => response = value);
            assert(response.pausedByUser === true, 'content script honors takeover');
            const frame = document.querySelector('#offscreen-frame');
            const index = Array.from(window.frames).findIndex(child => child === frame.contentWindow);
            assert(index >= 0 && dom.frames().some(box => box.index === index && box.top > innerHeight), 'iframe discovered offscreen');
            listen({ channel: 'firefox-agent-page', operation: 'frameScroll', args: { index } }, { id: 'probe' }, value => response = value);
            assert(response.pausedByUser === true && window.scrollY === 0, 'takeover prevents frame scroll');
            listen({ channel: 'firefox-agent-pill', ownership: 'agent', ownerStamp: 3, visible: true }, { id: 'probe' }, () => {});
            listen({ channel: 'firefox-agent-page', operation: 'frameScroll', args: { index } }, { id: 'probe' }, value => response = value);
            const box = response.result?.box;
            assert(response.ok && box?.top >= 0 && box.top < innerHeight && window.scrollY > 0, 'frame scroll recomputes geometry');
            assert(dom.verifyFramePoint({ index, x: box.x + 5, y: box.y + 5 }), 'verify scrolled frame point');
            document.querySelector('#result').textContent = 'DOM_PROBE_PASS';
          } catch (error) { document.querySelector('#result').textContent = 'DOM_PROBE_FAIL: ' + error.message }
        });
      } catch (error) { document.querySelector('#result').textContent = 'DOM_PROBE_FAIL: ' + error.message }
    });
  } catch (error) { document.querySelector('#result').textContent = 'DOM_PROBE_FAIL: ' + error.message }
});
</script>`, "utf8");
  const { stdout } = await promisify(execFile)(engine, ["--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--window-size=900,700",
    "--disable-background-networking", `--user-data-dir=${join(temp.directory, "profile")}`, "--dump-dom", pathToFileURL(fixture).href], { timeout: 12_000, windowsHide: true });
  const result = stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
  assert.equal(result, "DOM_PROBE_PASS");
});

test("extension blocks coordinates and untargeted keys on a slotted challenge control", {
  timeout: 35_000, skip: !engine && "No Chromium engine for the isolated DOM fixture",
}, async (t) => {
  const temp = isolatedTemp("firefox-agent-slotted-dom-");
  t.after(temp.cleanup);
  const core = readFileSync(new URL("../extension/content-core.js", import.meta.url), "utf8");
  const fixture = join(temp.directory, "fixture.html");
  writeFileSync(fixture, `<!doctype html><meta charset="utf-8"><title>Slotted control</title>
<div id="host"><input id="control" slot="content"></div><pre id="result"></pre>
<script>${core}</script><script>
const host = document.getElementById('host');
const control = document.getElementById('control');
const root = host.attachShadow({ mode: 'open' });
root.innerHTML = '<div class="cf-turnstile"><slot name="content"></slot></div>';
const result = document.getElementById('result');
try {
  const dom = globalThis.__firefoxAgentDOM;
  let events = 0;
  for (const type of ['click', 'keydown', 'input']) control.addEventListener(type, () => events++);
  control.focus();
  const { left, top, width, height } = control.getBoundingClientRect();
  const point = { x: left + width / 2, y: top + height / 2 };
  if (control.assignedSlot !== root.querySelector('slot') || document.activeElement !== control ||
      document.elementFromPoint(point.x, point.y) !== control || dom.pageInfo().challenge) {
    throw new Error('Fixture did not isolate the slotted control');
  }
  const rejects = (operation, args, message) => {
    try { dom.interact(operation, args); } catch (error) { if (message.test(error.message)) return; throw error; }
    throw new Error(operation + ' unexpectedly succeeded');
  };
  rejects('click', { target: point }, /no accessible target/);
  rejects('press', { key: 'a' }, /Focus target is protected/);
  rejects('type', { text: 'blocked' }, /Focus target is protected/);
  if (events || control.value) throw new Error('Protected control received input');
  result.textContent = 'SLOTTED_CHALLENGE_PASS';
} catch (error) { result.textContent = error.message; }
</script>`);
  const { stdout } = await promisify(execFile)(engine, ["--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--window-size=900,700", "--user-data-dir=" + join(temp.directory, "profile"),
    "--dump-dom", pathToFileURL(fixture).href], { timeout: 12_000, windowsHide: true });
  assert.equal(stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], "SLOTTED_CHALLENGE_PASS");
});

test("Zen snapshot and DOM queries traverse closed roots and flattened slots in collapsed viewports", {
  timeout: 35_000, skip: !engine && "No Chromium engine for the isolated DOM fixture",
}, async (t) => {
  const temp = isolatedTemp("zen-agent-dom-");
  t.after(temp.cleanup);
  const actor = readFileSync(new URL("../zen-bridge/zen-agent/ZenAgentChild.sys.mjs", import.meta.url), "utf8")
    .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
  const fixture = join(temp.directory, "zen.html");
  writeFileSync(fixture, '<!doctype html><meta charset="utf-8"><title>Zen fixture</title>' +
    '<h2><a href="#article">Nested article title</a></h2>' +
    '<div onclick=""><span><button>Nested control</button></span></div>' +
    '<div id="host"><div id="slotted" slot="content"><button id="slotted-button">Slotted control</button>' +
    '<iframe id="slotted-frame" width="80" height="30"></iframe></div><span>Unassigned prose</span></div>' +
    '<div class="cf-turnstile" id="blocked"></div><div id="slot-guard"><button id="protected-slotted">Protected slotted control</button></div>' +
    '<button id="far" style="position:absolute;top:2200px">Far control</button>' +
    '<div style="position:absolute;top:2300px;display:contents"><button style="position:relative;top:2300px;display:contents"><span style="position:relative;top:2300px">Far display-contents control</span></button></div>' +
    '<section style="height:3000px"><p style="position:absolute;top:2400px">Far prose in tall section</p></section>' +
    '<iframe id="far-frame" style="position:absolute;top:2500px" width="80" height="30"></iframe><pre id="result"></pre>' +
    '<script>class JSWindowActorChild {}</script><script>' + actor + '</script><script>' + String.raw`
  const result = document.getElementById('result');
  window.addEventListener('load', () => { try {
  const assert = (value, name) => { if (!value) throw Error(name); };
  const rootOf = new WeakMap();
  Object.defineProperty(HTMLElement.prototype, 'openOrClosedShadowRoot', { get() { return rootOf.get(this); } });
  const host = document.getElementById('host'), closed = host.attachShadow({ mode: 'closed' }); rootOf.set(host, closed);
  closed.innerHTML = '<p>Closed shadow prose</p><button id=closed-button>Closed control</button><slot name=content><button>Slot fallback</button></slot>';
  const slotted = document.getElementById('slotted'), frame = document.getElementById('slotted-frame');
  const frameDoc = frame.contentDocument; frameDoc.body.innerHTML = '<button id=inside-frame>Inside slotted frame</button>';
  const nestedHost = document.createElement('div'); slotted.append(nestedHost);
  const nestedRoot = nestedHost.attachShadow({ mode: 'closed' }); rootOf.set(nestedHost, nestedRoot);
  nestedRoot.innerHTML = '<button id=nested-closed>Nested closed control</button>';
  const blocked = document.getElementById('blocked'), protectedRoot = blocked.attachShadow({ mode: 'closed' }); rootOf.set(blocked, protectedRoot);
  protectedRoot.innerHTML = '<button id=protected>Protected control</button><iframe width=80 height=30></iframe>';
  const slotGuard = document.getElementById('slot-guard');
  const slotGuardRoot = slotGuard.attachShadow({ mode: 'closed' }); rootOf.set(slotGuard, slotGuardRoot);
  slotGuardRoot.innerHTML = '<div class=cf-turnstile><slot></slot></div>';
  for (const [node, id] of [[frame, 1], [document.getElementById('far-frame'), 2], [protectedRoot.querySelector('iframe'), 3]]) {
    Object.defineProperty(node, 'browsingContext', { value: { id } });
  }
  const child = new ZenAgentChild(); child.document = document;
  child.contentWindow = { innerWidth: 10, innerHeight: 600, getComputedStyle: getComputedStyle.bind(window) };
  const snapshot = child._scan({ bufferPx: 0 });
  assert(snapshot.headings.includes('H2 Nested article title'), 'heading metadata');
  for (const text of ['Nested article title', 'Nested control', 'Slotted control', 'Nested closed control']) {
    assert(snapshot.text.split(text).length === 2, 'one text occurrence: ' + text + ' in ' + snapshot.text);
  }
  assert(/^@\d+ a Nested article title$/m.test(snapshot.text) && /^@\d+ button Nested control$/m.test(snapshot.text), 'compact refs');
  assert(!host.shadowRoot && snapshot.elements.some(item => item.name === 'Closed control'), 'closed shadow scanning');
  assert(snapshot.elements.some(item => item.name === 'Inside slotted frame'), 'same-origin slotted frame scanned');
  assert(child._resolveTarget('#closed-button') === closed.querySelector('#closed-button'), 'closed shadow selector');
  assert(child._resolveTarget('#nested-closed') === nestedRoot.querySelector('button'), 'selector through multiple closed roots');
  assert(child._resolveTarget('#inside-frame') === frameDoc.querySelector('button'), 'selector through assigned frame');
  assert(child._visibleSubframeIds({ bufferPx: 0 }).join() === '1', 'slotted frame visible');
  assert(child._visibleSubframeIds({ viewportOnly: false }).join() === '1,2', 'full-page frames filter challenge');
  assert(child._hasText({ text: 'CLOSED SHADOW PROSE', ignoreCase: true }) && child._hasText({ text: 'Slotted control' }), 'closed and slotted text');
  for (const text of ['Slot fallback', 'Protected control', 'Unassigned prose']) {
    assert(!snapshot.text.includes(text) && !child._hasText({ text }), 'omitted: ' + text);
  }
  assert(!child._deepQuerySelector(document, '#protected'), 'selector omits challenge nodes');
  assert(!child._deepQuerySelector(document, '#protected-slotted') && !snapshot.text.includes('Protected slotted control'), 'closed slot cannot expose challenge controls');
  assert(!snapshot.text.includes('Far') && child._scan({ viewportOnly: false }).text.includes('Far prose'), 'collapsed width remains bounded');
  child.contentWindow.innerWidth = 900; child.contentWindow.innerHeight = 10;
  assert(!child._scan().text.includes('Far'), 'collapsed height remains bounded');
  document.title = 'Just a moment...'; protectedRoot.host.id = 'challenge-stage';
  const challenge = child._scan({ within: '#closed-button' });
  assert(challenge.info.challenge && challenge.text === '' && !challenge.elements.length, 'challenge page snapshot blocked');
  assert(!child._visibleSubframeIds().length && !child._hasText({ text: 'Slotted control' }), 'challenge frames and text blocked');
  result.textContent = 'ZEN_DOM_PASS';
  } catch (error) { result.textContent = error.message; } });
` + '</script>');
  const { stdout } = await promisify(execFile)(engine, ["--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--window-size=900,700", "--user-data-dir=" + join(temp.directory, "profile"),
    "--dump-dom", pathToFileURL(fixture).href], { timeout: 12_000, windowsHide: true });
  assert.equal(stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], "ZEN_DOM_PASS");
});
