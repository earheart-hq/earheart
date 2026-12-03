// The voice command state machine (#344), free of Electron so every race in it
// can be tested: record while capturing the selection, take the instruction (the
// dictation pipeline's recorder and STT, handed over before cleanup), run the
// transform, then show input and output for an explicit Apply or Copy.
//
//   idle ─begin─▶ recording (+ selection capture) ─▶ transcribing ─▶ transforming ─▶ ready ─apply─▶ applying ─▶ applied
//   Cancel ends any active stage; a failure keeps the card for Retry or Speak again.
//   A blocked Apply returns to ready with a note.
//
// Rules this file exists to keep:
//  * Every call from outside carries the command id; a new command bumps it,
//    so a stale window, a late transform result or a cancelled recording can
//    never act on the current one.
//  * The spoken instruction and the captured selection stay on screen through
//    any failure. Nothing is ever pasted except a validated, non-empty,
//    complete transform output, by an explicit Apply, over a target that is
//    still the one the selection was captured from.
//  * Content (selection, instruction, output) is never logged.

const {
  MAX_INSTRUCTION_CHARS,
  TRANSFORM_TRUNCATED_MESSAGE,
  TRANSFORM_EMPTY_MESSAGE,
  transformError,
} = require("../util/transform-turn");
const { describeError } = require("../error-text");
// By code (the engine worker and the facade send one) or the platform's
// AbortError; never by message.
const { isCancelled: isAbort } = require("../util/cancelled");

const BUSY = new Set(["capturing", "recording", "transcribing", "transforming", "applying"]);

/**
 * A transform's failure, as thrown: transformError's `code`, or anything else.
 *
 * @typedef {{code?: string, message?: string} | null | undefined} TransformFailure
 */

/**
 * How a transform error is shown and whether another try could help.
 *
 * @param {unknown} err
 * @param {{timedOut: boolean, timeoutMs: number}} how
 * @returns {{kind: string, message: string}}
 */
function classify(err, { timedOut, timeoutMs }) {
  if (timedOut) {
    return { kind: "timeout", message: `The command took longer than ${Math.round(timeoutMs / 1000)} s` };
  }
  if (isAbort(err)) {
    return { kind: "failed", message: "The command was interrupted. Retry when dictation has finished." };
  }
  // Every source of these (the engine worker, the facade, the remote client,
  // runTransform below) throws transformError: by code, never by message.
  if (/** @type {TransformFailure} */ (err)?.code === "TRANSFORM_TRUNCATED")
    return { kind: "truncated", message: TRANSFORM_TRUNCATED_MESSAGE };
  if (/** @type {TransformFailure} */ (err)?.code === "TRANSFORM_EMPTY")
    return { kind: "empty", message: TRANSFORM_EMPTY_MESSAGE };
  // Anything else is shown as keyed text (error-text.js); the raw message
  // is for the log.
  if (/** @type {TransformFailure} */ (err)?.code === "SERVICE_TIMEOUT")
    return { kind: "timeout", message: describeError(err) };
  return { kind: "failed", message: describeError(err) };
}

/**
 * One command's data, from begin until it ends or the next begins.
 *
 * @typedef {object} Command
 * @property {number} id
 * @property {string} phase
 * @property {Record<string, any>} config  settings.commands, as read at begin
 * @property {boolean} remote
 * @property {string} selection
 * @property {string|null} instruction
 * @property {string|null} output
 * @property {{kind: string, message: string}|null} error
 * @property {string|null} notice
 * @property {string|null} captureNote
 * @property {{id: string, label?: string}|null} target
 * @property {string|null} targetNote
 * @property {number|null} recordingSid
 * @property {boolean} contextReady
 * @property {AbortController} abort
 * @property {number} run
 * @property {boolean} [recordingFailed] the recorder never started
 * @property {boolean} [draftAtCursor]   nothing was selected: Apply pastes at the cursor
 * @property {string} [unreadable]       a selection exists but couldn't be read: Copy only
 * @property {AbortController} [runAbort] the transform or Apply in flight
 */

/**
 * What the pipeline reports about a command's take (main/dictation): the
 * transcript, or how the take ended without one. Each take reports one.
 *
 * @typedef {object} CommandHandlers
 * @property {(sid: number, text: string) => void} onTranscript
 * @property {(sid: number, reason: string, message?: string) => void} onEnd
 */

