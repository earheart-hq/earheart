// Tests for main/util/cancelled.js: a cancelled stage is told apart by a stable
// error code, never by its English message, and coding it changes neither the
// user-facing text (error-text.js) nor the retry budget (util/retry.js).

const { test } = require("node:test");
const assert = require("node:assert");
const { cancelledError, isCancelled, CANCELLED } = require("../main/util/cancelled");
const { describeError } = require("../main/error-text");
const { attemptsFor } = require("../main/util/retry");

test("cancelledError carries the CANCELLED code and keeps its message and name", () => {
  const err = cancelledError("aborted");
  assert.ok(err instanceof Error);
  assert.strictEqual(err.code, CANCELLED);
  assert.strictEqual(err.code, "CANCELLED");
  assert.strictEqual(err.message, "aborted");
  assert.strictEqual(err.name, "Error");
  assert.strictEqual(cancelledError("cancelled").message, "cancelled");
});

test("isCancelled reads codes and the platform's AbortError, not message text", () => {
  assert.strictEqual(isCancelled(cancelledError("reworded entirely")), true);
  // The engine worker's cancel-clean error, as host.js rebuilds it.
  assert.strictEqual(isCancelled(Object.assign(new Error("any wording"), { code: "CLEANUP_CANCELLED" })), true);
  // fetch() and AbortSignal reject with a DOMException named AbortError.
  assert.strictEqual(isCancelled(AbortSignal.abort().reason), true);
  assert.strictEqual(isCancelled(Object.assign(new Error("operation interrupted"), { name: "AbortError" })), true);
  // The old message strings alone no longer classify.
  assert.strictEqual(isCancelled(new Error("aborted")), false);
  assert.strictEqual(isCancelled(new Error("cleanup cancelled")), false);
  assert.strictEqual(isCancelled(new Error("model load failed")), false);
  assert.strictEqual(isCancelled(Object.assign(new Error("x"), { code: "ENGINE_EXITED" })), false);
  assert.strictEqual(isCancelled(undefined), false);
  assert.strictEqual(isCancelled(null), false);
});

// Coding a cancellation must not change how it is described or retried: each
// coded error reads and retries exactly like the uncoded one it replaced.
for (const [label, coded, before] of [
  ["engines aborted", cancelledError("aborted"), new Error("aborted")],
  ["retranscription cancelled", cancelledError("cancelled"), new Error("cancelled")],
  [
    "worker cleanup cancelled",
    Object.assign(new Error("cleanup cancelled"), { name: "AbortError", code: "CLEANUP_CANCELLED" }),
    Object.assign(new Error("cleanup cancelled"), { name: "AbortError" }),
  ],
]) {
  test(`a coded cancellation (${label}) is described and retried as before`, () => {
    assert.strictEqual(describeError(coded), describeError(before));
    assert.strictEqual(attemptsFor(coded), attemptsFor(before));
    assert.strictEqual(attemptsFor(coded), 1, "a cancellation is never retried");
  });
}

// The live preview's chunk decode (main/dictation/transcribe.js) throws the
// coded error when its recording is cancelled mid-decode.
test("transcribeLive throws a coded cancellation when its signal is aborted", async () => {
  const path = require("node:path");
  const os = require("node:os");
  const { withStubs } = require("./helpers/stub-modules");
  const { encodeWav } = require("../main/util/wav");
  const transcribePath = require.resolve("../main/dictation/transcribe");
  const from = (spec) => require.resolve(spec, { paths: [path.dirname(transcribePath)] });
  const { transcribeLive } = withStubs(
    {
      [from("electron")]: { app: { getPath: () => os.tmpdir() } },
      [from("../windows")]: { sendToOverlay() {} },
      [from("../engines")]: { restartStt() {} },
      [from("../services/route")]: { transcribe: async () => "never" },
      [from("../util/logger")]: { info() {}, warn() {}, error() {} },
    },
    [transcribePath, from("./overlay-bridge")],
    () => require(transcribePath)
  );
  const samples = new Int16Array(16000).map((_, i) => (i % 2 ? 8000 : -8000));
  await assert.rejects(transcribeLive(encodeWav(samples, 16000), { engine: "builtin" }, AbortSignal.abort()), {
    code: "CANCELLED",
    message: "aborted",
  });
});
