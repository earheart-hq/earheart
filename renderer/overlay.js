// Overlay renderer: owns the microphone. Records 16 kHz mono PCM via an
// AudioWorklet, encodes WAV on stop, and ships it to the main process.
// The cast: the tag behind an id is in the markup, which tsc cannot see;
// renderer/types/page-ids.d.ts records it (test/renderer-types.test.js).
/** @type {ById<OverlayPageIds>} */
const $ = (id) => /** @type {any} */ (document.getElementById(id));

const SAMPLE_RATE = 16000;

const card = $("card");
const stopBtn = $("stop");
const pauseBtn = $("pause");
const cancelBtn = $("cancel");
const statusText = $("status-text");
const detailText = $("detail-text");
const timerEl = $("timer");
const meter = $("meter");
// A canvas with no other context type always yields its 2d context.
const meterCtx = /** @type {CanvasRenderingContext2D} */ (meter.getContext("2d"));
const transcriptEl = $("transcript");
const transcriptCleanEl = $("transcript-clean");
const transcriptRawEl = $("transcript-raw");
const progressEl = $("progress");
const progressFill = $("progress-fill");
const updateEl = $("update");
const updateTitle = $("update-title");
const updateNote = $("update-note");
const updateNotes = $("update-notes");
const updateBar = $("update-bar");
const updateBarFill = $("update-bar-fill");
const updateNow = $("update-now");
const updateOuts = $("update-outs");
const updateSkip = $("update-skip");
const updateNever = $("update-never");
const updateClose = $("update-close");
const takeActions = $("take-actions");
const takeNote = $("take-note");
const takeRetry = $("take-retry");
const takeDiscard = $("take-discard");

/**
 * One open take: startRecording builds it, teardown retires it.
 * @typedef {object} Recording
 * @property {number} sid
 * @property {string} microphoneNotice
 * @property {number} recoveries
 * @property {boolean | "swapped"} recovering
 * @property {boolean} [trackEnded]
 * @property {MediaStream} stream
 * @property {MediaStreamAudioSourceNode} source
 * @property {AudioWorkletNode} recorder
 * @property {Float32Array[]} chunks
 * @property {number[]} chunkOffsets
 * @property {number} sampleCount
 * @property {Promise<number | null>} resumedAt
 * @property {(ended?: MediaStreamTrack) => void} onTrackLost
 * @property {number | null} clockProbeId
 * @property {boolean} clockRetried
 * @property {boolean} clockSwapping
 * @property {number | null} guardUntil
 * @property {boolean} guardSpent
 * @property {number | undefined} inputLatency
 * @property {number | null} startedAt
 * @property {number | null} pausedAt
 * @property {number} pausedMs
 * @property {boolean} draining
 * @property {number} committedSamples
 * @property {number} seq
 * @property {number} timerId
 * @property {number} maxSeconds
 * @property {number | null} maxTimerId
 * @property {boolean} capWarned
 * @property {number | null} partialTimerId
 * @property {Promise<void>} [flushed]
 */
/** The recorder worklet's node (recorder-worklet.js). @typedef {AudioWorkletNode} RecorderNode */
/**
 * A capture event for the cue lifecycle (record-cues.js cueStep).
 * @typedef {{ type: string; sid: number | null }} CueEvent
 */
/**
 * Chromium reports the mic path's latency in a track's settings; the DOM lib
 * doesn't list it.
 * @typedef {{ getSettings?: () => MediaTrackSettings & { latency?: number } }} LatencyTrack
 */
/** @type {Recording | null} */
let recording = null; // { sid, stream, source, recorder, chunks, startedAt, timerId, maxTimerId, partialTimerId }
let generation = 0; // bumped on every start/teardown to invalidate stale awaits
/** @type {number | null} */
let currentSid = null; // session id from the main process
let stopWhenReady = false; // stop arrived while getUserMedia was still pending
const levels = new Array(24).fill(0);
// The discard hotkey as the user reads it ("Ctrl+Alt+X"), from record:start;
// empty when none is set. The ✕ key's tooltip names it.
let discardHotkeyLabel = "";

// Record cues (#341, record-cues.js): opt-in tones when capture really starts,
// when a live take stops, and when the mic fails. The start cue plays on the
// recording context itself, so its span maps onto capture frames exactly and
// is dropped from the take; stop and error cues play on a separate output
// context, because teardown suspends the recording one the moment a take ends.
// A cue is a courtesy: every path here is wrapped so a sound failure never
// reaches capture or delivery.
/** @type {{ volume: number } | null} */
let cueSounds = null; // { volume } for the current take, null when sounds are off
let cueState = initialCueState();
const cuePlayer = createCuePlayer();
/** @type {AudioContext | null} */
let cueContext = null; // created on the first take with sounds on
// Suspend the cue context this long after its last cue ends.
const CUE_PARK_AFTER_MS = 1000;
// The cues this page tried to play, newest last (read by the overlay smoke).
/** @type {{ cue: string; sid: number | null; played: boolean }[]} */
const cueLog = [];

function ensureCueContext() {
  try {
    if (!cueContext || cueContext.state === "closed") cueContext = new AudioContext();
    cueContext.resume().catch(() => {});
    return cueContext;
  } catch {
    cueContext = null;
    return null;
  }
}

// Feed one capture event to the cue lifecycle and play what it earns. The
// reducer always runs; a cue only sounds when the user turned sounds on.
// Returns the played cue's handle (see playCue), or null.
/**
 * @param {CueEvent} event
 * @param {AudioContext | null} [startContext]
 */
function stepCue(event, startContext = null) {
  try {
    const prev = cueState;
    const { state, cue } = cueStep(cueState, event);
    cueState = state;
    // A cancel for the current session cuts any cue still sounding — a start
    // cue, or a stop or error cue that already ended the session — because
    // the user wants quiet now. A stale session's cancel touches nothing.
    if (event.type === "cancel" && event.sid === prev.sid) {
      cuePlayer.silence();
      if (cueContext) cuePlayer.park(cueContext, CUE_PARK_AFTER_MS);
    }
    let handle = null;
    if (cue && cueSounds) {
      const ctx = cue === "start" ? startContext : ensureCueContext();
      handle = cuePlayer.play(ctx, cue, cueSounds.volume);
      cueLog.push({ cue, sid: event.sid, played: Boolean(handle) });
      if (cueLog.length > 20) cueLog.shift();
    }
    // The session just ended: park the cue output once its last cue is done
    // (the player voids this if a newer session or cue comes first).
    if (cueContext && state.phase === "ended" && prev.phase !== "ended") {
      cuePlayer.park(cueContext, (handle?.ms || 0) + CUE_PARK_AFTER_MS);
    }
    return handle;
  } catch {
    return null;
  }
}

// Persistent audio engine. Opening the audio stack is the latency-critical path
// of every dictation — whatever the user says before samples flow is lost — so
// the 16 kHz AudioContext and worklet module are warmed at page load and
// normally reused across sessions (a stalled engine can be replaced): suspended while
// idle, resumed per dictation. That leaves getUserMedia as the only real cost
// between the hotkey and a live microphone.
/** @type {AudioContext | null} */
let audioContext = null; // set once the warm-up below resolves
/** @type {Promise<AudioContext> | null} */
let audioEngineReady = null; // Promise<AudioContext>

/** @returns {Promise<AudioContext>} */
function ensureAudioEngine() {
  if (!audioEngineReady) {
    const ready = (async () => {
      const context = new AudioContext({ sampleRate: SAMPLE_RATE });
      // Publish the pending context too: timeout/reset must close it even if
      // addModule is still pending. A retired warm-up may never replace a
      // newer engine or clear that engine's cached promise.
      audioContext = context;
      try {
        await context.audioWorklet.addModule("recorder-worklet.js");
        if (audioContext !== context) throw new Error("Audio engine superseded");
        await context.suspend().catch(() => {});
        return context;
      } catch (err) {
        await context.close().catch(() => {});
        if (audioContext === context) audioContext = null;
        throw err;
      }
    })();
    audioEngineReady = ready;
    ready.catch(() => {
      if (audioEngineReady === ready) audioEngineReady = null;
    });
  }
  return audioEngineReady;
}
ensureAudioEngine();

// Drop (and close) the cached engine so a retry or next session rebuilds it from
// scratch. The escape hatch for a context that died AFTER a successful
// warm-up — an audio backend restart (PipeWire/PulseAudio), a wedged device
// stack — which the resolve-once cache above would otherwise pin until the
// app restarts, failing every dictation.
function resetAudioEngine() {
  const context = audioContext;
  audioContext = null;
  audioEngineReady = null;
  context?.close().catch(() => {});
}

// Once permission and engine readiness resolve, bound the wait for first
// samples. Permission prompts themselves may remain open indefinitely.
const MIC_START_TIMEOUT_MS = 10000;
/** @type {number | null} */
let startWatchdogId = null;

function clearStartWatchdog() {
  if (startWatchdogId !== null) {
    clearTimeout(startWatchdogId);
    startWatchdogId = null;
  }
}

// A running state alone does not prove the render clock is ticking (#371).
// Observe a full second after resume resolves, using measured monotonic time.
// Stop probing on ANY first sample post, including one inside the cue guard.
const MIC_CLOCK_PROBE_MS = 250;
const MIC_CLOCK_STALL_MS = 1000;
/**
 * @param {Recording} rec
 * @param {AudioContext} context
 * @param {Promise<number | null>} resumedAt
 * @param {() => void} recover
 */
