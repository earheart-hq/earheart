// Six-step first-run setup. Draft settings are kept through review. Practice
// begins only after a successful save, in an isolated local session.
import { wireMicrophone } from "./forms/wizard-audio.js";
import { wirePractice } from "./forms/wizard-practice.js";
import { example, sampleText, renderDemo, stopReplay, instructions, wireDemo } from "./forms/wizard-examples.js";
import { $, loadedReply } from "./forms/dom.js";
import { checkOutputMode, httpOrigin, numInRange, outputModeChanged, takeMainOwned } from "./forms/controls.js";
import { listMicrophones, showSavedMicrophone } from "./forms/microphones.js";

// The settings object being edited. Typed without null: the wizard loads it
// from settings:get before any step's handler can run (setLoaded keeps the
// steps inert and Back/Next disabled until bootWizard has it).
/** @type {IpcSettings} */
export let current = /** @type {any} */ (null);
// The shared fields as this window last saw them from main; sent with the
// save (sharedBaseline in settings-sync.js).
/** @type {IpcSettings} */
export let baseline = /** @type {any} */ (null);
/** @type {IpcSettings} */
let defaults = /** @type {any} */ (null);
let platform = "linux";
let micLoaded = false;
/** @typedef {{ stt: IpcModelStatus[], cleanup: IpcModelStatus[] }} ModelStatusReply */
/** @typedef {"idle" | "downloading" | "ready" | "failed" | "skipped"} TransferPhase */
/**
 * One model download as the wizard tracks it (outlives its visible row).
 * @typedef {{
 *   kind: string,
 *   modelId: string,
 *   phase: TransferPhase,
 *   received: number,
 *   total: number | null | undefined,
 *   generation: number,
 *   owned: boolean,
 *   burden: boolean,
 *   promise: Promise<void> | null,
 *   starting?: boolean,
 *   cancelled?: boolean,
 *   error?: string,
 * }} Transfer
 */
/** @typedef {{ term: string, heard: string[] }} AliasRow */
/** @typedef {{ id: string, triggers: string[], content: string }} SnippetRow */

/** @type {ModelStatusReply | null} */
export let modelStatus = null; // { stt: [...], cleanup: [...] } from the main process
/** @type {IpcSettingsSnapshot["cleanupStyles"]} */
let cleanupStyles = [];
let finishing = false; // Finish setup's save is in flight

/* ---------- step navigation ---------- */

const steps = [...document.querySelectorAll(".step")];
let step = "step-preview";
let editing = false;

// Measure the active section at its natural height, even when it overflows
// the scroller. The space outside main includes the fixed actions, step
// indicator and any status messages. Neither depends on the scroll offset.
function watchContentSize() {
  const main = document.querySelector("main");
  if (!main) return;
  const observer = new ResizeObserver(() => {
    const panel = main.querySelector(".step.active, #guide:not([hidden])");
    if (!panel) return;
    const { paddingTop, paddingBottom } = getComputedStyle(main);
    const chrome = document.body.getBoundingClientRect().height - main.getBoundingClientRect().height;
    const height = panel.getBoundingClientRect().height + parseFloat(paddingTop) + parseFloat(paddingBottom) + chrome;
    earheart.send("wizard:resize", { height: Math.ceil(height) + 1 });
  });
  for (const element of document.querySelectorAll("header, main > section, #transfer-status, #finish-status, footer")) {
    observer.observe(element, { box: "border-box" });
  }
}

function focusHeading() {
  const panel = $("guide").hidden ? document.getElementById(step) : $("guide");
  panel?.querySelector("h2")?.focus({ preventScroll: true });
  const main = document.querySelector("main");
  if (main) main.scrollTop = 0;
}

function renderStepText() {
  const index = steps.findIndex((s) => s.id === step);
  $("step-position").textContent = i18n.t("rt.stepPosition", { current: index + 1, total: steps.length });
  $("next").textContent =
    step === "step-preview"
      ? i18n.t("wizard.checkInput")
      : step === "step-output"
        ? i18n.t("wizard.nextReview")
        : step === "step-practice"
          ? i18n.t("wizard.finishSetup")
          : i18n.t("wizard.next");
}

function renderPracticeOutput() {
  const mode = displayedOutputMode(current.output);
  $("next-use").textContent =
    mode === "clipboard"
      ? i18n.t("wizard.nextCopy")
      : mode === "paste-copy"
        ? i18n.t("wizard.keepCopy")
        : i18n.t("wizard.nextPaste");
}

/** @param {string} id */
function showStep(id) {
  stopCheck();
  stopReplay();
  step = id;
  const index = steps.findIndex((s) => s.id === id);
  steps.forEach((s) => {
    s.classList.toggle("active", s.id === step);
  });
  [...$("track").children].forEach((label, i) => {
    label.classList.toggle("current", i === index);
    label.classList.toggle("past", i < index);
    if (i === index) label.setAttribute("aria-current", "step");
    else label.removeAttribute("aria-current");
  });
  const practicing = step === "step-practice";
  $("finish-status").textContent = "";
  $("next").disabled = false;
  $("save-finish").hidden = true;
  $("guide").hidden = true;
  $("show-guide").hidden = !practicing;
  $("skip").hidden = practicing;
  $("back").hidden = index === 0 || practicing;
  renderStepText();
  switch (step) {
    case "step-preview":
      instructions($("demo-instructions"), collect(), false);
      renderDemo(styleName("clean"));
      break;
    case "step-mic":
      if (!micLoaded) {
        micLoaded = true;
        loadMicrophones();
      }
      DuckingStatus.show($("duck-status"));
      break;
    case "step-words":
      renderWords();
      break;
    case "step-output":
      renderOutput();
      if (platform === "darwin") checkPaste();
      break;
    case "step-finish":
      editing = false;
      renderSummary();
      enterDownloadStep();
      break;
    case "step-practice":
      void practice.enter();
      renderPracticeOutput();
      $("recovery").hidden = !current.history.enabled;
      break;
  }
  updateDownloadCopy();
  focusHeading();
}

