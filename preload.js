// Preload bridge: each window gets a narrow, whitelisted IPC surface — only
// the channels its own page uses.
//
// The window's role comes from main (main/windows.js passes it through
// webPreferences.additionalArguments), so it sits on this renderer's command
// line. The page can't touch it: with context isolation the page never sees
// this script's `process`, and the navigation guard keeps foreign pages out of
// the window. A missing, unknown or repeated role gets no channels at all.

const { contextBridge, ipcRenderer } = require("electron");

// Per role: LISTEN (main → page pushes), SEND (fire-and-forget to main),
// INVOKE (request/response). test/ipc-contract.test.js holds each list equal
// to what that window's scripts actually use.
const ROLES = {
  overlay: {
    LISTEN: [
      "i18n:changed",
      "record:start",
      "record:stop",
      "record:cancel",
      "record:pause-toggle",
      "record:discard",
      "record:destination",
      "pipeline:status",
      "pipeline:partial",
      "pipeline:progress",
      "pipeline:take-released",
      "overlay:show",
      "overlay:hide",
      "updates:prompt",
    ],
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
    LISTEN: ["i18n:changed"],
    SEND: [],
    INVOKE: ["i18n:get", "palette:query", "palette:execute", "palette:close"],
  },
  settings: {
    LISTEN: [
      "i18n:changed",
      "settings:navigate",
      "history:changed",
      "models:progress",
      "models:done",
      "updates:state",
      "settings:changed",
      "usage:changed",
      "settings:close-request",
    ],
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
    LISTEN: ["correction:notice", "i18n:changed"],
    SEND: ["correction:dirty"],
    INVOKE: ["i18n:get", "correction:get", "correction:remember", "transcript:copy", "correction:close"],
  },
  // The voice command card (#344): it renders the selected text, the spoken
  // instruction and the result, so it gets only its own session's controls and
  // nothing about settings, history or models. Each handler in
  // main/commands/ipc.js also checks that the sender IS this window.
  command: {
    LISTEN: ["i18n:changed", "command:state"],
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
    LISTEN: [
      "wizard:toggle",
      "wizard:practice-stage",
      "models:progress",
      "models:done",
      "settings:changed",
      "i18n:changed",
    ],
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

const NO_CHANNELS = { LISTEN: [], SEND: [], INVOKE: [] };

/** @typedef {keyof typeof ROLES} Role */

/**
 * @param {string[]} argv
 * @returns {Role | null}
 */
function roleFromArgv(argv) {
  const PREFIX = "--earheart-role=";
  const given = argv.filter((arg) => typeof arg === "string" && arg.startsWith(PREFIX));
  if (given.length !== 1) return null;
  const role = given[0].slice(PREFIX.length);
  return Object.hasOwn(ROLES, role) ? /** @type {Role} */ (role) : null;
}

const role = roleFromArgv(process.argv);
const allowed = role ? ROLES[role] : NO_CHANNELS;
const LISTEN = new Set(allowed.LISTEN);
const SEND = new Set(allowed.SEND);
const INVOKE = new Set(allowed.INVOKE);

/**
 * @param {Set<string>} set
 * @param {string} channel
 */
function check(set, channel) {
  if (!set.has(channel)) {
    throw new Error(`Unknown channel: ${channel} (not allowed in the ${role ?? "unknown"} window)`);
  }
}

contextBridge.exposeInMainWorld("earheart", {
  // This machine's OS (a process.platform value), for copy that names the
  // platform's own places — the tray, or on macOS the menu bar. Not a secret,
  // and read here because the page itself never sees `process`.
  platform: process.platform,
  /**
   * @param {string} channel
   * @param {(payload: unknown) => void} callback
   */
  on(channel, callback) {
    check(LISTEN, channel);
    /** @param {Electron.IpcRendererEvent} _event @param {unknown} payload */
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  /**
   * @param {string} channel
   * @param {unknown} payload
   */
  send(channel, payload) {
    check(SEND, channel);
    ipcRenderer.send(channel, payload);
  },
  /**
   * @param {string} channel
   * @param {unknown} payload
   */
  invoke(channel, payload) {
    check(INVOKE, channel);
    return ipcRenderer.invoke(channel, payload);
  },
});
