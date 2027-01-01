const { guardIpc } = require("./ipc-guard");
const { t } = require("./i18n");

// Fixed, local commands. No renderer-supplied IPC names, paths or code.
// Settings destinations, named as the Settings rail and its groups name them.
// Labels are catalog keys, formatted per query in the current UI language.
const NAVIGATION = [
  { section: "general", labelKey: "palette.nav.general" },
  { section: "live", labelKey: "palette.nav.live" },
  { section: "sound", labelKey: "palette.nav.sound" },
  { section: "stt", labelKey: "palette.nav.stt" },
  { section: "cleanup", labelKey: "palette.nav.cleanup" },
  { section: "words", labelKey: "palette.nav.words" },
  { section: "snippets", labelKey: "palette.nav.snippets" },
  { section: "history", labelKey: "palette.nav.history" },
  { section: "usage", labelKey: "palette.nav.usage" },
  { section: "advanced", labelKey: "palette.nav.advanced" },
];
/** @param {unknown} [query] the renderer's search text, not yet validated */
function checkedQuery(query = "") {
  if (typeof query !== "string") throw new Error("The search must be text.");
  if (query.length > 200) throw new Error("Search is limited to 200 characters.");
  return query;
}
/**
 * What a command resolves to; `{ ok: false }` (an IPC reply) fails the command.
 * @typedef {{ ok?: boolean, error?: string } | undefined} PaletteRunResult
 * @typedef {() => unknown} PaletteRun a command; it may answer with a PaletteRunResult
 * @typedef {object} PaletteActions
 * @property {(body: string) => void} [notice]
 * @property {() => string | undefined} lastTranscript
 * @property {PaletteRun} copyLast
 * @property {PaletteRun} correctLast
 * @property {PaletteRun} checkUpdates
 * @property {PaletteRun} openLog
 * @typedef {object} PaletteSession
 * @property {Electron.BrowserWindow} win
 * @property {Electron.BrowserWindow | null} [caller] the window to give focus back to
 * @property {boolean} ready
 * @property {boolean} executed
 * @property {boolean} [lostFocus]
 * @property {boolean} [dispatching]
 */
/**
 * @param {object} deps
 * @param {typeof import("./windows")} deps.windows
 * @param {Pick<typeof import("./pipeline"), "isPaletteIdle">} deps.pipeline
 * @param {Pick<typeof import("./history"), "list" | "search" | "isValidId">} deps.history
 * @param {Pick<typeof import("./settings"), "get">} deps.settings
 * @param {PaletteActions} deps.actions
 */
