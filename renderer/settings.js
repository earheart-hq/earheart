// Settings window renderer.

let current = null; // settings object being edited
// The shared fields as this window last saw them from main; sent with every
// save (sharedBaseline in settings-sync.js).
let baseline = null;
let defaults = null;
let platform = "linux";
let modelStatus = null; // { stt: [...], cleanup: [...] } from the main process
let keyStorage = null; // how main stores API keys (settings:get keyStorage)
let formattingStyles = []; // [{ id, label, hint }] — destination formatting styles
let cleanupStyles = []; // [{ id, label, hint }] — the cleanup style slider stops

const $ = (id) => document.getElementById(id);

/* ---------- pages ---------- */

// Six job pages, one on screen at a time; the rail on the left switches
// them. Roving tabindex keeps the rail a single tab stop; arrows move within
// it and switch pages as they go.
const tabButtons = [...document.querySelectorAll(".tab")];
const panels = [...document.querySelectorAll(".panel")];
const panelHost = document.querySelector("main");
let activePage = "dictation";

// Which rail entry is lit. aria-current="page": each entry is navigation to
// a page, not a tab of a tablist.
function markActiveTab(name) {
  for (const t of tabButtons) {
    const on = t.dataset.tab === name;
    t.classList.toggle("active", on);
    if (on) t.setAttribute("aria-current", "page");
    else t.removeAttribute("aria-current");
    t.tabIndex = on ? 0 : -1;
    if (on) keepInRail(t);
  }
}

// A short compact window scrolls the icon rail (its scrollbar is hidden), so
// the active entry is brought into view. Only the rail scrolls: scrollIntoView
// would move the page too.
function keepInRail(tab) {
  const rail = tab.parentElement;
  if (rail.scrollHeight <= rail.clientHeight) return;
  const box = rail.getBoundingClientRect();
  const r = tab.getBoundingClientRect();
  if (r.top < box.top) rail.scrollTop -= box.top - r.top + 8;
  else if (r.bottom > box.bottom) rail.scrollTop += r.bottom - box.bottom + 8;
}

// Below 600px the rail is icons only and their labels are visually hidden
// (settings.css): there, and only there, each icon gets its label as a hover
// tooltip. Follows the window across the breakpoint and the label across
// languages.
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

let settingsNavigation = 0;

