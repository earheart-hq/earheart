const { encodeWav } = require("../../main/util/wav");

const SR = 16000;

// Loud at the given [startSec, endSec] ranges, silent elsewhere.
function speechWav(seconds, loud) {
  const samples = new Int16Array(Math.round(seconds * SR));
  for (const [from, to] of loud) {
    for (let i = Math.floor(from * SR); i < Math.floor(to * SR); i++) samples[i] = i % 2 ? 8000 : -8000;
  }
  return encodeWav(samples, SR);
}

module.exports = { SR, speechWav };
