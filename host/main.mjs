import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { FrameDecoder, nativePeer } from "./native.mjs";
import { startHttp } from "./http.mjs";

const root = join(homedir(), ".firefox-agent-bridge");
const credential = join(root, "bridge.json");
const lock = join(root, "host.lock");
let endpoint;
let ownsLock = false;
let mutex;
let stopping = false;
const peer = nativePeer(process.stdout);

async function acquire() {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    const profile = createHash("sha256").update(root.toLowerCase()).digest("hex").slice(0, 32);
    mutex = createServer((socket) => socket.destroy());
    await new Promise((resolve, reject) => {
      mutex.once("error", reject);
      mutex.listen(`\\\\.\\pipe\\bohan-firefox-agent-${profile}`, resolve);
    });
    ownsLock = true;
    return;
  }
  try {
    const fd = openSync(lock, "wx", 0o600);
    ownsLock = true;
    try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const pid = Number(readFileSync(lock, "utf8"));
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Native Host is starting");
    try { process.kill(pid, 0); } catch (probe) {
      if (probe.code !== "ESRCH") throw probe;
      if (readFileSync(lock, "utf8") === String(pid)) unlinkSync(lock);
      const fd = openSync(lock, "wx", 0o600);
      ownsLock = true;
      try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
      return;
    }
    throw new Error("Another Firefox profile already owns the bridge");
  }
}

function stop(code) {
  if (stopping) return;
  stopping = true;
  peer.close();
  endpoint?.server.close();
  endpoint?.server.closeAllConnections?.();
  if (ownsLock) {
    try {
      if (JSON.parse(readFileSync(credential, "utf8")).pid === process.pid) unlinkSync(credential);
    } catch {}
    if (!mutex) { try { unlinkSync(lock); } catch {} }
  }
  mutex?.close();
  process.exitCode = code;
  process.stdin.destroy();
}

try {
  await acquire();
  endpoint = await startHttp({ dispatch: peer.dispatch });
  const temporary = join(root, `bridge-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(endpoint.info)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temporary, credential);
  } finally { try { unlinkSync(temporary); } catch {} }
  const decoder = new FrameDecoder(peer.receive);
  process.stdin.on("data", (chunk) => { try { decoder.push(chunk); } catch { stop(1); } });
  process.stdin.on("end", () => { try { decoder.end(); stop(0); } catch { stop(1); } });
  process.stdin.on("error", () => stop(1));
  process.stdout.on("error", () => stop(1));
  process.on("SIGINT", () => stop(0));
  process.on("SIGTERM", () => stop(0));
} catch {
  process.stderr.write("FirefoxHelm Native Host could not start (another profile or an installation conflict may be present).\n");
  stop(1);
}
