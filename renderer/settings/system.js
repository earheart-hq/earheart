// Settings: setup wizard, error log, macOS permissions, navigation, and updates.

/* ---------- setup wizard ---------- */

$("open-wizard").addEventListener("click", () => {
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
          ? "Opened its folder — no app is set up for .log files"
          : result.action === "folder"
            ? "Nothing logged yet — opened the logs folder"
            : result.path;
      el.className = "status";
    } else {
      // Opening can fail (no default handler for .log); still show where it is.
      el.textContent = result.path ? `Couldn't open it — find it at ${result.path}` : result.error;
      el.className = "status err";
    }
  } catch (err) {
    // A bridge-level throw (e.g. a channel missing from the preload allowlist)
    // must surface here, not die as an unhandled rejection.
    el.textContent = i18n.t("rt.couldntOpenTheLogMessage", { message: err.message });
    el.className = "status err";
  }
});

/* ---------- macOS auto-paste (Accessibility + Automation) permissions ---------- */

function setAccessibilityStatus(text, cls = "status") {
  const el = $("accessibility-status");
  el.textContent = text;
  el.className = cls;
}

$("accessibility-fix").addEventListener("click", async () => {
  const btn = $("accessibility-fix");
  btn.disabled = true;
  // The check can sit on a macOS permission prompt for up to half a minute.
  setAccessibilityStatus("Checking… answer the macOS prompt if one appears.");
  try {
    const { text, cls } = permissionFixStatus(await earheart.invoke("permissions:accessibility-fix"));
    setAccessibilityStatus(text, cls);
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
  const status = permissionCheckStatus(await earheart.invoke("permissions:accessibility-check"));
  if (status) setAccessibilityStatus(status.text, status.cls);
});

// Saved setup uses committed settings, independently of unsaved form edits.
let savedSetup = null;
let formBaseline = new Map();
let formReady = false;
let pendingNavigation = null;
function formSnapshot() {
  return new Map([...document.querySelectorAll("input, select, textarea")].map((el) =>
    [el, { value: el.value, checked: el.checked }]));
}
function renderSetupBanner() {
  if (!savedSetup || !modelStatus) return;
  const speech = modelStatus.stt.find((m) => m.id === savedSetup.stt.builtin?.model);
  const unavailable = savedSetup.stt.engine === "builtin" && !speech?.installed;
  $("wizard-banner-title").textContent = unavailable ? "Setup saved." : "You\u0027re set.";
  $("wizard-saved-message").textContent = unavailable
    ? "Your setup is saved. Download speech in Settings → Models before dictating."
    : "Your setup is saved — click into any text field and press " + displayHotkey(savedSetup.hotkey) + " to dictate.";
  const id = savedSetup.cleanup.builtin?.model;
  const usesCleanup = savedSetup.cleanup.enabled && savedSetup.cleanup.engine === "builtin";
  const download = usesCleanup && modelDownloads.get(modelDownloadKey("cleanup", id));
  // From status, not only live events: a background cleanup download can fail
  // before this window subscribed to models:done.
  const cleanup = usesCleanup && modelStatus.cleanup.find((m) => m.id === id);
  $("wizard-cleanup-progress").textContent = download
    ? " Cleanup downloading — " + download.message + ". Dictations use raw transcripts until it is ready."
    : cleanup && !cleanup.installed
      ? cleanup.error
        ? " Cleanup download failed (" + cleanup.error + "). Dictations use raw transcripts; retry it in Settings → Models."
        : " Cleanup isn't downloaded. Dictations use raw transcripts; download it in Settings → Models."
      : "";
}
async function navigateSettings(destination) {
  const navigationVersion = ++settingsNavigation;
  if (!formReady) { pendingNavigation = destination; return; }
  if (destination.fromWizard) {
    const before = formSnapshot();
    const dirty = new Map([...before].filter(([id, value]) => JSON.stringify(value) !== JSON.stringify(formBaseline.get(id))));
    savedSetup = (await earheart.invoke("settings:get")).settings;
    current = savedSetup;
    baseline = sharedBaseline(current);
    await refreshModels();
    populate();
  renderPromptOffer();
    formBaseline = formSnapshot();
    lastSent = formSignature();
    for (const [el, value] of dirty) {
      el.value = value.value;
      if ("checked" in el) el.checked = value.checked;
    }
    syncCleanupEnabled();
    renderStyleLabel(); syncStyleMode();
    syncEngine("stt"); syncEngine("cleanup");
    $("wizard-banner").hidden = false;
    // Edits made here before the wizard finished are applied on top of it.
    formChanged();
  }
  renderSetupBanner();
  if (!["general", "live", "sound", "stt", "cleanup", "words", "snippets", "history", "usage", "advanced"].includes(destination.section)) return;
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
  openSection(destination.section, { focusSection: true, ...(promptAnchor ? { page: "words", anchor: promptAnchor } : {}) });
  if (destination.section === "history" && typeof destination.query === "string") {
    historyQuery = destination.query.slice(0, 200);
    $("history-search").value = historyQuery;
    historyPage = 0;
    if (destination.entryId) {
      const page = await earheart.invoke("history:search", { query: historyQuery, limit: 50 });
      if (navigationVersion !== settingsNavigation) return;
      const index = page.ok ? page.entries.findIndex(item => item.id === destination.entryId) : -1;
      if (index >= 0) historyPage = Math.floor(index / HISTORY_PAGE_SIZE);
    }
    await renderHistory();
    if (navigationVersion !== settingsNavigation) return;
    const card = [...$("history-list").children].find(item => item.dataset.id === destination.entryId);
    if (card) {
      card.tabIndex = -1;
      card.focus();
      card.scrollIntoView({ block: "center" });
    } else {
      $("history-search").focus();
      if (destination.entryId) {
        $("history-clear-status").hidden = false;
        $("history-clear-status").textContent = "This transcript is no longer in the matching History results.";
      }
    }
  }
  if (destination.model && ["stt", "cleanup"].includes(destination.section)) {
    const target = $(destination.section + "-model-manage");
    target?.scrollIntoView({ block: "center" });
    target?.querySelector("button")?.focus({ preventScroll: true });
  }
}
earheart.on("settings:navigate", (destination) => navigateSettings(destination));
$("wizard-banner-dismiss").addEventListener("click", () => { $("wizard-banner").hidden = true; });

/* ---------- updates ---------- */

// Last state pushed from main; drives what the action button does on click.
let updateState = null;

// The changes waiting in the update, version by version, so the decision is
// made on what's in it. Built as text nodes: the notes are published with the
// release and fetched over the network, so they never become markup. Kept up
// until the update is gone (unlike the overlay's summary, which steps aside
// once the download starts) — this is the page you come to to read them.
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
      const pct = Math.round(((u.progress && u.progress.fraction) || 0) * 100);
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
      action.textContent = u.latest ? "Retry update" : "Check for updates";
      status.textContent = u.error || "Update failed";
      status.className = "status err";
      break;
    default:
      // idle — leave any "Up to date ✓" set by a manual check in place
      action.textContent = i18n.t("rt.checkForUpdates");
  }
}

$("update-action").addEventListener("click", async () => {
  const u = updateState || { status: "idle" };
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

