// Settings: window startup, navigation and wizard handoff, system controls and updates.

import { $, loadedReply } from "../forms/dom.js";
import { unsavedEdits, withEdits } from "../forms/settings-form.js";
import {
  baseline,
  current,
  formBaseline,
  formReady,
  keyStorage,
  modelStatus,
  nextNavigation,
  platform,
  promptOffer,
  savedSetup,
  setBaseline,
  setCleanupStyles,
  setCurrent,
  setDefaults,
  setFormReady,
  setFormattingStyles,
  setKeyStorage,
  setModelStatus,
  setPlatform,
  setPromptOffer,
  setSavedSetup,
  settingsNavigation,
} from "./state.js";
import {
  DUCK_STATUS_REFRESH_MS,
  adoptKeys,
  cleanSettings,
  collect,
  flushSaves,
  formChanged,
  initMicrophonePolicy,
  markClean,
  openSection,
  populate,
  refreshDuckStatus,
  renderCommandCapabilities,
  renderHotkeyStatus,
  renderKeyStorage,
  renderMicPolicy,
  renderPromptOffer,
  renderStyleLabel,
  renderUrlWarnings,
  setSaveStatus,
  settingsChangesReady,
  showHotkeys,
  syncCleanupEnabled,
  syncStyleMode,
  updateVocabCount,
} from "../settings.js";
import { invokeSafe } from "./request.js";
import {
  modelDownloadKey,
  modelDownloads,
  populateModelSelect,
  refreshModels,
  seedModelDownloads,
  syncEngine,
} from "./models.js";
import { historyRender, navigateHistory, renderHistory } from "./history.js";
import { renderSnippets, snippetsList } from "./automation.js";

/* ---------- setup wizard ---------- */

// A change still on its way goes first: the wizard starts from what is saved.
$("open-wizard").addEventListener("click", async () => {
  await flushSaves();
  earheart.invoke("wizard:open");
});

/* ---------- error log ---------- */

$("open-logs").addEventListener("click", async () => {
  const el = $("open-logs-result");
  try {
    const result = await earheart.invoke("logs:open");
    if (result.ok) {
      // Main falls back when the OS has no app for .log files (common on
      // Windows): "revealed" = the file selected in the file manager,
      // "folder" = the logs directory, because nothing has faulted yet.
      el.textContent =
        result.action === "revealed"
          ? i18n.t("rt.logOpenedFolder")
          : result.action === "folder"
            ? i18n.t("rt.logNothingYet")
            : result.path;
      el.className = "status";
    } else {
      // Opening can fail (no default handler for .log); still show where it is.
      el.textContent = result.path ? i18n.t("rt.logOpenFailedAt", { path: result.path }) : result.error;
      el.className = "status err";
    }
  } catch (err) {
    // A bridge-level throw (e.g. a channel missing from the preload allowlist)
    // must surface here, not die as an unhandled rejection.
    el.textContent = i18n.t("rt.couldntOpenTheLogMessage", { message: i18n.errorText(err) });
    el.className = "status err";
  }
});

/* ---------- macOS auto-paste (Accessibility + Automation) permissions ---------- */

/** @param {string} text @param {string} [cls] */
function setAccessibilityStatus(text, cls = "status") {
  const el = $("accessibility-status");
  el.textContent = text;
  el.className = cls;
}

$("accessibility-fix").addEventListener("click", async () => {
  const btn = $("accessibility-fix");
  btn.disabled = true;
  // The check can sit on a macOS permission prompt for up to half a minute.
  setAccessibilityStatus(i18n.t("rt.accessibilityChecking"));
  try {
    const result = await invokeSafe("permissions:accessibility-fix");
    if (result.ok === false) setAccessibilityStatus(result.error, "status err");
    else {
      const { text, cls } = permissionFixStatus(result);
      setAccessibilityStatus(text, cls);
    }
  } finally {
    btn.disabled = false;
  }
});

