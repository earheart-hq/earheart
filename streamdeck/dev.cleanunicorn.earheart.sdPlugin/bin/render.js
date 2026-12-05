// The Models and Usage keys, drawn as SVG from the status Earheart publishes
// (status.js). Pure: a status and the time in, markup out, so the tests and
// scripts/streamdeck-preview.js can render every state.
//
// Stream Deck's SVG support isn't documented beyond "SVG is recommended", so
// this keeps to the basics: rect, circle, path, text and linear gradients. No
// filters, masks, clip paths, <style> or emoji. Colours follow DESIGN.md: the
// app's coral voice colour, the Models section's teal, the chart orange.

const { mark, PALETTES } = require("./mark");

const SIZE = 144;
const FONT = "Segoe UI, -apple-system, Helvetica Neue, Helvetica, Arial, sans-serif";

const C = Object.freeze({
  bgTop: "#1d1828",
  bgBottom: "#100e16",
  text: "#f9fbfb",
  dim: "#9ca8ab",
  faint: "#5b5566",
  track: "#2b2636",
  coral: "#fb4d5c",
  coralSoft: "#ff8ca3",
  teal: "#48b7c2",
  tealSoft: "#8fe3ea",
  amber: "#ffb547",
  orange: "#ff6900",
  bar: "#3a3347",
});

// The Usage key's views, in press order.
const USAGE_VIEWS = Object.freeze(["today", "total", "streak", "saved"]);

/** @param {string} s */
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * @param {number} x
 * @param {number} y
 * @param {string | number} value
 * @param {{ size?: number, color?: string, weight?: number, anchor?: string, spacing?: number }} [o]
 */
function text(x, y, value, { size = 12, color = C.text, weight = 600, anchor = "middle", spacing = 0 } = {}) {
  const ls = spacing ? ` letter-spacing="${spacing}"` : "";
  return `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${color}" text-anchor="${anchor}"${ls}>${esc(String(value))}</text>`;
}

/**
 * @param {string} body
 * @param {string} [defs] more gradients (a mark's)
 */
function frame(body, defs = "") {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">` +
    "<defs>" +
    `<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${C.bgTop}"/><stop offset="1" stop-color="${C.bgBottom}"/></linearGradient>` +
    `<linearGradient id="warm" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${C.amber}"/><stop offset="1" stop-color="${C.coral}"/></linearGradient>` +
    `<linearGradient id="cool" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${C.tealSoft}"/><stop offset="1" stop-color="${C.teal}"/></linearGradient>` +
    `<linearGradient id="level" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="${C.teal}"/><stop offset="1" stop-color="${C.tealSoft}"/></linearGradient>` +
    `<linearGradient id="flame" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="${C.coral}"/><stop offset="1" stop-color="${C.amber}"/></linearGradient>` +
    `${defs}</defs>` +
    `<rect width="${SIZE}" height="${SIZE}" fill="url(#bg)"/>` +
    `${body}</svg>`
  );
}

/* ---------- formatting ---------- */

/** 1,284 · 12.3k · 1.2M */
/** @param {number} n */
function compact(n) {
  const v = Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  if (v < 10000) return v.toLocaleString("en-US");
  if (v < 1e6) return `${trim(v / 1000)}k`;
  return `${trim(v / 1e6)}M`;
}
/** @param {number} x */
const trim = (x) => (x >= 100 ? String(Math.round(x)) : x.toFixed(1).replace(/\.0$/, ""));