function watchMicClock(rec, context, resumedAt, recover) {
  let resumed = false;
  let lastTime = context.currentTime;
  /** @type {number | null} */
  let stillSince = null;
  resumedAt.then((at) => {
    if (at === null) return;
    resumed = true;
    lastTime = context.currentTime;
    stillSince = at;
  });
  const probe = () => {
    rec.clockProbeId = null;
    if (recording !== rec || rec.guardUntil !== null) return;
    const [track] = rec.stream.getAudioTracks();
    const now = performance.now();
    const time = context.currentTime;
    if (!resumed || context.state !== "running" || track?.readyState !== "live" || track.muted || !track.enabled) {
      stillSince = null;
    } else if (time !== lastTime || stillSince === null) {
      stillSince = now;
    } else if (now - stillSince >= MIC_CLOCK_STALL_MS) {
      recover();
      return;
    }
    lastTime = time;
    rec.clockProbeId = setTimeout(probe, MIC_CLOCK_PROBE_MS);
  };
  rec.clockProbeId = setTimeout(probe, MIC_CLOCK_PROBE_MS);
}

// Live preview state: the latest raw and cleaned partial transcripts. The
// cleaned line is the prominent text; the raw tail is the part of the raw
// transcript past the cleaned prefix (what's been heard but not yet cleaned).
/** @type {IpcRecordStart["livePreview"] | null} */
let livePreview = null; // { intervalMs, maxSeconds } when enabled this session
let partialRaw = "";
let partialClean = "";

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
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  readWaveColor();
  drawMeter();
});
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

/** @param {number} now */
function meterFrame(now) {
  let moved = false;
  // Samples can beat the first paint. Give the bars one frame of attack then.
  const dt = waveFrameAt ? Math.min(now - waveFrameAt, 50) : 1000 / 60;
  waveFrameAt = now;
  waveFrames++;
  // The voice drives the row only while audio is actually being captured; a
  // paused or stopped take lets the glow fall and the crests run out.
  const live = Boolean(recording?.startedAt && !recording.pausedAt);
  if (live) waveStarted = true;
  const voice = live ? waveVoice(levels[levels.length - 1], dt) : 0;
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
  if ((recording && !recording.pausedAt) || moved) {
    meterRaf = requestAnimationFrame(meterFrame);
  } else {
    meterRaf = null;
    waveFrameAt = 0;
  }
}

function startMeter() {
  if (meterRaf === null) meterRaf = requestAnimationFrame(meterFrame);
}

function stopMeter() {
  if (meterRaf !== null) {
    cancelAnimationFrame(meterRaf);
    meterRaf = null;
    waveFrameAt = 0;
  }
}

// How long a completed (fraction >= 1) bar lingers before hiding — long enough
// to see it finish (the 0.15s width transition fits inside), short enough not
// to trail into the next phase's own progress.
const PROGRESS_COMPLETE_HOLD_MS = 400;
/** @type {number | null} */
let progressHideTimer = null;

// Statuses whose layout reserves the bar's box (see overlay.css), so a
// completed bar mid-hold can ride through them without a collapse. Terminal
// statuses (done/empty/error) are absent on purpose: there the box isn't
// reserved, so the hold must end WITH the status swap — expiring 400ms later
// would shift the final text mid-read (and park a leftover progress bar under
// the green done dot).
const PROGRESS_HOLD_STATUSES = new Set(["transcribing", "cleaning", "delivering"]);

// Title of the done card by how the text was delivered.
// UI text goes through the catalog (#349): `tr` formats in the window's
// current language, English until main reports another.
/**
 * @param {string} key
 * @param {Record<string, unknown>} [params]
 */
const tr = (key, params) => i18n.t(key, params);

/** @type {Record<string, string>} */
const DONE_TITLE_KEY = {
  clipboard: "overlay.done.clipboard",
  "paste-copy": "overlay.done.pasteCopy",
  paste: "overlay.done.paste",
  // Another app took the clipboard over first: nothing pasted, nothing copied.
  "clipboard-changed": "overlay.done.clipboardChanged",
};

// What setStatus last put on the card, so a language change can put it back
// (i18n-client resets the marked status line and keys to their defaults).
/** @type {{ status: string; title: string; detail: string | undefined } | null} */
let shownStatus = null;

/**
 * @param {string} status
 * @param {string} title
 * @param {string} [detail]
 */
function setStatus(status, title, detail) {
  shownStatus = { status, title, detail };
  card.dataset.status = status;
  $("raw-reason").hidden = true;
  takeActions.hidden = true;
  // The stop key only works while there's a take to stop (a paused take still
  // counts). Disable it for keyboard and assistive tech too, not just
  // visually — the unlit-key style and pointer-events guard live in
  // overlay.css.
  stopBtn.disabled = status !== "recording" && status !== "starting" && status !== "paused";
  // The pause key latches a live take and releases it; anywhere else it is
  // inert. Its label follows the action it would perform.
  pauseBtn.disabled = status !== "recording" && status !== "paused";
  const pauseLabel = status === "paused" ? tr("overlay.resume") : tr("overlay.pause");
  pauseBtn.title = pauseLabel;
  pauseBtn.setAttribute("aria-label", pauseLabel);
  // Pause latches, so it is a toggle: sighted users see the key sitting
  // pressed, and aria-pressed is how that same held state reaches assistive
  // tech.
  pauseBtn.setAttribute("aria-pressed", String(status === "paused"));
  detailText.textContent = detail || "";
  card.toggleAttribute("data-detail", Boolean(detail));
  // The X key's label follows the action it would perform, like pause above.
  // It reads "Dismiss" once nothing can be discarded anymore: in the terminal
  // states the take is settled, and during delivery the paste is already in
  // flight — pipeline:cancel cannot un-type it. Everywhere earlier the
  // promise holds: cancelling before delivery really means nothing is typed.
  const settled = status === "delivering" || status === "done" || status === "empty" || status === "error";
  cancelBtn.title = settled
    ? tr("overlay.dismiss")
    : tr(discardHotkeyLabel ? "overlay.discardTitleHotkey" : "overlay.discardTitle", { hotkey: discardHotkeyLabel });
  cancelBtn.setAttribute("aria-label", settled ? tr("overlay.dismiss") : tr("overlay.discardLabel"));
  statusText.textContent = title;
  // The wave area steps back when a detail line (paste preview, error message,
  // hint) needs its space — see #card[data-detail] in overlay.css.
  syncOverlayHeight();
  // Every phase change retires the previous phase's bar. It stays hidden until
  // the new phase's first pipeline:progress event, so phases that report no
  // progress (remote engines, near-instant steps) never flash an empty track.
  // Exception: a completed bar mid-hold survives into hold-friendly statuses
  // so the user sees it actually finish; its own timer hides it.
  if (!progressHideTimer || !PROGRESS_HOLD_STATUSES.has(status)) resetProgress();
}

// Cancel a pending completion hold; returns whether one was active (i.e. the
// on-screen width still belongs to the previous, completed phase).
function clearProgressHold() {
  if (!progressHideTimer) return false;
  clearTimeout(progressHideTimer);
  progressHideTimer = null;
  return true;
}

