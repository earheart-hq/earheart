// The Models and Usage key pictures (streamdeck/.../bin/render.js): what each
// state says, and that every picture stays readable and plain enough for
// Stream Deck's SVG renderer.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const R = require(path.join(__dirname, "..", "streamdeck", "dev.cleanunicorn.earheart.sdPlugin", "bin", "render"));
const { OUTER, PALETTES } = require(
  path.join(__dirname, "..", "streamdeck", "dev.cleanunicorn.earheart.sdPlugin", "bin", "mark")
);
const { NOT_RUNNING } = require(
  path.join(__dirname, "..", "streamdeck", "dev.cleanunicorn.earheart.sdPlugin", "bin", "status")
);

const NOW = 1_000_000_000;
const L = { engine: "builtin", loaded: true };
const U = { engine: "builtin", loaded: false };
const run = (extra) => ({ running: true, phase: "idle", version: "1", models: null, usage: null, ...extra });
const models = (extra) => ({ stt: L, cleanup: L, unloadAt: null, idleUnloadMinutes: 5, ...extra });
const USAGE = {
  today: { takes: 9, words: 1284, speechMs: 540_000 },
  week: [1284, 840, 0, 2310, 1520, 300, 960].map((w, i) => ({ date: `d${i}`, takes: 1, words: w, speechMs: w * 450 })),
  totals: { takes: 412, words: 48_210, speechMs: 21_960_000 },
  streak: { current: 5, longest: 12 },
  avgWpm: 131,
  timeSavedMs: 51_480_000,
};

/** The visible strings in a picture. */
const texts = (svg) => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);

/** Every state each key can show, for the checks that apply to all. */
function everyPicture() {
  const list = [
    R.renderModels(NOT_RUNNING, NOW),
    R.renderModels(run({}), NOW),
    R.renderModels(run({ models: models({ unloadAt: NOW + 272_000 }) }), NOW),
    R.renderModels(run({ models: models({ unloadAt: NOW - 5 }) }), NOW),
    R.renderModels(run({ phase: "recording", models: models() }), NOW),
    R.renderModels(run({ models: models({ idleUnloadMinutes: 0 }) }), NOW),
    R.renderModels(run({ models: models({ stt: U, cleanup: U }) }), NOW),
    R.renderModels(
      run({ models: models({ stt: { engine: "remote", loaded: false }, cleanup: { engine: "off", loaded: false } }) }),
      NOW
    ),
  ];
  for (const view of R.USAGE_VIEWS) {
    list.push(
      R.renderUsage(NOT_RUNNING, view),
      R.renderUsage(run({}), view),
      R.renderUsage(run({ usage: USAGE }), view)
    );
  }
  return list;
}

test("number formats: compact counts, short durations, a clock countdown", () => {
  assert.equal(R.compact(0), "0");
  assert.equal(R.compact(1284), "1,284");
  assert.equal(R.compact(48_210), "48.2k");
  assert.equal(R.compact(120_000), "120k");
  assert.equal(R.compact(2_300_000), "2.3M");
  assert.equal(R.compact(-3), "0");
  assert.equal(R.duration(45_000), "45 s");
  assert.equal(R.duration(540_000), "9 min");
  assert.equal(R.duration(21_960_000), "6h 6m");
  assert.equal(R.duration(7_200_000), "2h");
  assert.equal(R.countdown(272_000), "4:32");
  assert.equal(R.countdown(3_729_000), "1:02:09");
  assert.equal(R.countdown(-1), "0:00");
});

