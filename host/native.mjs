const MAX_INCOMING = 64 * 1024 * 1024;
const MAX_OUTGOING = 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export function encodeFrame(message, limit = MAX_OUTGOING) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  if (!body.length || body.length > limit) throw new Error("Native frame exceeds size limit");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

export class FrameDecoder {
  constructor(onMessage, limit = MAX_INCOMING) {
    this.onMessage = onMessage;
    this.limit = limit;
    this.buffer = Buffer.alloc(4);
    this.offset = 0;
    this.readingHeader = true;
  }

  push(chunk) {
    let cursor = 0;
    while (cursor < chunk.length) {
      const size = Math.min(chunk.length - cursor, this.buffer.length - this.offset);
      chunk.copy(this.buffer, this.offset, cursor, cursor + size);
      cursor += size;
      this.offset += size;
      if (this.offset !== this.buffer.length) continue;
      this.offset = 0;
      if (this.readingHeader) {
        const length = this.buffer.readUInt32LE();
        if (!length || length > this.limit) throw new Error("Invalid native frame length");
        this.buffer = Buffer.allocUnsafe(length);
        this.readingHeader = false;
      } else {
        const message = JSON.parse(utf8.decode(this.buffer));
        this.readingHeader = true;
        this.buffer = Buffer.alloc(4);
        this.onMessage(message);
      }
    }
  }

  end() {
    if (!this.readingHeader || this.offset) throw new Error("Truncated native frame");
  }
}

export function nativePeer(output, { timeoutMs = 50_000, maxResultBytes = MAX_INCOMING } = {}) {
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  const send = (message) => output.write(encodeFrame(message));
  return {
    receive(message) {
      if (message?.kind === "ping") send({ kind: "pong" });
      if (message?.kind !== "result" && message?.kind !== "result_part") return;
      const item = pending.get(message.id);
      if (!item) return;
      if (message.kind === "result_part") {
        try {
          if (typeof message.part !== "string" || !message.part || typeof message.end !== "boolean") throw new Error();
          item.size += Buffer.byteLength(message.part);
          if (item.size > maxResultBytes || item.parts.length >= 4096) throw new Error();
          item.parts.push(message.part);
          if (!message.end) return;
          const result = JSON.parse(item.parts.join(""));
          if (result?.kind !== "result" || result.id !== message.id || typeof result.ok !== "boolean") throw new Error();
          message = result;
        } catch {
          message = { id: message.id, ok: false, error: "Invalid or oversized native result parts" };
        }
      }
      clearTimeout(item.timer);
      pending.delete(message.id);
      item.resolve(message.ok === true
        ? { ok: true, result: message.result }
        : { ok: false, pausedByUser: message.pausedByUser === true, error: String(message.error || "Firefox RPC failed") });
    },
    dispatch(method, params) {
      if (closed || pending.size >= 32) throw new Error("Native link disconnected or busy");
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Firefox Native Messaging response timed out"));
        }, timeoutMs);
        pending.set(id, { resolve, timer, size: 0, parts: [] });
        try {
          const json = JSON.stringify({ method, params });
          for (let offset = 0; offset < json.length; offset += 120_000) {
            send({ kind: "request", id, part: json.slice(offset, offset + 120_000), end: offset + 120_000 >= json.length });
          }
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    },
    close() {
      closed = true;
      for (const { resolve, timer } of pending.values()) {
        clearTimeout(timer);
        resolve({ ok: false, error: "Firefox Native Messaging disconnected" });
      }
      pending.clear();
    },
  };
}
