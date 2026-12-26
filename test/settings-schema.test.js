// The settings schema (main/settings-schema.js): versioned one-shot
// migrations and the single sanitize() every load and save goes through.
// Fixtures in test/fixtures/settings are what older releases wrote: that
// release's DEFAULTS (taken from git history) plus a few typical user edits.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const schema = require("../main/settings-schema");
const { DEFAULTS, deepMerge } = require("../main/settings");
const { STYLES, NEUTRAL_SAMPLING } = require("../main/cleanup-styles");

const { SCHEMA_VERSION, MIGRATIONS, migrate, sanitize, NUMBERS, ENUMS, FREE_STRINGS } = schema;
const ctx = { defaultPrompt: DEFAULTS.cleanup.systemPrompt };
const fixture = (name) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "settings", `${name}.json`), "utf8"));
const FIXTURES = ["v0.2.0", "v0.8.0", "v0.20.0", "v0.43.0"];

// What load() does with a stored object.
function loadChain(stored, log = []) {
  return sanitize(deepMerge(DEFAULTS, migrate(stored, ctx).settings), DEFAULTS, {
    onInvalid: (_field, message) => log.push(message),
  });
}

function leaves(obj, prefix = "") {
  return Object.entries(obj).flatMap(([key, value]) => {
    const at = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return leaves(value, at);
    return [[at, value]];
  });
}

test("migrations are numbered 1..n in order and SCHEMA_VERSION is the last", () => {
  assert.deepStrictEqual(
    MIGRATIONS.map((m) => m.version),
    MIGRATIONS.map((_, i) => i + 1)
  );
  assert.strictEqual(SCHEMA_VERSION, MIGRATIONS.length);
  assert.strictEqual(DEFAULTS.schemaVersion, SCHEMA_VERSION);
});

test("every number and string field in DEFAULTS has a rule", () => {
  for (const [at, value] of leaves(DEFAULTS)) {
    if (at === "schemaVersion") continue;
    if (typeof value === "number") assert.ok(Object.hasOwn(NUMBERS, at), `${at} needs a range in NUMBERS`);
    if (typeof value === "string") {
      assert.ok(Object.hasOwn(ENUMS, at) || FREE_STRINGS.has(at), `${at} needs an ENUMS or FREE_STRINGS entry`);
    }
  }
  for (const at of [...Object.keys(NUMBERS), ...Object.keys(ENUMS), ...FREE_STRINGS]) {
    assert.notStrictEqual(
      at.split(".").reduce((node, key) => node?.[key], DEFAULTS),
      undefined,
      `${at} is not a DEFAULTS field`
    );
  }
});

test("the defaults, every style's sampling and the neutral baseline pass unchanged", () => {
  const log = [];
  assert.deepStrictEqual(sanitize(DEFAULTS, DEFAULTS, { onInvalid: (_f, m) => log.push(m) }), DEFAULTS);
  assert.deepStrictEqual(log, []);
  for (const sampling of [...STYLES.map((s) => s.sampling), { temperature: 0.7, ...NEUTRAL_SAMPLING }]) {
    const cfg = deepMerge(DEFAULTS, { cleanup: { custom: sampling } });
    assert.deepStrictEqual(sanitize(cfg, DEFAULTS).cleanup.custom, cfg.cleanup.custom);
  }
});

test("ranges with a Settings field match the field's min and max", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "renderer", "settings.html"), "utf8");
  const fields = {
    "double-tap-window": "doubleTapWindowMs",
    "record-sound-volume": "audio.recordSoundVolumePercent",
    "duck-level": "audio.duckLevelPercent",
    "cleanup-temperature": "cleanup.custom.temperature",
    "cleanup-top-p": "cleanup.custom.topP",
    "cleanup-top-k": "cleanup.custom.topK",
    "cleanup-min-p": "cleanup.custom.minP",
    "recordings-days": "recordings.maxAgeDays",
    "recordings-mb": "recordings.maxMegabytes",
    "typing-wpm": "usage.typingWpm",
    "max-seconds": "audio.maxRecordingSeconds",
    "idle-unload": "engines.idleUnloadMinutes",
  };
  for (const [id, field] of Object.entries(fields)) {
    const tag = html.match(new RegExp(`<input id="${id}"[^>]*>`))?.[0];
    assert.ok(tag, `#${id} exists`);
    const min = Number(tag.match(/\bmin="([^"]+)"/)[1]);
    const max = Number(tag.match(/\bmax="([^"]+)"/)[1]);
    assert.deepStrictEqual([NUMBERS[field].min, NUMBERS[field].max], [min, max], `#${id} ↔ ${field}`);
  }
});