test("Models: a countdown while loaded models wait to unload", () => {
  const svg = R.renderModels(run({ models: models({ unloadAt: NOW + 272_000 }) }), NOW);
  assert.deepEqual(texts(svg), ["4:32", "Speech", "Clean"]);
  // The ring drains: a partial arc, not a full circle.
  assert.match(svg, /<path d="M 72 16 A 40 40 0 [01] 1 /);
});

test("Models: the countdown never goes below zero", () => {
  assert.equal(texts(R.renderModels(run({ models: models({ unloadAt: NOW - 9000 }) }), NOW))[0], "0:00");
});

test("Models: in use, ready, kept loaded, unloaded, cloud and off", () => {
  // Dictating: the Earheart heart in the recording red, inside a full ring.
  const inUse = R.renderModels(run({ phase: "processing", models: models() }), NOW);
  assert.deepEqual(texts(inUse), ["Speech", "Clean"]);
  assert.match(inUse, new RegExp(`stop-color="${PALETTES.red[0]}"`));
  // Loaded and waiting: the heart lit teal.
  const ready = R.renderModels(run({ models: models() }), NOW);
  assert.deepEqual(texts(ready), ["Speech", "Clean"]);
  assert.match(ready, new RegExp(`stop-color="${PALETTES.teal[0]}"`));
  assert.equal(texts(R.renderModels(run({ models: models({ idleUnloadMinutes: 0 }) }), NOW))[0], "∞");
  // Unloaded: the heart dimmed, both lamps empty, no ring.
  const asleep = R.renderModels(run({ models: models({ stt: U, cleanup: U, unloadAt: NOW + 1 }) }), NOW);
  assert.deepEqual(texts(asleep), ["Speech", "Clean"]);
  assert.match(asleep, new RegExp(`stop-color="${PALETTES.dim[0]}"`));
  assert.doesNotMatch(asleep, /url\(#(warm|cool)\)" stroke-width/);
  const cloud = R.renderModels(
    run({ models: models({ stt: { engine: "remote", loaded: false }, cleanup: { engine: "off", loaded: false } }) }),
    NOW
  );
  assert.deepEqual(texts(cloud), ["Cloud", "Cloud", "Off"]);
  assert.equal(texts(R.renderModels(NOT_RUNNING, NOW))[0], "Off");
  assert.equal(texts(R.renderModels(run({}), NOW))[0], "—", "an Earheart that publishes no models");
});

test("every live picture carries the Earheart mark", () => {
  for (const svg of everyPicture()) assert.ok(svg.includes(OUTER), svg.slice(0, 200));
});

test("the mark traces the app icon's heart curve (scripts/gen-icons.js)", () => {
  // Each outline point, mapped back to heart space, lies on
  // (x² + y² − 1)³ − x²y³ = 0.
  const points = [...OUTER.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.ok(points.length >= 120);
  for (const [bx, by] of points) {
    const x = (bx / 50 - 1) / 0.62;
    const y = (1 - by / 50 + 0.06) / 0.62;
    assert.ok(Math.abs((x * x + y * y - 1) ** 3 - x * x * y ** 3) < 0.02, `${bx},${by}`);
  }
});

test("Usage: each view says what it counts", () => {
  const s = run({ usage: USAGE });
  assert.deepEqual(texts(R.renderUsage(s, "today")), ["TODAY", "1,284", "words · 9 min"]);
  assert.deepEqual(texts(R.renderUsage(s, "total")), ["ALL TIME", "48.2k", "words · 6h 6m", "412 takes"]);
  assert.deepEqual(texts(R.renderUsage(s, "streak")), ["STREAK", "5", "days", "best 12"]);
  assert.deepEqual(texts(R.renderUsage(s, "saved")), ["TIME SAVED", "14h 18m", "vs typing", "131 wpm"]);
  // An unknown view falls back to the first.
  assert.equal(texts(R.renderUsage(s, "nonsense"))[0], "TODAY");
});

test("Usage: a record streak, no streak, stats off, nothing yet", () => {
  const best = run({ usage: { ...USAGE, streak: { current: 12, longest: 12 } } });
  assert.ok(texts(R.renderUsage(best, "streak")).includes("your best!"));
  const none = run({ usage: { ...USAGE, streak: { current: 0, longest: 4 } } });
  assert.deepEqual(texts(R.renderUsage(none, "streak")), ["STREAK", "Start today", "best 4"]);
  assert.deepEqual(texts(R.renderUsage(run({}), "today")), ["TODAY", "Stats off", "in Settings"]);
  const fresh = run({ usage: { ...USAGE, timeSavedMs: null, avgWpm: null } });
  assert.deepEqual(texts(R.renderUsage(fresh, "saved")), ["TIME SAVED", "—", "dictate first"]);
});

test("Usage: today's bar is the highlighted one, and the week is always 7 bars", () => {
  const svg = R.renderUsage(run({ usage: { ...USAGE, week: USAGE.week.slice(0, 2) } }), "today");
  const bars = [...svg.matchAll(/<rect x="[\d.]+" y="[\d.]+" width="12"[^>]*fill="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(bars.length, 7);
  assert.equal(bars[6], "url(#warm)");
  assert.ok(bars.slice(0, 6).every((f) => f !== "url(#warm)"));
});

test("every picture uses only plain SVG Stream Deck can draw", () => {
  for (const svg of everyPicture()) {
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="144" height="144"/);
    assert.doesNotMatch(svg, /<(filter|mask|clipPath|style|image|foreignObject)\b/);
    assert.doesNotMatch(svg, /\p{Extended_Pictographic}/u, "no emoji");
  }
});

test("every word on a key is large enough to read on a 72-pixel key", () => {
  // 14 units on the 144 canvas is 7 pixels on the smallest keys.
  for (const svg of everyPicture()) {
    for (const m of svg.matchAll(/font-size="(\d+)"/g)) assert.ok(Number(m[1]) >= 14, `font-size ${m[1]} in ${svg}`);
  }
});

test("user-visible text is escaped", () => {
  // Numbers only today, but the helper must not break the markup.
  const svg = R.renderUsage(run({ usage: { ...USAGE, avgWpm: null } }), "total");
  assert.doesNotMatch(svg, /<text[^>]*>[^<]*[<>&][^<]*<\/text>/);
});

test("an older Earheart: both live keys ask for an update instead of saying Off", () => {
  const { SILENT } = require(
    path.join(__dirname, "..", "streamdeck", "dev.cleanunicorn.earheart.sdPlugin", "bin", "status")
  );
  assert.deepEqual(texts(R.renderModels(SILENT, NOW)), ["Update Earheart"]);
  assert.deepEqual(texts(R.renderUsage(SILENT, "today")), ["TODAY", "Update Earheart"]);
  for (const svg of [R.renderModels(SILENT, NOW), R.renderUsage(SILENT, "streak")]) {
    assert.ok(svg.includes(OUTER));
    for (const m of svg.matchAll(/font-size="(\d+)"/g)) assert.ok(Number(m[1]) >= 14);
  }
});
