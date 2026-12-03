// Pure helpers for the Settings form's unsaved-edit tracking and its Save
// result (epic #427 M1, M2, L1). An ES module settings.js and
// settings/system.js import; the unit tests import it too.

// Every hotkey a save registers, and the i18n key of its name in the Save
// status. `core` ones are registered before the save is written: one that
// fails is not saved (disk keeps the working value, the form keeps the
// attempt). The voice command hotkey is bound after the save lands and stays
// saved when it fails (main/ipc/settings.js).
/** @typedef {"hotkey" | "pauseHotkey" | "discardHotkey" | "correctHotkey" | "paletteHotkey" | "commandsHotkey"} HotkeySlotKey */
/** @typedef {{ key: HotkeySlotKey, label: string, core: boolean }} HotkeySlot */
/** @type {HotkeySlot[]} */
export const HOTKEY_SLOTS = [
  { key: "hotkey", label: "rt.hotkeySlotRecord", core: true },
  { key: "pauseHotkey", label: "rt.hotkeySlotPause", core: true },
  { key: "discardHotkey", label: "rt.hotkeySlotDiscard", core: true },
  { key: "correctHotkey", label: "rt.hotkeySlotCorrect", core: true },
  { key: "paletteHotkey", label: "rt.hotkeySlotPalette", core: true },
  { key: "commandsHotkey", label: "rt.hotkeySlotCommands", core: false },
];

// The slots a settings:save result reports as failed. A slot with no result
// (an older main) counts as fine.
/** @param {Partial<Pick<IpcCommitResponse, HotkeySlotKey>> | null | undefined} result */
export function hotkeyFailures(result) {
  return HOTKEY_SLOTS.filter((slot) => result?.[slot.key]?.ok === false);
}

// The Save status for failed hotkeys. More than one slot failing is usually
// one coupled rollback; blaming a single field would be wrong.
/**
 * @param {HotkeySlot[]} failures
 * @param {(key: string, params?: Record<string, unknown>) => string} t
 */
export function hotkeySaveMessage(failures, t) {
  if (failures.length > 1) return t("rt.savedHotkeysNotChanged");
  return t("rt.savedHotkeyNotRegistered", { field: t(failures[0].label) });
}

// The edits Settings keeps only in `current`, with no form control holding
// the value (a hotkey field shows a display string, not the accelerator).
// Snippets live there too but merge by id (SnippetsLib.mergeSnippets).
export const CURRENT_ONLY_PATHS = [
  ["hotkey"],
  ["pauseHotkey"],
  ["discardHotkey"],
  ["correctHotkey"],
  ["paletteHotkey"],
  ["commands", "hotkey"],
];

/** @type {(obj: IpcSettings, path: string[]) => IpcSettingsValue} */
const valueAt = (obj, path) => path.reduce((value, key) => (value == null ? undefined : value[key]), obj);
/** @type {(a: unknown, b: unknown) => boolean} */
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// [path, value] for each path whose value in `edited` differs from `clean`
// (the form as last loaded or saved): the unsaved edits to carry over.
/**
 * @param {IpcSettings} clean
 * @param {IpcSettings} edited
 * @param {string[][]} [paths]
 * @returns {SettingsEdit[]}
 */
export function unsavedEdits(clean, edited, paths = CURRENT_ONLY_PATHS) {
  return paths
    .filter((path) => !sameValue(valueAt(clean, path), valueAt(edited, path)))
    .map((path) => [path, valueAt(edited, path)]);
}

/** One unsaved edit: the settings path and the value there.
 * @typedef {[path: string[], value: IpcSettingsValue]} SettingsEdit */

// `settings` with each [path, value] written in, copying along the way.
/**
 * @param {IpcSettings} settings
 * @param {SettingsEdit[]} edits
 * @returns {IpcSettings}
 */
export function withEdits(settings, edits) {
  /** @type {(obj: IpcSettings, path: string[], value: IpcSettingsValue) => IpcSettings} */
  const write = (obj, path, value) => ({
    ...obj,
    [path[0]]: path.length === 1 ? value : write(obj?.[path[0]] || {}, path.slice(1), value),
  });
  return edits.reduce((out, [path, value]) => write(out, path, value), settings);
}
