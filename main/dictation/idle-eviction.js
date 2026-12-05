// Idle eviction: after a dictation finishes, wait the configured idle window
// and then unload the built-in models to reclaim memory. Any new dictation
// cancels the pending timer (and re-arms it when done), so the models stay
// resident during active use. 0 minutes means never unload.

const settings = require("../settings");
const engines = require("../engines");

// How soon to re-check a worker that was busy when the idle window elapsed.
// Short, because the thing holding it is a user-initiated Settings test, not a
// long-running job.
const IDLE_UNLOAD_RETRY_MS = 15000;

/** @param {{ isIdle: () => boolean, now?: () => number }} deps */
function createIdleEviction({ isIdle, now = Date.now }) {
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  // When the armed timer fires (ms since the epoch), for the Stream Deck's
  // countdown (main/status-file.js); null while nothing is armed.
  /** @type {number | null} */
  let deadline = null;
  // True while the armed timer is a short retry rather than the full window, so
  // an unrelated re-arm can keep the short delay instead of throwing it away.
  let retrying = false;

  function cancel() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    deadline = null;
    retrying = false;
  }

  // Arm the eviction timer. `delayMs` overrides the configured window for the
  // retry below; the setting still gates whether we arm at all.
  /** @param {number} [delayMs] */
  function arm(delayMs) {
    cancel();
    const minutes = settings.peek().engines?.idleUnloadMinutes ?? 0;
    if (!minutes || minutes <= 0) return; // 0 = keep models resident
    retrying = delayMs !== undefined;
    const wait = delayMs ?? minutes * 60 * 1000;
    deadline = now() + wait;
    timer = setTimeout(() => {
      timer = null;
      deadline = null;
      retrying = false;
      // Only unload if still idle — a dictation in flight will re-arm on finish.
      if (!isIdle()) return;
      // unloadIdle() skips a worker that has a request in flight. That request is
      // a Settings "test transcribe/cleanup", which never enters this state
      // machine and so never re-arms the window — without this retry the model
      // would stay resident until the next real dictation, or forever.
      if (!engines.unloadIdle()) arm(IDLE_UNLOAD_RETRY_MS);
    }, wait);
  }

  // Re-arm with the latest setting (e.g. the user changed the idle window in
  // Settings). Fires on every save, not just idle-window changes — so a save
  // landing inside a busy-worker retry keeps the retry's short delay rather
  // than pushing that worker back out to the full window. Re-arming still
  // re-reads the setting, so switching to 0 (never unload) cancels either
  // kind of pending timer.
  function rearm() {
    arm(retrying ? IDLE_UNLOAD_RETRY_MS : undefined);
  }

  return { arm, cancel, rearm, unloadAt: () => deadline };
}

module.exports = { createIdleEviction, IDLE_UNLOAD_RETRY_MS };