// Open every fold an element sits in, so a jump to it lands on something
// visible.
function revealFolds(el) {
  for (let d = el?.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
}

// Show one page. `anchor` is an element id on that page to scroll to (a
// group, or a row); without one the page opens at its top. `focus` keeps
// focus on the rail entry (arrow-key roving); `focusSection` moves it to the
// page heading, so the next Tab continues on the page.
function activateTab(name, { focus = false, focusSection = false, anchor = null } = {}) {
  const page = panels.find((p) => p.id === `tab-${name}`);
  if (!page) return;
  if (searchActive()) clearSearch();
  activePage = name;
  for (const p of panels) p.hidden = p !== page;
  markActiveTab(name);
  if (focus) tabButtons.find((t) => t.dataset.tab === name)?.focus();
  const target = anchor ? $(anchor) : null;
  if (target) {
    revealFolds(target);
    target.scrollIntoView({ block: "start" });
  } else {
    panelHost.scrollTop = 0;
  }
  if (focusSection) page.querySelector(".legend")?.focus({ preventScroll: true });
}

// The section names main and older links use (windows.openSettings, the
// tray, notifications) → the page and the spot on it that now holds them.
const SECTION_PLACES = {
  general: ["dictation"],
  live: ["dictation", "live-preview-row"],
  stt: ["models", "group-stt"],
  cleanup: ["models", "group-cleanup"],
  snippets: ["words", "group-snippets"],
  history: ["activity", "group-history"],
  usage: ["activity", "group-usage"],
  advanced: ["system"],
};
function openSection(section, { page: pageOverride, anchor: anchorOverride, ...options } = {}) {
  const [page, anchor] = pageOverride ? [pageOverride, anchorOverride] : SECTION_PLACES[section] ?? [section];
  activateTab(page, { ...options, anchor: anchor ?? null });
}

tabButtons.forEach((tab, i) => {
  // Click covers Enter/Space on the focused button too (native semantics).
  tab.addEventListener("click", () => {
    settingsNavigation++;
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
    settingsNavigation++;
    activateTab(next.dataset.tab, { focus: true });
  });
});

/* ---------- search ---------- */

// Typing in the rail's search field filters every page in place: pages with
// a match show one after another, each keeping only its matching rows; a
// group whose title matches keeps all of its rows. The rail counts the
// matches per page. Clearing (Esc, or picking a page) restores the page.
const searchField = $("settings-search");
const ROW_SELECTOR = ".field, .toggle, .fold";
// Folds this search opened, closed again when it ends.
let searchOpened = [];

function searchActive() {
  return document.body.classList.contains("searching");
}

const normalizeSearch = (text) => text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
const searchText = (el) => normalizeSearch(`${el.textContent} ${el.dataset?.keywords || ""}`);
const matchesAll = (haystack, words) => words.every((w) => haystack.includes(w));

// A row is a top-level unit of a group: a .field, .toggle or .fold that
// isn't part of another row.
function groupRows(group) {
  return [...group.querySelectorAll(ROW_SELECTOR)].filter((row) => !row.parentElement.closest(ROW_SELECTOR));
}

function clearSearchMarks() {
  for (const el of document.querySelectorAll(".search-miss")) el.classList.remove("search-miss");
  for (const d of searchOpened) d.open = false;
  searchOpened = [];
  for (const tab of tabButtons) {
    tab.classList.remove("no-match");
    tab.querySelector(".tab-count").textContent = "";
  }
}

function clearSearch() {
  searchField.value = "";
  runSearch();
}

function runSearch() {
  const query = searchField.value.trim();
  const words = normalizeSearch(query).split(/\s+/).filter(Boolean);
  clearSearchMarks();
  document.body.classList.toggle("searching", words.length > 0);
  $("settings-search-empty").hidden = true;
  if (!words.length) {
    $("settings-search-result").textContent = "";
    for (const p of panels) p.hidden = p.id !== `tab-${activePage}`;
    return;
  }
  let total = 0;
  for (const page of panels) {
    const name = page.id.replace(/^tab-/, "");
    const pageMatches = matchesAll(searchText(page.querySelector(".page-head")), words);
    let count = 0;
    for (const group of page.querySelectorAll(".group")) {
      // Rows a state rule hides (a remote endpoint's fields with the
      // built-in engine chosen) aren't offered as results.
      const rows = groupRows(group).filter((row) => !row.closest("[hidden]:not(.panel)"));
      const head = group.querySelector(".group-title, .group-head");
      const groupMatches =
        pageMatches || matchesAll(normalizeSearch(`${head?.textContent || ""} ${group.dataset.keywords || ""}`), words);
      let hits = 0;
      for (const row of rows) {
        const hit = groupMatches || matchesAll(searchText(row), words);
        row.classList.toggle("search-miss", !hit);
        if (hit) hits++;
      }
      if (!groupMatches) {
        // Only the matching rows stand: the group's lists, buttons and
        // notes that aren't rows go with the misses.
        for (const child of group.children) {
          if (child.matches(".group-title, .group-head")) continue;
          if (child.matches(".card.list")) child.classList.toggle("search-miss", !groupRows(child).some((r) => !r.classList.contains("search-miss") && !r.closest("[hidden]:not(.panel)")));
          else if (!child.matches(ROW_SELECTOR)) child.classList.add("search-miss");
        }
      }
      const shown = groupMatches || hits > 0;
      group.classList.toggle("search-miss", !shown);
      if (shown) {
        count += Math.max(hits, groupMatches && !rows.length ? 1 : 0);
        for (let d = group.closest("details"); d; d = d.parentElement?.closest("details")) {
          if (!d.open) { d.open = true; searchOpened.push(d); }
        }
        for (const row of rows) {
          if (row.matches("details.fold") && !row.classList.contains("search-miss") && !row.open && !groupMatches) {
            row.open = true;
            searchOpened.push(row);
          }
        }
      }
    }
    // Banners and notes outside groups (the wizard banner, the cleanup-off
    // note) step out of results.
    for (const child of page.children) {
      if (!child.matches(".page-head, .group, details.more")) child.classList.add("search-miss");
    }
    for (const more of page.querySelectorAll("details.more")) {
      more.classList.toggle("search-miss", !more.querySelector(".group:not(.search-miss)"));
    }
    page.hidden = count === 0;
    const tab = tabButtons.find((t) => t.dataset.tab === name);
    tab.classList.toggle("no-match", count === 0);
    tab.querySelector(".tab-count").textContent = count ? String(count) : "";
    total += count;
  }
  $("wizard-banner").classList.add("search-miss");
  panelHost.scrollTop = 0;
  const shownQuery = query.length > 40 ? `${query.slice(0, 40)}…` : query;
  $("settings-search-result").textContent = total
    ? `${total} ${total === 1 ? "setting matches" : "settings match"} “${shownQuery}”`
    : "";
  if (!total) {
    $("settings-search-empty").hidden = false;
    $("settings-search-empty").textContent = `No settings match “${shownQuery}”. Try another word, like hotkey, model or paste.`;
  }
}

searchField.addEventListener("input", runSearch);
searchField.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && searchField.value) {
    event.preventDefault();
    event.stopPropagation();
    clearSearch();
  } else if (event.key === "Enter") {
    // Enter lands on the first result's control.
    const first = [...document.querySelectorAll(".panel:not([hidden]) .group:not(.search-miss)")]
      .flatMap((g) => groupRows(g))
      .find((r) => !r.classList.contains("search-miss") && !r.closest("[hidden]:not(.panel)"));
    const control = first?.querySelector("input:not([type=hidden]), select, textarea, button, summary");
    if (control) {
      event.preventDefault();
      control.focus();
      control.scrollIntoView({ block: "center" });
    }
  }
});
// Ctrl+F (⌘F on macOS) finds a setting from anywhere in the window.
document.addEventListener("keydown", (event) => {
  if (event.isComposing || document.querySelector(".capturing")) return;
  if ((platform === "darwin" ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
    event.preventDefault();
    searchField.focus();
    searchField.select();
  }
});

// Seat the roving tabindex before any interaction: without this, every rail
// button is its own Tab stop until the first click runs markActiveTab
// (native buttons default to tabIndex 0).
markActiveTab("dictation");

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
  const result = await earheart.invoke("palette:open");
  $("commands-status").textContent = result.ok ? "" : result.error;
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
  $("commands-engine-hint").textContent = remote
    ? ""
    : "Runs on this computer with the Cleanup model, so nothing leaves it. Download the model in Cleanup.";
}
$("commands-engine").addEventListener("change", renderCommandsEngine);

