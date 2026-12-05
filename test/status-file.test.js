// The phase file main publishes for the Stream Deck plugin (main/status-file.js),
// and the plugin's reader of it (streamdeck/.../status.js): the two must agree.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createStatusFile, modelsInfo, usageInfo, FILE_NAME, SCHEMA } = require("../main/status-file");
const { writeFileAtomic } = require("../main/util/atomic-write");
const reader = require("../streamdeck/dev.cleanunicorn.earheart.sdPlugin/bin/status");

function harness(overrides = {}) {
  const writes = [];
  const removed = [];
  const deferred = [];
  let t = 1000;
  const status = createStatusFile({
    file: "/data/status.json",
    pid: 4242,
    version: "1.2.3",
    now: () => t,
    write: (file, data) => writes.push([file, JSON.parse(data)]),
    remove: (file) => removed.push(file),
    defer: (fn) => deferred.push(fn),
    ...overrides,
  });
  return {
    status,
    writes,
    removed,
    tick: (ms) => {
      t += ms;
    },
    run: () => {
      for (const fn of deferred.splice(0)) fn();
    },
  };
}

test("a phase change is written a turn later, never during the change", () => {
  const h = harness();
  h.status.set("recording");
  assert.deepEqual(h.writes, []);
  h.run();
  assert.deepEqual(h.writes, [
    [
      "/data/status.json",
      { app: "earheart", schema: SCHEMA, pid: 4242, version: "1.2.3", phase: "recording", since: 1000 },
    ],
  ]);
});

test("changes within one turn are coalesced into the latest phase", () => {
  const h = harness();
  h.status.set("recording");
  h.tick(5);
  h.status.set("processing");
  h.run();
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0][1].phase, "processing");
  assert.equal(h.writes[0][1].since, 1005);
});

test("setting the same phase again writes nothing", () => {
  const h = harness();
  h.status.set("idle");
  h.run();
  h.status.set("idle");
  h.run();
  assert.equal(h.writes.length, 1);
});

test("dispose removes the file and stops later writes, including a pending one", () => {
  const h = harness();
  h.status.set("recording");
  h.status.dispose();
  h.run();
  h.status.set("idle");
  h.run();
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.removed, ["/data/status.json"]);
  h.status.dispose();
  assert.equal(h.removed.length, 1);
});

test("a failed write or remove is reported, not thrown into the pipeline", () => {
  const errors = [];
  const h = harness({
    write: () => {
      throw new Error("disk full");
    },
    remove: () => {
      throw new Error("busy");
    },
    onError: (err) => errors.push(err.message),
  });
  h.status.set("recording");
  assert.doesNotThrow(() => h.run());
  assert.doesNotThrow(() => h.status.dispose());
  assert.deepEqual(errors, ["disk full", "busy"]);
});

// A summary as main/usage.js summarize() returns it: newest day first.
const SUMMARY = {
  since: "2026-11-01",
  totals: { takes: 40, words: 5200, speechMs: 2_400_000 },
  avgWpm: 130,
  timeSavedMs: 5_400_000,
  typingWpm: 40,
  streak: { current: 3, longest: 9 },
  days: Array.from({ length: 14 }, (_v, i) => ({
    date: `2026-12-${String(14 - i).padStart(2, "0")}`,
    takes: i,
    words: i * 100,
    speechMs: i * 1000,
  })),
  readOnly: false,
};

test("modelsInfo publishes engines and loaded flags, never a model's name", () => {
  const cfg = {
    stt: { engine: "builtin" },
    cleanup: { engine: "builtin", enabled: true },
    engines: { idleUnloadMinutes: 5 },
  };
  const info = modelsInfo({ cfg, loaded: { stt: "My secret custom model", cleanup: null }, unloadAt: 123 });
  assert.deepEqual(info, {
    stt: { engine: "builtin", loaded: true },
    cleanup: { engine: "builtin", loaded: false },
    unloadAt: 123,
    idleUnloadMinutes: 5,
  });
  assert.doesNotMatch(JSON.stringify(info), /secret/);
});

test("modelsInfo: nothing loaded means no deadline; remote and off are named", () => {
  const info = modelsInfo({
    cfg: { stt: { engine: "remote" }, cleanup: { engine: "builtin", enabled: false }, engines: {} },
    loaded: { stt: null, cleanup: null },
    unloadAt: 999,
  });
  assert.deepEqual(info, {
    stt: { engine: "remote", loaded: false },
    cleanup: { engine: "off", loaded: false },
    unloadAt: null,
    idleUnloadMinutes: 0,
  });
  const remoteCleanup = modelsInfo({
    cfg: { cleanup: { engine: "remote" } },
    loaded: { stt: null, cleanup: null },
    unloadAt: null,
  });
  assert.equal(remoteCleanup.cleanup.engine, "remote");
});

