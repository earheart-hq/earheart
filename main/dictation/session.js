// The live dictation's identity: its session id, where it is in the state
// machine (state.js), what it is for, and the listeners that follow it.
//
// Every dictation gets a session id that is echoed back in overlay IPC
// messages. Events from a torn-down session (late cancels, slow renderers)
// are ignored instead of corrupting the current one: `sid` changes on every
// new take, retry and cancel.

const { createStateMachine, phaseOf } = require("./state");
const { emit } = require("../util/emit");

// `onTransition(prev, next)` runs for every applied move, before anything
// else; `onPhase(phase)` runs when the public phase changes, before the
// state listeners hear of it.
/**
 * @param {{
 *   logger: { warn: (...args: any[]) => void },
 *   onTransition?: (prev: string, next: string) => void,
 *   onPhase?: (phase: string) => void,
 * }} options
 */
function createSession({ logger, onTransition = () => {}, onPhase = () => {} }) {
  const stateListeners = new Set();
  const captureListeners = new Set();

  const session = {
    sid: 0, // current dictation session id
    // What the current take is for. "dictation" is everything the user
    // normally does; "command" (#344) is a voice command, whose recording and
    // speech-to-text run here but whose transcript is HANDED to the command
    // session instead of being cleaned up, aliased, saved or delivered. Set
    // per take in startRecording and never inferred from the audio or the
    // words. The handlers are the command session's { onTranscript, onEnd };
    // each take reports exactly one of them (endCommand).
    purpose: "dictation",
    commandHandlers: null,
    abortController: null,
    capturing: false,
    machine: null,
  };

  // Every applied transition lands here. Everything but `onTransition`
  // follows the public phase, and only when it changes: a self-transition (a
  // cancel while idle, a second stop) and a move within a phase (starting →
  // recording, processing → delivering) notify nobody.
  session.machine = createStateMachine({
    logger,
    onTransition: (prev, next) => {
      onTransition(prev, next);
      const before = phaseOf(prev);
      const after = phaseOf(next);
      if (before === after) return;
      // Capture ends with the recording phase, whichever way it leaves.
      if (after !== "recording") setCapturing(false);
      onPhase(after);
      // A throwing listener (the tray, say) must neither silence the rest nor
      // abort the transition that is already applied (audit M7).
      emit(stateListeners, [after], logger, "state");
    },
  });

  // Whether the overlay's microphone is capturing right now: from its first
  // samples, off while paused, back on resume, off when the track ends or the
  // recording phase is left (stop, cancel, error, renderer gone). Audio
  // ducking (main/ducking/) follows it. Listeners run synchronously and must
  // not throw into the state machine.
  function setCapturing(live) {
    if (session.capturing === live) return;
    session.capturing = live;
    emit(captureListeners, [live], logger, "capture");
  }

  // Report the end of a command take that produced no transcript (cancelled,
  // failed, heard nothing). Once only: the handlers are released as they fire.
  function endCommand(sid, reason, message) {
    if (session.purpose !== "command" || !session.commandHandlers) return;
    const handlers = session.commandHandlers;
    session.commandHandlers = null;
    handlers.onEnd(sid, reason, message);
  }

  // The fine-grained state (state.js), read live.
  Object.defineProperty(session, "state", { get: () => session.machine.state });
  return Object.assign(session, {
    // The public phase: "idle", "recording" or "processing".
    phase: () => session.machine.phase(),
    dispatch: (event) => session.machine.dispatch(event),
    can: (event) => session.machine.can(event),
    // A new session id: the old one's late events become stale.
    next: () => ++session.sid,
    isCurrent: (sid) => sid === session.sid,
    setCapturing,
    endCommand,
    // Each returns its unsubscribe, like settings.onChanged.
    onStateChange: (listener) => subscribe(stateListeners, listener),
    onCaptureChange: (listener) => subscribe(captureListeners, listener),
  });
}

function subscribe(set, listener) {
  set.add(listener);
  return () => set.delete(listener);
}

module.exports = { createSession };
