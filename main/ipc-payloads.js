// The shape each renderer payload must have before its handler runs: one
// check per channel that takes data, applied by main/ipc-guard.js. A payload
// that fails is logged and refused there, instead of throwing deep inside a
// handler (a `null` destructured, a NaN window position, a string where audio
// should be).
//
// Only the outer shape is checked here. The handlers keep their own checks of
// meaning (a known model kind, a valid history id, a known decision) and the
// answers they give for those. Channels whose handler already checks every
// field it reads and answers a malformed one itself (history ids and search,
// correction:remember, transcript:copy, the palette and command cards) have
// no entry.

/** @typedef {(value: unknown) => boolean} Check */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
/** @type {Check} */
const isString = (value) => typeof value === "string";
/** @type {Check} */
const isBoolean = (value) => typeof value === "boolean";
/** @type {Check} */
const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);
/** @param {any} value an unvalidated payload field (compared once known to be an integer) */
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
// Audio arrives as the ArrayBuffer the overlay encoded (or a view of one).
/** @type {Check} */
const isBinary = (value) => value instanceof ArrayBuffer || ArrayBuffer.isView(value);
/** @type {(check: Check) => Check} */
const optional = (check) => (value) => value === undefined || check(value);
// An object whose listed fields each pass their check.
/** @type {(fields: Record<string, Check>) => Check} */
const shape = (fields) => (value) =>
  isPlainObject(value) && Object.entries(fields).every(([key, check]) => check(value[key]));

const point = shape({ x: isFiniteNumber, y: isFiniteNumber });
// A form save: what parseCommitRequest (main/ipc/settings.js) reads.
const commitRequest = shape({
  settings: isPlainObject,
  baseline: optional(isPlainObject),
  clearKeys: optional((value) => Array.isArray(value) && value.every(isString)),
});
// The wizard's save: the same, without `clearKeys`. The wizard shows no API
// key and has no way to remove one, so naming keys to clear is refused.
/** @type {Check} */
const wizardCommitRequest = (value) =>
  shape({
    settings: isPlainObject,
    baseline: optional(isPlainObject),
    action: optional((v) => v === "practice" || v === "finish" || v === "later"),
  })(value) && !Object.hasOwn(/** @type {object} */ (value), "clearKeys");
const serviceConfig = isPlainObject;
const model = { kind: isString, modelId: isString };

/** @type {Record<string, Check>} */
const PAYLOADS = {
  // Overlay → main.
  "audio:captured": shape({ sid: isCount, wav: isBinary }),
  "audio:partial": shape({
    sid: isCount,
    seq: isCount,
    final: isBoolean,
    fromSample: isCount,
    hasSpeech: optional(isBoolean),
    wav: isBinary,
  }),
  "record:capture": shape({ sid: isCount, live: isBoolean }),
  "record:cancelled": shape({ sid: isCount }),
  "record:error": shape({ sid: isCount, message: optional(isString) }),
  "pipeline:cancel": optional(shape({ dismiss: optional(isBoolean) })),
  "overlay:drag-start": point,
  "overlay:drag": point,
  "overlay:drag-end": shape({ cancelled: isBoolean }),
  "overlay:resize": shape({ height: isFiniteNumber }),
  "mics:classes": optional(shape({ wait: optional(isFiniteNumber) })),
  "mics:seen": shape({
    devices: (value) =>
      Array.isArray(value) &&
      value.length <= 64 &&
      value.every(shape({ deviceId: isString, label: isString, groupId: optional(isString) })),
  }),

  // Settings and wizard → main. (hotkeys:capture, correction:dirty and
  // settings:dirty take anything but `true` as "off", so a malformed one can't
  // strand the hotkeys or hold a quit; they have no entry.)
  "settings:save": commitRequest,
  "wizard:resize": shape({ height: isCount }),
  "wizard:complete": wizardCommitRequest,
  "wizard:practice": (v) => v instanceof Float32Array && v.length > 0 && v.length <= 16000 * 30,
  "wizard:exit": shape({ section: optional(isString) }),
  "cleanup:prompt-offer": shape({ decision: isString }),
  "stt:test": serviceConfig,
  "cleanup:test": serviceConfig,
  "models:list-remote": shape({ section: optional(isString) }),
  "models:hf-variants": shape({ kind: isString, url: isString }),
  "models:browse-hf": shape({ kind: isString }),
  "models:add-custom": shape({ kind: isString, url: isString, variant: optional(isString) }),
  "models:remove-custom": shape({ modelId: isString }),
  "models:download": shape({ ...model, owner: optional(isString), join: optional(isBoolean) }),
  "models:cancel": shape({ ...model, owner: optional(isString) }),
  "models:remove": shape(model),
};

// Whether `payload` is acceptable on `channel`. A channel with no entry takes
// whatever is sent (its handler reads nothing, or checks for itself).
/**
 * @param {string} channel
 * @param {unknown} payload
 */
function validPayload(channel, payload) {
  const check = Object.hasOwn(PAYLOADS, channel) ? PAYLOADS[channel] : null;
  return check ? check(payload) === true : true;
}

module.exports = { PAYLOADS, validPayload, isPlainObject };
