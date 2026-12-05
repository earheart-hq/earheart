// The Earheart mark as SVG, traced from the same geometry scripts/gen-icons.js
// renders the app icon with: the heart curve (x² + y² − 1)³ − x²y³ = 0 drawn as
// a thick outline band with a faint tinted interior, and five rounded waveform
// bars. Every key picture is built on it (render.js, and the static images
// scripts/gen-streamdeck-icons.js writes), so the keys carry the app's own
// heart rather than a look-alike.
//
// Coordinates are a 100-unit box, the icon's full canvas; place the mark with
// `<g transform="translate(x y) scale(size / 100)">`.

/** The app's palettes: [bottom, top] of the vertical gradient (gen-icons.js). */
const PALETTES = Object.freeze({
  coral: ["#ff2f53", "#ff8ca3"],
  red: ["#e60e33", "#ff5a63"],
  teal: ["#2f9ea9", "#8fe3ea"],
  white: ["#ffffff", "#ffffff"],
  dim: ["#4a4456", "#6a6378"],
});

// gen-icons.js: the heart is scaled by 0.62 and nudged down 0.06 in the
// [-1, 1] canvas; the inner edge of the band is the heart at 0.78 of that.
const HEART_SCALE = 0.62;
const HEART_SHIFT = -0.06;
const INNER = 0.78;
const WAVE_BARS = [
  { cx: -0.5, h: 0.09 },
  { cx: -0.25, h: 0.26 },
  { cx: 0.0, h: 0.44 },
  { cx: 0.25, h: 0.26 },
  { cx: 0.5, h: 0.09 },
];
const BAR_RADIUS = 0.075;
const WAVE_SHIFT = -0.02;

/** @param {number} x @param {number} y */
const heart = (x, y) => (x * x + y * y - 1) ** 3 - x * x * y * y * y;

/** [-1, 1] canvas (y up) → the 100-unit box (y down). */
/** @param {number} nx @param {number} ny */
const toBox = (nx, ny) => [((nx + 1) / 2) * 100, ((1 - ny) / 2) * 100];

/**
 * The heart's outline as a closed path, scaled by `k` in heart space. Each
 * point is found along a ray from the centre, which lies inside the curve.
 * @param {number} k
 */
function heartPath(k) {
  const steps = 180;
  const points = [];
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * 2 * Math.PI;
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    let lo = 0;
    let hi = 2;
    for (let j = 0; j < 40; j++) {
      const mid = (lo + hi) / 2;
      if (heart(dx * mid, dy * mid) <= 0) lo = mid;
      else hi = mid;
    }
    const [x, y] = toBox(dx * lo * k * HEART_SCALE, dy * lo * k * HEART_SCALE + HEART_SHIFT);
    points.push(`${x.toFixed(2)} ${y.toFixed(2)}`);
  }
  return `M ${points.join(" L ")} Z`;
}

const OUTER = heartPath(1);
const INNER_PATH = heartPath(INNER);

/** The waveform bars as rounded rects. */
const BARS = WAVE_BARS.map(({ cx, h }) => {
  const [x, top] = toBox(cx - BAR_RADIUS, WAVE_SHIFT + h + BAR_RADIUS);
  const w = BAR_RADIUS * 100;
  const height = (h + BAR_RADIUS) * 100;
  const r = (BAR_RADIUS * 50).toFixed(2);
  return `<rect x="${x.toFixed(2)}" y="${top.toFixed(2)}" width="${w.toFixed(2)}" height="${height.toFixed(2)}" rx="${r}" ry="${r}"/>`;
}).join("");

/**
 * The gradient the mark is painted with. userSpaceOnUse in the mark's own box,
 * so the band and the bars share one sweep, as in the icon (bottom colour at
 * the bottom of the canvas, 90% of the way to the top colour at the top).
 * @param {string} id
 * @param {readonly string[]} palette [bottom, top]
 */
function gradient(id, [bottom, top]) {
  return (
    `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="0" y1="100" x2="0" y2="0">` +
    `<stop offset="0" stop-color="${bottom}"/><stop offset="1" stop-color="${mix(bottom, top, 0.9)}"/></linearGradient>`
  );
}

/**
 * @param {string} a #rrggbb
 * @param {string} b #rrggbb
 * @param {number} t
 */
function mix(a, b, t) {
  const pa = [1, 3, 5].map((i) => Number.parseInt(a.slice(i, i + 2), 16));
  const pb = [1, 3, 5].map((i) => Number.parseInt(b.slice(i, i + 2), 16));
  return `#${pa
    .map((v, i) =>
      Math.round(v + (pb[i] - v) * t)
        .toString(16)
        .padStart(2, "0")
    )
    .join("")}`;
}

/**
 * The mark, placed at (x, y) with the given size. `bars: false` leaves the
 * heart empty for a glyph to sit in (see GLYPH_BOX). The caller puts the
 * returned `defs` inside its <defs>.
 * @param {{ x: number, y: number, size: number, palette?: readonly string[], id: string, bars?: boolean, tint?: number }} o
 */
function mark({ x, y, size, palette = PALETTES.coral, id, bars = true, tint = 0.16 }) {
  const fill = `url(#${id})`;
  const body =
    `<path d="${INNER_PATH}" fill="${fill}" fill-opacity="${tint}"/>` +
    `<path d="${OUTER} ${INNER_PATH}" fill="${fill}" fill-rule="evenodd"/>` +
    (bars ? `<g fill="${fill}">${BARS}</g>` : "");
  return {
    defs: gradient(id, palette),
    svg: `<g transform="translate(${x} ${y}) scale(${(size / 100).toFixed(4)})">${body}</g>`,
  };
}

// Where a glyph sits inside an empty heart, in the mark's 100-unit box: the
// widest part of the inner heart, a little above its middle.
const GLYPH_BOX = Object.freeze({ x: 33, y: 27, size: 34 });

module.exports = { mark, PALETTES, GLYPH_BOX, OUTER, INNER_PATH };