// What this OS can do, from main (settings:get commandCapabilities).
function renderCommandCapabilities(caps) {
  if (!caps) return;
  const parts = [];
  if (!caps.capture?.ok) parts.push(`Reading a selection isn't available: ${caps.capture?.reason || "unsupported"}.`);
  if (!caps.apply?.ok) parts.push(`${caps.apply?.reason || "Replacing the selection isn't available."}`);
  if (platform !== "darwin") parts.push("Password fields can't be detected on this system: don't run a command with one focused.");
  $("commands-capabilities").textContent = parts.join(" ");
}

/* ---------- background audio ---------- */

const DUCK_STATUS_REFRESH_MS = 2000;

// The "Lower other audio while recording" status line, shared with the setup
// wizard (renderer/ducking-status.js).
const refreshDuckStatus = () => DuckingStatus.show($("duck-status"));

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
      option.textContent = d.label || `Microphone ${select.length}`;
      select.appendChild(option);
    });
    if (
      current.audio.deviceId &&
      !microphones.some((d) => d.deviceId === current.audio.deviceId)
    ) {
      const configured = select.querySelector(`option[value="${CSS.escape(current.audio.deviceId)}"]`);
      if (configured) {
        configured.textContent = i18n.t("rt.configuredMicrophoneNotConnected");
        status.textContent =
          "Saved microphone not found. Dictation can temporarily use the system default; this selection stays saved.";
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

function renderMicPolicy() {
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
    status.textContent = "Currently: decided when you start dictating.";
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
    ? `Currently: ${picked.notice.replace(/^./, (c) => c.toLowerCase())}.`
    : `Currently: ${picked.label || "system default"}.`;
}

async function initMicrophonePolicy() {
  // The native picker needs permission for device labels. Start discovery
  // once, when a microphone control receives keyboard or pointer focus.
  const focusListeners = new AbortController();
  const discover = () => {
    focusListeners.abort();
    loadMicrophones();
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

function populate() {
  hotkeyInput.value = displayHotkey(current.hotkey);
  $("activation-mode").value = current.activationMode || "toggle";
  $("double-tap-window").value = current.doubleTapWindowMs ?? 500;
  $("double-tap-window-field").hidden = $("activation-mode").value !== "double-tap";
  pauseHotkeyInput.value = displayHotkey(current.pauseHotkey || "");
  discardHotkeyInput.value = displayHotkey(current.discardHotkey || "");
  correctHotkeyInput.value = displayHotkey(current.correctHotkey || "");
  paletteHotkeyInput.value = displayHotkey(current.paletteHotkey || "");
  $("commands-shortcut").textContent = displayHotkey("CommandOrControl+K");
  commandsHotkeyInput.value = displayHotkey(current.commands?.hotkey || "");
  $("commands-engine").value = current.commands?.engine === "remote" ? "remote" : "builtin";
  $("commands-url").value = current.commands?.baseUrl || "";
  $("commands-key").value = current.commands?.apiKey || "";
  $("commands-model").value = current.commands?.model || "";
  $("commands-allow-apply").checked = current.commands?.allowApply !== false;
  renderCommandsEngine();
  showOutputMode(current.output);

  $("stt-url").value = current.stt.baseUrl;
  $("stt-key").value = current.stt.apiKey;
  $("stt-model").value = current.stt.model;
  $("stt-language").value = current.stt.language;
  selectEngine("stt", current.stt.engine);
  $("stt-builtin-model").value = current.stt.builtin.model;
  $("stt-live-preview").checked = current.stt.livePreview?.enabled ?? true;

  $("cleanup-enabled").checked = current.cleanup.enabled;
  $("cleanup-url").value = current.cleanup.baseUrl;
  $("cleanup-key").value = current.cleanup.apiKey;
  $("cleanup-model").value = current.cleanup.model;
  populateCleanupStyle();
  $("cleanup-dictionary").value = (current.cleanup.dictionary || []).join("\n");
  $("cleanup-aliases").value = formatAliases(current.cleanup.aliases);
  renderFormatting(current.formatting);
  renderVocabPacks(current.cleanup.vocabPacks);
  renderSnippets();
  $("cleanup-prompt").value = current.cleanup.systemPrompt;
  selectEngine("cleanup", current.cleanup.engine);
  renderKeyStorage();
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

function collect() {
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

function syncCleanupEnabled() {
  const on = $("cleanup-enabled").checked;
  // The engine on Models and the style, dictionary, formatting and prompt on
  // Words all wait on this switch.
  for (const fields of document.querySelectorAll(".cleanup-dependent")) {
    fields.classList.toggle("disabled", !on);
    // The .disabled class dims and sets pointer-events:none, which blocks the
    // mouse but leaves the controls in the tab order; `inert` also removes them
    // from keyboard focus and the accessibility tree so the visual and real
    // interactivity match.
    fields.inert = !on;
  }
  $("words-cleanup-off").hidden = on;
}
$("cleanup-enabled").addEventListener("change", syncCleanupEnabled);
// Words' note when cleanup is off turns it back on from there.
$("words-cleanup-on").addEventListener("click", () => {
  $("cleanup-enabled").checked = true;
  $("cleanup-enabled").dispatchEvent(new Event("change", { bubbles: true }));
});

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

function renderStyleLabel() {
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
function syncStyleMode() {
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
let promptOffer = null;
function renderPromptOffer() {
  const box = $("prompt-offer");
  box.hidden = !promptOffer;
  if (!promptOffer) return;
  // The offer waits on an answer: its fold opens rather than hiding it.
  $("words-more").open = true;
  const custom = promptOffer.kind === "custom";
  $("prompt-offer-text").textContent = custom
    ? "It is tuned for code dictation. You've edited yours, so it wasn't changed — here is what the new default changes:"
    : "It is tuned for code dictation: a spoken symbol said twice, like “dot dot slash”, becomes code (../) instead of being dropped as a stutter. Yours is the previous default.";
  $("prompt-offer-keep").textContent = custom ? "Keep mine" : "Keep the previous one";
  const diff = $("prompt-offer-diff");
  diff.hidden = !custom;
  diff.replaceChildren();
  if (custom) {
    const marks = { same: "  ", del: "− ", add: "+ " };
    for (const d of foldUnchanged(diffLines($("cleanup-prompt").value, defaults.cleanup.systemPrompt))) {
      const row = document.createElement("span");
      row.className = d.op;
      row.textContent = d.op === "skip"
        ? `  … ${d.count} unchanged line${d.count === 1 ? "" : "s"}`
        : marks[d.op] + d.line;
      diff.append(row);
    }
  }
}

async function answerPromptOffer(decision) {
  $("prompt-offer-status").textContent = "";
  const result = await earheart.invoke("cleanup:prompt-offer", { decision });
  if (!result?.ok) {
    $("prompt-offer-status").textContent = `Couldn't save that: ${result?.error || "unknown error"}`;
    return;
  }
  // Saved by main already, so the field and its unsaved-changes baseline both
  // take the stored prompt (the answer doesn't leave the form looking edited),
  // and `current` takes the decision, which the next form save spreads back.
  const field = $("cleanup-prompt");
  field.value = result.systemPrompt;
  formBaseline.set(field, { value: field.value, checked: field.checked });
  current.cleanup = { ...current.cleanup, systemPrompt: result.systemPrompt, promptOfferDecided: result.promptOfferDecided };
  promptOffer = null;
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
    label.append(input, ` ${pack.label} (${Math.min(pack.terms.length, PACK_TERMS_MAX)} terms)`);
    box.append(label);
  }
  updateVocabCount();
}

function collectVocabPacks() {
  return [...$("vocab-packs").querySelectorAll("input:checked")].map((input) => input.value);
}

// What the cleanup prompt will carry: the user's terms plus the pack terms that
// fit under the prompt cap, against the dictionary's own limits.
function updateVocabCount() {
  const user = vocabularyTerms($("cleanup-dictionary").value.split("\n"));
  const total = mergePromptTerms(user, collectVocabPacks()).length;
  const problem = dictionaryProblem(user);
  $("vocab-count").textContent = problem ||
    `${user.length} of ${VOCAB_LIMITS.terms} terms in your list; ${total} in the cleanup prompt` +
    ` (up to ${PROMPT_TERMS_MAX}).`;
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
  // A form that matched what was last sent still matches disk after this
  // change lands, so the merged values below aren't new edits to send.
  const matchedSave = lastSent !== null && formSignature() === lastSent;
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
    flipped.push("Dictionary updated with saved spellings.");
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
      flipped.push("Always replace updated with saved aliases.");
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
      flipped.push("Snippets updated with saved changes.");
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
        remind ? "Update reminders turned on elsewhere." : "Update reminders turned off from the update prompt."
      );
    }
    if (!preserveEdit) $("updates-remind").checked = remind;
    baseline.remind = remind;
  }
  // Re-take the snapshot so the next click doesn't clear "Saved"; a form that
  // already held unsaved edits drops it.
  if (matchedSave) lastSent = formSignature();
  announceSettingsChange(flipped.join(" "));
}

// Say why a control just changed under the user. This window's own save never
// flips a control (it already shows what it saved), and a save in flight
// reports its own result, so neither announces here.
function announceSettingsChange(message) {
  const status = $("save-status");
  if (!message || saving) return;
  setSaveStatus(message);
  setTimeout(() => {
    if (status.textContent === message) status.textContent = "";
  }, 4000);
}

const settingsChangesReady = followSettingsChanges(applySettingsChange);

/* ---------- save ---------- */

// Say under each API key field how the key is kept on disk. Main encrypts keys
// with OS-backed storage when it can (main/secret-store.js); where it can't —
// typically Linux without a keyring, where Electron's fallback is a hardcoded
// password — the key is saved unencrypted and the note says so plainly. A
// stored key that couldn't be decrypted reads as empty, so ask for it again
// until the field holds something.
function keyStorageNote(section, value) {
  if (!keyStorage) return "";
  if (keyStorage.unreadable?.includes(section) && !value) {
    return "Your saved key couldn't be decrypted — the system keyring may be locked or was reset. Enter the key again.";
  }
  if (keyStorage.secure) {
    if (platform === "darwin") return "Saved encrypted with your macOS Keychain.";
    if (platform === "win32") return "Saved encrypted with your Windows account.";
    return "Saved encrypted with your system keyring.";
  }
  if (platform === "linux") {
    return "Saved unencrypted: no system keyring (such as GNOME Keyring or KWallet) is available. The settings file is readable only by your user account. Set up a keyring and restart Earheart to encrypt the key.";
  }
  return "Saved unencrypted: your system's secure storage isn't available. The settings file is readable only by your user account.";
}

function renderKeyStorage() {
  $("stt-key-storage").textContent = keyStorageNote("stt", $("stt-key").value.trim());
  $("cleanup-key-storage").textContent = keyStorageNote("cleanup", $("cleanup-key").value.trim());
  $("commands-key-storage").textContent = keyStorageNote("commands", $("commands-key").value.trim());
}

$("commands-key").addEventListener("input", renderKeyStorage);
$("stt-key").addEventListener("input", renderKeyStorage);
$("cleanup-key").addEventListener("input", renderKeyStorage);

// Show each hotkey's registration failure under its field: the launch result
// (from settings:get) when the window opens, then each Save's. A result is shown
// only while the field holds the accelerator it was attempted with — after a
// rejected save, settings keep the old working value, and an error about the
// rejected one would describe a combination that is no longer there. Two kinds
// are shown regardless: a result without an accelerator (an older main), and an
// `unbound` one — a failed restore left the saved hotkey itself unregistered.
function renderHotkeyStatus(status) {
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
    row.textContent = result && !result.ok && !stale ? result.error : "";
    row.className = "status err";
  }
}

function hotkeySaveMessage(hotkeyResult, pauseResult, discardResult, correctResult, paletteResult) {
  const failed = [
    [hotkeyResult, "hotkey"],
    [pauseResult, "pause hotkey"],
    [discardResult, "discard hotkey"],
    [correctResult, "correction hotkey"],
    [paletteResult, "Commands hotkey"],
  ].filter(([result]) => result && !result.ok);
  // More than one slot failing is usually one coupled rollback; blaming a
  // single field would be wrong.
  if (failed.length > 1) {
    return "Saved, but the hotkeys could not be changed";
  }
  return `Saved, but the ${failed[0][1]} could not be registered`;
}

// What Save stored differently from what was typed in the Performance limits
// (collect() and main both clamp to the fields' ranges), one phrase each.
// Without this a typed 9999 would quietly become 240.
function limitAdjustments(saved, sent) {
  const fields = [
    { id: "max-seconds", label: "Max dictation length", unit: "s", value: saved.audio?.maxRecordingSeconds },
    { id: "idle-unload", label: "Idle unload", unit: "min", value: saved.engines?.idleUnloadMinutes },
    { id: "recordings-days", label: "Delete recordings after", unit: "days", value: saved.recordings?.maxAgeDays },
    { id: "recordings-mb", label: "Keep at most", unit: "MB", value: saved.recordings?.maxMegabytes },
    { id: "typing-wpm", label: "Typing speed", unit: "WPM", value: saved.usage?.typingWpm },
  ];
  return fields
    .filter(({ id, value }) => {
      const typed = sent.get($(id)).value.trim();
      return typed !== "" && Number(typed) !== value;
    })
    .map(({ id, label, unit, value }) => `${label} set to ${value} ${unit} (allowed ${$(id).min}–${$(id).max})`);
}

/* ---------- live apply ---------- */

// There is no Save button: every change applies on its own. A switch, a
// select or a captured hotkey goes a beat after it changes; typing goes once
// it pauses or the field loses focus. The header line says what happened.
// What can't apply as typed doesn't block the rest:
//   - a hotkey that can't be registered keeps the working one (main), and
//     its row says why;
//   - Always replace or Dictionary text that doesn't parse keeps the last
//     good list, flagged under the field;
//   - a built-in model that isn't downloaded keeps the current one while it
//     downloads, then switches.
const SAVE_DELAY_MS = 250;
const TYPING_DELAY_MS = 800;
let saving = false;
let saveQueued = false;
let saveTimer = null;
// The form (collect()) as last sent to main, so the same state is never
// sent twice and a failed save isn't retried until something changes.
let lastSent = null;

function formSignature() {
  try {
    return JSON.stringify(collect());
  } catch {
    return null; // the form isn't populated yet
  }
}

// The timer that clears a passing message ("Saved"); errors stay until the
// next save settles them.
let saveStatusTimer;
function setSaveStatus(text, kind = "") {
  const line = $("save-status");
  clearTimeout(saveStatusTimer);
  line.textContent = text;
  // One line in the header; a longer reason is still there in full on hover
  // and to a screen reader.
  line.title = text;
  line.className = `status save-line${kind ? ` ${kind}` : ""}`;
  if (kind === "ok") {
    saveStatusTimer = setTimeout(() => {
      if (line.textContent === text) line.textContent = "";
    }, 4000);
  }
}

function scheduleSave(delay) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(requestSave, delay);
}

function requestSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!formReady) return;
  if (saving) {
    saveQueued = true;
    return;
  }
  const signature = formSignature();
  if (signature === null || signature === lastSent) return;
  saving = true;
  saveSettings().finally(() => {
    saving = false;
    if (saveQueued) {
      saveQueued = false;
      requestSave();
    }
  });
}

