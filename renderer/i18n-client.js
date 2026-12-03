// Window side of UI localization (#349). Loaded after i18n.js and
// locales/*.js in every window. Exposes `i18n` ({ t, locale, onChange }),
// re-applies data-i18n markup and <html lang> whenever main reports the
// effective locale, and never reloads the page: unsaved edits, drafts and an
// active capture are left alone.
//
// Order matters: subscribe before the first lookup, and ignore any state whose
// `rev` is not newer than the last applied one, so a slow initial reply cannot
// overwrite a change that already arrived.

((root) => {
  const core = root.EarheartI18n;
  /** @type {Set<(locale: string) => void>} */
  const listeners = new Set();
  let rev = -1;
  let current = core.createTranslator({ locale: core.DEFAULT_LOCALE });

  const i18n = {
    t: (/** @type {string} */ key, /** @type {Record<string, unknown> | undefined} */ params) => current.t(key, params),
    get locale() {
      return current.locale;
    },
    /** @param {(locale: string) => void} fn */
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // Exposed for tests and for pages that add DOM later.
    /** @param {IpcLocaleState | null | undefined} state */
    apply(state) {
      if (!state || typeof state.rev !== "number" || state.rev <= rev) return false;
      rev = state.rev;
      current = core.createTranslator({ locale: String(state.locale), catalogs: root.EarheartLocales });
      if (root.document) {
        root.document.documentElement.lang = current.locale;
        core.applyDom(root.document, current.t);
        const title = /** @type {HTMLTitleElement | null} */ (root.document.querySelector("title[data-i18n]"));
        if (title) root.document.title = current.t(/** @type {string} */ (title.dataset.i18n));
      }
      for (const fn of [...listeners]) {
        try {
          fn(current.locale);
        } catch (err) {
          console.error(err);
        }
      }
      return true;
    },
    // Re-run data-i18n for DOM a page rendered after the last apply.
    refresh() {
      if (root.document) core.applyDom(root.document, current.t);
    },
    // Failures a page shows. A reply's own `error` ({ ok: false, error }) is
    // already worded for the user, by main (main/error-text.js) or the IPC
    // guard: throw it as `i18n.refusal(error)` and it is shown as it is.
    // Anything else thrown is not: a rejected invoke's message is Electron's
    // "Error invoking remote method …" around the handler's raw error (a
    // path, a response body), so it shows the generic text, as main's
    // describeError does for an error it doesn't know.
    /** @param {unknown} message */
    refusal(message) {
      return Object.assign(new Error(String(message ?? "")), { refusal: true });
    },
    /** @param {{ refusal?: unknown, message?: unknown } | null | undefined} err anything thrown */
    errorText(err) {
      if (err?.refusal === true && typeof err.message === "string" && err.message) return err.message;
      return current.t("error.generic");
    },
  };
  root.i18n = i18n;

  if (root.earheart) {
    root.earheart.on("i18n:changed", (state) => i18n.apply(state));
    root.earheart.invoke("i18n:get").then(
      (state) => i18n.apply(state),
      () => {}
    );
  }
})(globalThis);
