// Settings window renderer: the index, hotkeys, microphone, the form's
// populate/collect, and Save. An ES module (epic #427 M6), like the section
// modules beside it in settings/; settings/init.js boots the page. The state
// the sections share is in settings/state.js. The shared helpers (i18n,
// hotkey-capture.js, settings-sync.js, …) are classic scripts settings.html
// loads first, used here as the globals they define.

import { $ } from "./forms/dom.js";
import {
  baseline, cleanupStyles, current, defaults, formBaseline, keyStorage, keys, modelStatus,
  nextNavigation, platform, promptOffer, setBaseline, setCurrent, setFormBaseline, setKeyStorage,
  setKeys, setPromptOffer,
} from "./settings/state.js";
import {
  engineValue, finishModelDownload, invokeSafe, modelDownloadKey, modelDownloads, refreshModels,
  renderManage, selectEngine, syncEngine,
} from "./settings/models.js";
import { renderRecordingsStatus } from "./settings/history.js";
import {
  collectFormatting, renderFormatting, renderSnippets, snippetEditorDirty, snippetsList,
} from "./settings/automation.js";
import { formSnapshot } from "./settings/system.js";
import { bootSettings } from "./settings/init.js";

// Section → the server (URL origin) its saved key was saved for, and the
// sections whose saved key the last save removed because their server
// changed (main/ipc/settings.js withResolvedKeys).
let keyServers = {};
let droppedKeys = new Set();

/* ---------- section index ---------- */

// Every section sits on one scrolling page; the index on the left
// only navigates. Its highlight tracks the section currently in view (scroll
// spy), and clicking an entry glides the panel to that section (the easing
// comes from CSS scroll-behavior, which prefers-reduced-motion collapses).
// Roving tabindex keeps the index a single tab stop; arrows move within it.
const tabButtons = [...document.querySelectorAll(".tab")];
const panels = [...document.querySelectorAll(".panel")];
const panelHost = document.querySelector("main");

// Which index entry is lit — no scrolling. aria-current (not aria-selected):
// the index is navigation within one page, not a tablist swapping panels.
function markActiveTab(name) {
  for (const t of tabButtons) {
    const on = t.dataset.tab === name;
    t.classList.toggle("active", on);
    if (on) t.setAttribute("aria-current", "true");
    else t.removeAttribute("aria-current");
    t.tabIndex = on ? 0 : -1;
    if (on) keepInRail(t);
  }
}

// A short compact window scrolls the icon rail (its scrollbar is hidden), so
// the scroll spy brings the "you are here" entry into view. Only the rail
// scrolls: scrollIntoView would move the page panel too.
function keepInRail(tab) {
  const rail = tab.parentElement;
  if (rail.scrollHeight <= rail.clientHeight) return;
  const box = rail.getBoundingClientRect();
  const r = tab.getBoundingClientRect();
  if (r.top < box.top) rail.scrollTop -= box.top - r.top + 8;
  else if (r.bottom > box.bottom) rail.scrollTop += r.bottom - box.bottom + 8;
}

// Below 600px the index is an icon rail whose labels are visually hidden
// (settings.css): there, and only there, each icon gets its label as a hover
// tooltip. At full width the label is on screen, so a tooltip would repeat it.
// Follows the window across the breakpoint and the label across languages.
const compactRail = matchMedia("(max-width: 599px)");
function syncRailTooltips() {
  for (const tab of tabButtons) {
    const label = tab.querySelector(".tab-label")?.textContent.trim();
    if (compactRail.matches && label) tab.title = label;
    else tab.removeAttribute("title");
  }
}
compactRail.addEventListener("change", syncRailTooltips);
i18n.onChange(syncRailTooltips);
syncRailTooltips();

// While a click-initiated glide is in flight, the spy would highlight every
// entry the scroll passes through; hold the chosen one until the scroll settles.
let spyHeld = false;

// `focus` keeps focus on the index button (arrow-key roving); `focusSection`
// commits focus into the section itself (click/Enter activation) so the next
// Tab continues from the jumped-to section instead of the top of the page —
// all sections are always in the DOM now, so without this the index saves
// keyboard users nothing.
export function activateTab(name, { focus = false, focusSection = false } = {}) {
  markActiveTab(name);
  if (focus) tabButtons.find((t) => t.dataset.tab === name)?.focus();
  const section = panels.find((p) => p.id === `tab-${name}`);
  if (!section) return;
  // Where this glide will land: the section's top under the 12px
  // scroll-margin, clamped to the scrollable range. If we're already there,
  // no scroll (and no scrollend to release the hold) will happen — so only
  // hold the highlight when a glide is actually coming.
  const target = Math.max(
    0,
    Math.min(
      section.offsetTop - 12, // main is the section's positioned offset parent
      panelHost.scrollHeight - panelHost.clientHeight
    )
  );
  spyHeld = Math.abs(panelHost.scrollTop - target) > 1;
  section.scrollIntoView({ block: "start" });
  // preventScroll: the glide above owns the motion; focus() must not fight
  // it with its own instant scroll.
  if (focusSection) {
    section.querySelector(".legend")?.focus({ preventScroll: true });
  }
}

// The user scrolling over a held glide takes the highlight back immediately.
panelHost.addEventListener("wheel", () => (spyHeld = false), { passive: true });
panelHost.addEventListener("touchstart", () => (spyHeld = false), {
  passive: true,
});

// The section whose top has passed the read line (a small offset under the
// panel's top edge) is the current one; hitting the end of the scroll always
// highlights the last entry, which could otherwise never reach the line.
// Panel ids are `tab-<name>`; the index buttons carry the bare name.
const sectionName = (panel) => panel.id.replace(/^tab-/, "");

function spySections() {
  if (spyHeld) return;
  const fromTop = panelHost.scrollTop;
  const atEnd =
    fromTop + panelHost.clientHeight >= panelHost.scrollHeight - 4;
  let name = panels[0] ? sectionName(panels[0]) : null;
  if (atEnd) {
    name = sectionName(panels[panels.length - 1]);
  } else {
    for (const p of panels) {
      if (p.offsetTop - 40 <= fromTop) {
        name = sectionName(p);
      }
    }
  }
  // Only touch the index when the section changes: scroll fires far more
  // often than the answer moves.
  if (name && !tabButtons.find((t) => t.dataset.tab === name)?.classList.contains("active")) {
    markActiveTab(name);
  }
}

// Synchronous on purpose: the highlight answers the scroll that moved it
// (settings-smoke reads it in the same task). The reads are cheap against a
// clean layout; the guard above keeps the writes to section changes.
panelHost.addEventListener("scroll", spySections, { passive: true });
panelHost.addEventListener("scrollend", () => {
  spyHeld = false;
  spySections();
});

tabButtons.forEach((tab, i) => {
  // Click covers Enter/Space on the focused button too (native semantics).
  tab.addEventListener("click", () => {
    nextNavigation();
    activateTab(tab.dataset.tab, { focusSection: true });
  });
  tab.addEventListener("keydown", (event) => {
    const step =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (!step) return;
    event.preventDefault();
    const next = tabButtons[(i + step + tabButtons.length) % tabButtons.length];
    nextNavigation();
    activateTab(next.dataset.tab, { focus: true });
  });
});

// Seat the roving tabindex before any interaction: without this, every index
// button is its own Tab stop until the first click or scroll runs
// markActiveTab (native buttons default to tabIndex 0).
markActiveTab("general");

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

// The pause hotkey is optional: Clear unbinds it entirely (empty = not
// registered) rather than resetting to a default.
const pauseHotkeyInput = $("pause-hotkey");
wireHotkeyCapture(pauseHotkeyInput, {
  apply: (accelerator) => {
    current.pauseHotkey = accelerator;
    pauseHotkeyInput.value = displayHotkey(accelerator);
  },
  restore: () => current?.pauseHotkey || "",
});
$("pause-hotkey-clear").addEventListener("click", () => {
  current.pauseHotkey = "";
  pauseHotkeyInput.value = "";
});

// The discard hotkey is optional in the same way: Clear unbinds it.
const discardHotkeyInput = $("discard-hotkey");
wireHotkeyCapture(discardHotkeyInput, {
  apply: (accelerator) => {
    current.discardHotkey = accelerator;
    discardHotkeyInput.value = displayHotkey(accelerator);
  },
  restore: () => current?.discardHotkey || "",
});
$("discard-hotkey-clear").addEventListener("click", () => {
  current.discardHotkey = "";
  discardHotkeyInput.value = "";
});

