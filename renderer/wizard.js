// First-run setup wizard renderer. Walks through hotkey, microphone (and
// whether to lower other audio while recording), speech-to-text, cleanup and
// output; speech downloads while choices continue, with optional cleanup
// following speech before saving and handing over to the settings window.
//
// An ES module (epic #427 M6): its state is its own, and what it shares with
// Settings comes from renderer/forms/*.js. The shared helpers (i18n,
// hotkey-capture.js, settings-sync.js, …) are classic scripts wizard.html
// loads first, used here as the globals they define. The exports are read by
// scripts/wizard-smoke.js through import("./wizard.js"), the same instance.

import { $, loadedReply } from "./forms/dom.js";
import {
  checkOutputMode,
  numInRange,
  outputModeChanged,
  showStyleLabel,
  sliderStyleId,
  styleIndex,
  syncCleanupFields,
  takeMainOwned,
} from "./forms/controls.js";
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
let cleanupStyles = []; // [{ id, label, hint }] — the cleanup style slider stops
let finishing = false; // Finish setup's save is in flight

/* ---------- step navigation ---------- */

const steps = [...document.querySelectorAll(".step")];
let stepIndex = 0;

const dots = $("dots");
steps.forEach(() => {
  const dot = document.createElement("span");
  dot.className = "dot";
  dots.appendChild(dot);
});

/** @param {number} index */
function showStep(index) {
  stepIndex = Math.max(0, Math.min(steps.length - 1, index));
  steps.forEach((step, i) => {
    step.classList.toggle("active", i === stepIndex);
  });
  [...dots.children].forEach((dot, i) => {
    dot.classList.toggle("active", i === stepIndex);
  });
  renderStepText();
  $("back").hidden = stepIndex === 0;
  $("next").disabled = false;
  if (steps[stepIndex].id === "step-mic" && !micLoaded) {
    micLoaded = true;
    loadMicrophones();
  }
  // Fresh each visit: what lowering other audio can do on this system.
  if (steps[stepIndex].id === "step-mic") DuckingStatus.show($("duck-status"));
  if (steps[stepIndex].id === "step-output") renderSummary();
  if (steps[stepIndex].id === "step-finish") enterDownloadStep();
  updateDownloadCopy();
}

// The step position and Next's label; updateDownloadCopy may refine Next.
function renderStepText() {
  // The step-dot row is visual; this is what it says, for keyboard/AT users.
  $("step-position").textContent = i18n.t("rt.stepPosition", { current: stepIndex + 1, total: steps.length });
  $("next").textContent =
    stepIndex === 0
      ? i18n.t("wizard.getStarted")
      : stepIndex === steps.length - 1
        ? i18n.t("wizard.finishSetup")
        : i18n.t("wizard.next");
}

$("back").addEventListener("click", () => showStep(stepIndex - 1));
$("next").addEventListener("click", () => {
  if (stepIndex === steps.length - 1) finishSetup();
  else {
    if (stepIndex === 3) {
      const t = transfer("stt", collect().stt.builtin.model);
      startDownload(t, ["failed", "skipped"].includes(t.phase));
    }
    if (stepIndex === 5) {
      cleanupConsent = collect().cleanup.enabled ? collect().cleanup.builtin.model : null;
      later = false;
    }
    showStep(stepIndex + 1);
  }
});

$("skip").addEventListener("click", skipSetup);

