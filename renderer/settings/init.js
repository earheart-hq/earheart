// Settings: window bootstrap.

/* ---------- init ---------- */

(async () => {
  const data = await earheart.invoke("settings:get");
  current = data.settings;
  baseline = sharedBaseline(current);
  defaults = data.defaults;
  platform = data.platform;
  showForPlatform(document, { platform, wayland: data.wayland });
  cleanupStyles = data.cleanupStyles || [];
  formattingStyles = data.formattingStyles || [];
  promptOffer = data.promptOffer || null;
  keyStorage = data.keyStorage || null;
  // A hotkey that failed at launch shows now, not after a Save — and before
  // the update and model round-trips below.
  renderHotkeyStatus(data.hotkeyStatus);
  renderCommandCapabilities(data.commandCapabilities);
  // The Accessibility permission only exists on macOS.
  if (platform === "darwin") $("accessibility-field").hidden = false;
  $("version").textContent = `v${data.version}`;
  renderUpdateState(await earheart.invoke("updates:get"));
  modelStatus = await earheart.invoke("models:status");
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
  formBaseline = formSnapshot();
  initMicrophonePolicy();
  savedSetup = current;
  const query = new URLSearchParams(location.search);
  const destination = pendingNavigation || {
    fromWizard: query.has("wizard"), section: query.get("section"), model: query.has("model"),
    ...(query.has("query") ? { query: query.get("query"), entryId: query.get("entryId") } : {}),
  };
  if (destination.section !== "history" || typeof destination.query !== "string") renderHistory();
  // What the window opened with is what main has: nothing to apply yet.
  lastSent = formSignature();
  formReady = true;
  await navigateSettings(destination);
  settingsChangesReady();
  refreshDuckStatus();
  // The line says what is happening now (lowered, skipped, failed), which
  // changes with every take: keep it current while the window is shown.
  setInterval(() => {
    if (!document.hidden) refreshDuckStatus();
  }, DUCK_STATUS_REFRESH_MS);
})();

