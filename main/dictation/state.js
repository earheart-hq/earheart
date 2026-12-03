// The dictation state machine, as data: every state, every event, and the one
// table of which event moves which state where. Pure — no Electron, no timers,
// no I/O — so the table can be tested on its own and read in one place.
//
// The main path (TRANSITIONS below is the whole truth):
//
//   idle ─start─▶ starting ─overlayReady─▶ recording ─stop─▶ stopping
//        ─captured─▶ processing ─deliver─▶ delivering ─finish─▶ idle
//
//   idle ─retry─▶ retrying ─process─▶ processing   (a held failed take)
//
// Every live state can fall back to idle: the overlay failing to load, the
// overlay cancelling or erroring, its renderer dying, a stop it never answers
// (stopTimeout), and `cancel`, which is allowed from every state.
//
// What is deliberately NOT a state: pause (the overlay owns it and main never
// hears about it), and a failed take held for retry (data in failed-take.js,
// orthogonal to dictating — a held take survives new takes). Waiting for the
// overlay to run that take IS a state: "retrying".
//
// The rest of the app sees only the coarse phase (`phaseOf`): "idle",
// "recording" or "processing" — the values getState()/onStateChange have
// always carried, which the tray, updater, hotkeys and Commands compare.

const PHASE = Object.freeze({
  idle: "idle",
  retrying: "idle", // a retry waiting on the overlay: nothing is live yet
  starting: "recording", // the take is reserved; the overlay is still loading
  recording: "recording",
  stopping: "recording", // record:stop sent; waiting for the overlay's answer
  processing: "processing",
  delivering: "processing",
});

const STATES = Object.freeze(Object.keys(PHASE));

// state → event → next state. Anything not listed is not a transition.
const TRANSITIONS = Object.freeze({
  idle: Object.freeze({ start: "starting", retry: "retrying", cancel: "idle" }),
  retrying: Object.freeze({
    start: "starting", // a new dictation supersedes the waiting retry
    process: "processing", // the overlay is ready and the take is still held
    release: "idle", // the overlay is ready but the take is gone
    overlayFailed: "idle",
    cancel: "idle",
  }),
  starting: Object.freeze({
    overlayReady: "recording",
    overlayFailed: "idle",
    rendererGone: "idle",
    cancel: "idle",
  }),
  recording: Object.freeze({
    stop: "stopping",
    captured: "processing", // the overlay stopped on its own (✕ key, length cap)
    overlayCancelled: "idle",
    overlayError: "idle",
    rendererGone: "idle",
    cancel: "idle",
  }),
  stopping: Object.freeze({
    stop: "stopping", // a repeated press: still waiting on the same answer
    captured: "processing",
    overlayCancelled: "idle",
    overlayError: "idle",
    rendererGone: "idle",
    stopTimeout: "idle",
    cancel: "idle",
  }),
  processing: Object.freeze({ deliver: "delivering", finish: "idle", cancel: "idle" }),
  delivering: Object.freeze({ finish: "idle", cancel: "idle" }),
});

/** @typedef {"idle" | "recording" | "processing"} DictationPhase */
/** @typedef {Readonly<Record<string, Readonly<Record<string, string>>>>} TransitionTable */
/** @typedef {Readonly<Record<string, DictationPhase>>} PhaseTable */

const EVENTS = Object.freeze([...new Set(Object.values(TRANSITIONS).flatMap((row) => Object.keys(row)))]);

class InvalidTransition extends Error {
  /**
   * @param {string} state
   * @param {string} event
   */
  constructor(state, event) {
    super(`dictation: no transition for "${event}" in state "${state}"`);
    this.name = "InvalidTransition";
    this.state = state;
    this.event = event;
  }
}

/**
 * @param {string} state
 * @param {string} event
 * @returns {boolean}
 */
function can(state, event) {
  return Object.hasOwn(TRANSITIONS, state) && Object.hasOwn(/** @type {TransitionTable} */ (TRANSITIONS)[state], event);
}

// The next state, or a throw: an unlisted pair is a bug in the caller.
/**
 * @param {string} state
 * @param {string} event
 * @returns {string}
 */
function transition(state, event) {
  if (!can(state, event)) throw new InvalidTransition(state, event);
  return /** @type {TransitionTable} */ (TRANSITIONS)[state][event];
}

/**
 * @param {string} state
 * @returns {DictationPhase}
 */
function phaseOf(state) {
  return /** @type {PhaseTable} */ (PHASE)[state];
}

// A tiny driver around the table. `dispatch` applies an event and reports
// whether it did; a rejected event is logged and ignored, leaving the state
// as it was and calling nobody. `onTransition(prev, next, event)` runs after
// every applied event, same-state ones included (the caller decides what a
// self-transition means).
/**
 * @param {{ initial?: string, onTransition?: (prev: string, next: string, event: string) => void, logger?: { warn: (msg: string) => void } | null }} [options]
 */
function createStateMachine({ initial = "idle", onTransition = () => {}, logger = null } = {}) {
  if (!Object.hasOwn(PHASE, initial)) throw new Error(`dictation: unknown state "${initial}"`);
  let state = initial;
  return {
    get state() {
      return state;
    },
    phase: () => /** @type {PhaseTable} */ (PHASE)[state],
    /** @param {...string} states */
    is: (...states) => states.includes(state),
    /** @param {string} event */
    can: (event) => can(state, event),
    /** @param {string} event */
    dispatch(event) {
      let next;
      try {
        next = transition(state, event);
      } catch (err) {
        logger?.warn(/** @type {Error} */ (err).message);
        return false;
      }
      const prev = state;
      state = next;
      onTransition(prev, next, event);
      return true;
    },
  };
}

module.exports = {
  STATES,
  EVENTS,
  TRANSITIONS,
  PHASE,
  InvalidTransition,
  can,
  transition,
  phaseOf,
  createStateMachine,
};