// Skip saves the settings as they are; main then opens Settings and closes
// this window. A failed save ({ ok: false, error }, worded by main) leaves the
// wizard open: say why next to the buttons and let the user carry on or retry.
// The downloads Skip cancelled show as cancelled, with Retry: their outcome
// was ignored while leaving, so they would otherwise stay "downloading".
/** @type {HTMLSpanElement | null} */
let skipFailure = null;
async function skipSetup() {
  leaving = true;
  cleanupConsent = null;
  const cancelled = [...transfers.values()].filter((t) => t.owned && t.phase === "downloading");
  await Promise.all([...transfers.values()].map(cancelOwned));
  try {
    const result = await earheart.invoke("wizard:skip");
    if (!result) throw i18n.refusal(i18n.t("rt.noReply"));
    if ("error" in result) throw i18n.refusal(result.error);
  } catch (err) {
    leaving = false;
    for (const t of cancelled) Object.assign(t, { phase: "failed", cancelled: true, error: "" });
    updateDownloadCopy();
    if (!skipFailure) {
      skipFailure = document.createElement("span");
      skipFailure.className = "status err";
      skipFailure.setAttribute("role", "alert");
      /** @type {HTMLElement} */ ($("next").parentElement).prepend(skipFailure);
    }
    skipFailure.textContent = i18n.t("rt.couldNotSaveMessage", { message: i18n.errorText(err) });
  }
}

/* ---------- hotkey capture (wiring shared via hotkey-capture.js) ---------- */

const hotkeyInput = $("hotkey");
wireHotkeyCapture(hotkeyInput, {
  apply: (accelerator) => {
    current.hotkey = accelerator;
    hotkeyInput.value = displayHotkey(accelerator);
  },
  restore: () => current?.hotkey || "",
});
$("hotkey-clear").addEventListener("click", () => {
  current.hotkey = defaults.hotkey;
  hotkeyInput.value = displayHotkey(defaults.hotkey);
});

/* ---------- microphone list ---------- */

let micMissing = false; // the device list couldn't be read (mic-hint says so)

// The picker is shared with Settings (forms/microphones.js).
async function loadMicrophones() {
  const select = $("mic-device");
  // Preserve the saved device before permission or enumeration can finish, so
  // saving the wizard cannot silently replace it with the system default.
  showSavedMicrophone(select, current.audio.deviceId, { document, t: i18n.t });
  const listed = await listMicrophones(select, { document, mediaDevices: navigator.mediaDevices, t: i18n.t });
  if (!listed) {
    micMissing = true;
    $("mic-hint").textContent = i18n.t("wizard.noMicrophone");
  }
}

/* ---------- cleanup ---------- */
//
// The wizard always sets up the built-in (on-device) engines. Switching speech-
// to-text or cleanup to a remote/OpenAI-compatible service is left to Settings,
// so first-run setup stays on the happy path. The wizard preserves whatever
// remote config already exists in settings (collect() spreads it through).

function syncCleanupEnabled() {
  syncCleanupFields($("cleanup-enabled"), $("cleanup-fields"));
  reconcileCleanup();
}

$("cleanup-enabled").addEventListener("change", syncCleanupEnabled);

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
// Bound after the select exists.

// The wizard exposes only the named style stops (verbatim → clean → polished);
// raw "custom" sampling stays in Settings. A migrated/custom config just starts
// the slider at the default and leaves cleanup.custom untouched via collect().
function populateCleanupStyle() {
  $("cleanup-style").value = String(styleIndex(cleanupStyles, current.cleanup.style));
  renderStyleLabel();
}

function renderStyleLabel() {
  showStyleLabel(cleanupStyles, $("cleanup-style"), {
    label: $("cleanup-style-label"),
    hint: $("cleanup-style-hint"),
  });
}

$("cleanup-style").addEventListener("input", renderStyleLabel);

/* ---------- collect wizard choices into a settings object ---------- */

