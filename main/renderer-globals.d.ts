// Window globals that the shared renderer/ modules main requires (aliases,
// snippets, vocabulary) test for before falling back to require(). In a window
// they are other classic scripts' top-level names; in main they do not exist,
// so each read sits behind `typeof name !== "undefined"` or `typeof require`.
// Declared here, for this program only, so tsc knows the names; the window's
// own program (with the DOM) declares them for itself. Node ignores this file.

/** The window's i18n client (renderer/i18n-client); main uses main/i18n.js instead. */
declare const i18n: Pick<typeof import("./i18n"), "t"> | undefined;
/** renderer/aliases.js's aliasKey, a top-level function when loaded as a classic script. */
declare function aliasKey(text: string): string;
