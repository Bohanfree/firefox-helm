export const VERSION = "1.2.0";
export const HOST_NAME = "com.bohan.firefox_agent_bridge";
export const EXTENSION_ID = "firefox-helm@bohan.dev";
export const DEFAULT_PORT = 19444;
export const LEASE_MS = 120_000;
export const MAX_BODY = 16 * 1024 * 1024;

export function safeUrl(value) {
  if (value === "about:blank") return value;
  if (typeof value !== "string") throw new Error("URL must be HTTP(S) or about:blank");
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error("URL must be HTTP(S) or about:blank"); }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error("URL must be HTTP(S) or about:blank, without embedded credentials");
  }
  return parsed.href;
}

export function pausedError() {
  return Object.assign(new Error("用户已接管；只能由用户点击胶囊「交还 Agent」解锁。"), { pausedByUser: true });
}

const READ_ONLY = new Set(["status", "debug.console", "workspace.list", "tab.list", "folder.list",
  "page.info", "page.scan", "page.readerArticle", "page.waitForLoad"]);

export function readOnly(method, params = {}) {
  return READ_ONLY.has(method) || (method === "tab.select" && params.activate !== true) ||
    (method === "page.waitFor" && params.expr == null && [params.selector, params.text, params.url, params.urlRegex].some((value) => typeof value === "string"));
}

export function postResult(link, response) {
  const json = JSON.stringify(response);
  const bytes = new TextEncoder().encode(json).length;
  if (bytes <= 700_000) return link.postMessage(response);
  if (bytes > 64 * 1024 * 1024) throw new Error("Result exceeds 64 MiB");
  for (let offset = 0; offset < json.length;) {
    let next = Math.min(json.length, offset + 120_000);
    if (/[\uD800-\uDBFF]/.test(json[next - 1])) next--;
    link.postMessage({ kind: "result_part", id: response.id, part: json.slice(offset, next), end: next === json.length });
    offset = next;
  }
}

export function challengeFrame(...parts) {
  return /(?:captcha|turnstile|challenges\.cloudflare\.com|(?:arkose|funcaptcha)\.com|challenge-platform)/i.test(parts.join(" "));
}
