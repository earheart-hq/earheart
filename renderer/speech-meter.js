// One live microphone meter per page, shared by dictation and private setup
// practice. The page supplies only the latest RMS, never the audio samples.
const meter = /** @type {HTMLCanvasElement} */ (document.getElementById("meter"));
// A canvas with no other context type always yields its 2d context.
const meterCtx = /** @type {CanvasRenderingContext2D} */ (meter.getContext("2d"));

// The audio worklet posts levels on its own cadence (~32ms), so we don't
// redraw the wave per message. Instead each animation frame reads the newest
// level and advances the ripple model on a requestAnimationFrame loop.
/** @type {number | null} */
let meterRaf = null;

// The waveform ("Ripple · Pulses"): a fixed row of bars centred in the strip
// that never moves sideways. The middle bars swell with the voice, and every
// word or phrase burst sends a crest outward to both edges, fading as it
// travels, like rings from a stone dropped in water. "The voice" is loudness
// above the room: an adaptive noise floor follows the quietest moments, so a
// fan, hum or hiss settles the row to round dots instead of keeping it busy.
// Nothing is kept per take: on pause or stop the crests in flight finish and
// the row comes to rest.
//
// Bar width and gap are whole DEVICE pixels and every bar sits on a whole
// pixel (see waveGeometry): at 125% or 150% display scaling a fractional bar
// is anti-aliased differently at every position, so identical bars would
// render visibly different widths. Heights are fractional but centred on the
// strip's midline, so each bar's two caps anti-alias as mirror images and a
// height change is smooth rather than a 1px step.
const WAVE_BAR_PX = 3; // CSS px per bar (rounded to whole device px)
const WAVE_GAP_PX = 2; // CSS px between bars (rounded to whole device px)
const WAVE_HEADROOM_PX = 4; // CSS px kept clear above and below the tallest bar
const WAVE_CREST_SPEED = 100; // CSS px per second a crest travels outward
const WAVE_CREST_PX = 8.5; // CSS px: half-width of a crest
const WAVE_CREST_FADE_EXP = 0.65; // fade exponent as a crest travels to the edge
const WAVE_CREST_GROW_MS = 120; // a new crest keeps taking the burst's peak this long
const WAVE_BURST_MS = 240; // minimum interval between sustained bursts (rising bursts fire at 0.65×)
const WAVE_BURST_SLOW_MS = 260; // slow follower of voice used to re-arm burst detection
const WAVE_BURST_FLOOR = 0.14; // voice level required to emit a crest
const WAVE_BURST_MIN_AMP = 0.28; // minimum initial amplitude for an emitted crest
const WAVE_SOURCE_GAIN = 0.85; // centre swell strength
const WAVE_SOURCE_PX = 10; // CSS px: half-width of the live swell at the centre
const WAVE_GLOW_RISE_MS = 35; // centre swell time constant going up
const WAVE_GLOW_FALL_MS = 140; // ... and coming down
const WAVE_BAR_RISE_MS = 15; // bar smoothing time constant going up
const WAVE_BAR_FALL_MS = 35; // ... and coming down
// Adaptive noise floor in dB: follows quiet moments quickly and louder room
// tone slowly so steady noise settles to dots while speech spans full height.
const WAVE_FLOOR_MIN = 0.003; // RMS floor minimum so a near-silent mic doesn't magnify breath
const WAVE_FLOOR_FALL_MS = 300; // noise floor time constant following a quieter room
const WAVE_FLOOR_RISE_DB_S = 3; // dB per second the floor climbs to a louder room
const WAVE_FLOOR_WARMUP_MS = 600; // the first moments of a take learn the room quickly
const WAVE_WARMUP_FALL_MS = 96; // follow gaps between words without chasing a single quiet batch
const WAVE_WARMUP_RISE_MS = 250; // let a sustained sound establish the room level
const WAVE_GATE_DB = 5; // dB above the floor before anything moves
const WAVE_FULL_DB = 6; // dB above the floor that reaches full height, at least
const WAVE_CEIL_FALL_DB_S = 4; // dB per second the full-height ceiling relaxes after a loud peak
// The wave is drawn in the palette's --accent (tokens.css), read from the
// stylesheet rather than duplicated so it can't drift and follows the
// appearance. Re-read when the scheme flips; a resting row repaints at once.
let waveColor = "";
function readWaveColor() {
  waveColor = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
}
readWaveColor();
function refreshMeter() {
  readWaveColor();
  drawMeter();
}
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", refreshMeter);
// Whether this session has captured any audio yet: the row of dots appears
// with the first samples (The Filled Dot Contract) and stays through stop.
let waveStarted = false;
let waveGlow = 0; // eased voice (0..1) driving the centre bars
let waveFloor = 0; // RMS of the room without the voice (0 = not yet heard)
let waveHeardMs = 0; // ms of captured audio this take, for the floor's warm-up
let waveCeilDb = WAVE_FULL_DB; // dB above the floor of the voice's recent peaks
let waveBurstSinceMs = WAVE_BURST_MS; // ms since the last emitted burst crest
let waveBurstArmed = true; // whether a dip has re-armed an early rising burst
let waveBurstSlow = 0; // slow follower of voice for burst re-arming
/** @type {{ age: number; amp: number }[]} */
let waveCrests = []; // in flight; age in ms since the burst
/** @type {number[]} */
let waveBars = []; // displayed height (0..1) per bar, index 0 at the left
let waveFrameAt = 0; // rAF timestamp of the previous meter frame (0 = loop idle)
// biome-ignore lint/correctness/noUnusedVariables: read by the overlay smoke test's frame-clock checks
let waveFrames = 0; // frames drawn

