// Read the text selected in another app (#344).
//
// On Linux the PRIMARY selection is read first: no keystroke, no clipboard
// loan. Only when it is empty is the app sent a copy, and only if the focused
// window can be identified and the platform's copy guard doesn't take it for
// a terminal, where Ctrl+C is SIGINT (#427). That guard is a deny-list
// (main/util/focus-target.js), and the send re-checks that the window probed
// still has the keyboard (main/commands/platform.js). The
// same path serves Apply's re-read, so Apply never adds a keystroke that
// capture didn't need.
//
// The user's clipboard is borrowed, never taken: it is snapshotted first and
// put back on EVERY path out (success, empty selection, timeout, cancel, a
// failing keystroke tool), but only while it still holds what this capture put
// there. If another app copied something meanwhile, that copy is the user's
// newer intent and stays. A copy the app answers only after the deadline is
// undone too, for half a second after and only while the pointer stays put
// (watchLateCopy: the user's own copy looks the same), and the next capture
// waits a longer hold out so it can't take the late copy for its own selection.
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
// How long after a capture gave up on the copy a change of the clipboard is
// still taken for its late arrival and undone (watchLateCopy). Short, because
// a copy the user makes looks the same: half a second right after the
// deadline catches a slow app that only just missed it, and is less than it
// takes someone to read the failure and copy something themselves.
const LATE_COPY_MS = 500;
// How long the next capture waits before sending its own Copy, so a late
// answer to this one can't land in its poll and pass for its selection. Not
// undone after LATE_COPY_MS, only kept out of the next capture.
const LATE_COPY_HOLD_MS = 2000;

/**
 * `text` when ok; `reason` and `message` when not. One shape rather than a
 * union: without strictNullChecks, `if (r.ok)` does not narrow a union.
 *
 * @typedef {{ok: boolean, text?: string, reason?: string, message?: string}} CaptureResult
 */

/**
 * deliver.snapshotClipboard's result: the clipboard's data by MIME type.
 *
 * @typedef {Record<string, Blob>} ClipboardSnapshot
 */

/** @typedef {import("./platform").ExecError} ExecError
 */

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TERMINAL_MESSAGE =
  "A terminal has the keyboard and Copy there could stop the running program, so Earheart didn't send it";
const UNKNOWN_WINDOW_MESSAGE =
  "Earheart can't tell which app has the keyboard, so it didn't send Copy (it could stop a program running in a terminal)";

/**
 * @param {object} deps
 * @param {{readText(): Promise<string>, writeText(t: string): Promise<void>, clear(): void}} deps.clipboard
 * @param {() => Promise<ClipboardSnapshot|null>} deps.snapshot   deliver.snapshotClipboard
 * @param {(snap: ClipboardSnapshot) => Promise<void>} deps.restore deliver.restoreSnapshot
 * @param {ReturnType<typeof import("./platform").createPlatform>} deps.platform
 * @param {number} [deps.copyTimeoutMs]
 * @param {number} [deps.lateCopyMs] how long a copy that missed copyTimeoutMs is still undone (0: not at all)
 * @param {number} [deps.lateCopyHoldMs] how long the next capture waits after such a miss (at least lateCopyMs)
 * @param {(() => {x: number, y: number}) | null} [deps.cursorPoint] the pointer's position (screen.getCursorScreenPoint):
 *   once it moves, the user is active and a clipboard change is theirs
 * @param {number} [deps.modifierWaitMs] how long to wait for the hotkey's modifiers to come up
 * @param {(text: string) => Promise<void>|void} [deps.forgetPrimary] deliver.forgetOwnPrimary: keep the marker out of PRIMARY
 * @param {() => Promise<void>} [deps.settleClipboard] deliver.settlePendingRestore: a dictation's pending restore, kept first
 */