function inPractice() {
  return step === "step-practice" && $("guide").hidden === true;
}
wireDemo();
const stopMicrophone = wireMicrophone(collect, refreshMicrophones);
const practice = wirePractice(() => current, inPractice, transfer);
function stopCheck() {
  stopMicrophone();
  practice.leave();
}
$("show-guide").addEventListener("click", () => {
  stopCheck();
  $("step-practice").classList.remove("active");
  $("guide").hidden = false;
  $("show-guide").hidden = true;
  $("back").hidden = false;
  focusHeading();
});
/** @param {string} [section] */
function exitSetup(section) {
  stopCheck();
  earheart.send("wizard:exit", { section });
}
for (const button of document.querySelectorAll("button[data-section]")) {
  button.addEventListener("click", () => exitSetup(button.getAttribute("data-section") || undefined));
}
for (const button of document.querySelectorAll("button[data-step]")) {
  button.addEventListener("click", () => {
    if (finishing || leaving) return;
    editing = true;
    showStep(/** @type {string} */ (button.getAttribute("data-step")));
  });
}

$("back").addEventListener("click", () => {
  if (finishing || leaving) return;
  if (step === "step-practice") return showStep(step);
  editing = false;
  showStep(steps[steps.findIndex((s) => s.id === step) - 1].id);
});
$("next").addEventListener("click", () => {
  if (finishing || leaving) return;
  if (step === "step-practice") return exitSetup();
  if (step === "step-finish") return finishSetup(!speechReady() || !localOnly(collect()) ? "later" : "practice");
  if (step === "step-mic" && current.stt.engine === "builtin") {
    const t = transfer("stt", current.stt.builtin.model);
    startDownload(t, ["failed", "skipped"].includes(t.phase));
  }
  if (step === "step-words") {
    if (!validSpelling()) return;
    const cfg = collect();
    cleanupConsent = cfg.cleanup.enabled && cfg.cleanup.engine === "builtin" ? cfg.cleanup.builtin.model : null;
    // Editing Words doesn't restart speech after Download later.
    if (speechReady()) later = false;
    maybeStartCleanup(true);
  }
  showStep(editing ? "step-finish" : steps[steps.findIndex((s) => s.id === step) + 1].id);
});
$("save-finish").addEventListener("click", () => finishSetup("finish"));
$("skip").addEventListener("click", () => {
  if (finishing || leaving) return;
  if (!current || !modelStatus) return skipSetup();
  stopCheck();
  $("defer").showModal();
});
$("continue").addEventListener("click", () => $("defer").close());
$("defer").addEventListener("close", renderRetention);
$("keep").addEventListener("click", () => {
  $("defer").close();
  skipSetup();
  updateDownloadCopy();
});
$("save-later").addEventListener("click", () => {
  $("defer").close();
  finishSetup("later", true);
});

// Skip saves the settings as they are; main then opens Settings and closes
// this window. A failed save ({ ok: false, error }, worded by main) leaves the
// wizard open: say why next to the buttons and let the user carry on or retry.
// The downloads Skip cancelled show as cancelled, with Retry: their outcome
// was ignored while leaving, so they would otherwise stay "downloading".
async function skipSetup() {
  leaving = true;
  cleanupConsent = null;
  const cancelled = [...transfers.values()].filter((t) => t.owned && t.phase === "downloading");
  await Promise.allSettled([...transfers.values()].map(cancelOwned));
  try {
    const result = await earheart.invoke("wizard:skip");
    if (!result) throw i18n.refusal(i18n.t("rt.noReply"));
    if ("error" in result) throw i18n.refusal(result.error);
  } catch (err) {
    leaving = false;
    for (const t of cancelled) Object.assign(t, { phase: "failed", cancelled: true, error: "" });
    updateDownloadCopy();
    const status = $("finish-status");
    status.className = "status err";
    status.textContent = i18n.t("rt.couldNotSaveMessage", { message: i18n.errorText(err) });
  }
}

/* ---------- hotkey capture (wiring shared via hotkey-capture.js) ---------- */

const hotkeyInput = $("hotkey");
wireHotkeyCapture(hotkeyInput, {
  apply: (accelerator) => {
    $("hotkey-status").textContent = "";
    current.hotkey = accelerator;
    hotkeyInput.value = displayHotkey(accelerator);
    inputOptions();
  },
  restore: () => current?.hotkey || "",
});
$("hotkey-clear").addEventListener("click", () => {
  $("hotkey-status").textContent = "";
  current.hotkey = defaults.hotkey;
  hotkeyInput.value = displayHotkey(defaults.hotkey);
  inputOptions();
});

/* ---------- input ---------- */

async function loadMicrophones() {
  const select = $("mic-device");
  showSavedMicrophone(select, current.audio.deviceId, { document, t: i18n.t });
  const listed = await listMicrophones(select, {
    document,
    mediaDevices: navigator.mediaDevices,
    t: i18n.t,
    requestAccess: false,
  });
  if (!listed) $("mic-hint").textContent = i18n.t("wizard.noMicrophone");
}
function refreshMicrophones() {
  // Permission has now been granted. Preserve any selection made since boot.
  void listMicrophones($("mic-device"), {
    document,
    mediaDevices: navigator.mediaDevices,
    t: i18n.t,
    requestAccess: false,
  });
}
function inputOptions() {
  $("auto-options").hidden = !$("mic-auto").checked;
  $("duck-options").hidden = !$("duck-other-audio").checked;
  $("shortcut-hint").textContent = $("double-tap").checked
    ? i18n.t("wizard.useDouble", { hotkey: displayHotkey(current.hotkey) })
    : i18n.t("wizard.shortcutHint");
}
for (const field of [$("mic-auto"), $("duck-other-audio"), $("double-tap")])
  field.addEventListener("change", inputOptions);

/* ---------- words ---------- */