test("usageInfo keeps today, the last 7 days and the totals, counts only", () => {
  const info = usageInfo(SUMMARY);
  assert.deepEqual(info.today, { takes: 0, words: 0, speechMs: 0 });
  assert.equal(info.week.length, 7);
  assert.deepEqual(info.week[1], { date: "2026-12-13", takes: 1, words: 100, speechMs: 1000 });
  assert.deepEqual(info.totals, SUMMARY.totals);
  assert.deepEqual(info.streak, { current: 3, longest: 9 });
  assert.equal(info.avgWpm, 130);
  assert.equal(info.timeSavedMs, 5_400_000);
  assert.deepEqual(Object.keys(info).sort(), ["avgWpm", "streak", "timeSavedMs", "today", "totals", "week"]);
});

test("sections go out with the phase; unchanged contents are not written again", () => {
  let models = { stt: { engine: "builtin", loaded: true } };
  const h = harness({ extras: () => ({ models, usage: null }) });
  h.status.set("idle");
  h.run();
  assert.equal(h.writes.length, 1);
  assert.deepEqual(h.writes[0][1].models, models);
  assert.equal("usage" in h.writes[0][1], false, "a null section is left out");
  h.status.refresh();
  h.run();
  assert.equal(h.writes.length, 1, "nothing changed: no write");
  models = { stt: { engine: "builtin", loaded: false } };
  h.status.refresh();
  h.run();
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes[1][1].models.stt.loaded, false);
});

test("a section that throws still lets the phase out", () => {
  const errors = [];
  const h = harness({
    extras: () => {
      throw new Error("engines gone");
    },
    onError: (err) => errors.push(err.message),
  });
  h.status.set("recording");
  h.run();
  assert.equal(h.writes[0][1].phase, "recording");
  assert.deepEqual(errors, ["engines gone"]);
});

test("a look is scheduled just after the models' unload deadline", () => {
  /** @type {{ fn: () => void, ms: number }[]} */
  const timers = [];
  let cleared = 0;
  let unloadAt = 1000 + 60_000;
  const h = harness({
    extras: () => ({ models: { unloadAt } }),
    setTimer: (fn, ms) => {
      const timer = { fn, ms };
      timers.push(timer);
      return timer;
    },
    clearTimer: () => cleared++,
  });
  h.status.set("idle");
  h.run();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 60_000 + 500);
  // The same deadline again: no new timer.
  h.status.refresh();
  h.run();
  assert.equal(timers.length, 1);
  // The unload happened: the timer's look writes the new state.
  unloadAt = null;
  timers[0].fn();
  h.run();
  assert.equal(h.writes.at(-1)[1].models.unloadAt, null);
  // A new deadline replaces nothing (the old one fired); dispose clears it.
  unloadAt = 1000 + 5000;
  h.status.refresh();
  h.run();
  assert.equal(timers.length, 2);
  h.status.dispose();
  assert.equal(cleared, 1);
});

test("refresh before the first phase, or after dispose, writes nothing", () => {
  const h = harness();
  h.status.refresh();
  h.run();
  h.status.set("idle");
  h.status.dispose();
  h.status.refresh();
  h.run();
  assert.deepEqual(h.writes, []);
});

test("the plugin reads what main writes, and names the same file", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(reader.FILE_NAME, FILE_NAME);
  assert.equal(reader.SCHEMA, SCHEMA);
  const file = path.join(dir, FILE_NAME);
  const deferred = [];
  const models = modelsInfo({
    cfg: { stt: { engine: "builtin" }, cleanup: { engine: "remote" }, engines: { idleUnloadMinutes: 2 } },
    loaded: { stt: "Parakeet", cleanup: null },
    unloadAt: 1_800_000_000_000,
  });
  const usage = usageInfo(SUMMARY);
  const status = createStatusFile({
    file,
    version: "9.9.9",
    write: (f, data) => writeFileAtomic(f, data),
    remove: (f) => fs.rmSync(f, { force: true }),
    extras: () => ({ models, usage }),
    defer: (fn) => deferred.push(fn),
  });
  for (const phase of ["idle", "recording", "processing"]) {
    status.set(phase);
    for (const fn of deferred.splice(0)) fn();
    // This test process is alive, so its pid passes the reader's check.
    assert.deepEqual(reader.readStatus(dir), { running: true, phase, version: "9.9.9", models, usage });
  }
  status.dispose();
  assert.deepEqual(reader.readStatus(dir), reader.NOT_RUNNING);
});
