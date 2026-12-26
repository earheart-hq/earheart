// Form controls Settings and the wizard both read and draw the same way
// (epic #427 M7): number fields, the output-mode radios, the cleanup style
// slider and the cleanup on/off switch, and the settings only main writes.
// Each function takes the elements it works on, so the unit tests can hand
// it stand-ins.

/** A cleanup style as settings:get lists them (IpcSettingsSnapshot.cleanupStyles).
 * @typedef {{ id: string, label: string, hint: string }} CleanupStyle */

/* ---------- number fields ---------- */

/** The field's number clamped into [min, max]; `fallback` when the field is
 * blank or unparseable, so a stray entry never writes NaN into settings.
 * @param {HTMLInputElement} input
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number} */
export function num(input, min, max, fallback) {
  const v = parseFloat(input.value);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

/** num() bounded by the field's own min/max attributes, so the markup stays
 * the one place each range is written down (main clamps to the same).
 * @param {HTMLInputElement} input
 * @param {number} fallback
 * @returns {number} */
export function numInRange(input, fallback) {
  return num(input, Number(input.min), Number(input.max), fallback);
}

/* ---------- output mode ---------- */

/** Check the output-mode radio for `mode` (displayedOutputMode's answer), or
 * plain paste for a mode the form has no radio for. The markup always has
 * the paste radio, so the fallback is never null.
 * @param {ParentNode} root
 * @param {string} mode */
export function checkOutputMode(root, mode) {
  // biome-ignore format: each JSDoc cast needs its own parentheses

  (
    /** @type {HTMLInputElement | null} */ (root.querySelector(`input[name="output-mode"][value="${mode}"]`)) ||
    /** @type {HTMLInputElement} */ (root.querySelector('input[name="output-mode"][value="paste"]'))
  ).checked = true;
}

/** Whether a settings:changed moved the output mode, legacy flag included.
 * @param {IpcSettings} previous
 * @param {IpcSettings} saved */
export function outputModeChanged(previous, saved) {
  return (
    previous.output.mode !== saved.output.mode || previous.output.restoreClipboard !== saved.output.restoreClipboard
  );
}

/* ---------- settings only main writes ---------- */

/** Take the fields main keeps itself (main/ipc/settings.js withMainOwned) from
 * a settings:changed: a form carries them along but never edits them.
 * @param {IpcSettings} current
 * @param {IpcSettings} saved */
export function takeMainOwned(current, saved) {
  current.overlay = saved.overlay;
  current.customModels = saved.customModels;
  current.updates = {
    ...current.updates,
    skippedVersion: saved.updates.skippedVersion,
    lastSeenVersion: saved.updates.lastSeenVersion,
    lastCheckedAt: saved.updates.lastCheckedAt,
  };
}

/* ---------- cleanup ---------- */

/** Dim the cleanup fields while cleanup is off. The .disabled class dims and
 * sets pointer-events:none, which blocks the mouse but leaves the controls in
 * the tab order; `inert` also removes them from keyboard focus and the
 * accessibility tree, so the visual and real interactivity match.
 * @param {HTMLInputElement} toggle
 * @param {HTMLElement} fields */
export function syncCleanupFields(toggle, fields) {
  const on = toggle.checked;
  fields.classList.toggle("disabled", !on);
  fields.inert = !on;
}

/** The slider stop for a saved cleanup style: its own, else "clean", else the
 * first. A "custom" style has no stop.
 * @param {CleanupStyle[]} styles
 * @param {string} id */
export function styleIndex(styles, id) {
  let idx = styles.findIndex((s) => s.id === id);
  if (idx < 0) idx = styles.findIndex((s) => s.id === "clean");
  return Math.max(idx, 0);
}

/** The style the slider points at, or undefined.
 * @template {CleanupStyle} S
 * @param {S[]} styles
 * @param {HTMLInputElement} slider
 * @returns {S | undefined} */
export function sliderStyle(styles, slider) {
  return styles[parseInt(slider.value, 10) || 0];
}

/** The id a save stores for the slider's position.
 * @param {CleanupStyle[]} styles
 * @param {HTMLInputElement} slider */
export function sliderStyleId(styles, slider) {
  return sliderStyle(styles, slider)?.id || "clean";
}

/** Name the slider's stop beside it, and to screen readers, which would
 * otherwise announce a bare "0/1/2". Returns the style shown, if any.
 * @template {CleanupStyle} S
 * @param {S[]} styles
 * @param {HTMLInputElement} slider
 * @param {{ label: HTMLElement, hint: HTMLElement }} parts
 * @returns {S | undefined} */
export function showStyleLabel(styles, slider, { label, hint }) {
  const style = sliderStyle(styles, slider);
  if (!style) return undefined;
  label.textContent = style.label;
  hint.textContent = style.hint;
  slider.setAttribute("aria-valuetext", `${style.label} — ${style.hint}`);
  return style;
}

/* ---------- service base URLs ---------- */

/** The origin (scheme, host, port) of a complete http(s) URL, else null. Must
 * agree with serviceOrigin in main/services/service-url.js.
 * @param {string | null | undefined} url */
export function httpOrigin(url) {
  try {
    const parsed = new URL(String(url ?? "").trim());
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** The base URL a save sends for a service section. Settings apply on each
 * typing pause, and main drops a section's saved API key when its origin
 * changes, so a pause mid-edit must not move the section: while the field is
 * being edited (`editing`) only a complete http(s) URL on the saved origin
 * applies as typed, and anything else sends the `saved` URL. Once the edit
 * ends (blur, change, the window closing) the field's value applies, wherever
 * it points.
 * @param {{ typed: string | null | undefined, saved: string | null | undefined, editing: boolean }} field */
export function baseUrlToApply({ typed, saved, editing }) {
  const value = String(typed ?? "").trim();
  if (!editing) return value;
  const origin = httpOrigin(value);
  return origin !== null && origin === httpOrigin(saved) ? value : String(saved ?? "");
}
