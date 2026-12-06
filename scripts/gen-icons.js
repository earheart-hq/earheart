#!/usr/bin/env node
// Render the flat Earheart mark as antialiased PNGs and Windows tray icons.
const { COLORS, inHeart, inWave } = require("../streamdeck/dev.cleanunicorn.earheart.sdPlugin/bin/mark");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

/* ---------- minimal PNG encoder ---------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  // Raw scanlines, filter byte 0 per row.
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    rgba.copy(raw, y * (1 + width * 4) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const BG = "#16121f";
const RECORDING_DOT = "#ff2038";

function rgb(hex) {
  return [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
}

function render(size, { color = COLORS.coral, bg, dot = false } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const ink = rgb(color);
  const tile = bg && rgb(bg);
  const badge = rgb(RECORDING_DOT);
  // The heart spans y=20..90 in the mark box. Centre those visible bounds
  // on the app tile and leave a little room around the lobes.
  const scale = tile ? 0.9 : 1;
  const centerY = tile ? 55 : 50;
  const grid = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let red = 0;
      let green = 0;
      let blue = 0;
      let opaque = 0;
      for (let sy = 0; sy < grid; sy++) {
        for (let sx = 0; sx < grid; sx++) {
          const x = ((px + (sx + 0.5) / grid) * 100) / size;
          const y = ((py + (sy + 0.5) / grid) * 100) / size;
          const markX = (x - 50) / scale + 50;
          const markY = (y - 50) / scale + centerY;
          let sample;
          const badgeDistance = dot ? (x - 79) ** 2 + (y - 79) ** 2 : Infinity;
          if (badgeDistance <= 15 ** 2) sample = badge;
          else if (badgeDistance <= 21 ** 2) continue;
          else if (inHeart(markX, markY) && !inWave(markX, markY)) sample = ink;
          else if (tile) {
            // Rounded tile, with an 18-unit corner radius.
            const dx = Math.max(Math.abs(x - 50) - 32, 0);
            const dy = Math.max(Math.abs(y - 50) - 32, 0);
            if (dx * dx + dy * dy <= 18 ** 2) sample = tile;
          }
          if (sample) {
            red += sample[0];
            green += sample[1];
            blue += sample[2];
            opaque++;
          }
        }
      }
      if (!opaque) continue;
      const i = (py * size + px) * 4;
      rgba[i] = Math.round(red / opaque);
      rgba[i + 1] = Math.round(green / opaque);
      rgba[i + 2] = Math.round(blue / opaque);
      rgba[i + 3] = Math.round((255 * opaque) / (grid * grid));
    }
  }
  return encodePng(size, size, rgba);
}

// Windows uses a multi-resolution ICO of the same artwork. Render each size
// directly so the small waveform is not blurred by downscaling a larger PNG.
function encodeIco(opts) {
  const sizes = [16, 20, 24, 32, 40, 48, 64];
  const images = sizes.map((size) => render(size, opts));
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(1, 2); // ICO (not cursor)
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  images.forEach((png, i) => {
    const entry = 6 + i * 16;
    header[entry] = header[entry + 1] = sizes[i];
    header.writeUInt16LE(1, entry + 4); // planes
    header.writeUInt16LE(32, entry + 6); // RGBA
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images]);
}

function main() {
  const out = path.join(__dirname, "..", "assets");
  fs.mkdirSync(out, { recursive: true });

  fs.writeFileSync(path.join(out, "icon.png"), render(512, { bg: BG }));
  fs.writeFileSync(path.join(out, "tray.png"), render(32, {}));
  fs.writeFileSync(path.join(out, "tray-recording.png"), render(32, { color: COLORS.red, dot: true }));
  // macOS tray works best with a 2x variant.
  fs.writeFileSync(path.join(out, "tray@2x.png"), render(64, {}));
  fs.writeFileSync(path.join(out, "tray-recording@2x.png"), render(64, { color: COLORS.red, dot: true }));
  fs.writeFileSync(path.join(out, "tray.ico"), encodeIco({}));
  fs.writeFileSync(path.join(out, "tray-recording.ico"), encodeIco({ color: COLORS.red, dot: true }));

  console.log("Icons written to assets/");
}

// scripts/gen-streamdeck-icons.js draws the plugin's icons with the same mark.
module.exports = { render, BG };

if (require.main === module) main();
