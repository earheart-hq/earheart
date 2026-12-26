// Settings, wizard, hotkeys, permissions and cleanup-prompt-offer IPC handlers.

const { SECRET_SECTIONS, ENCRYPTED_FIELD, withoutSecrets } = require("../secret-store");
const { guardIpc } = require("../ipc-guard");
const { serviceOrigin } = require("../services/service-url");
const { localPractice, practice } = require("../wizard-practice");
const { withRetry } = require("../util/retry");
const { enqueueCommit } = require("./commit-queue");

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>} a page's object, its fields not checked yet
 */
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// A form save (Settings window or wizard) sends `{ settings, baseline,
// clearKeys }`: the settings it spread from the snapshot it opened with, the
// values of the shared fields below as it last saw them from main, and the
// sections whose saved API key the user chose to remove (Settings only: the
// wizard never shows a key, so commitSettings ignores it there).
/**
 * @param {unknown} request the page's, unvalidated
 * @returns {{next: IpcSettings, baseline: IpcSettings, clearKeys: string[]}}
 */
function parseCommitRequest(request) {
  if (!isPlainObject(request) || !isPlainObject(request.settings)) {
    throw new Error("invalid settings request");
  }
  return {
    next: request.settings,
    baseline: isPlainObject(request.baseline) ? request.baseline : {},
    clearKeys: Array.isArray(request.clearKeys)
      ? SECRET_SECTIONS.filter((section) => request.clearKeys.includes(section))
      : [],
  };
}

// The forms never hold a saved API key (settings:get leaves keys out), so an
// empty or missing key in a save means "keep the saved one". A typed key
// replaces it; an explicit clear removes it. A saved key belongs to the server
// it was saved for, so moving a section to another origin without typing a
// key removes it too, rather than sending it to the new server: `dropped`
// names those sections (that had a key, readable or not), for Settings to
// ask for the key again. `unreadable` is the sections whose stored key could
// not be decrypted (settings.keyStorage).
/**
 * @param {IpcSettings} candidate
 * @param {IpcSettings} previous
 * @param {string[]} clearKeys
 * @param {string[]} [unreadable]
 * @returns {{settings: IpcSettings, dropped: string[]}}
 */
function withResolvedKeys(candidate, previous, clearKeys, unreadable = []) {
  const out = { ...candidate };
  /** @type {string[]} */
  const dropped = [];
  for (const section of SECRET_SECTIONS) {
    if (!isPlainObject(out[section])) continue;
    const { apiKeySet: _status, [ENCRYPTED_FIELD]: _blob, ...rest } = out[section];
    const typed = typeof rest.apiKey === "string" ? rest.apiKey.trim() : "";
    const saved = previous[section]?.apiKey || "";
    if (typed) rest.apiKey = typed;
    else if (clearKeys.includes(section)) rest.apiKey = "";
    else if (serviceOrigin(rest.baseUrl) !== serviceOrigin(previous[section]?.baseUrl)) {
      if (saved || unreadable.includes(section)) dropped.push(section);
      rest.apiKey = "";
    } else rest.apiKey = saved;
    out[section] = rest;
  }
  return { settings: out, dropped };
}

// Fields both a form and main write: the output mode (tray radios) and update
// reminders ("Don't remind me" on the update prompt). Main changed one while
// the form was open when the live value differs from the form's baseline;
// that change wins, otherwise the form's value (edited or not) is saved. Once
// the form has applied the settings:changed broadcast its baseline moves on,
// so the user can change the field again.
/**
 * A field both a form and main write: `read` its value from settings, `write`
 * the live one (merged with what the form last saw, `seen`) into a save.
 *
 * @typedef {object} SharedField
 * @property {string} name
 * @property {"array" | "string" | "boolean"} type
 * @property {(cfg: IpcSettings) => unknown} read
 * @property {(cfg: IpcSettings, live: IpcSettings, seen: unknown) => IpcSettings} write
 */

/**
 * @param {Pick<import("../ipc-guard").IpcDeps, "settings" | "mergeVocabulary" | "mergeAliases" | "mergeSnippets">} deps
 * @returns {SharedField[]}
 */
