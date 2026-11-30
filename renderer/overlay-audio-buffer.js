// Pure PCM / WAV / chunk buffer helpers shared by the overlay renderer and
// directly unit-testable in Node without booting the full overlay VM.

const SAMPLE_RATE = 16000;

// Total samples recorded so far across all worklet chunks.
function totalSamples(chunks) {
  let n = 0;
  for (const c of chunks) n += c.length;
  return n;
}

function encodeWav(chunks) {
  const total = totalSamples(chunks);
  const buffer = new ArrayBuffer(44 + total * 2);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + total * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, total * 2, true);
  // Sample writes go through an Int16Array view (offset 44 is 2-byte aligned),
  // not per-sample DataView calls: this loop covers the whole recording on the
  // renderer thread at stop, right on the hotkey→paste critical path. Native
  // byte order is little-endian on every platform Electron ships on, matching
  // the WAV's LE samples.
  const pcm = new Int16Array(buffer, 44, total);
  let offset = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const s = Math.max(-1, Math.min(1, chunk[i]));
      pcm[offset++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
  }
  return buffer;
}

// Flatten the recorded samples in [from, to) into one buffer. Walks the chunk
// list, skipping samples before `from` and stopping at `to`, so we only ever
// touch the slice the live preview needs — not the whole growing buffer.
function flattenRange(chunks, from, to) {
  const flat = new Float32Array(to - from);
  let pos = 0; // absolute sample index at the start of the current chunk
  let out = 0;
  for (const chunk of chunks) {
    const start = Math.max(from, pos);
    const end = Math.min(to, pos + chunk.length);
    if (end > start) {
      flat.set(chunk.subarray(start - pos, end - pos), out);
      out += end - start;
    }
    pos += chunk.length;
    if (pos >= to) break;
  }
  return flat;
}

// RMS of the trailing `windowSamples` recorded samples.
function trailingRms(chunks, windowSamples) {
  let needed = windowSamples;
  let sum = 0;
  let count = 0;
  for (let i = chunks.length - 1; i >= 0 && needed > 0; i--) {
    const c = chunks[i];
    const take = Math.min(needed, c.length);
    for (let j = c.length - take; j < c.length; j++) sum += c[j] * c[j];
    count += take;
    needed -= take;
  }
  return count > 0 ? Math.sqrt(sum / count) : 0;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { SAMPLE_RATE, totalSamples, encodeWav, flattenRange, trailingRms };
}
