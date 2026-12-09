// Automatic microphone selection (#339): a pure policy, shared by the overlay
// (take start) and the Settings/wizard pages (preview). No DOM, no Electron.
//
// Chromium's MediaDeviceInfo only gives { deviceId, label, groupId }, so
// whether a device is Bluetooth or virtual comes from a main-process probe
// (main/mic-probe.js): records { name, bluetooth, virtual } where each flag is
// true, false, or null (unknown). A record joins a device ONLY on a unique
// exact normalized name — a name that appears twice on either side joins
// nothing, and the device stays "unknown". Unknown is never excluded by the
// Bluetooth/virtual preferences (that could hide a real microphone); it just
// ranks below a device known to be eligible.
//
// Modes: "manual" (default) keeps today's behaviour — the saved device, or the
// system default when none is saved. "auto" ranks the present devices. The
// saved device id is never touched here: resolution only returns a choice.

/**
 * One input as Chromium lists it (MediaDeviceInfo, or a plain object in tests).
 * @typedef {{ deviceId: string, label: string, groupId?: string, kind?: string }} MicDevice
 */
/**
 * A real device with its class from the main-process probe (null: unknown).
 * @typedef {{ deviceId: string, label: string, groupId?: string, bluetooth: boolean | null, virtual: boolean | null }} ClassifiedMic
 */
/** @typedef {{ includeBluetooth: boolean, includeVirtual: boolean }} MicPrefs */

// Chromium's aliases for "whatever the OS routes to". They are not devices.
const PSEUDO_DEVICE_IDS = ["default", "communications"];

// The window's i18n client, or main's controller under Node (tests).
function micPolicyI18n() {
  return typeof i18n !== "undefined" ? i18n : require("../main/i18n");
}

/** @param {MicDevice | null | undefined} device */
function isPseudoDevice(device) {
  return /** @type {(string | undefined)[]} */ (PSEUDO_DEVICE_IDS).includes(device?.deviceId);
}

// The transport Chromium appends to every macOS label whose transport Core
// Audio knows: "MacBook Pro Microphone (Built-in)", "AirPods (Bluetooth)".
// system_profiler names the same devices without it.
const MAC_TRANSPORT_SUFFIX =
  /\s*\((built-in|aggregate|autoaggregate|virtual|pci|usb|firewire|bluetooth|bluetooth le|hdmi|displayport|airplay|avb|thunderbolt)\)$/;

// This machine's OS (a process.platform value): the page's bridge in a
// window, Node's process in main and the tests.
function hostPlatform() {
  const host = /** @type {{ earheart?: { platform?: string }, process?: { platform?: string } }} */ (globalThis);
  return host.earheart?.platform || host.process?.platform || "";
}

// Case-fold, trim, collapse whitespace, fold typographic apostrophes, and strip
// what Chromium adds around a device's own name: the "Default - " /
// "Communications - " prefix of the alias entries, a trailing "(vid:pid)" on
// Linux/Windows USB labels, and (on macOS only) the transport suffix.
/**
 * @param {string | null | undefined} label
 * @param {string} [platform] defaults to this machine's
 */
