// Settings: built-in engines, model downloads, connection tests, and custom HF models.

import { $ } from "../forms/dom.js";
import { current, defaults, modelStatus, setModelStatus } from "./state.js";
import { clearStaleSaved, clearedKeys, collect, formDirty, markClean, reportDirty } from "../settings.js";
import { renderSetupBanner } from "./system.js";

/* ---------- built-in engines + model management ---------- */

/** The two engines with built-in models: their element ids start with it.
 * @typedef {"stt" | "cleanup"} ModelKind */

// The settings UI offers a simple Built-in / External choice; anything that
// isn't the in-process engine routes through the "remote" OpenAI-compatible
// path, so the external option always maps to "remote".
/** @param {ModelKind} kind */
export function engineValue(kind) {
  const v = /** @type {HTMLInputElement} */ (document.querySelector(`input[name="${kind}-engine"]:checked`)).value;
  return v === "builtin" ? "builtin" : "remote";
}

export function selectEngine(kind, engine) {
  const v = engine === "builtin" ? "builtin" : "external";
  const radio = /** @type {HTMLInputElement | null} */ (
    document.querySelector(`input[name="${kind}-engine"][value="${v}"]`)
  );
  if (radio) radio.checked = true;
}

/** @param {ModelKind} kind */
export function syncEngine(kind) {
  const builtin = engineValue(kind) === "builtin";
  $(`${kind}-builtin-fields`).hidden = !builtin;
  $(`${kind}-external-fields`).hidden = builtin;
  $(`${kind}-engine-state-builtin`).hidden = !builtin;
  $(`${kind}-engine-state-external`).hidden = builtin;
  renderManage(kind);
}

/** @param {ModelKind} kind */
export function populateModelSelect(kind) {
  const select = $(`${kind}-builtin-model`);
  select.replaceChildren();
  for (const m of modelStatus[kind]) {
    const option = document.createElement("option");
    option.value = m.id;
    option.textContent = m.label;
    select.appendChild(option);
  }
}

// Per-kind handles to the live progress bar / status so download progress
// events can find their row.
const manage = { stt: {}, cleanup: {} };
export const modelDownloads = new Map();

export function modelDownloadKey(kind, modelId) {
  return `${kind}:${modelId}`;
}

function showModelError(modelId, error) {
  for (const kind of ["stt", "cleanup"]) {
    const ui = manage[kind];
    if (ui && ui.modelId === modelId) {
      ui.status.textContent = error;
      ui.status.className = "status err";
    }
  }
  const kind = ["stt", "cleanup"].find((candidate) => modelStatus?.[candidate]?.some((model) => model.id === modelId));
  if (kind) announceModelStatus(kind, modelId, error);
}

/** @param {ModelKind} kind */
export function renderManage(kind) {
  const container = $(`${kind}-model-manage`);
  if (!container || !modelStatus) return;
  const modelId = $(`${kind}-builtin-model`).value;
  const restoreDownloadFocus = manage[kind]?.modelId === modelId && manage[kind].btn === document.activeElement;
  const info = modelStatus[kind].find((m) => m.id === modelId);
  container.replaceChildren();
  manage[kind] = { modelId };
  if (!info) return;

  const note = document.createElement("p");
  note.className = "hint";
  note.textContent = info.note;

  const bar = document.createElement("div");
  bar.className = "dl-bar";
  bar.hidden = true;
  const fill = document.createElement("div");
  fill.className = "dl-fill";
  bar.appendChild(fill);

  const row = document.createElement("div");
  row.className = "row";
  const status = document.createElement("span");
  status.className = "status";
  const btn = document.createElement("button");
  const ui = { modelId, bar, fill, status, btn };
  const download = modelDownloads.get(modelDownloadKey(kind, modelId));

  if (info.installed) {
    status.textContent = i18n.t("rt.downloaded");
    status.className = "status ok";
    btn.textContent = i18n.t("rt.remove");
    btn.className = "ghost danger";
    // For a custom model "Remove" also forgets its definition, since there's no
    // curated reason to keep an un-downloaded custom entry around.
    btn.onclick = () => (info.custom ? removeCustomModel(modelId) : removeModel(kind, modelId));
  } else {
    if (download) {
      bar.hidden = false;
      fill.style.width = `${Math.round(download.fraction * 100)}%`;
      status.textContent = download.message || i18n.t("download.downloading");
      btn.textContent = i18n.t("rt.cancel");
      btn.className = "ghost";
      btn.onclick = () => earheart.invoke("models:cancel", { kind, modelId });
    } else {
      // Main keeps the last failure, so it shows even when this window
      // opened after the download's models:done (e.g. a wizard handoff).
      status.textContent = info.error || i18n.t("models.notDownloaded");
      if (info.error) status.className = "status err";
      btn.textContent = info.error ? i18n.t("models.retryDownload") : i18n.t("models.download");
      btn.className = "ghost";
      btn.onclick = () => downloadModel(kind, modelId);
    }
  }
  row.append(btn, status);
  // A custom model that isn't downloaded still needs a way off the list.
  if (info.custom && !info.installed) {
    const forget = document.createElement("button");
    forget.textContent = i18n.t("rt.removeFromList");
    forget.className = "ghost danger";
    forget.onclick = () => removeCustomModel(modelId);
    row.append(forget);
  }
  container.append(note, bar, row);
  manage[kind] = ui;
  if (restoreDownloadFocus && !btn.disabled) btn.focus({ preventScroll: true });
}

