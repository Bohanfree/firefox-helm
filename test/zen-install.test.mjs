import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedTemp } from "../tools/probe-native.mjs";
import { installOptions, prepareZen } from "../zen-install.mjs";
import { VERSION } from "../extension/shared.mjs";

function fixture(context, platform = "win32") {
  const temp = isolatedTemp("firefox-zen-install-");
  context.after(temp.cleanup);
  const home = temp.directory;
  const dir = join(home, "测试 Zen.app");
  const root = platform === "darwin" ? join(dir, "Contents", "Resources") : dir;
  const prefs = join(root, "defaults", "pref");
  mkdirSync(prefs, { recursive: true });
  const binary = join(root, platform === "win32" ? "zen.exe" : "zen");
  const omni = join(root, "omni.ja");
  writeFileSync(binary, "original binary");
  writeFileSync(omni, "original omni");
  const state = join(home, ".firefox-agent-bridge", "zen-state.json");
  const manifest = join(root, "zen-agent", ".zen-browser-patch-manifest.json");
  const options = installOptions(["--zen", "--zen-dir", dir]);
  const plan = (action, args = options) => prepareZen(action, home, args, platform);
  return { root, home, prefs, manifest, state, plan, binary, omni };
}

for (const platform of ["win32", "darwin", "linux"]) {
  test(`${platform} isolated Zen install, verify, repair and lossless uninstall`, context => {
    const { root, manifest, state, plan, binary, omni } = fixture(context, platform);
    plan("install", installOptions([]))();
    assert.ok(!existsSync(state) && !existsSync(manifest));
    plan("install")();
    const data = JSON.parse(readFileSync(state));
    assert.deepEqual(Object.keys(data).sort(), ["installedAt", "version", "zenDir", "zenEnabled"]);
    assert.ok(data.zenEnabled && data.zenDir === root && data.version === VERSION);
    const { files } = JSON.parse(readFileSync(manifest));
    assert.equal(Object.keys(files).length, 5);
    for (const [name, expected] of Object.entries(files)) {
      assert.equal(createHash("sha256").update(readFileSync(join(root, name))).digest("hex"), expected);
    }
    const config = join(root, "zen-agent-config.js");
    unlinkSync(config);
    assert.throws(() => plan("verify"), /missing/);
    plan("install", installOptions(["--zen"]))();
    plan("verify")();
    const child = join(root, "zen-agent", "ZenAgentChild.sys.mjs");
    writeFileSync(child, "custom");
    assert.throws(() => plan("verify"), /modified/);
    assert.throws(() => plan("install"), /modified/);
    plan("uninstall", installOptions([]))();
    assert.ok(existsSync(state) && existsSync(manifest));
    plan("uninstall", installOptions(["--zen"]))();
    assert.equal(readFileSync(child, "utf8"), "custom");
    assert.ok(!existsSync(config) && !existsSync(state) && !existsSync(manifest));
    assert.equal(readFileSync(binary, "utf8"), "original binary");
    assert.equal(readFileSync(omni, "utf8"), "original omni");
  });
}

test("Zen conflicts are caught before writing any patch or state", context => {
  const { root, prefs, state, manifest, plan } = fixture(context);
  const foreign = join(prefs, "policy.js");
  writeFileSync(foreign, `pref('general.config.filename', 'company.cfg');`);
  assert.throws(() => plan("install"), /AutoConfig/);
  unlinkSync(foreign);
  const config = join(root, "zen-agent-config.js");
  writeFileSync(config, "untouched");
  assert.throws(() => plan("install"), /Unowned/);
  assert.equal(readFileSync(config, "utf8"), "untouched");
  assert.ok(!existsSync(manifest) && !existsSync(state));
  assert.throws(() => installOptions(["--zen-dir", root]), /--zen/);
  assert.throws(() => installOptions(["--zen", "--zen-dir"]), /--zen-dir/);
  assert.throws(() => installOptions(["--zen", "--librewolf"]), /other browser/);
});

test("Zen takeover verifies legacy hashes and refuses foreign ownership", context => {
  const { root, manifest, plan } = fixture(context);
  plan("install")();
  const previous = JSON.parse(readFileSync(manifest));
  writeFileSync(manifest, JSON.stringify({ ...previous, ownedBy: "other" }));
  assert.throws(() => plan("install"), /Foreign/);
  assert.throws(() => plan("uninstall"), /Foreign/);
  const name = "zen-agent/ZenAgentServer.sys.mjs";
  writeFileSync(join(root, name), "old");
  const legacy = { ownedBy: "zen-browser-patch", files: previous.files };
  writeFileSync(manifest, JSON.stringify(legacy));
  assert.throws(() => plan("install"), /modified/);
  legacy.files[name] = createHash("sha256").update("old").digest("hex");
  writeFileSync(manifest, JSON.stringify(legacy));
  plan("install")();
  plan("verify")();
  assert.equal(JSON.parse(readFileSync(manifest)).ownedBy, "firefox-helm");
  plan("uninstall")();
  assert.ok(!existsSync(join(root, "zen-agent")));
});

test("Zen install rolls back earlier writes on conflicts appearing after preflight", context => {
  const { root, manifest, state, plan } = fixture(context);
  const commit = plan("install");
  const config = join(root, "zen-agent-config.js");
  writeFileSync(config, "external update");
  assert.throws(commit, /changed/);
  assert.equal(readFileSync(config, "utf8"), "external update");
  assert.ok(!existsSync(join(root, "zen-agent", "ZenAgentServer.sys.mjs")));
  assert.ok(!existsSync(manifest) && !existsSync(state));
});

test("Zen installer rejects redirected actor paths", context => {
  const { root, home, plan } = fixture(context);
  const other = join(home, "elsewhere");
  mkdirSync(other);
  symlinkSync(other, join(root, "zen-agent"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => plan("install"), /redirected/);
  assert.ok(!existsSync(join(other, "ZenAgentChild.sys.mjs")));
});