// Re-check silently when the window regains focus, so the status updates from
// "turn Earheart on…" to confirmation once the user grants it in System
// Settings — without re-opening System Settings. Only meaningful after the user
// has clicked Fix (so an empty status stays empty).
window.addEventListener("focus", async () => {
  if (platform !== "darwin" || !$("accessibility-status").textContent) return;
  const check = await invokeSafe("permissions:accessibility-check");
  // A failed re-check keeps the status the Fix left.
  const status = check.ok === false ? null : permissionCheckStatus(check);
  if (status) setAccessibilityStatus(status.text, status.cls);
});

/** Where a settings:navigate (or the window's own URL, at load) points.
 * @typedef {{ fromWizard: boolean, section: string | null | undefined, model: boolean, query?: string | null, entryId?: string | null }} SettingsDestination */

// A jump asked for before the form loaded, taken once it has.
/** @type {SettingsDestination | null} */
let pendingNavigation = null;
/** @returns {import("./state.js").FormSnapshot} */
export function formSnapshot() {
  const fields = /** @type {NodeListOf<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>} */ (
    document.querySelectorAll("input, select, textarea")
  );
  // Only an <input> has `checked`; the others read as undefined, as they always did.
  return new Map([...fields].map((el) => [el, { value: el.value, checked: "checked" in el ? el.checked : undefined }]));
}
export function renderSetupBanner() {
  if (!savedSetup || !modelStatus) return;
  const speechId = savedSetup.stt.builtin?.model;
  const speech = modelStatus.stt.find((m) => m.id === speechId);
  const unavailable = savedSetup.stt.engine === "builtin" && !speech?.installed;
  $("wizard-banner-title").textContent = unavailable ? i18n.t("rt.setupSavedTitle") : i18n.t("rt.setupDoneTitle");
  $("wizard-saved-message").textContent = unavailable
    ? i18n.t("rt.setupSavedDownloadSpeech")
    : savedSetup.activationMode === "double-tap"
      ? i18n.t("rt.setupSavedDoubleTap", { hotkey: displayHotkey(savedSetup.hotkey) })
      : i18n.t("rt.setupSavedPressHotkey", { hotkey: displayHotkey(savedSetup.hotkey) });
  const id = savedSetup.cleanup.builtin?.model;
  const usesCleanup = savedSetup.cleanup.enabled && savedSetup.cleanup.engine === "builtin";
  const download = usesCleanup && modelDownloads.get(modelDownloadKey("cleanup", id));
  // From status, not only live events: a background cleanup download can fail
  // before this window subscribed to models:done.
  const cleanup = usesCleanup && modelStatus.cleanup.find((m) => m.id === id);
  // Follows the message above in the same line: hence the leading space.
  $("wizard-cleanup-progress").textContent = download
    ? ` ${i18n.t("rt.setupCleanupDownloading", { message: download.message })}`
    : cleanup && !cleanup.installed
      ? cleanup.error
        ? ` ${i18n.t("rt.setupCleanupFailed", { error: cleanup.error })}`
        : ` ${i18n.t("rt.setupCleanupMissing")}`
      : "";
}
i18n.onChange(renderSetupBanner);
/** @param {SettingsDestination} destination */
async function navigateSettings(destination) {
  const navigationVersion = nextNavigation();
  if (!formReady) {
    pendingNavigation = destination;
    return;
  }
  if (destination.fromWizard) {
    // The wizard saved: show what it saved, and keep every edit made here
    // that isn't saved yet, on screen AND in what Save stores (M1). Edits
    // live in three places: the controls (compared with formBaseline), the
    // hotkeys held only in `current` (compared with cleanSettings), and the
    // snippets (merged by id, like a change saved elsewhere).
    const before = formSnapshot();
    const dirty = new Map(
      [...before].filter(([id, value]) => JSON.stringify(value) !== JSON.stringify(formBaseline.get(id)))
    );
    // Set by markClean at the first load, which formReady (checked above) follows.
    const heldEdits = unsavedEdits(/** @type {IpcSettings} */ (cleanSettings), collect());
    const snippetBase = baseline.snippets;
    const editedSnippets = snippetsList();
    let data;
    try {
      data = await earheart.invoke("settings:get");
      // The IPC guard's refusal is { ok: false, error }, which the reply type leaves out.
      if (!data?.settings) throw i18n.refusal(/** @type {Partial<IpcFailure>} */ (data)?.error || i18n.t("rt.noReply"));
    } catch (err) {
      // The form keeps what it had; Save still merges with disk in main.
      setSaveStatus(i18n.t("rt.setupReloadFailed", { message: i18n.errorText(err) }), "err");
      return;
    }
    setSavedSetup(data.settings);
    setCurrent(structuredClone(data.settings));
    setBaseline(sharedBaseline(current));
    adoptKeys(data);
    setKeyStorage(data.keyStorage || keyStorage);
    await refreshModels();
    populate();
    renderPromptOffer();
    // Disk as the wizard left it is the new "clean"; the edits go back on top.
    markClean();
    setCurrent(withEdits(current, heldEdits));
    try {
      current.snippets = SnippetsLib.mergeSnippets(snippetBase, editedSnippets, current.snippets);
    } catch {
      // The lists clash: keep this window's and the old baseline, so Save
      // names the clash instead of dropping either side.
      current.snippets = editedSnippets;
      baseline.snippets = snippetBase;
    }
    for (const [el, value] of dirty) {
      el.value = value.value;
      // An <input>'s snapshot always has `checked`.
      if ("checked" in el) el.checked = /** @type {boolean} */ (value.checked);
    }
    showHotkeys();
    renderSnippets();
    // What the restored values drive.
    $("double-tap-window-field").hidden = $("activation-mode").value !== "double-tap";
    $("usage-off-hint").hidden = $("usage-enabled").checked;
    updateVocabCount();
    renderMicPolicy();
    renderKeyStorage();
    renderUrlWarnings();
    syncCleanupEnabled();
    renderStyleLabel();
    syncStyleMode();
    syncEngine("stt");
    syncEngine("cleanup");
    $("wizard-banner").hidden = false;
    // Edits made here before the wizard finished are applied on top of it.
    formChanged();
  }
  renderSetupBanner();
  // A missing section (null, undefined) is in no list: includes() says false.
  if (
    !["general", "live", "sound", "stt", "cleanup", "words", "snippets", "history", "usage", "advanced"].includes(
      /** @type {string} */ (destination.section)
    )
  )
    return;
  if (destination.section === "usage") {
    // History can change the scroll target above Usage; wait for it to settle.
    let history;
    do {
      history = historyRender;
      await history;
      if (navigationVersion !== settingsNavigation) return;
    } while (history !== historyRender);
  }
  // A pending new default prompt is what a Cleanup notification points at.
  const promptAnchor = destination.section === "cleanup" && promptOffer && !destination.model ? "group-prompt" : null;
  // One of the sections listed above.
  openSection(/** @type {string} */ (destination.section), {
    focusSection: true,
    ...(promptAnchor ? { page: "words", anchor: promptAnchor } : {}),
  });
  if (destination.section === "history" && typeof destination.query === "string") {
    return navigateHistory(destination.query, destination.entryId, navigationVersion);
  }
  if (destination.model && ["stt", "cleanup"].includes(/** @type {string} */ (destination.section))) {
    const target = $(`${destination.section}-model-manage`);
    target?.scrollIntoView({ block: "center" });
    target?.querySelector("button")?.focus({ preventScroll: true });
  }
}
earheart.on("settings:navigate", (destination) => navigateSettings(destination));
$("wizard-banner-dismiss").addEventListener("click", () => {
  $("wizard-banner").hidden = true;
});