// Run fn once no save is in flight: a save replaces `current` wholesale, so
// an edit to it (the snippet list) waits rather than being lost or refused.
function whenSaved(fn) {
  if (!saving) return fn();
  setTimeout(() => whenSaved(fn), 25);
}

// Something on the form may have changed without an event of its own (a
// model list refreshed, a value merged from another window): apply it.
function formChanged() {
  // A held model whose download has since landed (its row's Retry or
  // Download) switches in now, though the form itself didn't move.
  const landed = [...failedSwitches].some((key) => {
    const [kind, ...id] = key.split(":");
    return modelStatus?.[kind]?.find((m) => m.id === id.join(":"))?.installed;
  });
  if (landed) lastSent = null;
  if (formReady && formSignature() !== lastSent) scheduleSave(SAVE_DELAY_MS);
}

const isTyping = (el) =>
  el instanceof Element &&
  el.matches("textarea, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=search])");

// Many edits (hotkey capture, Reset, "Start from preset") set values directly
// and fire no input event, so after any interaction compare the form itself.
// Capture phase plus a task: runs after the control's own handler.
for (const type of ["input", "change", "click", "keyup"]) {
  document.addEventListener(type, (event) => setTimeout(() => {
    if (!formReady || formSignature() === lastSent) return;
    const typing = type !== "change" && isTyping(event.target);
    scheduleSave(typing ? TYPING_DELAY_MS : SAVE_DELAY_MS);
  }), true);
}
// Leaving a text field applies what it holds now rather than after the pause.
document.addEventListener("focusout", (event) => {
  if (saveTimer && isTyping(event.target)) requestSave();
}, true);
// Closing the window with a change not yet sent sends it now (sendBeforeClosing).
window.addEventListener("beforeunload", () => {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (saving) saveQueued = false;
  sendBeforeClosing();
});

