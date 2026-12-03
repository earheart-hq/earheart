// Settings: window bootstrap. settings.js runs bootSettings() once every
// section module has loaded.

import { $, loadedReply } from "../forms/dom.js";
import {
  current,
  modelStatus,
  platform,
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
} from "./state.js";
import {
  DUCK_STATUS_REFRESH_MS,
  adoptKeys,
  initMicrophonePolicy,
  markClean,
  populate,
  refreshDuckStatus,
  renderCommandCapabilities,
  renderHotkeyStatus,
  renderPromptOffer,
  setSaveStatus,
  settingsChangesReady,
} from "../settings.js";
import { modelDownloadKey, modelDownloads, populateModelSelect } from "./models.js";
import { renderHistory } from "./history.js";
import { navigateSettings, pendingNavigation, renderSetupBanner, renderUpdateState } from "./system.js";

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
    // modelStatus was set on the line above.
    for (const kind of /** @type {const} */ (["stt", "cleanup"]))
      for (const info of /** @type {import("./state.js").ModelStatusReply} */ (modelStatus)[kind]) {
        if (info.download)
          modelDownloads.set(modelDownloadKey(kind, info.id), {
            fraction: ModelProgress.fraction({ ...info.download, total: info.download.total || info.bytes }),
            message: ModelProgress.label({ ...info.download, total: info.download.total || info.bytes }),
          });
      }
    renderSetupBanner();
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