/**
 * How far the voice stands above the room, 0..1, advancing the adaptive noise
 * floor by one live frame.
 * @param {number} level worklet RMS
 * @param {number} dt ms since the previous frame
 */
function waveVoice(level, dt) {
  const rms = Math.max(0, level);
  if (!rms && !waveFloor) return 0; // no samples yet: learn nothing
  waveHeardMs += dt;
  // The very first batch can already be speech. Start at the quiet floor
  // and learn more from gaps than peaks so the first word stays visible.
  if (!waveFloor) waveFloor = WAVE_FLOOR_MIN;
  if (waveHeardMs < WAVE_FLOOR_WARMUP_MS) {
    const previousFloor = waveFloor;
    const tau = rms < waveFloor ? WAVE_WARMUP_FALL_MS : WAVE_WARMUP_RISE_MS;
    waveFloor += (rms - waveFloor) * (1 - Math.exp(-dt / tau));
    // Peaks are relative to the floor. As we learn a louder room, subtract
    // that rise so the room's first sound doesn't dwarf the next word.
    if (waveFloor > previousFloor) waveCeilDb -= 20 * Math.log10(waveFloor / previousFloor);
  } else if (rms < waveFloor) {
    waveFloor += (rms - waveFloor) * (1 - Math.exp(-dt / WAVE_FLOOR_FALL_MS));
  } else {
    waveFloor = Math.min(rms, waveFloor * 10 ** ((WAVE_FLOOR_RISE_DB_S * dt) / 1000 / 20));
  }
  waveFloor = Math.max(WAVE_FLOOR_MIN, waveFloor);
  const db = 20 * Math.log10(Math.max(rms, 1e-6) / waveFloor);
  waveCeilDb = Math.max(db, WAVE_FULL_DB, waveCeilDb - (WAVE_CEIL_FALL_DB_S * dt) / 1000);
  return Math.min(1, Math.max(0, (db - WAVE_GATE_DB) / Math.max(1, waveCeilDb - WAVE_GATE_DB)));
}

/**
 * Advance the burst detector by one live frame and return the amplitude of a
 * newly emitted crest, or 0. Emits on a fresh speech rise after a dip (with a
 * minimum spacing of 0.65× WAVE_BURST_MS) or periodically every WAVE_BURST_MS
 * during sustained speech.
 * @param {number} voice voice above the room, 0..1
 * @param {number} dt ms since the previous frame
 */
function waveBurst(voice, dt) {
  waveBurstSinceMs += dt;
  waveBurstSlow += (voice - waveBurstSlow) * (1 - Math.exp(-dt / WAVE_BURST_SLOW_MS));
  if (voice < 0.08 || voice < waveBurstSlow * 0.7) waveBurstArmed = true;
  const risingBurst = waveBurstArmed && voice > WAVE_BURST_FLOOR && waveBurstSinceMs >= WAVE_BURST_MS * 0.65;
  const sustainedBurst = voice > WAVE_BURST_FLOOR && waveBurstSinceMs >= WAVE_BURST_MS;
  if (risingBurst || sustainedBurst) {
    waveBurstSinceMs = 0;
    waveBurstArmed = false;
    return Math.max(WAVE_BURST_MIN_AMP, voice);
  }
  return 0;
}