function buildSharedFields({ settings, mergeVocabulary, mergeAliases, mergeSnippets }) {
  /** @type {SharedField[]} */
  const SHARED_FIELDS = [
    {
      name: "dictionary",
      type: "array",
      read: (cfg) => cfg.cleanup?.dictionary || [],
      write: (cfg, live, seen) => ({
        ...cfg,
        cleanup: {
          ...cfg.cleanup,
          dictionary: mergeVocabulary(seen, cfg.cleanup?.dictionary, live.cleanup?.dictionary),
        },
      }),
    },
    {
      // Explicit aliases (#335), merged per heard form like the dictionary is
      // per term: the correction window adds them while Settings may be open.
      name: "aliases",
      type: "array",
      read: (cfg) => cfg.cleanup?.aliases || [],
      write: (cfg, live, seen) => ({
        ...cfg,
        cleanup: {
          ...cfg.cleanup,
          aliases: mergeAliases(seen, cfg.cleanup?.aliases, live.cleanup?.aliases),
        },
      }),
    },
    {
      // Text snippets (#334), merged per snippet id: Settings and the wizard
      // each hold a copy, and a trigger clash between two windows' additions
      // throws, so that save fails whole and the live snippets stay.
      name: "snippets",
      type: "array",
      read: (cfg) => cfg.snippets || [],
      write: (cfg, live, seen) => ({ ...cfg, snippets: mergeSnippets(seen, cfg.snippets, live.snippets) }),
    },
    {
      // Appearance (#348) is edited only in Settings; the wizard carries the
      // value it opened with. A save elsewhere since then wins over that copy.
      name: "appearance",
      type: "string",
      read: (cfg) => cfg.appearance,
      write: (cfg, live) => ({ ...cfg, appearance: live.appearance }),
    },
    {
      // UI language (#349): edited only in Settings, carried by the wizard.
      name: "uiLanguage",
      type: "string",
      read: (cfg) => cfg.uiLanguage,
      write: (cfg, live) => ({ ...cfg, uiLanguage: live.uiLanguage }),
    },
    {
      name: "outputMode",
      type: "string",
      // Compared as the mode delivery performs, so retiring the legacy
      // { mode: "paste", restoreClipboard: false } encoding counts as a change.
      read: (cfg) => (cfg.output ? settings.effectiveOutputMode(cfg.output) : undefined),
      // Keep main's restoreClipboard with its mode: the pair is what decides
      // whether "paste" restores the clipboard (main/output/deliver.js).
      write: (cfg, live) => ({
        ...cfg,
        output: { ...cfg.output, mode: live.output.mode, restoreClipboard: live.output.restoreClipboard },
      }),
    },
    {
      name: "remind",
      type: "boolean",
      read: (cfg) => cfg.updates?.remind !== false,
      write: (cfg, live) => ({ ...cfg, updates: { ...cfg.updates, remind: live.updates.remind } }),
    },
  ];
  return SHARED_FIELDS;
}

// Only project edits onto live settings. A second window can be editing even
// the same section, and early exit may leave whole steps untouched.
const WIZARD_FIELDS = [
  ["hotkey"],
  ["output", "mode"],
  ["output", "restoreClipboard"],
  ["cleanup", "enabled"],
  ["cleanup", "builtin", "model"],
  ["cleanup", "style"],
  ["audio", "deviceId"],
  ["audio", "micMode"],
  ["audio", "micIncludeBluetooth"],
  ["audio", "micIncludeVirtual"],
  ["audio", "duckOtherAudio"],
  ["audio", "duckLevelPercent"],
  ["activationMode"],
  ["output", "singleLine"],
  ["audio", "recordSounds"],
  ["stt", "livePreview", "enabled"],
  ["history", "enabled"],
  ["usage", "enabled"],
  ["startOnBoot"],
  ["cleanup", "dictionary"],
  ["cleanup", "vocabPacks"],
];

/**
 * @param {IpcSettings} next
 * @param {IpcSettings} live
 * @param {IpcSettings} original the unchanged values from settings:get
 * @param {import("../ipc-guard").IpcDeps["mergeVocabulary"]} merge
 * @returns {IpcSettings}
 */
