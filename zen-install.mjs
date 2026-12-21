import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { VERSION } from "./extension/shared.mjs";
import { safePath, safeWrite } from "./install-checks.mjs";

const marker = "zen-agent/.zen-browser-patch-manifest.json";
const prefs = "defaults/pref/zen-agent-prefs.js";
const legacyHashes = {
  "zen-agent/ZenAgentChild.sys.mjs": "218fc5e244f2c3ff62a9d87a589ab29925aa23adb939bae3b5ad7706697d13d3",
  "zen-agent/ZenAgentParent.sys.mjs": "09297a6e504130c76329043e47e433aa686f80f2d018026d608257eb6202eff1",
  "zen-agent/ZenAgentServer.sys.mjs": "0b8f1a6302e9bbf06cd21c92e34d771984b036e230aa3419259a85dd12c8d058",
  "zen-agent-config.js": "31398479a02dd3b172fc3eac8e18e968a29e959e80bfd5e90f5c762a3ddc76d4",
  [prefs]: "2a424d575b3e6b09f931a9b4da6ae0f6f3a1bbcb0f4d9768a1b0ca7e231f72d3",
};
const names = Object.keys(legacyHashes);
const hash = data => createHash("sha256").update(data).digest("hex");
const json = data => Buffer.from(`${JSON.stringify(data, null, 2)}\n`);
const read = path => existsSync(path) ? readFileSync(path) : null;

export function installOptions(args = process.argv.slice(2)) {
  if (!args.includes("--zen")) {
    if (args.length && !(args.length === 1 && args[0] === "--librewolf" && process.platform === "linux")) {
      throw new Error("Use --zen [--zen-dir <path>] for a Zen installation");
    }
    return { zen: false, browser: args.length ? "librewolf" : "firefox" };
  }
  const rest = args.filter(arg => arg !== "--zen");
  if (rest.length !== args.length - 1 || (rest.length && (rest.length !== 2 || rest[0] !== "--zen-dir" || !rest[1].trim() || rest[1].startsWith("--")))) {
    throw new Error("Expected --zen [--zen-dir <path>] without other browser targets");
  }
  return { zen: true, browser: "firefox", dir: rest[1] };
}

function findZen(home, dir, platform) {
  const candidates = dir ? [resolve(dir)] : platform === "win32"
    ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], "D:\\Program Files", join(home, "AppData", "Local", "Programs")]
      .filter(Boolean).map(base => join(base, "Zen Browser"))
    : platform === "darwin" ? ["/Applications", join(home, "Applications")].flatMap(base => ["Zen.app", "Zen Browser.app"].map(app => join(base, app)))
      : ["/opt/zen", "/opt/zen-browser", "/usr/lib/zen-browser", "/usr/lib/zen", join(home, ".local", "share", "zen")];
  for (let root of candidates) {
    if (platform === "darwin" && /\.app$/i.test(root)) root = join(root, "Contents", "Resources");
    const identifiers = platform === "win32" ? ["zen.exe"] : platform === "darwin" ? ["omni.ja", "browser/omni.ja"] : ["zen", "zen-bin", "zen-browser"];
    if (identifiers.some(name => statSync(join(root, name), { throwIfNoEntry: false })?.isFile())) {
      if (platform === "darwin" && !/zen[^/\\]*\.app[/\\]Contents[/\\]Resources$/i.test(root) &&
          !existsSync(join(root, "..", "MacOS", "zen"))) throw new Error("Expected Zen.app or its Contents/Resources directory");
      return realpathSync(root);
    }
  }
  throw new Error("Zen not found. Specify --zen --zen-dir <Zen installation directory>");
}

