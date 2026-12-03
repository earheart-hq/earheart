// Where to cut the current in-progress chunk when the hard cap forces a commit.
//
// A boundary that lands mid-word costs that word twice over: the committed
// chunk decodes its start wrong and the next chunk starts inside it, and the
// committed text is reused verbatim in the FINAL transcript, so the damage is
// permanent (see main/live-preview.js). Measured against the shipped Parakeet
// model, a cut through "so the chunk boundary lands" came back as "so the
// chon." followed by "boundary land somewhere here" — a word lost and another
// mangled.
//
// The soft trigger already waits for a pause, so it cuts in silence. The hard
// cap fires *through* uninterrupted speech, and used to cut at whatever sample
// the tick happened to land on. Instead, look back over the last few seconds
// and cut at the end of the quietest window in there: the calmest moment
// available, even when nothing in it is quiet enough to count as a pause.
//
// Kept in its own file (like transcript.js) so the arithmetic is unit-testable
// without a DOM; overlay.html loads it as a plain script. The main process
// requires it too (main/util/split-silence.js cuts built-in decodes with the
// same search), so keep it dependency-free.

// Offset just past the quietest `windowSamples`-long window of `samples`,
// scanning every `hopSamples`. Ties go to the LATEST window, so a forced cut
// stays as late as it can and the least possible audio moves into the next
// chunk. Returns samples.length when the region is too short to hold a window
// (nothing to choose from — cut where the caller already was).
//
// Window energies are compared as sums of squares with a small relative
// tolerance: summing the same samples in a different order (the block-sum fast
// path below) can differ in the last bits, and equal-energy windows (periodic
// tones, steady noise) must still tie so the later one wins.
const TIE_TOLERANCE = 1e-9;

/**
 * @param {number} sum
 * @param {number} bestSum
 */
function quieterOrEqual(sum, bestSum) {
  return sum <= bestSum + bestSum * TIE_TOLERANCE;
}

/**
 * @param {ArrayLike<number>} samples
 * @param {number} windowSamples
 * @param {number} hopSamples
 * @returns {number}
 */
function quietestOffset(samples, windowSamples, hopSamples) {
  if (!(windowSamples > 0) || !(hopSamples > 0)) return samples.length;
  if (samples.length < windowSamples) return samples.length;
  let bestSum = Infinity;
  let bestEnd = samples.length;
  if (Number.isInteger(windowSamples) && Number.isInteger(hopSamples)) {
    let block = windowSamples;
    let rem = hopSamples;
    while (rem) {
      const t = block % rem;
      block = rem;
      rem = t;
    }
    const winBlocks = windowSamples / block;
    if (block >= 16 && winBlocks >= 2 && winBlocks <= 64) {
      // Precompute exact sum-of-squares per gcd-aligned block so every sample is
      // read once and window sums add only positive block sums (no subtraction drift).
      const hopBlocks = hopSamples / block;
      const numBlocks = Math.floor(samples.length / block);
      const blockSums = new Float64Array(numBlocks);
      for (let b = 0; b < numBlocks; b++) {
        let s = 0;
        const start = b * block;
        const end = start + block;
        for (let i = start; i < end; i++) s += samples[i] * samples[i];
        blockSums[b] = s;
      }
      for (let b = 0; b + winBlocks <= numBlocks; b += hopBlocks) {
        let sum = 0;
        for (let k = 0; k < winBlocks; k++) sum += blockSums[b + k];
        if (quieterOrEqual(sum, bestSum)) {
          bestSum = sum;
          bestEnd = (b + winBlocks) * block;
        }
      }
      return bestEnd;
    }
  }
  for (let start = 0; start + windowSamples <= samples.length; start += hopSamples) {
    let sum = 0;
    const end = start + windowSamples;
    for (let i = start; i < end; i++) sum += samples[i] * samples[i];
    // A later window of equal energy wins (digital silence ties at 0).
    if (quieterOrEqual(sum, bestSum)) {
      bestSum = sum;
      bestEnd = end;
    }
  }
  return bestEnd;
}

// `module` doesn't exist when the overlay loads this as a plain script.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { quietestOffset };
}
