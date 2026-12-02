// A stage that stopped because nobody wants its result any more (the take was
// cancelled or superseded, a retranscription gave way to a dictation). Callers
// tell it apart by `code`, never by the English message, so rewording one can't
// turn a cancellation into a logged failure (#427 L12).
//
// Only the code is added: the message and name stay as they were, so
// error-text.js describes it and util/retry.js budgets it exactly as before
// (generic text, never retried).

const CANCELLED = "CANCELLED";

/**
 * @param {string} [message] - log text only; nothing classifies on it
 * @returns {Error & { code: string }}
 */
function cancelledError(message = "aborted") {
  return Object.assign(new Error(message), { code: CANCELLED });
}

// Ours (CANCELLED), the engine worker's cancel-clean (CLEANUP_CANCELLED, sent
// across the process boundary with its code: engines/host.js), or the
// platform's own: fetch() and AbortSignal reject with an AbortError, which has
// no code of ours to read.
/**
 * @param {any} err
 * @returns {boolean}
 */
function isCancelled(err) {
  return err?.code === CANCELLED || err?.code === "CLEANUP_CANCELLED" || err?.name === "AbortError";
}

module.exports = { cancelledError, isCancelled, CANCELLED };