// Start (or join) one model's download, through the same row state a
// Download click uses, and resolve with its outcome.
async function saveDownload(kind, modelId) {
  const key = modelDownloadKey(kind, modelId);
  if (!modelDownloads.has(key)) modelDownloads.set(key, { fraction: 0, message: "Downloading…" });
  renderManage(kind);
  try {
    // join: a transfer already running (a Download click, the wizard) is
    // awaited, not started twice.
    return await earheart.invoke("models:download", { kind, modelId, join: true });
  } catch (err) {
    finishModelDownload({ kind, modelId, ok: false, error: err.message });
    return { ok: false, error: err.message };
  }
}

// A chosen built-in model that isn't downloaded yet: download it, then apply
// the form again, which now switches to it. One transfer per model.
const switchDownloads = new Set();
// Switch downloads that failed or were cancelled: not restarted by an
// unrelated change. Choosing the model again, or its row's Retry, does.
const failedSwitches = new Set();
function downloadThenSwitch({ kind, modelId, label }) {
  const key = modelDownloadKey(kind, modelId);
  if (switchDownloads.has(key)) return;
  switchDownloads.add(key);
  saveDownload(kind, modelId).then((result) => {
    switchDownloads.delete(key);
    if (result?.ok) {
      lastSent = null;
      requestSave();
    } else {
      const reason = result?.cancelled ? "download cancelled" : result?.error || "download failed";
      // The chosen model stays selected, its row showing the failure and a
      // Retry; later saves keep holding it back without starting again.
      failedSwitches.add(key);
      setSaveStatus(`${label}: ${reason}. Still using the previous model.`, "err");
    }
  });
}

