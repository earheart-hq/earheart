// The dictation state machine's transition table (main/dictation/state.js).
// The expected table is written out here independently, so a change to the
// production table has to be made twice, on purpose: every allowed pair moves
// where it says, and every other (state, event) pair is refused.

const { test } = require("node:test");
const assert = require("node:assert");
const {
  STATES,
  EVENTS,
  PHASE,
  InvalidTransition,
  can,
  transition,
  phaseOf,
  createStateMachine,
} = require("../main/dictation/state");

const EXPECTED = {
  idle: { start: "starting", retry: "retrying", cancel: "idle" },
  retrying: { start: "starting", process: "processing", release: "idle", overlayFailed: "idle", cancel: "idle" },
  starting: { overlayReady: "recording", overlayFailed: "idle", rendererGone: "idle", cancel: "idle" },
  recording: {
    stop: "stopping",
    captured: "processing",
    overlayCancelled: "idle",
    overlayError: "idle",
    rendererGone: "idle",
    cancel: "idle",
  },
  stopping: {
    stop: "stopping",
    captured: "processing",
    overlayCancelled: "idle",
    overlayError: "idle",
    rendererGone: "idle",
    stopTimeout: "idle",
    cancel: "idle",
  },
  processing: { deliver: "delivering", finish: "idle", cancel: "idle" },
  delivering: { finish: "idle", cancel: "idle" },
};

test("dictation state: the states and events are exactly the expected ones", () => {
  assert.deepStrictEqual([...STATES].sort(), Object.keys(EXPECTED).sort());
  const events = new Set(Object.values(EXPECTED).flatMap((row) => Object.keys(row)));
  assert.deepStrictEqual([...EVENTS].sort(), [...events].sort());
});

test("dictation state: every allowed transition lands where the table says", () => {
  for (const [state, row] of Object.entries(EXPECTED)) {
    for (const [event, next] of Object.entries(row)) {
      assert.strictEqual(can(state, event), true, `${state} --${event}-->`);
      assert.strictEqual(transition(state, event), next, `${state} --${event}--> ${next}`);
    }
  }
});

test("dictation state: every other (state, event) pair is refused", () => {
  let refused = 0;
  for (const state of STATES) {
    for (const event of EVENTS) {
      if (Object.hasOwn(EXPECTED[state], event)) continue;
      assert.strictEqual(can(state, event), false, `${state} --${event}--> must not exist`);
      assert.throws(
        () => transition(state, event),
        (err) => err instanceof InvalidTransition && err.state === state && err.event === event,
      );
      refused += 1;
    }
  }
  assert.ok(refused > 0);
  // Unknown names are refused too, including Object.prototype keys.
  for (const [state, event] of [["idle", "bogus"], ["nope", "start"], ["idle", "toString"], ["constructor", "start"]]) {
    assert.strictEqual(can(state, event), false);
    assert.throws(() => transition(state, event), InvalidTransition);
  }
});

test("dictation state: cancel reaches idle from every state", () => {
  for (const state of STATES) assert.strictEqual(transition(state, "cancel"), "idle", state);
});

test("dictation state: every state is reachable from idle and can get back to it", () => {
  const reach = (from) => {
    const seen = new Set([from]);
    const queue = [from];
    while (queue.length) {
      const state = queue.shift();
      for (const next of Object.values(EXPECTED[state])) if (!seen.has(next)) seen.add(next) && queue.push(next);
    }
    return seen;
  };
  assert.deepStrictEqual([...reach("idle")].sort(), [...STATES].sort());
  for (const state of STATES) assert.ok(reach(state).has("idle"), `${state} can return to idle`);
});

test("dictation state: the public phase keeps the three values the app has always seen", () => {
  assert.deepStrictEqual(
    Object.fromEntries(STATES.map((s) => [s, phaseOf(s)])),
    {
      idle: "idle",
      retrying: "idle",
      starting: "recording",
      recording: "recording",
      stopping: "recording",
      processing: "processing",
      delivering: "processing",
    },
  );
  assert.deepStrictEqual(new Set(Object.values(PHASE)), new Set(["idle", "recording", "processing"]));
});

test("dictation state machine: applied events report the move", () => {
  const moves = [];
  const machine = createStateMachine({ onTransition: (...move) => moves.push(move) });
  assert.strictEqual(machine.state, "idle");
  assert.strictEqual(machine.dispatch("start"), true);
  assert.strictEqual(machine.dispatch("overlayReady"), true);
  assert.strictEqual(machine.phase(), "recording");
  assert.strictEqual(machine.dispatch("stop"), true);
  assert.strictEqual(machine.dispatch("stop"), true, "a repeated stop is a self-transition");
  assert.strictEqual(machine.is("stopping", "recording"), true);
  assert.strictEqual(machine.dispatch("captured"), true);
  assert.strictEqual(machine.dispatch("finish"), true);
  assert.deepStrictEqual(moves, [
    ["idle", "starting", "start"],
    ["starting", "recording", "overlayReady"],
    ["recording", "stopping", "stop"],
    ["stopping", "stopping", "stop"],
    ["stopping", "processing", "captured"],
    ["processing", "idle", "finish"],
  ]);
});

test("dictation state machine: a rejected event is logged and changes nothing", () => {
  const warnings = [];
  const moves = [];
  const machine = createStateMachine({
    onTransition: (...move) => moves.push(move),
    logger: { warn: (msg) => warnings.push(msg) },
  });
  machine.dispatch("start");
  moves.length = 0;
  for (const event of ["captured", "finish", "deliver", "bogus"]) {
    assert.strictEqual(machine.dispatch(event), false, event);
    assert.strictEqual(machine.state, "starting", `${event} left the state alone`);
  }
  assert.deepStrictEqual(moves, [], "no listener ran for a rejected event");
  assert.strictEqual(warnings.length, 4);
  assert.match(warnings[0], /"captured" in state "starting"/);
  // And the machine still works afterwards.
  assert.strictEqual(machine.dispatch("overlayReady"), true);
  assert.strictEqual(machine.state, "recording");
});

test("dictation state machine: an unknown initial state is refused", () => {
  assert.throws(() => createStateMachine({ initial: "paused" }), /unknown state/);
});
