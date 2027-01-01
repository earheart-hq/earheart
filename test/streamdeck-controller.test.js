// The Stream Deck plugin's event handling (streamdeck/.../bin/controller.js),
// with a fake socket, launcher and status.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const BIN = path.join(__dirname, "..", "streamdeck", "dev.cleanunicorn.earheart.sdPlugin", "bin");
const { createController, HOLD_MS, TICK_MS } = require(path.join(BIN, "controller"));
const { renderModels, renderUsage } = require(path.join(BIN, "render"));
const { parseArgs } = require(path.join(BIN, "plugin"));

const TOGGLE = "dev.cleanunicorn.earheart.toggle";
const PAUSE = "dev.cleanunicorn.earheart.pause";
const MODELS = "dev.cleanunicorn.earheart.models";
const USAGE = "dev.cleanunicorn.earheart.usage";

function harness({ found = { ok: true, file: "/opt/Earheart/earheart" }, fail = null } = {}) {
  const sent = [];
  const clock = { t: 1_000_000, timers: new Map(), next: 1 };
  const runs = [];
  const logs = [];
  const resolved = [];
  const c = createController({
    send: (m) => sent.push(m),
    resolve: (configured) => {
      resolved.push(configured);
      return found;
    },
    run: async (file, flag) => {
      runs.push([file, flag]);
      if (fail) throw new Error(fail);
    },
    image: (name) => `uri:${name}`,
    log: (m) => logs.push(m),
    now: () => clock.t,
    setInterval: (fn, ms) => {
      const id = clock.next++;
      clock.timers.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => clock.timers.delete(id),
  });
  return {
    c,
    sent,
    runs,
    logs,
    resolved,
    clock,
    clear: () => sent.splice(0),
    /** Advance time and fire every interval once per elapsed period. */
    tick(ms) {
      clock.t += ms;
      for (const { fn, ms: every } of [...clock.timers.values()]) for (let i = 0; i < Math.floor(ms / every); i++) fn();
    },
  };
}

const recording = { running: true, phase: "recording", version: "1.0.0" };

test("a record key shows the phase as soon as it appears, and follows it", () => {
  const h = harness();
  h.c.handle({ event: "willAppear", action: TOGGLE, context: "k1" });
  assert.deepEqual(h.sent, [
    { event: "setImage", context: "k1", payload: { image: "uri:imgs/keys/idle" } },
    { event: "setTitle", context: "k1", payload: { title: "Off" } },
  ]);
  h.clear();
  h.c.setStatus(recording);
  assert.deepEqual(h.sent, [
    { event: "setImage", context: "k1", payload: { image: "uri:imgs/keys/recording" } },
    { event: "setTitle", context: "k1", payload: {} },
  ]);
});

test("other keys and keys that went away are not repainted", () => {
  const h = harness();
  h.c.handle({ event: "willAppear", action: PAUSE, context: "p" });
  h.c.handle({ event: "willAppear", action: TOGGLE, context: "k1" });
  h.c.handle({ event: "willDisappear", action: TOGGLE, context: "k1" });
  h.c.handle({ event: "willAppear", action: "com.someone.else", context: "x" });
  h.clear();
  h.c.setStatus(recording);
  assert.deepEqual(h.sent, []);
});

test("a key press runs the action's flag with the configured path", async () => {
  const h = harness();
  h.c.handle({ event: "didReceiveGlobalSettings", payload: { settings: { executable: "/custom/earheart" } } });
  await h.c.handle({ event: "keyDown", action: TOGGLE, context: "k1" });
  await h.c.handle({ event: "keyDown", action: PAUSE, context: "p" });
  assert.deepEqual(h.resolved, ["/custom/earheart", "/custom/earheart"]);
  assert.deepEqual(h.runs, [
    ["/opt/Earheart/earheart", "--toggle"],
    ["/opt/Earheart/earheart", "--pause"],
  ]);
  // The record key answers with its next image; the others with a check mark.
  assert.deepEqual(h.sent, [{ event: "showOk", context: "p" }]);
});

test("a press uses the event's action even when the visible key has a different one", async () => {
  const h = harness();
  h.c.handle({ event: "willAppear", action: USAGE, context: "u" });
  h.clear();
  await h.c.handle({ event: "keyDown", action: PAUSE, context: "u" });
  await h.c.handle({ event: "keyUp", action: PAUSE, context: "u" });
  assert.deepEqual(h.runs, [["/opt/Earheart/earheart", "--pause"]]);
  assert.deepEqual(h.sent, [{ event: "showOk", context: "u" }]);
});

test("no Earheart to run: the key shows an alert and the log says why", async () => {
  const h = harness({ found: { ok: false, reason: "missing", file: "/gone" } });
  await h.c.handle({ event: "keyDown", action: TOGGLE, context: "k1" });
  assert.deepEqual(h.runs, []);
  assert.deepEqual(h.sent, [{ event: "showAlert", context: "k1" }]);
  assert.match(h.logs[0], /\/gone/);
});

test("a launch that fails shows an alert", async () => {
  const h = harness({ fail: "EACCES" });
  await h.c.handle({ event: "keyDown", action: PAUSE, context: "p" });
  assert.deepEqual(h.sent, [{ event: "showAlert", context: "p" }]);
  assert.match(h.logs[0], /EACCES/);
});

test("the inspector gets the status and path, and a new path applies at once", async () => {
  const h = harness();
  h.c.setStatus(recording);
  h.c.handle({ event: "propertyInspectorDidAppear", action: TOGGLE, context: "k1" });
  assert.deepEqual(h.sent.at(-1), {
    event: "sendToPropertyInspector",
    context: "k1",
    payload: {
      type: "status",
      running: true,
      silent: false,
      version: "1.0.0",
      executable: "/opt/Earheart/earheart",
      problem: null,
    },
  });
  h.c.handle({
    event: "sendToPlugin",
    action: TOGGLE,
    context: "k1",
    payload: { type: "settings", settings: { executable: "/new" } },
  });
  assert.equal(h.resolved.at(-1), "/new");
  await h.c.handle({ event: "keyDown", action: TOGGLE, context: "k1" });
  assert.equal(h.resolved.at(-1), "/new");
});

test("parseArgs reads Stream Deck's launch arguments", () => {
  assert.deepEqual(
    parseArgs(["-port", "28196", "-pluginUUID", "abc", "-registerEvent", "registerPlugin", "-info", "{}"]),
    {
      port: "28196",
      pluginUUID: "abc",
      registerEvent: "registerPlugin",
      info: "{}",
    }
  );
});

const uri = (svg) => `data:image/svg+xml,${encodeURIComponent(svg)}`;
const models = (extra) => ({
  stt: { engine: "builtin", loaded: true },
  cleanup: { engine: "builtin", loaded: true },
  unloadAt: null,
  idleUnloadMinutes: 2,
  ...extra,
});
const usage = {
  today: { takes: 2, words: 120, speechMs: 60_000 },
  week: [],
  totals: { takes: 9, words: 900, speechMs: 400_000 },
  streak: { current: 2, longest: 2 },
  avgWpm: 135,
  timeSavedMs: 900_000,
};
const live = (extra) => ({ running: true, phase: "idle", version: "1", models: null, usage: null, ...extra });
const images = (h, context) => h.sent.filter((m) => m.event === "setImage" && m.context === context);

test("a Models key draws the countdown and ticks it once a second, only while counting", () => {
  const h = harness();
  const status = live({ models: models({ unloadAt: 1_000_000 + 120_000 }) });
  h.c.setStatus(status);
  assert.equal(h.clock.timers.size, 0, "no Models key on screen: no tick");
  h.c.handle({ event: "willAppear", action: MODELS, context: "m" });
  assert.deepEqual(images(h, "m").at(-1).payload.image, uri(renderModels(status, 1_000_000)));
  assert.equal(h.clock.timers.size, 1);
  h.tick(TICK_MS);
  assert.equal(images(h, "m").at(-1).payload.image, uri(renderModels(status, 1_000_000 + TICK_MS)));
  assert.match(decodeURIComponent(images(h, "m").at(-1).payload.image), />1:59</);
  // Unloaded: nothing to count down, so the tick stops.
  h.c.setStatus(
    live({
      models: models({ stt: { engine: "builtin", loaded: false }, cleanup: { engine: "builtin", loaded: false } }),
    })
  );
  assert.equal(h.clock.timers.size, 0);
});

test("the tick stops when the last Models key goes, and on dispose", () => {
  const h = harness();
  h.c.setStatus(live({ models: models({ unloadAt: 1_000_000 + 60_000 }) }));
  h.c.handle({ event: "willAppear", action: MODELS, context: "m" });
  h.c.handle({ event: "willDisappear", action: MODELS, context: "m" });
  assert.equal(h.clock.timers.size, 0);
  h.c.handle({ event: "willAppear", action: MODELS, context: "m" });
  h.c.dispose();
  assert.equal(h.clock.timers.size, 0);
});

test("a picture that did not change is not sent again", () => {
  const h = harness();
  h.c.handle({ event: "willAppear", action: MODELS, context: "m" });
  h.c.setStatus(live({ models: models() }));
  const before = images(h, "m").length;
  h.c.setStatus(live({ models: models() }));
  assert.equal(images(h, "m").length, before);
});

test("a Models press opens the stats in Earheart, without a check mark", async () => {
  const h = harness();
  h.c.handle({ event: "willAppear", action: MODELS, context: "m" });
  h.clear();
  await h.c.handle({ event: "keyDown", action: MODELS, context: "m" });
  assert.deepEqual(h.runs, [["/opt/Earheart/earheart", "--stats"]]);
  assert.deepEqual(h.sent, []);
});

test("a Usage tap shows the next view and remembers it; a hold opens the stats", async () => {
  const h = harness();
  const status = live({ usage });
  h.c.setStatus(status);
  h.c.handle({ event: "willAppear", action: USAGE, context: "u", payload: { settings: { view: "streak" } } });
  assert.equal(images(h, "u").at(-1).payload.image, uri(renderUsage(status, "streak")));

  await h.c.handle({ event: "keyDown", action: USAGE, context: "u" });
  h.tick(100);
  await h.c.handle({ event: "keyUp", action: USAGE, context: "u" });
  assert.deepEqual(h.runs, [], "a tap runs nothing");
  assert.deepEqual(
    h.sent.find((m) => m.event === "setSettings"),
    {
      event: "setSettings",
      context: "u",
      payload: { view: "saved" },
    }
  );
  assert.equal(images(h, "u").at(-1).payload.image, uri(renderUsage(status, "saved")));

  // Past the last view, back to the first.
  await h.c.handle({ event: "keyDown", action: USAGE, context: "u" });
  await h.c.handle({ event: "keyUp", action: USAGE, context: "u" });
  assert.equal(images(h, "u").at(-1).payload.image, uri(renderUsage(status, "today")));

  await h.c.handle({ event: "keyDown", action: USAGE, context: "u" });
  h.tick(HOLD_MS);
  await h.c.handle({ event: "keyUp", action: USAGE, context: "u" });
  assert.deepEqual(h.runs, [["/opt/Earheart/earheart", "--stats"]]);
  assert.equal(images(h, "u").at(-1).payload.image, uri(renderUsage(status, "today")), "a hold keeps the view");
});

test("a Usage key with a stored view it doesn't know starts on Today", () => {
  const h = harness();
  h.c.setStatus(live({ usage }));
  h.c.handle({ event: "willAppear", action: USAGE, context: "u", payload: { settings: { view: "weekly" } } });
  assert.match(decodeURIComponent(images(h, "u").at(-1).payload.image), />TODAY</);
});

test("an orphaned Usage keyUp without a prior keyDown does not cycle the view", async () => {
  const h = harness();
  const status = live({ usage });
  h.c.setStatus(status);
  h.c.handle({ event: "willAppear", action: USAGE, context: "u", payload: { settings: { view: "streak" } } });
  h.clear();

  await h.c.handle({ event: "keyUp", action: USAGE, context: "u" });
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.runs, []);
});

