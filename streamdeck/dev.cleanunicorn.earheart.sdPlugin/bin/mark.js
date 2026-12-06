// Shared artwork for the app, tray and Stream Deck, in a 100 × 100 box.
// The lobes are semicircles joined to the point by 45-degree tangents.
const COLORS = Object.freeze({
  coral: "#fb4d5c",
  red: "#e52f47",
  teal: "#58c3cf",
  white: "#ffffff",
  dim: "#655e72",
});

const radius = 15 * Math.SQRT2;
const OUTER = `M50 30l-4-4a${radius} ${radius} 0 0 0-30 30l34 34 34-34a${radius} ${radius} 0 0 0-30-30Z`;
const BAR_RADIUS = 4.7;
const BARS = [
  { x: 34.375, top: 39, bottom: 56 },
  { x: 50, top: 36, bottom: 68 },
  { x: 65.625, top: 38, bottom: 59 },
];

// The same outline as OUTER for the dependency-free PNG renderer.
/** @param {number} x @param {number} y */
function inHeart(x, y) {
  const dx = Math.abs(x - 50);
  const inLobe = (dx - 19) ** 2 + (y - 41) ** 2 <= radius ** 2;
  return inLobe || (y >= Math.max(30 - dx, 22 + dx) && y <= 90 - dx);
}

/** @param {number} x @param {number} y */
function inWave(x, y) {
  return BARS.some((bar) => {
    const dy = Math.max(bar.top + BAR_RADIUS - y, y - bar.bottom + BAR_RADIUS, 0);
    return (x - bar.x) ** 2 + dy ** 2 <= BAR_RADIUS ** 2;
  });
}

const slots = BARS.map(({ x, top, bottom }) => {
  const r = BAR_RADIUS;
  return `M${x - r} ${top + r}a${r} ${r} 0 0 1 ${2 * r} 0V${bottom - r}a${r} ${r} 0 0 1 ${-2 * r} 0Z`;
}).join("");

/** @param {{ x: number, y: number, size: number, color?: string, bars?: boolean }} options */
function mark({ x, y, size, color = COLORS.coral, bars = true }) {
  // Action glyphs occupy the open centre of an outlined version of the heart.
  const path = bars
    ? `<path fill="${color}" fill-rule="evenodd" d="${OUTER}${slots}"/>`
    : `<path fill="none" stroke="${color}" stroke-width="7" stroke-linejoin="round" d="${OUTER}"/>`;
  return `<g transform="translate(${x} ${y}) scale(${size / 100})">${path}</g>`;
}

const GLYPH_BOX = Object.freeze({ x: 30, y: 29, size: 40 });

module.exports = { mark, COLORS, GLYPH_BOX, OUTER, inHeart, inWave };
