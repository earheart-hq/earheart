// User-facing text for an error, formatted in the UI language where it is shown
// (#349). Only a stable key and allowlisted scalar parameters ever reach the
// formatter: an error that carries `i18n: { key, params }` (transport-error.js)
// is translated; anything else — an arbitrary exception, a native error, a
// response body quoted in a message — gets the generic text. The raw message is
// for the log, never for interpolation.

const { t } = require("./i18n");
const { CLEAN_RUNAWAY_MESSAGE, cleanBudgetI18n } = require("./util/clean-budget");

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

// Fixed messages of our own that cross the engine worker's process boundary,
// where an `i18n` property doesn't survive: matched whole, never interpolated.
const MESSAGE_KEYS = new Map([
  [CLEAN_RUNAWAY_MESSAGE, "error.cleanupRunaway"],
  ["Cleanup returned no usable text", "error.cleanupEmpty"],
]);

function describeError(err) {
  const i18n = err?.i18n || cleanBudgetI18n(err?.message);
  if (i18n && KEYS.has(i18n.key)) {
    const params = {};
    for (const [name, value] of Object.entries(i18n.params || {})) {
      if (typeof value === "string" || typeof value === "number") params[name] = String(value).slice(0, 80);
    }
    return t(i18n.key, params);
  }
  const known = typeof err?.message === "string" && MESSAGE_KEYS.get(err.message);
  if (known) return t(known);
  return t("error.generic");
}

module.exports = { describeError };
