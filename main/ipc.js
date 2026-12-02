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

// Codes of errors whose English message was written for the user at the
// throw site (a refusal with the way out), so a window shows it as is. Any
// other failure is worded by error-text.js: keyed text (its CODE_KEYS cover
// the coded download and Hugging Face failures, translated), or the generic text.
const USER_FACING_CODES = new Set([
  "MODEL_IN_USE", // engines/index.js
  "MODEL_UNAVAILABLE", // engines/index.js
  "MODEL_BUSY", // ipc/models.js
  "SAVED_KEY_ELSEWHERE", // ipc/models.js
  "HF_REFUSED", // services/hf-models.js
  "INVALID_SERVICE_URL", // services/service-url.js
  "REQUEST_REFUSED", // ipc/history.js
  "SETTINGS_REFUSED", // renderer/aliases.js, renderer/snippets.js (translated)
]);

// What a window is told about a failed request. The raw message, which can
// quote a path, a response body or a key, goes to the log instead.
function describeFailure(err, what = "request failed") {
  if (USER_FACING_CODES.has(err?.code) && typeof err.message === "string") return err.message;
  const text = describeError(err);
  if (text !== err?.message) logger.warn(`${what}: ${err?.message ?? err}`);
  return text;
}

// Wrap a handler whose failures are answers, not exceptions: whatever it
// throws reaches the renderer as { ok: false, error }, worded by `describe`.
/** @type {import("./ipc-guard").IpcWrap} */
function wrap(fn, describe = (err) => describeFailure(err)) {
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
  if (!logPath) return { ok: false, error: "No log file yet." };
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

function init(hooks = {}) {
  registerSettingsIpc(deps, hooks);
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
