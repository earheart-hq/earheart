# Localization

Earheart's interface language is a setting of its own (**Settings → System →
Interface language**, stored as top-level `uiLanguage`: `"system"` or a locale tag). It is
independent of the dictation language (`stt.language`): changing it never
touches speech recognition, cleanup prompts, vocabulary, aliases or stored
transcripts.

## How the locale is chosen

`renderer/i18n.js` (shared by main and every window) resolves it:

1. A saved, supported `uiLanguage` wins (`ro-MD` matches a shipped `ro`).
2. Otherwise the OS language list, in preference order: the exact tag, then its
   language parent. Unsupported entries are skipped.
3. Otherwise English.

An unsupported or malformed saved value behaves as `"system"` and is stored as
such on the next save. The OS list is read at startup and on each settings save;
an OS language change while the app runs applies on restart or the next save.

`main/i18n.js` holds the effective locale. On every *successful* settings save
whose resolved locale changed, main pushes `{ locale, rev }` on `i18n:changed`
to every window (Settings, wizard, overlay, correction, Commands, the voice
command card), retitles the open windows and rebuilds the tray. Windows ask `i18n:get` at start; `rev` makes them
ignore a stale reply that lost a race with a newer change. No window reloads, so
unsaved edits, correction drafts and an active capture are untouched.

## Catalogs

One file per language in `renderer/locales/<tag>.js`; **English (`en.js`) is
canonical**. Keys are stable and semantic (`tray.copyLast`,
`notice.sttMissing.body`), never the English text.

```js
"tray.updateTo": "Update to v{version}…",            // named placeholders
"files.count": { one: "{count} file", other: "{count} files" },  // plurals
```

- Placeholders are `{name}`; a translation must use exactly English's set. A
  missing parameter renders as nothing — never a raw `{token}` and never a throw.
- Plural entries are chosen by `Intl.PluralRules` for the catalog's own locale
  from the `count` parameter. `other` is mandatory; add `one`, `few`, `many`…
  as the language needs. An entry that is invalid falls back to the English one
  (with English plural rules).
- Every catalog has `meta.name`: the language's own name for the picker. It is
  never translated.
- Values are inserted as text only (`textContent`, `setAttribute`, native menu
  labels). Never put a translated or user-supplied value into `innerHTML`.
- Never translate: transcripts and live previews, vocabulary and aliases,
  prompts and the cleanup directives, model, service and microphone names, file
  paths, URLs, API keys, keyboard shortcuts and accelerator values.
- Errors: show a stable, translated message. Do not interpolate raw service
  response bodies, credentials, exception strings or stacks.

A missing key never breaks the UI: it falls back to English, and an unknown key
shows a generic readable message. In development a one-time
`[i18n] missing "key" for xx` is logged.

## Using it

- **Main process** (`main/*.js`): `const { t } = require("./i18n"); t("key", { name })`.
  Call `t` when the text is shown (menu build, notification), not at module load.
- **Windows**: `data-i18n="key"` sets an element's text,
  `data-i18n-attr="aria-label:key; title:key"` sets attributes. In script, use
  `i18n.t("key", params)` and `i18n.onChange(() => rerender())` for text you
  render yourself. Keep the English text in the HTML as the pre-initialization
  default.
- Every page loads `i18n.js`, every `locales/*.js` and `i18n-client.js` before
  its own scripts (`test/i18n.test.js` enforces this).
- Every visible string in a page — text, `placeholder`, `title`, `aria-label`,
  `alt` — carries a marker. `test/i18n.test.js` scans each `renderer/*.html`
  and fails on unmarked text; only `<code>`/`<kbd>` content, text with no
  letters and a short explicit list (the brand, key names, sample values) are
  exempt. `data-i18n` replaces the element's text, so put it only on an element
  with no child elements: wrap each text run of a mixed sentence in its own
  `<span data-i18n>`.
- Text a script sets on an element that also has static markup is reset by the
  next locale change: re-render it from `i18n.onChange` (listeners run after
  the markup is re-applied).
- Code a page and main (or a Node test) both load reaches the translator
  through a small module-local accessor that falls back to `main/i18n` or an
  English translator when there is no window `i18n`.

## Adding a language

1. Copy `renderer/locales/en.js` to `<tag>.js`; keep every key and placeholder.
2. Translate the values; set `meta.name` to the language's own name.
3. Register it in `renderer/locales/index.js` and add its `<script>` to every
   page (`renderer/*.html`).
4. `node --test test/i18n.test.js` checks missing and extra keys, placeholders,
   plural shape, and that every key used in code exists in English.
5. Have a fluent reviewer read the complete catalog **and** the rendered screens
   (long strings, plurals, error states) before it ships. Do not commit machine
   translations as if reviewed.

## Status

- **English** is complete for: the tray, startup/setup and pipeline
  notifications, window titles, the correction-close and export dialogs, the
  overlay (statuses, accessible names, update card), safe service-error text,
  and all *static* page copy in Settings, the wizard, the overlay and the
  correction window (tagged with `data-i18n` / `data-i18n-attr`).
- **Romanian (`ro`)** has a complete draft in `renderer/locales/ro.js`
  (every English key, checked for placeholder and plural parity by
  `test/i18n.test.js`). It is **deliberately not registered**: it is not in
  `renderer/locales/index.js`, not loaded by the pages and not offered in the
  picker, because it has not been reviewed by a fluent reviewer. After the task
  owner signs off the catalog and the rendered screens, fill in its `Reviewed:`
  line, uncomment its line in `index.js`, remove the "NOT REGISTERED" note and
  add its `<script>` to every page. Tests and `settings-smoke` register it
  temporarily.
- **Every page** (Settings, wizard, overlay, correction, Commands and the
  voice command card) has its static copy tagged, and the window scripts
  format their runtime text (save/test feedback, download and update status,
  History, models, usage figures, permission and ducking status, snippets and
  formatting rules, the voice command card's phases) through `i18n.t`. Views
  that stay on screen (History, model rows, usage, the wizard, the command
  card, the overlay) redraw on a language change; a one-off status message
  keeps its language until its next update. Text that main sends (model and
  style labels, engine and service error reasons) is shown as given.
- `settings-smoke` checks Romanian at the minimum Settings, wizard and
  correction sizes for clipped controls and sideways scrolling.
- Native macOS/Windows acceptance (system-locale selection, tray labels, OS
  notifications, dialogs) is still to be recorded; only Linux/xvfb checks ran.

### Error text

`main/error-text.js` formats an error from its `i18n: { key, params }` (set by
`main/services/transport-error.js`, the download guards, and `userError` for a
refusal written for the user) or from its code (`CODE_KEYS`, which covers every
code a window is told about); any other error shows the generic message. Only
`SETTINGS_REFUSED`, worded with `t()` where it is thrown, is shown as thrown.
Raw response bodies, exception strings and credentials are never interpolated,
and string parameters are clipped (80 characters; 240 for a refusal, which may
name file paths or a typed address). A new refusal gets its key
in `KEYS` or `CODE_KEYS` and in every catalog; `test/i18n.test.js` fails on a
missing one, and on a catalog key no code uses.
