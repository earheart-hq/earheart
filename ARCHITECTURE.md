# Architecture

How Earheart is put together, at the level of processes, directories and data
flow. For the file-by-file map and the design rules each module keeps, see the
[Architecture section of CONTRIBUTING.md](CONTRIBUTING.md#architecture).

Earheart is an Electron app in plain JavaScript, with no bundler. The main
process, the preload and the helpers shared with main are CommonJS; the
Settings and wizard pages are ES modules the browser loads directly
(`<script type="module">`), and the other windows use classic scripts. The
only runtime npm dependencies are the two native engines: `sherpa-onnx-node`
(speech-to-text) and `node-llama-cpp` (cleanup).

## Processes

| Process | Code | What it does |
| --- | --- | --- |
| **Main** | `main/main.js` and everything under `main/` | Lifecycle and single-instance lock (a second launch with `--toggle`, `--pause`, `--command` or another CLI flag is forwarded here), tray, global hotkeys, the dictation pipeline, settings, history, delivery (clipboard and paste keystrokes), the updater, and all IPC handlers. It never touches the microphone. |
| **Engine workers** (×2) | `main/engines/engine-worker.js`, managed by `main/engines/host.js` | Two Electron `utilityProcess` workers, one for STT (sherpa-onnx) and one for cleanup (node-llama-cpp). Each is forked lazily on its first request, loads its native runtime and model inside the worker, and is restarted if it dies, so a native crash or a long inference in one engine can't block or take down the other or the main process. `main/engines/index.js` is the facade the rest of main uses. |
| **Renderer windows** | `renderer/*.html` + scripts, one `preload.js` | Each window is sandboxed and context-isolated and gets a role (below). The overlay captures dictation audio. Setup handles its own mic test and practice recordings. |

The optional `stt-server/` (Python, FastAPI) is a separate program a user can
run and point remote STT at; the app does not start it.

### Windows and roles

Every window is created by `createAppWindow` in `main/windows.js`, which passes
`--earheart-role=<role>` to the preload and installs the navigation and
permission guard from `main/window-guard.js`.

| Role | Page | Purpose |
| --- | --- | --- |
| `overlay` | `overlay.html` | Recording pill: mic capture, live transcript, status. Never takes focus. |
| `settings` | `settings.html` | The Settings window (`renderer/settings.js` + `renderer/settings/*.js`). |
| `wizard` | `wizard.html` | First-run setup, model downloads, a microphone check and local practice. |
| `correction` | `correction.html` | Fix spellings in the last dictation, remember them. |
| `palette` | `palette.html` | Commands: keyboard search over settings, actions and History. |
| `command` | `command.html` | The voice-command card (review, then Replace or Copy). |

## Module map

```
main/                 main process
  main.js             app lifecycle: wires everything below together
  pipeline.js         dictation facade (idle → recording → processing)
  dictation/          the pipeline in pieces: an explicit state machine
                      (state.js), session, overlay bridge, take processing
                      (STT → cleanup → deliver), failed-take retry,
                      retranscription, cleanup readiness, idle eviction, IPC
  live-preview.js, chunked-decode.js   live transcript and utterance-at-a-time decoding
  ipc.js, ipc/        IPC handlers by domain: settings, models, history, runtime
  engines/            in-process STT + cleanup: model registry, downloads, worker hosts
  services/           HTTP clients (remote STT, cleanup, voice-command transform,
                      remote model lists, Hugging Face discovery) and the update feed
  output/             delivery: clipboard, paste keystrokes, one-line joining,
                      macOS permission probes; the --enter keystroke
  commands/           voice-command mode (session, selection capture, platform edges)
  ducking/            lower other audio while recording
  util/               small pure helpers (WAV, silence splitting, logging, exec, …)
  settings.js, secret-store.js, history.js, usage.js, audio-store.js, recordings.js
                      everything persisted (see below)
  windows.js, window-guard.js, tray.js, hotkeys.js, double-tap.js, palette.js
                      windows, tray, shortcuts
  wizard-practice.js  local transcription and optional cleanup for setup
  updates.js          in-app updater
preload.js            per-role IPC allowlist exposed as window.earheart
renderer/             window pages: Settings and the wizard as ES modules
                      (settings/, forms/), the rest classic scripts, some
                      shared with main (double-tap.js, aliases.js, snippets.js, vocab-packs.js, i18n.js)
stt-server/           optional Python STT server
streamdeck/           the Stream Deck plugin (plain Node, no dependencies):
                      runs the CLI flags, reads status.json
scripts/              smoke checks, evaluations, release and asset tooling
test/                 node:test unit and contract tests
```

## Dictation data flow

1. **Hotkey.** `main/hotkeys.js` registers the global shortcut; `main/main.js`
   routes a press (through `main/double-tap.js` when double-tap is on) to
   `pipeline.toggle()`. The tray toggles directly. While the pipeline is idle,
   a focused setup window handles the shortcut, `--tap` and `--toggle` itself.
   Only the Practice step starts a recording there. It waits for the saved
   local speech model to load before accepting the shortcut. Its meter and
   shortcut recognizer are shared with normal dictation. Its private IPC
   returns the result directly to the wizard.
2. **Record.** `main/pipeline.js` starts a session (a session id travels with
   every overlay message so late events from an old take are ignored) and
   tells the overlay to record. Every move between dictation states goes
   through the transition table in `main/dictation/state.js`; a stop the
   overlay never answers is abandoned after 15 s. The overlay captures audio with an
   AudioWorklet (`renderer/recorder-worklet.js`), and sends 16 kHz WAV chunks
   while you speak (`audio:partial`) and the final WAV on stop
   (`audio:captured`).
3. **Speech-to-text.** With the built-in engine, chunks are decoded during
   recording (`main/live-preview.js`) to drive the live transcript; the
   committed chunks become the final transcript's prefix, so stop decodes only
   the tail, one utterance at a time (`main/chunked-decode.js`).
   `main/services/route.js` sends each stage to the engine worker
   (`stt.engine: "builtin"`) or to the OpenAI-compatible HTTP client
   (`"remote"`, `main/services/stt.js`).
4. **Cleanup.** Spoken snippets are expanded first (`main/text-expansions.js`),
   then the transcript is cleaned by the cleanup worker or a remote chat
   endpoint (`main/services/cleanup.js`), using the cleanup style, the
   dictionary and the destination's formatting profile
   (`main/formatting-profiles.js`). If cleanup is off, not downloaded or fails,
   the raw transcript is used. "Always replace" rules
   (`renderer/aliases.js`) run on whatever is delivered.
5. **Deliver.** The entry is written to History first (when enabled), then
   `main/output/deliver.js` puts the text on the clipboard and sends the
   platform's paste keystroke to the app that had focus, restoring the
   previous clipboard afterwards. On Linux it skips the restore when the
   paste can't be confirmed (a terminal, or a window it can't identify), so
   the transcript is not lost. If you opted in, the encrypted recording
   (`main/recordings.js`) is written a turn after the History entry, so it
   never delays the paste; usage counts (`main/usage.js`) are recorded after
   delivery.

