// The keyboard routes of the overlay's keys, shared by the tests that each
// check one link of them against the real code (no tests here; the default
// `node --test` glob runs this file as a no-op).
//
// The overlay never takes focus (so dictation never steals it from the target
// app), so its keys can't be reached from the keyboard — each needs a global
// route instead, or a keyboard-only user can't perform it (PRODUCT.md:
// "overlay actions — must be fully usable without a mouse"; #215, where
// Discard had none). Each dictation key maps to: the channel main pushes to
// run the same overlay handler its click runs, the pipeline entry that pushes
// it, the hotkey setting bound to that entry, the Settings field that edits it,
// and the `earheart --<flag>` for desktops where global shortcuts can't
// register. The links are checked in:
//   overlay-contract.test.js  the key set, click ≡ channel push, setting, field
//   pipeline.test.js          entry pushes channel
//   main-lifecycle.test.js    hotkey setting and flag reach entry
// The update prompt's buttons are a separate card, not dictation actions, and
// are out of scope here.
const KEYBOARD_ROUTES = {
  pause: {
    channel: "record:pause-toggle",
    entry: "pauseToggle",
    setting: "pauseHotkey",
    field: "pause-hotkey",
    flag: "--pause",
  },
  stop: {
    channel: "record:stop",
    entry: "toggle",
    setting: "hotkey",
    field: "hotkey",
    flag: "--toggle",
  },
  cancel: {
    channel: "record:discard",
    entry: "discard",
    setting: "discardHotkey",
    field: "discard-hotkey",
    flag: "--discard",
  },
};

// A failed take's recovery row (#293). Not dictation keys, so no hotkey of
// their own (a global key held for minutes after a failure would steal it from
// every other app); each reaches the same pipeline entry through IPC, a CLI
// flag a desktop shortcut can bind, and the tray. `flagEntry` is the pipeline
// function the flag calls when it is not `entry` itself (`--discard` is the
// dictation key's flag, which releases a held take when idle). Checked in:
//   overlay-contract.test.js  the take- button set, click sends channel
//   pipeline.test.js          channel and flagEntry (idle) run entry
//   main-lifecycle.test.js    flag reaches flagEntry
//   tray.test.js              the tray item runs entry
const PANEL_ROUTES = {
  "take-retry": {
    channel: "pipeline:retry",
    entry: "retryFailedTake",
    flag: "--retry",
    flagEntry: "retryFailedTake",
    tray: "Retry failed transcription",
  },
  "take-discard": {
    channel: "pipeline:discard-take",
    entry: "discardFailedTake",
    flag: "--discard",
    flagEntry: "discard",
    tray: "Discard failed recording",
  },
};

module.exports = { KEYBOARD_ROUTES, PANEL_ROUTES };
