// Voice commands (#344), composed: the session (session.js) wired to the
// dictation pipeline's recorder and STT, the transform router, the command
// card window, the global hotkey and delivery's paste.
//
// A command is a separate, explicit operation. The pipeline hands a command
// take's transcript here instead of cleaning and delivering it, so ordinary
// dictation never reaches this module and a command never reaches cleanup.
// See docs/commands.md.

const { clipboard, globalShortcut, ipcMain, screen } = require("electron");
const settings = require("../settings");
const windows = require("../windows");
const route = require("../services/route");
const engines = require("../engines");
const deliver = require("../output/deliver");
const logger = require("../util/logger");
const hotkeys = require("../hotkeys");
const { prettyHotkey, registrationHint } = require("../util/hotkey-label");
const { t } = require("../i18n");
const { createPlatform } = require("./platform");
const { createSelectionCapture } = require("./selection");
const { createCommandSession } = require("./session");
const { registerCommandIpc } = require("./ipc");

/** @type {ReturnType<typeof createCommandSession> | null} */
let session = null;
/** @type {ReturnType<typeof createPlatform> | null} */
let platform = null;
/**
 * What a command uses of the dictation pipeline (main/pipeline.js).
 *
 * @typedef {object} CommandPipeline
 * @property {(handlers: import("./session").CommandHandlers) => number | false} startCommandRecording
 * @property {() => void} stopRecording
 * @property {() => void} cancel
 * @property {() => string} getState  "idle", "recording" or "processing"
 * @property {(listener: (state: string) => void) => unknown} onStateChange
 */

// Set by init(), before anything reads it: every reader is init itself or
// runs once `session` (set with it) is there.
/** @type {CommandPipeline} */
let pipeline = /** @type {any} */ (null);
let initialized = false;
// The registered accelerator, its status for Settings, and suspension while a
// hotkey field captures a new combination.
/** @type {{accelerator: string, status: import("../hotkeys").HotkeyResult}} */
let hotkey = { accelerator: "", status: { ok: true, empty: true } };
let suspended = false;

// The command settings as the session reads them: an unknown engine value runs
// locally, and Apply is off wherever the platform can't vouch for the target.
function commandConfig() {
  const cfg = settings.get().commands;
  return { ...cfg, engine: cfg.engine === "remote" ? "remote" : "builtin" };
}

/**
 * @param {{instruction: string, selection?: string}} request
 * @param {AbortSignal} signal
 * @returns {Promise<string>}
 */
async function transform(request, signal) {
  const all = settings.get();
  const cfg = commandConfig();
  if (cfg.engine === "builtin") {
    // The in-process engine borrows the cleanup model. Not downloaded is a
    // plain answer, not a worker error naming "cleanup".
    const readiness = engines.getCleanupReadiness({ enabled: true, engine: "builtin", builtin: all.cleanup.builtin });
    if (!readiness.ok) {
      throw Object.assign(new Error(t("commands.modelMissing")), { i18n: { key: "commands.modelMissing" } });
    }
  }
  return route.transform(request, cfg, signal, {
    cleanupModelId: all.cleanup.builtin.model,
    maxRecordingSeconds: all.audio?.maxRecordingSeconds,
  });
}

// Replace the selection: the ordinary paste, restoring the user's clipboard.
// Never "clipboard" mode — that would not paste at all.
/**
 * @param {string} text
 * @param {AbortSignal} signal
 */
function paste(text, signal) {
  const output = settings.get().output;
  return deliver.deliver(text, { mode: "paste", restoreClipboard: true, pasteDelayMs: output.pasteDelayMs }, signal);
}

/** @param {{pipeline: CommandPipeline}} deps */
function init({ pipeline: pipelineModule }) {
  if (initialized) return;
  initialized = true;
  pipeline = pipelineModule;
  platform = createPlatform();
  const selection = createSelectionCapture({
    clipboard,
    snapshot: deliver.snapshotClipboard,
    restore: deliver.restoreSnapshot,
    forgetPrimary: deliver.forgetOwnPrimary,
    settleClipboard: deliver.settlePendingRestore,
    // The late-copy watch stands down once the pointer moves (selection.js).
    cursorPoint: () => screen.getCursorScreenPoint(),
    platform,
  });
  // A dictation's paste writes the clipboard too: the capture's late-copy
  // watch must not take that for a slow app's answer and undo it.
  deliver.beforeClipboardWrite?.(selection.settle);
  session = createCommandSession({
    getConfig: commandConfig,
    selection,
    platform,
    transform,
    startRecording: (handlers) => pipeline.startCommandRecording(handlers),
    stopRecording: () => pipeline.stopRecording(),
    cancelRecording: () => pipeline.cancel(),
    writeClipboard: async (text) => {
      await clipboard.writeText(text);
      await deliver.forgetOwnPrimary(text);
    },
    paste,
    onView: (view) => {
      // A null view means the command ended without the card's own Cancel
      // (the overlay's cancel, the discard hotkey): close the card, or it
      // would keep showing a dead command.
      if (view) windows.sendToCommand("command:state", view);
      else windows.closeCommand();
    },
    logger,
  });
  registerCommandIpc({
    ipcMain,
    session,
    isCommandSender: windows.isCommandSender,
    closeWindow: () => windows.closeCommand(),
  });
  // The recording ends by the dictation hotkey or the overlay: follow it.
  pipeline.onStateChange((state) => {
    // Set above, and never unset.
    if (state === "processing") /** @type {ReturnType<typeof createCommandSession>} */ (session).markTranscribing();
  });
  applyHotkey(settings.get().commands.hotkey);
}

