// The shape of settings.json over time: a schema version, the ordered one-shot
// migrations that lift an older file to it, and sanitize(), the single place
// every field is checked against what the app accepts. main/settings.js runs
// migrate() on load and sanitize() on load and on every save, so neither a
// hand-edited file, another version's file nor a renderer payload can put a
// value in memory that a reader then trips over (a negative history limit, an
// unknown engine, a near-zero preview interval).
//
// Pure: no Electron, no disk. Logging goes through the `onInvalid` callback.

const { STYLES, NEUTRAL_SAMPLING } = require("./cleanup-styles");
const { sanitizeFormatting } = require("./formatting-profiles");
const { normalizeAliases } = require("../renderer/aliases");
const i18nCore = require("../renderer/i18n");
const { normalizePackIds } = require("../renderer/vocab-packs");
const { normalizeSnippets } = require("../renderer/snippets");
const { TRANSFORM_MAX_TOKENS } = require("./util/transform-turn");
const { EDGES } = require("./overlay-edges");

/**
 * A settings object as read from disk or sent by a page: parsed JSON whose
 * fields are not checked yet (that is sanitize's job).
 *
 * @typedef {Record<string, any>} StoredSettings
 */

/** @typedef {{defaultPrompt: string}} MigrationContext */

/**
 * @param {unknown} value
 * @returns {value is StoredSettings}
 */
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// Undo source-level hard wrapping in a stored prompt: within a paragraph, a line
// that does not start a new bullet is a continuation of the one above it, so fold
// it back up (dropping the wrap indentation). Blank-line paragraph breaks and
// one-line-per-bullet structure are preserved.
/** @param {string} text */
function unwrapPrompt(text) {
  return text
    .split("\n\n")
    .map((paragraph) =>
      paragraph
        .split("\n")
        .reduce(
          (lines, line) => {
            const trimmed = line.trim();
            if (lines.length === 0 || trimmed.startsWith("- ")) lines.push(trimmed);
            else lines[lines.length - 1] += ` ${trimmed}`;
            return lines;
          },
          /** @type {string[]} */ ([])
        )
        .join("\n")
    )
    .join("\n\n");
}

// Ordered migrations, each lifting a file from `version - 1` to `version`. A
// file without `schemaVersion` predates them all (version 0) and gets every
// one, once: the value guesses below ("a stored 5 is the old default") were
// made on every load before versions existed, and are kept only for such files.
// Once a file carries a version, a deliberate value is never second-guessed.
// Each takes the stored object (already a private copy) and edits it in place;
// each is idempotent, so a file that somehow meets one twice is unharmed.
// Append new migrations at the end with the next number; never renumber.
/** @type {{version: number, name: string, run: (stored: StoredSettings, ctx: MigrationContext) => void}[]} */
const MIGRATIONS = [
  {
    // Files written before in-process engines existed have `stt`/`cleanup`
    // sections but no `engine` field. The default is "builtin", which would
    // silently switch an existing user off their configured HTTP service, so
    // they map onto "remote". The old autostarted local STT server was just a
    // "remote" endpoint with a spawned helper, so it folds into "remote" too.
    version: 1,
    name: "engines",
    run(stored) {
      if (isPlainObject(stored.stt) && (stored.stt.engine === undefined || stored.stt.engine === "server")) {
        stored.stt.engine = "remote";
      }
      if (stored.sttServer !== undefined) delete stored.sttServer;
      if (isPlainObject(stored.cleanup) && stored.cleanup.engine === undefined) {
        stored.cleanup.engine = "remote";
      }
    },
  },
  {
    // chunkSeconds 5 was the old default and was never exposed in the settings
    // UI, so a stored 5 is a persisted default: lift it to the current one
    // (larger silence-bounded chunks decode as accurately as a whole-file pass,
    // which the final-transcript assembly relies on).
    version: 2,
    name: "live-preview-chunk",
    run(stored) {
      const preview = isPlainObject(stored.stt) ? stored.stt.livePreview : null;
      if (isPlainObject(preview) && preview.chunkSeconds === 5) preview.chunkSeconds = 10;
    },
  },
  {
    // 60 s was the remote cleanup timeout before the dictation cap doubled to
    // 600 s, and it is not in the settings UI, so a stored 60 s is a persisted
    // default: lift it with the cap it was sized for.
    version: 3,
    name: "cleanup-timeout",
    run(stored) {
      if (isPlainObject(stored.cleanup) && stored.cleanup.timeoutMs === 60000) stored.cleanup.timeoutMs = 120000;
    },
  },
  {
    // Older defaults stored the prompt hard-wrapped at ~72 columns (it was an
    // indented template literal), which shows in the Settings textarea as
    // broken mid-sentence lines. Only a prompt that unwraps to exactly the
    // current default is re-flowed; an edited one won't match.
    version: 4,
    name: "prompt-reflow",
    run(stored, { defaultPrompt }) {
      const cleanup = stored.cleanup;
      if (
        isPlainObject(cleanup) &&
        typeof cleanup.systemPrompt === "string" &&
        unwrapPrompt(cleanup.systemPrompt) === defaultPrompt
      ) {
        cleanup.systemPrompt = defaultPrompt;
      }
    },
  },
  {
    // Configs written before the style slider carried a bare
    // `cleanup.temperature` and no `style`. They fold onto the "custom" style:
    // their temperature is kept, and the neutral top-p/top-k/min-p baseline
    // means nothing else reaches the model, as before.
    version: 5,
    name: "cleanup-style",
    run(stored) {
      const cleanup = stored.cleanup;
      if (isPlainObject(cleanup) && cleanup.style === undefined && cleanup.temperature !== undefined) {
        cleanup.style = "custom";
        cleanup.custom = { temperature: cleanup.temperature, ...NEUTRAL_SAMPLING };
        delete cleanup.temperature;
      }
    },
  },
];