test("a bad history limit can no longer break History (M3: -1 threw RangeError on every add)", () => {
  assert.strictEqual(loadChain({ history: { limit: -1 } }).history.limit, 100);
  assert.strictEqual(loadChain({ history: { limit: 0 } }).history.limit, 100);
  assert.strictEqual(loadChain({ history: { limit: 2.5 } }).history.limit, 3);
  // No release offered a History limit in Settings, so a hand-edited one
  // above any cap is kept: clamping it down would trim History on the next add.
  assert.strictEqual(loadChain({ history: { limit: 1e7 } }).history.limit, 1e7);
  assert.strictEqual(loadChain({ history: { limit: 250 } }).history.limit, 250);
  // What history.js does with it must not throw.
  for (const limit of [-1, 0, 2.5, 1e7, Number.NaN]) {
    const items = [1, 2, 3];
    items.length = Math.min(items.length, loadChain({ history: { limit } }).history.limit || 100);
  }
});

test("numbers outside their range clamp; non-numbers take the default", () => {
  const cfg = loadChain({
    output: { pasteDelayMs: 1e9 },
    stt: { livePreview: { intervalMs: 1, chunkSeconds: "ten" } },
    cleanup: { custom: { temperature: 9, topP: -1, topK: 3.4, minP: 0.015 }, timeoutMs: 1 },
  });
  assert.strictEqual(cfg.output.pasteDelayMs, 5000);
  assert.strictEqual(cfg.stt.livePreview.intervalMs, 250);
  assert.strictEqual(cfg.stt.livePreview.chunkSeconds, 10);
  assert.deepStrictEqual(cfg.cleanup.custom, { temperature: 2, topP: 0, topK: 3, minP: 0.015 });
  assert.strictEqual(cfg.cleanup.timeoutMs, 5000);
});

// A hand-edited file from before the schema: 0 for a remote timeout meant
// the 120 s default (services read `timeoutMs || 120000`), and a History
// limit had no upper bound.
test("a hand-edited v0.43.0 file keeps its unbounded History limit and reads timeout 0 as the default", () => {
  const cfg = loadChain(fixture("v0.43.0-hand-edited"));
  assert.strictEqual(cfg.stt.timeoutMs, 120000);
  assert.strictEqual(cfg.cleanup.timeoutMs, 120000);
  assert.strictEqual(cfg.history.limit, 50000);
  for (const timeoutMs of [0, -1, -120000]) {
    const negative = loadChain({ stt: { timeoutMs }, cleanup: { timeoutMs } });
    assert.strictEqual(negative.stt.timeoutMs, 120000, String(timeoutMs));
    assert.strictEqual(negative.cleanup.timeoutMs, 120000, String(timeoutMs));
  }
});

test("unknown enum values take the field's default, and the log never carries a key", () => {
  const log = [];
  const cfg = loadChain(
    {
      activationMode: "triple-tap",
      appearance: "neon",
      uiLanguage: "klingon",
      output: { mode: "type" },
      stt: { engine: "server-ish", apiKey: "sk-secret-value" },
      cleanup: { engine: "cloud", style: "balanced", apiKey: "sk-other-secret" },
      commands: { engine: "mcp" },
      audio: { micMode: "random" },
    },
    log
  );
  assert.strictEqual(cfg.activationMode, "toggle");
  assert.strictEqual(cfg.appearance, "system");
  assert.strictEqual(cfg.uiLanguage, "system");
  assert.strictEqual(cfg.output.mode, "paste");
  assert.strictEqual(cfg.stt.engine, "builtin");
  assert.strictEqual(cfg.cleanup.engine, "builtin");
  assert.strictEqual(cfg.cleanup.style, "clean");
  assert.strictEqual(cfg.commands.engine, "builtin");
  assert.strictEqual(cfg.audio.micMode, "manual");
  assert.strictEqual(cfg.stt.apiKey, "sk-secret-value", "keys pass through untouched");
  assert.ok(
    log.some((line) => line.includes("output.mode")),
    log.join("\n")
  );
  assert.ok(!log.some((line) => line.includes("sk-")), log.join("\n"));
  const secrets = sanitize({ ...DEFAULTS, stt: { ...DEFAULTS.stt, apiKey: 42 } }, DEFAULTS, {
    onInvalid: (_f, m) => log.push(m),
  });
  assert.strictEqual(secrets.stt.apiKey, "");
  assert.ok(!log.some((line) => line.includes("42")), "a secret field's bad value is not logged");
});

