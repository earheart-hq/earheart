// Retrying a dictation stage (transcribe, clean up) that failed for a reason
// that can pass. Falling back — raw transcript for a failed cleanup, the
// recovered words for a failed decode — keeps the user's words (golden rule 8),
// but it drops the value they asked for; a crashed worker or a service that
// blinked deserves another go first.
//
// Only failures a fresh attempt can fix — and that cost nothing to repeat —
// are retried:
//   - an engine worker that died or wedged (ENGINE_EXITED / ENGINE_TIMEOUT —
//     engines/host.js re-forks on the next request),
//   - a remote service the request never reached (SERVICE_UNREACHABLE:
//     connection refused, DNS, no network — services/transport-error.js), or
//     that turned it away unprocessed with 429 or 503.
// Every remote call retried here is a POST the provider bills (a transcription,
// a cleanup). A timeout, a connection that dropped after the upload, a garbled
// reply or a gateway error (408, 500, 502, 504) can each follow a request the
// service already ran, so sending it again could bill one dictation up to three
// times: those fall back at once.
// Everything else would just repeat: a 401/404 is the settings, a missing
// model is the download, and an empty or runaway cleanup reply comes from a
// model that samples greedily by default (cleanup-styles.js "clean" runs at
// temperature 0), so the same input yields the same reply.
//
// A 429/503's Retry-After is honoured: the pause is at least that long. One
// past MAX_RETRY_AFTER_MS ends the retries instead — retrying sooner than asked
// only earns another refusal, and the user is waiting on this dictation.
//
// A worker timeout already cost the user its whole deadline, so it gets one
// retry, not two. One whose worker stayed alive (heartbeats) and silent for the
// request's whole budget (`outlivedBudget`, engines/host.js) gets none: that is
// a native call that never returned, and a second attempt would make the user
// wait the whole budget out again before the same fallback.

const MAX_ATTEMPTS = 3;
const MAX_ATTEMPTS_AFTER_TIMEOUT = 2;
// Pause before retry n (1-based). Long enough for a service to come back from a
// blip; short enough not to matter next to a model reload.
const RETRY_DELAYS_MS = [250, 1000];
// The longest Retry-After worth waiting out inside a dictation.
const MAX_RETRY_AFTER_MS = 10000;

const PASSING_CODES = new Set(["ENGINE_EXITED", "SERVICE_UNREACHABLE"]);
const TIMEOUT_CODES = new Set(["ENGINE_TIMEOUT"]);
const PASSING_STATUSES = new Set([429, 503]);

/**
 * How many attempts in total a stage that failed with `err` may have.
 * 1 means don't retry.
 * @param {any} err
 * @returns {number}
 */
function attemptsFor(err) {
  if (TIMEOUT_CODES.has(err?.code)) return err.outlivedBudget ? 1 : MAX_ATTEMPTS_AFTER_TIMEOUT;
  if (PASSING_CODES.has(err?.code)) return MAX_ATTEMPTS;
  if (PASSING_STATUSES.has(err?.status)) {
    return err.retryAfterMs > MAX_RETRY_AFTER_MS ? 1 : MAX_ATTEMPTS;
  }
  return 1;
}

// The pause before retry n: the usual backoff, or the service's Retry-After
// when that is longer (attemptsFor already refused one past the cap).
/**
 * @param {number} n
 * @param {any} err
 * @returns {number}
 */
function delayFor(n, err) {
  const base = RETRY_DELAYS_MS[Math.min(n, RETRY_DELAYS_MS.length) - 1];
  const asked = err?.retryAfterMs;
  return Number.isFinite(asked) ? Math.max(base, asked) : base;
}

/** @type {(ms: number) => Promise<void>} */
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The pause before a retry, cut short when `signal` aborts: Cancel must take
// effect now, not after a Retry-After of up to 10 s. Raced outside `sleep`, so
// an injected one needn't know about signals; the real timer is cleared.
/**
 * @param {(ms: number) => Promise<void>} sleep
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
async function pause(sleep, ms, signal) {
  if (!signal) return sleep(ms);
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  let onAbort = () => {};
  const aborted = new Promise((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const slept =
    sleep === realSleep
      ? new Promise((resolve) => {
          timer = setTimeout(resolve, ms);
        })
      : sleep(ms);
  try {
    await Promise.race([slept, aborted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Run `attempt` until it succeeds, the failure isn't worth retrying, the
 * budget runs out, or the dictation goes stale (cancelled or superseded). The
 * last error is rethrown, so the caller's fallback works exactly as before.
 *
 * @template T
 * @param {(n: number) => Promise<T>} attempt called with the 1-based attempt number
 * @param {object} [opts]
 * @param {() => boolean} [opts.stale] true once nobody wants the result
 * @param {(info: {attempt: number, of: number, err: any}) => void} [opts.onRetry]
 *   called before attempt `attempt` (2, 3, …) of at most `of`
 * @param {(ms: number) => Promise<void>} [opts.sleep]
 * @param {AbortSignal} [opts.signal] the request's: a cancel ends the pause at
 *   once (a Retry-After wait can be up to MAX_RETRY_AFTER_MS)
 * @returns {Promise<T>}
 */
async function withRetry(attempt, { stale = () => false, onRetry, sleep = realSleep, signal } = {}) {
  // The budget only ever shrinks: a timeout's smaller one holds even when a
  // later try fails some other way, so "try 2 of 2" is never followed by a
  // third.
  let of = MAX_ATTEMPTS;
  for (let n = 1; ; n++) {
    try {
      return await attempt(n);
    } catch (err) {
      of = Math.min(of, attemptsFor(err));
      if (n >= of || stale() || signal?.aborted) throw err;
      await pause(sleep, delayFor(n, err), signal);
      if (stale() || signal?.aborted) throw err;
      onRetry?.({ attempt: n + 1, of, err });
    }
  }
}

module.exports = { withRetry, attemptsFor, MAX_ATTEMPTS, RETRY_DELAYS_MS, MAX_RETRY_AFTER_MS };
