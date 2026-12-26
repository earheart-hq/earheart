// Isolate stream lifetime and the distinction between metering and practice.
// The Electron smoke also runs a real AudioWorklet against Chromium's fake mic.
const { test } = require("node:test");
const assert = require("node:assert/strict");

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
  const port = {
    close() {},
    postMessage(type) {
      if (type === "stop") port.onmessage({ data: { flushed: true } });
    },
  };
  const devices = {
    enumerateDevices: async () => [{ kind: "audioinput", deviceId: "usb", label: "USB mic" }],
    getUserMedia: async ({ audio }) => {
      assert.equal(audio.deviceId.exact, "usb");
      return opening;
    },
  };
  const globals = {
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
  };
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before);
      else delete globalThis[key];
    });
  }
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
    push(value, count = 2) {
      port.onmessage({ data: { samples: new Float32Array(count).fill(value), rms: value } });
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
test("practice excludes paused audio and caps the final batch at 30 seconds", async (t) => {
  const f = await fixture(t, true);
  await f.grant();
  f.push(0.25);
  f.recorder.togglePause();
  assert.equal(f.track.enabled, false);
  f.push(0.5);
  f.recorder.togglePause();
  assert.equal(f.track.enabled, true);
  f.push(0.75, 480000);
  f.recorder.stop();
  assert.equal(f.results.length, 1);
  assert.equal(f.results[0].samples.length, 480000);
  assert.deepEqual([...f.results[0].samples.slice(0, 4)], [0.25, 0.25, 0.75, 0.75]);
  assert.deepEqual(f.stats(), { stops: 1, closes: 1, lost: 0 });
});