test("sanitize keeps unknown keys and empty strings, and does not touch its input", () => {
  const input = deepMerge(DEFAULTS, { stt: { language: "", futureField: { a: 1 } }, someday: true });
  const before = structuredClone(input);
  const out = sanitize(input, DEFAULTS);
  assert.deepStrictEqual(input, before);
  assert.strictEqual(out.stt.language, "");
  assert.deepStrictEqual(out.stt.futureField, { a: 1 });
  assert.strictEqual(out.someday, true);
});

test("the overlay position is a finite { x, y } or nothing", () => {
  assert.deepStrictEqual(loadChain({ overlay: { x: 10, y: 20 } }).overlay, { x: 10, y: 20 });
  assert.deepStrictEqual(loadChain({ overlay: { x: "10", y: 20 } }).overlay, {});
  assert.deepStrictEqual(loadChain({}).overlay, {});
});

test("remember a confirmed notch drop independently of the floating position", () => {
  const learned = { notchDockedOnce: true };
  const floating = { x: 10, y: 20 };
  assert.deepStrictEqual(loadChain({ overlay: learned }).overlay, learned);
  assert.deepStrictEqual(loadChain({ overlay: { ...learned, x: 10 } }).overlay, learned);
  assert.deepStrictEqual(loadChain({ overlay: { ...floating, notchDockedOnce: "yes" } }).overlay, floating);
  const both = { ...learned, ...floating };
  assert.deepStrictEqual(loadChain({ overlay: both }).overlay, both);
});

test("a docked edge is one of the four, and needs the position it was dropped at", () => {
  const position = { x: 10, y: 20 };
  const load = (overlay) => loadChain({ overlay }).overlay;
  for (const edge of ["bottom", "top", "left", "right"]) {
    for (const along of [0, 0.3, 1]) {
      assert.deepStrictEqual(load({ ...position, edge, along }), { ...position, edge, along });
    }
    for (const along of [-0.1, 1.1, "0.3", null, undefined]) {
      assert.deepStrictEqual(load({ ...position, edge, along }), { ...position, edge, along: 0.5 });
    }
  }
  for (const edge of ["center", "", null, 1]) assert.deepStrictEqual(load({ ...position, edge, along: 1 }), position);
  const dock = { ...position, edge: "left", along: 0.3 };
  assert.deepStrictEqual(load({ ...dock, display: 2779098405 }), { ...dock, display: 2779098405 });
  for (const display of ["1", null, {}]) assert.deepStrictEqual(load({ ...dock, display }), dock);
  assert.deepStrictEqual(load({ ...position, display: 1 }), position);
  assert.deepStrictEqual(load({ edge: "left", along: 0.3 }), {});
  assert.deepStrictEqual(load({ x: "10", y: 20, edge: "left", along: 0.3 }), {});
  assert.deepStrictEqual(load({ ...position, along: 0.3 }), position);
});

// Each fixture: an unversioned file runs every migration once, with the
// outcome load() had before versions existed (the value guesses included).
test("a v0.2.0 file (HTTP services, local server, bare temperature) keeps its services", () => {
  const cfg = loadChain(fixture("v0.2.0"));
  assert.strictEqual(cfg.stt.engine, "remote");
  assert.strictEqual(cfg.stt.baseUrl, "http://192.168.1.20:8484/v1");
  assert.strictEqual(cfg.cleanup.engine, "remote");
  assert.strictEqual(cfg.cleanup.model, "llama3.2");
  assert.strictEqual(cfg.sttServer, undefined);
  assert.strictEqual(cfg.cleanup.style, "custom");
  assert.deepStrictEqual(cfg.cleanup.custom, { temperature: 0.2, ...NEUTRAL_SAMPLING });
  assert.strictEqual(cfg.cleanup.temperature, undefined);
  assert.strictEqual(cfg.cleanup.timeoutMs, 120000);
  assert.strictEqual(cfg.audio.maxRecordingSeconds, 300);
  assert.strictEqual(cfg.history.limit, 250);
  assert.strictEqual(cfg.schemaVersion, SCHEMA_VERSION);
});

test("a v0.8.0 file lifts the old preview chunk and cleanup timeout, folds its temperature", () => {
  const cfg = loadChain(fixture("v0.8.0"));
  assert.strictEqual(cfg.stt.engine, "builtin");
  assert.strictEqual(cfg.cleanup.engine, "builtin");
  assert.strictEqual(cfg.stt.livePreview.chunkSeconds, 10);
  assert.strictEqual(cfg.cleanup.timeoutMs, 120000);
  assert.strictEqual(cfg.cleanup.style, "custom");
  assert.deepStrictEqual(cfg.cleanup.custom, { temperature: 0.4, ...NEUTRAL_SAMPLING });
  assert.strictEqual(cfg.hotkey, "Alt+Space");
});