A voice-command take (`main/commands/`) shares steps 1–3, then hands its
transcript to the command session instead of cleanup and delivery.

## IPC boundary and preload

Renderers have no Node access. `preload.js` exposes `window.earheart` with
`invoke`, `send` and `on`, limited to the channels listed for that window's
role in its `ROLES` table; a missing or unknown role gets no channels.
`test/ipc-contract.test.js` checks that each role's list matches exactly the
channels that window's scripts use. Main-side handlers are registered by
`main/ipc.js` (which delegates to `main/ipc/settings.js`, `models.js`,
`history.js` and `runtime.js`), `main/dictation/ipc.js` (recording and status),
`main/palette.js` and `main/commands/ipc.js`; the voice-command handlers also
check that the sender is the command window.

## Settings and persistence

State lives under Electron's `userData` directory; the log (`earheart.log`)
goes to the platform's logs directory (`main/util/logger.js`).

| File | Owner | Notes |
| --- | --- | --- |
| `settings.json` | `main/settings.js` | Versioned (`schemaVersion`, migrations and field rules in `main/settings-schema.js`); defaults deep-merged and sanitized on load and save; atomic, owner-only (`0600`) writes; a damaged file is kept as `settings.json.corrupt-<timestamp>`. Remote API keys are encrypted with `safeStorage` where the OS provides it (`main/secret-store.js`); key values never leave the main process (Settings receives only whether each key is set). |
| `history.json` | `main/history.js` | Recent transcripts with stable ids; optional. |
| `usage.json` | `main/usage.js` | Per-day counts, never text. |
| `audio/` | `main/audio-store.js` | Kept recordings, AES-256-GCM, opt-in. |
| `models/` | `main/engines/model-manager.js` | Downloaded models, checksum-verified. |
| `updates/` | `main/updates.js` | Staged update downloads (`0700`). |
| `stt-rtf.json` | `main/dictation/transcribe.js` | Measured decode speed, for progress estimates. |
| `status.json` | `main/status-file.js` | For the Stream Deck plugin ([docs/stream-deck.md](docs/stream-deck.md)): the dictation phase, the pid and version, which models are in memory and when they unload, and the usage counts. No audio, text or model names. Removed on quit. |