function normalizeLabel(label, platform = hostPlatform()) {
  const name = String(label ?? "")
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc`]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(default|communications) - /, "")
    .replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)$/, "")
    .trim();
  return platform === "darwin" ? name.replace(MAC_TRANSPORT_SUFFIX, "").trim() : name;
}

// The class a macOS label's transport suffix states, or null when the label
// has none or this isn't macOS. Used only when no probe record names the device.
/**
 * @param {string | null | undefined} label
 * @param {string} [platform] defaults to this machine's
 * @returns {{ bluetooth: boolean, virtual: boolean } | null}
 */
function classFromLabel(label, platform = hostPlatform()) {
  if (platform !== "darwin") return null;
  const match = String(label ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .match(MAC_TRANSPORT_SUFFIX);
  if (!match) return null;
  const transport = match[1];
  return {
    bluetooth: transport.startsWith("bluetooth"),
    virtual: transport === "virtual" || transport.endsWith("aggregate"),
  };
}

/**
 * @template T, K
 * @param {T[]} items
 * @param {(item: T) => K} key
 */
function countBy(items, key) {
  /** @type {Map<K, number>} */
  const counts = new Map();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) || 0) + 1);
  return counts;
}

// Attach { bluetooth, virtual } (true | false | null) to each real device.
// Pseudo-devices are dropped: they are never ranked as their own device.
/**
 * @param {MicDevice[] | null | undefined} devices
 * @param {IpcMicRecord[] | null | undefined} records
 * @param {string} [platform] defaults to this machine's
 * @returns {ClassifiedMic[]}
 */
function classifyDevices(devices, records, platform = hostPlatform()) {
  const norm = (/** @type {string | null | undefined} */ label) => normalizeLabel(label, platform);
  const real = (devices || []).filter((d) => d && (!d.kind || d.kind === "audioinput") && !isPseudoDevice(d));
  const labelCounts = countBy(real, (d) => norm(d.label));
  const recordList = (records || []).filter((r) => r && norm(r.name));
  const recordCounts = countBy(recordList, (r) => norm(r.name));
  return real.map((device) => {
    const name = norm(device.label);
    /** @type {IpcMicRecord | null | undefined} */
    let record = null;
    if (name && labelCounts.get(name) === 1 && recordCounts.get(name) === 1) {
      record = recordList.find((r) => norm(r.name) === name);
    }
    const flag = (/** @type {boolean | null} */ value) => (value === true || value === false ? value : null);
    // Without a record (or where it is silent), a macOS label still states
    // its transport.
    const stated = classFromLabel(device.label, platform);
    return {
      deviceId: device.deviceId,
      label: device.label,
      groupId: device.groupId,
      bluetooth: (record ? flag(record.bluetooth) : null) ?? stated?.bluetooth ?? null,
      virtual: (record ? flag(record.virtual) : null) ?? stated?.virtual ?? null,
    };
  });
}

// The real device behind Chromium's "default" entry, or null when it cannot be
// told apart (no alias, no unique match). groupId is the reliable link; the
// label (minus "Default - ") is the fallback and must be unique.
/**
 * @param {MicDevice[] | null | undefined} devices
 * @param {ClassifiedMic[]} classified
 * @param {string} [platform] defaults to this machine's
 * @returns {ClassifiedMic | null}
 */
function osDefaultDevice(devices, classified, platform = hostPlatform()) {
  const alias = (devices || []).find((d) => d?.deviceId === "default");
  if (!alias) return null;
  if (alias.groupId) {
    const byGroup = classified.filter((d) => d.groupId && d.groupId === alias.groupId);
    if (byGroup.length === 1) return byGroup[0];
    if (byGroup.length > 1) return null;
  }
  const name = normalizeLabel(alias.label, platform);
  if (!name) return null;
  const byLabel = classified.filter((d) => normalizeLabel(d.label, platform) === name);
  return byLabel.length === 1 ? byLabel[0] : null;
}

/**
 * @param {ClassifiedMic} device
 * @param {MicPrefs} prefs
 */
function excludedByPreference(device, prefs) {
  if (device.bluetooth === true && !prefs.includeBluetooth) return "bluetooth";
  if (device.virtual === true && !prefs.includeVirtual) return "virtual";
  return null;
}

/** @param {ClassifiedMic} device */
function known(device) {
  return device.bluetooth === false && device.virtual === false;
}

const fallbackChoice = (/** @type {string} */ saved) => (saved ? saved : "");

// resolveMicrophone: what to open for a take.
//   { mode, savedId, includeBluetooth, includeVirtual, devices, records }
// → { deviceId, source, notice }
//   deviceId  "" = system default, else an exact id
//   source    "manual" | "os-default" | "ranked" | "saved" (auto, nothing
//             usable known → the saved choice or system default) | "fallback"
//             (auto, every present device excluded by a preference)
//   label     the chosen device's name when known (for the Settings preview)
//   notice    non-empty only when auto could not honour the preferences, so the
//             overlay can show the fallback instead of doing it silently
/**
 * @param {{ mode?: string, savedId?: string, includeBluetooth?: boolean, includeVirtual?: boolean, devices?: MicDevice[], records?: IpcMicRecord[] | null, platform?: string }} [input]
 *   platform: a process.platform value, this machine's when absent (tests set it)
 */
function resolveMicrophone(input = {}) {
  const savedId = typeof input.savedId === "string" ? input.savedId : "";
  if (input.mode !== "auto") {
    return { deviceId: savedId, source: "manual", notice: "" };
  }
  const prefs = {
    includeBluetooth: input.includeBluetooth !== false,
    includeVirtual: input.includeVirtual !== false,
  };
  const devices = Array.isArray(input.devices) ? input.devices : [];
  const platform = input.platform || hostPlatform();
  const classified = classifyDevices(devices, input.records, platform);
  // No usable list (permission not granted, labels hidden, nothing plugged in):
  // do what manual mode would.
  const labelled = classified.filter((d) => normalizeLabel(d.label, platform));
  if (labelled.length === 0) {
    return { deviceId: fallbackChoice(savedId), source: "saved", notice: "" };
  }
  const eligible = classified.filter((d) => !excludedByPreference(d, prefs));
  if (eligible.length === 0) {
    // The preferred class is absent: a Bluetooth-only or virtual-only machine
    // must still record. The system default is the one choice the OS vouches
    // for; say so.
    const notice = classified.every((d) => excludedByPreference(d, prefs) === "bluetooth")
      ? micPolicyI18n().t("mic.onlyBluetooth")
      : micPolicyI18n().t("mic.noEligible");
    return { deviceId: "", source: "fallback", notice };
  }
  const osDefault = osDefaultDevice(devices, classified, platform);
  if (osDefault && eligible.includes(osDefault)) {
    // "" follows the OS if its default changes, rather than pinning an id.
    return { deviceId: "", source: "os-default", notice: "", label: osDefault.label };
  }
  const best = eligible.find(known) || eligible[0];
  return { deviceId: best.deviceId, source: "ranked", notice: "", label: best.label };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    PSEUDO_DEVICE_IDS,
    normalizeLabel,
    classFromLabel,
    classifyDevices,
    osDefaultDevice,
    resolveMicrophone,
  };
}