function styleId() {
  return current.cleanup.enabled ? current.cleanup.style : "off";
}
/** @param {string} id */
function styleName(id) {
  return id === "off"
    ? i18n.t("wizard.summaryOff")
    : cleanupStyles.find((s) => s.id === id)?.label || i18n.t("wizard.custom");
}
function populateWords() {
  const styles = ["off", ...cleanupStyles.map((s) => s.id)];
  if (current.cleanup.style === "custom") styles.push("custom");
  $("styles").replaceChildren(
    ...styles.map((id) => {
      const label = document.createElement("label");
      const option = document.createElement("input");
      option.type = "radio";
      option.name = "style";
      option.value = id;
      option.checked = styleId() === id;
      option.addEventListener("change", () => {
        current.cleanup.enabled = id !== "off";
        if (id !== "off") current.cleanup.style = id;
        renderWords();
        reconcileCleanup();
      });
      label.append(option, styleName(id));
      return label;
    })
  );
  $("packs").replaceChildren(
    ...VOCAB_PACKS.map((pack) => {
      const label = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.value = pack.id;
      box.checked = current.cleanup.vocabPacks.includes(pack.id);
      box.addEventListener("change", () => {
        const wanted = new Set(current.cleanup.vocabPacks);
        if (box.checked) wanted.add(pack.id);
        else wanted.delete(pack.id);
        current.cleanup.vocabPacks = [...wanted];
      });
      label.append(box, pack.label);
      return label;
    })
  );
  populateCleanupModels();
}
$("cleanup-builtin-model").addEventListener("change", () => {
  current.cleanup.builtin.model = $("cleanup-builtin-model").value;
  syncCleanupNote();
  reconcileCleanup();
});
function renderWords() {
  const id = styleId();
  const style = cleanupStyles.find((s) => s.id === id);
  // Show only the origin. A service URL may include credentials or a secret query.
  $("words-intro").textContent =
    current.cleanup.engine === "remote"
      ? i18n.t("wizard.remoteWords", { service: httpOrigin(current.cleanup.baseUrl) || i18n.t("wizard.service") })
      : i18n.t("wizard.wordsIntro");
  $("raw-example").textContent = example().off;
  $("style-label").textContent = i18n.t("wizard.exampleLabel", {
    example: styleName(id),
    style: i18n.t("wizard.result"),
  });
  $("style-example").textContent = id === "custom" ? "" : sampleText(id);
  $("style-hint").textContent = style?.hint || (id === "off" ? i18n.t("wizard.offHint") : i18n.t("wizard.customHint"));
  $("cleanup-customize").hidden = !current.cleanup.enabled;
  $("cleanup-fields").hidden = current.cleanup.engine !== "builtin";
}

function validSpelling() {
  if (!current.cleanup.enabled || !$("spelling").value.trim()) return true;
  try {
    rememberVocabulary(current.cleanup.dictionary, $("spelling").value);
    $("spelling-error").textContent = "";
    return true;
  } catch (err) {
    if (step !== "step-words") showStep("step-words");
    $("cleanup-customize").open = true;
    $("spelling-error").className = "status err";
    $("spelling-error").textContent = /** @type {Error} */ (err).message;
    $("spelling").focus();
    return false;
  }
}
$("spelling").addEventListener("input", () => {
  $("spelling-error").textContent = "";
});

function populateCleanupModels() {
  const select = $("cleanup-builtin-model");
  select.replaceChildren();
  for (const m of /** @type {ModelStatusReply} */ (modelStatus).cleanup) {
    const option = document.createElement("option");
    option.value = m.id;
    option.textContent = m.label;
    select.appendChild(option);
  }
  select.value = current.cleanup.builtin.model;
  syncCleanupNote();
}

function syncCleanupNote() {
  const id = $("cleanup-builtin-model").value;
  const m = /** @type {ModelStatusReply} */ (modelStatus).cleanup.find((x) => x.id === id);
  $("cleanup-builtin-note").textContent = m
    ? m.installed
      ? i18n.t("wizard.modelNoteDownloaded", { note: m.note })
      : /** @type {string} */ (m.note) // undefined shows as ""
    : "";
}
/** @returns {IpcSettings} */
export function collect() {
  const spelling = $("spelling").value.trim();
  return {
    ...current,
    activationMode: $("double-tap").checked ? "double-tap" : "toggle",
    startOnBoot: $("start-on-boot").checked,
    history: { ...current.history, enabled: $("keep-history").checked },
    usage: { ...current.usage, enabled: $("track-usage").checked },
    output: {
      ...current.output,
      mode: /** @type {HTMLInputElement} */ (document.querySelector('input[name="output-mode"]:checked')).value,
      restoreClipboard: true,
      singleLine: $("single-line").checked,
    },
    stt: { ...current.stt, livePreview: { ...current.stt.livePreview, enabled: $("live-text").checked } },
    cleanup: {
      ...current.cleanup,
      dictionary:
        spelling && current.cleanup.enabled
          ? addVocabulary(current.cleanup.dictionary, [spelling]).terms
          : current.cleanup.dictionary,
    },
    audio: {
      ...current.audio,
      recordSounds: $("record-sounds").checked,
      deviceId: $("mic-device").value,
      micMode: $("mic-auto").checked ? "auto" : "manual",
      micIncludeBluetooth: $("mic-bluetooth").checked,
      micIncludeVirtual: $("mic-virtual").checked,
      duckOtherAudio: $("duck-other-audio").checked,
      duckLevelPercent: duckLevel(),
    },
  };
}

// The lowered level, read as Settings reads it (forms/controls.js): clamped
// to the field's own min/max (the same 0–80 main enforces), and a blank or
// invalid entry keeps the value already saved rather than silently changing it.
function duckLevel() {
  return Math.round(numInRange($("duck-level"), current.audio.duckLevelPercent ?? defaults.audio.duckLevelPercent));
}

/* ---------- output and review ---------- */

/** @param {string} mode */
function destination(mode) {
  if (mode === "clipboard") return i18n.t("wizard.clipboard");
  return mode === "paste-copy" ? i18n.t("wizard.copy") : i18n.t("wizard.paste");
}