`settings.get()` returns a copy, and only `settings.save()` changes anything.
Form saves from Settings and the wizard go through `commitSettings` in
`main/ipc/settings.js`, which keeps main-owned keys live and reconciles fields
both sides write. Every save broadcasts `settings:changed`, so open windows
and the tray update without losing an edit still on its way. Settings applies
every change live (debounced) and reports whether one is still pending
(`settings:dirty`); a quit or an update install is then held while the page
sends it, and closed without it if the page doesn't finish within 10 s
(`requestSettingsClose` in `main/windows.js`). Closing the window itself sends
a pending change as the page unloads. An open snippet draft counts as pending:
a complete one is saved with the rest, an incomplete one is dropped and main
logs that it was (`settings:draft-dropped`). A base URL is applied mid-typing
only while it stays on the saved server, so a pause can't drop its API key.

## Network

The built-in engines make no network requests. The requests the app's own code makes are
model downloads from Hugging Face (`main/engines/model-manager.js`), custom
model lookups on the Hugging Face API (`main/services/hf-models.js`), the
update feed and installers from GitHub Releases (`main/updates.js`), and the
remote STT, cleanup and voice-command endpoints a user configures
(`main/services/`). There is no telemetry.

All of them go through `main/util/http-fetch.js`: Electron's `net.fetch`, so
the system proxy and the OS trust store apply (Node's fetch honours neither),
without Chromium's HTTP cache or cookies. Requests to a user's service never
follow redirects, so the API key can't follow one to another host; only a
request the service provably never received is retried (`main/util/retry.js`),
since those are paid POSTs. The spellchecker is off on every window and on the
session (`main/window-guard.js`), so Chromium never downloads dictionaries.

## Updates

`main/updates.js` reads the `latest*.yml` feed that CI publishes with each
GitHub release (`main/services/update-feed.js`) instead of using
electron-updater. It checks at most once a week (the last successful check is saved, so
relaunching doesn't check again) unless automatic checks are off, downloads the installer into `userData/updates`
while hashing it, re-verifies the SHA-512 right before installing, and
installs per platform: NSIS setup on Windows, a Developer ID–checked bundle
swap on macOS, an in-place AppImage replacement on Linux. Other install types
get a link to the releases page. `release-notes.json`, built from
`CHANGELOG.md`, tells the user what an update brings.