function withWizardOwned(next, live, original, merge) {
  const out = { ...live };
  for (const path of WIZARD_FIELDS) {
    /** @type {unknown} */
    let source = next;
    for (const key of path.slice(0, -1)) source = isPlainObject(source) ? source[key] : undefined;
    // Every path names at least its leaf.
    const leaf = /** @type {string} */ (path.at(-1));
    if (!isPlainObject(source) || !Object.hasOwn(source, leaf) || source[leaf] === undefined) continue;
    const before = path.reduce((obj, key) => obj?.[key], original);
    // Output follows the tray, including a change the user deliberately
    // reverts. Its moving baseline is reconciled separately below.
    if (leaf !== "mode" && leaf !== "restoreClipboard" && source[leaf] === before) continue;
    let target = out;
    for (const key of path.slice(0, -1)) {
      target[key] = { ...target[key] };
      target = target[key];
    }
    if (leaf === "vocabPacks") {
      target[leaf] = merge(before, source[leaf], target[leaf]);
    } else {
      target[leaf] = source[leaf];
    }
  }
  return out;
}

// Cleanup consent belongs to the provider shown in Words. Check the full
// destination, since two services can share an origin. Older forms without
// a wizard baseline can retain an active service but cannot switch one on.
/** @param {IpcSettings} cleanup @param {IpcSettings} live @param {IpcSettings} draft @param {IpcSettings} baseline */
function needsCleanupReview(cleanup, live, draft, baseline) {
  if (cleanup?.engine !== "remote" || cleanup.enabled === false) return false;
  // Settings may have enabled the same service while Review still says Off.
  if (draft.cleanup?.enabled === false) return true;
  const reviewed = baseline.wizard?.cleanup ?? (live.cleanup.enabled ? draft.cleanup : undefined);
  return reviewed?.engine !== "remote" || reviewed.baseUrl !== cleanup.baseUrl || reviewed.model !== cleanup.model;
}

// The sections an open form takes from a settings:changed event (see
// applySettingsChange in renderer/settings.js and renderer/wizard.js). Only
// these are sent, so API keys never ride the event; no renderer ever holds a
// saved key (see withoutSecrets).
const FORM_SYNC_KEYS = ["output", "updates", "overlay", "customModels"];

/**
 * @param {IpcSettings} cfg
 * @returns {IpcFormSync}
 */
function formSyncFields(cfg) {
  return {
    ...Object.fromEntries(FORM_SYNC_KEYS.map((key) => [key, cfg[key]])),
    recordings: { keep: cfg.recordings?.keep === true },
    dictionary: cfg.cleanup?.dictionary || [],
    aliases: cfg.cleanup?.aliases || [],
    snippets: cfg.snippets || [],
  };
}

// The settings fields applyHotkeys registers. One that fails to register is
// not saved: disk keeps the working value, the form keeps the attempt.
const HOTKEY_FIELDS = ["hotkey", "pauseHotkey", "discardHotkey", "correctHotkey", "paletteHotkey"];

/**
 * @param {IpcSettings} base
 * @param {IpcSettings} source
 * @param {string[]} fields
 * @returns {IpcSettings}
 */
function withFields(base, source, fields) {
  const result = { ...base };
  for (const field of fields) {
    result[field] = source[field];
  }
  return result;
}

/**
 * What the settings handlers ask the rest of the app (main/main.js).
 *
 * @typedef {object} SettingsHooks
 * @property {(cfg: IpcSettings) => IpcHotkeyStatus} applyHotkeys register the hotkeys `cfg` names
 * @property {(on: boolean) => void} [suspendHotkeys] while a hotkey field captures a combination
 * @property {() => IpcHotkeyStatus | null} [getHotkeyStatus] the last registration
 * @property {() => IpcCommandCapabilities} [getCommandCapabilities]
 */

/**
 * @param {import("../ipc-guard").IpcDeps} deps
 * @param {SettingsHooks} hooks
 */