/** @type {IpcPastePermissions | null} */
let permissions = null;
async function checkPaste() {
  permissions = await earheart.invoke("permissions:accessibility-check").catch(() => null);
  if (step === "step-output") renderOutput();
}
function renderOutput() {
  const output = collect().output;
  const copy = output.mode === "clipboard";
  const sample = sampleText(styleId());
  // Split near the middle to illustrate a dictated line break.
  const space = sample.indexOf(" ", Math.floor(sample.length / 3));
  $("output-example").textContent =
    output.singleLine || space === -1 ? sample : `${sample.slice(0, space)}\n${sample.slice(space + 1)}`;
  $("output-label").textContent =
    styleId() === "custom"
      ? i18n.t("wizard.demoOff")
      : i18n.t("wizard.exampleLabel", {
          example: example().name,
          style: destination(output.mode),
        });
  $("output-info").textContent = copy ? i18n.t("wizard.nextCopy") : i18n.t("wizard.enter");
  const blocked = !copy && permissions?.granted === false;
  $("paste-warning").textContent = blocked
    ? i18n.t("wizard.pasteBlocked", { pane: permissions?.pane === "automation" ? "Automation" : "Accessibility" })
    : !copy && platform === "linux"
      ? i18n.t("wizard.linux")
      : "";
  $("copy-instead").hidden = !blocked;
}
$("copy-instead").addEventListener("click", () => {
  checkOutputMode(document, "clipboard");
  renderOutput();
});
$("single-line").addEventListener("change", renderOutput);
for (const radio of document.querySelectorAll('input[name="output-mode"]'))
  radio.addEventListener("change", renderOutput);

$("keep-history").addEventListener("change", renderRetention);
function renderRetention() {
  // A change behind the defer dialog or during a save hasn't been reviewed.
  if (step !== "step-finish" || finishing || $("defer").open) return;
  const keep = current.recordings.keep;
  $("retention").textContent = !keep
    ? i18n.t("wizard.audioOff")
    : $("keep-history").checked
      ? i18n.t("wizard.audioOn")
      : i18n.t("wizard.audioInactive");
  baseline.wizard.recordings.keep = keep;
}

export function renderSummary() {
  const next = collect();
  const mic =
    next.audio.micMode === "auto"
      ? i18n.t("wizard.micAuto")
      : $("mic-device").selectedOptions[0]?.textContent || i18n.t("wizard.systemDefault");
  $("summary-input").textContent = [
    displayHotkey(next.hotkey),
    mic,
    next.audio.duckOtherAudio && i18n.t("wizard.summaryLowered", { percent: String(next.audio.duckLevelPercent) }),
  ]
    .filter(Boolean)
    .join(" · ");
  const model =
    next.cleanup.engine === "builtin"
      ? infoFor("cleanup", next.cleanup.builtin.model)?.label.split(" · ").slice(0, 2).join(" · ")
      : i18n.t("wizard.service");
  $("summary-words").textContent = [styleName(styleId()), next.cleanup.enabled && model].filter(Boolean).join(" · ");
  $("summary-output").textContent = [destination(next.output.mode), next.output.singleLine && i18n.t("wizard.single")]
    .filter(Boolean)
    .join(" · ");
  $("history-hint").textContent = i18n.t("wizard.historyHint", { limit: String(next.history.limit) });
  renderRetention();
}

/* ---------- downloads ---------- */
/** @type {Map<string, Transfer>} */
const transfers = new Map();
/** @type {Map<string, { status: HTMLSpanElement, fill: HTMLDivElement, retry: HTMLButtonElement }>} */
const dlRows = new Map();
const downloadOwner = crypto.randomUUID();
/** @type {string | null} */
let cleanupConsent = null;
let later = false;
let leaving = false;

function neededModels(cfg = collect()) {
  return [
    ...(cfg.stt.engine === "builtin" ? [{ kind: "stt", modelId: cfg.stt.builtin.model }] : []),
    ...(cfg.cleanup.enabled && cfg.cleanup.engine === "builtin"
      ? [{ kind: "cleanup", modelId: cfg.cleanup.builtin.model }]
      : []),
  ];
}
/**
 * @param {string} kind
 * @param {string} modelId
 */
export function infoFor(kind, modelId) {
  return modelStatus?.[/** @type {keyof ModelStatusReply} */ (kind)]?.find((m) => m.id === modelId);
}
/**
 * @param {string} kind
 * @param {string} modelId
 * @returns {Transfer}
 */
export function transfer(kind, modelId) {
  const key = `${kind}:${modelId}`;
  if (!transfers.has(key)) {
    const info = infoFor(kind, modelId);
    transfers.set(key, {
      kind,
      modelId,
      phase: info?.installed ? "ready" : info?.download ? "downloading" : "idle",
      received: info?.download?.received || 0,
      total: info?.bytes,
      generation: 0,
      owned: false,
      burden: !info?.installed,
      promise: null,
    });
  }
  return /** @type {Transfer} */ (transfers.get(key));
}
function speechReady() {
  return current.stt.engine !== "builtin" || transfer("stt", current.stt.builtin.model).phase === "ready";
}
// Review and Save must agree on whether a retry is still authorized.
function cleanupNeedsRestart(cfg = collect()) {
  if (later || !cfg.cleanup.enabled || cfg.cleanup.engine !== "builtin" || !speechReady()) return null;
  if (cleanupConsent !== cfg.cleanup.builtin.model) return null;
  const t = transfer("cleanup", cfg.cleanup.builtin.model);
  return ["failed", "idle"].includes(t.phase) ? t : null;
}
/** @param {IpcSettings} cfg */
function localOnly(cfg) {
  return cfg.stt.engine === "builtin" && (!cfg.cleanup.enabled || cfg.cleanup.engine === "builtin");
}
/** @param {Transfer} t */
function remaining(t) {
  return t.phase === "ready" ? 0 : t.total ? Math.max(0, t.total - t.received) : NaN;
}
/** @param {Transfer} t */
function size(t) {
  return t.phase === "ready" ? i18n.t("wizard.ready") : ModelProgress.bytes(remaining(t));
}
/** @param {Transfer} t */
function needsConsent(t) {
  return !["ready", "downloading"].includes(t.phase);
}