/**
 * Bar heights (0..1) the row is heading for: the centre swell, and each crest
 * as a soft bump at its travelled distance, fading towards the edges.
 * @param {number} count bars in the row (odd)
 * @param {number} pitchCss bar pitch in CSS px
 */
function waveTargets(count, pitchCss) {
  const mid = (count - 1) / 2;
  const out = new Array(count).fill(0);
  const reach = (mid + 1) * pitchCss; // CSS px to the edge
  for (let i = 0; i < count; i++) {
    const r = Math.abs(i - mid) * pitchCss;
    let v = WAVE_SOURCE_GAIN * waveGlow * Math.exp(-((r / WAVE_SOURCE_PX) ** 2));
    for (const crest of waveCrests) {
      const front = (crest.age / 1000) * WAVE_CREST_SPEED;
      const fade = Math.max(0, 1 - front / reach) ** WAVE_CREST_FADE_EXP;
      v = Math.max(v, crest.amp * fade * Math.exp(-(((r - front) / WAVE_CREST_PX) ** 2)));
    }
    out[i] = v;
  }
  return out;
}

// undefined waits for the first batch. null lets the crests run out.
/** @type {() => number | null | undefined} */
let readLevel = () => null;

/** @param {number} now */
function meterFrame(now) {
  let moved = false;
  // Samples can beat the first paint. Give the bars one frame of attack then.
  const dt = waveFrameAt ? Math.min(now - waveFrameAt, 50) : 1000 / 60;
  waveFrameAt = now;
  waveFrames++;
  // The voice drives the row only while audio is actually being captured; a
  // paused or stopped take lets the glow fall and the crests run out.
  const level = readLevel();
  const live = typeof level === "number";
  if (live) waveStarted = true;
  const voice = live ? waveVoice(level, dt) : 0;
  waveGlow += (voice - waveGlow) * (1 - Math.exp(-dt / (voice > waveGlow ? WAVE_GLOW_RISE_MS : WAVE_GLOW_FALL_MS)));
  if (!live && waveGlow < 0.005) waveGlow = 0;
  for (const crest of waveCrests) {
    crest.age += dt;
    if (crest.age <= WAVE_CREST_GROW_MS) crest.amp = Math.max(crest.amp, voice);
  }
  if (live) {
    const amp = waveBurst(voice, dt);
    if (amp > 0) waveCrests.push({ age: 0, amp });
  }
  const { dpr, pitch } = waveGeometry();
  const count = waveBarCount();
  const pitchCss = pitch / dpr;
  const reachMs = ((((count - 1) / 2 + 1) * pitchCss) / WAVE_CREST_SPEED) * 1000;
  waveCrests = waveCrests.filter((crest) => crest.age < reachMs);
  const targets = waveTargets(count, pitchCss);
  if (waveBars.length !== count) waveBars = new Array(count).fill(0);
  const rise = 1 - Math.exp(-dt / WAVE_BAR_RISE_MS);
  const fall = 1 - Math.exp(-dt / WAVE_BAR_FALL_MS);
  for (let i = 0; i < count; i++) {
    const diff = targets[i] - waveBars[i];
    waveBars[i] += diff * (diff > 0 ? rise : fall);
    if (Math.abs(diff) > 0.005) moved = true;
  }
  if (waveCrests.length || waveGlow > 0) moved = true;
  drawMeter();
  // Keep animating while a take is open and not paused, including the moments
  // before its first samples (the loop can start before startedAt is set);
  // once the row has come to rest after stop, or while a take is paused, let
  // it idle. Resume restarts the loop (togglePause).
  if (level !== null || moved) {
    meterRaf = requestAnimationFrame(meterFrame);
  } else {
    meterRaf = null;
    waveFrameAt = 0;
  }
}

/** @param {typeof readLevel} source */
function startMeter(source) {
  readLevel = source;
  if (meterRaf === null) meterRaf = requestAnimationFrame(meterFrame);
}

