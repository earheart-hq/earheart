// The microphone picker Settings and the wizard share (epic #427 M7). Each
// page keeps what is its own: when discovery starts, and what it says when
// the saved device is missing or discovery fails.
//
// Dependencies come in as arguments (the page's document, translator and
// navigator.mediaDevices), so the unit tests drive it with fakes.

// The picker's option for a device id. Found by value, not a selector: a
// device id is arbitrary text.
/**
 * @param {HTMLSelectElement} select
 * @param {string} value
 */
function optionFor(select, value) {
  return [...select.options].find((option) => option.value === value);
}

/**
 * Select the saved device, adding it first when the picker doesn't list it
 * yet. Run before discovery: a form saved while permission or enumeration is
 * still pending must keep the saved device, never swap in the system default.
 * @param {HTMLSelectElement} select
 * @param {string} deviceId "" = the system default
 * @param {{ document: Document, t: (key: string) => string }} deps
 */
export function showSavedMicrophone(select, deviceId, { document, t }) {
  if (deviceId && !optionFor(select, deviceId)) {
    const saved = document.createElement("option");
    saved.value = deviceId;
    saved.textContent = t("rt.configuredMicrophone");
    select.appendChild(saved);
  }
  select.value = deviceId || "";
}

/**
 * By default request access once for device labels. Setup passes
 * requestAccess: false to list inputs without opening a stream. Add missing
 * devices and refresh labels while preserving the user's selection.
 * Resolves { devices, microphones } (everything enumerated, and the inputs
 * other than the OS "default" alias), or null when access or discovery failed.
 * @param {HTMLSelectElement} select
 * @param {{ document: Document, mediaDevices: MediaDevices, t: Function, requestAccess?: boolean }} deps
 */
export async function listMicrophones(select, { document, mediaDevices, t, requestAccess = true }) {
  try {
    if (requestAccess) {
      const stream = await mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => {
        track.stop();
      });
    }
    const devices = await mediaDevices.enumerateDevices();
    const microphones = devices.filter((d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default");
    for (const d of microphones) {
      const existing = optionFor(select, d.deviceId);
      if (existing) {
        existing.textContent = d.label || existing.textContent;
        continue;
      }
      const option = document.createElement("option");
      option.value = d.deviceId;
      option.textContent = d.label || t("rt.microphoneNumbered", { n: String(select.length) });
      select.appendChild(option);
    }
    return { devices, microphones };
  } catch {
    return null;
  }
}

/**
 * The saved device's option, when discovery didn't find that device.
 * @param {HTMLSelectElement} select
 * @param {string} deviceId
 * @param {{ microphones: MediaDeviceInfo[] }} listed listMicrophones' result
 */
export function missingSavedMicrophone(select, deviceId, listed) {
  if (!deviceId || listed.microphones.some((d) => d.deviceId === deviceId)) return null;
  return optionFor(select, deviceId) || null;
}