// Built-in models the settings would run that aren't downloaded. Asked
// fresh, since another window may have downloaded or removed one.
// Only a model this change starts to use counts: one the saved settings
// already run (a download deferred from the wizard) waits for its own
// Download button rather than starting with an unrelated toggle.
async function missingModels(next) {
  const savedUses = new Set(ModelSave.used(current).map(([kind, id]) => `${kind}:${id}`));
  const fresh = (list) => list.filter((m) => !savedUses.has(`${m.kind}:${m.modelId}`));
  if (!fresh(ModelSave.missing(next, modelStatus)).length) return [];
  await refreshModels();
  return fresh(ModelSave.missing(next, modelStatus));
}

// One field's own error line, under the text that caused it.
function showFieldError(id, message) {
  const line = $(id);
  line.textContent = message || "";
  line.hidden = !message;
}

// Lists that don't parse go to main as their last good value. Returns the
// names held back and each field's reason.
function holdUnparsedLists(next) {
  const held = [];
  let aliasError = "";
  try {
    parseAliases($("cleanup-aliases").value);
  } catch (err) {
    aliasError = err.message;
  }
  const dictionaryError = dictionaryProblem(vocabularyTerms($("cleanup-dictionary").value.split("\n"))) || "";
  if (aliasError) {
    next.cleanup.aliases = current.cleanup.aliases;
    held.push("Always replace");
  }
  if (dictionaryError) {
    next.cleanup.dictionary = current.cleanup.dictionary;
    held.push("Dictionary");
  }
  return { held, aliasError, dictionaryError };
}

