const test = require("node:test");
const assert = require("node:assert/strict");
const {
  SAMPLE_RATE,
  totalSamples,
  encodeWav,
  flattenRange,
  trailingRms,
} = require("../renderer/overlay-audio-buffer");

test("totalSamples sums lengths across Float32Array chunks", () => {
  assert.strictEqual(totalSamples([]), 0);
  assert.strictEqual(totalSamples([new Float32Array(128), new Float32Array(256)]), 384);
});

test("encodeWav produces valid 16 kHz mono PCM16 RIFF header and clamped samples", () => {
  const buf = encodeWav([new Float32Array([-2, -1, 0, 1, 2])]);
  assert.strictEqual(buf.byteLength, 44 + 5 * 2);
  const view = new DataView(buf);
  assert.strictEqual(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)), "RIFF");
  assert.strictEqual(view.getUint32(24, true), SAMPLE_RATE);
  assert.strictEqual(view.getUint16(34, true), 16);
  const pcm = new Int16Array(buf, 44, 5);
  assert.deepStrictEqual([...pcm], [-32768, -32768, 0, 32767, 32767]);
});

test("flattenRange slices cleanly across chunk boundaries", () => {
  const chunks = [
    new Float32Array([0, 1, 2, 3]),
    new Float32Array([4, 5, 6]),
    new Float32Array([7, 8, 9]),
  ];
  assert.deepStrictEqual([...flattenRange(chunks, 2, 8)], [2, 3, 4, 5, 6, 7]);
  assert.deepStrictEqual([...flattenRange(chunks, 0, 4)], [0, 1, 2, 3]);
});

test("trailingRms computes RMS over the trailing window across chunks", () => {
  const chunks = [new Float32Array([0, 0, 0.5]), new Float32Array([0.5, 0.5, 0.5])];
  assert.ok(Math.abs(trailingRms(chunks, 4) - 0.5) < 1e-6);
  assert.strictEqual(trailingRms([], 100), 0);
});
