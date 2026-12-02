// Audit M7: one throwing subscriber must not stop the rest, nor break what
// notified it. Each listener fan-out in main runs every listener in its own
// try/catch and logs the failure.

const { test } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { withStubs, stubModules } = require("./helpers/stub-modules");
const { emit } = require("../main/util/emit");

const boom = () => {
  throw new Error("listener blew up");
};

test("emit: every listener runs even when an earlier one throws, and each failure is logged", () => {
  const warnings = [];
  const heard = [];
  const alsoBoom = () => {
    throw new Error("second");
  };
  const listeners = new Set([boom, (a, b) => heard.push([a, b]), alsoBoom, (a) => heard.push([a])]);
  emit(listeners, [1, 2], { warn: (...args) => warnings.push(args) }, "test");
  assert.deepStrictEqual(heard, [[1, 2], [1]]);
  assert.strictEqual(warnings.length, 2);
  assert.match(String(warnings[0][0]), /test listener failed/);
});

test("emit: a listener that unsubscribes during the fan-out doesn't skip its neighbours", () => {
  const heard = [];
  const listeners = new Set();
  const once = () => {
    heard.push("once");
    listeners.delete(once);
  };
  listeners.add(once);
  listeners.add(() => heard.push("next"));
  emit(listeners, [], { warn() {} }, "test");
  assert.deepStrictEqual(heard, ["once", "next"]);
});

test("session: a throwing state listener neither skips later listeners nor breaks the transition", () => {
  const { createSession } = require("../main/dictation/session");
  const warnings = [];
  const session = createSession({ logger: { warn: (...args) => warnings.push(args) } });
  const heard = [];
  session.onStateChange(boom);
  session.onStateChange((phase) => heard.push(phase));
  let applied;
  assert.doesNotThrow(() => {
    applied = session.dispatch("start");
  });
  assert.strictEqual(applied, true);
  assert.strictEqual(session.state, "starting");
  assert.deepStrictEqual(heard, ["recording"]);
  assert.ok(warnings.some((w) => /state listener failed/.test(String(w[0]))));
});

test("session: onStateChange and onCaptureChange return an unsubscribe", () => {
  const { createSession } = require("../main/dictation/session");
  const session = createSession({ logger: { warn() {} } });
  const heard = [];
  const off = session.onStateChange((phase) => heard.push(phase));
  const offCapture = session.onCaptureChange((live) => heard.push(live));
  assert.strictEqual(typeof off, "function");
  assert.strictEqual(typeof offCapture, "function");
  off();
  offCapture();
  session.dispatch("start");
  session.setCapturing(true);
  assert.deepStrictEqual(heard, []);
});

test("failed-take retry: a throwing change listener doesn't skip later listeners", () => {
  const retryPath = require.resolve("../main/dictation/retry");
  const dir = path.dirname(retryPath);
  const resolveFrom = (spec) => require.resolve(spec, { paths: [dir] });
  const warnings = [];
  const { createFailedTakeRetry } = withStubs(
    {
      [resolveFrom("../windows")]: { sendToOverlay() {}, hideOverlay() {}, createOverlay() {}, showOverlay() {} },
      [resolveFrom("../util/logger")]: { warn: (...args) => warnings.push(args), info() {}, error() {} },
    },
    [retryPath, resolveFrom("./overlay-bridge")],
    () => require(retryPath)
  );
  const hold = createFailedTakeRetry({
    session: { phase: () => "idle" },
    blocked: () => false,
    beforeRun() {},
    runTake() {},
  });
  const heard = [];
  hold.onChange(boom);
  hold.onChange((info) => heard.push(info ? "held" : "released"));
  hold.failedTake.keep(Buffer.alloc(64));
  hold.discard();
  assert.deepStrictEqual(heard, ["held", "released"]);
  assert.ok(warnings.some((w) => /failed-take listener failed/.test(String(w[0]))));
});

test("engine host: a throwing exit listener doesn't skip later ones", async () => {
  const hostPath = require.resolve("../main/engines/host");
  const electronPath = require.resolve("electron", { paths: [path.dirname(hostPath)] });
  const child = {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    handlers: { message: [], exit: [] },
    postMessage() {},
    on(event, cb) {
      this.handlers[event].push(cb);
    },
    kill() {},
  };
  const restore = stubModules({ [electronPath]: { utilityProcess: { fork: () => child } } });
  try {
    delete require.cache[hostPath];
    const { createHost } = require(hostPath);
    const host = createHost();
    let exits = 0;
    host.onExit(boom);
    host.onExit(() => exits++);
    const pending = host.request("clean", {}, { timeoutMs: 10_000 });
    for (const cb of child.handlers.exit) cb(1);
    await assert.rejects(pending, (err) => err.code === "ENGINE_EXITED");
    assert.strictEqual(exits, 1);
  } finally {
    delete require.cache[hostPath];
    restore();
  }
});