/** 45 s · 12 min · 2h 41m · 3h */
/** @param {number} ms */
function duration(ms) {
  const sec = Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : 0;
  if (sec < 60) return `${sec} s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** The time left as 4:05 or 1:02:09. */
/** @param {number} ms */
function countdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** A font size that keeps `value` inside `width` (bold digits ≈ 0.6 em). */
/**
 * @param {string} value
 * @param {number} max
 * @param {number} width
 */
function fit(value, max, width) {
  return Math.max(14, Math.min(max, Math.floor(width / (0.6 * Math.max(1, value.length)))));
}

/* ---------- shapes ---------- */

/**
 * A ring filled clockwise from the top by `fraction` (0..1).
 * @param {number} cx
 * @param {number} cy
 * @param {number} r
 * @param {number} fraction
 * @param {string} stroke
 * @param {number} width
 */
function arc(cx, cy, r, fraction, stroke, width) {
  const f = Math.min(1, Math.max(0, fraction));
  if (f <= 0.001) return "";
  if (f >= 0.999) {
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${stroke}" stroke-width="${width}"/>`;
  }
  const a = f * 2 * Math.PI - Math.PI / 2;
  const x = (cx + r * Math.cos(a)).toFixed(2);
  const y = (cy + r * Math.sin(a)).toFixed(2);
  const large = f > 0.5 ? 1 : 0;
  return `<path d="M ${cx} ${cy - r} A ${r} ${r} 0 ${large} 1 ${x} ${y}" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round"/>`;
}

/**
 * A model's level: a tall bar beside the ring, full and glowing teal when the
 * model is in memory, an empty track when not. Its name sits under it, or
 * Cloud / Off when a remote service does that job or cleanup is off.
 * @param {"left" | "right"} side
 * @param {string} label
 * @param {{ engine: string, loaded: boolean } | null} model
 */
function level(side, label, model) {
  const { top, bottom, w } = BAR;
  const x = side === "left" ? 6 : SIZE - 6 - w;
  const h = bottom - top;
  const lit = Boolean(model?.loaded);
  const local = !model || model.engine === "builtin";
  let bar = `<rect x="${x}" y="${top}" width="${w}" height="${h}" rx="${w / 2}" fill="${C.track}"/>`;
  if (lit) {
    bar +=
      `<rect x="${x - 3}" y="${top - 3}" width="${w + 6}" height="${h + 6}" rx="${w / 2 + 3}" fill="${C.teal}" fill-opacity="0.22"/>` +
      `<rect x="${x}" y="${top}" width="${w}" height="${h}" rx="${w / 2}" fill="url(#level)"/>`;
  } else if (!local) {
    // Not ours to load: a dashed outline, not an empty slot.
    bar = `<rect x="${x + 1}" y="${top + 1}" width="${w - 2}" height="${h - 2}" rx="${w / 2 - 1}" fill="none" stroke="${C.faint}" stroke-width="2" stroke-dasharray="4 5"/>`;
  }
  const name = local ? label : model.engine === "remote" ? "Cloud" : "Off";
  const anchor = side === "left" ? "start" : "end";
  const tx = side === "left" ? 3 : SIZE - 3;
  return bar + text(tx, 136, name, { size: 14, color: lit ? C.text : C.dim, weight: 700, anchor });
}

// The model bars' place: the full height beside the ring, names below.
const BAR = { top: 12, bottom: 114, w: 12 };

/** @param {import("./status").Models | null} m */
const modelBars = (m) => level("left", "Speech", m?.stt ?? null) + level("right", "Clean", m?.cleanup ?? null);

// The bottom line on a live key when Earheart is too old to report.
const UPDATE = text(72, 130, "Update Earheart", { size: 14, color: C.amber, weight: 700 });

/* ---------- Models ---------- */

const RING = { cx: 72, cy: 62, r: 40, w: 9 };

/**
 * @param {import("./status").Status} status
 * @param {number} now ms since the epoch
 */
