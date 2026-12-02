// Settings: window bootstrap.

/* ---------- init ---------- */

// A failed load (a handler that threw, or the IPC guard's { ok: false, error }
// refusal) must not leave an interactive-looking form that does nothing:
// the panel goes inert, Save is disabled, and the footer says why with a
// Retry. Close keeps working: an unloaded form has no edits.
function showLoadFailure(err) {
  console.error("Settings failed to load:", err);
  formReady = false;
  document.querySelector("main").inert = true;
  saveButton.disabled = true;
  const status = $("save-status");
  status.textContent = i18n.t("rt.settingsLoadFailed", { message: err?.message || String(err) });
  status.className = "status err";
  if (!document.querySelector("footer .load-retry")) {
    const retry = document.createElement("button");
    retry.className = "load-retry";
    retry.textContent = i18n.t("rt.retry");
    // Loads again in place: a page reload counts as navigating away, which
    // the window guard refuses (main/window-guard.js).
    retry.addEventListener("click", () => {
      retry.remove();
      document.querySelector("main").inert = false;
      saveButton.disabled = false;
      status.textContent = "";
      status.className = "status";
      bootSettings();
    });
    $("close").before(retry);
  }
}

// A reply that should carry `field` but is the guard's refusal, or nothing.
function loadedReply(reply, field) {
  if (reply && typeof reply === "object" && reply[field]) return reply;
  throw new Error(reply?.error || i18n.t("rt.noReply"));
}

async function bootSettings() {
  try {
    const data = loadedReply(await earheart.invoke("settings:get"), "settings");
    current = data.settings;
    baseline = sharedBaseline(current);
    defaults = data.defaults;
    platform = data.platform;
    showForPlatform(document, { platform, wayland: data.wayland });
    cleanupStyles = data.cleanupStyles || [];
    formattingStyles = data.formattingStyles || [];
    promptOffer = data.promptOffer || null;
    keyStorage = data.keyStorage || null;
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
      renderUpdateState(loadedReply(await earheart.invoke("updates:get"), "status"));
    } catch (err) {
      console.warn("update state unavailable:", err);
    }
    modelStatus = loadedReply(await earheart.invoke("models:status"), "stt");
    for (const kind of ["stt", "cleanup"]) for (const info of modelStatus[kind]) {
      if (info.download) modelDownloads.set(modelDownloadKey(kind, info.id), {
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
  savedSetup = structuredClone(current);
  const query = new URLSearchParams(location.search);
  const destination = pendingNavigation || {
    fromWizard: query.has("wizard"), section: query.get("section"), model: query.has("model"),
    ...(query.has("query") ? { query: query.get("query"), entryId: query.get("entryId") } : {}),
  };
  if (destination.section !== "history" || typeof destination.query !== "string") renderHistory();
  formReady = true;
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
bootSettings();
