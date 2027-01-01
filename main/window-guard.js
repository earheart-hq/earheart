// Least-privilege guards for the app's own windows. Every window loads one of
// the app's local pages and keeps the window.earheart bridge for as long as it
// lives, so anything that swaps the page out — a dropped file or link
// (Chromium navigates on drop), a stray location assignment, window.open —
// would hand that bridge, and the settings it can read and write, to foreign
// content. These guards keep each window on the page it was opened with.
//
// No electron import: windows.js and main.js pass in what they have, so the
// guards are unit-testable under plain `node --test`.

const path = require("node:path");
const { fileURLToPath } = require("node:url");

const RENDERER = path.join(__dirname, "..", "renderer");
const APP_PAGES = new Set([
  "overlay.html",
  "settings.html",
  "wizard.html",
  "correction.html",
  "palette.html",
  "command.html",
]);

// True when `url` is one of the app's own renderer pages (a query such as
// settings.html?wizard=1 is fine). Anything else — another file, another
// scheme, a malformed URL — is not ours.
/** @param {string | undefined} url */
function isAppPage(url) {
  let file;
  try {
    const parsed = new URL(/** @type {string} */ (url));
    if (parsed.protocol !== "file:") return false;
    file = fileURLToPath(parsed);
  } catch {
    return false;
  }
  let dir = path.dirname(file);
  let root = RENDERER;
  // Windows paths are case-insensitive, and a drive letter may come back in
  // either case.
  if (process.platform === "win32") {
    dir = dir.toLowerCase();
    root = root.toLowerCase();
  }
  return dir === root && APP_PAGES.has(path.basename(file));
}

// Keep a window's page in place: refuse every renderer-initiated navigation
// that would leave the document (same-document hash changes are harmless and
// never reach a new page), deny every popup, and refuse <webview>. Programmatic
// loads from main (loadFile, reload) don't emit will-navigate, so the app's
// own reloads still work.
/**
 * @param {Electron.WebContents} webContents
 * @param {{onBlocked?: (what: string, url: string) => void}} [opts] told of each refusal
 */
function guardNavigation(webContents, { onBlocked = () => {} } = {}) {
  webContents.on("will-navigate", (event) => {
    if (event.isSameDocument) return;
    event.preventDefault();
    onBlocked("navigation", event.url);
  });
  webContents.setWindowOpenHandler(({ url }) => {
    onBlocked("window.open", url);
    return { action: "deny" };
  });
  webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
    onBlocked("webview", "");
  });
}

// Microphone and clipboard-write are the only permissions the renderer asks
// for, and only the app's own pages may have them. The microphone goes only
// to the pages that open one (the overlay records; Settings and the wizard
// run the microphone picker and test), and never with a camera.
const MEDIA_PAGES = new Set(["overlay.html", "settings.html", "wizard.html"]);

/**
 * @param {string} permission
 * @param {string | undefined} requestingUrl
 * @param {string[]} [mediaTypes] what a `media` request or check is for
 */
function shouldGrantPermission(permission, requestingUrl, mediaTypes = []) {
  if (!isAppPage(requestingUrl)) return false;
  if (permission === "clipboard-sanitized-write") return true;
  if (permission !== "media") return false;
  const page = path.basename(fileURLToPath(new URL(/** @type {string} */ (requestingUrl))));
  return MEDIA_PAGES.has(page) && !mediaTypes.includes("video");
}

// Install the permission policy on a session, for requests and checks alike:
// without a check handler Electron answers every check
// (navigator.permissions.query, microphone labels) with true, for any page.
// details.requestingUrl is the URL the asking frame last loaded; fall back to
// the page's own URL. Device pickers (WebUSB, HID, serial) are never needed.
/** @param {Electron.Session} session */
function installPermissionHandler(session) {
  session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const { mediaTypes } = /** @type {{mediaTypes?: string[]}} */ (details || {});
    callback(shouldGrantPermission(permission, details?.requestingUrl || webContents?.getURL(), mediaTypes));
  });
  session.setPermissionCheckHandler((webContents, permission, _origin, details) =>
    shouldGrantPermission(
      permission,
      details?.requestingUrl || webContents?.getURL(),
      details?.mediaType ? [details.mediaType] : []
    )
  );
  session.setDevicePermissionHandler(() => false);
}

// No undisclosed outbound calls: on Windows and Linux, Chromium's spellchecker
// downloads Hunspell dictionaries from Google's CDN, and the session owns that
// download — it happens even though every window sets `spellcheck: false`
// (windows.js) and even after setSpellCheckerEnabled(false). An empty language
// list is what stops it. Nothing in the app spellchecks: every text field holds
// dictated words, names or code and opts out. macOS uses the OS spellchecker,
// downloads nothing, and doesn't support setting the languages.
/** @param {Electron.Session} session */
function disableSpellchecker(session) {
  session.setSpellCheckerEnabled(false);
  try {
    session.setSpellCheckerLanguages([]);
  } catch {
    // macOS: nothing to download, nothing to clear.
  }
}

// The application menu for a packaged build. Electron's default menu keeps
// View > Reload and Toggle DevTools reachable (Alt shows a hidden menu bar):
// a reload drops a correction draft or a half-done wizard with no confirm, and
// DevTools hand the window's bridge to whoever is at the keyboard. This keeps
// what the default gives the keyboard otherwise, minus View (reload, DevTools,
// zoom, full screen) and Help: on macOS the app menu (Hide, Quit); File (Close
// Window on macOS, Quit elsewhere); Edit, without which Cmd+C/V/X/A do nothing
// in a macOS text field; and Window (minimize).
/** @param {NodeJS.Platform} platform */
function appMenuTemplate(platform) {
  return /** @type {Electron.MenuItemConstructorOptions[]} */ ([
    ...(platform === "darwin" ? [{ role: "appMenu" }] : []),
    { role: "fileMenu" },
    { role: "editMenu" },
    { role: "windowMenu" },
  ]);
}

module.exports = {
  appMenuTemplate,
  isAppPage,
  guardNavigation,
  shouldGrantPermission,
  installPermissionHandler,
  disableSpellchecker,
};