function registerSettingsIpc(deps, hooks) {
  const {
    ipcMain: rawIpcMain,
    app,
    settings,
    windows,
    i18n,
    tray,
    autostart,
    deliver,
    engines,
    logger,
    isWaylandSession,
    mergeVocabulary,
    mergeAliases,
    mergeSnippets,
    validateSnippets,
    CLEANUP_STYLES,
    FORMATTING_STYLES,
    wrap,
    describeFailure,
  } = deps;
  const { applyHotkeys, suspendHotkeys, getHotkeyStatus, getCommandCapabilities } = hooks;
  const ipcMain = guardIpc(rawIpcMain);

  const sharedFields = buildSharedFields({ settings, mergeVocabulary, mergeAliases, mergeSnippets });

  // Settings only main writes, which no form edits: the dragged overlay position
  // (main/windows.js), custom model definitions (models:add/remove-custom) and
  // the updater's bookkeeping. A form's copy of them can only be stale, so the
  // live value always wins.
  /**
   * @param {IpcSettings} next
   * @param {IpcSettings} live
   * @param {IpcSettings} baseline the shared fields as the form last saw them
   * @returns {IpcSettings}
   */
  function withMainOwned(next, live, baseline) {
    /** @type {IpcSettings} */
    let out = { ...next, overlay: live.overlay, customModels: live.customModels };
    if (live.updates) {
      out.updates = {
        ...next.updates,
        skippedVersion: live.updates.skippedVersion,
        lastSeenVersion: live.updates.lastSeenVersion,
        lastCheckedAt: live.updates.lastCheckedAt,
      };
    }
    for (const field of sharedFields) {
      const seen = baseline[field.name];
      if (field.type === "array" ? !Array.isArray(seen) : typeof seen !== field.type) continue;
      // Arrays reconcile per-term edits; scalars only need a write when changed.
      if (field.type === "array" || field.read(live) !== seen) out = field.write(out, live, seen);
    }
    return out;
  }

  // Push the start-on-boot choice to the OS, swallowing failures (e.g. a
  // read-only autostart dir) so a save never fails over a login-item glitch.
  /** @param {IpcSettings} cfg */
  function applyAutostart(cfg) {
    try {
      autostart.apply(cfg.startOnBoot);
    } catch (err) {
      logger.warn(`could not apply start-on-boot: ${/** @type {Error} */ (err).message}`);
    }
  }

  // The OS owns the current state. A user can disable a login item outside
  // Earheart without changing the last value written to settings.json.
  /** @param {IpcSettings} cfg */
  function readAutostart(cfg) {
    try {
      cfg.startOnBoot = autostart.isEnabled();
    } catch {
      // Fall back to the stored value if the OS query fails.
    }
  }

  // Every successful save, from any writer, reaches the open forms (so they
  // show a tray or updater change) and rebuilds the tray menu (so its radios
  // show a form change).
  settings.onChanged(({ previous, current }) => {
    windows.sendToForms("settings:changed", {
      previous: formSyncFields(previous),
      current: formSyncFields(current),
    });
    tray.refresh();
  });

  // The effective UI locale reaches every window, forms and overlay alike,
  // through this narrow channel — never through settings, which carry keys.
  // Only a locale that actually changed after a successful save is pushed.
  i18n.onChange((state) => {
    windows.broadcast("i18n:changed", state);
    windows.retitle();
    tray.refresh();
  });
  ipcMain.handle("i18n:get", () => i18n.snapshot());

  ipcMain.handle("settings:get", () => {
    const cfg = settings.get();
    readAutostart(cfg);
    // Keys stay in main: the form learns only which ones are set.
    const { settings: shown, keys } = withoutSecrets(cfg);
    return {
      settings: shown,
      keys,
      defaults: settings.DEFAULTS,
      platform: process.platform,
      // A Wayland session, where hotkeys depend on the shortcuts portal:
      // Settings and the wizard show the desktop-shortcut notes only there.
      wayland: process.platform === "linux" && isWaylandSession(),
      version: app.getVersion(),
      // The last hotkey registration (launch or save), so Settings can show a
      // shortcut that failed at launch as soon as it opens. Read-only: asking
      // never re-registers anything.
      hotkeyStatus: getHotkeyStatus?.() ?? null,
      // What voice commands can do on this OS (main/commands): reading the
      // selection and applying a result. Static facts for the Commands section.
      commandCapabilities: getCommandCapabilities?.() ?? null,
      // Whether API keys are encrypted at rest (or why not), for the note
      // under the API key fields. Status only — never a key or ciphertext.
      keyStorage: settings.keyStorage(),
      // A new default system prompt this user hasn't decided on yet, if any
      // (settings.cleanupPromptOffer): Settings → Words → System prompt offers it.
      promptOffer: settings.cleanupPromptOffer(cfg),
      // Formatting styles for the destination rules (#336): id/label/hint.
      formattingStyles: FORMATTING_STYLES.map(({ id, label, hint }) => ({ id, label, hint })),
      cleanupStyles: CLEANUP_STYLES.map(({ id, label, hint, sampling }) => ({
        id,
        label,
        hint,
        sampling,
      })),
    };
  });

  // The one commit path for both forms. Main-side writers save while a form
  // is open, so the form's payload is merged with the live settings first
  // (withMainOwned), then hotkeys are applied before persisting so a rejected
  // shortcut never reaches disk.
  /**
   * @param {unknown} request the page's form save
   * @param {{wizard?: boolean}} [options]
   */
  const commitSettings = (request, { wizard = false } = {}) => {
    const parsed = parseCommitRequest(request);
    const { next, baseline } = parsed;
    // The wizard manages no API key, so it can't remove one (ipc-payloads.js
    // also refuses a wizard:complete that names any).
    const clearKeys = wizard ? [] : parsed.clearKeys;
    const previous = settings.get();
    // Project before reconciliation: an unseen output-mode change must still
    // win, and vocabulary must reconcile from live values, not the snapshot.
    const prepared = wizard ? withWizardOwned(next, previous, baseline.wizard || {}, mergeVocabulary) : next;
    // Inside the serialized commit, after any keyring wait and before changing
    // hotkeys, settings or the login item. Every wizard save goes through here.
    if (wizard && needsCleanupReview(prepared.cleanup, previous, next, baseline)) {
      /** @type {IpcWizardCommitFailure} */
      const response = { ok: false, error: i18n.t("wizard.cleanupChanged"), cleanupChanged: true };
      return { response, hotkeyResults: null };
    }
    // History can activate a previously dormant Keep recordings preference.
    // Check exactly what Review showed, even if a Settings save beat its event.
    if (
      wizard &&
      deps.recordings.shouldKeep(prepared) &&
      !deps.recordings.shouldKeep(previous) &&
      (baseline.wizard?.recordings?.keep !== true || !deps.recordings.shouldKeep(next))
    ) {
      /** @type {IpcWizardCommitFailure} */
      const response = { ok: false, error: i18n.t("wizard.retentionChanged"), retentionChanged: true };
      return { response, hotkeyResults: null };
    }
    const changeLoginItem =
      !wizard || (typeof next.startOnBoot === "boolean" && next.startOnBoot !== baseline.wizard?.startOnBoot);
    if (!changeLoginItem) readAutostart(prepared);
    const { settings: candidate, dropped: droppedKeys } = withResolvedKeys(
      withMainOwned(prepared, previous, baseline),
      previous,
      clearKeys,
      settings.keyStorage()?.unreadable || []
    );
    // Snippets (#334) are checked before anything else happens: a rejected
    // list throws here, with no hotkey changed and nothing written. A request
    // without the key (an older form) keeps what is saved.
    candidate.snippets = Array.isArray(candidate.snippets)
      ? validateSnippets(candidate.snippets, { trusted: previous.snippets })
      : previous.snippets;
    const hotkeyResults = applyHotkeys(candidate);
    const rejectedFields = HOTKEY_FIELDS.filter((field) => {
      const result = hotkeyResults[field];
      return result && !result.ok && !result.empty;
    });
    const persistedCandidate = withFields(candidate, previous, rejectedFields);
    // A discard hotkey that had to yield its key to a pair slot is cleared
    // (#286); saving the old key back would put the clash on disk.
    if (hotkeyResults.discardHotkey?.cleared) persistedCandidate.discardHotkey = "";

    let saved;
    try {
      // A removed or dropped key goes from disk even if it couldn't be read.
      saved = settings.save(persistedCandidate, { forgetKeys: [...clearKeys, ...droppedKeys] });
    } catch (err) {
      // The disk still contains `previous`, so put the live shortcuts back in
      // the same state before surfacing the write failure to the renderer.
      try {
        const rollback = applyHotkeys(previous);
        const failures = HOTKEY_FIELDS.map((field) => rollback[field])
          .filter((result) => result && !result.ok)
          .map((result) => result.error);
        if (failures.length) {
          logger.warn(`could not restore hotkeys after settings save failed: ${failures.join("; ")}`);
        }
      } catch (rollbackError) {
        logger.warn(
          `could not restore hotkeys after settings save failed: ${/** @type {Error} */ (rollbackError).message}`
        );
      }
      throw err;
    }

    // Disk keeps only working values; the form keeps the attempted values so
    // the user can see each error and correct the field without re-entering it.
    const responseSettings = withoutSecrets(withFields(saved, candidate, rejectedFields));
    if (changeLoginItem) applyAutostart(saved);
    return {
      hotkeyResults,
      response: {
        settings: responseSettings.settings,
        keys: responseSettings.keys,
        keyStorage: settings.keyStorage(),
        // Sections whose saved key this save removed because their server
        // changed: Settings says the key must be entered again.
        droppedKeys,
        hotkey: hotkeyResults.hotkey,
        pauseHotkey: hotkeyResults.pauseHotkey,
        discardHotkey: hotkeyResults.discardHotkey,
        correctHotkey: hotkeyResults.correctHotkey,
        paletteHotkey: hotkeyResults.paletteHotkey,
        // The voice command hotkey (#344) is bound by main's settings.onChanged
        // reaction (main/main.js), which ran inside save(), so its result is
        // the current status. A key that fails to register stays saved, as one
        // that fails at launch does.
        commandsHotkey: getHotkeyStatus?.()?.commandsHotkey,
      },
    };
  };

  // A hotkey field in Settings or the wizard is capturing a new combination:
  // the global hotkeys stand down until every capturing window is done, so
  // the keys reach the field instead of starting a dictation. A window whose
  // page goes away mid-capture (closed, crashed, reloaded) never sends the
  // end, so that counts as done too, or the hotkeys would stay released.
  /** @type {Set<Electron.WebContents>} */
  const capturing = new Set();
  /** @type {WeakSet<Electron.WebContents>} */
  const watched = new WeakSet();
  /** @param {Electron.WebContents} contents */
  const endCapture = (contents) => {
    if (capturing.delete(contents)) suspendHotkeys?.(capturing.size > 0);
  };
  ipcMain.on("hotkeys:capture", (event, active) => {
    const contents = event.sender;
    if (!watched.has(contents)) {
      watched.add(contents);
      // One call per event: WebContents.on is typed per event name.
      const end = () => endCapture(contents);
      contents.on("destroyed", end);
      contents.on("render-process-gone", end);
      contents.on("did-navigate", end);
    }
    if (active === true) capturing.add(contents);
    else capturing.delete(contents);
    suspendHotkeys?.(capturing.size > 0);
  });

  // Encrypt the keys a commit will save before it runs (safeStorage is
  // async-only): commitSettings itself stays synchronous from reading the
  // live settings to the save and any hotkey rollback. Both run inside one
  // queued commit (enqueueCommit), so a later request never commits ahead of
  // one still waiting on the keyring. Also retries a saved key that failed to
  // encrypt earlier.
  /** @param {unknown} request the page's form save */
  const sealCommitKeys = async (request) => {
    const { next, clearKeys } = parseCommitRequest(request);
    await settings.sealKeys(withResolvedKeys(next, settings.get(), clearKeys).settings);
  };

  // A failed save is answered { ok: false, error }, worded for the form (a
  // coded refusal or write failure, else the generic text); the raw message,
  // which can quote the settings path, goes to the log.
  /** @param {unknown} err */
  const describeSaveFailure = (err) => describeFailure(err, "settings save failed");

  ipcMain.handle(
    "settings:save",
    wrap(
      (_event, request) =>
        enqueueCommit(async () => {
          await sealCommitKeys(request);
          return commitSettings(request).response;
        }),
      describeSaveFailure
    )
  );

  // Whether the Settings page has a change still to apply (waiting on its
  // pause, or a save in flight), so a quit or an update install waits for it
  // to land first (main/windows.js requestSettingsClose).
  ipcMain.on("settings:dirty", (event, dirty) => windows.setSettingsDirty(event.sender, dirty));

  // Settings closed (or was flushed for a quit, an update install or the
  // wizard) with a snippet draft open that couldn't be saved: a required
  // field empty, or one the snippet rules refuse. Logged as a fact only; the
  // draft's text never reaches the log.
  ipcMain.on("settings:draft-dropped", () =>
    logger.warn("Settings closed with an unfinished snippet draft; it was not saved")
  );

  // Only a successful save arms the focused wizard for private practice.
  /** @type {Electron.WebContents | null} */
  let armed = null;
  /** @type {{controller: AbortController, work: ReturnType<typeof practice> | null} | null} */
  let take = null;
  /** @type {AbortController | null} */
  let preparation = null;
  function cancelPractice() {
    preparation?.abort();
    take?.controller.abort();
  }
  function disarm() {
    armed = null;
    cancelPractice();
  }
  ipcMain.on("wizard:cancel-practice", (event) => {
    if (event.sender === armed) cancelPractice();
  });
  // Review checks files on disk. Before inviting the user to speak, load
  // those files into the actual worker. Only the saved local model qualifies.
  /** @param {Electron.WebContents} sender @returns {Promise<IpcPracticeReadiness>} */
  async function preparePractice(sender) {
    const active = () => sender === armed && sender.isFocused();
    if (!active() || (take && !take.controller.signal.aborted)) return { state: "inactive" };
    preparation?.abort();
    const controller = new AbortController();
    preparation = controller;
    const { signal } = controller;
    try {
      if (take?.work) await take.work.catch(() => {});
      if (signal.aborted || !active()) return { state: "inactive" };
      const cfg = settings.get();
      if (!localPractice(cfg)) return { state: "localOnly" };
      const modelId = cfg.stt.builtin.model;
      /** @returns {IpcPracticeReadiness} */
      const missing = () => ({ state: deps.isDownloading("stt", modelId) ? "downloading" : "missing", modelId });
      if (!engines.getSttReadiness(cfg.stt).ok) return missing();
      try {
        await withRetry(() => engines.ensureStt(modelId), { signal, stale: () => !active() });
      } catch {
        if (signal.aborted || !active()) return { state: "inactive" };
        return engines.getSttReadiness(cfg.stt).ok ? { state: "loadFailed", modelId } : missing();
      }
      if (signal.aborted || !active()) return { state: "inactive" };
      const live = settings.get();
      if (!localPractice(live)) return { state: "localOnly" };
      if (live.stt.builtin.model !== modelId) return { state: "changed" };
      if (!engines.getSttReadiness(live.stt).ok) return missing();
      return {
        state: "ready",
        modelId,
        cleanupId: live.cleanup.enabled ? live.cleanup.builtin.model : undefined,
        cleanupReady: !live.cleanup.enabled || engines.getCleanupReadiness(live.cleanup).ok,
      };
    } finally {
      if (preparation === controller) preparation = null;
    }
  }
  ipcMain.handle(
    "wizard:prepare-practice",
    wrap(({ sender }) => preparePractice(sender))
  );
  ipcMain.handle(
    "wizard:practice",
    wrap(async ({ sender }, samples) => {
      const available = () => sender === armed && armed?.isFocused();
      // A discarded decode can outlive its wizard window. Allow one successor
      // to wait for that worker, but never queue behind another waiting take.
      if (!available() || (take && (!take.controller.signal.aborted || !take.work))) {
        throw new Error("Practice unavailable");
      }
      const previous = take?.work;
      const controller = new AbortController();
      take = { controller, work: null };
      try {
        if (previous) {
          await previous.catch(() => {}); // The original request owns its result.
          controller.signal.throwIfAborted();
          if (!available()) throw new Error("Practice unavailable");
        }
        take.work = practice(deps, settings.get(), samples, controller.signal, (stage) => {
          if (!controller.signal.aborted && available()) sender.send("wizard:practice-stage", stage);
        });
        return await take.work;
      } finally {
        if (take?.controller === controller) take = null;
      }
    })
  );
  ipcMain.on("wizard:exit", (event, { section }) => {
    if (event.sender !== armed) return;
    disarm();
    if (section) windows.openSettings({ fromWizard: true, section });
    windows.closeWizard();
  });

  ipcMain.handle(
    "wizard:complete",
    wrap(
      (event, request) =>
        enqueueCommit(async () => {
          await sealCommitKeys(request);
          const { response, hotkeyResults } = commitSettings(request, { wizard: true });
          if (!hotkeyResults?.hotkey.ok) return response;
          if (!request.action) {
            windows.openSettings({ fromWizard: true });
            windows.closeWizard();
            return response;
          }
          const cfg = response.settings;
          const externalSpeech = cfg.stt.engine !== "builtin";
          const externalCleanup = cfg.cleanup.enabled && cfg.cleanup.engine !== "builtin";
          // Settings can switch providers or remove the model after Review loads.
          const missing = !engines.getSttReadiness(cfg.stt).ok;
          const localReady = !missing && !externalSpeech && !externalCleanup;
          const canPractice = request.action === "practice" && localReady;
          if (canPractice) {
            const sender = event.sender;
            armed = sender;
            sender.once("destroyed", () => {
              if (armed === sender) disarm();
            });
          }
          if (canPractice || (request.action === "finish" && localReady)) {
            // Refresh a Settings window that launched a rerun without raising it.
            windows.sendToSettings("settings:navigate", { fromWizard: true, section: undefined, model: false });
          } else {
            windows.openSettings({
              fromWizard: true,
              section: missing || externalSpeech ? "stt" : externalCleanup ? "cleanup" : undefined,
              model: missing,
            });
          }
          if (!canPractice) windows.closeWizard();
          return response;
        }),
      describeSaveFailure
    )
  );

  // Settings → System → Help: re-run the setup wizard on demand. The wizard
  // itself doesn't change anything until it is completed.
  ipcMain.handle("wizard:open", () => {
    windows.openWizard();
  });

  // Settings → Dictation: report whether auto-paste is allowed, and which
  // permission blocks it, so the UI can re-check silently.
  ipcMain.handle("permissions:accessibility-check", () => deliver.checkPastePermissions());

  // Get the user back into a working auto-paste state on macOS.
  ipcMain.handle("permissions:accessibility-fix", () => deliver.fixPastePermissions());

  // Skipping still persists the defaults so the wizard only ever runs once.
  // A failed write is answered like a failed save, and the wizard stays open.
  ipcMain.handle(
    "wizard:skip",
    wrap(
      () =>
        enqueueCommit(() => {
          const saved = settings.save(settings.get());
          windows.openSettings(!engines.getSttReadiness(saved.stt).ok ? { section: "stt", model: true } : undefined);
          windows.closeWizard();
          return withoutSecrets(saved);
        }),
      describeSaveFailure
    )
  );

  // The user's answer to the new-default-prompt offer: "use" switches to the
  // new default, "keep" leaves their prompt. Either way this default is
  // decided and not offered again. Saved at once, not with the form, so the
  // answer holds even if they close Settings without saving.
  ipcMain.handle(
    "cleanup:prompt-offer",
    wrap((_event, { decision } = /** @type {{decision?: string}} */ ({})) => {
      if (decision !== "use" && decision !== "keep") throw new Error(`unknown decision: ${decision}`);
      return enqueueCommit(() => {
        const cfg = settings.get();
        const offer = settings.cleanupPromptOffer(cfg);
        /**
         * @param {{systemPrompt: string, promptOfferDecided: string}} c settings.cleanup
         * @returns {IpcOk & {systemPrompt: string, promptOfferDecided: string}}
         */

        const answer = (c) => ({ ok: true, systemPrompt: c.systemPrompt, promptOfferDecided: c.promptOfferDecided });
        if (!offer) return answer(cfg.cleanup);
        const cleanupCfg = { ...cfg.cleanup, promptOfferDecided: offer.id };
        if (decision === "use") cleanupCfg.systemPrompt = settings.DEFAULTS.cleanup.systemPrompt;
        const saved = settings.save({ ...cfg, cleanup: cleanupCfg });
        return answer(saved.cleanup);
      });
    })
  );
}

module.exports = { registerSettingsIpc, isPlainObject };