function renderModels(status, now) {
  const { cx, cy, r, w } = RING;
  const track = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${C.track}" stroke-width="${w}"/>`;
  // The Earheart mark: filling the ring when the picture is about the
  // models' state, small at the top of the ring when the ring holds text.
  /** @param {readonly string[]} palette @param {number} [tint] */
  const inRing = (palette, tint) => mark({ x: cx - 30, y: cy - 31, size: 60, palette, id: "mk", tint });
  const badge = mark({ x: cx - 12, y: cy - 34, size: 24, id: "mk" });
  /**
   * @param {string} body
   * @param {{ defs: string, svg: string }} m the mark
   */
  const withMark = (body, m) => frame(body + m.svg, m.defs);

  // Running, but too old to say what's loaded.
  if (status.silent) return withMark(track + UPDATE, inRing(PALETTES.dim, 0.1));
  if (!status.running)
    return withMark(track + text(cx, cy + 16, "Off", { size: 24, color: C.faint }) + modelBars(null), badge);
  const m = status.models;
  // An Earheart that doesn't publish models yet.
  if (!m) return withMark(track + text(cx, cy + 16, "—", { size: 26, color: C.dim }) + modelBars(null), badge);
  const anyLoaded = m.stt.loaded || m.cleanup.loaded;
  const anyLocal = m.stt.engine === "builtin" || m.cleanup.engine === "builtin";
  if (anyLoaded && m.unloadAt !== null && m.idleUnloadMinutes > 0) {
    // Counting down to the idle unload: the ring drains as time runs out.
    const left = Math.max(0, m.unloadAt - now);
    const value = countdown(left);
    const ring = arc(cx, cy, r, left / (m.idleUnloadMinutes * 60000), "url(#warm)", w);
    return withMark(
      track + ring + text(cx, cy + 16, value, { size: fit(value, 28, 62), weight: 700 }) + modelBars(m),
      badge
    );
  }
  if (anyLoaded) {
    // Loaded and staying. Dictating: the heart in the recording red. Never
    // unloading: ∞. Otherwise loaded and waiting: the heart lit teal.
    const ring = arc(cx, cy, r, 1, "url(#cool)", w);
    if (status.phase !== "idle") return withMark(track + ring + modelBars(m), inRing(PALETTES.red));
    if (m.idleUnloadMinutes === 0) {
      return withMark(
        track + ring + text(cx, cy + 22, "∞", { size: 36, weight: 600, color: C.tealSoft }) + modelBars(m),
        badge
      );
    }
    return withMark(track + ring + modelBars(m), inRing(PALETTES.teal));
  }
  // Unloaded: the heart, asleep; the models load again on the next dictation.
  if (anyLocal) return withMark(track + modelBars(m), inRing(PALETTES.dim, 0.1));
  return withMark(track + text(cx, cy + 14, "Cloud", { size: 18, weight: 700, color: C.dim }) + modelBars(m), badge);
}

/* ---------- Usage ---------- */

/**
 * The 7-day bars along the bottom, oldest on the left, today in coral.
 * @param {{ words: number }[]} week newest first
 */
function bars(week) {
  const days = week.slice(0, 7).reverse();
  while (days.length < 7) days.unshift({ words: 0 });
  const max = Math.max(1, ...days.map((d) => d.words));
  const w = 12;
  const gap = 5;
  const left = (SIZE - (7 * w + 6 * gap)) / 2;
  const base = 132;
  const tall = 24;
  return days
    .map((d, i) => {
      const h = d.words > 0 ? Math.max(3, Math.round((d.words / max) * tall)) : 2;
      const today = i === 6;
      const fill = today ? "url(#warm)" : C.bar;
      return `<rect x="${left + i * (w + gap)}" y="${base - h}" width="${w}" height="${h}" rx="2.5" fill="${fill}"/>`;
    })
    .join("");
}

/** Dots at the top showing which view this is. */
/** @param {number} index */
function pager(index) {
  return USAGE_VIEWS.map(
    (_v, i) => `<circle cx="${60 + i * 8}" cy="37" r="2.5" fill="${i === index ? C.coralSoft : C.track}"/>`
  ).join("");
}

// Lucide "flame", in a 24-unit box.
const FLAME =
  "M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z";

/**
 * @param {import("./status").Status} status
 * @param {string} view one of USAGE_VIEWS
 */
