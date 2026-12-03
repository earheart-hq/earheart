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

// Typed without null: init.js sets it from settings:get before any section
// handler can run, so every reader sees a loaded object.
/** The settings object being edited.
 * @type {IpcSettings} */
export let current = /** @type {any} */ (null);
export function setCurrent(value) {
  current = value;
}

/** The shared fields as this window last saw them from main; sent with every
 * save (sharedBaseline in settings-sync.js). */
// Typed without null for the same reason as `current`.
/** @type {IpcSettings} */
export let baseline = /** @type {any} */ (null);
export function setBaseline(value) {
  baseline = value;
}

// Typed without null for the same reason as `current`.
/** @type {IpcSettings} */
export let defaults = /** @type {any} */ (null);
export function setDefaults(value) {
  defaults = value;
}

export let platform = "linux";
export function setPlatform(value) {
  platform = value;
}

/** { stt: [...], cleanup: [...] } from the main process. */
export let modelStatus = null;
export function setModelStatus(value) {
  modelStatus = value;
}

/** How main stores API keys (settings:get keyStorage). */
export let keyStorage = null;
export function setKeyStorage(value) {
  keyStorage = value;
}

/** Section → whether main holds an API key for it (settings:get keys). The key
 * itself never reaches this window: its field stays empty unless the user
 * types a new key, and an empty field saves as "keep the saved key". */
export let keys = {};
export function setKeys(value) {
  keys = value;
}

/** [{ id, label, hint }]: destination formatting styles. */
export let formattingStyles = [];
export function setFormattingStyles(value) {
  formattingStyles = value;
}

/** [{ id, label, hint }]: the cleanup style slider stops. */
export let cleanupStyles = [];
export function setCleanupStyles(value) {
  cleanupStyles = value;
}

/** A new default cleanup prompt this user hasn't decided on (settings:get). */
export let promptOffer = null;
export function setPromptOffer(value) {
  promptOffer = value;
}

/** The settings as last saved, for the setup banner: committed values only,
 * never the form's unsaved edits. */
export let savedSetup = null;
export function setSavedSetup(value) {
  savedSetup = value;
}

/** Each control's { value, checked } as the form was last loaded or saved. */
export let formBaseline = new Map();
export function setFormBaseline(value) {
  formBaseline = value;
}

/** True once the first load filled the form (the smokes wait on it too). */
export let formReady = false;
export function setFormReady(value) {
  formReady = value;
}

/** Bumped by every jump in the section index, so a slower jump that started
 * earlier can tell it was overtaken. */
export let settingsNavigation = 0;
export function nextNavigation() {
  return ++settingsNavigation;
}
