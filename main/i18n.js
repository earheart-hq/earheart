// The UI-language controller (#349): the one place that knows the effective
// locale. main.js binds it to the saved `uiLanguage` preference and the OS
// language list; the tray, notices, window titles and dialogs call t();
// ipc/settings.js pushes changes to every window. Electron-free so it is testable on its own.
//
// Unbound (tests, early startup) it speaks English.

const core = require("../renderer/i18n");

let locale = core.DEFAULT_LOCALE;
let translator = core.createTranslator({ locale, onMissing: diagnostic });
// Bumped on every locale change; windows ignore a reply older than one they
// have already seen, so a slow initial lookup cannot undo a later change.
let rev = 0;
/** @typedef {{ locale: string, rev: number }} LocaleSnapshot */
/** @type {Set<(snap: LocaleSnapshot) => void>} */
const listeners = new Set();
const reported = new Set();

/** @param {string} key @param {string} loc */
function diagnostic(key, loc) {
  const id = `${loc}:${key}`;
  if (reported.has(id)) return;
  reported.add(id);
  // Development aid only; the user already got readable English.
  if (!process.env.NODE_TEST_CONTEXT) console.warn(`[i18n] missing "${key}" for ${loc}`);
}

function rebuild() {
  translator = core.createTranslator({ locale, onMissing: diagnostic });
}

/** @param {string} next */
function setLocale(next) {
  const resolved = core.createTranslator({ locale: next }).locale;
  if (resolved === locale) return false;
  locale = resolved;
  rev += 1;
  rebuild();
  for (const fn of [...listeners]) {
    try {
      fn(snapshot());
    } catch {
      /* a listener must not block the others */
    }
  }
  return true;
}

// Resolve from the saved preference and the OS language list.
/** @param {string | undefined} preference @param {string[]} systemLanguages */
function apply(preference, systemLanguages) {
  return setLocale(core.resolveLocale({ override: preference, system: systemLanguages }));
}

// Follow the settings: resolve now and again after every successful save.
/**
 * @param {{
 *   settings: {
 *     get(): { uiLanguage?: string },
 *     onChanged(fn: (change: { current: { uiLanguage?: string } }) => void): unknown,
 *   },
 *   systemLanguages?: () => string[],
 * }} deps
 */
function bind({ settings, systemLanguages = () => [] }) {
  const resolve = (/** @type {{ uiLanguage?: string } | undefined} */ cfg) => apply(cfg?.uiLanguage, systemLanguages());
  resolve(settings.get());
  settings.onChanged(({ current }) => resolve(current));
}

// The OS language list in preference order, from Electron's `app`. Falls back
// to the single UI locale, then to nothing (English) if neither is available.
/** @param {{ getPreferredSystemLanguages(): string[], getLocale(): string }} app @returns {string[]} */
function systemLanguagesOf(app) {
  try {
    const list = app.getPreferredSystemLanguages();
    if (Array.isArray(list) && list.length) return list;
  } catch {
    /* older Electron or a stub */
  }
  try {
    return [app.getLocale()];
  } catch {
    return [];
  }
}

/** @type {(key: string, params?: Record<string, unknown>) => string} */
const t = (key, params) => translator.t(key, params);
const getLocale = () => locale;
const snapshot = () => ({ locale, rev });
/** @param {(snap: LocaleSnapshot) => void} fn */
function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

module.exports = { t, getLocale, snapshot, onChange, bind, apply, setLocale, systemLanguagesOf };
