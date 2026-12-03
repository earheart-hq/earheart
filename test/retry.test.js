// Tests for main/util/retry.js: which stage failures are worth another try,
// how many tries each gets, and that the helper rethrows the last error so the
// pipeline's fallbacks run exactly as before once the budget is spent.

const { test } = require("node:test");
const assert = require("node:assert");
const { withRetry, attemptsFor, MAX_ATTEMPTS, RETRY_DELAYS_MS, MAX_RETRY_AFTER_MS } = require("../main/util/retry");
const { cleanupError } = require("../main/util/clean-budget");

const coded = (code) => Object.assign(new Error(code), { code });
const status = (s) => Object.assign(new Error(`service error ${s}`), { status: s });

// Runs `withRetry` against a scripted sequence of outcomes (an Error to throw,
// anything else to return), recording the attempts, retries and sleeps.
async function run(outcomes, opts = {}) {
  const seen = { attempts: [], retries: [], sleeps: [] };
  const attempt = async (n) => {
    seen.attempts.push(n);
    const out = outcomes[Math.min(n, outcomes.length) - 1];
    if (out instanceof Error) throw out;
    return out;
  };
  const promise = withRetry(attempt, {
    onRetry: (info) => seen.retries.push(info),
    sleep: async (ms) => {
      seen.sleeps.push(ms);
    },
    ...opts,
  });
  return { promise, seen };
}

test("retry: a worker that died or a service that never got the request gets three tries", () => {
  for (const code of ["ENGINE_EXITED", "SERVICE_UNREACHABLE"]) {
    assert.strictEqual(attemptsFor(coded(code)), MAX_ATTEMPTS, code);
  }
  for (const s of [429, 503]) assert.strictEqual(attemptsFor(status(s)), 3, String(s));
});

test("retry: a worker timeout already cost its deadline, so it gets one retry", () => {
  assert.strictEqual(attemptsFor(coded("ENGINE_TIMEOUT")), 2);
});

test("retry: a worker that stayed alive and silent for its whole budget is not tried again", () => {
  // engines/host.js marks it: heartbeats kept the request open to its ceiling.
  assert.strictEqual(attemptsFor(Object.assign(coded("ENGINE_TIMEOUT"), { outlivedBudget: true })), 1);
});

test("retry: a paid request the service may already have run is not sent again", () => {
  // Every remote call withRetry wraps is a POST the provider bills (a
  // transcription, a cleanup). A timeout, a connection that dropped after the
  // upload, a garbled reply or a gateway error can all follow a request the
  // service ran: sending it again could bill one dictation up to three times.
  for (const code of [
    "SERVICE_TIMEOUT",
    "SERVICE_DROPPED",
    "SERVICE_BAD_REPLY",
    "SERVICE_CONNECTION_FAILED",
    "SERVICE_REDIRECT",
  ]) {
    assert.strictEqual(attemptsFor(coded(code)), 1, code);
  }
  for (const s of [408, 500, 502, 504]) assert.strictEqual(attemptsFor(status(s)), 1, String(s));
});

test("retry: failures a retry would only repeat are not retried", () => {
  // Settings (401/403/404/400), a missing model, a cancel, and a greedy
  // model's empty or runaway reply all come back the same.
  for (const s of [400, 401, 403, 404, 422]) assert.strictEqual(attemptsFor(status(s)), 1, String(s));
  assert.strictEqual(attemptsFor(new Error("model not installed")), 1);
  assert.strictEqual(attemptsFor(new Error("Cleanup returned no usable text")), 1);
  assert.strictEqual(attemptsFor(cleanupError("CLEANUP_EMPTY")), 1);
  assert.strictEqual(attemptsFor(cleanupError("CLEANUP_RUNAWAY")), 1);
  assert.strictEqual(attemptsFor(Object.assign(new Error("aborted"), { name: "AbortError" })), 1);
  assert.strictEqual(attemptsFor(coded("EMPTY_SPEECH")), 1);
  assert.strictEqual(attemptsFor(undefined), 1);
  assert.strictEqual(attemptsFor("a string"), 1);
});

test("retry: a first-try success runs once and never sleeps", async () => {
  const { promise, seen } = await run(["ok"]);
  assert.strictEqual(await promise, "ok");
  assert.deepStrictEqual(seen.attempts, [1]);
  assert.deepStrictEqual(seen.sleeps, []);
  assert.deepStrictEqual(seen.retries, []);
});

test("retry: a passing failure is retried until it succeeds, backing off between tries", async () => {
  const { promise, seen } = await run([coded("ENGINE_EXITED"), status(503), "ok"]);
  assert.strictEqual(await promise, "ok");
  assert.deepStrictEqual(seen.attempts, [1, 2, 3]);
  assert.deepStrictEqual(seen.sleeps, RETRY_DELAYS_MS);
  assert.deepStrictEqual(
    seen.retries.map(({ attempt, of }) => [attempt, of]),
    [
      [2, 3],
      [3, 3],
    ],
    "each retry says which try it is, out of how many"
  );
  assert.strictEqual(seen.retries[0].err.code, "ENGINE_EXITED", "and why");
});

test("retry: when the budget is spent the last error is rethrown", async () => {
  const last = coded("SERVICE_UNREACHABLE");
  const { promise, seen } = await run([coded("ENGINE_EXITED"), coded("ENGINE_EXITED"), last, "never"]);
  await assert.rejects(promise, (err) => err === last);
  assert.deepStrictEqual(seen.attempts, [1, 2, 3]);
});