// Model outcomes announce through one persistent sr-only live region: the
// visible per-row span is rebuilt by renderManage and cannot speak reliably.
function announceModelStatus(kind, modelId, message) {
  const info = modelStatus?.[kind]?.find((m) => m.id === modelId);
  $("model-dl-announce").textContent = `${info ? info.label : modelId}: ${message}`;
}

async function downloadModel(kind, modelId) {
  const key = modelDownloadKey(kind, modelId);
  if (modelDownloads.has(key)) return;
  modelDownloads.set(key, { fraction: 0, message: i18n.t("download.downloading") });
  renderManage(kind);

  // While the download runs, the same button cancels it (the wizard offers the
  // same escape; without it a multi-minute download in Settings is a one-way
  // trip). models:cancel aborts the in-flight transfer in the main process.
  try {
    const result = await earheart.invoke("models:download", { kind, modelId });
    if (result.error === "Already downloading") {
      // Another window owns this transfer; keep this row bound to its broadcasts.
      const active = modelDownloads.get(key);
      if (active) active.message = i18n.t("download.downloading");
    }
  } catch (err) {
    finishModelDownload({ kind, modelId, ok: false, error: err.message });
  }
}

export async function finishModelDownload(result) {
  const { kind, modelId, ok, cancelled, error } = result;
  modelDownloads.delete(modelDownloadKey(kind, modelId));
  const selectedModelId = manage[kind]?.modelId;
  await refreshModels({ [kind]: selectedModelId });
  if (!ok && manage[kind]?.modelId === modelId) {
    const ui = manage[kind];
    ui.bar.hidden = true;
    ui.btn.textContent = cancelled ? i18n.t("models.download") : i18n.t("models.retryDownload");
    ui.btn.className = "ghost";
    ui.btn.onclick = () => downloadModel(kind, modelId);
    ui.status.textContent = cancelled ? i18n.t("models.cancelled") : error || i18n.t("models.downloadFailed");
    ui.status.className = cancelled ? "status" : "status err";
  }
  announceModelStatus(
    kind,
    modelId,
    ok ? i18n.t("rt.downloaded") : cancelled ? i18n.t("models.cancelled") : error || i18n.t("models.downloadFailed")
  );
}

earheart.on("models:done", (result) => finishModelDownload(result));

// A language change redraws both rows in it.
i18n.onChange(() => {
  renderManage("stt");
  renderManage("cleanup");
});

