import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { EXTENSION_ID, HOST_NAME, VERSION } from "./extension/shared.mjs";

export const registryKey = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
export const installMarker = ".firefox-agent-install.json";
export const runtimePlan = ["host/main.mjs", "host/http.mjs", "host/native.mjs", "host/host.cmd", "extension/shared.mjs"];
export const runtimePlanPosix = ["host/main.mjs", "host/http.mjs", "host/native.mjs", "host/host.sh", "extension/shared.mjs"];
export const runtimePlanMac = runtimePlanPosix;
export const extensionPlan = ["background.js", "content-core.js", "content.js", "controller.mjs", "manifest.json", "page.mjs",
  "popup.html", "popup.js", "shared.mjs", "workspaces.mjs", "icons/icon-16.png", "icons/icon-48.png", "icons/icon-128.png"];
export const skillPlan = ["SKILL.md", "scripts/runner.mjs", "scripts/lib/helpers.mjs"];
const hash = (data) => createHash("sha256").update(data).digest("hex");
const norm = (path) => process.platform === "win32" ? path.toLowerCase() : path;

export function firefoxManifest(extension, hostPath) {
  if (extension.version !== VERSION || extension.browser_specific_settings?.gecko?.id !== EXTENSION_ID) throw new Error("Unexpected Firefox extension identity or version");
  if (!isAbsolute(hostPath)) throw new Error("Native Host path must be absolute");
  return { name: HOST_NAME, description: "FirefoxHelm Native Messaging Host", path: hostPath, type: "stdio", allowed_extensions: [EXTENSION_ID] };
}

export function wrapNode(template, nodeExe) {
  if (!isAbsolute(nodeExe) || /[%\r\n"]/.test(nodeExe) || !/\bnode\.exe$/i.test(nodeExe)) throw new Error("A safe absolute node.exe path is required");
  return Buffer.from(template.replace("@@NODE_EXE@@", () => nodeExe).replace(/\r?\n/g, "\r\n"), "utf8");
}

export function wrapPosixNode(template, nodeExe) {
  if (!isAbsolute(nodeExe) || /['\r\n\0]/.test(nodeExe) || !/(^|\/)node(js|\d+)?$/i.test(nodeExe)) {
    throw new Error("A safe absolute node binary path is required");
  }
  return Buffer.from(template.replace("@@NODE_EXE@@", () => nodeExe).replace(/\r\n/g, "\n"), "utf8");
}

export function macNativeManifestDir(home) {
  return join(home, "Library", "Application Support", "Mozilla", "NativeMessagingHosts");
}

export function browserTarget(args = process.argv.slice(2)) {
  if (args.length === 0) return "firefox";
  if (args.length === 1 && args[0] === "--librewolf") return "librewolf";
  throw new Error("Supported Linux target: --librewolf");
}

export function linuxNativeManifestDir(home, browser = "firefox") {
  if (!["firefox", "librewolf"].includes(browser)) throw new Error("Unsupported Linux browser");
  return join(home, browser === "librewolf" ? ".librewolf" : ".mozilla", "native-messaging-hosts");
}

export function skillTargets(home) {
  const pi = join(home, ".pi");
  return [[".agents"], [".codex"], [".claude"], [".gemini", "antigravity"]]
    .map((parts) => join(home, ...parts, "skills", "firefox-browser"))
    .concat(join(existsSync(pi) ? realpathSync(pi) : pi, "agent", "skills", "firefox-browser"));
}

export function regDefault() {
  const call = spawnSync("reg.exe", ["query", registryKey, "/ve"], { encoding: "utf8", windowsHide: true });
  if (call.error) throw call.error;
  if (call.status === 1 && !/REG_/.test(call.stdout)) return null;
  const found = call.status === 0 && call.stdout.match(/REG_SZ\s+([^\r\n]+)/);
  if (!found) throw new Error("Firefox host registration has an unexpected registry type");
  return found[1].trim();
}

export function updateRegistry(...args) {
  const call = spawnSync("reg.exe", args, { windowsHide: true, stdio: "ignore" });
  if (call.error || call.status !== 0) throw new Error("Failed to update the current user's Firefox Native Messaging registration");
}

export function safePath(root, name) {
  if (!name || /[\\:\0]/.test(name) || name.split("/").some((part) => !part || part === ".." || part === ".")) {
    throw new Error("Invalid installer file path");
  }
  const file = resolve(root, name);
  const local = relative(root, file);
  if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) throw new Error("Installer path escapes the destination");
  for (let current = file; ; current = dirname(current)) {
    let entry;
    try { entry = lstatSync(current); } catch (error) { if (error.code !== "ENOENT") throw error; }
    if (entry && (entry.isSymbolicLink() || norm(realpathSync(current)) !== norm(current))) throw new Error(`Installer refuses a redirected path: ${current}`);
    if (current === dirname(current)) break;
  }
  return file;
}

function previousFiles(root) {
  const marker = safePath(root, installMarker);
  if (!existsSync(marker)) return {};
  const data = JSON.parse(readFileSync(marker, "utf8"));
  if (data.owner !== HOST_NAME || !data.files || Array.isArray(data.files) || typeof data.files !== "object") {
    throw new Error(`Invalid Firefox bridge install marker: ${marker}`);
  }
  return data.files;
}

export function safeWrite(file, data, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, data, { flag: "wx", mode });
    if (process.platform !== "win32") chmodSync(temporary, mode);
    renameSync(temporary, file);
  } finally { try { unlinkSync(temporary); } catch {} }
}

export function checkInstall(root, entries) {
  const previous = previousFiles(root);
  for (const [name, data] of entries) {
    const path = safePath(root, name);
    if (!existsSync(path)) continue;
    const current = hash(readFileSync(path));
    if (current !== previous[name] && current !== hash(data)) throw new Error(`Will not overwrite an unowned or modified file: ${path}`);
  }
}

export function installFiles(root, entries) {
  checkInstall(root, entries);
  const files = { ...previousFiles(root) };
  for (const [name, data] of entries) {
    safeWrite(safePath(root, name), data, name.endsWith(".sh") ? 0o700 : 0o600);
    files[name] = hash(data);
  }
  safeWrite(safePath(root, installMarker), `${JSON.stringify({ owner: HOST_NAME, version: VERSION, files }, null, 2)}\n`);
}

export function uninstallFiles(root, allow) {
  const marked = previousFiles(root);
  const retained = [];
  for (const name of allow) {
    const expected = marked[name];
    if (!/^[a-f0-9]{64}$/.test(expected || "")) continue;
    const path = safePath(root, name);
    if (!existsSync(path)) continue;
    if (hash(readFileSync(path)) !== expected) {
      retained.push(path);
      continue;
    }
    unlinkSync(path);
    for (let dir = dirname(path); dir !== resolve(root); dir = dirname(dir)) {
      try { rmdirSync(dir); } catch (error) {
        if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
        break;
      }
    }
  }
  const marker = safePath(root, installMarker);
  if (existsSync(marker)) unlinkSync(marker);
  return retained;
}

export function verifyRegistration(actual, expected) {
  if (actual && norm(resolve(actual)) !== norm(resolve(expected))) throw new Error("Existing Firefox Native Messaging registration belongs to another installation");
}