function resetProgress() {
  clearProgressHold();
  progressEl.hidden = true;
  progressFill.style.width = "0";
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

// Milliseconds of audio actually captured: wall time since the first samples,
// minus every paused span (including one still open). The visible timer and
// the max-duration cap both read this, so they can never disagree.
/** @param {Recording} rec a take that has started (every caller checks startedAt) */
function capturedMs(rec) {
  return (rec.pausedAt ?? Date.now()) - /** @type {number} */ (rec.startedAt) - rec.pausedMs;
}

/** @param {number} seconds */
function clockText(seconds) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// Whole seconds left before the max-duration cap stops the take, once inside
// the last minute; null before that. Rounded up, so the countdown reads 0:01
// (not 0:00) for the final second the cap still lets through.
/**
 * @param {number} capturedMs
 * @param {number} capSeconds
 * @param {number} [warnMs]
 */
function capCountdown(capturedMs, capSeconds, warnMs = 60000) {
  const remainingMs = capSeconds * 1000 - capturedMs;
  if (remainingMs > warnMs) return null;
  return Math.max(0, Math.ceil(remainingMs / 1000));
}

// The status title while capturing: in the last minute before the cap it
// says the take is about to stop, so the user can wrap up their thought.
/** @param {Recording} rec */
function listeningTitle(rec) {
  return rec.capWarned ? tr("overlay.stoppingSoon") : tr("overlay.listening");
}

function updateTimer() {
  // startedAt is set on the FIRST audio samples, not at setup: the timer
  // counts captured audio, so it starts the moment "Listening…" appears —
  // and holds while the take is paused.
  if (!recording?.startedAt) return;
  const captured = capturedMs(recording);
  const left = capCountdown(captured, recording.maxSeconds);
  if (left === null) {
    timerEl.textContent = clockText(Math.floor(captured / 1000));
    return;
  }
  // The last minute counts down to the cap instead of up, in the accent
  // colour. The status title changes once, so assistive tech (the status is
  // an aria-live region) announces the warning without a per-second chatter.
  timerEl.textContent = `−${clockText(left)}`;
  if (!recording.capWarned) {
    recording.capWarned = true;
    card.toggleAttribute("data-cap-warning", true);
    if (!recording.pausedAt) {
      setStatus("recording", listeningTitle(recording), recording.microphoneNotice || "");
    }
  }
}

/**
 * @param {Float32Array[]} chunks
 * @param {number} [knownTotal]
 */
function encodeWav(chunks, knownTotal) {
  const total = knownTotal !== undefined ? knownTotal : totalSamples(chunks);
  const buffer = new ArrayBuffer(44 + total * 2);
  const view = new DataView(buffer);
  /**
   * @param {number} offset
   * @param {string} str
   */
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
  // One convention with main (main/util/wav.js toPcm16Sample): round(s·32768)
  // clamped to [-32768, 32767], so both signs scale alike and a sample reads
  // back (÷32768, wavToFloat32) as itself. NaN stays NaN, which the Int16Array
  // stores as 0.
  const pcm = new Int16Array(buffer, 44, total);
  let offset = 0;
  for (let c = 0; c < chunks.length; c++) {
    const chunk = chunks[c];
    const len = chunk.length;
    for (let i = 0; i < len; i++) {
      pcm[offset++] = Math.max(-32768, Math.min(32767, Math.round(chunk[i] * 32768)));
    }
  }
  return buffer;
}

// Total samples recorded so far across all worklet chunks.
/** @param {Float32Array[]} chunks */
function totalSamples(chunks) {
  let n = 0;
  for (let i = 0; i < chunks.length; i++) n += chunks[i].length;
  return n;
}

/**
 * @param {Recording} rec
 * @param {Float32Array} samples
 */
function pushChunk(rec, samples) {
  rec.chunkOffsets.push(rec.sampleCount);
  rec.chunks.push(samples);
  rec.sampleCount += samples.length;
}

// Find the first chunk whose end exceeds `from` via binary search over cumulative
// offsets, so live-preview slicing stays O(log N + chunk) on long recordings.
/**
 * @param {number[]} chunkOffsets
 * @param {number} from
 */
function firstChunkIndex(chunkOffsets, from) {
  let lo = 0;
  let hi = chunkOffsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (chunkOffsets[mid] <= from) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Flatten the recorded samples in [from, to) into one buffer. Uses `chunkOffsets`
// when available to jump straight to `from`, so we only ever touch the slice the
// live preview needs — not the whole growing buffer.
/**
 * @param {Float32Array[]} chunks
 * @param {number} from
 * @param {number} to
 * @param {number[] | null} [chunkOffsets]
 */
function flattenRange(chunks, from, to, chunkOffsets = null) {
  const flat = new Float32Array(to - from);
  if (!chunks.length || to <= from) return flat;
  let idx = chunkOffsets && chunkOffsets.length === chunks.length ? firstChunkIndex(chunkOffsets, from) : 0;
  let pos = chunkOffsets && chunkOffsets.length === chunks.length ? chunkOffsets[idx] : 0;
  let out = 0;
  for (; idx < chunks.length; idx++) {
    const chunk = chunks[idx];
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

// A chunk boundary is only committed when the trailing QUIET_WINDOW_SEC of
// audio sits below QUIET_RMS — i.e. in a natural pause — because a boundary
// that lands mid-word decodes that word wrong on both sides, and the committed
// chunk texts are reused verbatim in the FINAL transcript (see main/
// live-preview.js). The hard cap (2× the soft target) bounds the wait through
// uninterrupted speech: worst case the boundary is forced mid-speech, which
// costs a little accuracy on one word rather than unbounded re-decode cost.
const QUIET_WINDOW_SEC = 0.3;
const QUIET_RMS = 0.012;
// How far a forced boundary may move back to find a calmer place to cut, and
// how finely that range is scanned. Three seconds is long enough to reach the
// gap between two sentences at speaking pace, short enough that the audio
// handed to the next chunk stays small.
const BOUNDARY_SEARCH_SEC = 3;
const BOUNDARY_HOP_SEC = 0.05;

// RMS of the trailing `windowSamples` recorded samples.
/**
 * @param {Float32Array[]} chunks
 * @param {number} windowSamples
 */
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

// Live preview, append-only and chunked: each tick we ship only the audio of the
// CURRENT in-progress chunk (the samples since the last committed boundary), so
// decode cost stays flat regardless of how long the dictation runs. Once that
// chunk reaches `chunkSeconds` AND the dictation pauses (or the hard cap
// forces it), we send it one last time marked `final` and advance the
// boundary, freezing it into the committed transcript on the main side and
// starting a fresh chunk.
//
// With `display` off, the chunking still runs — the committed chunk decodes
// become the final transcript's prefix — but the in-progress ticks (pure
// preview cosmetics) are skipped, so no per-tick decode cost is paid.
function sendPartial() {
  if (!recording || !livePreview) return;
  // Paused: nothing new was recorded, so skip the tick entirely rather than
  // re-decoding the same in-progress chunk on every interval.
  if (recording.pausedAt) return;
  const total = recording.sampleCount;
  const from = recording.committedSamples;
  if (total <= from) return; // nothing new recorded since the last commit

  const chunkSamples = (livePreview.chunkSeconds || 10) * SAMPLE_RATE;
  const liveSamples = total - from;
  const windowSamples = Math.floor(QUIET_WINDOW_SEC * SAMPLE_RATE);
  const paused = liveSamples >= chunkSamples && trailingRms(recording.chunks, windowSamples) < QUIET_RMS;
  const forced = !paused && liveSamples >= chunkSamples * 2;
  const final = paused || forced;
  if (!final && !livePreview.display) return;

  // A pause-triggered boundary is already sitting in silence. A forced one is
  // cutting through speech, so it moves back to the quietest window in the last
  // BOUNDARY_SEARCH_SEC instead of splitting whatever word is being said right
  // now (see chunk-boundary.js). Everything after the boundary stays live and
  // is re-sent with the next chunk, so nothing is skipped either way.
  let boundary = total;
  if (forced) {
    const searchFrom = Math.max(from + chunkSamples, total - BOUNDARY_SEARCH_SEC * SAMPLE_RATE);
    boundary =
      searchFrom +
      quietestOffset(
        flattenRange(recording.chunks, searchFrom, total, recording.chunkOffsets),
        windowSamples,
        Math.floor(BOUNDARY_HOP_SEC * SAMPLE_RATE)
      );
  }

  const samples = flattenRange(recording.chunks, from, final ? boundary : total, recording.chunkOffsets);
  // Did the user speak inside this chunk? Paired with the decode on the main
  // side: speech in, no text out, means the words are still in the audio and it
  // must be decoded again (see speech-probe.js and main/live-preview.js).
  // Probed for committed chunks only — the rule lives in speech-probe.js.
  const hasSpeech = chunkSpeechVerdict(final, samples, SAMPLE_RATE);
  earheart.send("audio:partial", {
    sid: recording.sid,
    seq: recording.seq,
    final,
    fromSample: from,
    hasSpeech,
    wav: encodeWav([samples], samples.length),
  });

  if (final) {
    // Freeze this chunk: future ticks send only audio recorded after it.
    recording.committedSamples = boundary;
    recording.seq += 1;
  }
}

// Paint the two layers. The prefix-reconcile logic lives in transcript.js so it
// can be unit-tested; here we just apply the result to the DOM. Showing/hiding
// the transcript toggles `hidden` (in/out of layout) and the card's
// `data-transcript` flag (which adds the divider above the controls), then resizes
// the window to fit. The whole card fades via its own opacity transition.
function renderTranscript() {
  const { clean, tail, hasText } = reconcileTranscript(partialRaw, partialClean);
  transcriptCleanEl.textContent = clean;
  transcriptRawEl.textContent = tail;
  transcriptEl.hidden = !hasText;
  if (hasText) card.setAttribute("data-transcript", "");
  else card.removeAttribute("data-transcript");
  syncOverlayHeight();
}

function clearTranscript() {
  partialRaw = "";
  partialClean = "";
  renderTranscript();
}

// The floating card and most docks grow upward. At the notch, or docked at the
// top of the screen, the top stays fixed and the live preview follows the
// newest lines in a bounded area below the controls.
const CARD_MARGIN = 12; // matches #card margin in overlay.css
const SIDE_MARGIN = 10; // the shoulders above and below a card docked at a side
let lastReportedHeight = 0;
let cardMargin = CARD_MARGIN; // above and below the card, in this layout
let measuredWidth = 0;
function syncOverlayHeight() {
  measuredWidth = window.innerWidth;
  // Measure the natural height before flex shrinks a long transcript to
  // fit the current window. Both docks' three-line limit still applies.
  card.style.height = "";
  card.style.flexShrink = "0";
  const content = card.offsetHeight; // include the floating card's border
  // Docking can change how a notice wraps without changing its text.
  detailText.title = detailText.scrollHeight > detailText.clientHeight ? detailText.textContent || "" : "";
  card.style.flexShrink = "";
  // Pin it so the CSS height transition has a concrete from/to to ease between
  // (it can't animate `height: auto`); the window resizes instantly around it.
  card.style.height = `${content}px`;
  if (!transcriptEl.hidden) transcriptEl.scrollTop = transcriptEl.scrollHeight;
  const height = content + cardMargin * 2;
  if (height !== lastReportedHeight) {
    lastReportedHeight = height;
    earheart.send("overlay:resize", { height });
  }
}

// Electron can deliver overlay:show before the native resize reaches the
// page. Re-measure wrapped lines at the final width, ignoring our own height
// updates so a resize never feeds back into itself.
window.addEventListener("resize", () => {
  if (window.innerWidth !== measuredWidth) syncOverlayHeight();
});

// The first audio samples of the session just arrived: the dictation is
// actually being captured from here on, so NOW the card may invite the user to
// talk. Everything that says "you are being heard" — the Listening… status,
// the waveform row, the timer — keys off this moment, not off setup starting.

function micLive() {
  if (!recording || recording.startedAt) return;
  recording.startedAt = Date.now();
  clearStartWatchdog();
  // The max-duration cap counts CAPTURED audio, anchored here alongside the
  // visible timer so the two never disagree: a slow-to-wake device must not
  // eat dictation time, and a mic that never delivers is the watchdog's
  // error to report — not a premature empty "Nothing heard".
  recording.maxTimerId = setTimeout(() => stopRecording(), recording.maxSeconds * 1000);
  setStatus("recording", listeningTitle(recording), recording.microphoneNotice || "");
  reportCapture(true);
}

// Tell main whether the microphone is capturing right now (first samples,
// pause, resume, a track that ended). Main lowers other apps' playback while
// it is, when the user opted in (main/ducking/); leaving the recording state
// counts as not capturing there, so stop/cancel/error need no message.
/** @param {boolean} live */
function reportCapture(live) {
  if (recording) earheart.send("record:capture", { sid: recording.sid, live: live && !recording.trackEnded });
}

// The max-recording cap arrives over IPC and arms setTimeout(stopRecording,
// cap * 1000) at the first samples and again on resume. Settings and main
// already keep it to the field's 10–3600 s; anything else reaching here — a
// negative cap fires at once, a huge one never — takes the 600 s default.
// Unlike main's clamp it rejects rather than clamps (9.4 → 600, where main
// stores 10): only main's already-clamped integers arrive here in practice,
// so a value outside the range means something upstream broke.
/** @param {number} value */
function recordingCapSeconds(value) {
  if (!Number.isFinite(value)) return 600;
  const seconds = Math.round(value);
  return seconds >= 10 && seconds <= 3600 ? seconds : 600;
}

// ---- Automatic microphone selection (#339) ----
// renderer/mic-policy.js ranks the devices; this gathers its inputs at take
// start without ever delaying the take or opening a throwaway stream (which
// could be a Bluetooth mic and flip a headset into its call profile).
//
// enumerateDevices() hides labels until this page has had a stream, so the
// labels from the last enumeration made while one was open are kept by id and
// lent to a label-less one. The first take after launch may therefore see no
// labels: every device is then "unknown" and the policy falls back to the saved
// choice or the system default — the same as manual mode, never worse.
const MIC_LOOKUP_BUDGET_MS = 300;
const micLabels = new Map(); // deviceId → label, from the latest labelled enumeration

/**
 * @template T, F
 * @param {Promise<T>} promise
 * @param {F} fallback
 * @returns {Promise<T | F>}
 */
function withinBudget(promise, fallback) {
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    /** @type {Promise<F>} */ (new Promise((resolve) => setTimeout(() => resolve(fallback), MIC_LOOKUP_BUDGET_MS))),
  ]);
}

// Tell main what a labelled enumeration found, so Settings can preview the
// automatic choice without opening a microphone itself. Only when it changed.
let reportedMicrophones = "";
/** @param {{ deviceId: string, label: string, groupId?: string }[]} inputs */
function reportMicrophones(inputs) {
  const devices = inputs
    .slice(0, 64)
    .map((d) => ({ deviceId: d.deviceId, label: d.label, ...(d.groupId ? { groupId: d.groupId } : {}) }));
  const key = JSON.stringify(devices);
  if (key === reportedMicrophones) return;
  reportedMicrophones = key;
  try {
    earheart.send("mics:seen", { devices });
  } catch {}
}

async function listMicrophones() {
  try {
    const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
    if (all.some((d) => d.label)) {
      micLabels.clear();
      for (const d of all) if (d.label) micLabels.set(d.deviceId, d.label);
    }
    const listed = all.map((d) => (d.label ? d : { ...d, label: micLabels.get(d.deviceId) || "" }));
    // With the cached labels, so an unplug seen while labels are hidden still
    // reaches Settings.
    if (listed.some((d) => d.label)) reportMicrophones(listed);
    return listed;
  } catch {
    return [];
  }
}

/**
 * @param {IpcRecordStart["mic"]} mic
 * @param {string} savedId
 */
async function pickMicrophone(mic, savedId) {
  const [devices, classes] = await Promise.all([
    withinBudget(listMicrophones(), []),
    withinBudget(earheart.invoke("mics:classes"), null),
  ]);
  return resolveMicrophone({
    mode: mic?.mode,
    savedId,
    includeBluetooth: mic?.includeBluetooth,
    includeVirtual: mic?.includeVirtual,
    devices,
    records: classes?.records || [],
  });
}

// Refresh the cached labels now that a stream is open, and whenever the set of
// devices changes (plug/unplug) so the next take ranks what is really there.
function rememberMicrophoneLabels() {
  listMicrophones().catch(() => {});
}
try {
  navigator.mediaDevices.addEventListener?.("devicechange", () => {
    rememberMicrophoneLabels();
    // A track that died without its "ended" event reaching us: recover now.
    if (recording?.stream.getAudioTracks()[0]?.readyState === "ended") recording.onTrackLost?.();
  });
} catch {}

/** @param {IpcRecordStart} start */
async function startRecording({ sid, deviceId, mic, maxSeconds, livePreview: live, discardHotkey, sounds }) {
  // A new session always supersedes whatever was running.
  teardown();
  const myGeneration = ++generation;
  const isCurrent = () => myGeneration === generation;
  /** @param {MediaStream | null | undefined} stream */
  const stopStream = (stream) => {
    stream?.getTracks().forEach((track) => {
      track.stop();
    });
  };
  currentSid = sid;
  destinationEl.hidden = true;
  destinationEl.textContent = "";
  // Read per take, so a binding saved in Settings shows on the next dictation.
  discardHotkeyLabel = typeof discardHotkey === "string" ? discardHotkey : "";
  stopWhenReady = false;
  livePreview = live?.enabled ? live : null;
  // Read per take, like the cap: a Settings change applies from the next one.
  // Number.isFinite(undefined) is false, so sounds is set past the first test.
  cueSounds =
    Number.isFinite(sounds?.volume) && /** @type {{ volume: number }} */ (sounds).volume > 0
      ? { volume: Math.min(1, /** @type {{ volume: number }} */ (sounds).volume) }
      : null;
  cuePlayer.begin(); // cut the previous take's cue, void its park
  stepCue({ type: "start", sid });
  // Wake the stop/error cue output while the mic opens, off the capture path.
  if (cueSounds) ensureCueContext();
  // Honest status: the mic is NOT live yet. "Listening…" appears only when
  // the first samples arrive (micLive), so the user is never invited to talk
  // into a microphone that isn't capturing.
  setStatus("starting", tr("overlay.startingMic"));
  clearTranscript();
  levels.fill(0);
  // A new take starts a fresh row: blank until the first samples arrive.
  waveStarted = false;
  waveGlow = 0;
  waveFloor = 0;
  waveHeardMs = 0;
  waveCeilDb = WAVE_FULL_DB;
  waveBurstSinceMs = WAVE_BURST_MS;
  waveBurstArmed = true;
  waveBurstSlow = 0;
  waveCrests = [];
  waveBars = [];
  drawMeter(); // repaint blank; the rAF loop starts once mic is live
  timerEl.textContent = "0:00";
  card.removeAttribute("data-cap-warning");
  let microphoneNotice = "";

  /** @type {Promise<MediaStream | null> | null} */
  let streamPromise = null;
  try {
    // The two independent waits overlap: opening the mic and readying the
    // shared context. getUserMedia dominates; the context is usually warm.
    streamPromise = (async () => {
      // Auto mode picks a device now; the saved deviceId is only the fallback
      // and is never rewritten. Manual mode is the saved deviceId, as before.
      let wanted = deviceId;
      if (mic?.mode === "auto") {
        const picked = await pickMicrophone(mic, deviceId);
        if (!isCurrent()) return null;
        wanted = picked.deviceId;
        microphoneNotice = picked.notice;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: microphoneConstraints(wanted),
        });
        if (!isCurrent()) {
          stopStream(stream);
          return null;
        }
        return stream;
      } catch (err) {
        if (!isCurrent()) return null;
        // A saved USB/Bluetooth device can disappear between sessions. Retry
        // once with the system default instead of making every dictation fail.
        if (!wanted || !isMissingMicrophone(err)) throw err;
        microphoneNotice = mic?.mode === "auto" ? tr("overlay.micAutoUnavailable") : tr("overlay.micMissing");
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: microphoneConstraints(),
        });
        if (!isCurrent()) {
          stopStream(stream);
          return null;
        }
        return stream;
      }
    })();
    let [stream, context] = await Promise.all([streamPromise, ensureAudioEngine()]);
    if (myGeneration !== generation || !stream) {
      // Cancelled while the microphone was being opened: shut it down. The
      // shared context stays parked (whoever superseded us manages it).
      stopStream(stream);
      return;
    }
    if (context.state === "closed") {
      // The cached context died behind our back (audio backend restart).
      // Rebuild once rather than failing every dictation until app restart.
      resetAudioEngine();
      context = await ensureAudioEngine();
      if (myGeneration !== generation) {
        stopStream(stream);
        return;
      }
    }
    // Watchdog armed only now that the mic is granted: getUserMedia may
    // legitimately sit on an OS permission prompt for as long as the user
    // ponders it. What must not hang silently is an OPEN stream that never
    // delivers samples — a dead device, or a wedged shared context (which is
    // why a firing watchdog also discards the cached engine).
    startWatchdogId = setTimeout(() => {
      startWatchdogId = null;
      if (!isCurrent() || recording?.startedAt) return;
      teardown();
      resetAudioEngine();
      stepCue({ type: "error", sid });
      earheart.send("record:error", {
        sid,
        message: tr("overlay.micTimeout"),
      });
    }, MIC_START_TIMEOUT_MS);
    // connect runs only once the stream is open (the !stream return above).
    /**
     * @param {AudioContext} context
     * @param {MediaStream} [activeStream]
     */
    function connect(context, activeStream = /** @type {MediaStream} */ (stream)) {
      // Keep the normal resume/graph setup overlap. Probe only after the
      // resume promise resolves; its rejection still uses the main watchdog.
      const resumedAt = context.resume().then(
        () => performance.now(),
        () => null
      );
      /** @type {MediaStreamAudioSourceNode | undefined} */
      let source;
      /** @type {AudioWorkletNode | undefined} */
      let recorder;
      try {
        source = context.createMediaStreamSource(activeStream);
        recorder = new AudioWorkletNode(context, "recorder");
        /** @type {Float32Array[]} */
        const chunks = [];
        /** @type {number[]} */
        const chunkOffsets = [];
        recorder.port.onmessage = (event) => {
          // The node is disconnected on teardown, but a message can already be in
          // flight; never let a stale session's samples leak into the current one.
          if (!recording || recording.clockSwapping || recording.recorder !== recorder) return;
          if (event.data.samples?.length) {
            clearTimeout(recording.clockProbeId ?? undefined);
            recording.clockProbeId = null;
          }
          // Pause handshake: {drained} confirms the worklet flushed its partial
          // batch — everything captured before the pause has now arrived, and
          // from here on paused-era messages are pure muted silence.
          if (event.data.drained) {
            recording.draining = false;
            return;
          }
          // Paused: the track is muted at the source, and whatever still arrives
          // is discarded — the capture stays contiguous and the meter freezes.
          // Until the drain confirm, though, keep accepting: the batch in flight
          // holds the last pre-pause syllable, not pause silence.
          if (recording.pausedAt && !recording.draining) return;
          // First samples: capture is proven live. With sounds on the start cue
          // plays now, on this context's clock, and every frame it can reach (cue
          // end + output and input latency + a tail) is dropped — by capture
          // position, not arrival, so late or bunched posts are cut exactly where
          // the cue ends. With no cue everything passes.
          const { kept: samples, guardDone } = ingestPost(recording, event.data, () => {
            const cue = stepCue({ type: "samples", sid }, context);
            return cue
              ? guardEndFrame({
                  cueEnd: cue.endTime,
                  outputLatency: context.outputLatency,
                  baseLatency: context.baseLatency,
                  // ingestPost calls this synchronously, while the take is still set.
                  inputLatency: /** @type {Recording} */ (recording).inputLatency,
                  sampleRate: context.sampleRate,
                })
              : 0;
          });
          if (guardDone) stepCue({ type: "guardDone", sid });
          if (samples.length === 0) return;
          pushChunk(recording, samples);
          // A batch straddling the start cue includes discarded sound in
          // its RMS. Only the part we kept should drive the first ripple.
          levels.push(samples === event.data.samples ? event.data.rms : trailingRms(recording.chunks, samples.length));
          levels.shift();
          micLive(); // no-op after the first chunk
          // The replacement microphone delivered: the take is capturing again.
          if (recording.recovering === "swapped") {
            recording.recovering = false;
            recording.trackEnded = false;
            if (!recording.pausedAt) {
              setStatus("recording", listeningTitle(recording), recording.microphoneNotice || "");
              reportCapture(true);
            }
          }
        };
        source.connect(recorder);
        // A device unplugged (or a route changed away from) mid-take ends its
        // track. The take goes on either way — stop still delivers what was
        // captured — but first we try once to re-acquire a microphone (#339).
        const [track] = activeStream.getAudioTracks();
        /** @param {MediaStreamTrack | undefined} ended */
        const onTrackEnded = (ended) => {
          // Stale: another session, a stop/cancel that already tore the take down,
          // or a track we already replaced. A second "ended" for the same loss
          // (the event and a devicechange both fire) is absorbed by trackEnded.
          // recorder is set: this closure is built after it is assigned.
          if (
            recording?.recorder !== /** @type {RecorderNode} */ (recorder) ||
            recording.stream.getAudioTracks()[0] !== ended
          )
            return;
          // A clock rebuild is swapping the graph: recoverClock re-checks the
          // track when the new graph is in place, so recover once, on that graph.
          if (recording.clockSwapping) return;
          // A replacement that dies before delivering anything counts as a new
          // loss; otherwise the flag already says this one is being handled.
          if (recording.trackEnded && recording.recovering !== "swapped") return;
          recording.recovering = false;
          recording.trackEnded = true;
          reportCapture(false);
          recoverCapture(recording, /** @type {RecorderNode} */ (recorder), context, { sid, deviceId, mic, isCurrent });
        };
        track?.addEventListener("ended", () => onTrackEnded(track));

        return {
          source,
          recorder,
          chunks,
          chunkOffsets,
          sampleCount: 0,
          resumedAt,
          // Bound to this graph's recorder, so a clock rebuild swaps it too.
          onTrackLost: /** @param {MediaStreamTrack} [ended] */ (ended) =>
            onTrackEnded(ended ?? recording?.stream.getAudioTracks()[0]),
        };
      } catch (err) {
        if (recorder) {
          recorder.port.onmessage = null;
          recorder.port.postMessage("stop");
          recorder.disconnect();
        }
        source?.disconnect();
        throw err;
      }
    }

    /** @param {Recording} rec */
    async function recoverClock(rec) {
      if (!isCurrent() || recording !== rec || rec.clockRetried || rec.recovering) return;
      rec.clockRetried = true;
      rec.recovering = true;
      rec.clockSwapping = true;
      try {
        // Retire only the graph. Keep the selected stream, SID, timers and
        // original startup watchdog while its replacement warms up.
        rec.recorder.port.onmessage = null;
        rec.recorder.port.postMessage("stop");
        rec.source.disconnect();
        rec.recorder.disconnect();
        resetAudioEngine();
        const replacement = await ensureAudioEngine();
        if (!isCurrent() || recording !== rec) return;
        Object.assign(rec, connect(replacement, rec.stream));
        rec.recovering = false;
        rec.clockSwapping = false;
        // The mic may have been lost during the swap; the new graph never saw
        // that "ended" event, so recover now if the track is already dead.
        if (rec.stream.getAudioTracks()[0]?.readyState === "ended") rec.onTrackLost();
        // No second clock probe: another stall reaches the original deadline.
      } catch (err) {
        rec.clockSwapping = false;
        if (!isCurrent() || recording !== rec) return;
        teardown();
        resetAudioEngine();
        stepCue({ type: "error", sid });
        earheart.send("record:error", { sid, message: microphoneErrorMessage(err) });
      }
    }

    const graph = connect(context);
    recording = {
      sid,
      microphoneNotice,
      // Mid-take recovery (#339): how many re-acquires this take has used, and
      // whether one is in flight / its new stream has not delivered yet.
      recoveries: 0,
      recovering: false,
      stream,
      ...graph,
      clockProbeId: null,
      clockRetried: false,
      clockSwapping: false,
      // The start-cue guard: the capture frame the take begins at (0 = no
      // cue, nothing dropped), set on the first samples; guardSpent once
      // samples past it arrive. "Listening…" waits for guardSpent.
      guardUntil: null,
      guardSpent: false,
      // The mic path's own latency when Chromium reports it (seconds).
      inputLatency: /** @type {LatencyTrack | undefined} */ (stream.getAudioTracks()[0])?.getSettings?.().latency,
      // Set by micLive() on the first samples; "Listening…" and the timer wait
      // for it. Until then the card still shows "Starting mic…".
      startedAt: null,
      // Pause bookkeeping: pausedAt holds the timestamp while the take is
      // paused; pausedMs accumulates completed paused spans. Both feed
      // capturedMs(), which the timer and the max-duration cap share.
      pausedAt: null,
      pausedMs: 0,
      // True between sending "drain" to the worklet on pause and its
      // {drained} confirm — the window where paused-era messages still carry
      // pre-pause speech and must not be discarded.
      draining: false,
      // Append-only live preview: `committedSamples` is the sample offset where
      // the current in-progress chunk starts; everything before it has been
      // frozen into committed chunks and need never be re-sent. `seq` counts
      // committed chunks so the main process can tell a growing in-progress chunk
      // from the start of a new one.
      committedSamples: 0,
      seq: 0,
      timerId: setInterval(updateTimer, 250),
      // Armed by micLive() with the first samples, so the cap and the visible
      // timer share one clock.
      maxSeconds: recordingCapSeconds(maxSeconds),
      maxTimerId: null,
      // Set by updateTimer() once the last minute before the cap begins.
      capWarned: false,
      partialTimerId: livePreview ? setInterval(sendPartial, livePreview.intervalMs || 1200) : null,
    };
    const rec = recording;
    watchMicClock(rec, context, graph.resumedAt, () => recoverClock(rec));
    startMeter(); // rAF loop runs for the whole session (recording is now set)
    rememberMicrophoneLabels(); // a stream is open: labels are readable now
    if (stopWhenReady) {
      stopWhenReady = false;
      stopRecording();
    }
  } catch (err) {
    // Whatever failed, never leak a live microphone: if the mic open itself
    // succeeded (say, the audio engine was what broke — or a later setup step
    // threw), release the granted stream whenever it materializes.
    streamPromise?.then(stopStream).catch(() => {});
    // Only touch shared session state if this session still owns it: a stale
    // catch must not clear a superseding session's watchdog or suspend the
    // context it just resumed.
    if (myGeneration === generation) {
      clearStartWatchdog();
      // resume() may already have run before the throw; park the context so a
      // failed session never leaves the audio thread ticking while idle
      // (suspending an already-suspended context is a no-op).
      audioContext?.suspend().catch(() => {});
      stepCue({ type: "error", sid });
      earheart.send("record:error", {
        sid,
        message: microphoneErrorMessage(err),
      });
    }
  }
}