const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

// The version a stored object claims: 0 for none (or nonsense).
/**
 * @param {unknown} stored
 * @returns {number}
 */
function storedVersion(stored) {
  const version = isPlainObject(stored) ? stored.schemaVersion : undefined;
  return Number.isSafeInteger(version) && version >= 0 ? version : 0;
}

// Run the migrations above `from` on a copy of `stored`. Returns the migrated
// copy and the names of the migrations that ran (all of them that apply to
// `from`, whether or not they changed anything). A file from a newer version
// (`from` past SCHEMA_VERSION) is returned as is.
/**
 * @param {StoredSettings} stored
 * @param {number} from
 * @param {MigrationContext} ctx
 */
function runMigrations(stored, from, ctx) {
  const out = structuredClone(stored);
  /** @type {string[]} */
  const applied = [];
  for (const migration of MIGRATIONS) {
    if (migration.version <= from) continue;
    migration.run(out, ctx);
    applied.push(migration.name);
  }
  return { settings: out, applied };
}

// Bring a stored settings object up to SCHEMA_VERSION. `ctx.defaultPrompt` is
// the current default cleanup prompt (prompt-reflow). `from` is the version
// the file claimed, so the caller knows whether to persist the new stamp.
/**
 * @param {unknown} stored the parsed file
 * @param {MigrationContext} ctx
 * @returns {{settings: StoredSettings, from: number, applied: string[]}}
 */
function migrate(stored, ctx) {
  if (!isPlainObject(stored)) return { settings: {}, from: SCHEMA_VERSION, applied: [] };
  const from = storedVersion(stored);
  const { settings, applied } = runMigrations(stored, from, ctx);
  return { settings, from, applied };
}

// ---------------------------------------------------------------------------
// Field rules. Every leaf of DEFAULTS that is a number or a string is named
// here (a test holds the two together), so a new field has to be classified.
// Booleans need no rule beyond their type. The numeric ranges are the ones
// Settings offers where it has a field (min/max in renderer/settings.html; a
// test holds those together), and otherwise a range wide enough for every
// value a release ever shipped or a reasonable person would set by hand.

// [min, max], whole numbers unless `float`. Out of range clamps; a non-number
// takes the default. `low: "default"` makes a value under `min` take the
// default instead of the minimum, where the minimum would destroy data (a
// history limit of 1 would trim History to one entry). `unset: "default"`
// makes 0 or less take the default, where 0 has always meant "the default"
// (the services read `timeoutMs || 120000`); other values under `min` clamp.
/** @typedef {{min: number, max: number, float?: boolean, low?: "default", unset?: "default"}} NumberRule */
/** @type {Record<string, NumberRule>} */
const NUMBERS = {
  doubleTapWindowMs: { min: 250, max: 1000 },
  "commands.timeoutMs": { min: 5000, max: 600000 },
  "commands.maxOutputTokens": { min: TRANSFORM_MAX_TOKENS.min, max: TRANSFORM_MAX_TOKENS.max },
  "output.pasteDelayMs": { min: 0, max: 5000 },
  // Remote requests for a take up to the 3600 s cap can legitimately be slow.
  "stt.timeoutMs": { min: 5000, max: 3600000, unset: "default" },
  "cleanup.timeoutMs": { min: 5000, max: 3600000, unset: "default" },
  "stt.livePreview.intervalMs": { min: 250, max: 10000 },
  "stt.livePreview.chunkSeconds": { min: 2, max: 60 },
  "stt.livePreview.cleanupPauseMs": { min: 0, max: 10000 },
  // Settings → Cleanup's custom sampling fields.
  "cleanup.custom.temperature": { min: 0, max: 2, float: true },
  "cleanup.custom.topP": { min: 0, max: 1, float: true },
  "cleanup.custom.topK": { min: 0, max: 200 },
  "cleanup.custom.minP": { min: 0, max: 1, float: true },
  // Settings → Performance (#max-seconds, #idle-unload).
  "audio.maxRecordingSeconds": { min: 10, max: 3600 },
  "audio.duckLevelPercent": { min: 0, max: 80 },
  "audio.recordSoundVolumePercent": { min: 5, max: 100 },
  "engines.idleUnloadMinutes": { min: 0, max: 240 },
  // Never offered in Settings and unbounded before the schema, so any limit
  // set by hand is kept: clamping it down would trim History on the next take.
  "history.limit": { min: 1, max: Number.MAX_SAFE_INTEGER, low: "default" },
  "usage.typingWpm": { min: 10, max: 200 },
  // Settings → History's recording limits (#recordings-days, #recordings-mb).
  "recordings.maxAgeDays": { min: 1, max: 365 },
  "recordings.maxMegabytes": { min: 50, max: 10240 },
  // main/updates.js bookkeeping: a timestamp, never edited by hand.
  "updates.lastCheckedAt": { min: 0, max: Number.MAX_SAFE_INTEGER },
};