/**
 * @param {object} deps
 * @param {() => Record<string, any>} deps.getConfig        settings.commands (read per command)
 * @param {{capture(signal?: AbortSignal): Promise<import("./selection").CaptureResult>, settle?(): void}} deps.selection  settle(): Earheart is about to write the clipboard
 * @param {{captureSupport(): {ok: boolean, reason?: string}, fingerprintSupport(): {ok: boolean, reason?: string}, fingerprint(signal?: AbortSignal): Promise<{id: string, label?: string}|null>}} deps.platform
 * @param {(request: {instruction: string, selection: string}, signal: AbortSignal) => Promise<string>} deps.transform
 * @param {(handlers: CommandHandlers) => number|false} deps.startRecording  pipeline: returns the recording sid
 * @param {() => void} deps.stopRecording
 * @param {() => void} deps.cancelRecording
 * @param {(text: string) => Promise<void>} deps.writeClipboard
 * @param {(text: string, signal: AbortSignal) => Promise<{method: string, note?: string}>} deps.paste  replaces the selection
 * @param {(view: IpcCommandView|null) => void} deps.onView  the card's view (command:state)
 * @param {{info(...a: any[]): void, warn(...a: any[]): void}} [deps.logger]
 */
function createCommandSession(deps) {
  const log = deps.logger || { info() {}, warn() {} };
  let id = 0;
  /** @type {Command|null} */
  let cmd = null; // the current command's data; null when idle

  /** @returns {IpcCommandView | null} */
  const view = () => {
    if (!cmd) return null;
    const apply = applyState();
    return {
      id: cmd.id,
      phase: cmd.phase,
      mode: cmd.selection ? "rewrite" : "draft",
      selection: cmd.selection,
      instruction: cmd.instruction,
      output: cmd.output,
      error: cmd.error,
      notice: cmd.notice,
      captureNote: cmd.captureNote,
      selectionPending: !cmd.contextReady && !cmd.recordingFailed,
      remote: cmd.remote,
      canApply: cmd.phase === "ready" && apply.ok,
      applyNote: cmd.phase === "ready" && !apply.ok ? apply.reason : null,
      canCopy: cmd.output !== null,
      canRetry: (cmd.phase === "failed" || cmd.phase === "ready") && cmd.instruction !== null && !cmd.recordingFailed,
    };
  };
  const push = () => deps.onView(view());

  /** @returns {{ok: true, reason?: undefined} | {ok: false, reason: string | null}} */
  function applyState() {
    if (!cmd || cmd.output === null) return { ok: false, reason: null };
    if (!cmd.config.allowApply)
      return {
        ok: false,
        reason: "Apply is turned off in Settings → Dictation → Voice commands. Copy the result instead.",
      };
    if (!cmd.target)
      return {
        ok: false,
        reason: cmd.targetNote || "This window can't be identified, so the result can only be copied.",
      };
    return { ok: true };
  }

  // Only called while `cmd` is the command being changed: every caller has
  // just checked it (or set it).
  /** @param {Partial<Command>} patch */
  function set(patch) {
    Object.assign(/** @type {Command} */ (cmd), patch);
    push();
  }

  // The command everything below acts on, or null when `commandId` is stale.
  /** @type {(commandId: number) => Command | null} */
  const current = (commandId) => (cmd && cmd.id === commandId ? cmd : null);

  /** @param {Command} c */
  function teardown(c) {
    c.abort?.abort();
  }

  /** Start a command. A command still running is cancelled first. */
  async function begin() {
    if (cmd && cmd.phase === "recording") {
      deps.stopRecording();
      set({ phase: "transcribing" });
      return { ok: true, stopped: true };
    }
    if (cmd && BUSY.has(cmd.phase)) return { ok: false, busy: true };
    if (cmd) teardown(cmd);
    const config = deps.getConfig();
    /** @type {Command} */
    const c = {
      id: ++id,
      phase: "capturing",
      config,
      remote: config.engine === "remote",
      selection: "",
      instruction: null,
      output: null,
      error: null,
      notice: null,
      captureNote: null,
      target: null,
      targetNote: null,
      recordingSid: null,
      contextReady: false,
      abort: new AbortController(),
      run: 0,
    };
    cmd = c;
    push();
    const { signal } = c.abort;

    // Start the shared recorder before any native Copy or window probes.
    // Those async operations can take seconds; speech must not wait for them.
    const sid = deps.startRecording({
      onTranscript: (rsid, text) => onTranscript(c, rsid, text),
      onEnd: (rsid, reason, message) => onRecordingEnd(c, rsid, reason, message),
    });
    if (cmd !== c) return { ok: false, cancelled: true };
    if (sid === false) {
      // The pipeline is busy or the speech model isn't ready; it said why.
      set({
        phase: "failed",
        error: {
          kind: "no-recording",
          message: "Couldn't start recording. Check that the speech model is ready and that no dictation is running.",
        },
      });
      c.recordingFailed = true;
      push();
      return { ok: false };
    }
    c.recordingSid = sid;
    set({ phase: "recording" });

    // 1. The selection. A failure is not fatal: it becomes a draft from the
    //    brief, said plainly on the card, unless the user cancels.
    const fp = deps.platform.fingerprintSupport();
    try {
      const captured = await deps.selection.capture(signal);
      if (cmd !== c || signal.aborted) return { ok: false, cancelled: true };
      // A capture that is ok carries its text; one that isn't, its message.
      if (captured.ok) c.selection = /** @type {string} */ (captured.text);
      else if (captured.reason === "cancelled") {
        cancel(c.id);
        return { ok: false, cancelled: true };
      } else {
        c.captureNote = /** @type {string} */ (captured.message);
        // Only a genuinely empty selection makes this a draft that may be
        // pasted. If the selection (or a secure field) exists but couldn't be
        // read, a draft pasted there would overwrite it: Copy only.
        if (captured.reason === "empty") c.draftAtCursor = true;
        else c.unreadable = captured.message;
      }
      log.info(`command ${c.id}: selection ${captured.ok ? "captured" : `unavailable (${captured.reason})`}`);

      // 2. Who is focused right now: the only place Apply may paste later.
      if (c.unreadable) {
        c.targetNote = `${c.unreadable}. The result can only be copied, not pasted over it.`;
      } else if (fp.ok) {
        const found = await deps.platform.fingerprint(signal);
        if (cmd !== c || signal.aborted) return { ok: false, cancelled: true };
        if (found) c.target = found;
        else c.targetNote = "Couldn't identify the focused window, so the result can only be copied.";
      } else {
        // fingerprintSupport always says why it can't.
        c.targetNote = /** @type {string} */ (fp.reason);
      }
    } catch (err) {
      if (cmd !== c || signal.aborted) return { ok: false, cancelled: true };
      if (isAbort(err)) {
        cancel(c.id);
        return { ok: false, cancelled: true };
      }
      c.captureNote = "Couldn't read the selection";
      log.warn(`command ${c.id}: capture failed: ${/** @type {Error} */ (err).message}`);
    }

    c.contextReady = true;
    // A short take may already be transcribed. Generate only once both the
    // instruction and its selection/target are ready, without reviving a
    // cancelled or failed recording.
    if (c.instruction !== null && !c.recordingFailed) startTransform(c);
    else push();
    return { ok: true, id: c.id };
  }

  /**
   * @param {Command} c
   * @param {number} rsid
   * @param {string} reason
   * @param {string} [message]
   */
  function onRecordingEnd(c, rsid, reason, message) {
    if (cmd !== c || c.recordingSid !== rsid || c.phase === "ready") return;
    c.recordingSid = null;
    if (reason === "cancelled") {
      // The user cancelled the take from the overlay: the whole command ends.
      cancel(c.id, { fromRecording: true });
      return;
    }
    c.recordingFailed = true;
    set({
      phase: "failed",
      error: {
        kind: reason === "empty" ? "empty-speech" : "stt",
        message:
          reason === "empty" ? "No speech was heard. Try again." : message || "The recording couldn't be transcribed",
      },
    });
  }

  /**
   * @param {Command} c
   * @param {number} rsid
   * @param {string} text
   */
  function onTranscript(c, rsid, text) {
    if (cmd !== c || c.recordingSid !== rsid) return;
    const instruction = String(text || "")
      .trim()
      .slice(0, MAX_INSTRUCTION_CHARS);
    if (!instruction) {
      onRecordingEnd(c, rsid, "empty");
      return;
    }
    c.recordingSid = null;
    c.instruction = instruction;
    // Keep the command busy even if STT wins the race with selection capture.
    if (c.contextReady) startTransform(c);
    else set({ phase: "transcribing" });
  }

  // Every caller fires and forgets. runTransform shows its own failures; one
  // it can't (the card's update throwing) is logged, never left unhandled.
  /** @param {Command} c */
  function startTransform(c) {
    runTransform(c).catch((err) =>
      log.warn(`command ${c.id}: transform could not finish: ${String(err?.message).slice(0, 200)}`)
    );
  }

  // Only started once the instruction is in (every caller checks it).
  /** @param {Command} c */
  async function runTransform(c) {
    const token = ++c.run;
    const control = new AbortController();
    c.runAbort = control;
    const timeoutMs = c.config.timeoutMs || 120000;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([c.abort.signal, control.signal, timeout]);
    c.error = null;
    c.output = null;
    c.notice = null;
    set({ phase: "transforming" });
    try {
      const text = await deps.transform(
        { instruction: /** @type {string} */ (c.instruction), selection: c.selection },
        signal
      );
      // A cancel, a retry or a newer command got here first: this result is dead.
      if (cmd !== c || c.run !== token || signal.aborted) return;
      if (typeof text !== "string" || text.trim() === "") throw transformError("TRANSFORM_EMPTY");
      log.info(`command ${c.id}: result ready`);
      set({ phase: "ready", output: text });
    } catch (err) {
      if (cmd !== c || c.run !== token) return;
      const timedOut = timeout.aborted && !c.abort.signal.aborted && !control.signal.aborted;
      // Only our own cancellation ends the command silently. Other work can
      // interrupt the shared worker while this command is still active.
      if (!timedOut && signal.aborted) return;
      const { kind, message } = classify(err, { timedOut, timeoutMs });
      // The card shows keyed text; the raw message (a service's or the
      // engine's own words, never the selection or the instruction) is logged.
      log.warn(
        `command ${c.id}: transform failed (${kind}): ${String(/** @type {TransformFailure} */ (err)?.message).slice(0, 200)}`
      );
      set({ phase: "failed", output: null, error: { kind, message } });
    }
  }

  /**
   * Cancel at whatever stage the command is in. The selection is never touched.
   *
   * @param {number} commandId
   * @param {{fromRecording?: boolean}} [options]
   */
  function cancel(commandId, { fromRecording = false } = {}) {
    const c = current(commandId);
    if (!c) return { ok: false, stale: true };
    const wasRecording = c.recordingSid !== null && (c.phase === "recording" || c.phase === "transcribing");
    teardown(c);
    c.run++;
    c.runAbort?.abort();
    cmd = null;
    deps.onView(null);
    if (wasRecording && !fromRecording) deps.cancelRecording();
    log.info(`command ${c.id}: cancelled`);
    return { ok: true };
  }

  /** @param {number} commandId */
  function stop(commandId) {
    const c = current(commandId);
    if (c?.phase !== "recording") return { ok: false, stale: !c };
    deps.stopRecording();
    set({ phase: "transcribing" });
    return { ok: true };
  }

  // The recording was stopped by another route (the dictation hotkey, the
  // overlay) and is now being transcribed.
  function markTranscribing() {
    if (cmd && cmd.phase === "recording") set({ phase: "transcribing" });
  }

  /**
   * "Speak again" after a failure: a whole new command (new id, fresh capture).
   *
   * @param {number} commandId
   */
  function restart(commandId) {
    const c = current(commandId);
    if (!c) return Promise.resolve({ ok: false, stale: true });
    if (BUSY.has(c.phase)) return Promise.resolve({ ok: false, busy: true });
    return begin();
  }

  /** @param {number} commandId */
  function retry(commandId) {
    const c = current(commandId);
    if (!c || c.instruction === null || (c.phase !== "failed" && c.phase !== "ready")) return { ok: false, stale: !c };
    startTransform(c);
    return { ok: true };
  }

  /** @param {number} commandId */
  async function copy(commandId) {
    const c = current(commandId);
    if (!c || c.output === null || (c.phase !== "ready" && c.phase !== "applied")) return { ok: false, stale: !c };
    deps.selection.settle?.(); // our own write is no late copy to undo
    await deps.writeClipboard(c.output);
    set({ notice: "Copied to the clipboard" });
    return { ok: true };
  }

  /**
   * Replace the selection with the result, if and only if it is safe: the
   * output is complete, Apply is allowed, the focused window is still the one
   * the selection came from and (for a rewrite) the selection there is still
   * the text on the card. Anything else leaves the target alone and offers
   * Copy.
   *
   * @param {number} commandId
   */
  async function apply(commandId) {
    const c = current(commandId);
    if (c?.phase !== "ready" || c.output === null) return { ok: false, stale: !c };
    const state = applyState();
    if (!state.ok) return { ok: false, blocked: true, reason: state.reason };
    c.phase = "applying";
    push();
    const control = new AbortController();
    c.runAbort = control;
    const signal = AbortSignal.any([c.abort.signal, control.signal]);
    /** @param {string} notice */
    const blocked = (notice) => {
      if (cmd !== c) return { ok: false, stale: true };
      set({ phase: "ready", notice, target: null, targetNote: notice });
      log.warn(`command ${c.id}: apply blocked`);
      return { ok: false, blocked: true, reason: notice };
    };
    const DRIFT =
      "The window or selection changed since it was captured, so nothing was replaced. Copy the result instead.";
    try {
      const now = await deps.platform.fingerprint(signal);
      if (cmd !== c || signal.aborted) return { ok: false, cancelled: true };
      // The phase is "ready" with Apply allowed (applyState), so a target was found.
      if (!now || now.id !== /** @type {{id: string}} */ (c.target).id) return blocked(DRIFT);
      if (c.selection) {
        const again = await deps.selection.capture(signal);
        if (cmd !== c || signal.aborted) return { ok: false, cancelled: true };
        if (!again.ok || again.text !== c.selection) return blocked(DRIFT);
      }
      if (c.draftAtCursor) {
        // A draft goes in at the cursor; make sure nothing has been selected
        // there since, which the paste would replace.
        const again = await deps.selection.capture(signal);
        if (cmd !== c || signal.aborted) return { ok: false, cancelled: true };
        if (again.ok || again.reason !== "empty") return blocked(DRIFT);
      }
      deps.selection.settle?.(); // the paste writes the clipboard: no late copy to undo
      const result = await deps.paste(c.output, signal);
      if (cmd !== c || signal.aborted || result.method === "cancelled") return { ok: false, cancelled: true };
      if (result.method === "paste" || result.method === "paste-copy") {
        set({ phase: "applied", notice: "Replaced the selection" });
        log.info(`command ${c.id}: applied`);
        return { ok: true };
      }
      // The paste didn't happen. The text is on the clipboard unless another app
      // took it over; say which, and keep the result on screen.
      const copied = result.method !== "clipboard-changed";
      set({
        phase: "ready",
        notice: copied
          ? `Couldn't paste (${result.note || "paste failed"}); the result is on the clipboard.`
          : "Another app changed the clipboard, so nothing was pasted. Use Copy.",
      });
      return { ok: false, blocked: true };
    } catch (err) {
      if (cmd !== c || signal.aborted || isAbort(err)) return { ok: false, cancelled: true };
      log.warn(`command ${c.id}: apply failed: ${/** @type {Error} */ (err).message}`);
      set({ phase: "ready", notice: "Couldn't apply the result. Use Copy instead." });
      return { ok: false };
    } finally {
      if (cmd === c && c.phase === "applying") set({ phase: "ready" });
    }
  }

  /** Window closed or app quitting: end whatever is running. */
  function dispose() {
    if (!cmd) return;
    const wasRecording = cmd.recordingSid !== null && (cmd.phase === "recording" || cmd.phase === "transcribing");
    teardown(cmd);
    cmd.run++;
    cmd.runAbort?.abort();
    cmd = null;
    if (wasRecording) deps.cancelRecording();
  }

  return {
    begin,
    restart,
    markTranscribing,
    cancel,
    stop,
    retry,
    copy,
    apply,
    dispose,
    get: (/** @type {number} */ commandId) => (current(commandId) ? view() : null),

    peek: view,
    isActive: () => cmd !== null,
    isRecording: () => cmd?.phase === "recording",
  };
}

module.exports = { createCommandSession, classify, BUSY };
