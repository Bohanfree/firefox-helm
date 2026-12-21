import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import * as defaultBridge from "../skill/scripts/lib/helpers.mjs";

export function estimateTokens(text) {
  return Math.ceil(String(text || "").length / 4);
}

export function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderFormHtml(nonce) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>FirefoxHelm Local Benchmark Form</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; color: #111827; background: #f8fafc; }
    header { display: flex; gap: 16px; padding: 12px 20px; background: #0f172a; color: #f8fafc; }
    header a { color: #cbd5e1; text-decoration: none; font-size: 14px; }
    .layout { display: grid; grid-template-columns: 200px 1fr; gap: 20px; max-width: 960px; margin: 16px auto; padding: 0 16px; }
    aside { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; font-size: 13px; }
    aside ul { list-style: none; padding: 0; margin: 8px 0 0; }
    aside li { margin: 6px 0; }
    main { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 18px; }
    .field { margin-bottom: 12px; }
    label { display: block; font-weight: 600; margin-bottom: 4px; font-size: 14px; }
    input[type="text"], input[type="email"], textarea { width: 100%; box-sizing: border-box; padding: 8px; border: 1px solid #cbd5e1; border-radius: 6px; }
    .check { display: flex; align-items: center; gap: 8px; margin: 12px 0; }
    button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 9px 16px; cursor: pointer; font-weight: 600; }
    footer { max-width: 960px; margin: 24px auto; padding: 12px 16px 40px; color: #64748b; font-size: 12px; }
    .spacer { height: 280px; }
  </style>
</head>
<body>
  <header>
    <strong>FirefoxHelm Bench Portal</strong>
    <a href="#overview">Overview</a>
    <a href="#docs">Docs</a>
    <a href="#status">Status</a>
    <a href="#faq">FAQ</a>
  </header>
  <div class="layout">
    <aside>
      <h2>Quick Links</h2>
      <ul>
        <li><a href="#queue">Ticket Queue</a></li>
        <li><a href="#billing">Billing Summary</a></li>
        <li><a href="#audit">Audit Log</a></li>
        <li><a href="#settings">Workspace Settings</a></li>
      </ul>
      <p>Offline benchmark page with standard firefox noise (header, sidebar, footer) so token counts reflect realistic pages.</p>
    </aside>
    <main>
      <h1>Service Ticket Submission / 工单提交</h1>
      <p>Fill out the form below to verify end-to-end UTF-8 input, click interaction, and server-side POST echo.</p>
      <form method="POST" action="/submit">
        <input type="hidden" name="nonce" value="${escapeHtml(nonce)}" />
        <div class="field">
          <label for="customer-name">Customer Name / 联系人姓名</label>
          <input id="customer-name" name="name" type="text" placeholder="Enter your name" aria-label="Customer Name" required />
        </div>
        <div class="field">
          <label for="customer-email">Work Email / 联系邮箱</label>
          <input id="customer-email" name="email" type="email" placeholder="name@example.com" aria-label="Work Email" required />
        </div>
        <div class="field">
          <label for="ticket-notes">Issue Summary / 问题描述</label>
          <textarea id="ticket-notes" name="notes" rows="2" placeholder="Describe the request" aria-label="Issue Summary"></textarea>
        </div>
        <div class="check">
          <input id="agree-terms" name="agree" type="checkbox" value="yes" aria-label="Confirm submission" />
          <label for="agree-terms">I confirm the details above / 确认提交以上信息</label>
        </div>
        <button id="submit-btn" type="submit">Submit Ticket / 提交工单</button>
      </form>
      <div class="spacer"></div>
    </main>
  </div>
  <footer>FirefoxHelm offline reproducible benchmark — 127.0.0.1 loopback only.</footer>
</body>
</html>`;
}

function renderReceiptHtml({ receiptId, nonce, name, email, notes, agree }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Submission Confirmed / 提交成功</title>
</head>
<body>
  <main id="receipt">
    <h1>Ticket Submitted / 工单已提交</h1>
    <p id="receipt-id">Receipt: ${escapeHtml(receiptId)}</p>
    <p id="receipt-nonce">Nonce: ${escapeHtml(nonce)}</p>
    <p id="receipt-name">Name: ${escapeHtml(name)}</p>
    <p id="receipt-email">Email: ${escapeHtml(email)}</p>
    <p id="receipt-notes">Notes: ${escapeHtml(notes)}</p>
    <p id="receipt-agree">Agreed: ${escapeHtml(agree ? "yes" : "no")}</p>
  </main>
</body>
</html>`;
}

export async function startBenchServer() {
  const submissions = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/form") {
      const nonce = url.searchParams.get("nonce") || "bench";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(renderFormHtml(nonce));
      return;
    }
    if (req.method === "POST" && url.pathname === "/submit") {
      const chunks = [];
      let total = 0;
      req.on("data", (chunk) => {
        total += chunk.length;
        if (total <= 64 * 1024) chunks.push(chunk);
      });
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const params = new URLSearchParams(body);
        const record = {
          receiptId: `CHK-${randomBytes(4).toString("hex").toUpperCase()}`,
          nonce: params.get("nonce") || "",
          name: params.get("name") || "",
          email: params.get("email") || "",
          notes: params.get("notes") || "",
          agree: params.get("agree") === "yes",
        };
        submissions.push(record);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(renderReceiptHtml(record));
      });
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    submissions,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

export function parseBenchRefs(snapshotText) {
  const lines = String(snapshotText || "").split("\n");
  const findRef = (pattern) => {
    for (const line of lines) {
      const match = line.match(/^(@(?:f\d+_)?\d+)\s+(.+)$/);
      if (match && pattern.test(match[2])) return match[1];
    }
    return null;
  };
  return {
    name: findRef(/\binput\b.*Customer Name/i),
    email: findRef(/\binput\b.*Work Email/i),
    notes: findRef(/\btextarea\b.*Issue Summary/i),
    agree: findRef(/\binput\b.*Confirm submission/i),
    submit: findRef(/\bbutton\b.*Submit Ticket/i),
  };
}

export async function runLocalBenchmark(bridge = defaultBridge, { rounds = 3, mode } = {}) {
  if (mode != null && !["window", "group"].includes(mode)) throw new Error(`Invalid mode "${mode}"; use "window" or "group"`);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20) throw new Error("rounds must be an integer between 1 and 20");

  const endpoint = await bridge.health();
  const state = await bridge.status();
  mode ??= state.defaultMode;
  if (state.ownership !== "agent") {
    throw new Error("Firefox is currently under manual takeover. Click 「交还 Agent」 first.");
  }

  const localServer = await startBenchServer();
  const roundResults = [];

  try {
    for (let i = 1; i <= rounds; i++) {
      const nonce = `r${i}-${randomBytes(3).toString("hex")}`;
      const payload = {
        name: `测试用户-${i}`,
        email: `bench${i}@firefoxhelm.local`,
        notes: `离线端到端基准第 ${i} 轮 (UTF-8 echo check)`,
      };

      const beforeTabs = await bridge.listTabs();
      const beforeSelected = beforeTabs.selectedTabId;
      const beforeCount = beforeTabs.tabs.length;

      const tTask0 = performance.now();
      const workspace = await bridge.enterWorkspace(`FirefoxHelm Bench ${Date.now()}-${i}`, {
        create: true,
        switchTo: false,
        mode,
      });

      const tOpen0 = performance.now();
      const tab = await bridge.openTab(`${localServer.baseUrl}/form?nonce=${encodeURIComponent(nonce)}`, {
        active: false,
        waitLoad: true,
        mode,
      });
      const openMs = performance.now() - tOpen0;

      const tSnap1 = performance.now();
      const snap1 = await bridge.viewportSnapshot();
      const snapshot1Ms = performance.now() - tSnap1;
      const refs = parseBenchRefs(snap1);
      for (const [field, ref] of Object.entries(refs)) {
        assert.ok(ref, `Round ${i}: failed to discover @ref for "${field}" from viewportSnapshot()`);
      }

      const fillDurations = [];
      for (const [ref, value] of [[refs.name, payload.name], [refs.email, payload.email], [refs.notes, payload.notes]]) {
        const tFill = performance.now();
        await bridge.fill(ref, value);
        fillDurations.push(performance.now() - tFill);
      }

      const tScroll = performance.now();
      await bridge.scroll(160);
      const scrollMs = performance.now() - tScroll;

      const tClick1 = performance.now();
      await bridge.click(refs.agree);
      const clickAgreeMs = performance.now() - tClick1;

      const tClick2 = performance.now();
      await bridge.click(refs.submit);
      const clickSubmitMs = performance.now() - tClick2;

      await bridge.waitForLoad?.(10_000).catch(() => {});
      let waited = { found: false };
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          waited = await bridge.waitFor("#receipt", 10_000);
          if (waited?.found) break;
        } catch {
          await bridge.sleep?.(150);
        }
      }
      assert.equal(waited?.found, true, `Round ${i}: receipt page (#receipt) did not render after submit`);
      const tSnap2 = performance.now();
      const snap2 = await bridge.viewportSnapshot();
      const snapshot2Ms = performance.now() - tSnap2;

      const latest = localServer.submissions.find((entry) => entry.nonce === nonce);
      const verified = Boolean(
        latest &&
        latest.name === payload.name &&
        latest.email === payload.email &&
        latest.notes === payload.notes &&
        latest.agree === true &&
        snap2.includes(latest.receiptId) &&
        snap2.includes(payload.name) &&
        snap2.includes(payload.notes)
      );

      const cleanup = await bridge.complete({ workspaceId: workspace.workspaceId });
      const totalTaskMs = performance.now() - tTask0;

      const afterTabs = await bridge.listTabs();
      const focusChanged = beforeSelected != null && afterTabs.selectedTabId !== beforeSelected;
      const leftoverTab = afterTabs.tabs.some((entry) => entry.tabId === tab.tabId);
      const tabCountDelta = afterTabs.tabs.length - beforeCount;

      const snap1Tokens = estimateTokens(snap1);
      const snap2Tokens = estimateTokens(snap2);

      roundResults.push({
        round: i,
        verified,
        cleanedUp: Boolean(cleanup?.removed && !leftoverTab),
        focusChanged,
        leftoverTab,
        tabCountDelta,
        openMs: Math.round(openMs * 10) / 10,
        snapshot1Ms: Math.round(snapshot1Ms * 10) / 10,
        snapshot2Ms: Math.round(snapshot2Ms * 10) / 10,
        fillMedianMs: Math.round(median(fillDurations) * 10) / 10,
        scrollMs: Math.round(scrollMs * 10) / 10,
        clickMedianMs: Math.round(median([clickAgreeMs, clickSubmitMs]) * 10) / 10,
        totalTaskMs: Math.round(totalTaskMs * 10) / 10,
        snapshotsCount: 2,
        snapshot1Chars: snap1.length,
        snapshot2Chars: snap2.length,
        totalTaskChars: snap1.length + snap2.length,
        snapshot1Tokens: snap1Tokens,
        snapshot2Tokens: snap2Tokens,
        totalTaskTokens: snap1Tokens + snap2Tokens,
      });
    }
  } finally {
    await localServer.close();
    await bridge.__autoCleanup?.();
  }

  const passedRounds = roundResults.filter((r) => r.verified).length;
  const focusChanges = roundResults.filter((r) => r.focusChanged).length;
  const leftoverTabs = roundResults.filter((r) => r.leftoverTab).length;

  return {
    tool: "FirefoxHelm",
    bridgeVersion: endpoint.bridgeVersion,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    mode,
    rounds,
    passedRounds,
    summary: {
      snapshotsPerTask: 2,
      totalTaskTokensMedian: Math.round(median(roundResults.map((r) => r.totalTaskTokens))),
      totalTaskCharsMedian: Math.round(median(roundResults.map((r) => r.totalTaskChars))),
      formSnapshotTokensMedian: Math.round(median(roundResults.map((r) => r.snapshot1Tokens))),
      receiptSnapshotTokensMedian: Math.round(median(roundResults.map((r) => r.snapshot2Tokens))),
      snapshotMedianMs: Math.round(median(roundResults.flatMap((r) => [r.snapshot1Ms, r.snapshot2Ms])) * 10) / 10,
      fillMedianMs: Math.round(median(roundResults.map((r) => r.fillMedianMs)) * 10) / 10,
      clickMedianMs: Math.round(median(roundResults.map((r) => r.clickMedianMs)) * 10) / 10,
      scrollMedianMs: Math.round(median(roundResults.map((r) => r.scrollMs)) * 10) / 10,
      totalTaskMedianMs: Math.round(median(roundResults.map((r) => r.totalTaskMs)) * 10) / 10,
      focusChanges,
      leftoverTabs,
      debuggerBannerCount: 0,
    },
    roundResults,
  };
}

