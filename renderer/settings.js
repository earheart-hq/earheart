// Settings window renderer: the index, hotkeys, microphone, the form's
// populate/collect, and Save. An ES module (epic #427 M6), like the section
// modules beside it in settings/; settings/init.js boots the page. The state
// the sections share is in settings/state.js. The shared helpers (i18n,
// hotkey-capture.js, settings-sync.js, …) are classic scripts settings.html
// loads first, used here as the globals they define.

import { $ } from "./forms/dom.js";
import {
  baseUrlToApply,
  checkOutputMode,
  num,
  numInRange,
  outputModeChanged,
  showStyleLabel,
  sliderStyle,
  sliderStyleId,
  styleIndex,
  syncCleanupFields,
  takeMainOwned,
} from "./forms/controls.js";
import { listMicrophones, missingSavedMicrophone, showSavedMicrophone } from "./forms/microphones.js";
import { HOTKEY_SLOTS, hotkeyFailures, hotkeySaveMessage, unsavedEdits, withEdits } from "./forms/settings-form.js";
import {
  baseline,
  cleanupStyles,
  current,
  defaults,
  formBaseline,
  formReady,
  keyStorage,
  keys,
  modelStatus,
  nextNavigation,
  platform,
  promptOffer,
  setBaseline,
  setCurrent,
  setFormBaseline,
  setKeyStorage,
  setKeys,
  setPromptOffer,
} from "./settings/state.js";
import {
  engineValue,
  finishModelDownload,
  invokeSafe,
  modelDownloadKey,
  modelDownloads,
  refreshModels,
  renderManage,
  selectEngine,
  syncEngine,
} from "./settings/models.js";
import { renderRecordingsStatus } from "./settings/history.js";
import {
  collectFormatting,
  foldSnippetDraft,
  renderFormatting,
  renderSnippets,
  snippetEditorDirty,
  snippetsList,
} from "./settings/automation.js";
import { formSnapshot } from "./settings/system.js";
import { bootSettings } from "./settings/init.js";
/** @import { ModelKind } from "./settings/models.js" */
/** @import { FormField, FormSnapshot } from "./settings/state.js" */
/** @import { HotkeySlotKey } from "./forms/settings-form.js" */
/** @import { Snippet } from "./settings/automation.js" */

/** One "Always replace" rule (settings.cleanup.aliases[]).
 * @typedef {{ term: string, heard: string[] }} AliasRule */
/** What settings:changed carries.
 * @typedef {IpcPayloadOf<IpcEventContract["settings:changed"]>} SettingsChange */

// Section → the server (URL origin) its saved key was saved for, and the
// sections whose saved key the last save removed because their server
// changed (main/ipc/settings.js withResolvedKeys).
/** @type {Record<string, string | null>} */
let keyServers = {};
/** @type {Set<string>} */
let droppedKeys = new Set();

/* ---------- pages ---------- */