function createSelectionCapture({
  clipboard,
  snapshot,
  restore,
  platform,
  copyTimeoutMs = 700,
  lateCopyMs = LATE_COPY_MS,
  lateCopyHoldMs = LATE_COPY_HOLD_MS,
  cursorPoint = null,
  modifierWaitMs,
  forgetPrimary = () => {},
  settleClipboard = async () => {},
}) {
  const sentinel = () => `​​earheart-capture-${crypto.randomBytes(8).toString("hex")}`;
  /** @type {Promise<unknown>} */
  let pending = Promise.resolve();
  // The late-copy watch still running, if any (see watchLateCopy).
  /** @type {{stopped: boolean}|null} */
  let watch = null;

  // Cancellation can leave Copy or a polling tick in flight. Serialize the
  // entire clipboard loan, including restoration and the late-copy watch, so
  // a restarted command never snapshots the preceding capture's sentinel and
  // never reads its late copy as its own selection. Recording is independent
  // of this queue and still starts immediately.
  /** @param {AbortSignal} [signal] */
  function capture(signal) {
    /** @type {{done: Promise<unknown>}} */
    const loan = { done: Promise.resolve() };
    const result = pending.then(() => captureOnce(signal, loan));
    const watched = () => loan.done;
    pending = result.then(watched, watched).catch(() => {});
    return result;
  }

  /**
   * End a running late-copy watch now: Earheart itself is about to write the
   * clipboard (the card's Copy, Apply's paste), which the watch would take for
   * the app's late copy and undo.
   */
  function settle() {
    if (watch) watch.stopped = true;
    watch = null;
  }

  // Put the user's clipboard back, but only if it still holds one of our own
  // values. Never throws: a failed restore must not hide the capture result.
  // → whether it put the snapshot back.
  /**
   * @param {ClipboardSnapshot | null | undefined} snap
   * @param {string[]} ours
   */
  async function restoreIfOurs(snap, ours) {
    try {
      const current = await clipboard.readText();
      if (!ours.includes(current)) return false;
      if (snap) await restore(snap);
      else clipboard.clear();
      return true;
    } catch {
      // Best effort; the clipboard is a courtesy, not the result.
      return false;
    }
  }

  // A copy that missed the deadline can still land: a slow app (an Electron
  // editor, a remote desktop, a VM) answers Ctrl+C after the user's clipboard
  // was put back, and the selection would then replace it for good. For
  // lateCopyMs after such a restore, a change of the clipboard is taken to be
  // that copy and the snapshot goes back again. Stops at the first change, or
  // when settle() says Earheart is writing the clipboard itself.
  //
  // A copy the user makes is indistinguishable: Electron exposes no clipboard
  // change count or owner, and asking the OS which keys are down shells out
  // (platform.js), too slow to poll. So the watch is narrowed instead: it is
  // short (LATE_COPY_MS), and it stands down for good once the pointer moves,
  // since the user is then busy elsewhere. A user who copies by keyboard
  // alone within that half second still loses that copy; a slow app's copy
  // arriving after it, or after the pointer moved, replaces the clipboard.
  /** @param {ClipboardSnapshot | null | undefined} snap */
  async function watchLateCopy(snap) {
    const self = { stopped: false };
    watch = self;
    const pointer = () => {
      try {
        const { x, y } = cursorPoint?.() ?? {};
        return `${x},${y}`;
      } catch {
        return "";
      }
    };
    try {
      const baseline = await clipboard.readText();
      const at = pointer();
      const start = Date.now();
      const undoUntil = start + lateCopyMs;
      // Past the undo window the watch only holds the next capture back
      // (capture() waits on it) until the first change or the hold's end.
      const end = start + Math.max(lateCopyMs, lateCopyHoldMs);
      let userActive = false;
      while (!self.stopped && Date.now() < end) {
        await sleep(POLL_MS);
        if (self.stopped) return;
        if (!userActive && pointer() !== at) userActive = true; // what they copy now stays
        const now = await clipboard.readText();
        if (now === baseline) continue;
        if (!userActive && Date.now() <= undoUntil) {
          if (snap) await restore(snap);
          else clipboard.clear();
        }
        return;
      }
    } catch {
      // Best effort, like the restore itself.
    } finally {
      if (watch === self) watch = null;
    }
  }

  /**
   * @param {AbortSignal} [signal]
   * @param {{done: Promise<unknown>}} [loan] gets the late-copy watch, if one runs
   * @returns {Promise<CaptureResult>}
   */
  async function captureOnce(signal, loan = { done: Promise.resolve() }) {
    /** @type {(reason: string, message: string) => CaptureResult} */
    const fail = (reason, message) => ({ ok: false, reason, message });
    if (signal?.aborted) return fail("cancelled", "Cancelled");
    /** @type {(text: string) => CaptureResult} */
    const checked = (text) => {
      if (text.length > MAX_SELECTION_CHARS) {
        return fail(
          "too-long",
          `The selection is longer than ${MAX_SELECTION_CHARS.toLocaleString("en-US")} characters`
        );
      }
      return { ok: true, text };
    };

    // Linux: the PRIMARY selection, without sending anything anywhere.
    const primary = (await platform.primarySelection?.()) ?? null;
    if (primary !== null && primary.trim() !== "") return checked(primary);

    const support = platform.captureSupport();
    // A refusal always says why (platform.js captureSupport).
    if (!support.ok) return fail("unavailable", /** @type {string} */ (support.reason));

    // Never type a copy chord where the copy guard sees a terminal, or can't
    // tell. `target` goes to sendCopy, which checks the same window still has
    // the keyboard right before it types.
    /** @type {import("./platform").CopyTarget | undefined} */
    let target;
    if (platform.copyTarget) {
      try {
        target = await platform.copyTarget(signal);
      } catch (err) {
        if (signal?.aborted || /** @type {ExecError} */ (err).aborted) return fail("cancelled", "Cancelled");
        target = { ok: false, reason: "unknown" };
      }
      if (signal?.aborted) return fail("cancelled", "Cancelled");
      if (!target.ok && target.reason === "terminal") return fail("terminal", TERMINAL_MESSAGE);
      if (!target.ok) return fail("unavailable", UNKNOWN_WINDOW_MESSAGE);
    }

    // A dictation pasted within the last second still owes the user their
    // clipboard. Settle that first, or this would snapshot the transcript and
    // the dictation's restore, finding our marker on the clipboard, would
    // stand down: the user's own contents would be gone (#427).
    await settleClipboard();
    // A clipboard that can't be read can't be put back either: stop before
    // the marker replaces it.
    let snap;
    try {
      snap = await snapshot();
    } catch {
      return fail("unavailable", "Earheart couldn't read the clipboard, so it didn't copy the selection");
    }
    const marker = sentinel();
    const ours = [marker];
    // Whether a copy keystroke went out (or may have), and whether its copy
    // arrived in time; one that didn't can still land later.
    let copySent = false;
    let answered = false;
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
        copySent = true;
        await platform.sendCopy(signal, target);
      } catch (err) {
        if (signal?.aborted || /** @type {ExecError} */ (err).aborted) return fail("cancelled", "Cancelled");
        // The send held the keystroke back: nothing was typed.
        if (/** @type {ExecError} */ (err).notSent) {
          copySent = false;
          if (/** @type {ExecError} */ (err).notSent === "terminal") return fail("terminal", TERMINAL_MESSAGE);
          if (/** @type {ExecError} */ (err).notSent === "focus-moved") {
            return fail(
              "unavailable",
              "The window with the keyboard changed before Copy was sent, so Earheart didn't send it"
            );
          }
          return fail("unavailable", UNKNOWN_WINDOW_MESSAGE);
        }
        if (/** @type {ExecError} */ (err).killed) return fail("timeout", "The app didn't answer the copy in time");

        return fail("unavailable", "Couldn't copy the selection from this app");
      }
      const deadline = Date.now() + copyTimeoutMs;
      let text = marker;
      while (Date.now() < deadline) {
        if (signal?.aborted) return fail("cancelled", "Cancelled");
        text = await clipboard.readText();
        // "" is no answer yet: on Windows a read comes back empty while the
        // app that is copying holds the clipboard open.
        if (text !== marker && text !== "") break;
        await sleep(POLL_MS);
      }
      ours.push(text);
      if (text === marker) return fail("empty", "Nothing is selected, or the app doesn't allow copying it");
      if (text === "") return fail("empty", "Nothing is selected");
      answered = true;
      if (text.trim() === "") return fail("empty", "Nothing is selected");
      return checked(text);
    } finally {
      const restored = await restoreIfOurs(snap, ours);
      if (copySent && !answered && restored && lateCopyMs > 0) loan.done = watchLateCopy(snap);
    }
  }

  return { capture, settle };
}

module.exports = { createSelectionCapture };