test("retry: a failure that won't pass stops at once, even mid-sequence", async () => {
  const fatal = status(401);
  const { promise, seen } = await run([coded("ENGINE_EXITED"), fatal, "never"]);
  await assert.rejects(promise, (err) => err === fatal);
  assert.deepStrictEqual(seen.attempts, [1, 2]);
});

test("retry: a timeout after a crash ends at the timeout's smaller budget", async () => {
  const timeout = coded("ENGINE_TIMEOUT");
  const { promise, seen } = await run([coded("ENGINE_EXITED"), timeout, "never"]);
  await assert.rejects(promise, (err) => err === timeout);
  assert.deepStrictEqual(seen.attempts, [1, 2]);
});

test("retry: a timeout's smaller budget holds when a later try fails another way", async () => {
  // Found in review: the budget used to be recomputed from the latest error
  // alone, so timeout → crash ran a third try ("2 of 2", then "3 of 3") and
  // could cost another full deadline before the fallback.
  const dropped = coded("ENGINE_EXITED");
  const { promise, seen } = await run([coded("ENGINE_TIMEOUT"), dropped, "never"]);
  await assert.rejects(promise, (err) => err === dropped, "the fallback gets the last error");
  assert.deepStrictEqual(seen.attempts, [1, 2]);
  assert.deepStrictEqual(
    seen.retries.map(({ attempt, of }) => [attempt, of]),
    [[2, 2]]
  );
});

test("retry: a cancelled dictation is not retried, before or after the pause", async () => {
  const err = coded("ENGINE_EXITED");
  const before = await run([err, "ok"], { stale: () => true });
  await assert.rejects(before.promise, (e) => e === err);
  assert.deepStrictEqual(before.seen.attempts, [1]);
  assert.deepStrictEqual(before.seen.sleeps, [], "no pause for a dictation nobody waits on");

  // Cancelled during the pause: no retry notice, no second attempt.
  let cancelled = false;
  const during = await run([err, "ok"], {
    stale: () => cancelled,
    sleep: async () => {
      cancelled = true;
    },
  });
  await assert.rejects(during.promise, (e) => e === err);
  assert.deepStrictEqual(during.seen.attempts, [1]);
  assert.deepStrictEqual(during.seen.retries, []);
});

test("retry: the default pause is a real timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const promise = withRetry(async () => {
    calls++;
    if (calls === 1) throw coded("ENGINE_EXITED");
    return "ok";
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.strictEqual(calls, 1, "waits before the retry");
  t.mock.timers.tick(RETRY_DELAYS_MS[0]);
  assert.strictEqual(await promise, "ok");
  assert.strictEqual(calls, 2);
});

const limited = (s, retryAfterMs) => Object.assign(status(s), { retryAfterMs });

test("retry: a Retry-After longer than the usual pause is waited out", async () => {
  const { promise, seen } = await run([limited(429, 3000), limited(503, 5000), "ok"]);
  assert.strictEqual(await promise, "ok");
  assert.deepStrictEqual(seen.sleeps, [3000, 5000]);
});

test("retry: a Retry-After shorter than the usual pause keeps the usual pause", async () => {
  const { promise, seen } = await run([limited(429, 0), "ok"]);
  assert.strictEqual(await promise, "ok");
  assert.deepStrictEqual(seen.sleeps, [RETRY_DELAYS_MS[0]]);
});

test("retry: a Retry-After past the cap stops retrying instead of hammering early", async () => {
  // Waiting less than the service asked only earns another 429; waiting
  // minutes holds the dictation hostage. The fallback runs at once instead.
  const tooLong = limited(429, MAX_RETRY_AFTER_MS + 1);
  assert.strictEqual(attemptsFor(tooLong), 1);
  const { promise, seen } = await run([tooLong, "never"]);
  await assert.rejects(promise, (err) => err === tooLong);
  assert.deepStrictEqual(seen.attempts, [1]);
  assert.deepStrictEqual(seen.sleeps, []);
  assert.strictEqual(attemptsFor(limited(429, MAX_RETRY_AFTER_MS)), 3, "the cap itself is still waited");
});

test("retry: a cancel during a Retry-After wait ends it at once, with no further try", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const started = Date.now();
  const pending = withRetry(
    async () => {
      attempts++;
      throw limited(429, 8000);
    },
    { stale: () => controller.signal.aborted, signal: controller.signal }
  );
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(pending, (err) => err.status === 429);
  assert.ok(Date.now() - started < 1000, `waited ${Date.now() - started} ms after the cancel`);
  assert.strictEqual(attempts, 1);
});

test("retry: an injected pause that ignores the signal is cut short by the cancel too", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const pending = withRetry(
    async () => {
      attempts++;
      throw limited(503, 5000);
    },
    {
      stale: () => false,
      signal: controller.signal,
      sleep: () => new Promise(() => {}), // never wakes on its own
    }
  );
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending, (err) => err.status === 503);
  assert.strictEqual(attempts, 1, "a cancelled wait sends nothing more, even if stale() lags");
});

test("retry: an already-cancelled signal skips the pause", async () => {
  const controller = new AbortController();
  controller.abort();
  const { promise, seen } = await run([coded("SERVICE_UNREACHABLE"), "ok"], { signal: controller.signal });
  await assert.rejects(promise, { code: "SERVICE_UNREACHABLE" });
  assert.deepStrictEqual(seen.sleeps, []);
  assert.deepStrictEqual(seen.attempts, [1]);
});
