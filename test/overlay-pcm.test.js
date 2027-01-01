// The overlay's Float32 → PCM16 conversion (renderer/overlay.js encodeWav)
// follows main's convention (main/util/wav.js toPcm16Sample): round(x·32768),
// clamped to the Int16 range, NaN as silence — so a sample the overlay
// encodes reads back through wavToFloat32 (÷32768) as itself (#427 N5).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createOverlayVm, wavInts } = require("./helpers/overlay-vm");
const { toPcm16Sample, pcm16ToFloat32 } = require("../main/util/wav");

// main's conversion as Int16 codes (no -0).
const mainPcm = (values) => Array.from(Int16Array.from(values, toPcm16Sample));

test("a forced preview cut inside a worklet chunk sends its exact remainder on the next tick", () => {
  const rig = createOverlayVm();
  rig.eval(`
    livePreview = { chunkSeconds: 1, display: true };
    recording = { sid: 1, chunks: [], chunkOffsets: [], sampleCount: 0, committedSamples: 0, seq: 0 };
    const audio = new Float32Array(32000).fill(0.5);
    audio.fill(0, 20000, 24800);
    audio.fill(-0.25, 24800);
    pushChunk(recording, audio.subarray(0, 17000));
    pushChunk(recording, audio.subarray(17000, 23000));
    pushChunk(recording, audio.subarray(23000, 31000));
    pushChunk(recording, audio.subarray(31000));
    sendPartial();
    sendPartial();
  `);
  const [cut, tail] = rig.messages("audio:partial");
  assert.equal(cut.final, true);
  assert.equal(wavInts(cut.wav).length, 24800);
  assert.equal(tail.final, false);
  assert.equal(tail.fromSample, 24800);
  assert.deepEqual(wavInts(tail.wav), Array(7200).fill(-8192));
});

// encodeWav run inside the overlay VM on one chunk of samples.
function overlayPcm(values) {
  const rig = createOverlayVm();
  const wav = rig.eval(`encodeWav([new Float32Array(${JSON.stringify(values)})], ${values.length})`);
  return wavInts(new Uint8Array(wav));
}

test("overlay PCM16: edge values match main's conversion", () => {
  const values = [-2, -1, -0.5, 0, 0.5, 1, 2, -1e-9, 1e-9];
  assert.deepEqual(overlayPcm(values), [-32768, -32768, -16384, 0, 16384, 32767, 32767, 0, 0]);
  assert.deepEqual(overlayPcm(values), mainPcm(values));
});

test("overlay PCM16: NaN and infinities encode like main (silence and full scale)", () => {
  const rig = createOverlayVm();
  const wav = rig.eval("encodeWav([new Float32Array([NaN, Infinity, -Infinity])], 3)");
  assert.deepEqual(wavInts(new Uint8Array(wav)), [0, 32767, -32768]);
  assert.deepEqual(mainPcm([NaN, Infinity, -Infinity]), [0, 32767, -32768]);
});

test("overlay PCM16: positives and negatives scale symmetrically and round-trip through main's reader", () => {
  const values = [];
  for (let i = -40; i <= 40; i++) values.push(Math.fround(i / 40 + (i % 7) * 1e-5));
  const pcm = overlayPcm(values);
  assert.deepEqual(pcm, mainPcm(values));
  // Mirror-image inputs land on mirror-image codes (except the clamp at +1).
  for (let i = 0; i < values.length; i++) {
    if (Math.abs(values[i]) < 1 && values.includes(-values[i])) {
      assert.equal(pcm[values.indexOf(-values[i])] + pcm[i], 0);
    }
  }
  // Every in-range code survives encode → decode → encode unchanged.
  const back = pcm16ToFloat32(Int16Array.from(pcm));
  assert.deepEqual(overlayPcm(Array.from(back)), pcm);
});
