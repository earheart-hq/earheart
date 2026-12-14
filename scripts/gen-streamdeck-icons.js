#!/usr/bin/env node
// Draws the Stream Deck plugin's images into streamdeck/<uuid>.sdPlugin/imgs:
// the plugin and category icons as PNGs (the store wants PNG for the plugin
// icon) from the app's own renderer (scripts/gen-icons.js), and the action
// icons and key images as SVG, which Stream Deck scales to every key size.
// Every image carries the Earheart mark (bin/mark.js, shared with the app icon renderer): the record keys are the mark, and every other key and icon puts
// its glyph inside the Earheart heart.
//
// Glyphs are Lucide icons (assets/lucide-LICENSE.txt). Run after changing a
// glyph or colour; the output is committed.

const fs = require("node:fs");
const path = require("node:path");
const { render } = require("./gen-icons");
const { mark, COLORS, GLYPH_BOX } = require("../streamdeck/dev.cleanunicorn.earheart.sdPlugin/bin/mark");

// Mist palette tokens from DESIGN.md: Bar Ink, Surface, Field Edge, Track,
// Primary Text and External Amber.
const KEY_BG_TOP = "#161b1d";
const KEY_BG_BOTTOM = "#090b0c";
const PLUGIN_BG = "#090b0c";
const KEY_HEART_OUTLINE = "#718287";
const KEY_GLYPH = "#f9fbfb";
const KEY_TRACK = "#262e31";
const AMBER = "#ea9941";

// The plugin's imgs folder, or another (the freshness test writes to a temp one).
const OUT = process.argv[2] || path.join(__dirname, "..", "streamdeck", "dev.cleanunicorn.earheart.sdPlugin", "imgs");
// Lucide paths, 24×24, stroked.
const GLYPHS = {
  pause: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
  discard: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  retry: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  command:
    '<path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72"/>' +
    '<path d="m14 7 3 3"/><path d="M5 6v4"/><path d="M19 14v4"/><path d="M10 2v2"/><path d="M7 8H3"/><path d="M21 16h-4"/><path d="M11 3H9"/>',
  correct:
    '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
  palette: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  // corner-down-left: the Return key's arrow.
  enter: '<path d="M20 4v7a4 4 0 0 1-4 4H4"/><path d="m9 10-5 5 5 5"/>',
  models:
    '<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/>' +
    '<path d="M15 2v2"/><path d="M15 20v2"/><path d="M2 15h2"/><path d="M2 9h2"/><path d="M20 15h2"/><path d="M20 9h2"/><path d="M9 2v2"/><path d="M9 20v2"/>',
  usage: '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
};

/**
 * A Lucide glyph (24-unit box) placed in the heart's glyph box of a mark of
 * `size` at (x, y).
 * @param {string} glyph
 * @param {{ x: number, y: number, size: number }} at
 * @param {string} color
 * @param {number} width stroke width in glyph units
 */
function glyphIn(glyph, at, color, width) {
  const box = GLYPH_BOX.size * (at.size / 100);
  const gx = at.x + GLYPH_BOX.x * (at.size / 100);
  const gy = at.y + GLYPH_BOX.y * (at.size / 100);
  return `<g transform="translate(${gx.toFixed(2)} ${gy.toFixed(2)}) scale(${(box / 24).toFixed(4)})" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round">${glyph}</g>`;
}

/**
 * An action-list icon: monochrome white on transparent, as the action list
 * wants. The record action is the whole mark; every other action is its glyph
 * inside the Earheart heart.
 * @param {string | null} glyph null for the full mark
 */
function actionIcon(glyph) {
  const at = { x: 0, y: 0, size: 20 };
  const m = mark({ ...at, color: COLORS.white, bars: !glyph });
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20">${m}` +
    `${glyph ? glyphIn(glyph, at, COLORS.white, 2.6) : ""}</svg>\n`
  );
}

/**
 * A key, 144 units square on the app's Mist dark background.
 * @param {string} body
 */
function key(body) {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">` +
    `<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${KEY_BG_TOP}"/><stop offset="1" stop-color="${KEY_BG_BOTTOM}"/></linearGradient></defs>` +
    `<rect width="144" height="144" fill="url(#bg)"/>${body}</svg>\n`
  );
}