// One attempt to keep a take alive after its microphone's track ended (a
// device unplugged, a Bluetooth route dropped). Everything captured so far is
// already in rec.chunks and stays there: the worklet and its recorder node are
// untouched, only the source feeding them is swapped, so the WAV is contiguous
// up to the loss and continues after it. A different sample rate on the new
// device is resampled by the AudioContext itself, which is fixed at 16 kHz.
//
// Deliberately conservative, since a regression here touches every take:
//  - at most MAX_RECOVERIES per take, one attempt per loss;
//  - trackEnded stays true (capture reported not-live) until the new stream's
//    first samples arrive, and the error cue is only played if recovery fails;
//  - every await re-checks that this same take is still the current one, so a
//    stop/cancel/new session racing the attempt just releases the new stream.
const MAX_RECOVERIES = 2;

/**
 * @param {Recording} rec
 * @param {AudioWorkletNode} recorder
 * @param {AudioContext} context
 * @param {{ sid: number; deviceId: string; mic: IpcRecordStart["mic"]; isCurrent: () => boolean }} take
 */
async function recoverCapture(rec, recorder, context, { sid, deviceId, mic, isCurrent }) {
  const stillCurrent = () => recording === rec && recording.recorder === recorder && isCurrent();
  /** @param {string} notice */
  const fail = (notice) => {
    if (!stillCurrent()) return;
    rec.recovering = false;
    rec.microphoneNotice = notice;
    if (!rec.pausedAt && rec.startedAt) setStatus("recording", listeningTitle(rec), notice);
    stepCue({ type: "trackEnded", sid });
  };
  if (rec.recoveries >= MAX_RECOVERIES) return fail(tr("overlay.micLostKept"));
  rec.recoveries++;
  rec.recovering = true;
  rec.microphoneNotice = tr("overlay.micLostSwitching");
  if (!rec.pausedAt && rec.startedAt) setStatus("recording", listeningTitle(rec), rec.microphoneNotice);
  /** @type {MediaStream | null} */
  let next = null;
  try {
    let wanted = deviceId;
    let notice = "";
    if (mic?.mode === "auto") {
      const picked = await pickMicrophone(mic, deviceId);
      wanted = picked.deviceId;
      notice = picked.notice;
    }
    if (!stillCurrent()) return;
    try {
      next = await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints(wanted) });
    } catch (err) {
      // The device we wanted is the one that just went away: the system
      // default is the one choice that can still be there.
      if (!wanted || !isMissingMicrophone(err)) throw err;
      next = await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints() });
    }
    if (!stillCurrent()) {
      next.getTracks().forEach((t) => {
        t.stop();
      });
      return;
    }
    const [track] = next.getAudioTracks();
    if (!track) throw new Error("no audio track");
    // Same pause state as the take: a muted take stays muted.
    track.enabled = !rec.pausedAt;
    const source = context.createMediaStreamSource(next);
    source.connect(recorder);
    try {
      rec.source.disconnect();
    } catch {}
    rec.stream.getTracks().forEach((t) => {
      t.stop();
    });
    rec.source = source;
    rec.stream = next;
    rec.inputLatency = /** @type {LatencyTrack} */ (track).getSettings?.().latency;
    rec.microphoneNotice = notice || tr("overlay.micChanged");
    rec.recovering = "swapped"; // trackEnded clears when this stream delivers
    track.addEventListener("ended", () => rec.onTrackLost?.(track));
    next = null;
    rememberMicrophoneLabels();
  } catch {
    next?.getTracks().forEach((t) => {
      t.stop();
    });
    fail(tr("overlay.micLostKept"));
  }
}