/* ---------- updates ---------- */

// Last state pushed from main; drives what the action button does on click.
/** @type {IpcUpdateState | null} */
let updateState = null;

// The changes waiting in the update, version by version, so the decision is
// made on what's in it. Built as text nodes: the notes are published with the
// release and fetched over the network, so they never become markup. Kept up
// until the update is gone (unlike the overlay's summary, which steps aside
// once the download starts) — this is the page you come to to read them.
/** @param {IpcUpdateState["notes"]} entries */
function renderUpdateNotes(entries) {
  const box = $("update-notes");
  const blocks = (entries || []).flatMap((entry) => {
    const head = document.createElement("div");
    head.className = "notes-head";
    head.textContent = entry.date ? `v${entry.version} — ${entry.date}` : `v${entry.version}`;
    const list = document.createElement("ul");
    list.className = "notes";
    for (const text of entry.items) {
      const li = document.createElement("li");
      li.textContent = text;
      list.append(li);
    }
    return [head, list];
  });
  box.replaceChildren(...blocks);
  box.hidden = !blocks.length;
}

/** @param {IpcUpdateState} u */
function renderUpdateState(u) {
  updateState = u;
  const action = $("update-action");
  const status = $("update-status");
  renderUpdateNotes(u.status === "idle" ? [] : u.notes);
  $("update-bar").hidden = u.status !== "downloading";
  $("update-skip").hidden = !(u.status === "available" && u.method === "install");
  action.disabled = u.status === "checking" || u.status === "installing";
  status.className = "status";
  // One-shot outcomes announce; the ~1%-step download ticks must not spam
  // the screen-reader queue.
  status.setAttribute("aria-live", u.status === "downloading" ? "off" : "polite");

  switch (u.status) {
    case "checking":
      action.textContent = i18n.t("rt.checking");
      status.textContent = "";
      break;
    case "available":
      if (u.method === "install") {
        action.textContent = i18n.t("rt.updateToVlatest", { latest: u.latest });
      } else {
        action.textContent = i18n.t("rt.openDownloadPage");
        if (u.hint) $("update-hint").textContent = u.hint;
      }
      status.textContent = i18n.t("rt.versionLatestIsAvailable", { latest: u.latest });
      status.className = "status ok";
      break;
    case "downloading": {
      const pct = Math.round((u.progress?.fraction || 0) * 100);
      $("update-fill").style.width = `${pct}%`;
      action.textContent = i18n.t("rt.cancel");
      status.textContent = i18n.t("rt.downloadingPct", { pct });
      break;
    }
    case "ready":
      action.textContent = i18n.t("rt.restartToUpdateToVlatest", { latest: u.latest });
      status.textContent = i18n.t("rt.downloaded");
      status.className = "status ok";
      break;
    case "installing":
      action.textContent = i18n.t("rt.restarting");
      status.textContent = "";
      break;
    case "error":
      action.textContent = u.latest ? i18n.t("rt.retryUpdate") : i18n.t("rt.checkForUpdates");
      status.textContent = u.error || i18n.t("rt.updateFailed");
      status.className = "status err";
      break;
    default:
      // idle — leave any "Up to date ✓" set by a manual check in place
      action.textContent = i18n.t("rt.checkForUpdates");
  }
}

