// The main-side half of preload.js's per-window allowlist: which window roles
// may send or invoke each channel, and which page each role's window loads.
//
// preload.js runs sandboxed and can't require this file, so the lists are
// written out twice. test/ipc-guard.test.js runs the real preload and holds
// its SEND and INVOKE lists for every role equal to these. LISTEN (main → page
// pushes) is the senders' business in main/windows.js and isn't repeated here.

/** @typedef {"SEND" | "INVOKE"} ChannelKind */

/** @type {{ [role: string]: Record<ChannelKind, string[]> }} */
const ROLES = {
  overlay: {
    SEND: [
      "audio:captured",
      "audio:partial",
      "record:cancelled",
      "record:error",
      "record:capture",
      "pipeline:cancel",
      "pipeline:retry",
      "pipeline:discard-take",
      "overlay:drag-start",
      "overlay:drag",
      "overlay:drag-end",
      "overlay:resize",
      "overlay:pointer",
      "mics:seen",
    ],
    INVOKE: [
      "i18n:get",
      "updates:apply",
      "updates:install",
      "updates:cancel",
      "updates:skip",
      "updates:dismiss",
      "updates:remind-off",
      "mics:classes",
    ],
  },
  palette: {
    SEND: [],
    INVOKE: ["i18n:get", "palette:query", "palette:execute", "palette:close"],
  },
  settings: {
    SEND: ["hotkeys:capture", "settings:dirty", "settings:draft-dropped"],
    INVOKE: [
      "palette:open",
      "i18n:get",
      "settings:get",
      "settings:save",
      "ducking:status",
      "mics:classes",
      "wizard:open",
      "permissions:accessibility-check",
      "permissions:accessibility-fix",
      "stt:test",
      "cleanup:test",
      "cleanup:prompt-offer",
      "models:list-remote",
      "models:hf-variants",
      "models:browse-hf",
      "models:add-custom",
      "models:remove-custom",
      "history:search",
      "history:delete",
      "history:audio-get",
      "history:audio-export",
      "history:retranscribe",
      "recordings:status",
      "recordings:clear",
      "correction:open",
      "transcript:copy",
      "history:clear",
      "usage:get",
      "usage:runtime",
      "usage:unload-models",
      "usage:reset",
      "models:status",
      "models:download",
      "models:cancel",
      "models:remove",
      "updates:get",
      "updates:check",
      "updates:apply",
      "updates:install",
      "updates:cancel",
      "updates:skip",
      "logs:open",
    ],
  },
  correction: {
    SEND: ["correction:dirty"],
    INVOKE: ["i18n:get", "correction:get", "correction:remember", "transcript:copy", "correction:close"],
  },
  command: {
    SEND: [],
    INVOKE: [
      "i18n:get",
      "command:get",
      "command:stop",
      "command:cancel",
      "command:retry",
      "command:restart",
      "command:apply",
      "command:copy",
      "command:close",
    ],
  },
  wizard: {
    SEND: ["hotkeys:capture", "wizard:resize", "wizard:cancel-practice", "wizard:exit"],
    INVOKE: [
      "i18n:get",
      "settings:get",
      "wizard:complete",
      "wizard:prepare-practice",
      "wizard:practice",
      "mics:classes",
      "permissions:accessibility-check",
      "wizard:skip",
      "models:status",
      "models:download",
      "models:cancel",
      "ducking:status",
    ],
  },
};

// The page each role's window loads (main/windows.js), under renderer/.
/** @type {{ [role: string]: string }} */
const PAGES = {
  overlay: "overlay.html",
  palette: "palette.html",
  settings: "settings.html",
  correction: "correction.html",
  command: "command.html",
  wizard: "wizard.html",
};

// Channel → the roles allowed to use it, for `kind` "SEND" (ipcMain.on) or
// "INVOKE" (ipcMain.handle).
/**
 * @param {ChannelKind} kind
 * @param {string} channel
 * @returns {string[]}
 */
function rolesFor(kind, channel) {
  return Object.keys(ROLES).filter((role) => ROLES[role][kind].includes(channel));
}

module.exports = { ROLES, PAGES, rolesFor };