// How long to wait for the worklet's {flushed} reply before encoding anyway.
// In-flight sample messages arrive within a few main-thread task checkpoints;
// this is a generous ceiling, not a fixed pause (the flush usually lands in
// single-digit milliseconds).
const STOP_FLUSH_TIMEOUT_MS = 150;

// Synchronous on purpose: the suspend() of the shared context must be CALLED
// before a superseding session's resume(), which is guaranteed because
// every start calls teardown() in the same synchronous turn before touching
// the context.
//
// With `collectTail`, samples the worklet posted but the main thread hasn't
// received yet keep being collected into rec.chunks until the processor's
// {flushed} reply (posted after everything else it ever sent) or the fallback
// timeout; rec.flushed resolves when the tail is complete. Words spoken right
// up to the stop keystroke live in those in-flight messages — dropping them
// would clip the last syllable off every dictation.
/**
 * @param {{ collectTail?: boolean }} [options]
 * @returns {Recording | null}
 */
function teardown({ collectTail = false } = {}) {
  generation++; // invalidates any startRecording still awaiting the mic
  stopWhenReady = false;
  clearStartWatchdog();
  stopMeter();
  if (!recording) return null;
  const rec = recording;
  recording = null;
  // The row comes to rest after stop: crests in flight finish and the glow
  // falls (the loop idles again once nothing moves).
  if (waveStarted) startMeter();
  clearTimeout(rec.clockProbeId ?? undefined);
  clearInterval(rec.timerId);
  if (rec.maxTimerId) clearTimeout(rec.maxTimerId);
  if (rec.partialTimerId) clearInterval(rec.partialTimerId);
  // A take stopped inside the last minute leaves the timer counting down;
  // put back the take's length, which is what the dimmed timer shows after.
  if (rec.capWarned) {
    card.removeAttribute("data-cap-warning");
    timerEl.textContent = clockText(Math.floor(capturedMs(rec) / 1000));
  }
  // Tear down the session's graph but keep the shared context: disconnect the
  // nodes, retire the worklet processor, release the microphone.
  if (collectTail) {
    rec.flushed = new Promise(
      /** @param {(value?: void) => void} resolve */ (resolve) => {
        /** @type {number | null} */
        let fallback = null;
        // done runs from the timer or a later message, both after fallback is set.
        const done = () => {
          clearTimeout(fallback ?? undefined);
          rec.recorder.port.onmessage = null;
          resolve();
        };
        fallback = setTimeout(done, STOP_FLUSH_TIMEOUT_MS);
        rec.recorder.port.onmessage = (event) => {
          if (event.data.flushed) done();
          // Only sample messages join the tail — a {drained} confirm from a
          // pause immediately before the stop carries no audio. The tail goes
          // through the same start-cue guard as live posts: a stop right after
          // the guard ended must keep what follows it, never what the cue
          // covered (once the guard is spent this passes everything).
          else if (event.data.samples) {
            const { kept } = ingestPost(rec, event.data, () => 0);
            if (kept.length > 0) pushChunk(rec, kept);
          }
        };
      }
    );
  } else {
    rec.recorder.port.onmessage = null;
  }
  // The processor stops (process() returns false) once it sees this, so it
  // doesn't keep running on the shared context for every past dictation.
  rec.recorder.port.postMessage("stop");
  try {
    rec.source.disconnect();
  } catch {}
  try {
    rec.recorder.disconnect();
  } catch {}
  rec.stream.getTracks().forEach((track) => {
    track.stop();
  });
  audioContext?.suspend().catch(() => {});
  return rec;
}