$("update-action").addEventListener("click", async () => {
  const u = /** @type {Partial<IpcUpdateState>} */ (updateState || { status: "idle" });
  if (u.status === "downloading") {
    earheart.invoke("updates:cancel");
  } else if (u.status === "ready") {
    earheart.invoke("updates:install");
  } else if (u.status === "available" || (u.status === "error" && u.latest)) {
    earheart.invoke("updates:apply");
  } else {
    const res = await earheart.invoke("updates:check");
    if (res.status === "idle") {
      $("update-status").textContent = i18n.t("rt.upToDate");
      $("update-status").className = "status ok";
    }
  }
});

$("update-skip").addEventListener("click", () => earheart.invoke("updates:skip"));

earheart.on("updates:state", renderUpdateState);
i18n.onChange(() => {
  if (updateState) renderUpdateState(updateState);
});

/* ---------- init ---------- */

// A failed load (a handler that threw, or the IPC guard's { ok: false, error }
// refusal) must not leave an interactive-looking form that does nothing:
// the pages go inert, nothing applies (formReady stays false), and the
// header status line says why with a Retry. Closing the window keeps
// working: an unloaded form has nothing to send.
/** @param {unknown} err */
function showLoadFailure(err) {
  console.error("Settings failed to load:", err);
  setFormReady(false);
  /** @type {HTMLElement} */ (document.querySelector("main")).inert = true;
  setSaveStatus(i18n.t("rt.settingsLoadFailed", { message: i18n.errorText(err) }), "err");
  if (!document.querySelector("header .load-retry")) {
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "ghost load-retry";
    retry.textContent = i18n.t("rt.retry");
    // Loads again in place: a page reload counts as navigating away, which
    // the window guard refuses (main/window-guard.js).
    retry.addEventListener("click", () => {
      retry.remove();
      /** @type {HTMLElement} */ (document.querySelector("main")).inert = false;
      setSaveStatus("");
      bootSettings();
    });
    $("save-status").after(retry);
  }
}