test("a v0.20.0 file keeps its style and lifts the 60 s cleanup timeout", () => {
  const cfg = loadChain(fixture("v0.20.0"));
  assert.strictEqual(cfg.cleanup.engine, "remote");
  assert.strictEqual(cfg.cleanup.style, "polished");
  assert.strictEqual(cfg.cleanup.timeoutMs, 120000);
});

test("a v0.43.0 file loads unchanged by the migrations", () => {
  const stored = fixture("v0.43.0");
  const { settings, from, applied } = migrate(stored, ctx);
  assert.strictEqual(from, 0);
  assert.strictEqual(applied.length, MIGRATIONS.length, "an unversioned file meets every migration once");
  assert.deepStrictEqual(settings, stored, "none of them applies");
  const cfg = loadChain(stored);
  assert.strictEqual(cfg.output.mode, "clipboard");
  assert.deepStrictEqual(cfg.cleanup.dictionary, ["Earheart", "kubectl"]);
});

test("an untouched hard-wrapped default prompt is re-flowed once", () => {
  const words = DEFAULTS.cleanup.systemPrompt.split("\n").map((line) => line.replace(/(.{60}\S*) /g, "$1\n    "));
  const wrapped = words.join("\n");
  assert.notStrictEqual(wrapped, DEFAULTS.cleanup.systemPrompt);
  assert.strictEqual(
    loadChain({ cleanup: { systemPrompt: wrapped } }).cleanup.systemPrompt,
    DEFAULTS.cleanup.systemPrompt
  );
  // A versioned file's prompt is the user's, wrapping and all.
  assert.strictEqual(
    loadChain({ schemaVersion: SCHEMA_VERSION, cleanup: { systemPrompt: wrapped } }).cleanup.systemPrompt,
    wrapped
  );
});

test("a versioned file's values are never second-guessed (M3)", () => {
  const cfg = loadChain({
    schemaVersion: SCHEMA_VERSION,
    stt: { language: "de", livePreview: { chunkSeconds: 5 } },
    cleanup: { timeoutMs: 60000 },
  });
  assert.strictEqual(cfg.cleanup.timeoutMs, 60000, "a deliberate 60 s survives");
  assert.strictEqual(cfg.stt.livePreview.chunkSeconds, 5);
  assert.strictEqual(cfg.stt.engine, "builtin", "a hand-added stt section does not flip to remote");
  assert.strictEqual(cfg.stt.language, "de");
});

test("migrations run only above the stored version, and each is idempotent", () => {
  const stored = { schemaVersion: 2, stt: { livePreview: { chunkSeconds: 5 } }, cleanup: { timeoutMs: 60000 } };
  const { settings, from, applied } = migrate(stored, ctx);
  assert.strictEqual(from, 2);
  assert.deepStrictEqual(
    applied,
    MIGRATIONS.filter((m) => m.version > 2).map((m) => m.name)
  );
  assert.strictEqual(settings.stt.livePreview.chunkSeconds, 5, "migration 2 already ran for this file");
  assert.strictEqual(settings.cleanup.timeoutMs, 120000, "migration 3 had not");
  assert.deepStrictEqual(stored.cleanup, { timeoutMs: 60000 }, "the input is not modified");

  for (const name of FIXTURES) {
    const once = migrate(fixture(name), ctx).settings;
    const twice = structuredClone(once);
    for (const migration of MIGRATIONS) migration.run(twice, ctx);
    assert.deepStrictEqual(twice, once, `${name}: running the migrations again changes nothing`);
  }
});

test("a file from a newer version is not migrated, and odd shapes don't throw", () => {
  const newer = { schemaVersion: SCHEMA_VERSION + 3, stt: { livePreview: { chunkSeconds: 5 } } };
  assert.deepStrictEqual(migrate(newer, ctx).applied, []);
  assert.strictEqual(migrate(newer, ctx).settings.stt.livePreview.chunkSeconds, 5);
  for (const odd of [
    { stt: "x", cleanup: 3 },
    { stt: { livePreview: "x" } },
    { schemaVersion: "two" },
    { cleanup: null },
  ]) {
    assert.doesNotThrow(() => loadChain(odd), JSON.stringify(odd));
  }
  assert.strictEqual(schema.storedVersion({ schemaVersion: "two" }), 0);
});
