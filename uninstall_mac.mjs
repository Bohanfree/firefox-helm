import { existsSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareZen } from "./zen-install.mjs";
import { HOST_NAME } from "./extension/shared.mjs";
import { firefoxManifest, extensionPlan, macNativeManifestDir, runtimePlanMac, safePath, skillPlan, skillTargets, uninstallFiles } from "./install-checks.mjs";

try {
  if (process.platform !== "darwin") throw new Error("This uninstaller is macOS-only");
  const source = dirname(fileURLToPath(import.meta.url));
  const home = realpathSync(homedir());
  const uninstallZen = prepareZen("uninstall", home);
  const root = safePath(home, ".firefox-agent-bridge");
  const app = safePath(root, "app");
  const extLocal = safePath(root, "extension");
  const manifestDir = macNativeManifestDir(home);
  const manifestName = `${HOST_NAME}.json`;
  const manifestPath = safePath(manifestDir, manifestName);
  const launcherPath = join(app, "host", "host.sh");
  const expected = firefoxManifest(JSON.parse(readFileSync(join(source, "extension", "manifest.json"), "utf8")), launcherPath);

  if (existsSync(manifestPath)) {
    const existing = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (JSON.stringify(existing) !== JSON.stringify(expected)) {
      throw new Error(`Existing Firefox Native Messaging manifest is modified or belongs to another installation: ${manifestPath}`);
    }
  }

  const credentials = safePath(root, "bridge.json");
  let pid;
  try { pid = JSON.parse(readFileSync(credentials, "utf8")).pid; } catch {}
  if (Number.isSafeInteger(pid) && pid > 0) {
    try { process.kill(pid, 0); } catch (error) { if (error.code !== "ESRCH") throw error; pid = null; }
    if (pid) throw new Error("Disable or remove the extension in Firefox before uninstalling its Native Host");
    try { unlinkSync(credentials); } catch {}
  }

  uninstallZen();
  if (existsSync(manifestPath)) unlinkSync(safePath(manifestDir, manifestName));
  const retained = uninstallFiles(app, runtimePlanMac);
  if (existsSync(extLocal)) retained.push(...uninstallFiles(extLocal, extensionPlan));
  for (const target of skillTargets(home)) retained.push(...uninstallFiles(target, skillPlan));
  for (const file of retained) console.log(`Preserved modified file: ${file}`);
  console.log("Uninstalled FirefoxHelm macOS registration and unchanged owned files. Firefox profiles and other files were not touched.");
} catch (error) { console.error(`[uninstall] ${error.message}`); process.exitCode = 1; }