// Models still to download go to main as the model in use.
function holdMissingModels(next, missing) {
  for (const model of missing) {
    next[model.kind].builtin = { ...next[model.kind].builtin, model: current[model.kind].builtin.model };
  }
}

// The settings this window keeps on `current` rather than in a field (the
// captured hotkeys): a capture that lands while a save is in flight must
// survive that save replacing `current` with main's answer.
const CURRENT_FIELDS = [["hotkey"], ["pauseHotkey"], ["discardHotkey"], ["correctHotkey"], ["paletteHotkey"], ["commands", "hotkey"]];
const readPath = (obj, path) => path.reduce((o, k) => o?.[k], obj);
function writePath(obj, [key, ...rest], value) {
  // Copy nested objects on the way down: `current` may share them.
  obj[key] = rest.length ? writePath({ ...obj[key] }, rest, value) : value;
  return obj;
}

// The window is going away with a change not yet sent (still waiting on its
// pause, or queued behind a save in flight): send it now, without waiting for
// the answer. Main handles saves in the order they arrive, so this one lands
// after any save already in flight.
function sendBeforeClosing() {
  if (!formReady) return;
  const signature = formSignature();
  if (signature === null || signature === lastSent) return;
  const next = collect();
  holdUnparsedLists(next);
  try {
    const savedUses = new Set(ModelSave.used(current).map(([kind, id]) => `${kind}:${id}`));
    holdMissingModels(next, ModelSave.missing(next, modelStatus).filter((m) => !savedUses.has(`${m.kind}:${m.modelId}`)));
  } catch {
    return; // an unknown model: nothing safe to send
  }
  lastSent = signature;
  earheart.invoke("settings:save", { settings: next, baseline }).catch(() => {});
}

