import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EXTENSION_ID, HOST_NAME, VERSION } from "../extension/shared.mjs";
import { firefoxManifest, extensionPlan, linuxNativeManifestDir, macNativeManifestDir, regDefault, runtimePlan, runtimePlanPosix, skillPlan, skillTargets, verifyRegistration, wrapNode, wrapPosixNode } from "../install-checks.mjs";
import { probeNative } from "./probe-native.mjs";
import { installOptions, prepareZen } from "../zen-install.mjs";

try {
  const home = realpathSync(homedir());
  const root = join(home, ".firefox-agent-bridge");
  const app = join(root, "app");
  const isMac = process.platform === "darwin";
  const isLinux = process.platform === "linux";
  const isPosix = isMac || isLinux;
  const options = installOptions();
  const linuxBrowser = options.browser;
  prepareZen("verify", home, options)();
  const manifestName = `${HOST_NAME}.json`;
  let registered, wrapper, expectedWrapperBytes;

  if (isPosix) {
    registered = join(isMac ? macNativeManifestDir(home) : linuxNativeManifestDir(home, linuxBrowser), manifestName);
    wrapper = join(app, "host", "host.sh");
    const template = readFileSync(new URL("../host/host.sh", import.meta.url), "utf8");
    expectedWrapperBytes = wrapPosixNode(template, realpathSync(process.execPath));
  } else {
    const expectedPath = join(app, manifestName);
    registered = regDefault();
    assert.ok(registered, "Firefox Native Messaging registration is absent");
    verifyRegistration(registered, expectedPath);
    wrapper = join(app, "host", "host.cmd");
    const template = readFileSync(new URL("../host/host.cmd", import.meta.url), "utf8");
    expectedWrapperBytes = wrapNode(template, realpathSync(process.execPath));
  }

  for (const entry of extensionPlan) {
    const source = readFileSync(new URL(`../extension/${entry}`, import.meta.url));
    assert.ok(source.equals(readFileSync(join(root, "extension", entry))), `Local extension readback mismatch: ${entry}`);
  }
  const host = JSON.parse(readFileSync(registered, "utf8"));
  const expected = firefoxManifest(JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8")), wrapper);
  assert.deepEqual(host, expected);
  assert.ok(expectedWrapperBytes.equals(readFileSync(wrapper)), "Installed wrapper differs from the expected launcher");
  for (const entry of (isPosix ? runtimePlanPosix : runtimePlan).filter((f) => !f.endsWith(".sh") && !f.endsWith(".cmd"))) {
    const source = readFileSync(new URL(`../${entry}`, import.meta.url));
    assert.ok(source.equals(readFileSync(join(app, entry))), `Runtime readback mismatch: ${entry}`);
  }
  const targets = skillTargets(home);
  for (const target of targets) for (const entry of skillPlan) {
    const source = readFileSync(new URL(`../skill/${entry}`, import.meta.url));
    assert.ok(source.equals(readFileSync(join(target, entry))), `Skill readback mismatch: ${entry}`);
  }
  const probe = await probeNative(wrapper);
  assert.equal(probe.bridgeVersion, VERSION);
  const label = isMac ? "macOS NativeMessagingHosts" : isLinux ? `Linux (${linuxBrowser}) NativeMessagingHosts` : "HKCU";
  const launcherName = isPosix ? "host.sh" : "host.cmd";
  const extensionReadback = `, ${extensionPlan.length} installed extension files`;
  console.log(`PASS: ${label}, fixed extension ${EXTENSION_ID}, manifest${extensionReadback}, ${targets.length} Skill locations, ${launcherName} without PATH, framed ping/RPC and authenticated /health on ${probe.port}; host exit ${probe.nativeExit}`);
} catch (error) { console.error(`[verify] ${error.message}`); process.exitCode = 1; }