/** @returns {IpcSettings} */
export function collect() {
  return {
    ...current,
    output: {
      ...current.output,
      mode: /** @type {HTMLInputElement} */ (document.querySelector('input[name="output-mode"]:checked')).value,
      // As in Settings: the explicit paste-copy mode replaces the legacy
      // restoreClipboard: false, so plain paste always restores.
      restoreClipboard: true,
    },
    stt: {
      ...current.stt,
      engine: "builtin",
      builtin: { ...current.stt.builtin },
    },
    cleanup: {
      ...current.cleanup,
      enabled: $("cleanup-enabled").checked,
      engine: "builtin",
      builtin: {
        ...current.cleanup.builtin,
        model: $("cleanup-builtin-model").value,
      },
      style: sliderStyleId(cleanupStyles, $("cleanup-style")),
    },
    audio: {
      ...current.audio,
      deviceId: $("mic-device").value,
      // Kept in step with Settings → Microphone (#339).
      micMode: $("mic-auto").checked === true ? "auto" : "manual",
      micIncludeBluetooth: $("mic-bluetooth").checked !== false,
      micIncludeVirtual: $("mic-virtual").checked !== false,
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

/* ---------- summary ---------- */

export function renderSummary() {
  const next = collect();
  const mic = $("mic-device");
  const speech = /** @type {ModelStatusReply} */ (modelStatus).stt.find((m) => m.id === next.stt.builtin.model);
  const outputLabel =
    /** @type {Record<string, string>} */ ({
      clipboard: i18n.t("wizard.summaryClipboardOnly"),
      "paste-copy": i18n.t("tray.output.pasteCopy"),
    })[next.output.mode] || i18n.t("tray.output.paste");
  // [label, value, accelerator?]
  /** @type {[string, string, boolean?][]} */
  const rows = [
    [i18n.t("wizard.summaryHotkey"), next.hotkey, true],
    [i18n.t("wizard.microphone"), mic.selectedOptions[0]?.textContent || i18n.t("wizard.systemDefault")],
    [
      i18n.t("wizard.summaryOtherAudio"),
      next.audio.duckOtherAudio
        ? i18n.t("wizard.summaryLowered", { percent: String(next.audio.duckLevelPercent) })
        : i18n.t("wizard.summaryLeftAsIs"),
    ],
    [
      i18n.t("settings.speechtotext"),
      i18n.t("wizard.summaryBuiltin", { model: speech?.label || next.stt.builtin.model }),
    ],
  ];
  if (!next.cleanup.enabled) {
    rows.push([i18n.t("settings.cleanup"), i18n.t("wizard.summaryOff")]);
  } else {
    const m = /** @type {ModelStatusReply} */ (modelStatus).cleanup.find((x) => x.id === next.cleanup.builtin.model);
    const style = cleanupStyles.find((s) => s.id === next.cleanup.style);
    const model = m ? m.label : "";
    rows.push([
      i18n.t("settings.cleanup"),
      style
        ? i18n.t("wizard.summaryBuiltinStyle", { model, style: style.label })
        : i18n.t("wizard.summaryBuiltin", { model }),
    ]);
  }
  rows.push([i18n.t("wizard.summaryOutput"), outputLabel]);

  const summary = $("summary");
  summary.replaceChildren();
  for (const [label, value, accel] of rows) {
    const row = document.createElement("div");
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    // Accelerators are machine notation — mono here just like in Settings.
    if (accel) dd.classList.add("accel");
    row.append(dt, dd);
    summary.appendChild(row);
  }
}

document.querySelectorAll('input[name="output-mode"]').forEach((radio) => {
  radio.addEventListener("change", renderSummary);
});

/* ---------- download records outlive their visible rows ---------- */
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
  return collect().stt.engine !== "builtin" || transfer("stt", collect().stt.builtin.model).phase === "ready";
}
// The selected optional cleanup whose download failed or never started, which
// Finish setup starts again (Download later is the explicit way to skip it).
function cleanupNeedsRestart(cfg = collect()) {
  if (later || !cfg.cleanup.enabled || cfg.cleanup.engine !== "builtin" || !speechReady()) return null;
  const t = transfer("cleanup", cfg.cleanup.builtin.model);
  return ["failed", "idle"].includes(t.phase) ? t : null;
}
function updateDownloadCopy() {
  if (!current || !modelStatus) return;
  const cfg = collect();
  const speech = transfer("stt", cfg.stt.builtin.model);
  const size = (/** @type {Transfer} */ t) =>
    Number.isFinite(t.total)
      ? ModelProgress.bytes(Math.max(0, /** @type {number} */ (t.total) - t.received))
      : i18n.t("wizard.sizeUnknown");
  $("speech-download-hint").textContent =
    speech.phase === "ready"
      ? i18n.t("wizard.speechAlreadyDownloaded")
      : speech.phase === "downloading"
        ? i18n.t("wizard.speechDownloadingContinue", { progress: ModelProgress.label(speech) })
        : i18n.t("wizard.speechNeeds", { size: size(speech) });
  if (stepIndex === 3) {
    $("next").textContent = ["ready", "downloading"].includes(speech.phase)
      ? i18n.t("wizard.next")
      : i18n.t("wizard.downloadSpeechSize", { size: size(speech) });
  }
  if (stepIndex === 5) {
    const cleanup = cfg.cleanup.enabled ? transfer("cleanup", cfg.cleanup.builtin.model) : null;
    $("next").textContent =
      cleanup && !["ready", "downloading"].includes(cleanup.phase)
        ? i18n.t("wizard.downloadCleanupSize", { size: size(cleanup) })
        : i18n.t("wizard.next");
    // Two whole sentences: where speech stands, then what cleanup adds.
    $("download-cost").textContent = [
      speech.phase === "ready"
        ? i18n.t("wizard.costSpeechReady")
        : speech.phase === "downloading"
          ? i18n.t("wizard.costSpeechDownloading", { progress: ModelProgress.label(speech) })
          : i18n.t("wizard.costSpeechNeeded"),
      cleanup && cleanup.phase !== "ready"
        ? i18n.t("wizard.costCleanupNeeds", { size: size(cleanup) })
        : i18n.t("wizard.costNoMore"),
    ].join(" ");
  }
  if (stepIndex !== steps.length - 1) return;
  $("next").disabled = finishing || (!speechReady() && !later);
  $("next").textContent = speechReady() || later ? i18n.t("wizard.finishSetup") : i18n.t("wizard.downloadingSpeech");
  const cleanupPhase = cfg.cleanup.enabled ? transfer("cleanup", cfg.cleanup.builtin.model).phase : "ready";
  const cleanupNote =
    cleanupPhase === "ready"
      ? ""
      : cleanupPhase === "downloading"
        ? i18n.t("wizard.finishCleanupDownloading")
        : cleanupNeedsRestart()
          ? i18n.t("wizard.finishCleanupRetry")
          : i18n.t("wizard.finishCleanupMissing");
  $("finish-hint").textContent = speechReady()
    ? [i18n.t("wizard.finishSaved", { hotkey: displayHotkey(current.hotkey) }), cleanupNote].filter(Boolean).join(" ")
    : later
      ? i18n.t("wizard.finishLater")
      : speech.phase === "failed"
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
  if (t.phase === "skipped" || leaving || t.phase === "ready") return;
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
function maybeStartCleanup() {
  if (leaving || later || !cleanupConsent || !speechReady()) return;
  const cfg = collect();
  if (cfg.cleanup.enabled && cfg.cleanup.builtin.model === cleanupConsent) {
    const t = transfer("cleanup", cleanupConsent);
    startDownload(t, t.phase === "skipped");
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
  name.textContent = infoFor(t.kind, t.modelId)?.label || t.modelId;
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
      later = false;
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
  $("download-later-row").hidden = neededModels().every((n) => transfer(n.kind, n.modelId).phase === "ready");
  updateDownloadCopy();
  maybeStartCleanup();
}
earheart.on("models:progress", (p) => {
  const t = transfer(p.kind, p.modelId);
  if (["skipped", "ready"].includes(t.phase) || leaving) return;
  t.phase = "downloading";
  t.received = Math.max(0, p.received || 0);
  if (!t.total && p.total) t.total = p.total;
  updateDownloadCopy();
});
earheart.on("models:done", (p) => {
  const t = transfers.get(`${p.kind}:${p.modelId}`);
  if (t) settleDownload(t, p);
});
$("download-later").addEventListener("click", () => {
  later = true;
  cleanupConsent = null;
  for (const n of neededModels()) {
    const t = transfer(n.kind, n.modelId);
    if (t.phase === "ready") continue;
    cancelOwned(t);
    t.phase = "skipped";
  }
  $("dl-announce").textContent = i18n.t("rt.downloadsSkippedSpeechIsRequired");
  updateDownloadCopy();
});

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
    if (shownBefore !== displayedOutputMode(saved.output)) {
      // Say why the choice just changed under the user.
      $("sync-announce").textContent = i18n.t("rt.outputModeChangedFromThe");
    }
  }
}

const settingsChangesReady = followSettingsChanges(applySettingsChange);

/* ---------- finish ---------- */

// Finish setup: one save per click burst, since progress updates must not
// re-enable Finish while it is in flight (updateDownloadCopy reads
// `finishing`).
async function finishSetup() {
  if (finishing) return;
  finishing = true;
  $("next").disabled = true;
  try {
    // Restart a failed optional cleanup download before saving, as a
    // background transfer like a fresh one: speech is already downloaded
    // (Finish waits for it), and dictation uses raw transcripts until cleanup
    // is ready.
    const cleanup = cleanupNeedsRestart();
    if (cleanup) {
      cleanupConsent = cleanup.modelId;
      await startDownload(cleanup, cleanup.phase === "failed");
    }
    await finish();
  } finally {
    finishing = false;
    if (stepIndex === steps.length - 1) updateDownloadCopy();
    else $("next").disabled = false;
  }
}

async function finish() {
  const status = $("finish-status");
  status.textContent = i18n.t("rt.saving");
  status.className = "status";
  /** @type {(IpcCommitResponse & Partial<IpcFailure>) | undefined} */
  let result;
  try {
    // The reply is a save's response or main's { ok: false, error } refusal.
    // Typed as the response: nothing past the `settings` check below reads a
    // refusal's (absent) fields.
    result = /** @type {IpcCommitResponse & Partial<IpcFailure>} */ (
      await earheart.invoke("wizard:complete", { settings: collect(), baseline })
    );
    // A refused or failed save ({ ok: false, error }, worded by main) saved
    // nothing: keep the wizard as it is and say why.
    if (!result?.settings) throw i18n.refusal(result?.error || i18n.t("rt.noReply"));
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
    showStep(steps.findIndex((s) => s.id === "step-hotkey"));
    const hotkeyStatus = $("hotkey-status");
    hotkeyStatus.textContent = i18n.t("rt.errorChooseADifferentCombination", { error: result.hotkey.error });
    hotkeyStatus.className = "status err";
  }
  // On success the main process opens Settings and closes this window.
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

  hotkeyInput.value = displayHotkey(current.hotkey);
  $("cleanup-enabled").checked = current.cleanup.enabled;
  // An earlier choice stands when setup is run again (#365).
  $("duck-other-audio").checked = current.audio.duckOtherAudio === true;
  $("mic-auto").checked = current.audio.micMode === "auto";
  $("mic-bluetooth").checked = current.audio.micIncludeBluetooth !== false;
  $("mic-virtual").checked = current.audio.micIncludeVirtual !== false;
  $("duck-level").value = current.audio.duckLevelPercent ?? defaults.audio.duckLevelPercent;
  checkOutputMode(document, displayedOutputMode(current.output));

  populateCleanupModels();
  populateCleanupStyle();
  $("cleanup-builtin-model").addEventListener("change", () => {
    current.cleanup.builtin.model = $("cleanup-builtin-model").value;
    syncCleanupNote();
    reconcileCleanup();
  });

  syncCleanupEnabled();
  for (const n of neededModels()) transfer(n.kind, n.modelId);

  if (platform === "darwin") $("demo-mod").textContent = "⌘";
  showStep(0);
  settingsChangesReady();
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
bootWizard();

// A UI-language change (#349): data-i18n markup is already re-applied; redo
// the text this script renders itself.
i18n.onChange(() => {
  if (!current || !modelStatus) return;
  renderStepText();
  updateDownloadCopy();
  renderSummary();
  syncCleanupNote();
  if (micMissing) $("mic-hint").textContent = i18n.t("wizard.noMicrophone");
  if (steps[stepIndex].id === "step-mic") DuckingStatus.show($("duck-status"));
});