function createPalette({ windows, pipeline, history, settings, actions }) {
  /** @type {PaletteSession | null} */
  let session = null;
  function close(restore = false) {
    const old = session;
    session = null; // release synchronously, including while load is pending
    if (!old) return;
    if (!old.win.isDestroyed()) old.win.destroy();
    if (restore && !old.lostFocus) windows.restorePaletteCaller?.(old.caller);
  }
  function open() {
    if (!pipeline.isPaletteIdle() || windows.isWizardOpen?.()) {
      actions.notice?.(t("palette.busyNotice"));
      return false;
    }
    if (session) {
      if (session.ready) session.win.focus();
      return true;
    }
    const caller = windows.capturePaletteCaller?.();
    const win = windows.createPaletteWindow();
    /** @type {PaletteSession} */
    const current = { win, caller, ready: false, executed: false };
    session = current;
    win.on("closed", () => {
      if (session === current) session = null;
    });
    win.on("blur", () => {
      if (session !== current || !current.ready) return;
      // Preserve the dispatch latch while an action settles, but never reclaim
      // foreground from an app the user switched to in the meantime.
      current.lostFocus = true;
      if (!current.dispatching) close();
    });
    win.webContents.on("render-process-gone", () => {
      if (session === current) close();
    });
    (async () => {
      await windows.loadPalette(win);
    })()
      .then(() => {
        if (session !== current) return;
        if (!pipeline.isPaletteIdle() || windows.isWizardOpen?.()) {
          close();
          return;
        }
        current.ready = true;
        win.show();
        win.focus();
      })
      .catch(() => {
        if (session === current) close();
      });
    return true;
  }
  /** @param {Electron.WebContents} sender */
  function requireSender(sender) {
    if (!session || session.win.webContents !== sender) throw new Error("This command requires the palette window.");
    return session;
  }
  /**
   * @param {Electron.WebContents} sender
   * @param {unknown} value the search text, not yet validated
   */
  function query(sender, value) {
    requireSender(sender);
    const query = checkedQuery(value);
    const terms = query.toLocaleLowerCase().trim().split(/\s+/u).filter(Boolean);
    const navigation = t("palette.group.navigation"),
      actionsGroup = t("palette.group.actions");
    /** @type {IpcPaletteItem[]} */
    const commands = NAVIGATION.map(({ section, labelKey }) => ({
      id: `nav-${section}`,
      label: t(labelKey),
      group: navigation,
      keywords: `${section} settings preferences`,
    }));
    commands.push(
      { id: "copy", label: t("tray.copyLast"), group: actionsGroup, disabled: !actions.lastTranscript() },
      { id: "correct", label: t("palette.correctLast"), group: actionsGroup, disabled: !history.list()[0] },
      { id: "updates", label: t("rt.checkForUpdates"), group: actionsGroup },
      { id: "logs", label: t("settings.openLogs"), group: actionsGroup }
    );
    const items = commands.filter((command) => {
      const text = `${command.label} ${command.keywords || ""}`.toLocaleLowerCase();
      return terms.every((term) => text.includes(term));
    });
    const enabled = settings.get().history.enabled;
    const page = enabled ? history.search({ query, limit: 8 }) : { entries: [], total: 0 };
    const historyGroup = t("palette.group.history");
    items.push(
      ...page.entries.map(
        /** @param {IpcHistoryEntry} entry */ (entry) => ({
          id: "history",
          entryId: entry.id,
          label: entry.text.slice(0, 180),
          group: historyGroup,
        })
      )
    );
    // Always retain a route to the full, paged results and destructive controls.
    items.push({ id: "history-search", label: t("palette.openHistory"), group: historyGroup });
    const notice = !enabled
      ? t("palette.historyDisabled")
      : page.total
        ? t("palette.matches", { count: page.total, shown: 8 })
        : query
          ? t("palette.noMatches")
          : t("palette.noHistory");
    return { items, total: page.total, notice };
  }
  /**
   * @param {Electron.WebContents} sender
   * @param {IpcPayloadOf<IpcInvokeContract["palette:execute"]>} request unvalidated: checked below
   * @returns {Promise<IpcOk>}
   */
  async function execute(sender, request) {
    const current = requireSender(sender);
    if (!pipeline.isPaletteIdle()) {
      close();
      throw new Error(t("palette.busyExecute"));
    }
    if (!current.ready || current.executed) throw new Error(t("palette.alreadyAccepted"));
    if (!request || typeof request !== "object" || typeof request.id !== "string") throw new Error("Unknown command.");
    const query = checkedQuery(request.query);
    const nav = NAVIGATION.find(({ section }) => request.id === `nav-${section}`);
    /** @type {PaletteRun} */
    let run;
    if (nav) run = () => windows.openSettings({ section: nav.section });
    else if (request.id === "history-search") run = () => windows.openSettings({ section: "history", query });
    else if (request.id === "history") {
      const entry =
        history.isValidId(request.entryId) &&
        history.list().find(/** @param {IpcHistoryEntry} e */ (e) => e.id === request.entryId);
      if (!settings.get().history.enabled || !entry) throw new Error(t("palette.entryGone"));
      run = () => windows.openSettings({ section: "history", query, entryId: entry.id });
    } else if (request.id === "copy") {
      if (!actions.lastTranscript()) throw new Error(t("palette.nothingToCopy"));
      run = actions.copyLast;
    } else if (request.id === "correct") {
      if (!history.list()[0]) throw new Error(t("palette.nothingToCorrect"));
      run = actions.correctLast;
    } else if (request.id === "updates") run = actions.checkUpdates;
    else if (request.id === "logs") run = actions.openLog;
    else throw new Error("Unknown command.");
    current.executed = true; // synchronously latch before any asynchronous operation
    current.dispatching = true;
    try {
      const result = /** @type {PaletteRunResult} */ (await run());
      if (result?.ok === false) throw new Error(result.error || "The command failed.");
      if (session === current) close(!nav && ["copy", "updates"].includes(request.id));
      return { ok: true };
    } finally {
      // A failed session stays latched, but blur and Close still dismiss it.
      current.dispatching = false;
      if (session === current && current.lostFocus) close();
    }
  }
  /** @param {Electron.IpcMain} rawIpcMain */
  function install(rawIpcMain) {
    const ipcMain = guardIpc(rawIpcMain);
    // A throw becomes the { ok: false, error } answer (types/ipc-contract.d.ts).
    /** @type {<P, R>(fn: (sender: Electron.WebContents, payload: P) => R | Promise<R>) => (event: Electron.IpcMainInvokeEvent, payload: P) => Promise<R | IpcFailure>} */
    const answer = (fn) => async (event, payload) => {
      try {
        return await fn(event.sender, payload);
      } catch (error) {
        return { ok: false, error: /** @type {Error} */ (error).message };
      }
    };
    ipcMain.handle(
      "palette:open",
      answer((sender) => {
        if (!windows.paletteCaller(sender)) throw new Error(t("palette.openFromSettings"));
        return open() ? { ok: true } : { ok: false, error: t("palette.busy") };
      })
    );
    ipcMain.handle(
      "palette:query",
      answer((sender, value) => ({ ok: true, ...query(sender, value) }))
    );
    ipcMain.handle("palette:execute", answer(execute));
    ipcMain.handle(
      "palette:close",
      answer((sender) => {
        requireSender(sender);
        close(true);
        return { ok: true };
      })
    );
  }
  return {
    open,
    close,
    query,
    execute,
    install,
    isOpen: () => !!session,
    dismissForDictation: () => {
      if (!session) return false;
      close();
      return true;
    },
  };
}
module.exports = { createPalette };