const paletteHotkeyInput = $("palette-hotkey");
wireHotkeyCapture(paletteHotkeyInput, {
  apply: accelerator => { current.paletteHotkey = accelerator; paletteHotkeyInput.value = displayHotkey(accelerator); },
  restore: () => current?.paletteHotkey || "",
});
$("palette-hotkey-clear").addEventListener("click", () => { current.paletteHotkey = ""; paletteHotkeyInput.value = ""; });
async function openCommands() {
  const result = await invokeSafe("palette:open");
  const status = $("commands-status");
  status.textContent = result.ok ? "" : result.error;
  status.className = result.ok ? "status" : "status err";
}
$("commands").addEventListener("click", openCommands);
document.addEventListener("keydown", event => {
  if (event.isComposing || event.repeat || document.querySelector(".capturing")) return;
  if ((platform === "darwin" ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
    event.preventDefault(); openCommands();
  }
});

const correctHotkeyInput = $("correct-hotkey");
wireHotkeyCapture(correctHotkeyInput, {
  apply: (accelerator) => {
    current.correctHotkey = accelerator;
    correctHotkeyInput.value = displayHotkey(accelerator);
  },
  restore: () => current?.correctHotkey || "",
});
$("correct-hotkey-clear").addEventListener("click", () => {
  current.correctHotkey = "";
  correctHotkeyInput.value = "";
});

// The voice command hotkey (#344) is optional like the others.
const commandsHotkeyInput = $("commands-hotkey");
wireHotkeyCapture(commandsHotkeyInput, {
  apply: (accelerator) => {
    current.commands = { ...current.commands, hotkey: accelerator };
    commandsHotkeyInput.value = displayHotkey(accelerator);
  },
  restore: () => current?.commands?.hotkey || "",
});
$("commands-hotkey-clear").addEventListener("click", () => {
  current.commands = { ...current.commands, hotkey: "" };
  commandsHotkeyInput.value = "";
});

// Remote fields show only for the remote engine; the engine hint says where
// the text goes either way.
function renderCommandsEngine() {
  const remote = $("commands-engine").value === "remote";
  $("commands-remote").hidden = !remote;
  $("commands-engine-hint").textContent = remote ? "" : i18n.t("rt.commandsLocalHint");
}
$("commands-engine").addEventListener("change", renderCommandsEngine);
i18n.onChange(renderCommandsEngine);

// What this OS can do, from main (settings:get commandCapabilities).
// The reasons are main's own text; only the framing here is translated.
let lastCommandCapabilities = null;
export function renderCommandCapabilities(caps) {
  if (!caps) return;
  lastCommandCapabilities = caps;
  const parts = [];
  if (!caps.capture?.ok) {
    parts.push(caps.capture?.reason
      ? i18n.t("rt.commandsCaptureUnavailable", { reason: caps.capture.reason })
      : i18n.t("rt.commandsCaptureUnsupported"));
  }
  if (!caps.apply?.ok) parts.push(caps.apply?.reason || i18n.t("rt.commandsApplyUnavailable"));
  if (platform !== "darwin") parts.push(i18n.t("rt.commandsPasswordWarning"));
  $("commands-capabilities").textContent = parts.join(" ");
}
i18n.onChange(() => renderCommandCapabilities(lastCommandCapabilities));

/* ---------- background audio ---------- */

export const DUCK_STATUS_REFRESH_MS = 2000;

// The "Lower other audio while recording" status line, shared with the setup
// wizard (renderer/ducking-status.js).
export const refreshDuckStatus = () => DuckingStatus.show($("duck-status"));
// A language change resets the line to its static default: say it again.
i18n.onChange(() => refreshDuckStatus());

/* ---------- microphone list ---------- */

// "Play" next to the record sound volume (#341): the start then the stop cue
// at the typed volume, on a throwaway context so nothing lingers. Purely a
// preview — any failure just stays silent.
const RECORD_SOUND_PREVIEW_GAP_MS = 300;
$("record-sound-test").addEventListener("click", () => {
  let ctx = null;
  try {
    const percent = numInRange("record-sound-volume", defaults?.audio?.recordSoundVolumePercent ?? 60);
    ctx = new AudioContext();
    const volume = percent / 100;
    ctx.resume().catch(() => {});
    const first = playCue(ctx, "start", volume);
    setTimeout(() => {
      const second = playCue(ctx, "stop", volume);
      setTimeout(() => ctx.close().catch(() => {}), (second?.ms || 0) + 200);
    }, (first?.ms || 0) + RECORD_SOUND_PREVIEW_GAP_MS);
  } catch {
    ctx?.close().catch(() => {});
  }
});

// Saving from any section must preserve the configured device, even before
// the user opens the microphone picker or grants microphone access.
function showSavedMicrophone(deviceId) {
  const select = $("mic-device");
  if (deviceId && !select.querySelector(`option[value="${CSS.escape(deviceId)}"]`)) {
    const saved = document.createElement("option");
    saved.value = deviceId;
    saved.textContent = i18n.t("rt.configuredMicrophone");
    select.appendChild(saved);
  }
  select.value = deviceId || "";
}

async function loadMicrophones() {
  const select = $("mic-device");
  const status = $("mic-device-status");
  try {
    // Ask for permission once so device labels are populated.
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    const devices = await navigator.mediaDevices.enumerateDevices();
    const microphones = devices.filter(
      (d) => d.kind === "audioinput" && d.deviceId !== "default"
    );
    microphones.forEach((d) => {
      const existing = select.querySelector(`option[value="${CSS.escape(d.deviceId)}"]`);
      if (existing) {
        existing.textContent = d.label || existing.textContent;
        return;
      }
      const option = document.createElement("option");
      option.value = d.deviceId;
      option.textContent = d.label || i18n.t("rt.microphoneNumbered", { n: String(select.length) });
      select.appendChild(option);
    });
    if (
      current.audio.deviceId &&
      !microphones.some((d) => d.deviceId === current.audio.deviceId)
    ) {
      const configured = select.querySelector(`option[value="${CSS.escape(current.audio.deviceId)}"]`);
      if (configured) {
        configured.textContent = i18n.t("rt.configuredMicrophoneNotConnected");
        status.textContent = i18n.t("rt.savedMicrophoneNotFound");
      }
    }
    if (typeof onMicrophonesListed === "function") onMicrophonesListed(devices);
  } catch {
    // Keep the current choice if device discovery is unavailable.
  }
}

// ---- Automatic selection (#339) ----
// The three controls are written ONLY by populate()/showMicPolicy() and the
// post-save sync above, never by device enumeration: loadMicrophones() reports
// what it found through onMicrophonesListed(), and renderMicPolicy() reads the
// controls to draw the preview. So a choice made while enumeration runs can't
// be overwritten by it.
let micDevices = [];
// The discovery the first focus started (settings-smoke awaits it).
export let micDiscovery = null;
let micClasses = null; // { records, available } once the probe answered

function showMicPolicy(audio) {
  $("mic-mode").value = audio.micMode === "auto" ? "auto" : "manual";
  $("mic-bluetooth").checked = audio.micIncludeBluetooth !== false;
  $("mic-virtual").checked = audio.micIncludeVirtual !== false;
  renderMicPolicy();
}

function onMicrophonesListed(devices) {
  micDevices = devices.filter((d) => d.kind === "audioinput");
  renderMicPolicy();
}

export function renderMicPolicy() {
  const auto = $("mic-mode").value === "auto";
  $("mic-auto-options").hidden = !auto;
  // The probe answered with nothing: say the toggles may be inert here.
  $("mic-class-hint").hidden = !(auto && micClasses && !micClasses.available);
  const status = $("mic-auto-status");
  if (!auto) {
    status.textContent = "";
    return;
  }
  if (!micDevices.some((d) => d.label)) {
    status.textContent = i18n.t("rt.micCurrentlyUndecided");
    return;
  }
  const picked = resolveMicrophone({
    mode: "auto",
    savedId: $("mic-device").value,
    includeBluetooth: $("mic-bluetooth").checked,
    includeVirtual: $("mic-virtual").checked,
    devices: micDevices,
    records: micClasses?.records || [],
  });
  status.textContent = picked.notice
    ? i18n.t("rt.micCurrently", { name: picked.notice.replace(/^./, (c) => c.toLocaleLowerCase(i18n.locale)) })
    : picked.label
      ? i18n.t("rt.micCurrently", { name: picked.label })
      : i18n.t("rt.micCurrentlySystemDefault");
}
i18n.onChange(renderMicPolicy);

export async function initMicrophonePolicy() {
  // The native picker needs permission for device labels. Start discovery
  // once, when a microphone control receives keyboard or pointer focus.
  const focusListeners = new AbortController();
  const discover = () => {
    focusListeners.abort();
    micDiscovery = loadMicrophones();
  };
  for (const id of ["mic-mode", "mic-bluetooth", "mic-virtual", "mic-device"]) {
    $(id).addEventListener("focus", discover, { signal: focusListeners.signal });
    $(id).addEventListener("change", renderMicPolicy);
  }
  try {
    // Settings may wait for the OS tool; a take never does.
    micClasses = await earheart.invoke("mics:classes", { wait: 5000 });
  } catch {
    micClasses = { records: [], available: false };
  }
  renderMicPolicy();
}

/* ---------- populate / collect ---------- */

function showOutputMode(output) {
  const mode = displayedOutputMode(output);
  (
    document.querySelector(`input[name="output-mode"][value="${mode}"]`) ||
    document.querySelector('input[name="output-mode"][value="paste"]')
  ).checked = true;
}

// The hotkey fields show `current`'s accelerators; no control holds them.
export function showHotkeys() {
  hotkeyInput.value = displayHotkey(current.hotkey);
  pauseHotkeyInput.value = displayHotkey(current.pauseHotkey || "");
  discardHotkeyInput.value = displayHotkey(current.discardHotkey || "");
  correctHotkeyInput.value = displayHotkey(current.correctHotkey || "");
  paletteHotkeyInput.value = displayHotkey(current.paletteHotkey || "");
  commandsHotkeyInput.value = displayHotkey(current.commands?.hotkey || "");
}

export function populate() {
  showHotkeys();
  $("activation-mode").value = current.activationMode || "toggle";
  $("double-tap-window").value = current.doubleTapWindowMs ?? 500;
  $("double-tap-window-field").hidden = $("activation-mode").value !== "double-tap";
  $("commands-shortcut").textContent = displayHotkey("CommandOrControl+K");
  $("commands-engine").value = current.commands?.engine === "remote" ? "remote" : "builtin";
  $("commands-url").value = current.commands?.baseUrl || "";
  $("commands-model").value = current.commands?.model || "";
  $("commands-allow-apply").checked = current.commands?.allowApply !== false;
  renderCommandsEngine();
  showOutputMode(current.output);

  $("stt-url").value = current.stt.baseUrl;
  $("stt-model").value = current.stt.model;
  $("stt-language").value = current.stt.language;
  selectEngine("stt", current.stt.engine);
  $("stt-builtin-model").value = current.stt.builtin.model;
  $("stt-live-preview").checked = current.stt.livePreview?.enabled ?? true;

  $("cleanup-enabled").checked = current.cleanup.enabled;
  $("cleanup-url").value = current.cleanup.baseUrl;
  $("cleanup-model").value = current.cleanup.model;
  populateCleanupStyle();
  $("cleanup-dictionary").value = (current.cleanup.dictionary || []).join("\n");
  $("cleanup-aliases").value = formatAliases(current.cleanup.aliases);
  renderFormatting(current.formatting);
  renderVocabPacks(current.cleanup.vocabPacks);
  renderSnippets();
  $("cleanup-prompt").value = current.cleanup.systemPrompt;
  selectEngine("cleanup", current.cleanup.engine);
  resetKeyFields();
  renderUrlWarnings();
  $("cleanup-builtin-model").value = current.cleanup.builtin.model;
  syncCleanupEnabled();
  syncEngine("stt");
  syncEngine("cleanup");

  $("start-on-boot").checked = !!current.startOnBoot;
  $("enter-to-stop").checked = !!current.enterToStop;
  $("appearance").value = current.appearance || "system";
  populateUiLanguages();
  $("ui-language").value = EarheartI18n.normalizePreference(current.uiLanguage);

  $("history-enabled").checked = current.history.enabled;
  $("recordings-keep").checked = current.recordings?.keep === true;
  $("recordings-days").value = current.recordings?.maxAgeDays ?? defaults.recordings.maxAgeDays;
  $("recordings-mb").value = current.recordings?.maxMegabytes ?? defaults.recordings.maxMegabytes;
  renderRecordingsStatus();
  $("usage-enabled").checked = current.usage?.enabled !== false;
  $("usage-off-hint").hidden = $("usage-enabled").checked;
  $("typing-wpm").value = current.usage?.typingWpm ?? defaults.usage.typingWpm;
  $("output-single-line").checked = current.output.singleLine === true;
  $("updates-autocheck").checked = current.updates?.autoCheck !== false;
  $("updates-remind").checked = current.updates?.remind !== false;
  $("max-seconds").value = current.audio.maxRecordingSeconds;
  $("duck-other-audio").checked = current.audio.duckOtherAudio === true;
  showSavedMicrophone(current.audio.deviceId);
  showMicPolicy(current.audio);
  $("duck-level").value = current.audio.duckLevelPercent ?? defaults.audio.duckLevelPercent;
  $("record-sounds").checked = current.audio.recordSounds === true;
  $("record-sound-volume").value = current.audio.recordSoundVolumePercent ?? defaults.audio.recordSoundVolumePercent;
  $("idle-unload").value = current.engines?.idleUnloadMinutes ?? defaults.engines.idleUnloadMinutes;

}

// The Always replace textarea as records. Never throws, since every form
// comparison calls collect(): text that doesn't parse is carried as it is,
// so it still counts as an unsaved edit, and saveSettings refuses it with
// parseAliases' message before anything is sent.
function collectAliases() {
  const text = $("cleanup-aliases").value;
  try {
    return parseAliases(text);
  } catch {
    return { unparsed: text };
  }
}

$("activation-mode").addEventListener("change", () => {
  $("double-tap-window-field").hidden = $("activation-mode").value !== "double-tap";
});

export function collect() {
  return {
    ...current,
    hotkey: current.hotkey,
    activationMode: $("activation-mode").value === "double-tap" ? "double-tap" : "toggle",
    // Clamped as main clamps it; blank or junk keeps the stored value.
    doubleTapWindowMs: Number.isFinite(parseFloat($("double-tap-window").value))
      ? Math.round(Math.min(1000, Math.max(250, parseFloat($("double-tap-window").value))))
      : current.doubleTapWindowMs ?? 500,
    pauseHotkey: current.pauseHotkey || "",
    discardHotkey: current.discardHotkey || "",
    correctHotkey: current.correctHotkey || "",
    paletteHotkey: current.paletteHotkey || "",
    commands: {
      ...current.commands,
      hotkey: current.commands?.hotkey || "",
      engine: $("commands-engine").value === "remote" ? "remote" : "builtin",
      baseUrl: $("commands-url").value.trim(),
      apiKey: $("commands-key").value.trim(),
      model: $("commands-model").value.trim(),
      allowApply: $("commands-allow-apply").checked,
    },
    startOnBoot: $("start-on-boot").checked,
    enterToStop: $("enter-to-stop").checked,
    appearance: $("appearance").value,
    uiLanguage: $("ui-language").value,
    updates: {
      ...current.updates,
      autoCheck: $("updates-autocheck").checked,
      remind: $("updates-remind").checked,
    },
    output: {
      ...current.output,
      mode: document.querySelector('input[name="output-mode"]:checked').value,
      singleLine: $("output-single-line").checked,
      // Legacy files could hold restoreClipboard: false from the era when
      // that was the only way to keep the transcript on the clipboard; the
      // explicit paste-copy mode replaces it, so plain paste always restores.
      restoreClipboard: true,
    },
    stt: {
      ...current.stt,
      engine: engineValue("stt"),
      builtin: { ...current.stt.builtin, model: $("stt-builtin-model").value },
      baseUrl: $("stt-url").value.trim(),
      apiKey: $("stt-key").value.trim(),
      model: $("stt-model").value.trim(),
      language: $("stt-language").value.trim(),
      // Preserve the live-preview tuning (interval, caps); only the toggle is
      // surfaced in the UI.
      livePreview: {
        ...current.stt.livePreview,
        enabled: $("stt-live-preview").checked,
      },
    },
    formatting: collectFormatting(),
    cleanup: {
      ...current.cleanup,
      enabled: $("cleanup-enabled").checked,
      engine: engineValue("cleanup"),
      builtin: { ...current.cleanup.builtin, model: $("cleanup-builtin-model").value },
      baseUrl: $("cleanup-url").value.trim(),
      apiKey: $("cleanup-key").value.trim(),
      model: $("cleanup-model").value.trim(),
      ...collectCleanupStyle(),
      // One term per line in the textarea; stored as an array of trimmed,
      // non-empty lines.
      dictionary: $("cleanup-dictionary")
        .value.split("\n")
        .map((t) => t.trim())
        .filter(Boolean),
      aliases: collectAliases(),
      vocabPacks: collectVocabPacks(),
      systemPrompt: $("cleanup-prompt").value,
    },
    audio: {
      ...current.audio,
      deviceId: $("mic-device").value,
      // Automatic selection (#339). deviceId above is kept whatever the mode:
      // it is the manual choice and the fallback, never rewritten by auto.
      micMode: $("mic-mode").value === "auto" ? "auto" : "manual",
      micIncludeBluetooth: $("mic-bluetooth").checked !== false,
      micIncludeVirtual: $("mic-virtual").checked !== false,
      // Clamped to the field's own min/max: the markup's limits bind nothing
      // on their own, and a tiny or negative cap ends every dictation at once.
      maxRecordingSeconds: Math.round(
        numInRange(
          "max-seconds",
          current.audio?.maxRecordingSeconds ?? defaults.audio.maxRecordingSeconds
        )
      ),
      duckOtherAudio: $("duck-other-audio").checked,
      duckLevelPercent: Math.round(
        numInRange(
          "duck-level",
          current.audio?.duckLevelPercent ?? defaults.audio.duckLevelPercent
        )
      ),
      recordSounds: $("record-sounds").checked,
      recordSoundVolumePercent: Math.round(
        numInRange(
          "record-sound-volume",
          current.audio?.recordSoundVolumePercent ?? defaults.audio.recordSoundVolumePercent
        )
      ),
    },
    engines: {
      ...current.engines,
      // 0 (or blank) = never unload; otherwise the idle window in minutes.
      idleUnloadMinutes: Math.round(numInRange("idle-unload", 0)),
    },
    history: {
      ...current.history,
      enabled: $("history-enabled").checked,
    },
    // Kept recordings (#343). Main refuses `keep` without secure storage.
    recordings: {
      ...current.recordings,
      keep: $("recordings-keep").checked,
      maxAgeDays: Math.round(numInRange("recordings-days", current.recordings?.maxAgeDays ?? defaults.recordings.maxAgeDays)),
      maxMegabytes: Math.round(numInRange("recordings-mb", current.recordings?.maxMegabytes ?? defaults.recordings.maxMegabytes)),
    },
    // Usage counts (#347): the switch and the time-saved typing baseline.
    usage: {
      ...current.usage,
      enabled: $("usage-enabled").checked,
      typingWpm: Math.round(numInRange("typing-wpm", current.usage?.typingWpm ?? defaults.usage.typingWpm)),
    },
  };
}

export function syncCleanupEnabled() {
  const on = $("cleanup-enabled").checked;
  const fields = $("cleanup-fields");
  fields.classList.toggle("disabled", !on);
  // The .disabled class dims and sets pointer-events:none, which blocks the
  // mouse but leaves the controls in the tab order; `inert` also removes them
  // from keyboard focus and the accessibility tree so the visual and real
  // interactivity match.
  fields.inert = !on;
}
$("cleanup-enabled").addEventListener("change", syncCleanupEnabled);

/* ---------- cleanup style: preset slider vs custom sampling ---------- */

// A segmented control picks the mode. "Preset" shows the slider (verbatim →
// clean → polished); "Custom values" shows the raw sampling fields. Only the
// active mode's controls are visible, so switching is one click.
function styleMode() {
  const el = document.querySelector('input[name="cleanup-style-mode"]:checked');
  return el ? el.value : "preset";
}

function setStyleMode(mode) {
  const el = document.querySelector(`input[name="cleanup-style-mode"][value="${mode}"]`);
  if (el) el.checked = true;
}

// One option per shipped catalog, named in its own language so a user can find
// theirs whatever the current UI language is (#349). Idempotent.
function populateUiLanguages() {
  const select = $("ui-language");
  for (const tag of Object.keys(EarheartLocales)) {
    if (select.querySelector(`option[value="${tag}"]`)) continue;
    const option = document.createElement("option");
    option.value = tag;
    option.textContent = EarheartLocales[tag]["meta.name"] || tag;
    select.append(option);
  }
}

function populateCleanupStyle() {
  const c = current.cleanup;
  setStyleMode(c.style === "custom" ? "custom" : "preset");

  let idx = cleanupStyles.findIndex((s) => s.id === c.style);
  if (idx < 0) idx = cleanupStyles.findIndex((s) => s.id === "clean");
  if (idx < 0) idx = 0;
  $("cleanup-style").value = String(idx);

  const custom = c.custom || {};
  $("cleanup-temperature").value = custom.temperature ?? "";
  $("cleanup-top-p").value = custom.topP ?? "";
  $("cleanup-top-k").value = custom.topK ?? "";
  $("cleanup-min-p").value = custom.minP ?? "";

  renderStyleLabel();
  syncStyleMode();
}

export function renderStyleLabel() {
  const idx = parseInt($("cleanup-style").value, 10) || 0;
  const style = cleanupStyles[idx];
  if (!style) return;
  $("cleanup-style-label").textContent = style.label;
  $("cleanup-style-hint").textContent = style.hint;
  // Without this the slider announces bare "0/1/2" to screen readers.
  $("cleanup-style").setAttribute("aria-valuetext", `${style.label} — ${style.hint}`);
  // The custom pane's seed button tracks the slider's last position, which
  // persists while the preset pane is hidden.
  $("cleanup-custom-from-preset").textContent = i18n.t("rt.startFromPresetLabel", { label: style.label });
}

// Show only the active mode's controls; `hidden` also removes the inactive
// ones from the tab order and accessibility tree.
export function syncStyleMode() {
  const custom = styleMode() === "custom";
  $("cleanup-style-preset").hidden = custom;
  $("cleanup-style-custom").hidden = !custom;
}

// Clamp a parsed number into [min, max], falling back when the field is blank
// or unparseable so a stray entry never writes NaN into settings.
function num(id, min, max, fallback) {
  const v = parseFloat($(id).value);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

// num() bounded by the field's own min/max attributes, so the markup stays the
// one place each range is written down.
function numInRange(id, fallback) {
  return num(id, Number($(id).min), Number($(id).max), fallback);
}

function collectCleanupStyle() {
  const idx = parseInt($("cleanup-style").value, 10) || 0;
  const style = styleMode() === "custom" ? "custom" : cleanupStyles[idx]?.id || "clean";
  // A blanked field falls back to its saved value, not a neutral constant —
  // clearing a box must never silently change behaviour on save.
  const cur = current.cleanup.custom || {};
  return {
    style,
    custom: {
      temperature: num("cleanup-temperature", 0, 2, cur.temperature ?? 0.2),
      topP: num("cleanup-top-p", 0, 1, cur.topP ?? 1),
      topK: Math.round(num("cleanup-top-k", 0, 200, cur.topK ?? 0)),
      minP: num("cleanup-min-p", 0, 1, cur.minP ?? 0),
    },
  };
}

$("cleanup-style").addEventListener("input", renderStyleLabel);
document
  .querySelectorAll('input[name="cleanup-style-mode"]')
  .forEach((r) => r.addEventListener("change", syncStyleMode));

// Seed the custom fields from the preset the slider points at, so tweaking
// can start from a known-good profile instead of whatever was last saved.
$("cleanup-custom-from-preset").addEventListener("click", () => {
  const idx = parseInt($("cleanup-style").value, 10) || 0;
  const sampling = cleanupStyles[idx]?.sampling;
  if (!sampling) return;
  $("cleanup-temperature").value = sampling.temperature;
  $("cleanup-top-p").value = sampling.topP;
  $("cleanup-top-k").value = sampling.topK;
  $("cleanup-min-p").value = sampling.minP;
});


/* ---------- new default prompt offer ---------- */

// settings:get says when a new default prompt ships that this user hasn't
// decided on (settings.cleanupPromptOffer). An untouched earlier default only
// needs a yes or no; an edited prompt shows what the new default changes
// against theirs, so they can see what they would gain or lose.
export function renderPromptOffer() {
  const box = $("prompt-offer");
  box.hidden = !promptOffer;
  if (!promptOffer) return;
  const custom = promptOffer.kind === "custom";
  $("prompt-offer-text").textContent = custom ? i18n.t("rt.promptOfferCustom") : i18n.t("rt.promptOfferDefault");
  $("prompt-offer-keep").textContent = custom ? i18n.t("rt.promptOfferKeepMine") : i18n.t("rt.promptOfferKeepPrevious");
  const diff = $("prompt-offer-diff");
  diff.hidden = !custom;
  diff.replaceChildren();
  if (custom) {
    const marks = { same: "  ", del: "− ", add: "+ " };
    for (const d of foldUnchanged(diffLines($("cleanup-prompt").value, defaults.cleanup.systemPrompt))) {
      const row = document.createElement("span");
      row.className = d.op;
      row.textContent = d.op === "skip"
        ? `  … ${i18n.t("rt.unchangedLines", { count: d.count })}`
        : marks[d.op] + d.line;
      diff.append(row);
    }
  }
}
i18n.onChange(renderPromptOffer);

async function answerPromptOffer(decision) {
  $("prompt-offer-status").textContent = "";
  const result = await earheart.invoke("cleanup:prompt-offer", { decision });
  if (!result?.ok) {
    $("prompt-offer-status").textContent = i18n.t("rt.couldntSaveThat", { error: result?.error || i18n.t("rt.unknownError") });
    return;
  }
  // Saved by main already, so the field and its unsaved-changes baseline both
  // take the stored prompt (the answer doesn't leave the form looking edited),
  // and `current` takes the decision, which the next form save spreads back.
  const field = $("cleanup-prompt");
  const wasClean = !formDirty();
  field.value = result.systemPrompt;
  formBaseline.set(field, { value: field.value, checked: field.checked });
  current.cleanup = { ...current.cleanup, systemPrompt: result.systemPrompt, promptOfferDecided: result.promptOfferDecided };
  if (wasClean) markClean();
  setPromptOffer(null);
  renderPromptOffer();
}
$("prompt-offer-use").addEventListener("click", () => answerPromptOffer("use"));
$("prompt-offer-keep").addEventListener("click", () => answerPromptOffer("keep"));

// ---- Dictionary: starter packs and "Learn from a folder…" (#72) ----

function renderVocabPacks(enabled) {
  const box = $("vocab-packs");
  const on = new Set(enabled || []);
  box.textContent = "";
  for (const pack of VOCAB_PACKS) {
    const label = document.createElement("label");
    label.className = "choice";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = pack.id;
    input.checked = on.has(pack.id);
    input.addEventListener("change", updateVocabCount);
    label.append(input, vocabPackText(pack));
    box.append(label);
  }
  updateVocabCount();
}

function vocabPackText(pack) {
  return ` ${i18n.t("rt.vocabPackLabel", { label: pack.label, count: Math.min(pack.terms.length, PACK_TERMS_MAX) })}`;
}

// Relabel in place: the checkboxes themselves are tracked for unsaved edits.
i18n.onChange(() => {
  for (const input of $("vocab-packs").querySelectorAll("input")) {
    const pack = VOCAB_PACKS.find((p) => p.id === input.value);
    if (pack && input.nextSibling) input.nextSibling.textContent = vocabPackText(pack);
  }
  updateVocabCount();
});

function collectVocabPacks() {
  return [...$("vocab-packs").querySelectorAll("input:checked")].map((input) => input.value);
}

// What the cleanup prompt will carry: the user's terms plus the pack terms that
// fit under the prompt cap, against the dictionary's own limits.
export function updateVocabCount() {
  const user = vocabularyTerms($("cleanup-dictionary").value.split("\n"));
  const total = mergePromptTerms(user, collectVocabPacks()).length;
  const problem = dictionaryProblem(user);
  $("vocab-count").textContent = problem || i18n.t("rt.vocabCount", {
    count: user.length, limit: VOCAB_LIMITS.terms, total, max: PROMPT_TERMS_MAX,
  });
  $("vocab-count").classList.toggle("err", Boolean(problem));
}
$("cleanup-dictionary").addEventListener("input", updateVocabCount);

/* ---------- changes saved elsewhere ---------- */

// Main saved the settings (tray radio, update prompt, overlay drag, custom
// models, or this window's own save). Take the values only main writes, and
// show a shared field only when this save changed it — never repopulate the
// whole form, which would throw away edits the user hasn't saved yet.
let pendingSaveSnapshot = null;
function unchangedSinceSave(el) {
  if (!pendingSaveSnapshot) return true;
  return JSON.stringify({ value: el.value, checked: el.checked }) === JSON.stringify(pendingSaveSnapshot.get(el));
}

function applySettingsChange({ previous, current: saved }) {
  // Main already saved this change (the tray, the correction window, an
  // overlay drag), so a form that matched the last Save still matches disk.
  const matchedSave = savedForm !== null && formState() === savedForm;
  // Likewise a form with no unsaved edits still has none: what changed here
  // is on disk already.
  const wasClean = !formDirty();
  const flipped = [];
  if (Array.isArray(saved.dictionary) && JSON.stringify(previous.dictionary) !== JSON.stringify(saved.dictionary)) {
    const field = $("cleanup-dictionary");
    const focused = document.activeElement === field;
    const caret = [field.selectionStart, field.selectionEnd, field.selectionDirection];
    const merged = mergeVocabulary(baseline.dictionary, field.value.split("\n"), saved.dictionary);
    field.value = !focused && !field.value ? merged.join("\n")
      : mergeVocabularyText(baseline.dictionary, field.value, saved.dictionary);
    if (focused) field.setSelectionRange(...caret);
    current.cleanup.dictionary = merged;
    baseline.dictionary = [...saved.dictionary];
    flipped.push(i18n.t("rt.dictionaryUpdatedElsewhere"));
  }
  if (Array.isArray(saved.aliases) && JSON.stringify(previous.aliases) !== JSON.stringify(saved.aliases)) {
    // Another window (the correction window) added aliases. Append the ones
    // the field doesn't have yet as new lines and never rewrite what the user
    // typed, even when it doesn't parse yet; the save merges by heard form.
    const field = $("cleanup-aliases");
    const caret = [field.selectionStart, field.selectionEnd, field.selectionDirection];
    const focused = document.activeElement === field;
    const shown = new Set();
    for (const line of field.value.split("\n")) {
      const heardPart = line.split(/->|→/)[0];
      for (const heard of heardPart.split(",")) if (heard.trim()) shown.add(aliasKey(heard));
    }
    const before = new Set((baseline.aliases || []).flatMap((r) => r.heard.map(aliasKey)));
    const added = saved.aliases
      .map((r) => ({ term: r.term, heard: r.heard.filter((h) => !before.has(aliasKey(h)) && !shown.has(aliasKey(h))) }))
      .filter((r) => r.heard.length);
    if (added.length) {
      const text = formatAliases(added);
      field.value = field.value.trim() ? `${field.value.replace(/\n+$/, "")}\n${text}` : text;
      if (focused) field.setSelectionRange(...caret);
      flipped.push(i18n.t("rt.aliasesUpdatedElsewhere"));
    }
    const parsed = collectAliases();
    current.cleanup.aliases = Array.isArray(parsed) ? mergeAliases(baseline.aliases, parsed, saved.aliases) : saved.aliases;
    baseline.aliases = saved.aliases.map((r) => ({ term: r.term, heard: [...r.heard] }));
  }
  if (Array.isArray(saved.snippets) && JSON.stringify(previous.snippets) !== JSON.stringify(saved.snippets)) {
    // Saved elsewhere (another Settings or wizard window). Merge by snippet id
    // so unsaved edits here stay. If the two lists clash (the same trigger on
    // two snippets) nothing moves: the baseline stays put and Save names the
    // clash, instead of silently dropping either side.
    try {
      current.snippets = SnippetsLib.mergeSnippets(baseline.snippets, snippetsList(), saved.snippets);
      baseline.snippets = saved.snippets.map((r) => ({ id: r.id, triggers: [...r.triggers], content: r.content }));
      renderSnippets();
      flipped.push(i18n.t("rt.snippetsUpdatedElsewhere"));
    } catch {
      // Surfaces as an error on Save.
    }
  }
  current.overlay = saved.overlay;
  current.customModels = saved.customModels;
  current.updates = {
    ...current.updates,
    skippedVersion: saved.updates.skippedVersion,
    lastSeenVersion: saved.updates.lastSeenVersion,
  };
  if (
    previous.output.mode !== saved.output.mode ||
    previous.output.restoreClipboard !== saved.output.restoreClipboard
  ) {
    const shownBefore = document.querySelector('input[name="output-mode"]:checked')?.value;
    current.output = { ...current.output, mode: saved.output.mode, restoreClipboard: saved.output.restoreClipboard };
    const preserveEdit = ![...document.querySelectorAll('input[name="output-mode"]')].every(unchangedSinceSave);
    if (!preserveEdit) showOutputMode(saved.output);
    baseline.outputMode = sharedBaseline(saved).outputMode;
    // Only main's tray radios change the mode while this window is open.
    if (!preserveEdit && shownBefore !== displayedOutputMode(saved.output)) {
      flipped.push(i18n.t("rt.outputModeChangedFromThe"));
    }
  }
  const remind = saved.updates.remind !== false;
  if ((previous.updates.remind !== false) !== remind) {
    current.updates.remind = saved.updates.remind;
    const preserveEdit = !unchangedSinceSave($("updates-remind"));
    if (!preserveEdit && $("updates-remind").checked !== remind) {
      flipped.push(
        remind ? i18n.t("rt.remindersOnElsewhere") : i18n.t("rt.remindersOffFromPrompt")
      );
    }
    if (!preserveEdit) $("updates-remind").checked = remind;
    baseline.remind = remind;
  }
  // Re-take the snapshot so the next click doesn't clear "Saved"; a form that
  // already held unsaved edits drops it.
  if (matchedSave) savedForm = formState();
  if (wasClean) markClean();
  clearStaleSaved();
  reportDirty();
  // This window's own save, echoed back: nothing changed under the user.
  // Checked once, by the first change after the save.
  const echo = ownSaveEcho !== null && echoKey(saved) === ownSaveEcho;
  ownSaveEcho = null;
  if (echo) return;
  announceSettingsChange(flipped.join(" "));
}

// What this window's last save stored, in the shape settings:changed carries.
// Main broadcasts a save before replying to it, but the broadcast can still be
// handled after the reply (seen under load). Announced then, its "Snippets
// updated…" replaced the save's own "Saved".
let ownSaveEcho = null;
function echoKey(fields) {
  return JSON.stringify([
    fields.dictionary, fields.aliases, fields.snippets,
    fields.output?.mode, fields.output?.restoreClipboard, fields.updates?.remind,
  ]);
}

// Say why a control just changed under the user. This window's own save never
// flips a control (it already shows what it saved), and a save in flight
// reports its own result, so neither announces here.
function announceSettingsChange(message) {
  const status = $("save-status");
  if (!message || saveButton.disabled) return;
  status.textContent = message;
  status.className = "status";
  setTimeout(() => {
    if (status.textContent === message) status.textContent = "";
  }, 4000);
}

export const settingsChangesReady = followSettingsChanges(applySettingsChange);

/* ---------- save ---------- */

// Say under each API key field how the key is kept on disk. Main encrypts keys
// with OS-backed storage when it can (main/secret-store.js); where it can't —
// typically Linux without a keyring, where Electron's fallback is a hardcoded
// password — or where encrypting this key failed, the key is saved
// unencrypted and the note says so plainly. A stored key that couldn't be
// decrypted reads as not set, so ask for it again until the field holds
// something. `value` is a key typed in the field, if any.
function keyStorageNote(section, value) {
  if (!keyStorage) return "";
  if (keyStorage.unreadable?.includes(section) && !value) {
    return i18n.t("rt.keyUnreadable");
  }
  if (keyStorage.unencrypted?.includes(section) && !value) return i18n.t("settings.keyNotEncrypted");
  if (keyStorage.secure) {
    if (platform === "darwin") return i18n.t("rt.keyEncryptedMac");
    if (platform === "win32") return i18n.t("rt.keyEncryptedWindows");
    return i18n.t("rt.keyEncryptedKeyring");
  }
  if (platform === "linux") {
    return i18n.t("rt.keyUnencryptedLinux");
  }
  return i18n.t("rt.keyUnencrypted");
}

const KEY_SECTIONS = ["stt", "cleanup", "commands"];

// Whether the user chose "Remove saved key" for `section`: a hidden input, so
// it counts as a form edit like any other control.
const keyCleared = (section) => $(`${section}-key-clear`).value === "1";

// The sections whose saved key a save removes: chosen for removal, with no
// new key typed instead (a typed key replaces the saved one anyway).
export function clearedKeys() {
  return KEY_SECTIONS.filter((section) => keyCleared(section) && !$(`${section}-key`).value.trim());
}

// The origin a base URL sends to, or null when it names none. Must agree with
// serviceOrigin in main/services/service-url.js.
function urlOrigin(url) {
  try {
    return new URL(String(url ?? "").trim()).origin;
  } catch {
    return null;
  }
}

// Take main's answer on which keys are saved (settings:get, or a save's reply
// with its `settings`), and which server each was saved for.
export function adoptKeys(data) {
  setKeys(data.keys || {});
  keyServers = Object.fromEntries(KEY_SECTIONS.map((section) => [section, urlOrigin(data.settings?.[section]?.baseUrl)]));
  droppedKeys = new Set(Array.isArray(data.droppedKeys) ? data.droppedKeys : []);
}

// Whether saving now would move `section` to another server: main then
// removes its saved key instead of sending it there.
const movesServer = (section) => urlOrigin($(`${section}-url`).value) !== keyServers[section];

// Each key field's placeholder, its "Remove saved key" button and its note.
export function renderKeyStorage() {
  for (const section of KEY_SECTIONS) {
    const field = $(`${section}-key`);
    const value = field.value.trim();
    const saved = keys[section] === true;
    const cleared = saved && keyCleared(section);
    const moving = saved && !cleared && movesServer(section);
    field.placeholder = saved && !cleared && !moving ? i18n.t("settings.savedKeyPlaceholder") : "";
    $(`${section}-key-saved`).hidden = !saved || Boolean(value);
    $(`${section}-key-remove`).textContent = i18n.t(cleared ? "settings.keepSavedKey" : "settings.removeSavedKey");
    let note = keyStorageNote(section, value);
    if (!value && cleared) note = i18n.t("settings.keyRemovedOnSave");
    else if (!value && moving) note = i18n.t("settings.keyRemovedForNewServer");
    else if (!value && droppedKeys.has(section)) note = i18n.t("settings.keyRemovedServerChanged");
    $(`${section}-key-storage`).textContent = note;
  }
}

// Back to "nothing typed, nothing to remove": on open and after a save.
export function resetKeyFields(sections = KEY_SECTIONS) {
  for (const section of sections) {
    $(`${section}-key`).value = "";
    $(`${section}-key-clear`).value = "";
  }
  renderKeyStorage();
}

for (const section of KEY_SECTIONS) {
  $(`${section}-key`).addEventListener("input", renderKeyStorage);
  $(`${section}-key-remove`).addEventListener("click", () => {
    $(`${section}-key-clear`).value = keyCleared(section) ? "" : "1";
    renderKeyStorage();
  });
}

// Plain http:// to another machine sends the key, audio and transcripts
// unencrypted. Allowed, since a server on the local network is a real setup,
// but said under the field (renderer/url-safety.js).
export function renderUrlWarnings() {
  for (const section of KEY_SECTIONS) {
    $(`${section}-url-warning`).hidden = !plainHttpToRemote($(`${section}-url`).value);
  }
}

for (const section of KEY_SECTIONS) {
  $(`${section}-url`).addEventListener("input", renderUrlWarnings);
  // A new server address changes what a save does with the saved key.
  $(`${section}-url`).addEventListener("input", renderKeyStorage);
}
i18n.onChange(renderKeyStorage);

// Show each hotkey's registration failure under its field: the launch result
// (from settings:get) when the window opens, then each Save's. A result is shown
// only while the field holds the accelerator it was attempted with — after a
// rejected save, settings keep the old working value, and an error about the
// rejected one would describe a combination that is no longer there. Two kinds
// are shown regardless: a result without an accelerator (an older main), and an
// `unbound` one — a failed restore left the saved hotkey itself unregistered.
export function renderHotkeyStatus(status) {
  const rows = [
    [$("commands-hotkey-status"), status?.commandsHotkey, current.commands?.hotkey],
    [$("hotkey-status"), status?.hotkey, current.hotkey],
    [$("pause-hotkey-status"), status?.pauseHotkey, current.pauseHotkey],
    [$("discard-hotkey-status"), status?.discardHotkey, current.discardHotkey],
    [$("correct-hotkey-status"), status?.correctHotkey, current.correctHotkey],
    [$("palette-hotkey-status"), status?.paletteHotkey, current.paletteHotkey],
  ];
  for (const [row, result, shown] of rows) {
    const stale =
      !result?.unbound && result?.accelerator !== undefined && result.accelerator !== (shown || "");
    // A bound key can carry a warning (the voice command hotkey on Enter
    // while Enter-to-stop is on), shown plainly rather than as an error.
    const warning = result?.ok && result.warning;
    row.textContent = !result || stale ? "" : result.ok ? warning || "" : result.error;
    row.className = warning ? "status" : "status err";
  }
}

// What Save stored differently from what was typed in the Performance limits
// (collect() and main both clamp to the fields' ranges), one phrase each.
// Without this a typed 9999 would quietly become 240.
function limitAdjustments(saved, sent) {
  const fields = [
    { id: "max-seconds", labelKey: "rt.limitMaxSeconds", value: saved.audio?.maxRecordingSeconds },
    { id: "idle-unload", labelKey: "rt.limitIdleUnload", value: saved.engines?.idleUnloadMinutes },
    { id: "recordings-days", labelKey: "rt.limitRecordingsDays", value: saved.recordings?.maxAgeDays },
    { id: "recordings-mb", labelKey: "rt.limitRecordingsMb", value: saved.recordings?.maxMegabytes },
    { id: "typing-wpm", labelKey: "rt.limitTypingWpm", value: saved.usage?.typingWpm },
  ];
  return fields
    .filter(({ id, value }) => {
      const typed = sent.get($(id)).value.trim();
      return typed !== "" && Number(typed) !== value;
    })
    // Values as typed into the fields: no digit grouping.
    .map(({ id, labelKey, value }) => i18n.t(labelKey, { value: String(value), min: $(id).min, max: $(id).max }));
}

// Start (or join) one model's download for Save, through the same row state a
// Download click uses, and resolve with its outcome.
async function saveDownload(kind, modelId) {
  const key = modelDownloadKey(kind, modelId);
  if (!modelDownloads.has(key)) modelDownloads.set(key, { fraction: 0, message: i18n.t("rt.downloadingEllipsis") });
  renderManage(kind);
  $(`${kind}-model-manage`).scrollIntoView({ block: "nearest" });
  try {
    // join: a transfer already running (a Download click, the wizard) is
    // awaited, not started twice.
    return await earheart.invoke("models:download", { kind, modelId, join: true });
  } catch (err) {
    finishModelDownload({ kind, modelId, ok: false, error: err.message });
    return { ok: false, error: err.message };
  }
}

// Persist only models that can run: download every selected built-in model
// that is missing, then collect the form again (it may have changed during the
// download) until nothing is missing. Returns the settings to save; throws with
// the reason when a download fails or is cancelled, so nothing is saved.
async function downloadSelectedModels(save) {
  const finished = new Set();
  for (;;) {
    if (!ModelSave.used(collect()).length) return collect();
    // Fresh status: another window may have downloaded or removed a model.
    // Without it, Save can't tell what is missing: stop, saving nothing.
    if (!(await refreshModels())) throw new Error(i18n.t("rt.modelStatusUnavailable"));
    const next = collect();
    const [needed] = ModelSave.missing(next, modelStatus);
    if (!needed) return next;
    const key = modelDownloadKey(needed.kind, needed.modelId);
    if (finished.has(key)) throw new Error(i18n.t("rt.modelStillUnavailable", { label: needed.label }));
    save.textContent = i18n.t("rt.downloadingLabelBeforeSaving", { label: needed.label });
    save.className = "status";
    const result = await saveDownload(needed.kind, needed.modelId);
    if (!result?.ok) {
      throw new Error(result?.cancelled
        ? i18n.t("rt.modelDownloadCancelled", { label: needed.label })
        : result?.error
          ? i18n.t("rt.modelDownloadError", { label: needed.label, error: result.error })
          : i18n.t("rt.modelDownloadFailed", { label: needed.label }));
    }
    finished.add(key);
  }
}

export const saveButton = $("save");
// Set before Save's first await, so a second click (or a programmatic one)
// can't start another save while a download or the commit is in flight.
let saving = false;
saveButton.addEventListener("click", async () => {
  if (saving) return;
  saving = true;
  try {
    await saveSettings();
  } finally {
    saving = false;
  }
});

// The form as the last successful Save left it. "Saved" stays only while the
// form still matches, so it never vouches for unsaved changes. Many edits
// (hotkey capture, Reset, "Start from preset") set values directly and fire
// no input event, so after any interaction compare the form itself.
let savedForm = null;
// What a Save would send: the settings plus the saved keys it would remove.
function formState() {
  return JSON.stringify({ settings: collect(), clearKeys: clearedKeys() });
}
export function clearStaleSaved() {
  const save = $("save-status");
  if (savedForm === null || save.className !== "status ok") return;
  if (formState() === savedForm) return;
  savedForm = null;
  save.textContent = "";
}
for (const event of ["input", "change", "click", "keydown", "keyup"]) {
  // Capture phase plus a task: runs after the control's own handler.
  document.addEventListener(event, scheduleFormCheck, true);
}

$("close").addEventListener("click", () => earheart.invoke("settings:close"));

/* ---------- unsaved edits (M2) ---------- */

// The form as it was last loaded or saved, so closing it with edits that
// aren't saved asks first. Only the settings a Save would change count
// (editableSettings): a value main writes on its own is never "unsaved".
let cleanForm = null;
// The same moment as settings, for the edits held only in `current` (the
// hotkeys) that a reload must carry over (navigateSettings).
export let cleanSettings = null;
function editableState() {
  return JSON.stringify({ settings: editableSettings(collect()), clearKeys: clearedKeys() });
}
// The form now matches disk: after the first load, a Save, or a change main
// saved into a form that had no edits.
export function markClean() {
  if (!current) return;
  cleanForm = editableState();
  cleanSettings = collect();
  setFormBaseline(formSnapshot());
  reportDirty();
}
export function formDirty() {
  if (!current || cleanForm === null) return false;
  try {
    return snippetEditorDirty() || editableState() !== cleanForm;
  } catch {
    // A form that can't even be read has nothing Save could keep; never let
    // it hold the window open.
    return false;
  }
}
// Main holds the window's close while this is true (main/windows.js
// requestSettingsClose). Sent only when it changes.
let reportedDirty = false;
export function reportDirty() {
  const dirty = formDirty();
  if (dirty === reportedDirty) return;
  reportedDirty = dirty;
  earheart.send("settings:dirty", dirty);
}

// One check per burst of events, after the controls' own handlers ran.
let formCheckQueued = false;
function scheduleFormCheck() {
  if (formCheckQueued) return;
  formCheckQueued = true;
  setTimeout(() => {
    formCheckQueued = false;
    clearStaleSaved();
    reportDirty();
  });
}

// Main held a close (the X, Close, a quit) because the form has unsaved
// edits: ask here, in-page (see confirm-dialog.js for why not natively).
// Save closes only when everything saved; otherwise the window stays open,
// showing why, and main is told so a quit waiting on it is called off.
let closeQuestionOpen = false;
earheart.on("settings:close-request", async () => {
  if (closeQuestionOpen) return;
  closeQuestionOpen = true;
  try {
    const choice = await choiceDialog(i18n.t("rt.unsavedCloseMessage"), {
      detail: i18n.t("rt.unsavedCloseDetail"),
      choices: [
        { value: "save", label: i18n.t("rt.unsavedSave"), className: "primary" },
        { value: "discard", label: i18n.t("rt.unsavedDiscard"), className: "danger" },
        { value: "cancel", label: i18n.t("rt.cancel"), className: "ghost" },
      ],
    });
    let close = choice === "discard";
    if (choice === "save" && !saving) {
      saving = true;
      try {
        close = (await saveSettings()) && !formDirty();
      } finally {
        saving = false;
      }
    }
    if (close) {
      reportedDirty = false;
      earheart.send("settings:dirty", false);
      earheart.invoke("settings:close");
      return;
    }
    earheart.send("settings:close-cancelled");
  } finally {
    closeQuestionOpen = false;
  }
});

// The timer that clears a hotkey failure's message. Each Save cancels it, so
// a failure's timer can't wipe the next Save's result.
let saveStatusTimer;

// Resolves true only when everything was saved: no hotkey failed and nothing
// was edited meanwhile (the close question's Save closes only then).
async function saveSettings() {
  const save = $("save-status");
  clearTimeout(saveStatusTimer);
  let result;
  let failures = [];
  let hotkeyStatus = {};
  // Acknowledge the click immediately and block a duplicate save while the
  // round-trip is in flight.
  saveButton.disabled = true;
  save.textContent = i18n.t("rt.saving");
  save.className = "status";
  if (snippetEditorDirty()) {
    save.textContent = i18n.t("rt.notSavedSnippetOpen");
    save.className = "status err";
    saveButton.disabled = false;
    return;
  }
  try {
    parseAliases($("cleanup-aliases").value);
    const problem = dictionaryProblem(vocabularyTerms($("cleanup-dictionary").value.split("\n")));
    if (problem) throw new Error(problem);
  } catch (err) {
    save.textContent = i18n.t("rt.notSavedMessage", { message: err.message });
    save.className = "status err";
    saveButton.disabled = false;
    return;
  }
  let next;
  try {
    next = await downloadSelectedModels(save);
  } catch (err) {
    // Nothing was saved: say so, and leave the form as the user set it.
    save.textContent = i18n.t("rt.notSavedMessage", { message: err.message });
    save.className = "status err";
    saveButton.disabled = false;
    return;
  }
  save.textContent = i18n.t("rt.saving");
  save.className = "status";
  const previous = current;
  try {
    setCurrent(next);
    // The controls stay live during the round-trip: remember what was sent, so
    // an edit made meanwhile is never vouched for by "Saved".
    const sent = formSnapshot();
    // The same save broadcasts before replying. Protect later edits in both
    // paths while still letting broadcasts advance the saved baseline.
    pendingSaveSnapshot = sent;
    result = await earheart.invoke("settings:save", { settings: current, baseline, clearKeys: clearedKeys() });
    // A refused or malformed reply ({ ok: false, error }) saved nothing: keep
    // `current` as it was.
    if (!result?.settings) {
      setCurrent(previous);
      throw new Error(result?.error || i18n.t("rt.noReply"));
    }
    // The Hugging Face add-model fields aren't settings: a Find versions
    // lookup landing meanwhile changes nothing Save stores.
    const returned = formSnapshot();
    const unchanged = (el) => JSON.stringify(returned.get(el)) === JSON.stringify(sent.get(el));
    const editedWhileSaving = [...returned.keys()].some(
      (el) => !/-hf-/.test(el.id) && !unchanged(el)
    );
    setCurrent(result.settings);
    setBaseline(sharedBaseline(current));
    ownSaveEcho = echoKey({
      dictionary: current.cleanup?.dictionary || [], aliases: current.cleanup?.aliases || [],
      snippets: current.snippets || [], output: current.output, updates: current.updates,
    });
    // A typed key is in main now: empty its field (unless edited meanwhile)
    // so the key leaves this window, and show the new status.
    if (result.keys) adoptKeys(result);
    if (result.keyStorage) setKeyStorage(result.keyStorage);
    resetKeyFields(KEY_SECTIONS.filter((section) =>
      unchanged($(`${section}-key`)) && unchanged($(`${section}-key-clear`))));
    renderSnippets();
    // Main may have kept its own value for a shared field (a tray change this
    // form hadn't seen yet), so show what was actually saved unless the user
    // edited that control while waiting. Treat the output radios as one field.
    if ([...document.querySelectorAll('input[name="output-mode"]')].every(unchanged)) {
      showOutputMode(current.output);
    }
    if (unchanged($("updates-remind"))) $("updates-remind").checked = current.updates.remind !== false;
    const adjusted = limitAdjustments(current, sent);
    if (unchanged($("max-seconds"))) $("max-seconds").value = current.audio.maxRecordingSeconds;
    if (unchanged($("duck-other-audio"))) $("duck-other-audio").checked = current.audio.duckOtherAudio === true;
    // Each control on its own: one the user touched while saving keeps their value.
    if (unchanged($("mic-mode"))) $("mic-mode").value = current.audio.micMode === "auto" ? "auto" : "manual";
    if (unchanged($("mic-bluetooth"))) $("mic-bluetooth").checked = current.audio.micIncludeBluetooth !== false;
    if (unchanged($("mic-virtual"))) $("mic-virtual").checked = current.audio.micIncludeVirtual !== false;
    renderMicPolicy();
    if (unchanged($("duck-level"))) $("duck-level").value = current.audio.duckLevelPercent;
    if (unchanged($("record-sounds"))) $("record-sounds").checked = current.audio.recordSounds === true;
    if (unchanged($("record-sound-volume"))) $("record-sound-volume").value = current.audio.recordSoundVolumePercent;
    refreshDuckStatus();
    if (unchanged($("idle-unload"))) $("idle-unload").value = current.engines.idleUnloadMinutes;
    if (unchanged($("recordings-days"))) $("recordings-days").value = current.recordings.maxAgeDays;
    if (unchanged($("recordings-mb"))) $("recordings-mb").value = current.recordings.maxMegabytes;
    if (unchanged($("typing-wpm"))) $("typing-wpm").value = current.usage.typingWpm;
    // Main turns "keep" back off without secure storage: show what was saved.
    $("recordings-keep").checked = current.recordings.keep === true;
    renderRecordingsStatus();
    // Every hotkey slot, the voice command one included (L1). Older mains
    // don't report some slots; those count as fine.
    hotkeyStatus = Object.fromEntries(HOTKEY_SLOTS.map(({ key }) => [key, result[key]]));
    failures = hotkeyFailures(result);
    // The form now matches disk, unless it was edited while saving or a
    // hotkey that failed kept its attempt in the form (not saved). A failed
    // voice command hotkey is saved all the same.
    if (!editedWhileSaving && failures.every((slot) => !slot.core)) markClean();
    if (!failures.length) {
      // Save never closes the window (#298): a window that vanished on its own
      // read as a crash. "Saved" stays until the form is edited again; Close
      // dismisses the window.
      // Whole sentences per case: a translated "Saved" is never spliced into
      // another message.
      const adjustments = adjusted.join("; ");
      if (editedWhileSaving) {
        // What was sent is saved; the edits since are not. Say so, and take no
        // snapshot that would vouch for them.
        save.textContent = adjusted.length
          ? i18n.t("rt.savedAdjustedEditedWhileSaving", { adjustments })
          : i18n.t("rt.savedEditedWhileSaving");
        save.className = "status";
        savedForm = null;
      } else {
        save.textContent = adjusted.length ? i18n.t("rt.savedAdjusted", { adjustments }) : i18n.t("rt.saved");
        save.className = "status ok";
        savedForm = formState();
      }
      renderHotkeyStatus(hotkeyStatus);
      saveButton.disabled = false;
      return !editedWhileSaving;
    }
  } catch (err) {
    // Covers a rejected save AND a resolved-but-malformed result, so the button
    // never stays stuck disabled on "Saving…".
    save.textContent = i18n.t("rt.couldNotSaveMessage", { message: err.message });
    save.className = "status err";
    saveButton.disabled = false;
    return false;
  } finally {
    pendingSaveSnapshot = null;
  }
  // A hotkey couldn't be registered: keep the window open so the error is
  // visible and the user can pick a combination that works.
  saveButton.disabled = false;
  save.textContent = hotkeySaveMessage(failures, i18n.t);
  save.className = "status err";
  renderHotkeyStatus(hotkeyStatus);
  saveStatusTimer = setTimeout(() => {
    save.textContent = "";
  }, 4000);
  return false;
}


/* ---------- boot ---------- */

// Last, so every section module above has wired its controls first.
bootSettings();