async function saveSettings() {
  // The form as it stands, and what of it main gets: a list that doesn't
  // parse, or a model still to download, goes as the last good value.
  const sentSignature = formSignature();
  const next = collect();
  const { held, aliasError, dictionaryError } = holdUnparsedLists(next);
  showFieldError("cleanup-aliases-error", aliasError && `Not applied — ${aliasError}`);
  showFieldError("cleanup-dictionary-error", dictionaryError && `Not applied — ${dictionaryError}`);
  let downloads = [];
  try {
    downloads = await missingModels(next);
  } catch (err) {
    setSaveStatus(i18n.t("rt.notSavedMessage", { message: err.message }), "err");
    lastSent = sentSignature;
    return;
  }
  holdMissingModels(next, downloads);
  // A failed switch is forgotten once its model is no longer the one chosen,
  // so choosing it again starts a fresh attempt.
  const heldKeys = new Set(downloads.map((m) => modelDownloadKey(m.kind, m.modelId)));
  for (const key of failedSwitches) if (!heldKeys.has(key)) failedSwitches.delete(key);
  const starting = downloads.filter((m) => !failedSwitches.has(modelDownloadKey(m.kind, m.modelId)));
  setSaveStatus(i18n.t("rt.saving"));
  let result;
  try {
    // The controls stay live during the round-trip: remember what was sent,
    // so an edit made meanwhile is applied next rather than overwritten.
    const sent = formSnapshot();
    // The same save broadcasts before replying. Protect later edits in both
    // paths while still letting broadcasts advance the saved baseline.
    pendingSaveSnapshot = sent;
    // Captures made after the form was collected landed on the old
    // `current`: they go out with this save.
    for (const path of CURRENT_FIELDS) {
      const now = readPath(current, path);
      if (now !== readPath(next, path)) writePath(next, path, now);
    }
    current = next;
    const sentFields = CURRENT_FIELDS.map((path) => readPath(next, path));
    result = await earheart.invoke("settings:save", { settings: current, baseline });
    // Captures made while waiting (they write to `current`, which is `next`)
    // are kept over main's answer and applied by the next save.
    const capturedMeanwhile = CURRENT_FIELDS
      .map((path, i) => [path, readPath(current, path), sentFields[i]])
      .filter(([, now, sent]) => now !== sent);
    lastSent = sentSignature;
    const returned = formSnapshot();
    const unchanged = (el) => JSON.stringify(returned.get(el)) === JSON.stringify(sent.get(el));
    current = result.settings;
    for (const [path, value] of capturedMeanwhile) writePath(current, path, value);
    baseline = sharedBaseline(current);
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
    // The fields main rewrote are part of the form now: they aren't edits.
    if (formSignature() !== sentSignature && !capturedMeanwhile.length && [...returned.keys()].every(unchanged)) lastSent = formSignature();
    // Older mains don't report a pause result; treat that as fine.
    const pauseResult = result.pauseHotkey ?? { ok: true };
    const discardResult = result.discardHotkey ?? { ok: true };
    const correctResult = result.correctHotkey ?? { ok: true };
    const hotkeyStatus = { hotkey: result.hotkey, pauseHotkey: pauseResult, discardHotkey: discardResult, correctHotkey: correctResult, paletteHotkey: result.paletteHotkey, commandsHotkey: result.commandsHotkey };
    renderHotkeyStatus(hotkeyStatus);
    const hotkeysOk = result.hotkey.ok && pauseResult.ok && discardResult.ok && correctResult.ok && (result.paletteHotkey?.ok !== false);
    if (!hotkeysOk) {
      // Main kept the working hotkey; the row says why, and the field keeps
      // the attempted combination so it can be corrected in place.
      setSaveStatus(hotkeySaveMessage(result.hotkey, pauseResult, discardResult, correctResult, result.paletteHotkey), "err");
    } else if (starting.length) {
      setSaveStatus(`Downloading ${starting.map((m) => m.label).join(" and ")} — switches when it's done.`);
    } else if (downloads.length) {
      // Held back after a failed download: in use once its row's download lands.
      setSaveStatus(`Saved — ${downloads.map((m) => m.label).join(" and ")} switches in once it's downloaded.`);
    } else if (held.length) {
      setSaveStatus(`Saved, except ${held.join(" and ")}`, "err");
    } else {
      setSaveStatus(adjusted.length ? `Saved — ${adjusted.join("; ")}` : "Saved", "ok");
    }
  } catch (err) {
    // A rejected save: nothing changed on disk. Keep what was sent as the
    // last attempt, so it isn't retried until the form changes again.
    lastSent = sentSignature;
    setSaveStatus(i18n.t("rt.couldNotSaveMessage", { message: err.message }), "err");
    return;
  } finally {
    pendingSaveSnapshot = null;
  }
  for (const model of starting) downloadThenSwitch(model);
}