function checkPrefs(root) {
  const folder = safePath(root, "defaults/pref");
  if (!existsSync(folder)) return;
  for (const name of readdirSync(folder)) {
    if (!/\.js$/i.test(name) || name === "zen-agent-prefs.js") continue;
    const text = readFileSync(safePath(folder, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    if (/["'](?:general\.config\.(?:filename|obscure_value|sandbox_enabled)|autoadmin\.global_config_url)["']/.test(text)) {
      throw new Error(`Conflicting Zen AutoConfig: ${name}`);
    }
  }
}

function ownership(manifest, action) {
  if (!manifest) return {};
  const { ownedBy, files, hashes } = JSON.parse(manifest);
  if (ownedBy === "zen-browser-patch" && action === "install") {
    if (Array.isArray(files)) {
      const expected = [...names, marker].filter(name => name.startsWith("zen-agent/")).map(name => basename(name));
      if (files.length === expected.length && expected.every(name => files.includes(name))) {
        if (!hashes) return legacyHashes;
        return Object.fromEntries(names.map(name => [name, hashes[name] ?? hashes[name.replace(/^zen-agent\//, "")] ?? legacyHashes[name]]));
      }
    } else if (files && names.every(name => /^[a-f\d]{64}$/.test(files[name]))) return files;
    throw new Error("Unknown zen-browser-patch manifest; use its original uninstaller first");
  }
  if (ownedBy !== "firefox-helm" || !files || Object.keys(files).length !== names.length || !names.every(name => /^[a-f\d]{64}$/.test(files[name]))) {
    throw new Error("Foreign or invalid Zen manifest; refusing to change it");
  }
  return files;
}

function applyChanges(changes, zenDir, home, statePath) {
  const applied = [];
  try {
    for (const [file, before, after] of changes) {
      const root = file === statePath ? home : zenDir;
      safePath(root, relative(root, file).replaceAll("\\", "/"));
      const current = read(file);
      if (before ? !current?.equals(before) : current) throw new Error(`Zen file changed during installation: ${file}`);
      if (after === null) unlinkSync(file);
      else if (before) safeWrite(file, after);
      else {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, after, { flag: "wx", mode: 0o600 });
      }
      applied.push([file, before, after]);
      if (after && !readFileSync(file).equals(after)) throw new Error(`Zen readback mismatch: ${file}`);
    }
  } catch (error) {
    for (const [file, before, after] of applied.reverse()) {
      const root = file === statePath ? home : zenDir;
      safePath(root, relative(root, file).replaceAll("\\", "/"));
      const current = read(file);
      if (after ? !current?.equals(after) : current) continue;
      if (before) safeWrite(file, before);
      else unlinkSync(file);
    }
    throw error;
  }
}

export function prepareZen(action, home, options = installOptions(), platform = process.platform) {
  if (!["install", "verify", "uninstall"].includes(action)) throw new Error("Unknown Zen installation action");
  const statePath = join(home, ".firefox-agent-bridge", "zen-state.json");
  if (!options.zen) {
    if (action === "uninstall" && existsSync(statePath)) console.warn("Zen patch retained; include --zen to remove it too.");
    return () => {};
  }
  safePath(home, ".firefox-agent-bridge/zen-state.json");
  const previousState = read(statePath);
  const state = previousState && JSON.parse(previousState);
  if (previousState && (state?.zenEnabled !== true || typeof state.zenDir !== "string" || !isAbsolute(state.zenDir) ||
      typeof state.version !== "string" || !Number.isFinite(Date.parse(state.installedAt)) || Object.keys(state).length !== 4)) {
    throw new Error("Invalid zen-state.json; refusing to overwrite it");
  }
  const zenDir = findZen(home, options.dir ?? state?.zenDir, platform);
  if (state && relative(zenDir, state.zenDir)) throw new Error("Different Zen installation recorded; uninstall it first");
  const manifestPath = safePath(zenDir, marker);
  const manifest = read(manifestPath);
  const owned = ownership(manifest, action);
  const changes = [], retained = [], files = {};
  if (action !== "uninstall") checkPrefs(zenDir);
  for (const name of names) {
    const path = safePath(zenDir, name);
    const before = read(path);
    const matches = before && (hash(before) === owned[name] ||
      (owned === legacyHashes && hash(before.toString("utf8").replace(/\r\n/g, "\n")) === owned[name]));
    if (action === "uninstall") {
      if (matches) changes.unshift([path, before, null]);
      else if (before) retained.push(path);
      continue;
    }
    const after = readFileSync(new URL(`./zen-bridge/${name}`, import.meta.url));
    files[name] = hash(after);
    if (before && !matches) throw new Error(`Unowned or modified Zen file: ${path}. Resolve the conflict or uninstall zen-browser-patch first.`);
    if (!before?.equals(after)) changes.push([path, before, after]);
  }
  if (action === "verify") {
    if (changes.length || !manifest || state?.version !== VERSION || JSON.parse(manifest).version !== VERSION) throw new Error("Zen installation missing or mismatched");
  } else if (action === "install") {
    changes.push([manifestPath, manifest, json({ ownedBy: "firefox-helm", version: VERSION, files })]);
    changes.push([statePath, previousState, json({ zenEnabled: true, zenDir, installedAt: new Date().toISOString(), version: VERSION })]);
  } else {
    if (!manifest && retained.length) throw new Error("Zen manifest missing; refusing to remove unowned files");
    if (manifest) changes.push([manifestPath, manifest, null]);
    if (previousState) changes.push([statePath, previousState, null]);
  }
  return () => {
    if (action === "install") checkPrefs(zenDir);
    applyChanges(changes, zenDir, home, statePath);
    if (action === "uninstall" && manifest) {
      try { rmdirSync(safePath(zenDir, "zen-agent")); } catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
    }
    for (const path of retained) console.log(`Preserved modified Zen file: ${path}`);
    console.log(`Zen ${action}: ${zenDir}${action === "install" ? "; restart Zen and enable the fallback extension in that profile" : ""}`);
  };
}
