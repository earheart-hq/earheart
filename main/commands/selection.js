// Read the text selected in another app (#344).
//
// On Linux the PRIMARY selection is read first: no keystroke, no clipboard
// loan. Only when it is empty is the app sent a copy, and only if the focused
// window is known not to be a terminal, where Ctrl+C is SIGINT (#427). The
// same path serves Apply's re-read, so Apply never adds a keystroke that
// capture didn't need.
//
// The user's clipboard is borrowed, never taken: it is snapshotted first and
// put back on EVERY path out (success, empty selection, timeout, cancel, a
// failing keystroke tool), but only while it still holds what this capture put
// there. If another app copied something meanwhile, that copy is the user's
// newer intent and stays.
//
// A sentinel is written before the copy so "the selection is the same text as
// what was on the clipboard" and "nothing was copied" can be told apart: the
// capture succeeded only if the clipboard changed away from the sentinel.
//
// The hotkey's own modifiers may still be down when this runs, which would turn
// Ctrl+C into Ctrl+Alt+C or similar; it waits for them to come up first, and
// reports "modifiers-held" rather than guessing if they never do.
//
// Failures carry a `reason` the session turns into copy for the user:
//   unavailable | terminal | secure | modifiers-held | timeout | empty | too-long | cancelled
// A secure-field check exists on macOS only; elsewhere an unreadable password
// field shows up as "empty" at best. See docs/commands.md.

const crypto = require("node:crypto");
const { MAX_SELECTION_CHARS } = require("../util/transform-turn");

const POLL_MS = 25;

/**
 * `text` when ok; `reason` and `message` when not. One shape rather than a
 * union: without strictNullChecks, `if (r.ok)` does not narrow a union.
 *
 * @typedef {{ok: boolean, text?: string, reason?: string, message?: string}} CaptureResult
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} deps
 * @param {{readText(): Promise<string>, writeText(t: string): Promise<void>, clear(): void}} deps.clipboard
 * @param {() => Promise<object|null>} deps.snapshot   deliver.snapshotClipboard
 * @param {(snap: object) => Promise<void>} deps.restore deliver.restoreSnapshot
 * @param {ReturnType<typeof import("./platform").createPlatform>} deps.platform
 * @param {number} [deps.copyTimeoutMs]
 * @param {number} [deps.modifierWaitMs] how long to wait for the hotkey's modifiers to come up
 * @param {(text: string) => Promise<void>|void} [deps.forgetPrimary] deliver.forgetOwnPrimary: keep the marker out of PRIMARY
 * @param {() => Promise<void>} [deps.settleClipboard] deliver.settlePendingRestore: a dictation's pending restore, kept first
 */
function createSelectionCapture({ clipboard, snapshot, restore, platform, copyTimeoutMs = 700, modifierWaitMs, forgetPrimary = () => {}, settleClipboard = async () => {} }) {
  const sentinel = () => `​​earheart-capture-${crypto.randomBytes(8).toString("hex")}`;
  /** @type {Promise<unknown>} */
  let pending = Promise.resolve();

  // Cancellation can leave Copy or a polling tick in flight. Serialize the
  // entire clipboard loan, including restoration, so a restarted command
  // never snapshots the preceding capture's sentinel. Recording is independent
  // of this queue and still starts immediately.
  function capture(signal) {
    const result = pending.then(() => captureOnce(signal));
    pending = result.catch(() => {});
    return result;
  }

  // Put the user's clipboard back, but only if it still holds one of our own
  // values. Never throws: a failed restore must not hide the capture result.
  async function restoreIfOurs(snap, ours) {
    try {
      const current = await clipboard.readText();
      if (!ours.includes(current)) return;
      if (snap) await restore(snap);
      else clipboard.clear();
    } catch {
      // Best effort; the clipboard is a courtesy, not the result.
    }
  }

  /**
   * @param {AbortSignal} [signal]
   * @returns {Promise<CaptureResult>}
   */
  async function captureOnce(signal) {
    /** @type {(reason: string, message: string) => CaptureResult} */
    const fail = (reason, message) => ({ ok: false, reason, message });
    if (signal?.aborted) return fail("cancelled", "Cancelled");
    /** @type {(text: string) => CaptureResult} */
    const checked = (text) => {
      if (text.length > MAX_SELECTION_CHARS) {
        return fail("too-long", `The selection is longer than ${MAX_SELECTION_CHARS.toLocaleString("en-US")} characters`);
      }
      return { ok: true, text };
    };

    // Linux: the PRIMARY selection, without sending anything anywhere.
    const primary = (await platform.primarySelection?.()) ?? null;
    if (primary !== null && primary.trim() !== "") return checked(primary);

    const support = platform.captureSupport();
    if (!support.ok) return fail("unavailable", support.reason);

    // Never type a copy chord where it could interrupt a terminal.
    if (platform.copyTarget) {
      let target;
      try {
        target = await platform.copyTarget(signal);
      } catch (err) {
        if (signal?.aborted || err.aborted) return fail("cancelled", "Cancelled");
        target = { ok: false, reason: "unknown" };
      }
      if (signal?.aborted) return fail("cancelled", "Cancelled");
      if (!target.ok && target.reason === "terminal") {
        return fail("terminal", "A terminal has the keyboard and Copy there could stop the running program, so Earheart didn't send it");
      }
      if (!target.ok) {
        return fail("unavailable", "Earheart can't tell which app has the keyboard, so it didn't send Copy (it could stop a program running in a terminal)");
      }
    }

    // A dictation pasted within the last second still owes the user their
    // clipboard. Settle that first, or this would snapshot the transcript and
    // the dictation's restore, finding our marker on the clipboard, would
    // stand down: the user's own contents would be gone (#427).
    await settleClipboard();
    const snap = await snapshot();
    const marker = sentinel();
    const ours = [marker];
    try {
      if (await platform.secureInputActive(signal)) {
        return fail("secure", "A secure field has the keyboard, so Earheart won't read the selection");
      }
      if (!(await platform.waitForModifiersReleased(modifierWaitMs, signal))) {
        return fail("modifiers-held", "Release the hotkey's keys and try again");
      }
      if (signal?.aborted) return fail("cancelled", "Cancelled");
      await clipboard.writeText(marker);
      await forgetPrimary(marker);
      try {
        await platform.sendCopy(signal);
      } catch (err) {
        if (signal?.aborted || err.aborted) return fail("cancelled", "Cancelled");
        if (err.killed) return fail("timeout", "The app didn't answer the copy in time");
        return fail("unavailable", "Couldn't copy the selection from this app");
      }
      const deadline = Date.now() + copyTimeoutMs;
      let text = marker;
      while (Date.now() < deadline) {
        if (signal?.aborted) return fail("cancelled", "Cancelled");
        text = await clipboard.readText();
        if (text !== marker) break;
        await sleep(POLL_MS);
      }
      if (text === marker) return fail("empty", "Nothing is selected, or the app doesn't allow copying it");
      ours.push(text);
      if (text.trim() === "") return fail("empty", "Nothing is selected");
      return checked(text);
    } finally {
      await restoreIfOurs(snap, ours);
    }
  }

  return { capture };
}

module.exports = { createSelectionCapture };
