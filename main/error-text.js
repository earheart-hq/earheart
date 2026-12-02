// User-facing text for an error, formatted in the UI language where it is shown
// (#349). Only a stable key and allowlisted scalar parameters ever reach the
// formatter: an error that carries `i18n: { key, params }` (transport-error.js)
// or one of our own cleanup codes (clean-budget.js) is translated; anything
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
]);

// Our own cleanup failures, by the code they cross the engine worker's process
// boundary with (an `i18n` property doesn't survive it). `params` names the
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
]);

function codedText(err) {
  const known = typeof err?.code === "string" ? CODE_KEYS.get(err.code) : null;
  if (!known) return null;
  const params = {};
  for (const name of known.params) {
    const value = err.params?.[name];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    params[name] = String(value);
  }
  return t(known.key, params);
}

function describeError(err) {
  const i18n = err?.i18n;
  if (i18n && KEYS.has(i18n.key)) {
    const params = {};
    for (const [name, value] of Object.entries(i18n.params || {})) {
      if (typeof value === "string" || typeof value === "number") params[name] = String(value).slice(0, 80);
    }
    return t(i18n.key, params);
  }
  return codedText(err) ?? t("error.generic");
}

module.exports = { describeError };
