import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { EXTENSION_ID, VERSION } from "../extension/shared.mjs";
import { extensionPlan } from "../install-checks.mjs";
import { crc32 } from "./crc32.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
export function buildXpi(source = join(root, "extension")) {
  const files = [], directory = [];
  let offset = 0;
  for (const entry of extensionPlan) {
    const path = join(source, entry);
    if (!lstatSync(path).isFile()) throw new Error(`Not a regular extension file: ${entry}`);
    const bytes = readFileSync(path);
    if (entry === "manifest.json") {
      const manifest = JSON.parse(bytes.toString("utf8"));
      if (manifest.browser_specific_settings?.gecko?.id !== EXTENSION_ID || manifest.version !== VERSION || manifest.manifest_version !== 3) {
        throw new Error("Invalid FirefoxHelm MV3 manifest, gecko.id or version");
      }
    }
    const name = Buffer.from(entry, "utf8");
    const compressed = deflateRawSync(bytes, { level: 9 });
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    files.push(local, name, compressed);
    directory.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(extensionPlan.length, 8);
  end.writeUInt16LE(extensionPlan.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, index, end]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = join(root, "dist", `firefox-helm-v${VERSION}.xpi`);
  const archive = buildXpi();
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, archive);
  console.log(`${output}: ${extensionPlan.length} entries, ${archive.length} bytes (unsigned)`);
}
