// Isolate stream lifetime and the distinction between metering and practice.
// The Electron smoke also runs a real AudioWorklet against Chromium's fake mic.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const workletSource = readFileSync(path.join(__dirname, "../renderer/recorder-worklet.js"), "utf8");

function clock(t) {
  let time = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => time);
  return (ms) => {
    time += ms;
    t.mock.timers.tick(ms);
  };
}

function useGlobals(t, globals) {
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before);
      else delete globalThis[key];
    });
  }
}

async function fixture(t, practice = false) {
  const { capture } = await import("../renderer/forms/wizard-audio.js");
  const controller = new AbortController();
  const levels = [],
    results = [];
  let lost = 0,
    stops = 0,
    closes = 0;
  let finishOpening;
  const opening = new Promise((resolve) => {
    finishOpening = resolve;
  });
  let ended;
  const track = {
    enabled: true,
    stop() {
      stops++;
    },
    addEventListener(event, callback) {
      if (event === "ended") ended = callback;
    },
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  // Run the real batching and stop protocol. Tests may delay delivery
  // to model audio-thread messages still queued when the shortcut is pressed.
  let processor;
  const pending = [];
  let held = false;
  const port = { close() {}, postMessage: (data) => processor.port.onmessage({ data }) };
  vm.runInNewContext(workletSource, {
    sampleRate: 16000,
    currentFrame: 0,
    AudioWorkletProcessor: class {
      port = { postMessage: (data) => (held ? pending.push(data) : port.onmessage({ data })) };
    },
    registerProcessor(_name, Processor) {
      processor = new Processor();
    },
  });
  const devices = {
    enumerateDevices: async () => [{ kind: "audioinput", deviceId: "usb", label: "USB mic" }],
    getUserMedia: async ({ audio }) => {
      assert.equal(audio.deviceId.exact, "usb");
      return opening;
    },
  };
  useGlobals(t, {
    navigator: { mediaDevices: devices },
    microphoneConstraints: require("../renderer/microphone").microphoneConstraints,
    AudioContext: class {
      audioWorklet = { addModule: async () => {} };
      async resume() {}
      createMediaStreamSource() {
        return { connect() {} };
      }
      async close() {
        closes++;
      }
    },
    AudioWorkletNode: class {
      port = port;
      connect() {}
    },
  });
  const recorder = capture({
    audio: { micMode: "manual", deviceId: "usb" },
    practice,
    signal: controller.signal,
    onLevel: (value) => {
      levels.push(value);
    },
    onReady() {},
    onLost() {
      lost++;
    },
    onEnd(samples, sound) {
      results.push({ samples, sound });
    },
  });
  const ready = recorder.start();
  t.after(() => controller.abort());
  await Promise.resolve();
  return {
    recorder,
    results,
    levels,
    track,
    async grant() {
      finishOpening(stream);
      await ready;
    },
    abort: () => controller.abort(),
    unplug: () => ended(),
    stats: () => ({ stops, closes, lost }),
    push(value, count = 512) {
      processor.process([[new Float32Array(count).fill(value)]]);
    },
    hold() {
      held = true;
    },
    deliver() {
      held = false;
      for (const data of pending.splice(0)) port.onmessage({ data });
    },
  };
}
for (const sound of [false, true])
  test(`mic test reports ${sound ? "sound" : "silence"} without emitting samples`, async (t) => {
    const f = await fixture(t);
    await f.grant();
    f.push(sound ? 0.1 : 0.0001);
    f.recorder.stop();
    assert.equal(f.levels.length, 1);
    assert.deepEqual(f.results, [{ samples: null, sound }]);
    assert.deepEqual(f.stats(), { stops: 1, closes: 1, lost: 0 });
  });
test("cancelling while waiting for permission stops a late stream without creating an audio context", async (t) => {
  const f = await fixture(t, true);
  f.abort();
  await f.grant();
  assert.deepEqual(f.stats(), { stops: 1, closes: 0, lost: 0 });
  assert.deepEqual(f.results, []);
});
test("unplugging the microphone discards a partial take and retires its worklet", async (t) => {
  const f = await fixture(t, true);
  await f.grant();
  f.push(0.25);
  f.unplug();
  f.push(0.5);
  f.recorder.stop();
  assert.deepEqual(f.stats(), { stops: 1, closes: 1, lost: 1 });
  assert.deepEqual(f.results, []);
  assert.equal(f.levels.length, 1);
});
test("practice caps the final batch at 30 seconds", async (t) => {
  const f = await fixture(t, true);
  await f.grant();
  f.push(0.25, 2);
  f.push(0.75, 480256);
  assert.equal(f.results.length, 1);
  assert.equal(f.results[0].samples.length, 480000);
  assert.deepEqual([...f.results[0].samples.slice(0, 4)], [0.25, 0.25, 0.75, 0.75]);
  assert.deepEqual(f.stats(), { stops: 1, closes: 1, lost: 0 });
});

test("finishing by shortcut keeps the last partial batch in flight", async (t) => {
  const f = await fixture(t, true);
  await f.grant();
  f.push(0.25);
  f.hold();
  f.push(0.25, 384);
  f.recorder.stop();
  f.push(0.5, 128);
  assert.equal(f.results.length, 0);
  f.deliver();
  assert.deepEqual(f.results, [{ samples: new Float32Array(896).fill(0.25), sound: true }]);
  assert.deepEqual(f.stats(), { stops: 1, closes: 1, lost: 0 });
});

test("the 30-second practice timeout starts with the first audio batch", async (t) => {
  const advance = clock(t);
  const f = await fixture(t, true);
  await f.grant();
  advance(4000);
  f.push(0.25);
  advance(29999);
  assert.equal(f.results.length, 0);
  advance(1);
  assert.equal(f.results.length, 1);
  assert.equal(f.results[0].samples.length, 512);
});

test("a connected microphone that delivers no samples times out before a take starts", async (t) => {
  const advance = clock(t);
  const f = await fixture(t, true);
  await f.grant();
  advance(5000);
  f.push(0.25);
  assert.deepEqual(f.stats(), { stops: 1, closes: 1, lost: 1 });
  assert.deepEqual(f.results, []);
  assert.deepEqual(f.levels, []);
});

test("Practice rejects repeats, cancels pending taps on blur and honors deliberate shortcuts", async (t) => {
  const { wirePractice } = await import("../renderer/forms/wizard-practice.js");
  const { createDoubleTap, SETTLE_MS, QUIET_MS } = require("../main/double-tap");
  const advance = clock(t);
  const events = {};
  const listen = (name, fn) => {
    events[name] = fn;
  };
  let requests = 0;
  let inPractice = true;
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const element = () => ({
    dataset: {},
    addEventListener() {},
    toggleAttribute() {},
    append() {},
    replaceChildren() {},
  });
  let readiness = { state: "ready", modelId: "speech", cleanupReady: true };
  useGlobals(t, {
    SpeechMeter: { stop() {}, reset() {} },
    displayHotkey: () => "Ctrl+Space",
    createDoubleTap,
    document: {
      getElementById: element,
      createElement: element,
      addEventListener: listen,
      hasFocus: () => true,
    },
    window: { addEventListener: listen },
    i18n: { t: (key) => key },
    earheart: {
      on: listen,
      send() {},
      async invoke(channel) {
        assert.equal(channel, "wizard:prepare-practice");
        return readiness;
      },
    },
    microphoneConstraints: require("../renderer/microphone").microphoneConstraints,
    navigator: {
      mediaDevices: {
        getUserMedia() {
          requests++;
          return new Promise(() => {});
        },
      },
    },
  });
  const practice = wirePractice(
    () => ({ audio: { micMode: "manual", deviceId: "" }, activationMode: "double-tap", doubleTapWindowMs: 500 }),
    () => inPractice,
    () => {}
  );
  await practice.enter();
  const press = events["wizard:toggle"];
  const pair = () => {
    press(false);
    advance(180);
    press(false);
  };
  press(false);
  advance(35);
  press(false);
  advance(800);
  await flush();
  assert.equal(requests, 0, "a repeat 35 ms later is not a second tap");
  press(false);
  advance(300);
  for (let i = 0; i < 10; i++) {
    press(false);
    advance(33);
  }
  advance(QUIET_MS);
  await flush();
  assert.equal(requests, 0, "a held key never reaches microphone access");
  pair();
  events.blur();
  advance(SETTLE_MS);
  await flush();
  assert.equal(requests, 0, "blur cancels a pending pair");
  pair();
  inPractice = false;
  advance(SETTLE_MS);
  await flush();
  assert.equal(requests, 0, "leaving Practice during settling cancels the start");
  inPractice = true;
  pair();
  advance(SETTLE_MS);
  await flush();
  assert.equal(requests, 1, "a deliberate pair opens the mic once");
  practice.leave();
  await practice.enter();
  const ready = readiness;
  let loaded;
  readiness = new Promise((resolve) => {
    loaded = resolve;
  });
  press(true);
  advance(2500);
  loaded(ready);
  await flush();
  assert.equal(requests, 1, "a shortcut that had to reload the model never starts the mic later");
  readiness = ready;
  press(true);
  await flush();
  assert.equal(requests, 2, "explicit toggle starts immediately");
  practice.leave();
});