async function stopRecording() {
  if (!recording) {
    // Stop raced ahead of microphone setup; finish once the mic is live.
    stopWhenReady = true;
    return;
  }
  const wasLive = Boolean(recording.startedAt);
  // Samples have arrived but none kept yet (the start-cue guard): the audio
  // thread may already be past the guard with the first kept batch still in
  // flight, so collect the tail and decide on what it keeps.
  const guardArmed = recording.guardUntil !== null;
  const rec = teardown({ collectTail: wasLive || guardArmed });
  if (!rec) return;
  // The mic is closed now, so the stop cue can't leak into the tail being
  // flushed. Stopped during the start cue (nothing kept): the start is cut
  // and the matching stop plays, though the take is still cancelled below.
  stepCue({ type: "stop", sid: rec.sid });
  if (!wasLive && guardArmed) await rec.flushed;
  if (!wasLive && rec.sampleCount === 0) {
    // Stopped before any audio was kept (before the mic was live, or inside
    // the start cue's guard): there is no dictation to transcribe, and "Nothing heard — try again closer to the mic" would be
    // misleading advice. Treat it as the user abandoning the attempt.
    earheart.send("record:cancelled", { sid: rec.sid });
    return;
  }
  await rec.flushed; // pick up the last in-flight chunks before encoding (settled already if awaited above)
  const wav = encodeWav(rec.chunks, rec.sampleCount);
  earheart.send("audio:captured", { sid: rec.sid, wav });
}

function cancelRecording() {
  // currentSid is set by startRecording before any take exists and never
  // cleared, so it is a number whenever there is a take to report cancelled
  // (before the first take only stepCue sees it, which takes null).
  const sid = /** @type {number} */ (currentSid);
  const rec = teardown();
  stepCue({ type: "cancel", sid });
  if (rec) {
    earheart.send("record:cancelled", { sid });
  } else {
    const settled = /** @type {(string | undefined)[]} */ (["delivering", "done", "empty", "error"]).includes(
      card.dataset.status
    );
    earheart.send("pipeline:cancel", settled ? { dismiss: true } : undefined);
  }
}