// The allowed values of each enumerated string. A function decides for
// itself (the UI language follows the shipped locales). A function is asked
// before the value is known to be a string.
/** @type {Record<string, string[] | ((value: unknown) => boolean)>} */
const ENUMS = {
  activationMode: ["toggle", "double-tap"],
  appearance: ["system", "light", "dark"],
  uiLanguage: (value) => i18nCore.normalizePreference(value) === value,
  "commands.engine": ["builtin", "remote"],
  "output.mode": ["paste", "paste-copy", "clipboard"],
  "stt.engine": ["builtin", "remote"],
  "cleanup.engine": ["builtin", "remote"],
  "cleanup.style": [...STYLES.map((style) => style.id), "custom"],
  "audio.micMode": ["manual", "auto"],
  // formatting.defaultStyle is checked by sanitizeFormatting below.
  "formatting.defaultStyle": () => true,
};

// Strings any value of which is acceptable (an empty one included, see #191):
// hotkeys are checked when they register, URLs and model ids when used.
const FREE_STRINGS = new Set([
  "hotkey",
  "pauseHotkey",
  "discardHotkey",
  "correctHotkey",
  "paletteHotkey",
  "commands.hotkey",
  "commands.baseUrl",
  "commands.apiKey",
  "commands.model",
  "stt.builtin.model",
  "stt.baseUrl",
  "stt.apiKey",
  "stt.model",
  "stt.language",
  "cleanup.builtin.model",
  "cleanup.baseUrl",
  "cleanup.apiKey",
  "cleanup.model",
  "cleanup.systemPrompt",
  "cleanup.promptOfferDecided",
  "cleanup.promptOfferNotified",
  "audio.deviceId",
  "updates.skippedVersion",
  "updates.lastSeenVersion",
]);

// Fields whose value is never written to the log.
/** @param {string} path */
const isSecretPath = (path) => path.endsWith("apiKey");

/**
 * The value at a dotted `path`: any JSON value, or undefined.
 *
 * @param {StoredSettings} obj
 * @param {string} path
 * @returns {any}
 */
function getPath(obj, path) {
  return path.split(".").reduce((node, key) => (isPlainObject(node) ? node[key] : undefined), obj);
}

/**
 * @param {StoredSettings} obj
 * @param {string} path every section on it an object (sanitize sees to it)
 * @param {unknown} value
 */
function setPath(obj, path, value) {
  const keys = path.split(".");
  let node = obj;
  for (const key of keys.slice(0, -1)) node = node[key];
  node[keys[keys.length - 1]] = value;
}

/**
 * @param {unknown} value
 * @param {NumberRule} rule
 * @param {number} fallback
 * @returns {number}
 */
function checkNumber(value, rule, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value <= 0 && rule.unset === "default") return fallback;
  if (value < rule.min && rule.low === "default") return fallback;
  const clamped = Math.min(rule.max, Math.max(rule.min, value));
  return rule.float ? clamped : Math.round(clamped);
}

/**
 * @param {unknown} value
 * @param {string[] | ((value: unknown) => boolean)} allowed
 * @param {string} fallback
 * @returns {string}
 */
function checkEnum(value, allowed, fallback) {
  // includes() is simply false for a value that isn't a string.
  const ok = typeof allowed === "function" ? allowed(value) : allowed.includes(/** @type {string} */ (value));
  return typeof value === "string" && ok ? value : fallback;
}

