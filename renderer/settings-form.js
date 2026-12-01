// Pure helpers for the Settings form's unsaved-edit tracking and its Save
// result (epic #427 M1, M2, L1). Loaded as a classic script before
// settings.js, like settings-sync.js; exported for the unit tests.

// Every hotkey a save registers, and the i18n key of its name in the Save
// status. `core` ones are registered before the save is written: one that
// fails is not saved (disk keeps the working value, the form keeps the
// attempt). The voice command hotkey is bound after the save lands and stays
// saved when it fails (main/ipc/settings.js).
const HOTKEY_SLOTS = [
  { key: "hotkey", label: "rt.hotkeySlotRecord", core: true },
  { key: "pauseHotkey", label: "rt.hotkeySlotPause", core: true },
  { key: "discardHotkey", label: "rt.hotkeySlotDiscard", core: true },
  { key: "correctHotkey", label: "rt.hotkeySlotCorrect", core: true },
  { key: "paletteHotkey", label: "rt.hotkeySlotPalette", core: true },
  { key: "commandsHotkey", label: "rt.hotkeySlotCommands", core: false },
];

// The slots a settings:save result reports as failed. A slot with no result
// (an older main) counts as fine.
function hotkeyFailures(result) {
  return HOTKEY_SLOTS.filter((slot) => result?.[slot.key]?.ok === false);
}

// The Save status for failed hotkeys. More than one slot failing is usually
// one coupled rollback; blaming a single field would be wrong.
function hotkeySaveMessage(failures, t) {
  if (failures.length > 1) return t("rt.savedHotkeysNotChanged");
  return t("rt.savedHotkeyNotRegistered", { field: t(failures[0].label) });
}

// The edits Settings keeps only in `current`, with no form control holding
// the value (a hotkey field shows a display string, not the accelerator).
// Snippets live there too but merge by id (SnippetsLib.mergeSnippets).
const CURRENT_ONLY_PATHS = [
  ["hotkey"],
  ["pauseHotkey"],
  ["discardHotkey"],
  ["correctHotkey"],
  ["paletteHotkey"],
  ["commands", "hotkey"],
];

const valueAt = (obj, path) => path.reduce((value, key) => (value == null ? undefined : value[key]), obj);
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// [path, value] for each path whose value in `edited` differs from `clean`
// (the form as last loaded or saved): the unsaved edits to carry over.
function unsavedEdits(clean, edited, paths = CURRENT_ONLY_PATHS) {
  return paths
    .filter((path) => !sameValue(valueAt(clean, path), valueAt(edited, path)))
    .map((path) => [path, valueAt(edited, path)]);
}

// `settings` with each [path, value] written in, copying along the way.
function withEdits(settings, edits) {
  const write = (obj, path, value) => ({
    ...obj,
    [path[0]]: path.length === 1 ? value : write(obj?.[path[0]] || {}, path.slice(1), value),
  });
  return edits.reduce((out, [path, value]) => write(out, path, value), settings);
}

// What counts toward "unsaved": the settings without the fields only main
// writes (withMainOwned in main/ipc/settings.js, and the prompt-offer answer
// main saves on the spot). The form carries those along from `current`, but
// main always keeps its own, so a change there (a dragged overlay, an added
// model, the updater's bookkeeping) is never an edit to save.
function editableSettings(settings) {
  if (!settings || typeof settings !== "object") return settings;
  const { overlay, customModels, ...rest } = settings;
  if (rest.updates) {
    const { skippedVersion, lastSeenVersion, ...updates } = rest.updates;
    rest.updates = updates;
  }
  if (rest.cleanup) {
    const { promptOfferDecided, ...cleanup } = rest.cleanup;
    rest.cleanup = cleanup;
  }
  return rest;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    HOTKEY_SLOTS,
    hotkeyFailures,
    hotkeySaveMessage,
    CURRENT_ONLY_PATHS,
    unsavedEdits,
    withEdits,
    editableSettings,
  };
}