// earheart.invoke that never rejects: a throw in the handler, a channel the
// bridge refuses, or no reply at all all come back as { ok: false, error },
// the same shape as a handler's own failure (and the IPC guard's refusal).
export async function invokeSafe(channel, payload) {
  try {
    const res = await (payload === undefined ? earheart.invoke(channel) : earheart.invoke(channel, payload));
    return res && typeof res === "object" ? res : { ok: false, error: i18n.t("rt.noReply") };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// While a removal runs (main first stops any download of the model, which can
// take a moment) the row says so and its buttons are disabled, so a second
// click can't send the same removal again.
function setRowRemoving(modelId, removing) {
  for (const kind of ["stt", "cleanup"]) {
    const ui = manage[kind];
    if (!ui || ui.modelId !== modelId) continue;
    for (const button of $(`${kind}-model-manage`).querySelectorAll("button")) {
      button.disabled = removing;
    }
    if (removing && ui.status) {
      ui.status.textContent = i18n.t("rt.removing");
      ui.status.className = "status";
    }
  }
}

async function removeModel(kind, modelId) {
  const info = modelStatus[kind].find((m) => m.id === modelId);
  const label = info ? info.label : modelId;
  const question = i18n.t("models.removeQuestion", { label });
  if (!(await confirmDialog(question, { confirmLabel: i18n.t("rt.remove"), danger: true }))) {
    return;
  }
  setRowRemoving(modelId, true);
  // A rejected call (or the IPC guard's { ok: false, error }) must not leave
  // the row on "Removing…" with its buttons disabled.
  const res = await invokeSafe("models:remove", { kind, modelId });
  setRowRemoving(modelId, false);
  if (res.ok) {
    // Announce before refreshing, while modelStatus still has the label.
    announceModelStatus(kind, modelId, i18n.t("models.removed"));
    await refreshModels();
  } else {
    showModelError(modelId, res.error || i18n.t("models.removeFailed"));
  }
}

// Remove a custom model entirely: its files (if downloaded) and its definition.
async function removeCustomModel(modelId) {
  const info = [...modelStatus.stt, ...modelStatus.cleanup].find((m) => m.id === modelId);
  const label = info ? info.label : modelId;
  // An installed custom model loses its download too; say so, like the
  // curated models' confirm does.
  const question = info?.installed
    ? i18n.t("models.removeCustomInstalledQuestion", { label })
    : i18n.t("models.removeCustomQuestion", { label });
  if (!(await confirmDialog(question, { confirmLabel: i18n.t("rt.remove"), danger: true }))) return;
  setRowRemoving(modelId, true);
  const res = await invokeSafe("models:remove-custom", { modelId });
  setRowRemoving(modelId, false);
  if (res.ok) {
    current.customModels = res.customModels;
    // Main falls back to the default when the removed model was the saved
    // one. Adopt that, or refreshModels would keep pointing the select at the
    // removed id, which reads back as "" and gets saved as an empty model.
    // Main saved that fallback itself, so a form without edits stays so.
    const wasClean = !formDirty();
    if (res.kind && res.model) current[res.kind].builtin.model = res.model;
    announceModelStatus(res.kind || info?.kind, modelId, i18n.t("models.removed"));
    await refreshModels();
    if (wasClean) markClean();
  } else {
    showModelError(modelId, res.error || i18n.t("models.removeFailed"));
  }
}

// Resolves false when the status could not be read (see below).
// Re-pull model status and rebuild the dropdowns (custom models may have been
// added or removed), keeping the current selection — or a `preferred` id per
// kind, e.g. to select a model that was just added.
export async function refreshModels(preferred = {}) {
  // A failed status read keeps the last one: the rows and selects stay as
  // they were rather than breaking on a refusal.
  const status = await invokeSafe("models:status");
  if (!Array.isArray(status.stt) || !Array.isArray(status.cleanup)) {
    console.warn("models:status failed:", status.error);
    return false;
  }
  setModelStatus(status);
  for (const kind of ["stt", "cleanup"])
    for (const info of modelStatus[kind]) {
      if (info.download)
        modelDownloads.set(modelDownloadKey(kind, info.id), {
          fraction: ModelProgress.fraction({ ...info.download, total: info.download.total || info.bytes }),
          message: ModelProgress.label({ ...info.download, total: info.download.total || info.bytes }),
        });
    }
  renderSetupBanner();
  for (const kind of /** @type {const} */ (["stt", "cleanup"])) {
    const select = $(`${kind}-builtin-model`);
    const want = preferred[kind] || select.value || current[kind].builtin.model;
    populateModelSelect(kind);
    select.value = modelStatus[kind].some((m) => m.id === want) ? want : current[kind].builtin.model;
  }
  renderManage("stt");
  renderManage("cleanup");
  // A model added, downloaded or removed can move a select after the click
  // that started it was already checked.
  clearStaleSaved();
  reportDirty();
  return true;
}

// "42% · 280 MB / 660 MB" — concrete progress so a slow download reads as
// working, not stalled.
const progressLabel = ModelProgress.label;

earheart.on("models:progress", (p) => {
  const key = modelDownloadKey(p.kind, p.modelId);
  let download = modelDownloads.get(key);
  if (!download) {
    download = { fraction: 0, message: i18n.t("download.downloading") };
    modelDownloads.set(key, download);
  }
  download.fraction = p.fraction;
  download.message = progressLabel(p);
  renderSetupBanner();
  const m = manage[p.kind];
  if (m && m.modelId === p.modelId && m.fill) {
    m.fill.style.width = `${Math.round(p.fraction * 100)}%`;
    m.status.textContent = download.message;
    m.status.className = "status";
  }
});

document.querySelectorAll('input[name="stt-engine"]').forEach((r) => {
  r.addEventListener("change", () => syncEngine("stt"));
});
document.querySelectorAll('input[name="cleanup-engine"]').forEach((r) => {
  r.addEventListener("change", () => syncEngine("cleanup"));
});
$("stt-builtin-model").addEventListener("change", () => renderManage("stt"));
$("cleanup-builtin-model").addEventListener("change", () => renderManage("cleanup"));

$("cleanup-prompt-reset").addEventListener("click", () => {
  $("cleanup-prompt").value = defaults.cleanup.systemPrompt;
});

/* ---------- connection tests ---------- */

function bindTest(buttonId, resultId, channel, getCfg) {
  const btn = $(buttonId);
  btn.addEventListener("click", async () => {
    const el = $(resultId);
    // Disable while the test is in flight so a second click can't race a stale
    // response over the result (mirrors bindFetchModels).
    btn.disabled = true;
    el.textContent = i18n.t("rt.testing");
    el.className = "status";
    try {
      const result = await invokeSafe(channel, getCfg());
      if (result.ok) {
        el.textContent = result.sample
          ? i18n.t("models.testOkSample", { sample: result.sample })
          : i18n.t("models.testOk");
        el.className = "status ok";
      } else {
        el.textContent = result.error;
        el.className = "status err";
      }
    } catch (err) {
      // getCfg() itself threw: still never leave "Testing…" up.
      el.textContent = i18n.t("rt.requestFailed", { message: err.message });
      el.className = "status err";
    } finally {
      btn.disabled = false;
    }
  });
}

// The form never holds the saved key: with the key field empty, main tests
// with the saved one (for the saved server only), and "Remove saved key"
// tests without a key (main/ipc/models.js withSavedKey).
const keyChoice = (section) => (clearedKeys().includes(section) ? { clearKey: true } : {});
bindTest("stt-test", "stt-test-result", "stt:test", () => ({ ...collect().stt, ...keyChoice("stt") }));
bindTest("cleanup-test", "cleanup-test-result", "cleanup:test", () => ({
  ...collect().cleanup,
  ...keyChoice("cleanup"),
  enabled: true,
}));

// Fetch the model list from an external OpenAI-compatible service and offer it
// as autocomplete on the model input (a <datalist>). The input stays editable
// so a user can still type a model the server doesn't advertise.
function bindFetchModels(buttonId, resultId, datalistId, getCfg) {
  const btn = $(buttonId);
  btn.addEventListener("click", async () => {
    const el = $(resultId);
    // Guard against a second click firing a concurrent fetch while one is
    // in flight.
    btn.disabled = true;
    el.textContent = i18n.t("rt.fetching");
    el.className = "status";
    try {
      const result = await invokeSafe("models:list-remote", getCfg());
      if (!result.ok) {
        el.textContent = result.error;
        el.className = "status err";
        return;
      }
      const list = $(datalistId);
      list.replaceChildren(
        ...result.models.map((id) => {
          const opt = document.createElement("option");
          opt.value = id;
          return opt;
        })
      );
      el.textContent = result.models.length
        ? i18n.t("models.fetched", { count: result.models.length })
        : i18n.t("models.noneReported");
      el.className = result.models.length ? "status ok" : "status";
    } catch (err) {
      el.textContent = i18n.t("rt.requestFailed", { message: err.message });
      el.className = "status err";
    } finally {
      btn.disabled = false;
    }
  });
}

bindFetchModels("stt-fetch-models", "stt-fetch-result", "stt-model-list", () => {
  const c = collect().stt;
  return { section: "stt", baseUrl: c.baseUrl, apiKey: c.apiKey, ...keyChoice("stt") };
});
bindFetchModels("cleanup-fetch-models", "cleanup-fetch-result", "cleanup-model-list", () => {
  const c = collect().cleanup;
  return { section: "cleanup", baseUrl: c.baseUrl, apiKey: c.apiKey, ...keyChoice("cleanup") };
});

/* ---------- add a custom model from a Hugging Face repo ---------- */

function humanSize(bytes) {
  if (!bytes) return "";
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

// Paste a Hugging Face repo URL or owner/model → "Find versions" lists its
// variants (GGUF quantizations for cleanup, transducer precisions for STT) →
// "Add" registers the chosen one as a custom model, which then downloads and
// removes through the same UI as the built-ins.
/** @param {ModelKind} kind */
function bindAddCustomModel(kind) {
  const urlInput = $(`${kind}-hf-url`);
  const findBtn = $(`${kind}-hf-find`);
  const result = $(`${kind}-hf-result`);
  const pick = $(`${kind}-hf-pick`);
  const variantSelect = $(`${kind}-hf-variant`);
  const addBtn = $(`${kind}-hf-add`);
  const browseBtn = $(`${kind}-hf-browse`);

  // Opens the hub in the browser, pre-filtered to this kind; the user copies
  // a repo from there into the field above. Disabled while the browser is
  // being asked, so a double-click doesn't open two tabs.
  let browseError = null;
  browseBtn.addEventListener("click", async () => {
    browseBtn.disabled = true;
    try {
      const res = await invokeSafe("models:browse-hf", { kind });
      if (!res.ok) {
        browseError = res.error;
        result.textContent = res.error;
        result.className = "status err";
      } else if (browseError !== null && result.textContent === browseError) {
        // Clear only our own stale error, never a Find/Add status.
        result.textContent = "";
        result.className = "status";
        browseError = null;
      }
    } finally {
      browseBtn.disabled = false;
    }
  });

  findBtn.addEventListener("click", async () => {
    const url = urlInput.value.trim();
    if (!url) return;
    findBtn.disabled = true;
    pick.hidden = true;
    result.textContent = i18n.t("rt.lookingUpVersions");
    result.className = "status";
    try {
      const res = await invokeSafe("models:hf-variants", { kind, url });
      if (!res.ok) {
        result.textContent = res.error;
        result.className = "status err";
        return;
      }
      variantSelect.replaceChildren(
        ...res.variants.map((v) => {
          const opt = document.createElement("option");
          opt.value = v.label;
          const size = humanSize(v.totalBytes);
          // The variant label and size are data; only "recommended" is copy.
          const recommended = v.label === res.recommended;
          const params = { label: v.label, size };
          opt.textContent = size
            ? recommended
              ? i18n.t("models.variantSizeRecommended", params)
              : i18n.t("models.variantSize", params)
            : recommended
              ? i18n.t("models.variantRecommended", params)
              : v.label;
          return opt;
        })
      );
      if (res.recommended) variantSelect.value = res.recommended;
      pick.hidden = false;
      result.textContent = i18n.t("rt.repoVersions", { repo: res.repo, count: res.variants.length });
      result.className = "status ok";
    } finally {
      findBtn.disabled = false;
    }
  });

  addBtn.addEventListener("click", async () => {
    const url = urlInput.value.trim();
    const variant = variantSelect.value;
    if (!url || !variant) return;
    addBtn.disabled = true;
    result.textContent = i18n.t("rt.adding");
    result.className = "status";
    try {
      const res = await invokeSafe("models:add-custom", { kind, url, variant });
      if (!res.ok) {
        result.textContent = res.error;
        result.className = "status err";
        return;
      }
      // Keep `current` in sync so a later settings save doesn't drop the model.
      current.customModels = res.customModels;
      await refreshModels({ [kind]: res.modelId });
      urlInput.value = "";
      pick.hidden = true;
      result.textContent = i18n.t("rt.addedClickDownloadToFetch");
      result.className = "status ok";
    } catch (err) {
      result.textContent = i18n.t("rt.requestFailed", { message: err.message });
      result.className = "status err";
    } finally {
      addBtn.disabled = false;
    }
  });
}
bindAddCustomModel("stt");
bindAddCustomModel("cleanup");