export async function bootSettings() {
  try {
    const data = loadedReply(await earheart.invoke("settings:get"), "settings", i18n.t);
    setCurrent(data.settings);
    setBaseline(sharedBaseline(current));
    setDefaults(data.defaults);
    setPlatform(data.platform);
    setHotkeyPlatform(platform);
    showForPlatform(document, { platform, wayland: data.wayland });
    setCleanupStyles(data.cleanupStyles || []);
    setFormattingStyles(data.formattingStyles || []);
    setPromptOffer(data.promptOffer || null);
    setKeyStorage(data.keyStorage || null);
    adoptKeys(data);
    // A hotkey that failed at launch shows now, not after a Save — and before
    // the update and model round-trips below.
    renderHotkeyStatus(data.hotkeyStatus);
    renderCommandCapabilities(data.commandCapabilities);
    // The Accessibility permission only exists on macOS.
    if (platform === "darwin") $("accessibility-field").hidden = false;
    $("version").textContent = `v${data.version}`;
    // The update card is optional: its failure must not block the form.
    try {
      renderUpdateState(loadedReply(await earheart.invoke("updates:get"), "status", i18n.t));
    } catch (err) {
      console.warn("update state unavailable:", err);
    }
    setModelStatus(loadedReply(await earheart.invoke("models:status"), "stt", i18n.t));
    seedModelDownloads();
    populateModelSelect("stt");
    populateModelSelect("cleanup");
    populate();
    renderPromptOffer();
    markClean();
  } catch (err) {
    // Changes from main stay queued: they can't apply to a form that never
    // loaded, and a Retry that loads it takes them then.
    showLoadFailure(err);
    return;
  }
  initMicrophonePolicy();
  // A copy: hotkey capture edits `current` in place, and the banner must
  // name the saved hotkey, not an unsaved one.
  setSavedSetup(structuredClone(current));
  const query = new URLSearchParams(location.search);
  const destination = pendingNavigation || {
    fromWizard: query.has("wizard"),
    section: query.get("section"),
    model: query.has("model"),
    ...(query.has("query") ? { query: query.get("query"), entryId: query.get("entryId") } : {}),
  };
  if (destination.section !== "history" || typeof destination.query !== "string") renderHistory();
  setFormReady(true);
  try {
    await navigateSettings(destination);
  } catch (err) {
    // The form is loaded; only the jump (or the wizard's reload) failed.
    console.error("Settings navigation failed:", err);
  } finally {
    settingsChangesReady();
  }
  refreshDuckStatus();
  // The line says what is happening now (lowered, skipped, failed), which
  // changes with every take: keep it current while the window is shown.
  setInterval(() => {
    if (!document.hidden) refreshDuckStatus();
  }, DUCK_STATUS_REFRESH_MS);
}
