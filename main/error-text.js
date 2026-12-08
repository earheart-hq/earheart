// User-facing text for an error, formatted in the UI language where it is shown
// (#349). Only a stable key and allowlisted scalar parameters ever reach the
// formatter: an error that carries `i18n: { key, params }` (transport-error.js)
// or one of our own codes (CODE_KEYS below) is translated; anything
// else — an arbitrary exception, a native error, a response body quoted in a
// message — gets the generic text. The raw message is for the log, never for
// interpolation, and never what an error is classified by.

const { t } = require("./i18n");

const KEYS = new Set([
  "error.serviceTimeout",
  "error.serviceUnreachable",
  "error.serviceBadReply",
  "error.serviceDropped",
  "error.serviceRedirect",
  "error.serviceAuth",
  "error.serviceStatus",
  "commands.modelMissing",
  "error.cleanupTooLong",
  "error.cleanupInstructionsTooLong",
  "error.downloadStalled",
  "error.diskSpace",
  "error.diskFull",
  // Refusals worded for the user where they are thrown (userError below):
  // the engines facade, the models and history IPC, service addresses and
  // Hugging Face lookups.
  "error.modelInUse",
  "error.modelFamilyUnsupported",
  "error.sttModelNotDownloaded",
  "error.sttLanguageRequired",
  "error.cleanupModelNotDownloaded",
  "error.finishDictationFirst",
  "error.transcriptGone",
  "error.selectWords",
  "error.waitBeforeCopy",
  "error.correctedPromptInvalid",
  "error.baseUrlRequired",
  "error.baseUrlInvalid",
  "error.baseUrlProtocol",
  "error.unknownModelKind",
  "error.hfPasteRepo",
  "error.hfNotRepo",
  "error.hfHttpsOnly",
  "error.hfHostOnly",
  "error.hfRepoPath",
  "error.hfTimeout",
  "error.hfBadReply",
  "error.hfNoCommit",
  "error.hfListingTooLarge",
  "error.hfListingUnexpected",
  "error.hfNameClash",
  "error.hfNoGguf",
  "error.hfNoOnnx",
  "error.hfNoRoleOnnx",
  "error.hfMissingRole",
  "error.hfMissingEncoderDecoder",
  "error.hfUnsupportedFamily",
  "error.hfNoTokensTransducer",
  "error.hfNoTokensWhisper",
  "error.hfUnknownFamily",
  "error.hfNoPrecisionTransducer",
  "error.hfNoPrecisionWhisper",
]);

// Our own failures by code: cleanup's, which cross the engine worker's process
// boundary (an `i18n` property doesn't survive it), and the model downloads'
// and Hugging Face lookups' (the English message quotes a file name or a
// foreign error, so it stays in the log). `params` names the
// numbers a key takes: each must arrive as a finite number, or the error is
// not taken to be ours and gets the generic text.
const CODE_KEYS = new Map([
  ["CLEANUP_RUNAWAY", { key: "error.cleanupRunaway", params: [] }],
  ["CLEANUP_EMPTY", { key: "error.cleanupEmpty", params: [] }],
  ["CLEANUP_TOO_LONG", { key: "error.cleanupTooLong", params: ["needed", "available"] }],
  [
    "CLEANUP_INSTRUCTIONS_TOO_LONG",
    { key: "error.cleanupInstructionsTooLong", params: ["needed", "available", "instructions"] },
  ],
  // Model downloads (util/download-guard.js's downloadError, thrown by
  // engines/model-manager.js) and Hugging Face lookups (services/hf-models.js).
  ["DOWNLOAD_UNREACHABLE", { key: "error.downloadUnreachable", params: [] }],
  ["DOWNLOAD_HTTP", { key: "error.downloadHttp", params: ["status"] }],
  ["DOWNLOAD_CHECKSUM", { key: "error.downloadChecksum", params: [] }],
  ["HF_GATED", { key: "error.hfGated", params: [] }],
  ["HF_NOT_FOUND", { key: "error.hfNotFound", params: [] }],
  ["HF_RATE_LIMITED", { key: "error.hfRateLimited", params: [] }],
  ["HF_HTTP", { key: "error.hfHttp", params: ["status"] }],
  // Settings saves (settings.js save): refused before init or over a file it
  // couldn't move aside, or the write itself failed (the message quotes the
  // settings path and the OS error).
  ["SETTINGS_NOT_READY", { key: "error.settingsNotReady", params: [] }],
  ["SETTINGS_FILE_BLOCKED", { key: "error.settingsFileBlocked", params: [] }],
  ["SETTINGS_WRITE_FAILED", { key: "error.settingsWriteFailed", params: [] }],
  // A macOS update's signature check (util/mac-signature.js): the message
  // quotes codesign, which names the staging bundle's path.
  ["UPDATE_SIGNATURE_REFUSED", { key: "error.updateSignatureRefused", params: [] }],
  ["UPDATE_SIGNATURE_TIMEOUT", { key: "error.updateSignatureTimeout", params: [] }],
  // Model downloads the user can act on (engines/model-manager.js): a custom
  // file whose size nobody states, two files with one name, and a models
  // folder that can't be written (download-guard.js asWriteRefused).
  ["DOWNLOAD_NO_SIZE", { key: "error.downloadNoSize", params: [] }],
  ["DOWNLOAD_NAME_CLASH", { key: "error.downloadNameClash", params: [] }],
  ["DOWNLOAD_NOT_PERMITTED", { key: "error.downloadNotPermitted", params: [] }],
  // Refusals written for the user. Each throw site words its own case with a
  // key (userError: `i18n` wins over the code); the code's key is the text
  // for one that carries none.
  ["MODEL_IN_USE", { key: "error.modelInUse", params: [] }],
  ["MODEL_UNAVAILABLE", { key: "error.modelUnavailable", params: [] }],
  ["MODEL_BUSY", { key: "error.modelBusy", params: [] }],
  ["SAVED_KEY_ELSEWHERE", { key: "error.savedKeyElsewhere", params: [] }],
  ["HF_REFUSED", { key: "error.hfRefused", params: [] }],
  ["INVALID_SERVICE_URL", { key: "error.invalidServiceUrl", params: [] }],
  ["REQUEST_REFUSED", { key: "error.requestRefused", params: [] }],
  // A dictionary, alias or snippet entry the user is saving that doesn't
  // pass (renderer/aliases.js, snippets.js, vocabulary.js): the message is
  // already t()'s and names the entry, so it is shown as thrown.
  ["SETTINGS_REFUSED", { key: "error.settingsRefused", params: [] }],
]);

