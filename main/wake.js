// Sleep/wake handling for the macOS overlay (#353).
//
// After the Mac wakes from standby the overlay card stopped appearing: the
// take ran and the start cue played, with nothing on screen. This listens for
// the wake and tells windows.js the overlay window is stale, which replaces it
// with a fresh one: 2 s later when idle with the card hidden, otherwise 2 s
// after the card next fades out (main/windows.js replaceOverlayAfterWake).
// The wake itself makes no window call.
//
// Kept apart from windows.js and free of an `electron` import so the wiring is
// unit-testable: main.js passes in powerMonitor, the pipeline's busy check and
// the handler, and a test passes fakes (test/wake.test.js).
//
// Unverified on real macOS: nothing on the Linux host this was written on and
// nothing in CI executes a line of macOS window-server behaviour.

// resume: the system woke from sleep. unlock-screen: the session was unlocked,
// which follows a wake that required a password and is the first moment the
// window server is serving this user's Spaces again. Both are macOS events in
// Electron's powerMonitor (unlock-screen is macOS and Windows only).
const WAKE_EVENTS = ["resume", "unlock-screen"];

/**
 * Wire the wake re-join. Returns the events listened to (empty off macOS).
 *
 * @param {object} deps
 * @param {{ on(event: string, fn: Function): void }} deps.powerMonitor
 * @param {() => boolean} deps.isBusy  true while a dictation is recording or processing
 * @param {(reason: string, opts: { deferOnly: boolean, isBusy: () => boolean }) => void} deps.rejoin
 *   windows.replaceOverlayAfterWake: marks the overlay window for replacement;
 *   with deferOnly (a dictation in progress) it waits for that take to end
 * @param {string} [deps.platform]
 */
function init({ powerMonitor, isBusy, rejoin, platform = process.platform }) {
  // Windows virtual desktops have no public API to join (main/windows.js), and
  // Linux has never shown this; neither gets a listener, so neither changes.
  if (platform !== "darwin") return [];
  if (!powerMonitor || typeof powerMonitor.on !== "function") return [];
  for (const event of WAKE_EVENTS) {
    // Read the pipeline at the moment of the wake, not at wiring time. While a
    // dictation is recording or processing its renderer owns the microphone;
    // the handler never touches the window, busy or not. isBusy goes along so
    // a replacement later re-checks the pipeline when it runs.
    powerMonitor.on(event, () => rejoin(event, { deferOnly: Boolean(isBusy()), isBusy }));
  }
  return [...WAKE_EVENTS];
}

module.exports = { init, WAKE_EVENTS };
