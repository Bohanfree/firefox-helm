import assert from "node:assert/strict";
import { VERSION } from "./extension/shared.mjs";
import { __autoCleanup, complete, enterWorkspace, health, listTabs, openTab, status, viewportSnapshot } from "./skill/scripts/lib/helpers.mjs";

try {
  const endpoint = await health();
  const bridge = await status();
  assert.equal(endpoint.bridgeVersion, bridge.engine === "zen-native" ? "1.3.0" : VERSION);
  assert.equal(bridge.bridgeVersion, endpoint.bridgeVersion);
  if (bridge.ownership !== "agent") throw new Error("Firefox is under manual control. Finish and click 「交还 Agent」 first.");
  const workspace = await enterWorkspace(`Bridge self-check ${Date.now()}`, { create: true, switchTo: false });
  const tab = await openTab("https://example.com/", { active: false, waitLoad: true });
  assert.equal(tab.loaded, true, "Example Domain did not finish loading");
  const snapshot = await viewportSnapshot();
  assert.match(snapshot, /Example Domain/, "Expected Example Domain DOM content");
  assert.equal((await listTabs({ workspaceId: workspace.workspaceId })).tabs.some((entry) => entry.tabId === tab.tabId && (workspace.mode === "window" || !entry.active)), true);
  assert.equal((await complete({ workspaceId: workspace.workspaceId })).removed, true, "Temporary workspace was not cleaned up");
  assert.equal((await listTabs()).tabs.some((entry) => entry.tabId === tab.tabId), false);
  console.log(`PASS: bridge ${endpoint.bridgeVersion} on ${endpoint.port}; background tab, snapshot and lease cleanup`);
} catch (error) { console.error(`[self-check] ${error.message}`); process.exitCode = 1; }
finally { await __autoCleanup(); }