// Codes whose message is worded with t() at the throw site, so a window is
// shown it as is (the code's key only stands in for an empty message).
const SHOWN_AS_THROWN = new Set(["SETTINGS_REFUSED"]);

/**
 * A refusal worded for the user: its message in the UI language now (and in
 * the log), and `i18n` so describeError words it again in the language it is
 * shown in. `key` must be in KEYS.
 * @param {string} code
 * @param {string} key
 * @param {Record<string, string | number>} [params]
 */
function userError(code, key, params = {}) {
  // Bounded here, so the text shown is the message thrown: a refusal names
  // file paths or what the user typed, longer than a transport error's host.
  /** @type {Record<string, string | number>} */
  const bounded = {};
  for (const [name, value] of Object.entries(params)) {
    bounded[name] =
      typeof value === "string" && value.length > USER_PARAM_MAX ? `${value.slice(0, USER_PARAM_MAX - 1)}…` : value;
  }
  return Object.assign(new Error(t(key, bounded)), {
    code,
    i18n: { key, params: bounded, paramMax: USER_PARAM_MAX },
  });
}

// How long a string parameter may be: an error's own (a host, a status) is
// short; a refusal from userError may name a few file paths or a typed URL.
const PARAM_MAX = 80;
const USER_PARAM_MAX = 240;

/**
 * The translated text of one of our coded errors, or null when `err` isn't one.
 * @param {any} err - any thrown value; only duck-typed fields are read
 * @returns {string | null}
 */
function codedText(err) {
  const known = typeof err?.code === "string" ? CODE_KEYS.get(err.code) : null;
  if (!known) return null;
  if (SHOWN_AS_THROWN.has(err.code) && typeof err.message === "string" && err.message) return err.message;
  /** @type {Record<string, string>} */
  const params = {};
  for (const name of known.params) {
    const value = err.params?.[name];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    params[name] = String(value);
  }
  return t(known.key, params);
}

/**
 * @param {any} err - any thrown value; only duck-typed fields are read
 * @returns {string}
 */
function describeError(err) {
  const i18n = err?.i18n;
  if (i18n && KEYS.has(i18n.key)) {
    const max = i18n.paramMax === USER_PARAM_MAX ? USER_PARAM_MAX : PARAM_MAX;
    /** @type {Record<string, string>} */
    const params = {};
    for (const [name, value] of Object.entries(i18n.params || {})) {
      if (typeof value === "string" || typeof value === "number") params[name] = String(value).slice(0, max);
    }
    return t(i18n.key, params);
  }
  return codedText(err) ?? t("error.generic");
}

module.exports = { describeError, codedText, userError, CODE_KEYS, KEYS, SHOWN_AS_THROWN };
