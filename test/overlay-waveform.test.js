const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createOverlayVm } = require("./helpers/overlay-vm");

// Drive the live meter with 32 ms mic batches and a 16 ms display clock.
async function startMeterTake(t, sounds) {
  const rig = createOverlayVm({ platform: "win32" });
  t.after(() => rig.send("record:cancel"));
  rig.send("record:start", { sid: 1, maxSeconds: 30, sounds });
  await rig.settle();
  rig.eval("meter.width = 203; meter.height = 32");
  const post = rig.eval("recording.recorder.port.onmessage");
  let frame = 0;
  let now = 16;
  const paint = () => {
    rig.eval(`meterFrame(${now})`);
    now += 16;
    return rig.eval("waveBars[(waveBars.length - 1) / 2]");
  };
  const batch = (rms) => {
    const samples = new Float32Array(512).fill(rms);
    post({ data: { samples, rms, frame } });
    frame += samples.length;
    const first = paint();
    paint();
    return first;
  };
  return { rig, paint, batch };
}

test("speech in the first mic batch moves the centre bar on the first paint", async (t) => {
  const { rig, batch } = await startMeterTake(t);
  assert.ok(batch(0.046) > 0.4);
  assert.equal(rig.eval("waveCrests.length"), 1);
  // A second syllable during calibration must still launch its own ripple.
  for (const rms of [0.072, 0.06, 0.042, 0.028, 0.019, 0.01, 0.018, 0.038, 0.066]) batch(rms);
  assert.equal(rig.eval("waveCrests.length"), 2);
});

test("the meter waits for capture, stays still in silence and settles on steady room noise", async (t) => {
  const { rig, paint, batch } = await startMeterTake(t);
  paint();
  assert.equal(rig.eval("waveStarted"), false);
  for (const rms of [0, 0, 0.002, 0.003]) assert.equal(batch(rms), 0);
  assert.equal(rig.eval("waveCrests.length"), 0);
  for (let i = 0; i < 50; i++) batch(0.02);
  assert.equal(rig.eval("waveCrests.length"), 0);
  assert.ok(rig.eval("Math.max(...waveBars)") < 0.01);
  assert.ok(batch(0.08) > 0.4);
});

test("the initial room level does not drown out speech once the floor settles", async (t) => {
  const { batch } = await startMeterTake(t);
  for (let i = 0; i < 30; i++) batch(0.03);
  // Twice the room level is 6 dB above the floor, enough for full height.
  assert.ok(batch(0.06) > 0.4);
});

test("one silent batch late in warm-up does not turn steady room noise into ripples", async (t) => {
  const { rig, batch } = await startMeterTake(t);
  for (let i = 0; i < 17; i++) batch(0.02);
  batch(0); // 544–576 ms, just before the floor switches to slow tracking
  for (let i = 0; i < 32; i++) batch(0.02);
  assert.equal(rig.eval("waveCrests.length"), 0);
});

test("the discarded start cue cannot trigger the first ripple", async (t) => {
  const { rig, batch, paint } = await startMeterTake(t, { volume: 0.5 });
  batch(0);
  const guard = rig.eval("recording.guardUntil");
  // The cue ends halfway through a batch. Only the silent half is kept.
  const samples = new Float32Array(512).fill(0.1, 0, 256);
  const post = rig.eval("recording.recorder.port.onmessage");
  post({ data: { samples, rms: 0.1 / Math.sqrt(2), frame: guard - 256 } });
  assert.equal(paint(), 0);
  assert.equal(rig.eval("waveStarted"), true);
  assert.equal(rig.eval("waveCrests.length"), 0);
});