// Six job pages, one on screen at a time; the rail on the left switches
// them. Roving tabindex keeps the rail a single tab stop; arrows move within
// it and switch pages as they go.
const tabButtons = [.../** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll(".tab"))];
const panels = [.../** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll(".panel"))];
// settings.html always has its <main>.
const panelHost = /** @type {HTMLElement} */ (document.querySelector("main"));
let activePage = "dictation";

// Which rail entry is lit. aria-current="page": each entry is navigation to
// a page, not a tab of a tablist.
/** @param {string} name */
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
/** @param {HTMLElement} tab a rail entry, always inside the rail */
function keepInRail(tab) {
  const rail = /** @type {HTMLElement} */ (tab.parentElement);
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

// Open every fold an element sits in, so a jump to it lands on something
// visible.
/** @param {Element | null} el */
function revealFolds(el) {
  for (let d = el?.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
}

// Show one page. `anchor` is an element id on that page to scroll to (a
// group, or a row); without one the page opens at its top. `focus` keeps
// focus on the rail entry (arrow-key roving); `focusSection` moves it to the
// page heading, so the next Tab continues on the page.
/** @param {string} name @param {{ focus?: boolean, focusSection?: boolean, anchor?: string | null }} [options] */
export function activateTab(name, { focus = false, focusSection = false, anchor = null } = {}) {
  const page = panels.find((p) => p.id === `tab-${name}`);
  if (!page) return;
  if (searchActive()) clearSearch();
  activePage = name;
  for (const p of panels) p.hidden = p !== page;
  markActiveTab(name);
  if (focus) tabButtons.find((t) => t.dataset.tab === name)?.focus();
  const target = anchor ? document.getElementById(anchor) : null;
  if (target) {
    revealFolds(target);
    target.scrollIntoView({ block: "start" });
  } else {
    panelHost.scrollTop = 0;
  }
  if (focusSection) /** @type {HTMLElement | null} */ (page.querySelector(".legend"))?.focus({ preventScroll: true });
}

// The section names main and older links use (windows.openSettings, the
// tray, notifications) → the page and the spot on it that now holds them.
/** @type {Record<string, [string, string?]>} */
const SECTION_PLACES = {
  general: ["dictation"],
  live: ["dictation", "live-preview-row"],
  sound: ["sound"],
  stt: ["models", "group-stt"],
  cleanup: ["models", "group-cleanup"],
  words: ["words"],
  snippets: ["words", "group-snippets"],
  history: ["activity", "group-history"],
  usage: ["activity", "group-usage"],
  advanced: ["system"],
};
/** @param {string} section @param {{ page?: string, anchor?: string | null, focus?: boolean, focusSection?: boolean }} [options] */
export function openSection(section, { page: pageOverride, anchor: anchorOverride, ...options } = {}) {
  const [page, anchor] = pageOverride ? [pageOverride, anchorOverride] : (SECTION_PLACES[section] ?? [section]);
  activateTab(page, { ...options, anchor: anchor ?? null });
}

tabButtons.forEach((tab, i) => {
  // Click covers Enter/Space on the focused button too (native semantics).
  tab.addEventListener("click", () => {
    nextNavigation();
    // Every rail entry names its page (data-tab in settings.html).
    activateTab(/** @type {string} */ (tab.dataset.tab), { focusSection: true });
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
    activateTab(/** @type {string} */ (next.dataset.tab), { focus: true });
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
/** @type {HTMLDetailsElement[]} */
let searchOpened = [];

function searchActive() {
  return document.body.classList.contains("searching");
}

const normalizeSearch = (/** @type {string} */ text) =>
  text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
const searchText = (/** @type {Element} */ el) =>
  normalizeSearch(`${el.textContent} ${/** @type {HTMLElement} */ (el).dataset?.keywords || ""}`);
const matchesAll = (/** @type {string} */ haystack, /** @type {string[]} */ words) =>
  words.every((w) => haystack.includes(w));

// A row is a top-level unit of a group: a .field, .toggle or .fold that
// isn't part of another row.
/** @param {Element} group @returns {HTMLElement[]} */
function groupRows(group) {
  return [.../** @type {NodeListOf<HTMLElement>} */ (group.querySelectorAll(ROW_SELECTOR))].filter(
    // A row found inside `group` has a parent.
    (row) => !(/** @type {HTMLElement} */ (row.parentElement).closest(ROW_SELECTOR))
  );
}

function clearSearchMarks() {
  for (const el of document.querySelectorAll(".search-miss")) el.classList.remove("search-miss");
  for (const d of searchOpened) d.open = false;
  searchOpened = [];
  for (const tab of tabButtons) {
    tab.classList.remove("no-match");
    // Every rail entry has its count badge (settings.html).
    /** @type {HTMLElement} */ (tab.querySelector(".tab-count")).textContent = "";
  }
}

function clearSearch() {
  searchField.value = "";
  runSearch();
}

// Folds a search opened: remembered, so ending the search closes them again.
/** @param {HTMLDetailsElement} d */
function openForSearch(d) {
  if (d.open) return;
  d.open = true;
  searchOpened.push(d);
}

// The query as the result line quotes it: long ones are cut.
let searchShownQuery = "";
let searchTotal = 0;
function renderSearchResult() {
  $("settings-search-result").textContent =
    searchActive() && searchTotal ? i18n.t("rt.searchResult", { count: searchTotal, query: searchShownQuery }) : "";
  const empty = $("settings-search-empty");
  empty.hidden = !searchActive() || searchTotal > 0;
  empty.textContent = empty.hidden ? "" : i18n.t("rt.searchEmpty", { query: searchShownQuery });
}

function runSearch() {
  const query = searchField.value.trim();
  const words = normalizeSearch(query).split(/\s+/).filter(Boolean);
  clearSearchMarks();
  document.body.classList.toggle("searching", words.length > 0);
  searchTotal = 0;
  searchShownQuery = query.length > 40 ? `${query.slice(0, 40)}…` : query;
  if (!words.length) {
    renderSearchResult();
    for (const p of panels) p.hidden = p.id !== `tab-${activePage}`;
    return;
  }
  for (const page of panels) {
    const name = page.id.replace(/^tab-/, "");
    // Every page has its .page-head (settings.html).
    const pageMatches = matchesAll(searchText(/** @type {Element} */ (page.querySelector(".page-head"))), words);
    let count = 0;
    for (const group of /** @type {NodeListOf<HTMLElement>} */ (page.querySelectorAll(".group"))) {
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
          if (child.matches(".card.list")) {
            child.classList.toggle(
              "search-miss",
              !groupRows(child).some((r) => !r.classList.contains("search-miss") && !r.closest("[hidden]:not(.panel)"))
            );
          } else if (!child.matches(ROW_SELECTOR)) child.classList.add("search-miss");
        }
      }
      const shown = groupMatches || hits > 0;
      group.classList.toggle("search-miss", !shown);
      if (shown) {
        count += Math.max(hits, groupMatches && !rows.length ? 1 : 0);
        // undefined (no parent) ends the walk like null.
        for (
          let d = group.closest("details");
          d;
          d = /** @type {HTMLDetailsElement | null} */ (d.parentElement?.closest("details"))
        )
          openForSearch(d);
        for (const row of rows) {
          if (row instanceof HTMLDetailsElement && row.matches(".fold") && !row.classList.contains("search-miss")) {
            if (!groupMatches) openForSearch(row);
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
    // Every page has its rail entry, with its count badge (settings.html).
    const tab = /** @type {HTMLButtonElement} */ (tabButtons.find((t) => t.dataset.tab === name));
    tab.classList.toggle("no-match", count === 0);
    /** @type {HTMLElement} */ (tab.querySelector(".tab-count")).textContent = count ? String(count) : "";
    searchTotal += count;
  }
  $("wizard-banner").classList.add("search-miss");
  panelHost.scrollTop = 0;
  renderSearchResult();
}
// The result line and the empty note follow the UI language.
i18n.onChange(renderSearchResult);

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
    const control = /** @type {HTMLElement | null | undefined} */ (
      first?.querySelector("input:not([type=hidden]), select, textarea, button, summary")
    );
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
  if (
    (platform === "darwin" ? event.metaKey : event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "f"
  ) {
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
  apply: (accelerator) => {
    current.paletteHotkey = accelerator;
    paletteHotkeyInput.value = displayHotkey(accelerator);
  },
  restore: () => current?.paletteHotkey || "",
});
$("palette-hotkey-clear").addEventListener("click", () => {
  current.paletteHotkey = "";
  paletteHotkeyInput.value = "";
});
async function openCommands() {
  const result = await invokeSafe("palette:open");
  const status = $("commands-status");
  status.textContent = result.ok ? "" : result.error;
  status.className = result.ok ? "status" : "status err";
}
$("commands").addEventListener("click", openCommands);
document.addEventListener("keydown", (event) => {
  if (event.isComposing || event.repeat || document.querySelector(".capturing")) return;
  if (
    (platform === "darwin" ? event.metaKey : event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "k"
  ) {
    event.preventDefault();
    openCommands();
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
/** @type {IpcCommandCapabilities | null} */
let lastCommandCapabilities = null;
/** @param {IpcCommandCapabilities | null} caps */
export function renderCommandCapabilities(caps) {
  if (!caps) return;
  lastCommandCapabilities = caps;
  const parts = [];
  if (!caps.capture?.ok) {
    parts.push(
      caps.capture?.reason
        ? i18n.t("rt.commandsCaptureUnavailable", { reason: caps.capture.reason })
        : i18n.t("rt.commandsCaptureUnsupported")
    );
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
  /** @type {AudioContext | null} */
  let ctx = null;
  try {
    const percent = numInRange($("record-sound-volume"), defaults?.audio?.recordSoundVolumePercent ?? 60);
    ctx = new AudioContext();
    const volume = percent / 100;
    ctx.resume().catch(() => {});
    const first = playCue(ctx, "start", volume);
    setTimeout(
      () => {
        // Set above, before this timer was started.
        const second = playCue(/** @type {AudioContext} */ (ctx), "stop", volume);
        setTimeout(() => /** @type {AudioContext} */ (ctx).close().catch(() => {}), (second?.ms || 0) + 200);
      },
      (first?.ms || 0) + RECORD_SOUND_PREVIEW_GAP_MS
    );
  } catch {
    ctx?.close().catch(() => {});
  }
});

// The picker itself is shared with the wizard (forms/microphones.js). Saving
// from any section must preserve the configured device, even before the user
// opens the picker or grants microphone access: populate() shows it first.
async function loadMicrophones() {
  const select = $("mic-device");
  const listed = await listMicrophones(select, { document, mediaDevices: navigator.mediaDevices, t: i18n.t });
  // Keep the current choice if device discovery is unavailable.
  if (!listed) return;
  try {
    // Settings says so when the saved device isn't connected; the wizard, a
    // first pass through the choices, keeps it plainly "configured".
    micDiscovered = true;
    if (missingSavedMicrophone(select, current.audio.deviceId, listed)) markSavedMicrophone(null);
    onMicrophonesListed(listed.devices);
  } catch {
    // As with discovery itself: the picker keeps working without the report.
  }
}

// ---- Automatic selection (#339) ----
// The three controls are written ONLY by populate()/showMicPolicy() and the
// post-save sync above, never by device enumeration: loadMicrophones() reports
// what it found through onMicrophonesListed(), and renderMicPolicy() reads the
// controls to draw the preview. So a choice made while enumeration runs can't
// be overwritten by it.
/** @type {MediaDeviceInfo[]} */
let micDevices = [];
// The discovery the first focus started (settings-smoke awaits it).
/** @type {Promise<void> | null} */
export let micDiscovery = null;
/** @type {IpcReplyOf<"mics:classes"> | null} */
let micClasses = null; // { records, available, devices } once the probe answered
// The saved device discovery found unplugged: manual mode records with the
// system default instead (the "in use" row says so).
let missingMicId = "";
// Discovery has run, so this window reads device ids and labels itself.
let micDiscovered = false;

// The saved device is missing (null) or present again (its device): the
// picker's option, the line under the picker and the in-use row all follow.
/** @param {{ label: string } | null} present */
function markSavedMicrophone(present) {
  const savedId = current.audio.deviceId;
  const option = [...$("mic-device").options].find((o) => o.value === savedId);
  if (present) {
    missingMicId = "";
    if (option && present.label) option.textContent = present.label;
    $("mic-device-status").textContent = "";
  } else {
    missingMicId = savedId;
    if (option) option.textContent = i18n.t("rt.configuredMicrophoneNotConnected");
    $("mic-device-status").textContent = i18n.t("rt.savedMicrophoneNotFound");
  }
}

// After discovery, a plug or unplug of the saved device updates what Settings
// says about it (only discovery itself declares it missing the first time).
/** @param {MediaDeviceInfo[]} inputs this window's labelled inputs */
function syncSavedMicrophone(inputs) {
  const savedId = current.audio.deviceId;
  if (!micDiscovered || !savedId) return;
  const present = inputs.find((d) => d.deviceId === savedId) || null;
  if (present ? missingMicId === savedId : missingMicId !== savedId) markSavedMicrophone(present);
}

/** @param {{ micMode?: string, micIncludeBluetooth?: boolean, micIncludeVirtual?: boolean }} audio settings.audio */
function showMicPolicy(audio) {
  $("mic-mode").value = audio.micMode === "auto" ? "auto" : "manual";
  $("mic-bluetooth").checked = audio.micIncludeBluetooth !== false;
  $("mic-virtual").checked = audio.micIncludeVirtual !== false;
  renderMicPolicy();
}

/** @param {MediaDeviceInfo[]} devices */
function onMicrophonesListed(devices) {
  micDevices = devices.filter((d) => d.kind === "audioinput");
  renderMicPolicy();
}

// What the preview ranks: this window's own labelled enumeration, else the
// overlay's last one (main relays it in the mics:classes reply). Settings only
// gets labels by opening a microphone, which it does on focusing a control;
// a dictation gives the overlay labels without that.
function previewDevices() {
  if (micDevices.some((d) => d.label)) return micDevices;
  return micClasses?.devices || [];
}

export function renderMicPolicy() {
  const auto = $("mic-mode").value === "auto";
  $("mic-auto-options").hidden = !auto;
  // Automatic selection ignores the picker, so it's only shown in manual mode.
  $("mic-device-field").hidden = auto;
  // The probe answered with nothing: say the toggles may be inert here.
  $("mic-class-hint").hidden = !(auto && micClasses && !micClasses.available);
  const name = $("mic-in-use-name");
  const note = $("mic-in-use-note");
  note.textContent = "";
  note.hidden = true;
  const chip = /** @type {HTMLElement} */ (name.parentElement);
  chip.classList.remove("pending");
  const devices = previewDevices();
  if (!auto) {
    const select = $("mic-device");
    if (select.value && select.value === missingMicId) {
      name.textContent = i18n.t("rt.micInUseSystemDefault");
      note.textContent = i18n.t("rt.micInUseSavedMissing");
      note.hidden = false;
    } else {
      const seen = devices.find((d) => d.deviceId === select.value)?.label;
      name.textContent = select.value
        ? seen || select.selectedOptions[0]?.textContent || i18n.t("rt.micInUseSystemDefault")
        : i18n.t("rt.micInUseSystemDefault");
    }
    return;
  }
  if (!devices.some((d) => d.label)) {
    name.textContent = i18n.t("rt.micInUseUndecided");
    chip.classList.add("pending");
    return;
  }
  const picked = resolveMicrophone({
    mode: "auto",
    savedId: $("mic-device").value,
    includeBluetooth: $("mic-bluetooth").checked,
    includeVirtual: $("mic-virtual").checked,
    devices,
    records: micClasses?.records || [],
  });
  name.textContent = picked.label || i18n.t("rt.micInUseSystemDefault");
  if (picked.notice) {
    // Auto couldn't honour the preferences and fell back: say why.
    note.textContent = picked.notice;
    note.hidden = false;
  }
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
    micClasses = { records: [], available: false, devices: [] };
  }
  renderMicPolicy();
  // Coming back to Settings (after a dictation, a plug or unplug, a Bluetooth
  // headset connecting) refreshes the preview from what is there now.
  window.addEventListener("focus", refreshMicPreview);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshMicPreview();
  });
  try {
    navigator.mediaDevices.addEventListener("devicechange", refreshMicPreview);
  } catch {}
}

// Re-read the overlay's devices and the OS classes, and this window's own
// devices when it can read labels. Never opens a microphone.
async function refreshMicPreview() {
  try {
    const inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
    if (inputs.some((d) => d.label)) {
      micDevices = inputs;
      syncSavedMicrophone(inputs);
    }
  } catch {}
  try {
    micClasses = await earheart.invoke("mics:classes");
  } catch {}
  renderMicPolicy();
}

/* ---------- populate / collect ---------- */

/** @param {{ mode: string, restoreClipboard?: boolean }} output settings.output */
function showOutputMode(output) {
  checkOutputMode(document, displayedOutputMode(output));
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
  showSavedMicrophone($("mic-device"), current.audio.deviceId, { document, t: i18n.t });
  showMicPolicy(current.audio);
  $("duck-level").value = current.audio.duckLevelPercent ?? defaults.audio.duckLevelPercent;
  $("record-sounds").checked = current.audio.recordSounds === true;
  $("record-sound-volume").value = current.audio.recordSoundVolumePercent ?? defaults.audio.recordSoundVolumePercent;
  $("idle-unload").value = current.engines?.idleUnloadMinutes ?? defaults.engines.idleUnloadMinutes;
}

// The Always replace textarea as records. Never throws, since every form
// comparison calls collect(): text that doesn't parse is carried as it is,
// so it still counts as a change, and saveSettings holds it back (the last
// good value is sent) with parseAliases' message under the field.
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

/** The form as settings: what a save sends. @returns {IpcSettings} */
export function collect() {
  return {
    ...current,
    hotkey: current.hotkey,
    activationMode: $("activation-mode").value === "double-tap" ? "double-tap" : "toggle",
    // Clamped as main clamps it; blank or junk keeps the stored value.
    doubleTapWindowMs: whenEdited($("double-tap-window"), current.doubleTapWindowMs ?? 500, () =>
      Number.isFinite(parseFloat($("double-tap-window").value))
        ? Math.round(Math.min(1000, Math.max(250, parseFloat($("double-tap-window").value))))
        : (current.doubleTapWindowMs ?? 500)
    ),
    pauseHotkey: current.pauseHotkey || "",
    discardHotkey: current.discardHotkey || "",
    correctHotkey: current.correctHotkey || "",
    paletteHotkey: current.paletteHotkey || "",
    commands: {
      ...current.commands,
      hotkey: current.commands?.hotkey || "",
      engine: $("commands-engine").value === "remote" ? "remote" : "builtin",
      baseUrl: urlToApply("commands"),
      apiKey: keyToApply("commands"),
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
      mode: /** @type {HTMLInputElement} */ (document.querySelector('input[name="output-mode"]:checked')).value,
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
      baseUrl: urlToApply("stt"),
      apiKey: keyToApply("stt"),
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
      baseUrl: urlToApply("cleanup"),
      apiKey: keyToApply("cleanup"),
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
      maxRecordingSeconds: savedOrTyped(
        $("max-seconds"),
        current.audio?.maxRecordingSeconds ?? defaults.audio.maxRecordingSeconds
      ),
      duckOtherAudio: $("duck-other-audio").checked,
      duckLevelPercent: savedOrTyped(
        $("duck-level"),
        current.audio?.duckLevelPercent ?? defaults.audio.duckLevelPercent
      ),
      recordSounds: $("record-sounds").checked,
      recordSoundVolumePercent: savedOrTyped(
        $("record-sound-volume"),
        current.audio?.recordSoundVolumePercent ?? defaults.audio.recordSoundVolumePercent
      ),
    },
    engines: {
      ...current.engines,
      // 0 (or blank) = never unload; otherwise the idle window in minutes.
      idleUnloadMinutes: whenEdited(
        $("idle-unload"),
        current.engines?.idleUnloadMinutes ?? defaults.engines.idleUnloadMinutes,
        () => Math.round(numInRange($("idle-unload"), 0))
      ),
    },
    history: {
      ...current.history,
      enabled: $("history-enabled").checked,
    },
    // Kept recordings (#343). Main refuses `keep` without secure storage.
    recordings: {
      ...current.recordings,
      keep: $("recordings-keep").checked,
      maxAgeDays: savedOrTyped($("recordings-days"), current.recordings?.maxAgeDays ?? defaults.recordings.maxAgeDays),
      maxMegabytes: savedOrTyped(
        $("recordings-mb"),
        current.recordings?.maxMegabytes ?? defaults.recordings.maxMegabytes
      ),
    },
    // Usage counts (#347): the switch and the time-saved typing baseline.
    usage: {
      ...current.usage,
      enabled: $("usage-enabled").checked,
      typingWpm: savedOrTyped($("typing-wpm"), current.usage?.typingWpm ?? defaults.usage.typingWpm),
    },
  };
}

export function syncCleanupEnabled() {
  // The engine on Models and the style, dictionary, formatting and prompt on
  // Words all wait on this switch.
  for (const fields of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll(".cleanup-dependent"))) {
    syncCleanupFields($("cleanup-enabled"), fields);
  }
  $("words-cleanup-off").hidden = $("cleanup-enabled").checked;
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
  const el = /** @type {HTMLInputElement | null} */ (
    document.querySelector('input[name="cleanup-style-mode"]:checked')
  );
  return el ? el.value : "preset";
}

/** @param {string} mode */
function setStyleMode(mode) {
  const el = /** @type {HTMLInputElement | null} */ (
    document.querySelector(`input[name="cleanup-style-mode"][value="${mode}"]`)
  );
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

  $("cleanup-style").value = String(styleIndex(cleanupStyles, c.style));

  const custom = c.custom || {};
  $("cleanup-temperature").value = custom.temperature ?? "";
  $("cleanup-top-p").value = custom.topP ?? "";
  $("cleanup-top-k").value = custom.topK ?? "";
  $("cleanup-min-p").value = custom.minP ?? "";

  renderStyleLabel();
  syncStyleMode();
}

export function renderStyleLabel() {
  const style = showStyleLabel(cleanupStyles, $("cleanup-style"), {
    label: $("cleanup-style-label"),
    hint: $("cleanup-style-hint"),
  });
  if (!style) return;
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

function collectCleanupStyle() {
  const style = styleMode() === "custom" ? "custom" : sliderStyleId(cleanupStyles, $("cleanup-style"));
  // A blanked field falls back to its saved value, not a neutral constant —
  // clearing a box must never silently change behaviour on save.
  const cur = current.cleanup.custom || {};
  return {
    style,
    custom: {
      temperature: whenEdited($("cleanup-temperature"), cur.temperature ?? 0.2, () =>
        num($("cleanup-temperature"), 0, 2, cur.temperature ?? 0.2)
      ),
      topP: whenEdited($("cleanup-top-p"), cur.topP ?? 1, () => num($("cleanup-top-p"), 0, 1, cur.topP ?? 1)),
      topK: whenEdited($("cleanup-top-k"), cur.topK ?? 0, () =>
        Math.round(num($("cleanup-top-k"), 0, 200, cur.topK ?? 0))
      ),
      minP: whenEdited($("cleanup-min-p"), cur.minP ?? 0, () => num($("cleanup-min-p"), 0, 1, cur.minP ?? 0)),
    },
  };
}

$("cleanup-style").addEventListener("input", renderStyleLabel);
document.querySelectorAll('input[name="cleanup-style-mode"]').forEach((r) => {
  r.addEventListener("change", syncStyleMode);
});

// Seed the custom fields from the preset the slider points at, so tweaking
// can start from a known-good profile instead of whatever was last saved.
$("cleanup-custom-from-preset").addEventListener("click", () => {
  const sampling = sliderStyle(cleanupStyles, $("cleanup-style"))?.sampling;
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
  // The offer waits on an answer: its fold opens rather than hiding it.
  $("words-more").open = true;
  const custom = promptOffer.kind === "custom";
  $("prompt-offer-text").textContent = custom ? i18n.t("rt.promptOfferCustom") : i18n.t("rt.promptOfferDefault");
  $("prompt-offer-keep").textContent = custom ? i18n.t("rt.promptOfferKeepMine") : i18n.t("rt.promptOfferKeepPrevious");
  const diff = $("prompt-offer-diff");
  diff.hidden = !custom;
  diff.replaceChildren();
  if (custom) {
    /** @type {Record<string, string>} */
    const marks = { same: "  ", del: "− ", add: "+ " };
    for (const d of foldUnchanged(diffLines($("cleanup-prompt").value, defaults.cleanup.systemPrompt))) {
      const row = document.createElement("span");
      row.className = d.op;
      row.textContent =
        // A "skip" counts folded lines; every other op carries its line.
        d.op === "skip"
          ? `  … ${i18n.t("rt.unchangedLines", { count: /** @type {{ count: number }} */ (d).count })}`
          : marks[d.op] + /** @type {{ line: string }} */ (d).line;
      diff.append(row);
    }
  }
}
i18n.onChange(renderPromptOffer);

/** @param {"use" | "keep"} decision */
async function answerPromptOffer(decision) {
  $("prompt-offer-status").textContent = "";
  const result = await earheart.invoke("cleanup:prompt-offer", { decision });
  if (!result?.ok) {
    $("prompt-offer-status").textContent = i18n.t("rt.couldntSaveThat", {
      error: result?.error || i18n.t("rt.unknownError"),
    });
    return;
  }
  // Saved by main already, so the field and its baseline both take the stored
  // prompt (the answer isn't a change to apply again), and `current` takes the
  // decision, which the next save spreads back.
  const field = $("cleanup-prompt");
  const wasSent = formSent();
  field.value = result.systemPrompt;
  formBaseline.set(field, { value: field.value, checked: undefined });
  current.cleanup = {
    ...current.cleanup,
    systemPrompt: result.systemPrompt,
    promptOfferDecided: result.promptOfferDecided,
  };
  if (wasSent) keepSent();
  setPromptOffer(null);
  renderPromptOffer();
}
$("prompt-offer-use").addEventListener("click", () => answerPromptOffer("use"));
$("prompt-offer-keep").addEventListener("click", () => answerPromptOffer("keep"));

// ---- Dictionary: starter packs and "Learn from a folder…" (#72) ----

/** @param {string[] | undefined} enabled settings.cleanup.vocabPacks */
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

/** @param {(typeof VOCAB_PACKS)[number]} pack */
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
  return [.../** @type {NodeListOf<HTMLInputElement>} */ ($("vocab-packs").querySelectorAll("input:checked"))].map(
    (input) => input.value
  );
}

// What the cleanup prompt will carry: the user's terms plus the pack terms that
// fit under the prompt cap, against the dictionary's own limits.
export function updateVocabCount() {
  const user = vocabularyTerms($("cleanup-dictionary").value.split("\n"));
  const total = mergePromptTerms(user, collectVocabPacks()).length;
  const problem = dictionaryProblem(user);
  $("vocab-count").textContent =
    problem ||
    i18n.t("rt.vocabCount", {
      count: user.length,
      limit: VOCAB_LIMITS.terms,
      total,
      max: PROMPT_TERMS_MAX,
    });
  $("vocab-count").classList.toggle("err", Boolean(problem));
}
$("cleanup-dictionary").addEventListener("input", updateVocabCount);

/* ---------- changes saved elsewhere ---------- */

// Main saved the settings (tray radio, update prompt, overlay drag, custom
// models, or this window's own save). Take the values only main writes, and
// show a shared field only when this save changed it — never repopulate the
// whole form, which would throw away edits the user hasn't saved yet.
/** @type {FormSnapshot | null} */
let pendingSaveSnapshot = null;
// `el` is a form control (an output radio, the reminders switch).
/** @param {Element} el */
function unchangedSinceSave(el) {
  if (!pendingSaveSnapshot) return true;
  return (
    JSON.stringify({
      value: /** @type {HTMLInputElement} */ (el).value,
      checked: /** @type {HTMLInputElement} */ (el).checked,
    }) === JSON.stringify(pendingSaveSnapshot.get(/** @type {HTMLInputElement} */ (el)))
  );
}

/** @param {SettingsChange} change */
function applySettingsChange({ previous, current: saved }) {
  // Main already saved this change (the tray, the correction window, an
  // overlay drag). A form that matched what was last sent still matches disk
  // after this change lands, so the merged values below aren't new edits to
  // send.
  const matchedSave = lastSent !== null && formSignature() === lastSent;
  const flipped = [];
  if (Array.isArray(saved.dictionary) && JSON.stringify(previous.dictionary) !== JSON.stringify(saved.dictionary)) {
    const field = $("cleanup-dictionary");
    const focused = document.activeElement === field;
    const caret = /** @type {const} */ ([field.selectionStart, field.selectionEnd, field.selectionDirection]);
    const merged = mergeVocabulary(baseline.dictionary, field.value.split("\n"), saved.dictionary);
    field.value =
      !focused && !field.value
        ? merged.join("\n")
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
    const caret = /** @type {const} */ ([field.selectionStart, field.selectionEnd, field.selectionDirection]);
    const focused = document.activeElement === field;
    const shown = new Set();
    for (const line of field.value.split("\n")) {
      const heardPart = line.split(/->|→/)[0];
      for (const heard of heardPart.split(",")) if (heard.trim()) shown.add(aliasKey(heard));
    }
    const before = new Set((baseline.aliases || []).flatMap(/** @param {AliasRule} r */ (r) => r.heard.map(aliasKey)));
    const added = /** @type {AliasRule[]} */ (saved.aliases)
      .map((r) => ({ term: r.term, heard: r.heard.filter((h) => !before.has(aliasKey(h)) && !shown.has(aliasKey(h))) }))
      .filter((r) => r.heard.length);
    if (added.length) {
      const text = formatAliases(added);
      field.value = field.value.trim() ? `${field.value.replace(/\n+$/, "")}\n${text}` : text;
      if (focused) field.setSelectionRange(...caret);
      flipped.push(i18n.t("rt.aliasesUpdatedElsewhere"));
    }
    const parsed = collectAliases();
    current.cleanup.aliases = Array.isArray(parsed)
      ? mergeAliases(baseline.aliases, parsed, saved.aliases)
      : saved.aliases;
    baseline.aliases = /** @type {AliasRule[]} */ (saved.aliases).map((r) => ({ term: r.term, heard: [...r.heard] }));
  }
  if (Array.isArray(saved.snippets) && JSON.stringify(previous.snippets) !== JSON.stringify(saved.snippets)) {
    // Saved elsewhere (another Settings or wizard window). Merge by snippet id
    // so unsaved edits here stay. If the two lists clash (the same trigger on
    // two snippets) nothing moves: the baseline stays put and Save names the
    // clash, instead of silently dropping either side.
    try {
      current.snippets = SnippetsLib.mergeSnippets(baseline.snippets, snippetsList(), saved.snippets);
      baseline.snippets = /** @type {Snippet[]} */ (saved.snippets).map((r) => ({
        id: r.id,
        triggers: [...r.triggers],
        content: r.content,
      }));
      renderSnippets();
      flipped.push(i18n.t("rt.snippetsUpdatedElsewhere"));
    } catch {
      // Surfaces as an error on Save.
    }
  }
  takeMainOwned(current, saved);
  if (outputModeChanged(previous, saved)) {
    const shownBefore = /** @type {HTMLInputElement | null} */ (
      document.querySelector('input[name="output-mode"]:checked')
    )?.value;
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
      flipped.push(remind ? i18n.t("rt.remindersOnElsewhere") : i18n.t("rt.remindersOffFromPrompt"));
    }
    if (!preserveEdit) $("updates-remind").checked = remind;
    baseline.remind = remind;
  }
  // A form that already held changes not yet sent keeps them pending. One
  // whose last save held part of it back (a list that doesn't parse, a
  // hotkey that failed, a model still downloading, a refusal) doesn't match
  // disk: it stays unclean, so the wizard hand-off still carries those
  // edits, and only the merged values above count as sent.
  if (matchedSave) keepSent();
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
/** @type {string | null} */
let ownSaveEcho = null;
/** @param {IpcSettings} fields */
function echoKey(fields) {
  return JSON.stringify([
    fields.dictionary,
    fields.aliases,
    fields.snippets,
    fields.output?.mode,
    fields.output?.restoreClipboard,
    fields.updates?.remind,
  ]);
}

// Say why a control just changed under the user. This window's own save never
// flips a control (it already shows what it saved), and a save in flight
// reports its own result, so neither announces here. An error (a refused
// save and its Retry, a failed hotkey) stays until the next save settles it:
// the note joins it for a while, then the line is the error alone again.
/** @type {{ shown: string, error: { text: string, retry: boolean } | null } | null} */
let announcement = null;
/** @param {string} message */
function announceSettingsChange(message) {
  if (!message || saving) return;
  // The error under the line, without a note an earlier announcement joined.
  const error =
    announcement && saveStatus.text === announcement.shown
      ? announcement.error
      : saveStatus.kind === "err"
        ? { text: saveStatus.text, retry: saveStatus.retry }
        : null;
  const shown = error ? `${error.text} ${message}` : message;
  announcement = { shown, error };
  setSaveStatus(shown, error ? "err" : "", { retry: Boolean(error?.retry) });
  setTimeout(() => {
    if (saveStatus.text !== shown) return;
    announcement = null;
    if (error) setSaveStatus(error.text, "err", { retry: error.retry });
    else setSaveStatus("");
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
/**
 * @param {KeySection} section
 * @param {string} value
 */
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

const KEY_SECTIONS = /** @type {const} */ (["stt", "cleanup", "commands"]);
/** @typedef {typeof KEY_SECTIONS[number]} KeySection */

// Whether the user chose "Remove saved key" for `section`: a hidden input, so
// it counts as a form edit like any other control.
const keyCleared = (/** @type {KeySection} */ section) => $(`${section}-key-clear`).value === "1";

// The sections whose saved key a save removes: chosen for removal, with no
// new key typed instead (a typed key replaces the saved one anyway).
export function clearedKeys() {
  return KEY_SECTIONS.filter((section) => keyCleared(section) && !$(`${section}-key`).value.trim());
}

// The origin a base URL sends to, or null when it names none. Must agree with
// serviceOrigin in main/services/service-url.js.
/** @param {string | null | undefined} url */
function urlOrigin(url) {
  try {
    return new URL(String(url ?? "").trim()).origin;
  } catch {
    return null;
  }
}

// Take main's answer on which keys are saved (settings:get, or a save's reply
// with its `settings`), and which server each was saved for.
/** @param {{ keys?: IpcKeyFlags, settings?: IpcSettings, droppedKeys?: string[] }} data settings:get, or a save's reply */
export function adoptKeys(data) {
  setKeys(data.keys || {});
  keyServers = Object.fromEntries(
    KEY_SECTIONS.map((section) => [section, urlOrigin(data.settings?.[section]?.baseUrl)])
  );
  droppedKeys = new Set(Array.isArray(data.droppedKeys) ? data.droppedKeys : []);
}

// Whether saving now would move `section` to another server: main then
// removes its saved key instead of sending it there.
const movesServer = (/** @type {KeySection} */ section) => urlOrigin($(`${section}-url`).value) !== keyServers[section];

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
/** @param {readonly KeySection[]} [sections] */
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

// Fields whose typing applies only once the edit ends, never on a typing
// pause: the number fields, where a pause mid-edit would apply a half-typed
// value ("30" days backspaced to "3" prunes kept recordings), the API key
// fields, where it would store part of a key, and the base URL fields, where
// it would move the section to another server and drop its saved key
// (baseUrlToApply). While a field is being edited (`editing`) a
// save sends what is saved for it instead. The edit ends when the field is
// left, changed or Enter is pressed: then it applies. The window losing focus
// (switching apps to copy a value) blurs the field too, but leaves it the
// active element: that is still mid-edit. Typing in it again starts a new
// edit. Closing the window, a quit or an install ends every edit
// (finishEdits). Registered before the live-apply listeners below, so a blur
// is seen first.
/** @type {Set<HTMLInputElement>} */
const editing = new Set();
/** @type {Set<HTMLInputElement>} */
const editTracked = new Set();
/** @param {HTMLInputElement} field @param {{ fromFocus?: boolean }} [options] */
function trackEdits(field, { fromFocus = false } = {}) {
  editTracked.add(field);
  const start = () => {
    if (document.activeElement === field) editing.add(field);
  };
  // A base URL field counts as edited from focus: its value can be partly
  // applied (baseUrlToApply), so a select-all and retype starts the edit.
  if (fromFocus) field.addEventListener("focus", start);
  field.addEventListener("input", start);
  field.addEventListener("blur", () => {
    if (document.activeElement !== field) editing.delete(field);
  });
  field.addEventListener("change", () => {
    // The window losing focus can fire a change too: still mid-edit.
    if (document.activeElement === field && !document.hasFocus()) return;
    editing.delete(field);
  });
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter") editing.delete(field);
  });
}
for (const section of KEY_SECTIONS) trackEdits($(`${section}-url`), { fromFocus: true });
// An API key field: a key half typed by hand must never replace the saved
// one, and since a stored key leaves the field (resetKeyFields), the rest
// typed after it would then replace it on its own.
for (const section of KEY_SECTIONS) trackEdits($(`${section}-key`));
for (const field of /** @type {NodeListOf<HTMLInputElement>} */ (document.querySelectorAll("input[type=number]"))) {
  trackEdits(field);
}

/** What a save sends for `field`: `saved` while it is being edited, else `read()`.
 * @template T
 * @param {HTMLInputElement} field
 * @param {T} saved
 * @param {() => T} read
 * @returns {T} */
function whenEdited(field, saved, read) {
  return editing.has(field) ? saved : read();
}
/** A number field clamped to its own range, or `saved` while it is being edited.
 * @param {HTMLInputElement} field
 * @param {number} saved */
function savedOrTyped(field, saved) {
  return whenEdited(field, saved, () => Math.round(numInRange(field, saved)));
}

/** The key a save sends for `section`: none (keep the saved one) while it is being typed. @param {KeySection} section */
function keyToApply(section) {
  const field = $(`${section}-key`);
  return whenEdited(field, "", () => field.value.trim());
}

/** @param {KeySection} section */
function urlToApply(section) {
  const field = $(`${section}-url`);
  return baseUrlToApply({
    typed: field.value,
    saved: current?.[section]?.baseUrl ?? "",
    editing: editing.has(field),
  });
}

// The form as it would be sent with every edit ended.
function signatureWithEditsEnded() {
  const held = [...editing];
  editing.clear();
  try {
    return formSignature();
  } finally {
    for (const field of held) editing.add(field);
  }
}

// A field being edited holds a value a save isn't sending yet.
const editWithheld = () => editing.size > 0 && signatureWithEditsEnded() !== formSignature();

// The window is going away: an edit still open counts as finished.
function finishEdits() {
  const active = document.activeElement;
  if (active instanceof HTMLInputElement && editTracked.has(active)) active.blur();
  editing.clear();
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
/** @param {Partial<Record<HotkeySlotKey, IpcHotkeyResult>> | null | undefined} status */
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
    const stale = !result?.unbound && result?.accelerator !== undefined && result.accelerator !== (shown || "");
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
/**
 * @param {IpcSettings} saved
 * @param {FormSnapshot} sent
 * @param {Set<HTMLInputElement>} [held]
 */
function limitAdjustments(saved, sent, held = new Set()) {
  const fields = /** @type {const} */ ([
    { id: "max-seconds", labelKey: "rt.limitMaxSeconds", value: saved.audio?.maxRecordingSeconds },
    { id: "idle-unload", labelKey: "rt.limitIdleUnload", value: saved.engines?.idleUnloadMinutes },
    { id: "recordings-days", labelKey: "rt.limitRecordingsDays", value: saved.recordings?.maxAgeDays },
    { id: "recordings-mb", labelKey: "rt.limitRecordingsMb", value: saved.recordings?.maxMegabytes },
    { id: "typing-wpm", labelKey: "rt.limitTypingWpm", value: saved.usage?.typingWpm },
  ]);
  return (
    fields
      .filter(({ id, value }) => {
        // A field mid-edit was sent as saved: nothing was adjusted.
        if (held.has($(id))) return false;
        // Every control is in the snapshot.
        const typed = /** @type {{ value: string }} */ (sent.get($(id))).value.trim();
        return typed !== "" && Number(typed) !== value;
      })
      // Values as typed into the fields: no digit grouping.
      .map(({ id, labelKey, value }) => i18n.t(labelKey, { value: String(value), min: $(id).min, max: $(id).max }))
  );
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
/** @type {ReturnType<typeof setTimeout> | null} */
let saveTimer = null;
// The form as last sent to main (formSignature), so the same state is never
// sent twice and a failed save isn't retried until something changes.
/** @type {string | null} */
let lastSent = null;
// Whether the save that set lastSent stored less than it was sent (see
// saveSettings): the form then isn't what disk holds.
let lastSaveHeld = false;

// What a save would send: the settings plus the saved keys it would remove.
function formState() {
  return JSON.stringify({ settings: collect(), clearKeys: clearedKeys() });
}
// The same, or null while the form isn't populated yet.
function formSignature() {
  try {
    return formState();
  } catch {
    return null;
  }
}

// Whether the form is what was last sent: nothing waits to apply.
export const formSent = () => formSignature() === lastSent;

// The form as it was last loaded or saved, for the wizard hand-off: the edits
// held only in `current` (the hotkeys) that a reload must carry over
// (navigateSettings). The controls' side of it is formBaseline.
/** @type {IpcSettings | null} */
export let cleanSettings = null;
// The form now matches disk: after the first load, a save that stored all of
// it, or a change main saved into a form that had nothing pending.
export function markClean() {
  if (!current) return;
  lastSent = formSignature();
  lastSaveHeld = false;
  cleanSettings = collect();
  setFormBaseline(formSnapshot());
  reportPending();
}

// The form matched what was last sent and main saved a change under it (a
// broadcast, a removed model's fallback, the prompt offer): it now matches
// disk, unless the last save held part of it back or a field still holds an
// edit not sent yet. Then only the merged values count as sent, and the form
// stays unclean, so the wizard hand-off still carries those edits.
export function keepSent() {
  if (lastSaveHeld || editWithheld()) lastSent = formSignature();
  else markClean();
}

// The timer that clears a passing message ("Saved"); errors stay until the
// next save settles them.
/** @type {ReturnType<typeof setTimeout> | undefined} */
let saveStatusTimer;
/** @type {{ text: string, kind: "" | "ok" | "err", retry: boolean }} */
let saveStatus = { text: "", kind: "", retry: false };
// The header line's message: every writer goes through here, so the line can
// be redrawn from it (renderSaveLine) without losing what it said.
/** @param {string} text @param {"" | "ok" | "err"} [kind] @param {{ retry?: boolean }} [options] */
export function setSaveStatus(text, kind = "", { retry = false } = {}) {
  clearTimeout(saveStatusTimer);
  saveStatus = { text, kind, retry };
  renderSaveLine();
  if (kind === "ok") {
    saveStatusTimer = setTimeout(() => {
      if (saveStatus.text !== text) return;
      saveStatus = { text: "", kind: "", retry: false };
      renderSaveLine();
    }, 4000);
  }
}

// The header line: the last save's outcome, except that while a snippet
// draft is open (not yet added) it says the draft isn't saved, unless a save
// failed, which still shows with its Retry.
export function renderSaveLine() {
  const line = $("save-status");
  const draft = saveStatus.kind !== "err" && snippetEditorDirty();
  const text = draft ? i18n.t("settings.snippetDraftUnsaved") : saveStatus.text;
  const kind = draft ? "draft" : saveStatus.kind;
  // Retry is offered only beside the refusal it retries.
  $("save-retry").hidden = draft || !saveStatus.retry;
  line.textContent = text;
  // One line in the header; a longer reason is still there in full on hover
  // and to a screen reader.
  line.title = text;
  line.className = `status save-line${kind ? ` ${kind}` : ""}`;
}
i18n.onChange(renderSaveLine);

// A change not yet sent (waiting on its pause, or queued behind a save), or
// a save in flight. Main holds a quit or an update install while this is
// true and asks the page to send it first (settings:close-request).
function changePending() {
  return (
    Boolean(saveTimer) ||
    snippetEditorDirty() ||
    saving ||
    saveQueued ||
    (formReady && (formSignature() !== lastSent || editWithheld()))
  );
}
// Sent only when it changes.
let reportedPending = false;
function reportPending() {
  const pending = changePending();
  if (pending === reportedPending) return;
  reportedPending = pending;
  earheart.send("settings:dirty", pending);
}

/** @param {number} delay */
function scheduleSave(delay) {
  // clearTimeout(null) is a no-op, as when no save is waiting.
  clearTimeout(saveTimer ?? undefined);
  saveTimer = setTimeout(requestSave, delay);
  reportPending();
}

function requestSave() {
  clearTimeout(saveTimer ?? undefined);
  saveTimer = null;
  if (!formReady) return reportPending();
  if (saving) {
    saveQueued = true;
    return;
  }
  const signature = formSignature();
  if (signature === null || signature === lastSent) return reportPending();
  saving = true;
  reportPending();
  saveSettings().finally(() => {
    saving = false;
    if (saveQueued) {
      saveQueued = false;
      requestSave();
    } else reportPending();
  });
}

// Send the form again though it hasn't changed since it was last sent: a held
// model whose download landed switches in this way (the form already names it).
export function applyAgain() {
  lastSent = null;
  requestSave();
}

// A refused save isn't retried until the form changes; the header's Retry
// sends it again as it is.
$("save-retry").addEventListener("click", applyAgain);

// Whether a save is in flight or queued behind one.
export const saveInFlight = () => saving || saveQueued;
// A change waiting behind the save in flight.
export const saveQueuedBehind = () => saving && saveQueued;

// Send whatever is pending now and resolve once no save is in flight: before
// the wizard takes over, and when main holds a quit or an install.
export async function flushSaves() {
  finishEdits();
  const settle = async () => {
    if (saveTimer || (formReady && formSignature() !== lastSent)) requestSave();
    while (saving || saveQueued) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  await settle();
  // An open snippet draft, once no save in flight can replace the list under
  // it: a complete one goes with one more save, an incomplete one is dropped.
  if (foldSnippetDraft()) await settle();
  else reportPending();
}

// Run fn once no save is in flight: a save replaces `current` wholesale, so
// an edit to it (the snippet list) waits rather than being lost or refused.
/** @param {() => void} fn */
export function whenSaved(fn) {
  if (!saving) return fn();
  setTimeout(() => whenSaved(fn), 25);
}

// Something on the form may have changed without an event of its own (a
// model list refreshed, a value merged from another window): apply it.
export function formChanged() {
  // A held model whose download has since landed (its row's Retry or
  // Download) switches in now, though the form itself didn't move.
  const landed = [...failedSwitches].some((key) => {
    const [kind, ...id] = key.split(":");
    // Keys are modelDownloadKey(kind, id), and switches are only for the built-in kinds.
    return modelStatus?.[/** @type {ModelKind} */ (kind)]?.find((m) => m.id === id.join(":"))?.installed;
  });
  if (landed) lastSent = null;
  if (formReady && formSignature() !== lastSent) scheduleSave(SAVE_DELAY_MS);
}

const isTyping = (/** @type {EventTarget | null} */ el) =>
  el instanceof Element &&
  el.matches("textarea, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=search])");

// Many edits (hotkey capture, Reset, "Start from preset") set values directly
// and fire no input event, so after any interaction compare the form itself.
// Capture phase plus a task: runs after the control's own handler.
for (const type of ["input", "change", "click", "keyup"]) {
  document.addEventListener(
    type,
    (event) =>
      setTimeout(() => {
        if (!formReady) return;
        // Nothing to send, though an edit still open may be pending.
        if (formSignature() === lastSent) return reportPending();
        const typing = type !== "change" && isTyping(event.target);
        scheduleSave(typing ? TYPING_DELAY_MS : SAVE_DELAY_MS);
      }),
    true
  );
}
// Leaving a text field applies what it holds now rather than after the pause.
document.addEventListener(
  "focusout",
  (event) => {
    // A field whose edit applies once it ends (`editing`) applies now.
    const tracked = event.target instanceof HTMLInputElement && editTracked.has(event.target);
    if ((saveTimer || tracked) && isTyping(event.target)) requestSave();
  },
  true
);
// Enter ends an edit in place (trackEdits): apply it now.
document.addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement) || !editTracked.has(event.target)) return;
    setTimeout(() => {
      if (formReady && formSignature() !== lastSent) scheduleSave(SAVE_DELAY_MS);
    });
  },
  true
);
// Closing the window with a change not yet sent sends it now (sendBeforeClosing).
window.addEventListener("beforeunload", () => {
  clearTimeout(saveTimer ?? undefined);
  saveTimer = null;
  if (saving) saveQueued = false;
  sendBeforeClosing();
});

// Main holds a quit or an update install while a change is pending: send it,
// wait for the answer, then say nothing is pending, and main closes the
// window and goes on. There is nothing to ask: every change applies anyway.
// A page that doesn't get there in time is closed without it
// (main/windows.js SETTINGS_ANSWER_MS).
earheart.on("settings:close-request", async () => {
  await flushSaves();
  reportedPending = false;
  earheart.send("settings:dirty", false);
});

// Start (or join) one model's download, through the same row state a
// Download click uses, and resolve with its outcome.
/**
 * @param {import("./settings/models.js").ModelKind} kind
 * @param {string} modelId
 * @returns {Promise<IpcDownloadResult>}
 */
async function saveDownload(kind, modelId) {
  const key = modelDownloadKey(kind, modelId);
  if (!modelDownloads.has(key)) modelDownloads.set(key, { fraction: 0, message: i18n.t("rt.downloadingEllipsis") });
  renderManage(kind);
  try {
    // join: a transfer already running (a Download click, the wizard) is
    // awaited, not started twice.
    return await earheart.invoke("models:download", { kind, modelId, join: true });
  } catch (err) {
    finishModelDownload({ kind, modelId, ok: false, error: i18n.errorText(err) });
    return { ok: false, error: i18n.errorText(err) };
  }
}

/** @typedef {{ kind: import("./settings/models.js").ModelKind, modelId: string, label: string }} MissingModel */

// "A and B": the model labels a status line names.
const joinLabels = (/** @type {MissingModel[]} */ models) =>
  models.length > 1
    ? i18n.t("rt.listTwo", { first: models[0].label, second: models[1].label })
    : models[0]?.label || "";

// A chosen built-in model that isn't downloaded yet: download it, then apply
// the form again, which now switches to it. One transfer per model.
const switchDownloads = new Set();
// Switch downloads that failed or were cancelled: not restarted by an
// unrelated change. Choosing the model again, or its row's Retry, does.
const failedSwitches = new Set();
// That includes a Download click that failed, or was cancelled, before the
// save of the choice itself got here.
earheart.on("models:done", ({ kind, modelId, ok }) => {
  // Main only downloads the two built-in kinds.
  const select = $(`${/** @type {import("./settings/models.js").ModelKind} */ (kind)}-builtin-model`);
  if (!ok && select.value === modelId) failedSwitches.add(modelDownloadKey(kind, modelId));
});
/** @param {MissingModel} model */
function downloadThenSwitch({ kind, modelId, label }) {
  const key = modelDownloadKey(kind, modelId);
  if (switchDownloads.has(key)) return;
  switchDownloads.add(key);
  saveDownload(kind, modelId).then((result) => {
    switchDownloads.delete(key);
    if (result?.ok) applyAgain();
    else {
      // The chosen model stays selected, its row showing the failure and a
      // Retry; later saves keep holding it back without starting again.
      failedSwitches.add(key);
      setSaveStatus(
        result?.cancelled
          ? i18n.t("rt.switchCancelled", { label })
          : result?.error
            ? i18n.t("rt.switchFailedError", { label, error: result.error })
            : i18n.t("rt.switchFailed", { label }),
        "err"
      );
    }
  });
}

// Built-in models the settings would run that aren't downloaded. Asked
// fresh, since another window may have downloaded or removed one.
// Only a model this change starts to use counts: one the saved settings
// already run (a download deferred from the wizard) waits for its own
// Download button rather than starting with an unrelated toggle.
// A save runs only once the form loaded, after models:status (bootSettings).
/**
 * @param {IpcSettings} next
 * @returns {Promise<MissingModel[]>}
 */
async function missingModels(next) {
  const savedUses = new Set(ModelSave.used(current).map(([kind, id]) => `${kind}:${id}`));
  /** @type {(list: MissingModel[]) => MissingModel[]} */
  const fresh = (list) => list.filter((m) => !savedUses.has(`${m.kind}:${m.modelId}`));
  if (
    !fresh(ModelSave.missing(next, /** @type {import("./settings/state.js").ModelStatusReply} */ (modelStatus))).length
  )
    return [];
  // Without fresh status nothing can tell what is missing: apply nothing.
  if (!(await refreshModels())) throw i18n.refusal(i18n.t("rt.modelStatusUnavailable"));
  return fresh(ModelSave.missing(next, /** @type {import("./settings/state.js").ModelStatusReply} */ (modelStatus)));
}

// One field's own error line, under the text that caused it.
/**
 * @param {string} id
 * @param {string} message "" clears it
 */
function showFieldError(id, message) {
  const line = $(id);
  line.textContent = message || "";
  line.hidden = !message;
}

// Lists that don't parse go to main as their last good value. Returns the
// names held back and each field's reason.
/** @param {IpcSettings} next */
function holdUnparsedLists(next) {
  const held = [];
  let aliasError = "";
  try {
    parseAliases($("cleanup-aliases").value);
  } catch (err) {
    aliasError = /** @type {Error} */ (err).message;
  }
  const dictionaryError = dictionaryProblem(vocabularyTerms($("cleanup-dictionary").value.split("\n"))) || "";
  if (aliasError) {
    next.cleanup.aliases = current.cleanup.aliases;
    held.push(i18n.t("settings.alwaysReplace"));
  }
  if (dictionaryError) {
    next.cleanup.dictionary = current.cleanup.dictionary;
    held.push(i18n.t("settings.dictionary"));
  }
  return { held, aliasError, dictionaryError };
}

// Models still to download go to main as the model in use.
/**
 * @param {IpcSettings} next
 * @param {MissingModel[]} missing
 */
function holdMissingModels(next, missing) {
  for (const model of missing) {
    next[model.kind].builtin = { ...next[model.kind].builtin, model: current[model.kind].builtin.model };
  }
}

// The window is going away with a change not yet sent (still waiting on its
// pause, or queued behind a save in flight): send it now, without waiting for
// the answer. Main handles saves in the order they arrive, so this one lands
// after any save already in flight.
function sendBeforeClosing() {
  if (!formReady) return;
  // A field still being edited goes as typed. Not blurred: that would start
  // a save of its own beside this one.
  editing.clear();
  // A complete snippet draft goes with it; an incomplete one is dropped.
  foldSnippetDraft();
  const signature = formSignature();
  if (signature === null || signature === lastSent) return;
  const next = collect();
  holdUnparsedLists(next);
  try {
    const savedUses = new Set(ModelSave.used(current).map(([kind, id]) => `${kind}:${id}`));
    holdMissingModels(
      next,
      // Only once the form loaded (formReady, checked above), after models:status.
      ModelSave.missing(next, /** @type {import("./settings/state.js").ModelStatusReply} */ (modelStatus)).filter(
        (m) => !savedUses.has(`${m.kind}:${m.modelId}`)
      )
    );
  } catch {
    return; // an unknown model: nothing safe to send
  }
  lastSent = signature;
  earheart.invoke("settings:save", { settings: next, baseline, clearKeys: clearedKeys() }).catch(() => {});
}

async function saveSettings() {
  // The form as it stands, and what of it main gets: a list that doesn't
  // parse, or a model still to download, goes as the last good value.
  const sentSignature = formSignature();
  let next = collect();
  const clearKeys = clearedKeys();
  const { held, aliasError, dictionaryError } = holdUnparsedLists(next);
  showFieldError("cleanup-aliases-error", aliasError && i18n.t("rt.notAppliedMessage", { message: aliasError }));
  showFieldError(
    "cleanup-dictionary-error",
    dictionaryError && i18n.t("rt.notAppliedMessage", { message: dictionaryError })
  );
  /** @type {MissingModel[]} */
  let downloads = [];
  try {
    downloads = await missingModels(next);
  } catch (err) {
    setSaveStatus(i18n.t("rt.notSavedMessage", { message: i18n.errorText(err) }), "err", { retry: true });
    lastSent = sentSignature;
    lastSaveHeld = true;
    return;
  }
  holdMissingModels(next, downloads);
  // A failed switch is forgotten once its model is no longer the one chosen,
  // so choosing it again starts a fresh attempt.
  const heldKeys = new Set(downloads.map((m) => modelDownloadKey(m.kind, m.modelId)));
  for (const key of failedSwitches) if (!heldKeys.has(key)) failedSwitches.delete(key);
  /** @type {MissingModel[]} */
  let starting = [];
  setSaveStatus(i18n.t("rt.saving"));
  // settings:save answers IpcCommitResponse, or IpcFailure (a refusal): read
  // as either until the check below throws on the failure.
  /** @type {Partial<IpcCommitResponse> & { error?: string }} */
  let result;
  try {
    // The controls stay live during the round-trip: remember what was sent,
    // so an edit made meanwhile is applied next rather than overwritten.
    const sent = formSnapshot();
    // Fields mid-edit: sent as saved, so their text isn't what was sent.
    const heldAtSend = new Set(editing);
    // The same save broadcasts before replying. Protect later edits in both
    // paths while still letting broadcasts advance the saved baseline.
    pendingSaveSnapshot = sent;
    // Captures made after the form was collected landed on the old
    // `current`: they go out with this save.
    next = withEdits(next, unsavedEdits(next, current));
    setCurrent(next);
    // Captures made while waiting write to `current` (which is `next`): what
    // was sent, to tell them apart when the answer comes.
    const sentSettings = structuredClone(next);
    result = await earheart.invoke("settings:save", { settings: current, baseline, clearKeys });
    // A refused or malformed reply ({ ok: false, error }) saved nothing.
    if (!result?.settings) throw i18n.refusal(result?.error || i18n.t("rt.noReply"));
    // Only now: a download can fail or be cancelled while main saves.
    starting = downloads.filter((m) => !failedSwitches.has(modelDownloadKey(m.kind, m.modelId)));
    // Captures made while waiting are kept over main's answer and applied by
    // the next save.
    const capturedMeanwhile = unsavedEdits(sentSettings, current);
    // A field whose edit this save held back and that ended while waiting
    // (left, Enter): its value is an edit to send next, though the control
    // itself didn't change.
    const editEndedMeanwhile = [...heldAtSend].some((el) => !editing.has(el));
    lastSent = sentSignature;
    lastSaveHeld = held.length > 0 || downloads.length > 0 || hotkeyFailures(result).some((slot) => slot.core);
    const returned = formSnapshot();
    // `el` is a form control (one of the snapshot's keys).
    /** @type {(el: Element) => boolean} */
    const unchanged = (el) =>
      JSON.stringify(returned.get(/** @type {FormField} */ (el))) ===
      JSON.stringify(sent.get(/** @type {FormField} */ (el)));
    // A control main's answer may rewrite: unchanged while waiting, and not
    // one being edited, or whose edit this save held back.
    /** @type {(el: HTMLInputElement) => boolean} */
    const settled = (el) => unchanged(el) && !editing.has(el) && !heldAtSend.has(el);
    setCurrent(withEdits(result.settings, capturedMeanwhile));
    setBaseline(sharedBaseline(current));
    ownSaveEcho = echoKey({
      dictionary: current.cleanup?.dictionary || [],
      aliases: current.cleanup?.aliases || [],
      snippets: current.snippets || [],
      output: current.output,
      updates: current.updates,
    });
    // A typed key is in main now: empty its field so the key leaves this
    // window, and show the new status. Only a key (or a removal) this save
    // carried, and only if the field wasn't edited meanwhile: a key still
    // being typed was held back and stays as typed.
    if (result.keys) adoptKeys(result);
    if (result.keyStorage) setKeyStorage(result.keyStorage);
    resetKeyFields(
      KEY_SECTIONS.filter(
        (section) =>
          (sentSettings[section]?.apiKey || clearKeys.includes(section)) &&
          settled($(`${section}-key`)) &&
          unchanged($(`${section}-key-clear`))
      )
    );
    renderSnippets();
    // Main may have kept its own value for a shared field (a tray change this
    // form hadn't seen yet), so show what was actually saved unless the user
    // edited that control while waiting. Treat the output radios as one field.
    if ([...document.querySelectorAll('input[name="output-mode"]')].every(unchanged)) {
      showOutputMode(current.output);
    }
    if (unchanged($("updates-remind"))) $("updates-remind").checked = current.updates.remind !== false;
    const adjusted = limitAdjustments(current, sent, heldAtSend);
    if (settled($("max-seconds"))) $("max-seconds").value = current.audio.maxRecordingSeconds;
    if (unchanged($("duck-other-audio"))) $("duck-other-audio").checked = current.audio.duckOtherAudio === true;
    // Each control on its own: one the user touched while saving keeps their value.
    if (unchanged($("mic-mode"))) $("mic-mode").value = current.audio.micMode === "auto" ? "auto" : "manual";
    if (unchanged($("mic-bluetooth"))) $("mic-bluetooth").checked = current.audio.micIncludeBluetooth !== false;
    if (unchanged($("mic-virtual"))) $("mic-virtual").checked = current.audio.micIncludeVirtual !== false;
    renderMicPolicy();
    if (settled($("duck-level"))) $("duck-level").value = current.audio.duckLevelPercent;
    if (unchanged($("record-sounds"))) $("record-sounds").checked = current.audio.recordSounds === true;
    if (settled($("record-sound-volume"))) $("record-sound-volume").value = current.audio.recordSoundVolumePercent;
    refreshDuckStatus();
    if (settled($("idle-unload"))) $("idle-unload").value = current.engines.idleUnloadMinutes;
    if (settled($("recordings-days"))) $("recordings-days").value = current.recordings.maxAgeDays;
    if (settled($("recordings-mb"))) $("recordings-mb").value = current.recordings.maxMegabytes;
    if (settled($("typing-wpm"))) $("typing-wpm").value = current.usage.typingWpm;
    // Main turns "keep" back off without secure storage: show what was saved.
    $("recordings-keep").checked = current.recordings.keep === true;
    renderRecordingsStatus();
    // Every hotkey slot, the voice command one included (L1). Older mains
    // don't report some slots; those count as fine.
    const hotkeyStatus = Object.fromEntries(HOTKEY_SLOTS.map(({ key }) => [key, result[key]]));
    const failures = hotkeyFailures(result);
    renderHotkeyStatus(hotkeyStatus);
    // Nothing edited while waiting: the fields main rewrote (the clamped
    // limits, the emptied key fields) are part of the form now, not edits.
    if (!capturedMeanwhile.length && !editEndedMeanwhile && [...returned.keys()].every(unchanged)) {
      // All of it stored as sent: the form matches disk. Otherwise (a
      // failed hotkey, a held list or model) the attempt stays on screen as
      // an edit the wizard hand-off carries over.
      if (!lastSaveHeld && !editWithheld()) markClean();
      else {
        lastSent = formSignature();
      }
    }
    // Whole sentences per case: a translated "Saved" is never spliced into
    // another message.
    if (failures.length) {
      // Main kept the working hotkey; the row says why, and the field keeps
      // the attempted combination so it can be corrected in place.
      setSaveStatus(hotkeySaveMessage(failures, i18n.t), "err");
    } else if (starting.length) {
      setSaveStatus(i18n.t("rt.switchDownloading", { labels: joinLabels(starting) }));
    } else if (downloads.length) {
      // Held back after a failed download: in use once its row's download lands.
      setSaveStatus(i18n.t("rt.switchHeld", { labels: joinLabels(downloads) }));
    } else if (held.length) {
      setSaveStatus(
        i18n.t("rt.savedExcept", {
          fields: held.length > 1 ? i18n.t("rt.listTwo", { first: held[0], second: held[1] }) : held[0],
        }),
        "err"
      );
    } else {
      setSaveStatus(
        adjusted.length ? i18n.t("rt.savedAdjusted", { adjustments: adjusted.join("; ") }) : i18n.t("rt.saved"),
        "ok"
      );
    }
  } catch (err) {
    // A rejected save: nothing changed on disk. Keep what was sent as the
    // last attempt, so it isn't retried until the form changes again.
    lastSent = sentSignature;
    lastSaveHeld = true;
    setSaveStatus(i18n.t("rt.couldNotSaveMessage", { message: i18n.errorText(err) }), "err", { retry: true });
    return;
  } finally {
    pendingSaveSnapshot = null;
  }
  for (const model of starting) downloadThenSwitch(model);
}

/* ---------- boot ---------- */

// Last, so every section module above has wired its controls first.
bootSettings();
