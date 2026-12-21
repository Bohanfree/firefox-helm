import { readFileSync } from "node:fs";
import * as helpers from "./lib/helpers.mjs";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
let stopping = false;
async function onSignal(exitCode) {
  if (stopping) return;
  stopping = true;
  const flush = (stream) => new Promise((resolve) => stream.write("", resolve));
  let exiting;
  const exitAfterDrain = () => exiting ??= Promise.all([flush(process.stdout), flush(process.stderr)])
    .then(() => process.exit(exitCode));
  const timer = setTimeout(exitAfterDrain, 3000).unref();
  try { await helpers.__autoCleanup(2900); }
  finally {
    clearTimeout(timer);
    await exitAfterDrain();
  }
}

process.on("SIGINT", () => void onSignal(130));
process.on("SIGTERM", () => void onSignal(143));

try {
  const chunks = [];
  const evaluate = process.argv[2] === "-e" || process.argv[2] === "--eval";
  if (evaluate && process.argv[3] == null) throw new Error("--eval requires code");
  if (!evaluate && (!process.argv[2] || process.argv[2] === "-")) for await (const chunk of process.stdin) chunks.push(chunk);
  const code = (evaluate ? process.argv[3] : chunks.length || !process.argv[2] || process.argv[2] === "-" ? Buffer.concat(chunks).toString("utf8") : readFileSync(process.argv[2], "utf8")).replace(/^\uFEFF/, "");
  if (!code.trim()) throw new Error("Pass a UTF-8 script via stdin or as a file path");
  const names = Object.keys(helpers).filter((key) => !key.startsWith("__"));
  const output = await new AsyncFunction(...names, code)(...names.map((key) => helpers[key]));
  if (!stopping && output !== undefined) console.log(typeof output === "string" ? output : JSON.stringify(output, null, 2));
} catch (error) {
  if (!stopping) { console.error(`[firefox-browser] ${error?.message || error}`); process.exitCode = 1; }
} finally {
  if (!stopping) await helpers.__autoCleanup();
}