test("didReceiveSettings and inspector view messages update a Usage key", () => {
  const h = harness();
  const status = live({ usage });
  h.c.setStatus(status);
  h.c.handle({ event: "willAppear", action: USAGE, context: "u", payload: { settings: { view: "today" } } });
  h.clear();

  h.c.handle({ event: "didReceiveSettings", action: USAGE, context: "u", payload: { settings: { view: "saved" } } });
  assert.equal(images(h, "u").at(-1).payload.image, uri(renderUsage(status, "saved")));

  h.clear();
  h.c.handle({ event: "sendToPlugin", action: USAGE, context: "u", payload: { type: "view", view: "streak" } });
  assert.equal(images(h, "u").at(-1).payload.image, uri(renderUsage(status, "streak")));
});

test("open property inspectors receive live status updates until they disappear", () => {
  const h = harness();
  h.c.handle({ event: "propertyInspectorDidAppear", action: TOGGLE, context: "k1" });
  h.clear();

  h.c.setStatus(recording);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].event, "sendToPropertyInspector");
  assert.equal(h.sent[0].payload.running, true);

  // Same running/silent/version state: no redundant inspector traffic.
  h.clear();
  h.c.setStatus({ ...recording, phase: "processing" });
  assert.deepEqual(h.sent, []);

  // Global settings arriving while an inspector is open refreshes its resolved path.
  h.c.handle({ event: "didReceiveGlobalSettings", payload: { settings: { executable: "/updated" } } });
  assert.equal(h.resolved.at(-1), "/updated");
  assert.equal(h.sent.at(-1).event, "sendToPropertyInspector");

  h.clear();
  h.c.handle({ event: "propertyInspectorDidDisappear", action: TOGGLE, context: "k1" });
  h.c.setStatus({ running: false, phase: null, version: null, models: null, usage: null });
  assert.deepEqual(h.sent, []);
});

test("phase keys only resend setTitle when the title actually changes", () => {
  const h = harness();
  h.c.setStatus({ running: true, phase: "idle", version: "1.0.0", models: null, usage: null });
  h.c.handle({ event: "willAppear", action: TOGGLE, context: "k1" });
  h.clear();

  h.c.setStatus({ running: true, phase: "recording", version: "1.0.0", models: null, usage: null });
  assert.deepEqual(h.sent, [{ event: "setImage", context: "k1", payload: { image: "uri:imgs/keys/recording" } }]);
});

test("Models key does not start a countdown tick when idleUnloadMinutes is 0 or nothing is loaded", () => {
  const h = harness();
  h.c.handle({ event: "willAppear", action: MODELS, context: "m" });
  h.c.setStatus(live({ models: models({ unloadAt: 1_000_000 + 60_000, idleUnloadMinutes: 0 }) }));
  assert.equal(h.clock.timers.size, 0);
  h.c.setStatus(
    live({
      models: models({
        stt: { engine: "builtin", loaded: false },
        cleanup: { engine: "builtin", loaded: false },
        unloadAt: 1_000_000 + 60_000,
      }),
    })
  );
  assert.equal(h.clock.timers.size, 0);
});