// Pause/resume a live take: everything holds — mic track muted, waveform and
// timer frozen, the paused span excluded from the max-duration cap — and
// pressing pause again continues the SAME take, so the captured audio stays
// contiguous across the gap. Only a take that is actually capturing
// (startedAt set) can pause; Done and Discard keep working from the paused
// state, and the global hotkey still stops as usual.
function togglePause() {
  if (!recording?.startedAt) return;
  if (!recording.pausedAt) {
    recording.pausedAt = Date.now();
    // Ask the worklet to flush its partial batch before we start discarding
    // paused-era messages: it holds up to a batch of the last pre-pause
    // syllable, which a plain pausedAt guard would throw away.
    recording.draining = true;
    recording.recorder.port.postMessage("drain");
    // The cap counts captured audio: hold it while paused.
    if (recording.maxTimerId) {
      clearTimeout(recording.maxTimerId);
      recording.maxTimerId = null;
    }
    // Mute at the track so nothing is even delivered; the onmessage guard
    // discards any chunk already in flight.
    recording.stream.getAudioTracks().forEach((track) => {
      track.enabled = false;
    });
    setStatus("paused", tr("overlay.paused"), recording.microphoneNotice || tr("overlay.pressPlay"));
    reportCapture(false);
  } else {
    recording.pausedMs += Date.now() - recording.pausedAt;
    recording.pausedAt = null;
    recording.stream.getAudioTracks().forEach((track) => {
      track.enabled = true;
    });
    const remainingMs = recording.maxSeconds * 1000 - capturedMs(recording);
    if (remainingMs <= 0) {
      // The take was already at the cap when it paused; finish it.
      stopRecording();
      return;
    }
    recording.maxTimerId = setTimeout(() => stopRecording(), remainingMs);
    // Drop the stale pre-pause RMS and re-arm burst detection so resuming
    // neither replays a pre-pause spike nor delays the first resumed word.
    levels.fill(0);
    waveBurstSinceMs = WAVE_BURST_MS;
    waveBurstArmed = true;
    waveBurstSlow = 0;
    startMeter(); // the loop idled once the row came to rest
    setStatus("recording", listeningTitle(recording), recording.microphoneNotice || "");
    reportCapture(true);
  }
}

earheart.on("record:start", startRecording);
// The matched destination rule, shown while recording (#336). textContent
// only: the label holds a user-supplied host. Dropped for a stale take.
const destinationEl = $("destination");
earheart.on("record:destination", ({ sid, label }) => {
  if (sid !== currentSid || typeof label !== "string" || !label) return;
  destinationEl.textContent = label.slice(0, 120);
  destinationEl.hidden = false;
  syncOverlayHeight();
});
earheart.on("record:stop", stopRecording);
// Pause hotkey / `earheart --pause`: same action as the pause key.
earheart.on("record:pause-toggle", togglePause);
// Discard hotkey / `earheart --discard`: same action as the ✕ key, in every
// phase (see cancelRecording).
earheart.on("record:discard", cancelRecording);
earheart.on("record:cancel", () => {
  teardown();
  stepCue({ type: "cancel", sid: currentSid });
  clearTranscript();
  resetProgress();
});

// Live partial transcript: `raw` keeps pace with the voice, `cleaned` fills in
// behind it on pauses. The pipeline only sends these while recording; once it
// moves on to the final pass we clear the transcript (the control row's status
// takes over).
earheart.on("pipeline:partial", ({ kind, text }) => {
  if (kind === "raw") partialRaw = text || "";
  else if (kind === "cleaned") partialClean = text || "";
  renderTranscript();
});

// Determinate progress within the current processing phase. The phase guard
// drops stale/out-of-order events (e.g. a late "transcribing" tick arriving
// after the status already moved on to "cleaning").
earheart.on("pipeline:progress", ({ phase, fraction }) => {
  if (card.dataset.status !== phase) return;
  const supersedesHold = clearProgressHold();
  const pct = Math.max(0, Math.min(100, (fraction || 0) * 100));
  progressEl.hidden = false;
  if (supersedesHold) {
    // The 100% on screen belongs to the PREVIOUS phase's hold; easing down
    // from it would read as the bar draining backwards. Snap, then let the
    // transition resume for this phase's own updates.
    progressFill.style.transition = "none";
    progressFill.style.width = `${pct.toFixed(1)}%`;
    void progressFill.offsetWidth; // flush the un-animated width
    progressFill.style.transition = "";
  } else {
    progressFill.style.width = `${pct.toFixed(1)}%`;
  }
  // A completed bar holds at 100% briefly, then hides itself — the phase's
  // closing statement rather than a cut-off.
  if (fraction >= 1) {
    progressHideTimer = setTimeout(resetProgress, PROGRESS_COMPLETE_HOLD_MS);
  }
});

/** @param {{ retry?: { attempt: number; of: number } } | undefined} detail */
function retryDetail(detail) {
  const retry = detail?.retry;
  return retry ? tr("overlay.retrying", { attempt: retry.attempt, of: retry.of }) : "";
}

// The last post-recording status, so a language change can repaint it in place.
/** @type {IpcPipelineStatus | null} */
let lastPipelineStatus = null;
const SETTLED_PIPELINE = new Set(["transcribing", "cleaning", "delivering", "done", "empty", "error"]);

/** @param {IpcPipelineStatus} payload */
function onPipelineStatus({ status, detail }) {
  lastPipelineStatus = SETTLED_PIPELINE.has(status) ? /** @type {IpcPipelineStatus} */ ({ status, detail }) : null;
  if (status === "done" || status === "empty" || status === "error") destinationEl.hidden = true;
  // The live preview belongs to the recording phase; the moment the pipeline
  // reports a post-recording status, retire the transcript so it doesn't linger
  // alongside the control row's own status/preview.
  clearTranscript();
  switch (status) {
    // A stage that failed for a reason that can pass is tried again; the
    // title stays, the detail line counts the tries.
    case "transcribing":
      setStatus("transcribing", tr("overlay.transcribing"), retryDetail(detail));
      break;
    case "cleaning":
      setStatus("cleaning", tr("overlay.cleaning"), retryDetail(detail));
      break;
    case "delivering":
      setStatus("delivering", tr("overlay.typing"));
      break;
    case "done": {
      // A note means auto-paste was attempted and failed: say so in the
      // title, and put the reason or what to do where the preview would go —
      // the text is on the clipboard either way.
      const delivered =
        detail?.method === "clipboard-changed"
          ? tr(DONE_TITLE_KEY["clipboard-changed"])
          : detail?.note
            ? tr("overlay.done.pasteFailed")
            : tr(DONE_TITLE_KEY[detail?.method] ?? "overlay.done.paste");
      // Some of the speech never made it into the transcript (the engine
      // stopped part-way). The OS notification that said so is gone in
      // seconds; the card is what the user is still looking at, so the title
      // carries it — and, being the live region, says it to assistive tech.
      setStatus(
        "done",
        detail?.incomplete ? tr("overlay.done.incomplete", { title: delivered }) : delivered,
        detail?.note || detail?.info || detail?.preview
      );
      const rawReason = $("raw-reason");
      rawReason.hidden = detail?.rawReason !== "cleanup-downloading";
      rawReason.textContent = rawReason.hidden ? "" : tr("overlay.rawReason");
      syncOverlayHeight();
      break;
    }
    case "empty":
      setStatus("empty", tr("overlay.empty"), tr("overlay.emptyHint"));
      break;
    case "error":
      setStatus("error", tr("overlay.failed"), detail?.message);
      // The recording survived the failure: offer it back (#293).
      if (detail?.failedTake) {
        const minutes = Math.floor(detail.failedTake.expiresInSec / 60);
        const remaining = minutes < 1 ? tr("overlay.lessThanMinute") : tr("overlay.minutes", { count: minutes });
        takeNote.textContent = tr(detail.failedTake.earlier ? "overlay.earlierKept" : "overlay.recordingKept", {
          remaining,
        });
        takeActions.hidden = false;
        // ✕ only dismisses the card; next to a Discard pill, say what stays.
        // The tray icon is the menu bar icon on macOS.
        cancelBtn.title = tr(earheart.platform === "darwin" ? "overlay.dismissKeepMac" : "overlay.dismissKeep");
        syncOverlayHeight();
      }
      break;
  }
}
earheart.on("pipeline:status", onPipelineStatus);

// Main ignores a retry with nothing held or a dictation running, so a double
// click can't transcribe the take twice; hiding the row just says it landed.
takeRetry.addEventListener("click", () => {
  takeActions.hidden = true;
  earheart.send("pipeline:retry");
});
takeDiscard.addEventListener("click", () => {
  takeActions.hidden = true;
  earheart.send("pipeline:discard-take");
});
// Released elsewhere (tray, CLI, expiry, a new dictation): stop offering it.
earheart.on("pipeline:take-released", () => {
  if (takeActions.hidden) return;
  takeActions.hidden = true;
  cancelBtn.title = tr("overlay.dismiss");
  syncOverlayHeight();
});

// The update prompt. The main process decides WHEN it appears (never over a
// dictation in flight) and holds the card open for it; the renderer just paints
// the payload and reports the four exits back. A null payload takes it down.
//
// Two kinds share this panel: kind "update" (a newer version is out — the
// payload's status drives the buttons below) and kind "whatsnew" (the app has
// just updated itself; here's what changed, with nothing to decide).
/** @type {IpcUpdatePrompt | null} */
let updatePrompt = null;

// Per status: what the main button says and which handler it calls; whether it
// is the recommended action (filled white) or just an escape hatch (Cancel, during a
// download nobody needs talking into); and whether the two "stop bothering me"
// exits still make sense — they don't once the update is already downloading.
/**
 * @typedef {object} UpdateAction
 * @property {string} [labelKey]
 * @property {"updates:apply" | "updates:cancel" | "updates:install" | "updates:dismiss" | null} channel
 * @property {boolean} primary
 * @property {boolean} outs
 */
/** @type {Record<string, UpdateAction>} */
const UPDATE_ACTIONS = {
  available: { channel: "updates:apply", primary: true, outs: true },
  downloading: { labelKey: "overlay.update.cancel", channel: "updates:cancel", primary: false, outs: false },
  ready: { labelKey: "overlay.update.restart", channel: "updates:install", primary: true, outs: false },
  installing: { labelKey: "", channel: null, primary: false, outs: false },
  error: { labelKey: "overlay.update.retry", channel: "updates:apply", primary: true, outs: true },
};

