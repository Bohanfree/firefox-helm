import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { crc32 } from "./crc32.mjs";

function chunk(name, data) {
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length);
  result.write(name, 4, "ascii");
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

function sample(horizontal, vertical) {
  const radius = Math.hypot(horizontal, vertical);
  if (radius > 0.99) return null;
  const angle = Math.atan2(vertical, horizontal);
  const spoke = Math.abs(Math.sin(4 * angle)) * radius;
  if (radius < 0.095) return [255, 243, 205];
  if (radius < 0.225 || (radius > 0.50 && radius < 0.66) || (radius < 0.86 && spoke < 0.23)) {
    return [255, 148 - 85 * vertical, 64 + 20 * vertical];
  }
  return [51 + 22 * vertical, 32, 107 + 30 * horizontal];
}

function icon(size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header.set([8, 6], 8);
  const pixels = Buffer.alloc((4 * size + 1) * size);
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const channels = [0, 0, 0];
      let count = 0;
      for (let index = 0; index < 64; index++) {
        const color = sample((column + (index % 8 + 0.5) / 8) * 2 / size - 1, (row + (Math.floor(index / 8) + 0.5) / 8) * 2 / size - 1);
        if (!color) continue;
        count++;
        color.forEach((value, channel) => { channels[channel] += value; });
      }
      if (count) pixels.set([...channels.map((value) => Math.round(value / count)), Math.round(count * 255 / 64)], row * (size * 4 + 1) + column * 4 + 1);
    }
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

const directory = new URL("../extension/icons/", import.meta.url);
mkdirSync(directory, { recursive: true });
for (const size of [16, 48, 128]) writeFileSync(new URL(`icon-${size}.png`, directory), icon(size));