/**
 * A command key: the action's glyph, in Primary Text, inside a neutral Mist
 * Earheart heart outline so coral stays reserved for the Record key.
 * @param {string} glyph
 */
function commandKey(glyph) {
  const at = { x: 8, y: 6, size: 128 };
  const m = mark({ ...at, color: KEY_HEART_OUTLINE, bars: false });
  return key(m + glyphIn(glyph, at, KEY_GLYPH, 2.4));
}

// The record keys: the whole mark. Recording turns it red with the tray's dot;
// working keeps it coral, quieter, inside an amber ring.
const FULL = { x: 10, y: 8, size: 124 };
function idleKey() {
  const m = mark(FULL);
  return key(m);
}
function recordingKey() {
  const m = mark({ ...FULL, color: COLORS.red });
  const dot = `<circle cx="112" cy="110" r="20" fill="${KEY_BG_BOTTOM}"/><circle cx="112" cy="110" r="14" fill="#ff2038"/>`;
  return key(m + dot);
}
function processingKey() {
  const m = mark({ x: 30, y: 28, size: 84 });
  const ring =
    `<circle cx="72" cy="70" r="58" fill="none" stroke="${KEY_TRACK}" stroke-width="7"/>` +
    // Three quarters of a ring, from the top, round-capped.
    `<path d="M 72 12 A 58 58 0 1 1 14 70" fill="none" stroke="${AMBER}" stroke-width="7" stroke-linecap="round"/>`;
  return key(ring + m);
}

/** @type {Record<string, string>} */
const FILES = {
  // Action list icons.
  "actions/record.svg": actionIcon(null),
  "actions/pause.svg": actionIcon(GLYPHS.pause),
  "actions/discard.svg": actionIcon(GLYPHS.discard),
  "actions/retry.svg": actionIcon(GLYPHS.retry),
  "actions/command.svg": actionIcon(GLYPHS.command),
  "actions/correct.svg": actionIcon(GLYPHS.correct),
  "actions/palette.svg": actionIcon(GLYPHS.palette),
  "actions/enter.svg": actionIcon(GLYPHS.enter),
  "actions/models.svg": actionIcon(GLYPHS.models),
  "actions/usage.svg": actionIcon(GLYPHS.usage),
  // Key images. The record keys swap between the three phase images.
  "keys/idle.svg": idleKey(),
  "keys/recording.svg": recordingKey(),
  "keys/processing.svg": processingKey(),
  "keys/pause.svg": commandKey(GLYPHS.pause),
  "keys/discard.svg": commandKey(GLYPHS.discard),
  "keys/retry.svg": commandKey(GLYPHS.retry),
  "keys/command.svg": commandKey(GLYPHS.command),
  "keys/correct.svg": commandKey(GLYPHS.correct),
  "keys/palette.svg": commandKey(GLYPHS.palette),
  "keys/enter.svg": commandKey(GLYPHS.enter),
  // Shown until the plugin draws the live picture (and if it never can).
  "keys/models.svg": commandKey(GLYPHS.models),
  "keys/usage.svg": commandKey(GLYPHS.usage),
};

function main() {
  for (const [name, svg] of Object.entries(FILES)) {
    const file = path.join(OUT, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, svg);
  }
  // The plugin icon (store and Stream Deck's plugin list) and the category
  // icon (monochrome white, as the action list expects).
  fs.writeFileSync(path.join(OUT, "plugin.png"), render(256, { bg: PLUGIN_BG }));
  fs.writeFileSync(path.join(OUT, "plugin@2x.png"), render(512, { bg: PLUGIN_BG }));
  fs.writeFileSync(path.join(OUT, "category.png"), render(28, { color: COLORS.white }));
  fs.writeFileSync(path.join(OUT, "category@2x.png"), render(56, { color: COLORS.white }));
  // The glyphs are Lucide's: their licence travels with the plugin.
  fs.copyFileSync(path.join(__dirname, "..", "assets", "lucide-LICENSE.txt"), path.join(OUT, "lucide-LICENSE.txt"));
  console.log(`Stream Deck images written to ${path.relative(process.cwd(), OUT)}`);
}

main();