// The what's-new card asks for nothing, so it gets one way out and no
// "stop bothering me" exits — there's nothing left to bother anyone about.
/** @type {UpdateAction} */
const WHATSNEW_ACTION = {
  labelKey: "overlay.update.gotIt",
  channel: "updates:dismiss",
  primary: true,
  outs: false,
};

/** @param {Partial<IpcUpdatePrompt>} p */
function actionFor(p) {
  if (p.kind === "whatsnew") return WHATSNEW_ACTION;
  // An absent status reads as undefined and falls back to "available".
  return UPDATE_ACTIONS[/** @type {string} */ (p.status)] || UPDATE_ACTIONS.available;
}

/** @param {IpcUpdatePrompt} p */
function updateText(p) {
  const pct = Math.round((p.progress?.fraction || 0) * 100);
  if (p.kind === "whatsnew") {
    // No second line: the bullets below are the whole message, and a card that
    // interrupts nothing should be as short as it can be.
    return [tr("overlay.update.whatsNew", { version: p.version }), ""];
  }
  switch (p.status) {
    case "downloading":
      return [tr("overlay.update.downloading", { version: p.version }), tr("overlay.update.percent", { percent: pct })];
    case "ready":
      return [tr("overlay.update.ready", { version: p.version }), tr("overlay.update.readyNote")];
    case "installing":
      return [tr("overlay.update.installing"), tr("overlay.update.installingNote")];
    case "error":
      return [tr("overlay.update.failed"), p.error || tr("error.generic")];
    default:
      return [
        tr("overlay.update.available", { version: p.version }),
        p.method === "install"
          ? tr("overlay.update.availableInstall", { current: p.current })
          : tr("overlay.update.availableOpen"),
      ];
  }
}

// The bullets, as text nodes only — this list is the one thing on the card
// that comes from a file off the network, so it never becomes markup.
// Only worth showing while there's still a decision to make: once the download
// is running the changes are already bought, and the progress line is the news.
/** @param {IpcUpdatePrompt} p */
function renderUpdateNotes(p) {
  const show = p.kind === "whatsnew" || p.status === "available";
  const items = show ? p.notes || [] : [];
  updateNotes.replaceChildren(
    ...items.map((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    })
  );
  if (items.length && p.notesMore > 0) {
    const li = document.createElement("li");
    li.className = "more";
    li.textContent = tr("overlay.update.more", { count: p.notesMore });
    updateNotes.append(li);
  }
  updateNotes.hidden = !items.length;
}

function renderUpdatePrompt() {
  const p = updatePrompt;
  if (!p) {
    updateEl.hidden = true;
    card.removeAttribute("data-update");
    syncOverlayHeight();
    return;
  }
  card.dataset.update = p.solo ? "solo" : "attached";
  const [title, note] = updateText(p);
  updateTitle.textContent = title;
  updateNote.textContent = note;
  updateNote.hidden = !note;
  renderUpdateNotes(p);

  const action = actionFor(p);
  updateNow.textContent =
    (action.labelKey && tr(action.labelKey)) ||
    tr(p.method === "install" ? "overlay.update.now" : "overlay.update.openReleases");
  updateNow.hidden = !action.channel;
  updateNow.classList.toggle("primary", action.primary);
  updateNow.classList.toggle("quiet", !action.primary);
  updateOuts.hidden = !action.outs;
  // Downloading is the one state the user can't just wave away: cancelling is
  // the exit, and it's right there as the only button.
  updateClose.hidden = p.status === "downloading" || p.status === "installing";

  updateBar.hidden = p.status !== "downloading";
  if (!updateBar.hidden) {
    const pct = Math.max(0, Math.min(100, (p.progress?.fraction || 0) * 100));
    updateBarFill.style.width = `${pct.toFixed(1)}%`;
  }

  updateEl.hidden = false;
  syncOverlayHeight();
}

earheart.on("updates:prompt", (payload) => {
  updatePrompt = payload || null;
  renderUpdatePrompt();
});

// A language change repaints what is on the card in place: the settled
// pipeline status, an active capture's status line and keys, and the update
// prompt. The capture itself keeps running untouched. Anything that can't be
// re-derived is put back as it was (the static defaults just replaced it).
i18n.onChange(() => {
  repaintStatus();
  if (updatePrompt) renderUpdatePrompt();
});

function repaintStatus() {
  // Nothing set yet: the static defaults the client just applied are right.
  if (!shownStatus) return;
  const status = card.dataset.status;
  if (lastPipelineStatus && status === lastPipelineStatus.status) onPipelineStatus(lastPipelineStatus);
  else if (status === "starting") setStatus("starting", tr("overlay.startingMic"), shownStatus.detail);
  else if (status === "recording" && recording) setStatus("recording", listeningTitle(recording), shownStatus.detail);
  else if (status === "paused" && recording) {
    setStatus("paused", tr("overlay.paused"), recording.microphoneNotice || tr("overlay.pressPlay"));
  } else setStatus(shownStatus.status, shownStatus.title, shownStatus.detail);
}

updateNow.addEventListener("click", () => {
  const action = actionFor(updatePrompt || {});
  if (action.channel) earheart.invoke(action.channel);
});
updateSkip.addEventListener("click", () => earheart.invoke("updates:skip"));
updateNever.addEventListener("click", () => earheart.invoke("updates:remind-off"));
updateClose.addEventListener("click", () => earheart.invoke("updates:dismiss"));

earheart.on("overlay:show", ({ notchHeight, notchHint, taskbar, edgeHint }) => {
  // This can also be a drag to or from a dock during a live take. Only
  // change layout and palette, keeping the meter and microphone running.
  const side = taskbar?.edge === "left" || taskbar?.edge === "right";
  cardMargin = side ? SIDE_MARGIN : notchHeight > 0 || taskbar ? 0 : CARD_MARGIN;
  const hint = $("notch-hint");
  hint.hidden = !notchHint && !edgeHint;
  hint.toggleAttribute("data-ready", notchHint === "release" || !!edgeHint);
  hint.dataset.target = edgeHint ?? (notchHint === "release" ? "notch" : "drag");
  const root = document.documentElement;
  const wasAt = root.dataset.edge;
  root.toggleAttribute("data-notch", notchHeight > 0);
  if (taskbar) {
    root.dataset.taskbar = taskbar.dark ? "dark" : "light";
    root.dataset.edge = taskbar.edge;
  } else {
    delete root.dataset.taskbar;
    delete root.dataset.edge;
  }
  root.toggleAttribute("data-midtone", !!taskbar && !taskbar.muted);
  root.style.setProperty("--ink", taskbar?.color ?? "");
  card.style.setProperty("--notch-height", `${notchHeight}px`);
  readWaveColor();
  drawMeter();
  lastReportedHeight = 0;
  if (wasAt !== root.dataset.edge && !card.classList.contains("visible")) {
    // Start hidden beyond the new edge, so the card slides in from there and
    // not from where the last layout hid it.
    card.style.transition = "none";
    void card.offsetWidth;
    card.style.transition = "";
  }
  card.classList.add("visible");
  syncOverlayHeight();
});
earheart.on("overlay:hide", () => card.classList.remove("visible"));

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

// Any press on the overlay (a button, a drag) can bring Earheart to the front
// on macOS, so the paste would land in Earheart. Tell main, which then hands
// the front back to the app the take started in before it pastes. Capture
// phase, so a handler that stops propagation can't hide the press.
document.body.addEventListener("pointerdown", () => earheart.send("overlay:pointer"), true);

stopBtn.addEventListener("click", stopRecording);
pauseBtn.addEventListener("click", togglePause);
cancelBtn.addEventListener("click", cancelRecording);

// Click-and-drag anywhere on the card (except the buttons) moves the overlay.
// The window itself is moved by the main process from the streamed screen
// coordinates, since a focusable:false frameless window can't be dragged
// natively.
let dragging = false;
card.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || /** @type {Element} */ (event.target).closest("button")) return;
  dragging = true;
  card.classList.add("dragging");
  card.setPointerCapture(event.pointerId);
  earheart.send("overlay:drag-start", { x: event.screenX, y: event.screenY });
});

// Coalesce the drag stream to one send per animation frame. pointermove can fire
// far faster than a transparent, always-on-top window can be repositioned, and an
// unbatched send-per-event floods the IPC channel so the window trails a stale
// backlog (the "lags behind" feel). We keep only the freshest coordinate and send
// it once per frame; this is lossless because the main process positions from a
// recorded origin (see windows.js), not from accumulated deltas, so dropping the
// intermediate points never desyncs the card from the cursor.
/** @type {{ x: number; y: number } | null} */
let pendingDrag = null;
/** @type {number | null} */
let dragRaf = null;
function flushDrag() {
  dragRaf = null;
  if (pendingDrag) {
    earheart.send("overlay:drag", pendingDrag);
    pendingDrag = null;
  }
}

card.addEventListener("pointermove", (event) => {
  if (!dragging) return;
  pendingDrag = { x: event.screenX, y: event.screenY };
  if (dragRaf === null) dragRaf = requestAnimationFrame(flushDrag);
});

/** @param {PointerEvent} event */
function endDrag(event) {
  // pointercancel can trail pointerup; only the first end of a real drag counts.
  if (!dragging) return;
  dragging = false;
  card.classList.remove("dragging");
  // Send the final position immediately so the card settles exactly under the
  // release point even if a frame was still pending.
  if (dragRaf !== null) {
    cancelAnimationFrame(dragRaf);
    flushDrag();
  }
  // Tell the main process the drag is over so it persists the resting spot.
  earheart.send("overlay:drag-end", { cancelled: event.type === "pointercancel" });
}

card.addEventListener("pointerup", endDrag);
card.addEventListener("pointercancel", endDrag);
