// Settings: the page state its section modules share (epic #427 M6).
//
// Every binding here is read by more than one section module. ES module
// imports are read-only, so each one is written only through its setter:
// grep `setCurrent(` to find who replaces the settings being edited. Property
// writes (current.hotkey = …) need no setter; they change the shared object.
// Everything else a section keeps is private to its own module.
//
// A leaf: it imports nothing, so no import cycle can reach a binding here
// before it is initialized.

/** models:status: each kind's models, as main lists them.
 * @typedef {IpcReplyOf<"models:status">} ModelStatusReply */
/** A control the form reads (formSnapshot in system.js).
 * @typedef {HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement} FormField */
/** Each control's value, and `checked` for an <input> (undefined for the others).
 * @typedef {Map<FormField, { value: string, checked: boolean | undefined }>} FormSnapshot */

// Typed without null: bootSettings sets it from settings:get before any section
// handler can run, so every reader sees a loaded object.
/** The settings object being edited.
 * @type {IpcSettings} */
export let current = /** @type {any} */ (null);
/** @param {IpcSettings} value */
export function setCurrent(value) {
  current = value;
}

/** The shared fields as this window last saw them from main; sent with every
 * save (sharedBaseline in settings-sync.js). */
// Typed without null for the same reason as `current`.
/** @type {IpcSettings} */
export let baseline = /** @type {any} */ (null);
/** @param {IpcSettings} value */
export function setBaseline(value) {
  baseline = value;
}

// Typed without null for the same reason as `current`.
/** @type {IpcSettings} */
export let defaults = /** @type {any} */ (null);
/** @param {IpcSettings} value */
export function setDefaults(value) {
  defaults = value;
}

export let platform = "linux";
/** @param {string} value */
export function setPlatform(value) {
  platform = value;
}

/** { stt: [...], cleanup: [...] } from the main process; null until loaded.
 * @type {ModelStatusReply | null} */
export let modelStatus = null;
/** @param {ModelStatusReply} value */
export function setModelStatus(value) {
  modelStatus = value;
}

/** How main stores API keys (settings:get keyStorage).
 * @type {IpcKeyStorage | null} */
export let keyStorage = null;
/** @param {IpcKeyStorage | null} value */
export function setKeyStorage(value) {
  keyStorage = value;
}

/** Section → whether main holds an API key for it (settings:get keys). The key
 * itself never reaches this window: its field stays empty unless the user
 * types a new key, and an empty field saves as "keep the saved key".
 * @type {IpcKeyFlags} */
export let keys = {};
/** @param {IpcKeyFlags} value */
export function setKeys(value) {
  keys = value;
}

/** [{ id, label, hint }]: destination formatting styles.
 * @type {IpcSettingsSnapshot["formattingStyles"]} */
export let formattingStyles = [];
/** @param {IpcSettingsSnapshot["formattingStyles"]} value */
export function setFormattingStyles(value) {
  formattingStyles = value;
}

/** [{ id, label, hint }]: the cleanup style slider stops.
 * @type {IpcSettingsSnapshot["cleanupStyles"]} */
export let cleanupStyles = [];
/** @param {IpcSettingsSnapshot["cleanupStyles"]} value */
export function setCleanupStyles(value) {
  cleanupStyles = value;
}

/** A new default cleanup prompt this user hasn't decided on (settings:get).
 * @type {IpcSettingsSnapshot["promptOffer"]} */
export let promptOffer = null;
/** @param {IpcSettingsSnapshot["promptOffer"]} value */
export function setPromptOffer(value) {
  promptOffer = value;
}

/** The settings as last saved, for the setup banner: committed values only,
 * never the form's unsaved edits. Null until the first load.
 * @type {IpcSettings | null} */
export let savedSetup = null;
/** @param {IpcSettings} value */
export function setSavedSetup(value) {
  savedSetup = value;
}

/** Each control's { value, checked } as the form was last loaded or saved.
 * @type {FormSnapshot} */
export let formBaseline = new Map();
/** @param {FormSnapshot} value */
export function setFormBaseline(value) {
  formBaseline = value;
}

/** True once the first load filled the form (the smokes wait on it too). */
export let formReady = false;
/** @param {boolean} value */
export function setFormReady(value) {
  formReady = value;
}

/** Bumped by every jump in the section index, so a slower jump that started
 * earlier can tell it was overtaken. */
export let settingsNavigation = 0;
export function nextNavigation() {
  return ++settingsNavigation;
}
