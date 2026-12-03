// Platform-specific copy for the settings window and the setup wizard (both
// load this as a classic script before their own). A sentence that only holds
// on one system carries `data-os` and starts `hidden`; showForPlatform reveals
// it where it applies, so nobody reads a Wayland workaround on macOS or a
// Windows .exe note on Linux.
//
//   data-os="wayland"     Linux in a Wayland session (no direct key grabs:
//                         hotkeys need the shortcuts portal, else a desktop
//                         shortcut is the way)
//   data-os="darwin"      macOS          data-os="not-darwin"  everything else
//   data-os="win32"       Windows        data-os="linux"       any Linux session
//
// Several space-separated values mean "any of these".

/** @typedef {{ platform: string, wayland?: boolean }} PlatformContext */

/**
 * @param {string} token one data-os value
 * @param {PlatformContext} context
 */
function platformMatches(token, { platform, wayland }) {
  if (token === "wayland") return platform === "linux" && wayland === true;
  if (token === "not-darwin") return platform !== "darwin";
  return token === platform;
}

/** @typedef {HTMLElement & { dataset: { os: string } }} OsElement an element the [data-os] query matched */

/**
 * @param {ParentNode} root
 * @param {PlatformContext} context
 */
// biome-ignore lint/correctness/noUnusedVariables: a classic-script global the pages call
function showForPlatform(root, context) {
  for (const el of /** @type {NodeListOf<OsElement>} */ (root.querySelectorAll("[data-os]"))) {
    el.hidden = !el.dataset.os.split(/\s+/).some((token) => platformMatches(token, context));
  }
}