// Start (or, while recording, finish) a command. The tray item, the hotkey and
// `earheart --command` all come here.
async function begin() {
  if (!session) return { ok: false };
  if (session.isRecording()) return session.begin();
  if (pipeline.getState() !== "idle") return { ok: false, busy: true };
  // Dispatch recording before constructing/loading the card. The card asks
  // command:get on load, so it also picks up state sent before it existed.
  // It stays inactive to preserve the app holding the selection.
  const started = session.begin();
  windows.openCommand({ onClosed: () => session?.dispose() });
  return started;
}

function cancel() {
  const view = session?.peek();
  // A view comes only from a session.
  if (view) /** @type {ReturnType<typeof createCommandSession>} */ (session).cancel(view.id);
  windows.closeCommand();
}

/* ---- hotkey ---- */

/**
 * @param {string} accelerator
 * @returns {import("../hotkeys").HotkeyResult}
 */
function register(accelerator) {
  try {
    return globalShortcut.register(accelerator, () => {
      begin().catch((err) => logger.warn(`voice command failed to start: ${err.message}`));
    })
      ? { ok: true }
      : { ok: false, error: t("hotkey.registerFailed", { key: prettyHotkey(accelerator), hint: registrationHint() }) };
  } catch (err) {
    // Electron's own accelerator parse error: local, short, clipped.
    return {
      ok: false,
      error: t("hotkey.invalid", {
        key: prettyHotkey(accelerator),
        detail: String(/** @type {Error} */ (err).message).slice(0, 120),
      }),
    };
  }
}

// Bind the command hotkey ("" = none). The old binding is released only after
// the new one registers; a failure keeps the old one and reports why. A key a
// dictation hotkey is saved with is refused by name (main/hotkeys refuses the
// reverse), and the held key in another spelling is unchanged.
/**
 * @param {unknown} accelerator settings.commands.hotkey, as saved
 * @returns {import("../hotkeys").HotkeyResult}
 */
function applyHotkey(accelerator) {
  const next = typeof accelerator === "string" ? accelerator.trim() : "";
  if (next === hotkey.accelerator) {
    // Every save re-applies: a held key's warning follows the settings.
    if (next && hotkey.status.ok) hotkey = { ...hotkey, status: boundStatus(next) };
    return hotkey.status;
  }
  if (!next) {
    if (hotkey.accelerator && !suspended) globalShortcut.unregister(hotkey.accelerator);
    hotkey = { accelerator: "", status: { ok: true, empty: true } };
    return hotkey.status;
  }
  const clash = hotkeys.commandHotkeyClash(settings.get(), next);
  if (clash) {
    logger.warn(`command hotkey: ${clash}`);
    hotkey = { ...hotkey, status: { ok: false, error: clash, accelerator: next } };
    return hotkey.status;
  }
  if (hotkeys.sameAccelerator(next, hotkey.accelerator)) {
    // Still held under the spelling it was registered with; the status names
    // the new one, which is what Settings shows.
    hotkey = { ...hotkey, status: boundStatus(next) };
    return hotkey.status;
  }
  const result = suspended ? { ok: true } : register(next);
  if (!result.ok) {
    logger.warn(`command hotkey: ${result.error}`);
    hotkey = { ...hotkey, status: { ...result, accelerator: next } };
    return hotkey.status;
  }
  if (hotkey.accelerator && !suspended) globalShortcut.unregister(hotkey.accelerator);
  hotkey = { accelerator: next, status: boundStatus(next) };
  return hotkey.status;
}

// The status of a key the command hotkey holds, with the warning it carries
// (main/hotkeys' commandHotkeyNotice: Enter while Enter-to-stop is on).
/** @param {string} accelerator */
function boundStatus(accelerator) {
  const warning = hotkeys.commandHotkeyNotice(settings.get(), accelerator);
  return warning ? { ok: true, accelerator, warning } : { ok: true, accelerator };
}

// While a Settings field captures a combination the OS must not swallow it.
/** @param {boolean} on */
function suspend(on) {
  if (on === suspended) return;
  suspended = on;
  if (!hotkey.accelerator) return;
  if (on) globalShortcut.unregister(hotkey.accelerator);
  else {
    const result = register(hotkey.accelerator);
    if (!result.ok) {
      logger.warn(`command hotkey: ${result.error}`);
      hotkey = { ...hotkey, status: { ...result, accelerator: hotkey.accelerator } };
    }
  }
}

function getHotkeyStatus() {
  return hotkey.status;
}

// The key the command hotkey holds ("" for none), for main/hotkeys' collision check.
function getAccelerator() {
  return hotkey.accelerator;
}

// What this OS can do, for Settings: capture the selection, and apply a result.
function capabilities() {
  if (!platform) return { capture: { ok: false }, apply: { ok: false } };
  return { capture: platform.captureSupport(), apply: platform.fingerprintSupport() };
}

module.exports = {
  init,
  transform,
  paste,
  isRecording: () => session?.isRecording() ?? false,
  begin,
  cancel,
  applyHotkey,
  suspend,
  getHotkeyStatus,
  getAccelerator,
  capabilities,
  commandConfig,
};