function stopMeter() {
  readLevel = () => null;
  if (meterRaf !== null) {
    cancelAnimationFrame(meterRaf);
    meterRaf = null;
    waveFrameAt = 0;
  }
}

// The meter flexes to fill the control row, so its rendered width varies with
// the card size and the display scale. The backing store must match the
// device pixels Chromium actually paints the box at: rounding
// width × devicePixelRatio ourselves can land one pixel off at 125%/175%,
// and then the whole bitmap is resampled and every bar edge goes soft. The
// observer reports the true device-pixel box where the engine supports it.
/** @param {ResizeObserverEntry[]} [entries] */
function resizeMeter(entries) {
  const box = entries?.[0]?.devicePixelContentBoxSize?.[0];
  let w;
  let h;
  if (box) {
    w = box.inlineSize;
    h = box.blockSize;
  } else {
    const rect = meter.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    w = Math.round(rect.width * dpr);
    h = Math.round(rect.height * dpr);
  }
  w = Math.max(1, w);
  h = Math.max(1, h);
  if (meter.width !== w || meter.height !== h) {
    meter.width = w;
    meter.height = h;
    drawMeter(); // repaint into the resized buffer (a resize clears the canvas)
  }
}

// Bar width and pitch (bar + gap) in whole device pixels for the current
// display scale.
function waveGeometry() {
  const dpr = window.devicePixelRatio || 1;
  const bar = Math.max(2, Math.round(WAVE_BAR_PX * dpr));
  const gap = Math.max(2, Math.round(WAVE_GAP_PX * dpr));
  return { dpr, bar, pitch: bar + gap };
}

// How many bars fit the strip: odd, so one bar sits exactly in the middle.
function waveBarCount() {
  const { bar, pitch } = waveGeometry();
  const count = Math.max(1, Math.floor((meter.width - bar) / pitch) + 1);
  return count % 2 ? count : count - 1;
}

// The row: evenly spaced, fully rounded coral bars on the bare surface,
// centred in the strip on whole device pixels. A bar's height is its
// waveBars value on the full strip height (less headroom), never shorter than
// its width, so a quiet bar is a round dot and silence draws a dotted line.
// Both ends of the row fade into the surface over 24px via a CSS mask on
// #meter.
function drawMeter() {
  const w = meter.width;
  const h = meter.height;
  if (!w || !h) return;
  const { dpr, bar, pitch } = waveGeometry();
  meterCtx.clearRect(0, 0, w, h);
  if (!waveStarted) return;
  const count = waveBarCount();
  const maxAmp = Math.max(bar, h - 2 * Math.round(WAVE_HEADROOM_PX * dpr));
  const x0 = Math.floor((w - ((count - 1) * pitch + bar)) / 2);
  meterCtx.fillStyle = waveColor;
  meterCtx.beginPath();
  for (let i = 0; i < count; i++) {
    const amp = Math.max(bar, (waveBars[i] ?? 0) * maxAmp);
    meterCtx.roundRect(x0 + i * pitch, (h - amp) / 2, bar, amp, bar / 2);
  }
  meterCtx.fill();
}

// Keep the waveform canvas's backing store matched to its flexed CSS box. The
// observer fires once on observe() (sizing the canvas before the first draw) and
// again on any later change (window/DPR/layout), so the bars are always crisp.
// device-pixel-content-box reports the exact painted size (see resizeMeter);
// fall back to the content box where the engine doesn't support it.
const meterObserver = new ResizeObserver(resizeMeter);
try {
  meterObserver.observe(meter, { box: "device-pixel-content-box" });
} catch {
  meterObserver.observe(meter);
}

function rearmMeter() {
  waveBurstSinceMs = WAVE_BURST_MS;
  waveBurstArmed = true;
  waveBurstSlow = 0;
}

function resetMeter() {
  // A new take starts a fresh row: blank until the first samples arrive.
  waveStarted = false;
  waveGlow = 0;
  waveFloor = 0;
  waveHeardMs = 0;
  waveCeilDb = WAVE_FULL_DB;
  rearmMeter();
  waveCrests = [];
  waveBars = [];
  drawMeter(); // repaint blank; the rAF loop starts once mic is live
}

const SpeechMeter = {
  start: startMeter,
  stop: stopMeter,
  reset: resetMeter,
  refresh: refreshMeter,
  rearm: rearmMeter,
  get started() {
    return waveStarted;
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = SpeechMeter;
