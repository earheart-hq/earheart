// IPC orchestrator backing Settings, the setup wizard, models, history and updates.
// Handlers live by domain under main/ipc/: settings.js, models.js, history.js, runtime.js.

const electron = require("electron");
const { app, shell, dialog, BrowserWindow } = electron;
const fs = require("node:fs");
const path = require("node:path");
const settings = require("./settings");
const { mergeVocabulary, rememberVocabulary } = require("../renderer/vocabulary");
const { mergeAliases, rememberAlias, normalizeAliases } = require("../renderer/aliases");
const { mergeSnippets, validateSnippets } = require("../renderer/snippets");
const logger = require("./util/logger");
const deliver = require("./output/deliver");
const { isWaylandSession } = require("./util/session");
const { deliverText } = require("./output/single-line");
const history = require("./history");
const recordings = require("./recordings");
const windows = require("./windows");
const i18n = require("./i18n");
const route = require("./services/route");
const engines = require("./engines");
const autostart = require("./autostart");
const updates = require("./updates");
const tray = require("./tray");
const { listRemoteModels } = require("./services/models-remote");
const {
  parseRepoInput,
  listGgufQuants,
  listSttVariants,
  buildCleanupModel,
  buildSttModel,
  searchUrl,
} = require("./services/hf-models");
const { STYLES: CLEANUP_STYLES } = require("./cleanup-styles");
const { FORMATTING_STYLES } = require("./formatting-profiles");
const { encodeSilenceWav } = require("./util/wav");
const { guardIpc } = require("./ipc-guard");
const { describeError } = require("./error-text");

// Every handler below and in main/ipc/ checks its sender and payload first.
const ipcMain = guardIpc(electron.ipcMain);

const { registerSettingsIpc } = require("./ipc/settings");
const { createModelsIpc } = require("./ipc/models");
const { registerHistoryIpc } = require("./ipc/history");
const { registerRuntimeIpc } = require("./ipc/runtime");

// What a window is told about a failed request, worded by error-text.js in
// the UI language: a refusal by its key (userError) or its code (CODE_KEYS,
// which covers every refusal written for the user), anything else the
// generic text. The raw message, which can quote a path, a response body or
// a key, goes to the log instead.
/**
 * @param {unknown} err what a handler threw
 * @param {string} [what]
 */
function describeFailure(err, what = "request failed") {
  const text = describeError(err);
  if (text !== /** @type {Error | undefined} */ (err)?.message)
    logger.warn(`${what}: ${/** @type {Error | undefined} */ (err)?.message ?? err}`);
  return text;
}

// Wrap a handler whose failures are answers, not exceptions: whatever it
// throws reaches the renderer as { ok: false, error }, worded by `describe`.
/** @type {import("./ipc-guard").IpcWrap} */
function wrap(fn, describe = (/** @type {unknown} */ err) => describeFailure(err)) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (err) {
      return { ok: false, error: describe(err) };
    }
  };
}

/** @returns {Promise<IpcReplyOf<"logs:open">>} */
async function openLog() {
  const logPath = logger.getLogPath();
  if (!logPath) return { ok: false, error: i18n.t("error.noLogFile") };
  // The logger resolves the path at startup but only creates the file on the
  // first write, so a clean install that has never faulted has no file to
  // open or reveal — open the logs folder instead.
  if (!fs.existsSync(logPath)) {
    const error = await shell.openPath(path.dirname(logPath)); // "" on success
    return error ? { ok: false, error, path: logPath } : { ok: true, path: logPath, action: "folder" };
  }
  const error = await shell.openPath(logPath);
  if (!error) return { ok: true, path: logPath, action: "opened" };
  // Opening fails when .log has no default app (common on Windows); reveal
  // the file in the OS file manager instead, which needs no association.
  try {
    shell.showItemInFolder(logPath);
    return { ok: true, path: logPath, action: "revealed" };
  } catch {
    return { ok: false, error, path: logPath };
  }
}

const deps = {
  ipcMain,
  app,
  shell,
  dialog,
  BrowserWindow,
  settings,
  history,
  recordings,
  windows,
  i18n,
  route,
  engines,
  autostart,
  updates,
  tray,
  deliver,
  deliverText,
  logger,
  isWaylandSession,
  mergeVocabulary,
  rememberVocabulary,
  mergeAliases,
  rememberAlias,
  normalizeAliases,
  mergeSnippets,
  validateSnippets,
  listRemoteModels,
  parseRepoInput,
  listGgufQuants,
  listSttVariants,
  buildCleanupModel,
  buildSttModel,
  searchUrl,
  CLEANUP_STYLES,
  FORMATTING_STYLES,
  encodeSilenceWav,
  wrap,
  describeFailure,
};

const modelsIpc = createModelsIpc(deps);

/**
 * Everything the handler modules ask the rest of the app (main/main.js).
 *
 * @typedef {import("./ipc/settings").SettingsHooks & import("./ipc/history").HistoryHooks
 *   & {canUnloadModels?: () => boolean, onCleanupDownloaded?: (modelId: string) => void}} IpcHooks
 */

/** @param {IpcHooks} [hooks] main.js always passes them; without, a save has no hotkeys to apply */
function init(hooks = /** @type {IpcHooks} */ ({})) {
  registerSettingsIpc({ ...deps, isDownloading: modelsIpc.isDownloading }, hooks);
  // Settings → Advanced → About: open the error log in the OS default handler.
  ipcMain.handle("logs:open", openLog);
  modelsIpc.register(hooks);
  registerHistoryIpc(deps, hooks);
  registerRuntimeIpc(deps, hooks);
}

module.exports = {
  init,
  isDownloading: modelsIpc.isDownloading,
  startDownload: modelsIpc.startDownload,
  openLog,
};