function updateDownloadCopy() {
  if (!current || !modelStatus) return;
  const cfg = collect();
  const speech = cfg.stt.engine === "builtin" ? transfer("stt", cfg.stt.builtin.model) : null;
  const cleanup =
    cfg.cleanup.enabled && cfg.cleanup.engine === "builtin" ? transfer("cleanup", cfg.cleanup.builtin.model) : null;
  const local = localOnly(cfg);
  const title = i18n.t("wizard.speech");
  const optional = i18n.t("wizard.optional");
  const service = i18n.t("wizard.serviceInfo");
  $("transfer-status").hidden = step !== "step-words" && step !== "step-output";
  if (!$("transfer-status").hidden) {
    const labels = [];
    for (const t of [speech, cleanup]) {
      if (!t || t.phase === "idle") continue;
      const label = t.kind === "stt" ? title : optional;
      const status =
        t.phase === "downloading"
          ? ModelProgress.label(t)
          : t.phase === "failed"
            ? i18n.t("wizard.downloadFailed")
            : t.phase === "skipped"
              ? i18n.t("wizard.downloadLater")
              : i18n.t("wizard.readyCheck");
      labels.push(`${label} · ${status}`);
    }
    $("transfer-status").textContent = labels.join("     ");
    $("transfer-status").hidden = !labels.length;
  }
  if (step === "step-preview") {
    $("privacy-title").textContent = local ? i18n.t("wizard.local") : i18n.t("wizard.service");
    const optionalModel = transfer("cleanup", cfg.cleanup.builtin.model);
    $("privacy-info").textContent =
      speech && local
        ? cfg.cleanup.engine !== "builtin"
          ? i18n.t("wizard.remoteCleanup")
          : i18n.t("wizard.localInfo", {
              speech: ModelProgress.bytes(speech.total ?? NaN),
              cleanup: ModelProgress.bytes(optionalModel.total ?? NaN),
            })
        : service;
  }
  if (step === "step-mic") {
    $("speech-title").textContent = speech ? `${title} · ${size(speech)}` : i18n.t("wizard.service");
    $("speech-download-hint").textContent = !speech
      ? service
      : speech.phase === "downloading"
        ? i18n.t("wizard.speechDownloadingContinue", { progress: ModelProgress.label(speech) })
        : speech.phase === "ready"
          ? i18n.t("wizard.speechAlreadyDownloaded")
          : i18n.t("wizard.speechHint", { model: infoFor("stt", speech.modelId)?.label || speech.modelId });
    $("next").textContent =
      speech && needsConsent(speech)
        ? i18n.t("wizard.downloadSpeechSize", { size: size(speech) })
        : editing
          ? i18n.t("wizard.nextReview")
          : i18n.t("wizard.next");
  }
  if (step === "step-words") {
    $("next").textContent =
      cleanup && needsConsent(cleanup)
        ? i18n.t("wizard.downloadCleanupSize", { size: size(cleanup) })
        : editing
          ? i18n.t("wizard.nextReview")
          : i18n.t("wizard.nextOutput");
    $("cleanup-title").textContent = cleanup
      ? `${optional} · ${size(cleanup)}`
      : cfg.cleanup.enabled
        ? i18n.t("wizard.service")
        : i18n.t("wizard.summaryOff");
    const total = (speech ? remaining(speech) : 0) + (cleanup ? remaining(cleanup) : 0);
    $("download-cost").textContent = [
      cleanup ? `${infoFor("cleanup", cleanup.modelId)?.label || cleanup.modelId}.` : "",
      cleanup && cleanup.phase !== "ready"
        ? i18n.t("wizard.costCleanupNeeds", { size: size(cleanup) })
        : cfg.cleanup.enabled && !cleanup
          ? service
          : i18n.t("wizard.costNoMore"),
      total > 0 ? i18n.t("wizard.together", { size: ModelProgress.bytes(total) }) : "",
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (step !== "step-finish") return;
  const ready = speechReady();
  $("next").disabled = finishing || leaving || (!ready && !later);
  $("save-finish").hidden = !ready || !local;
  $("save-finish").disabled = finishing || leaving;
  $("next").textContent =
    !ready && !later
      ? speech?.phase === "failed"
        ? i18n.t("wizard.downloadFailed")
        : i18n.t("wizard.downloadingSpeech")
      : !ready || !local
        ? i18n.t("wizard.saveLater")
        : i18n.t("wizard.saveTry");
  $("download-list").hidden = !speech && !cleanup;
  $("download-later-row").hidden =
    later || neededModels(cfg).every((n) => transfer(n.kind, n.modelId).phase === "ready");
  const cleanupNote =
    !cleanup || cleanup.phase === "ready"
      ? ""
      : cleanup.phase === "downloading"
        ? i18n.t("wizard.finishCleanupDownloading")
        : cleanupNeedsRestart(cfg)
          ? i18n.t("wizard.finishCleanupRetry")
          : i18n.t("wizard.finishCleanupMissing");
  $("finish-hint").textContent = ready
    ? local
      ? cleanupNote || i18n.t("wizard.readyHint")
      : service
    : later
      ? i18n.t("wizard.finishLater")
      : speech?.phase === "failed"
        ? i18n.t("wizard.finishSpeechFailed")
        : i18n.t("wizard.finishSpeechDownloading");

  const burden = neededModels(cfg)
    .map((n) => transfer(n.kind, n.modelId))
    .filter((t) => t.burden);
  const known = burden.every((t) => Number.isFinite(t.total));
  const received = burden.reduce(
    (n, t) => n + (t.phase === "ready" && t.total ? t.total : Math.min(t.received, t.total ?? t.received)),
    0
  );
  $("download-total").textContent = !burden.length
    ? i18n.t("wizard.modelsAlreadyDownloaded")
    : known
      ? i18n.t("wizard.downloadTotal", {
          received: ModelProgress.bytes(received),
          total: ModelProgress.bytes(burden.reduce((n, t) => n + /** @type {number} */ (t.total), 0)),
        })
      : i18n.t("wizard.downloadTotalUnknown", { received: ModelProgress.bytes(received) });
  for (const [key, row] of dlRows) {
    const t = /** @type {Transfer} */ (transfers.get(key));
    const skipped = t.kind === "stt" ? i18n.t("wizard.skippedSpeech") : i18n.t("wizard.skippedCleanup");
    row.status.textContent =
      t.phase === "ready"
        ? i18n.t("wizard.readyCheck")
        : t.phase === "skipped"
          ? skipped
          : t.phase === "failed"
            ? transferError(t)
            : t.phase === "downloading"
              ? ModelProgress.label(t)
              : t.kind === "cleanup"
                ? i18n.t("wizard.waitingForSpeech")
                : i18n.t("wizard.waitingForDownload");
    row.status.className = `status${t.phase === "ready" ? " ok" : t.phase === "failed" ? " err" : ""}`;
    row.fill.style.width = `${t.phase === "ready" ? 100 : ModelProgress.fraction(t) * 100}%`;
    row.retry.hidden = !["failed", "skipped"].includes(t.phase);
  }
}
// A failed transfer's line: main's own error, or ours, formatted when shown.
/** @param {Transfer} t */
function transferError(t) {
  return t.cancelled ? i18n.t("wizard.downloadCancelled") : t.error || i18n.t("wizard.downloadFailed");
}
/**
 * @param {Transfer} t
 * @param {string} message
 */
function announceDownload(t, message) {
  $("dl-announce").textContent = i18n.t("wizard.downloadAnnounce", {
    model: infoFor(t.kind, t.modelId)?.label || t.modelId,
    message,
  });
}
/**
 * @param {Transfer} t
 * @param {IpcDownloadResult} result
 */
function settleDownload(t, result) {
  // Ignore a deferred transfer's cancellation. Settings can still install it.
  if (leaving || t.phase === "ready" || (t.phase === "skipped" && !result.ok)) return;
  if (result.running) {
    t.owned = false;
    return;
  }
  t.phase = result.ok ? "ready" : "failed";
  t.cancelled = Boolean(result.cancelled);
  t.error = result.cancelled ? "" : result.error || "";
  if (result.ok) {
    const info = infoFor(t.kind, t.modelId);
    if (info) info.installed = true;
    if (t.total) t.received = t.total;
  }
  announceDownload(t, result.ok ? i18n.t("wizard.ready") : transferError(t));
  updateDownloadCopy();
  maybeStartCleanup();
}
/**
 * @param {Transfer} t
 * @param {boolean} [retry]
 */
async function startDownload(t, retry = false) {
  if (leaving || t.starting || (!retry && ["ready", "downloading", "failed", "skipped"].includes(t.phase))) return;
  const generation = ++t.generation;
  t.starting = true;
  // Let the cancelled same-id attempt finish broadcasting before a retry.
  if (retry && t.promise) await t.promise.catch(() => {});
  t.starting = false;
  if (leaving || generation !== t.generation) return;
  t.phase = "downloading";
  t.owned = true;
  later = false;
  updateDownloadCopy();
  t.promise = earheart
    .invoke("models:download", { kind: t.kind, modelId: t.modelId, owner: downloadOwner })
    .then((result) => {
      if (generation === t.generation) settleDownload(t, result);
    })
    .catch((err) => {
      if (generation === t.generation) settleDownload(t, { ok: false, error: i18n.errorText(err) });
    });
}
// A new click on Download cleanup can retry a failure. A completion event
// must never recursively retry the download it just reported as failed.
function maybeStartCleanup(retryFailed = false) {
  if (leaving || step === "step-practice" || later || !cleanupConsent || !speechReady()) return;
  const cfg = collect();
  if (cfg.cleanup.enabled && cfg.cleanup.engine === "builtin" && cfg.cleanup.builtin.model === cleanupConsent) {
    const t = transfer("cleanup", cleanupConsent);
    startDownload(t, t.phase === "skipped" || (retryFailed && t.phase === "failed"));
  }
}
/** @param {Transfer} t */
function cancelOwned(t) {
  t.generation++;
  if (t.owned && t.phase === "downloading")
    return earheart.invoke("models:cancel", { kind: t.kind, modelId: t.modelId, owner: downloadOwner });
  return Promise.resolve();
}
function reconcileCleanup() {
  if (!current || !modelStatus) return;
  const cfg = collect();
  for (const t of transfers.values())
    if (t.kind === "cleanup" && (!cfg.cleanup.enabled || t.modelId !== cfg.cleanup.builtin.model)) {
      cancelOwned(t);
      if (t.owned && t.phase !== "ready") t.phase = "skipped";
    }
  if (!cfg.cleanup.enabled || cleanupConsent !== cfg.cleanup.builtin.model) cleanupConsent = null;
  updateDownloadCopy();
}
/** @param {Transfer} t */
function buildRow(t) {
  const wrap = document.createElement("div");
  wrap.className = "dl-item";
  const head = document.createElement("div");
  head.className = "dl-head";
  const name = document.createElement("strong");
  name.title = infoFor(t.kind, t.modelId)?.label || t.modelId;
  name.textContent = t.kind === "stt" ? i18n.t("wizard.speechShort") : i18n.t("wizard.optional");
  name.append(" · ", name.title.split(" · ").slice(0, 2).join(" · "));
  const status = document.createElement("span");
  head.append(name, status);
  const bar = document.createElement("div");
  bar.className = "dl-bar";
  const fill = document.createElement("div");
  fill.className = "dl-fill";
  bar.append(fill);
  const retry = document.createElement("button");
  retry.className = "ghost";
  retry.textContent = i18n.t("rt.retry");
  retry.addEventListener("click", () => {
    if (t.kind === "cleanup") cleanupConsent = t.modelId;
    if (t.kind === "cleanup" && !speechReady()) {
      t.phase = "idle";
      updateDownloadCopy();
    } else startDownload(t, true);
  });
  wrap.append(head, bar, retry);
  dlRows.set(`${t.kind}:${t.modelId}`, { status, fill, retry });
  return wrap;
}
function enterDownloadStep() {
  dlRows.clear();
  $("download-list").replaceChildren(...neededModels().map((n) => buildRow(transfer(n.kind, n.modelId))));
  maybeStartCleanup();
}
earheart.on("models:progress", (p) => {
  const t = transfer(p.kind, p.modelId);
  if ((!inPractice() && ["skipped", "ready"].includes(t.phase)) || leaving) return;
  t.phase = "downloading";
  t.received = Math.max(0, p.received || 0);
  if (!t.total && p.total) t.total = p.total;
  practice.modelChanged(p.kind, p.modelId);
  updateDownloadCopy();
});
earheart.on("models:done", (p) => {
  const t = transfers.get(`${p.kind}:${p.modelId}`);
  if (t) settleDownload(t, p);
  practice.modelChanged(p.kind, p.modelId, p.ok);
});
$("download-later").addEventListener("click", () => {
  deferDownloads();
  $("dl-announce").textContent = i18n.t("rt.downloadsSkippedSpeechIsRequired");
  updateDownloadCopy();
});
async function deferDownloads() {
  later = true;
  cleanupConsent = null;
  const pending = [];
  for (const n of neededModels()) {
    const t = transfer(n.kind, n.modelId);
    if (t.phase === "ready") continue;
    if (!t.owned && t.phase === "downloading") continue;
    pending.push(cancelOwned(t));
    t.phase = "skipped";
  }
  await Promise.allSettled(pending);
}

/* ---------- changes saved elsewhere ---------- */

// Main saved the settings while the wizard is open (e.g. the tray's output
// radios): take the values only main writes and show a changed output mode,
// without touching anything else the user has chosen.
/**
 * @param {{ previous: IpcFormSync, current: IpcFormSync & { aliases?: AliasRow[], snippets?: SnippetRow[] } }} change
 */
function applySettingsChange({ previous, current: saved }) {
  if (Array.isArray(saved.dictionary)) {
    current.cleanup.dictionary = [...saved.dictionary];
    baseline.dictionary = [...saved.dictionary];
  }
  if (Array.isArray(saved.aliases)) {
    current.cleanup.aliases = saved.aliases.map((r) => ({ term: r.term, heard: [...r.heard] }));
    baseline.aliases = saved.aliases.map((r) => ({ term: r.term, heard: [...r.heard] }));
  }
  if (Array.isArray(saved.snippets)) {
    // The wizard never edits snippets: it carries the saved list unchanged.
    current.snippets = saved.snippets.map((r) => ({ id: r.id, triggers: [...r.triggers], content: r.content }));
    baseline.snippets = saved.snippets.map((r) => ({ id: r.id, triggers: [...r.triggers], content: r.content }));
  }
  takeMainOwned(current, saved);
  // Settings alone owns audio retention. Leave the History switch as drafted.
  if (typeof saved.recordings?.keep === "boolean" && current.recordings.keep !== saved.recordings.keep) {
    current.recordings.keep = saved.recordings.keep;
    renderRetention();
  }
  // The wizard has no update controls, so it carries all of main's `updates`
  // (Settings keeps its own form's autoCheck and remind instead).
  current.updates = { ...saved.updates };
  baseline.remind = saved.updates.remind !== false;
  if (outputModeChanged(previous, saved)) {
    current.output = { ...current.output, mode: saved.output.mode, restoreClipboard: saved.output.restoreClipboard };
    const shownBefore = /** @type {HTMLInputElement | null} */ (
      document.querySelector('input[name="output-mode"]:checked')
    )?.value;
    checkOutputMode(document, displayedOutputMode(saved.output));
    baseline.outputMode = sharedBaseline(saved).outputMode;
    renderSummary();
    if (step === "step-output") renderOutput();
    if (step === "step-practice") renderPracticeOutput();
    if (shownBefore !== displayedOutputMode(saved.output)) {
      // Say why the choice just changed under the user.
      $("sync-announce").textContent = i18n.t("rt.outputModeChangedFromThe");
    }
  }
}

const settingsChangesReady = followSettingsChanges(applySettingsChange);

/* ---------- finish ---------- */

/** @param {NonNullable<IpcWizardCommitRequest["action"]>} action */
async function finishSetup(action, defer = false) {
  if (finishing || leaving || !validSpelling()) return;
  finishing = true;
  $("next").disabled = true;
  $("save-finish").disabled = true;
  $("skip").disabled = true;
  $("back").disabled = true;
  const main = /** @type {HTMLElement} */ (document.querySelector("main"));
  main.inert = true;
  let focusAfterSave;
  try {
    if (defer) await deferDownloads();
    const cleanup = cleanupNeedsRestart();
    if (cleanup) await startDownload(cleanup, cleanup.phase === "failed");
    focusAfterSave = await finish(action);
  } finally {
    finishing = false;
    main.inert = false;
    $("skip").disabled = false;
    $("back").disabled = false;
    $("next").disabled = false;
    updateDownloadCopy();
    renderRetention();
    focusAfterSave?.focus();
    if (step === "step-practice" || step === "step-mic" || step === "step-words") focusHeading();
  }
}

// A provider conflict saved nothing. Refresh only the destination, keeping
// the draft spelling, vocabulary packs, shortcut and other edits. A new
// style selection is required before this draft can enable the service.
async function reviewCleanupChange() {
  const data = loadedReply(await earheart.invoke("settings:get"), "settings", i18n.t);
  const { engine, baseUrl, model, enabled } = data.settings.cleanup;
  Object.assign(baseline.wizard.cleanup, { engine, baseUrl, model, enabled });
  Object.assign(current.cleanup, { engine, baseUrl, model, enabled: false });
  cleanupConsent = null;
  reconcileCleanup();
  populateWords();
  if (step === "step-finish") editing = true;
  showStep("step-words");
}

/** @param {IpcWizardCommitRequest["action"]} [action] */
async function finish(action) {
  const status = $("finish-status");
  status.textContent = i18n.t("rt.saving");
  status.className = "status";
  let result;
  try {
    result = await earheart.invoke("wizard:complete", { settings: collect(), baseline, action });
    if (result && "error" in result) {
      if (result.retentionChanged) {
        const data = loadedReply(await earheart.invoke("settings:get"), "settings", i18n.t);
        current.recordings.keep = data.settings.recordings.keep;
        if (step !== "step-finish") showStep("step-finish");
      } else if (result.cleanupChanged) await reviewCleanupChange();
      else throw i18n.refusal(result.error);
      status.textContent = result.error;
      status.className = "status err";
      return result.retentionChanged ? $("keep-history") : undefined;
    }
    if (!result?.settings) throw i18n.refusal(i18n.t("rt.noReply"));
  } catch (err) {
    status.textContent = i18n.t("rt.couldNotSaveMessage", { message: i18n.errorText(err) });
    status.className = "status err";
    return;
  }
  current = result.settings;
  baseline = { ...sharedBaseline(current), wizard: structuredClone(current) };
  // Main may have kept its own output mode (a tray change the wizard hadn't
  // seen yet); show what was actually saved.
  checkOutputMode(document, displayedOutputMode(current.output));
  if (!result.hotkey.ok) {
    // Stay in the wizard so the user can pick a combination that registers.
    status.textContent = "";
    // The failed shortcut is displayed but was never persisted. Retrying
    // the same value still needs to send it, even if the conflict clears.
    delete baseline.wizard.hotkey;
    populateDraft();
    showStep("step-mic");
    const hotkeyStatus = $("hotkey-status");
    hotkeyStatus.textContent = i18n.t("rt.errorChooseADifferentCombination", { error: result.hotkey.error });
    hotkeyStatus.className = "status err";
  } else if (action === "practice" && localOnly(current)) showStep("step-practice");
}

/* ---------- init ---------- */

// A failed load (a handler that threw, or the IPC guard's { ok: false, error }
// refusal) must not leave a wizard that looks usable but does nothing: the
// steps go inert, Back/Next are disabled, and the footer says why with a
// Retry. Skip still works: main saves the defaults itself.
/** @param {unknown} err */
function showLoadFailure(err) {
  console.error("Setup failed to load:", err);
  setLoaded(false);
  const message = document.createElement("span");
  message.className = "status err";
  message.setAttribute("role", "alert");
  message.textContent = i18n.t("rt.setupLoadFailed", { message: i18n.errorText(err) });
  const retry = document.createElement("button");
  retry.textContent = i18n.t("rt.retry");
  // Loads again in place: a page reload counts as navigating away, which
  // the window guard refuses (main/window-guard.js).
  // The steps stay inert until that load succeeds.
  retry.addEventListener("click", () => {
    message.remove();
    retry.remove();
    bootWizard();
  });
  /** @type {HTMLElement} */ ($("next").parentElement).prepend(message, retry);
}

async function bootWizard() {
  let data;
  try {
    data = loadedReply(await earheart.invoke("settings:get"), "settings", i18n.t);
    modelStatus = loadedReply(await earheart.invoke("models:status"), "stt", i18n.t);
  } catch (err) {
    showLoadFailure(err);
    return;
  }
  current = data.settings;
  defaults = data.defaults;
  platform = data.platform;
  setHotkeyPlatform(platform);
  showForPlatform(document, { platform, wayland: data.wayland });
  cleanupStyles = data.cleanupStyles || [];
  baseline = { ...sharedBaseline(current), wizard: structuredClone(current) };
  // What the steps' handlers read is set. The rest of this function runs
  // before any of them can (nothing below awaits).
  setLoaded(true);

  populateDraft();
  for (const n of neededModels()) transfer(n.kind, n.modelId);
  showStep("step-preview");
  settingsChangesReady();
}

function populateDraft() {
  hotkeyInput.value = displayHotkey(current.hotkey);
  showSavedMicrophone($("mic-device"), current.audio.deviceId, { document, t: i18n.t });
  $("double-tap").checked = current.activationMode === "double-tap";
  $("live-text").checked = current.stt.livePreview.enabled;
  $("record-sounds").checked = current.audio.recordSounds;
  $("single-line").checked = current.output.singleLine;
  $("keep-history").checked = current.history.enabled;
  $("track-usage").checked = current.usage.enabled;
  $("start-on-boot").checked = current.startOnBoot;
  // An earlier choice stands when setup is run again (#365).
  $("duck-other-audio").checked = current.audio.duckOtherAudio === true;
  $("mic-auto").checked = current.audio.micMode === "auto";
  $("mic-bluetooth").checked = current.audio.micIncludeBluetooth !== false;
  $("mic-virtual").checked = current.audio.micIncludeVirtual !== false;
  $("duck-level").value = current.audio.duckLevelPercent ?? defaults.audio.duckLevelPercent;
  checkOutputMode(document, displayedOutputMode(current.output));

  inputOptions();
  populateWords();
}

// Every step's handlers read `current`, so none may run before bootWizard has
// loaded it: the steps are inert (no click, key or focus reaches them) and
// Back/Next are disabled until then. Skip stays live: main saves the defaults
// itself. The listeners outside the steps (models:progress / models:done, the
// language change, settings changes) read no `current` or wait for it.
/** @param {boolean} loaded */
function setLoaded(loaded) {
  /** @type {HTMLElement} */ (document.querySelector("main")).inert = !loaded;
  $("back").disabled = !loaded;
  $("next").disabled = !loaded;
}
setLoaded(false);
watchContentSize();
bootWizard();

// A UI-language change (#349): data-i18n markup is already re-applied; redo
// the text this script renders itself.
i18n.onChange(() => {
  if (!current || !modelStatus) return;
  renderStepText();
  updateDownloadCopy();
  renderSummary();
  syncCleanupNote();
  if (step === "step-preview") {
    renderDemo(styleName("clean"));
    instructions($("demo-instructions"), collect(), false);
  }
  if (step === "step-output") renderOutput();
  if (step === "step-practice") {
    renderPracticeOutput();
    if (inPractice()) practice.render();
  }
  if (step === "step-words") renderWords();
  if (step === "step-mic") DuckingStatus.show($("duck-status"));
});