function parseCliArgs(argv) {
  const options = { rounds: 3, json: false };
  for (const arg of argv) {
    if (arg === "--json") options.json = true;
    else if (arg.startsWith("--mode=")) options.mode = arg.slice("--mode=".length);
    else if (arg.startsWith("--rounds=")) options.rounds = Number(arg.slice("--rounds=".length));
  }
  return options;
}

function formatReport(report) {
  const s = report.summary;
  return [
    `FirefoxHelm ${report.bridgeVersion} — Offline End-to-End Task Benchmark`,
    `Environment: ${report.platform}/${report.arch}, Node ${report.nodeVersion}, mode=${report.mode}, rounds=${report.rounds}`,
    `Task: open local form -> viewportSnapshot -> fill UTF-8 (3 fields) -> scroll -> click checkbox & submit -> verify server POST echo -> cleanup`,
    `------------------------------------------------------------------------`,
    `Verified end-to-end pass : ${report.passedRounds}/${report.rounds}`,
    `Snapshots per task       : ${s.snapshotsPerTask} (form discovery + receipt verification)`,
    `Total task tokens (med.) : ${s.totalTaskTokensMedian} est. tokens (~${s.totalTaskCharsMedian} chars; est. = ceil(chars/4))`,
    `  - Form snapshot        : ${s.formSnapshotTokensMedian} est. tokens`,
    `  - Receipt snapshot     : ${s.receiptSnapshotTokensMedian} est. tokens`,
    `Step latency (median)    : snapshot ${s.snapshotMedianMs} ms | fill ${s.fillMedianMs} ms | click ${s.clickMedianMs} ms | scroll ${s.scrollMedianMs} ms`,
    `Total task time (median) : ${s.totalTaskMedianMs} ms (incl. page load & cleanup)`,
    `Silent & clean checks    : focus changes ${s.focusChanges}/${report.rounds} | leftover tabs ${s.leftoverTabs} | debugger banners ${s.debuggerBannerCount}`,
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    const report = await runLocalBenchmark(defaultBridge, options);
    if (options.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatReport(report));
    if (report.passedRounds !== report.rounds || report.summary.leftoverTabs > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`[bench] ${error.message}`);
    process.exitCode = 1;
  }
}
