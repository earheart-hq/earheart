// Correction editor, transcript history, and kept recordings IPC handlers.

const path = require("node:path");
const { isPlainObject } = require("./settings");
const { guardIpc } = require("../ipc-guard");
const { enqueueCommit } = require("./commit-queue");
const { userError } = require("../error-text");

// A refusal written for the user, by its key (main/error-text.js), so the
// window shows it translated, where any other failure gets the generic text
// (main/ipc.js describeFailure).
/** @param {string} key */
const refused = (key) => userError("REQUEST_REFUSED", key);

/**
 * What the History handlers ask the rest of the app (main/main.js).
 *
 * @typedef {object} HistoryHooks
 * @property {() => boolean} [canCorrect] no dictation is running
 * @property {() => boolean} [canCopy] no dictation is being processed
 * @property {() => void} [onHistoryCleared]
 * @property {(id: string) => void} [onHistoryEntryDeleted]
 * @property {(id: string) => Promise<IpcRetranscribeResult>} [retranscribe]
 */

/**
 * @param {import("../ipc-guard").IpcDeps} deps
 * @param {HistoryHooks} hooks
 */
function registerHistoryIpc(deps, hooks) {
  const {
    ipcMain: rawIpcMain,
    app,
    dialog,
    BrowserWindow,
    settings,
    history,
    recordings,
    windows,
    i18n,
    tray,
    deliver,
    deliverText,
    logger,
    rememberVocabulary,
    rememberAlias,
    normalizeAliases,
    wrap,
  } = deps;
  const {
    canCorrect = () => true,
    canCopy = () => true,
    onHistoryCleared = () => {},
    onHistoryEntryDeleted = () => {},
    retranscribe = async () => ({ ok: false, error: "unavailable" }),
  } = hooks;
  const ipcMain = guardIpc(rawIpcMain);

  ipcMain.handle(
    "correction:open",
    wrap((_event, entry) => {
      if (!canCorrect()) throw refused("error.finishDictationFirst");
      // Resolve against saved history by entry id, not renderer-supplied text.
      const found = history.isValidId(entry?.id) && history.list().find((item) => item.id === entry.id);
      if (!found) throw refused("error.transcriptGone");
      windows.openCorrection(found);
      return { ok: true };
    })
  );

  ipcMain.handle("correction:get", () => ({
    text: windows.getCorrectionText(),
    cleanupEnabled: settings.get().cleanup.enabled,
  }));

  // { spelling, heard? }: the spelling joins the dictionary; with `heard`
  // (the selected words, "Always replace" checked) it also becomes that
  // phrase's alias (#335). Both are checked before either is saved, so a
  // conflicting alias saves nothing. A bare string is the spelling alone.
  ipcMain.handle(
    "correction:remember",
    wrap((_event, request) => {
      const { spelling, heard } =
        typeof request === "string" ? { spelling: request } : isPlainObject(request) ? request : {};
      if (heard !== undefined && typeof heard !== "string") throw refused("error.selectWords");
      // In turn with the forms' commits (enqueueCommit).
      return enqueueCommit(() => {
        const cfg = settings.get();
        const { dictionary: terms, aliases: savedAliases } = cfg.cleanup;
        let dictionary;
        let aliases;
        try {
          // Pure checks whose every throw is a translated refusal (a spelling too
          // long, an alias another term owns), shown as thrown (error-text.js
          // SHOWN_AS_THROWN); a failed save below is not.
          dictionary = rememberVocabulary(terms, spelling);
          aliases = heard === undefined ? normalizeAliases(savedAliases) : rememberAlias(savedAliases, heard, spelling);
        } catch (err) {
          throw Object.assign(new Error(/** @type {Error} */ (err).message), { code: "SETTINGS_REFUSED" });
        }
        settings.save({ ...cfg, cleanup: { ...cfg.cleanup, dictionary, aliases } });
        return { ok: true, cleanupEnabled: cfg.cleanup.enabled, alias: heard !== undefined };
      });
    })
  );

  ipcMain.handle(
    "transcript:copy",
    wrap(async (event, text) => {
      if (!canCopy()) throw refused("error.waitBeforeCopy");
      if (typeof text !== "string" || !text.trim() || text.length > 1000000) {
        throw refused("error.correctedPromptInvalid");
      }
      // Settle any pending paste restoration so it cannot undo this explicit copy.
      await deliver.deliver(deliverText(text, settings.get().output), { mode: "clipboard" });
      windows.setCorrectionDirty(event.sender, false);
      return { ok: true };
    })
  );

  ipcMain.on("correction:dirty", (event, dirty) => windows.setCorrectionDirty(event.sender, dirty));
  ipcMain.handle("correction:close", () => windows.closeCorrection());

  // One page of History matching a query: { ok: true, entries, total,
  // offset, limit, all }. history.search bounds the query and page size.
  ipcMain.handle(
    "history:search",
    wrap(async (_event, request) => {
      if (request !== undefined && (request === null || typeof request !== "object")) {
        throw new TypeError("The History search request is malformed.");
      }
      const page = history.search(request);
      /** @type {Record<string, "kept" | "unreadable" | null>} */
      let audio = {};
      try {
        audio = await recordings.getStore().availability(page.entries.map((entry) => entry.id));
      } catch (err) {
        logger.warn("could not check kept recordings:", /** @type {Error} */ (err).message);
      }
      // A truthy state is "kept" or "unreadable".
      const entries = page.entries.map((entry) =>
        audio[entry.id] ? { ...entry, audio: /** @type {string} */ (audio[entry.id]) } : entry
      );
      return { ok: true, ...page, entries };
    })
  );

  ipcMain.handle("history:delete", (_event, id) => {
    if (!history.isValidId(id)) return { ok: false, error: "EINVAL" };
    const result = history.remove(id);
    if (result.ok && result.removed) {
      onHistoryEntryDeleted(id);
      tray.refresh();
    }
    if (result.ok && !recordings.getStore().remove(id)) return { ...result, audioError: "EBUSY" };
    return result;
  });

  ipcMain.handle("history:clear", () => {
    const result = history.clear();
    if (result.ok) onHistoryCleared();
    tray.refresh();
    if (result.ok) {
      const audio = recordings.getStore().clear();
      if (!audio.ok) return { ...result, audioError: audio.error };
    }
    return result;
  });

  /* ---- Kept recordings (#343) ---- */

  ipcMain.handle("history:audio-get", (_event, id) => {
    if (!history.isValidId(id) || !history.list().some((entry) => entry.id === id))
      return { ok: false, error: "missing" };
    return recordings.getStore().read(id);
  });

  ipcMain.handle("history:audio-export", async (event, id) => {
    if (!history.isValidId(id)) return { ok: false, error: "missing" };
    const entry = history.list().find((item) => item.id === id);
    if (!entry) return { ok: false, error: "missing" };
    const audio = await recordings.getStore().read(id);
    if (!audio.ok) return audio;
    const stamp = String(entry.at || new Date().toISOString())
      .slice(0, 19)
      .replace(/[:T]/g, "-");
    // The guard let only a live window of ours through, so it has a BrowserWindow.
    const choice = await dialog.showSaveDialog(
      /** @type {Electron.BrowserWindow} */ (BrowserWindow.fromWebContents(event.sender)),
      {
        title: i18n.t("export.title"),
        defaultPath: path.join(app.getPath("downloads"), `earheart-${stamp}.wav`),
        filters: [{ name: i18n.t("export.filter"), extensions: ["wav"] }],
      }
    );
    if (choice.canceled || !choice.filePath) return { ok: false, cancelled: true };
    return recordings.exportWav(audio.wav, choice.filePath);
  });

  ipcMain.handle("history:retranscribe", async (_event, id) => {
    if (!history.isValidId(id)) return { ok: false, error: "missing" };
    return retranscribe(id);
  });

  // `reason` is null while storage is secure, which the contract's string leaves out.
  ipcMain.handle(
    "recordings:status",
    () => /** @type {Promise<IpcRecordingsStatus>} */ (recordings.getStore().status())
  );

  ipcMain.handle("recordings:clear", () => {
    const result = recordings.getStore().clear();
    windows.sendToSettings("history:changed", { updated: true });
    return result;
  });
}

module.exports = { registerHistoryIpc };