function renderUsage(status, view) {
  const index = Math.max(0, USAGE_VIEWS.indexOf(view));
  const which = USAGE_VIEWS[index];
  /** @type {Record<string, string>} */
  const titles = { today: "TODAY", total: "ALL TIME", streak: "STREAK", saved: "TIME SAVED" };
  // The title with the Earheart mark before it, centred together.
  const title = titles[which];
  const titleWidth = title.length * 15 * 0.66 + (title.length - 1) * 1.2;
  const markBox = 28;
  const markWidth = markBox * 0.62;
  const start = 72 - (markWidth + 5 + titleWidth) / 2;
  const badge = mark({ x: start - markBox * 0.19, y: 2, size: markBox, id: "mk" });
  const head =
    badge.svg +
    text(start + markWidth + 5, 24, title, { size: 15, color: C.dim, weight: 700, spacing: 1.2, anchor: "start" }) +
    pager(index);
  /** @param {string} body */
  const frameU = (body) => frame(body, badge.defs);
  if (status.silent) {
    const heart = mark({ x: 42, y: 36, size: 60, palette: PALETTES.dim, id: "mk2", tint: 0.1 });
    return frame(head + heart.svg + UPDATE, badge.defs + heart.defs);
  }
  if (!status.running) return frameU(head + text(72, 90, "Off", { size: 28, color: C.faint }));
  const u = status.usage;
  if (!u) {
    return frameU(
      head +
        text(72, 86, "Stats off", { size: 21, color: C.dim }) +
        text(72, 112, "in Settings", { size: 15, color: C.faint })
    );
  }
  /**
   * The big number with its caption under it.
   * @param {string} value
   * @param {string} caption
   * @param {string} [color]
   */
  const big = (value, caption, color = C.text) =>
    text(72, 86, value, { size: fit(value, 44, 132), weight: 700, color }) +
    text(72, 107, caption, { size: 15, color: C.dim });
  /**
   * @param {string} value
   * @param {string} [color]
   */
  const foot = (value, color = C.dim) => (value ? text(72, 133, value, { size: 15, color }) : "");

  if (which === "today") {
    const caption = u.today.speechMs > 0 ? `words · ${duration(u.today.speechMs)}` : "words";
    // The week's bars sit where the foot line goes on the other views.
    return frameU(
      head +
        text(72, 78, compact(u.today.words), { size: fit(compact(u.today.words), 44, 132), weight: 700 }) +
        text(72, 99, caption, { size: 15, color: C.dim }) +
        bars(u.week)
    );
  }
  if (which === "total") {
    return frameU(
      head +
        big(compact(u.totals.words), `words · ${duration(u.totals.speechMs)}`) +
        foot(`${compact(u.totals.takes)} takes`)
    );
  }
  if (which === "streak") {
    const n = u.streak.current;
    if (n === 0) {
      return frameU(
        head +
          `<g transform="translate(54 44) scale(1.5)"><path d="${FLAME}" fill="none" stroke="${C.faint}" stroke-width="1.6" stroke-linejoin="round"/></g>` +
          text(72, 102, "Start today", { size: 17, color: C.dim }) +
          foot(u.streak.longest ? `best ${u.streak.longest}` : "", C.faint)
      );
    }
    const best = n >= u.streak.longest;
    return frameU(
      head +
        `<g transform="translate(14 46) scale(1.75)"><path d="${FLAME}" fill="url(#flame)"/></g>` +
        text(94, 88, String(n), { size: fit(String(n), 46, 74), weight: 700 }) +
        text(94, 108, n === 1 ? "day" : "days", { size: 15, color: C.dim }) +
        foot(best ? "your best!" : `best ${u.streak.longest}`, best ? C.amber : C.dim)
    );
  }
  // saved
  if (u.timeSavedMs === null)
    return frameU(head + text(72, 92, "—", { size: 34, color: C.dim }) + foot("dictate first", C.faint));
  return frameU(
    head + big(duration(u.timeSavedMs), "vs typing", C.coralSoft) + foot(u.avgWpm ? `${u.avgWpm} wpm` : "")
  );
}

module.exports = { renderModels, renderUsage, USAGE_VIEWS, compact, duration, countdown, SIZE };
