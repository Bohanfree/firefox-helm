import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { readFileSync, writeFileSync, cpSync } from "node:fs";
import { join } from "node:path";
import { extensionPlan } from "../install-checks.mjs";
import { buildXpi } from "../tools/build-xpi.mjs";
import { crc32 } from "../tools/crc32.mjs";
import { isolatedTemp } from "../tools/probe-native.mjs";

test("XPI central directory, local headers, decompressed bytes and CRCs match the whitelist", () => {
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  const zip = buildXpi();
  assert.ok(zip.equals(buildXpi()));
  const end = zip.subarray(-22);
  assert.equal(end.readUInt32LE(), 0x06054b50);
  assert.equal(end.readUInt16LE(10), extensionPlan.length);
  let index = end.readUInt32LE(16);
  assert.equal(index + end.readUInt32LE(12), zip.length - 22);
  for (const name of extensionPlan) {
    assert.equal(zip.readUInt32LE(index), 0x02014b50);
    const length = zip.readUInt16LE(index + 28);
    assert.equal(zip.toString("utf8", index + 46, index + 46 + length), name);
    const offset = zip.readUInt32LE(index + 42);
    assert.equal(zip.readUInt32LE(offset), 0x04034b50);
    assert.equal(zip.readUInt16LE(offset + 8), 8);
    const start = offset + 30 + length;
    assert.equal(zip.toString("utf8", offset + 30, start), name);
    const bytes = inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(index + 20)));
    assert.equal(bytes.length, zip.readUInt32LE(index + 24));
    assert.equal(crc32(bytes), zip.readUInt32LE(index + 16));
    assert.ok(bytes.equals(readFileSync(new URL(`../extension/${name}`, import.meta.url))));
    index += length + 46;
  }
  assert.equal(index, zip.length - 22);
});

test("packaging ignores unlisted files and rejects an invalid Gecko identity", (context) => {
  const temp = isolatedTemp("firefox-xpi-");
  context.after(temp.cleanup);
  const extension = join(temp.directory, "extension");
  cpSync(new URL("../extension/", import.meta.url), extension, { recursive: true });
  writeFileSync(join(extension, "extra.txt"), "not bundled");
  assert.ok(buildXpi(extension).equals(buildXpi()));
  writeFileSync(join(extension, "manifest.json"), "{}");
  assert.throws(() => buildXpi(extension), /gecko.id/);
});