// Make a merged settings object (DEFAULTS with the stored or saved values on
// top, see settings.js deepMerge) valid field by field: each number in its
// range, each enum one of its values, each list cleaned by its own
// normalizer. An invalid value becomes that field's default (a number out of
// range is clamped). Unknown keys are kept, as deepMerge keeps them. Returns
// a new object stamped with SCHEMA_VERSION; `onInvalid(path, message)` hears
// each field it changed, with a log line that leaves the value out for
// secret fields.
/**
 * @param {*} merged settings, deepMerged over the defaults
 * @param {*} defaults
 * @param {{ onInvalid?: (path: string, message: string) => void }} [opts]
 */
function sanitize(merged, defaults, { onInvalid = () => {} } = {}) {
  const out = structuredClone(merged);
  /** @type {(path: string, before: unknown, after: unknown) => void} */
  const report = (path, before, after) => {
    if (Object.is(before, after)) return;
    const detail = isSecretPath(path)
      ? ""
      : ` (${JSON.stringify(before)?.slice(0, 60)} → ${JSON.stringify(after)?.slice(0, 60)})`;
    onInvalid(path, `settings: ${path} was not a valid value; using the default or nearest allowed${detail}`);
  };
  // Sections DEFAULTS has as objects must be objects (deepMerge sees to it;
  // this keeps sanitize safe on its own).
  for (const [key, value] of Object.entries(defaults)) {
    if (isPlainObject(value) && !isPlainObject(out[key])) out[key] = structuredClone(value);
  }
  for (const [path, rule] of Object.entries(NUMBERS)) {
    const before = getPath(out, path);
    const after = checkNumber(before, rule, getPath(defaults, path));
    setPath(out, path, after);
    report(path, before, after);
  }
  for (const [path, allowed] of Object.entries(ENUMS)) {
    const before = getPath(out, path);
    const after = checkEnum(before, allowed, getPath(defaults, path));
    setPath(out, path, after);
    report(path, before, after);
  }
  for (const path of FREE_STRINGS) {
    const before = getPath(out, path);
    if (typeof before !== "string") {
      setPath(out, path, getPath(defaults, path));
      report(path, before, getPath(defaults, path));
    }
  }
  // Booleans: anything else takes the default.
  /** @type {(node: StoredSettings, base: StoredSettings, prefix: string) => void} */
  const booleans = (node, base, prefix) => {
    for (const [key, value] of Object.entries(base)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (isPlainObject(value) && isPlainObject(node[key])) booleans(node[key], value, path);
      else if (typeof value === "boolean" && typeof node[key] !== "boolean") {
        report(path, node[key], value);
        node[key] = value;
      }
    }
  };
  booleans(out, defaults, "");

  // Lists, each by its own normalizer (they log their own reasons, never text).
  const cleanup = out.cleanup;
  cleanup.dictionary = Array.isArray(cleanup.dictionary)
    ? cleanup.dictionary.filter((/** @type {unknown} */ term) => typeof term === "string")
    : [];
  cleanup.aliases = normalizeAliases(cleanup.aliases, (reason) =>
    onInvalid("cleanup.aliases", `dropped a saved dictionary alias: ${reason}`)
  );
  cleanup.vocabPacks = normalizePackIds(cleanup.vocabPacks);
  out.formatting = sanitizeFormatting(out.formatting, (reason) =>
    onInvalid("formatting", `dropped a saved formatting rule: ${reason}`)
  );
  out.snippets = normalizeSnippets(out.snippets, (reason) =>
    onInvalid("snippets", `dropped a saved snippet: ${reason}`)
  );
  // Custom model rows the registry validates on use; only non-objects go.
  out.customModels = Array.isArray(out.customModels) ? out.customModels.filter(isPlainObject) : [];
  // Docking at the Mac notch clears the floating coordinates but keeps the
  // learned gesture.
  const { x, y, edge, along, display, notchDockedOnce } = out.overlay;
  if (notchDockedOnce !== true) delete out.overlay.notchDockedOnce;
  if (("x" in out.overlay || "y" in out.overlay) && !(Number.isFinite(x) && Number.isFinite(y))) {
    report("overlay", out.overlay, {});
    delete out.overlay.x;
    delete out.overlay.y;
  }
  // A docked edge only means something with the position dropped on it, which
  // picks the display if its id doesn't. Without a usable place along it, dock at its middle.
  if (!("x" in out.overlay) || !EDGES.includes(edge)) {
    delete out.overlay.edge;
    delete out.overlay.along;
    delete out.overlay.display;
  } else {
    if (!(Number.isFinite(along) && along >= 0 && along <= 1)) out.overlay.along = 0.5;
    if (!Number.isFinite(display)) delete out.overlay.display;
  }
  out.schemaVersion = SCHEMA_VERSION;
  return out;
}

module.exports = {
  SCHEMA_VERSION,
  MIGRATIONS,
  migrate,
  runMigrations,
  storedVersion,
  sanitize,
  unwrapPrompt,
  NUMBERS,
  ENUMS,
  FREE_STRINGS,
};
