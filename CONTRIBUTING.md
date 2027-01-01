# Contributing to Earheart

Earheart is intentionally small and hackable: plain JavaScript, only a couple
of runtime npm dependencies (the native STT and cleanup engines), no bundler.
The Python STT server is ~200 lines. If you can read Electron docs, you can
read this whole codebase in an afternoon.

## Development setup

Requires Node 22.12+ (an `.nvmrc` is provided, so `nvm use` picks it up).

```bash
git clone https://github.com/earheart-hq/earheart
cd earheart
npm ci
npm start
```

Common tasks are wrapped in a Makefile — run `make help` to list them:

| Task | What it does |
| --- | --- |
| `make install` | Install app dependencies exactly as locked (`npm ci`, as CI does) |
| `make deps-update` | Install with `npm install`, which may update `package-lock.json` (commit the result) |
| `make run` | Run the app in development |
| `make test` | Run unit tests (`node --test`, 30 s per-test timeout) |
| `make typecheck` | Type-check the JavaScript with `tsc` (`npm run typecheck`) |
| `make lint` | Lint and format-check with Biome (`npm run lint`; `npm run format` rewrites) |
| `make coverage` | Run unit tests with Node's built-in coverage report (`npm run test:coverage`) |
| `make smoke` | Boot the app headlessly and exit (CI-style sanity check) |
| `make engine-smoke` | Boot the engine worker, round-trip a ping, and load both native addons |
| `make net-smoke` | Run the HTTP client on Electron's `net.fetch` against local servers (retry classes, redirects, timeouts) |
| `make overlay-smoke` | Drive the overlay with a fake mic and check capture/UI sync |
| `make overlay-crash-smoke` | Crash the overlay's renderer and check the reload backoff, give-up notice and recovery |
| `make double-tap-check` | Drive a real global shortcut with xdotool key events through the double-tap recognizer (Linux/X11, needs `xdotool`) |
| `make settings-smoke` | Drive the settings window and check its UI, microphone picker, and live settings sync |
| `make command-smoke` | Drive the voice command card and check rendering, Apply/Copy rules, cancellation and sender checks |
| `make icons` | Regenerate app/tray icons into `assets/` |
| `make screenshots` | Regenerate README screenshots into `docs/screenshots/` |
| `make dist` | Build installers for the current platform |
| `make release` | Release pending merged PRs from remote `main` via GitHub Actions |
| `make dist-linux` / `dist-mac` / `dist-win` | Per-platform packages |
| `make dist-win-docker` | Cross-build Windows packages from Linux via Docker+Wine |
| `make install-stt` | Create the stt-server virtualenv and install it (uv) |
| `make test-stt` | Run the stt-server endpoint tests (no model downloads) |
| `make lint-stt` | Lint and format-check the stt-server with ruff |
| `make run-stt` | Run the local Parakeet STT server |
| `make run-stt-int8` | Run the STT server with the smaller/faster int8 model |
| `make clean` | Remove build output |
| `make help` | List every target |

## Running the STT server from a checkout

```bash
cd stt-server
uv run --extra cpu earheart-stt   # or: pip install ".[cpu]" && earheart-stt
```

The first run downloads the Parakeet model (≈ 2.4 GB; pass
`--quantization int8` for a ≈ 660 MB CPU-friendly variant). It serves on
`http://127.0.0.1:8484/v1`, Earheart's default STT endpoint. See
[stt-server/README.md](stt-server/README.md) for options, GPU providers and
other models.

## Localization

The interface language is a setting separate from the dictation language. Catalogs,
placeholders, plurals and the review rules for adding a language are in
[docs/localization.md](docs/localization.md).

## Tests

```bash
npm test                       # unit tests (node --test, 30 s per-test timeout, no framework)
make smoke                     # boots the full app with --smoke-test and exits
make engine-smoke              # boot the engine worker, round-trip a ping
make net-smoke                 # the HTTP client on Electron's net.fetch against local servers
make overlay-smoke             # drive the overlay with a fake mic, check capture/UI sync
make overlay-crash-smoke       # crash the overlay renderer, check reload backoff and recovery
make double-tap-check          # real global shortcut via xdotool through the double-tap recognizer (Linux/X11)
make settings-smoke            # drive the settings window, check the page rail, search and live apply
make command-smoke             # drive the voice command card, check Apply/Copy/cancel rules
```

The engine-smoke step forks the in-process engine `utilityProcess` worker and
round-trips a request, so a broken worker or a native-addon load failure
surfaces here rather than at runtime. The overlay-smoke step drives the real
overlay page against Chromium's fake audio device and asserts the dictation
capture contract: "Listening…" only appears once samples actually flow, the
captured WAV covers everything said from that moment, and stop/cancel racing
mic startup still resolve. The overlay-crash-smoke step kills the real
overlay's renderer and asserts the crash-loop guard: one crash reloads at once,
more within a minute wait 1, 2 and 4 s, the fifth stops reloading and raises
the crash-loop notice, and the next dictation brings back an overlay that
records. The settings-smoke step drives the real settings
window and asserts the settings-page contract: one page shows at a time and
scrolls inside the panel, the rail switches pages by click and arrow key and
hands focus to the page heading, Search settings filters rows across pages,
the roving tabindex is seated at load, changes apply live with no Save or Close
button (a built-in model that isn't downloaded yet is downloaded and then
switched to), a setting saved from the tray reaches an open Settings window or
wizard without discarding edits still waiting to apply, and a microphone
chosen while device enumeration is pending survives it and reaches disk.
The settings smoke also drives Commands with real keyboard events: search,
selection, Escape/Tab focus, singleton opening, safe History text, stale replies,
selected-card navigation and preservation of unsaved Settings fields. Commands
uses a dedicated preload role and the pipeline's central start/retry guard;
see [Commands](docs/command-palette.md) for shortcuts and native acceptance that
headless tests cannot establish.
The command-smoke step drives the real voice command card (#344)
with the session's edges faked and asserts that it never takes focus, renders
the selection, instruction and result as text, applies only a valid result to
an unchanged target (otherwise Copy only), drops a late result after Cancel, and
answers only its own window. The net-smoke step runs the app's HTTP client on
Electron's `net.fetch` (what the app uses, for the system proxy and trust
store) against local servers and checks its retry classes, redirects and
timeouts; the unit tests only ever run it on Node's fetch. The double-tap-check
step drives a real global shortcut through xdotool and runs on Linux only. CI
runs the unit tests (once per platform, with the coverage report on Linux) and
every check above (everything but double-tap-check on every platform); it cannot prove native selection capture
or paste, which are checked by hand per OS ([docs/commands.md](docs/commands.md)).
Built-in models download to Electron's `userData/models` on first use; the
smoke checks don't need them present.

### Static checks and coverage

```bash
npm run typecheck              # tsc over the JS (no build step, nothing emitted)
npm run lint                   # Biome linter
npm run test:coverage          # unit tests plus a coverage table for main/ and renderer/
```

The code stays plain JavaScript: `tsconfig.json` sets `checkJs`, so JSDoc
annotations are what `tsc` checks, in `strict` mode. It covers all of `main/`
and `preload.js`, plus the shared renderer modules main requires;
`main/renderer-globals.d.ts` names the window globals those test for.
`tsconfig.renderer.json` checks all of `renderer/` against the DOM library,
with the shared declarations in `renderer/types/`: the preload bridge's
channels per window (`bridge.d.ts`, held equal to `preload.js` by a test), the
classic-script globals the pages share (`globals.d.ts`), and each page's
element ids by tag (`page-ids.d.ts`, generated: after changing an id in a
page's HTML, run `node scripts/gen-page-ids.js`). `npm run typecheck` runs both
configs. Under `strict`, give every parameter its real type; keep `any` for
values that really are arbitrary (parsed JSON before validation, a payload not
yet checked). Where tsc can't see that a value is set, cast it, e.g.
`/** @type {BrowserWindow} */ (win)`. Where null can actually reach the code,
handle it rather than cast it away. `@ts-ignore` and `@ts-expect-error` aren't
used. Biome's
formatter is off until one dedicated reformat commit, and each rule switched off
in `biome.jsonc` is debt to pay down, not a style choice. `.editorconfig` sets
the basics (2-space indent, LF, final newline). Coverage has no threshold. CI
runs all three on Linux, plus `make lint-stt` for the Python server.

There are no pre-commit hooks: hook managers install into `.git/hooks`, which
every worktree of a clone shares, so run the checks yourself (or rely on CI).

The optional Python STT server has endpoint tests too: run `make test-stt`
(or, from `stt-server/`, `uv run --locked --extra cpu --extra test python -m pytest`). CI
runs the same suite with synthetic WAV uploads and fake recognizers, without
downloading or loading speech models.

## Building installers

Packaged installers (AppImage/deb, dmg, NSIS + portable) are built with
electron-builder:

```bash
npm run dist:linux
npm run dist:mac               # run on macOS
npm run dist:win               # run on Windows, or: make dist-win-docker
```

Output lands in `dist/`. Release builds for all three platforms run in CI on
tag pushes (`v*`) — see [.github/workflows/release.yml](.github/workflows/release.yml).

### Testing the MacBook notch

On Apple Silicon, quit Earheart and make the built-in display your main
display. Run `bash scripts/test-notch-mac.sh` from the repository root.
It installs locked dependencies, previews the overlay on your screen for
12 seconds with simulated audio and text, then runs the overlay tests and
builds and opens `dist/mac-arm64/EarheartNotch.app` with its own profile.
Pass `--preview` to stop after the preview.

Check the recording light and timer on either side of the camera and the
waveform beside Listening. The preview reports any overlap in Terminal.
Drag down to float the bar, follow the tip to dock it, then drag down again.
The tip should be gone. The preview uses a temporary profile, so the tip
can be tested again without changing your settings.

### macOS signing

Release builds are signed with Earheart's **Apple Developer ID Application**
certificate (team `XTZB5CXLUQ`) under the hardened runtime and **notarized**
by Apple, so Gatekeeper opens a fresh download without an Open Anyway step.
macOS files Accessibility and Automation grants under the app's designated
requirement, which now names the Developer ID team rather than a certificate
hash, so grants survive updates and certificate renewals.

- Secrets: `MAC_CSC_LINK` (base64 `.p12` of the Developer ID certificate and
  key), `MAC_CSC_KEY_PASSWORD`, and an App Store Connect API key for the
  notary service: `APPLE_API_KEY_P8_BASE64` (base64 `.p8`),
  `APPLE_API_KEY_ID`, `APPLE_API_ISSUER_ID`.
- CI imports the certificate into a throwaway keychain, where electron-builder
  finds the trusted identity itself, signs every Mach-O with a secure
  timestamp, then notarizes and staples the `.app`. A following step notarizes
  and staples the signed dmg with `notarytool`. The keychain and the `.p8`
  (written to `$RUNNER_TEMP`) are removed in an `if: always()` step.
- A tag build fails if any secret is missing. A branch dry run
  (`gh workflow run release.yml --ref <branch>`) signs and notarizes when all
  are present and builds unsigned otherwise. PR CI never signs.
- The verify step checks `codesign --verify --deep --strict`, the hardened
  runtime flag and Developer ID authority, the stapled tickets on the `.app`
  and dmg, that `spctl` accepts both as *Notarized Developer ID*, that the
  updater's zip still verifies after `ditto`, and runs
  `--smoke-test --engine-check` in the signed app (library validation).
- Local `npm run dist:mac` builds are unsigned.
- Renewing the certificate, rotating the API key, and verifying a release by
  hand: [docs/macos-signing.md](docs/macos-signing.md).

## Releasing

Releases are cut **automatically when a PR merges to main**, sized by the
conventional-commit prefix of the PR title
([.github/workflows/auto-release.yml](.github/workflows/auto-release.yml)):

| PR title | Release |
| --- | --- |
| `feat!: …` (any `type!:`) | major |
| `feat: …` | minor |
| `fix: …`, `perf: …`, `refactor: …` | patch |
| anything else (`chore:`, `docs:`, free-form, `[skip release]`) | none |

The workflow bumps `package.json`, writes the PR title into `CHANGELOG.md`,
commits both as `release: vX.Y.Z` to main, tags it, and dispatches the release
builds. Each platform builds locally and boots its packaged app with native-engine
checks, and reads its Electron fuses back against `electron-builder.yml`
(`node scripts/check-fuses.js`, which also checks a local `dist/` build),
before uploading installers to the draft release. Linux and Windows also
check that files referenced by the updater feed exist. Installer uploads refuse
an already-published release; use a fresh tag. The draft goes live only after all
three platforms succeed — so a half-built release is never published.

Release jobs are serialized. Because GitHub retains only one pending job in a
concurrency group, each surviving run catches up every release-affecting PR
merged since the newest numbered changelog entry, in merge order. An invalid
title emits a warning and creates no release. If a release commit and tag were pushed but its
build dispatch was temporarily unavailable, a later serialized run re-dispatches
that durable tag without cutting another version.

Run `make release` with an authenticated `gh` account that has repository write
access to request this same catch-up workflow manually. It always dispatches on
remote `main`, regardless of your local branch or uncommitted changes. Follow
progress with `gh run list --workflow auto-release.yml`; command success means
the request was accepted, not that installers are published yet.

The manual run includes all code merged into `main` and cuts one version for
all pending merged PRs, with a release-note bullet for each. It uses the largest
applicable title bump above, defaulting to patch for documentation, tests, and
maintenance-only batches. With no pending merged PRs it creates no new version
(but still retries undispatched release tags).

Manual and automatic runs share the same concurrency group. GitHub can replace
a pending run when another release request arrives. Check that your manual run
actually starts; if it is cancelled while waiting, run `make release` again
after the active release finishes.

This also recovers releases missed when a fork PR's automatic `pull_request`
run has a read-only token. Manual dispatch runs with the repository's requested
release permissions and checks out only `main`; fork token restrictions stay
in place. Dispatches on other refs are skipped by the release job.

**Your PR title is the release note.** It's what the app shows people — in the
update prompt before they update, and in the "what's new" card after. Write it
for them, not for the log: `feat: paginate the settings history list`, not
`feat: pagination`. The title at merge time is used; editing it after merge
does not change the release.

### Release notes

`CHANGELOG.md` is generated, not hand-written — one entry per version, from the
PR that cut it. Two things read it:

- `scripts/release-notes.js` turns it into the `release-notes.json` asset
  uploaded next to `latest*.yml`, which the in-app updater fetches to show
  what a pending update brings (every version between yours and the new one).
- The file ships inside the app, so after updating itself Earheart can show
  what changed with no network at all.

Both go through [main/services/release-notes.js](main/services/release-notes.js)
— the shared, unit-tested module that keeps the written and the read shape the
same. To see the whole thing without publishing anything:

```bash
node scripts/release-notes.js --out /tmp/feed/release-notes.json
EARHEART_UPDATE_FEED=file:///tmp/feed npm start
```

## Architecture

[ARCHITECTURE.md](ARCHITECTURE.md) explains how the processes, windows and the
dictation pipeline fit together. The file-by-file map:

```
main/                    Electron main process
  main.js                lifecycle, single-instance, --toggle/--pause/--discard forwarding
  pipeline.js            dictation facade: start/stop/cancel, composes dictation/
  dictation/             the pipeline in pieces: state.js (states + transition
                         table), session.js, take-context.js, overlay-bridge.js,
                         transcribe.js, process-take.js (STT → clean → deliver),
                         retry.js (failed take), retranscribe.js,
                         cleanup-readiness.js, idle-eviction.js, ipc.js
  live-preview.js        live transcript while recording; committed chunks
                         become the final transcript's prefix (built-in STT)
  chunked-decode.js      built-in STT decoded one utterance at a time
  ipc.js                 IPC orchestrator: shared deps, then registers the handlers in ipc/
  ipc/settings.js        settings + wizard saves (commitSettings), hotkeys, permissions
  ipc/models.js          built-in model downloads/removal, custom HF models, STT/cleanup tests
  ipc/history.js         correction editor, History search/delete, kept recordings
  ipc/runtime.js         memory/GPU metrics, idle model unloading, updater
  cleanup-styles.js      cleanup style presets (Verbatim / Clean / Polished)
  autostart.js           start-on-login per OS
  hotkeys.js             global shortcut registration (released while a field captures)
  double-tap.js          re-exports the shared recognizer (docs/double-tap.md)
  wizard-practice.js     local practice transcription and optional cleanup
  i18n.js                effective UI language: tray, notices, window titles (docs/localization.md)
  text-expansions.js     spoken trigger → saved snippet matcher (docs/snippets.md)
  formatting-profiles.js destination-aware formatting styles and rules (docs/formatting-profiles.md)
  context-detector.js    frontmost app / browser host for those rules
  mic-probe.js           which inputs are Bluetooth/virtual, for automatic mic choice (docs/microphone-selection.md)
  commands/              voice command mode: session, selection capture, platform edges (docs/commands.md)
  palette.js             Commands (keyboard search) (docs/command-palette.md)
  failed-take.js         the last take whose transcription failed, in memory, for Retry
  error-text.js          user-facing error text in the UI language (allowlisted keys only)
  appearance.js          light / dark / system palette → nativeTheme.themeSource
  setup-notices.js       launch policy + "fix your setup" notices (→ Settings)
  settings.js            JSON settings with deep-merged defaults, atomic 0600 writes
  secret-store.js        remote API keys at rest: safeStorage encryption + status
  history.js             local transcription history: stable entry ids, search, single delete
  usage.js               local usage counts (#347): takes/words/speech time per day, never text
  audio-store.js         kept recordings (#343): AES-GCM files under a safeStorage-wrapped key, limits
  recordings.js          when a recording is kept, pruning, export, retranscription (no delivery)
  tray.js                tray icon + menu
  windows.js             overlay, settings, wizard, correction, Commands and command-card windows (one factory)
  window-guard.js        navigation lock + permission policy for app windows
  status-file.js         userData/status.json for the Stream Deck plugin: phase, models, usage counts (docs/stream-deck.md)
  wake.js                macOS sleep/unlock: replace the stale overlay window (#353)
  updates.js             in-app updater: check, download to userData/updates, verify, re-verify, install
  services/update-feed.js     latest*.yml parsing + install-kind detection
  services/release-notes.js   what's-new: CHANGELOG.md ⇄ release-notes.json
  services/stt.js        OpenAI-compatible transcription client
  services/cleanup.js    OpenAI-compatible chat client
  services/transform.js  voice-command rewrite client (only the service set for Commands)
  services/models-remote.js   list a remote service's models (Settings)
  services/hf-models.js  discover custom Hugging Face models (GGUF, sherpa-onnx)
  services/route.js      route a stage to the built-in engine or HTTP client
  services/service-url.js     shared base-URL check, Bearer header, 15 s timeout
  services/transport-error.js plain copy for unreachable/timed-out services
  services/update-fetch.js    updater metadata fetch with a deadline
  engines/               in-process STT + cleanup (no separate executable)
    registry.js          downloadable model catalogue
    catalog.js           keeps the registry's custom models in step with settings
    model-manager.js     streaming, atomic, checksum-verified downloads
    engine-worker.js     utilityProcess: sherpa-onnx (STT) + node-llama-cpp;
                         forked once per engine (two workers)
    host.js              createHost() factory: one worker process per host
    child-gone.js        logs why an engine worker died (crash, OOM, launch failure)
    index.js             facade routing STT → sttHost, cleanup → cleanupHost
  output/deliver.js      clipboard + per-OS paste keystroke injection
  output/single-line.js  "Deliver as one line": join line breaks before delivery
  ducking/               lower other audio while capturing (opt-in, #340)
    backends.js          per-OS volume read/write: pactl, wpctl, osascript, PowerShell
    controller.js        owners, ownership-checked restore, crash marker (pure)
    index.js             Electron wiring: userData marker, settings, ducking:status
  output/mac-permissions.js  macOS permission probes, repair state and settings panes
  util/                  small pure helpers: WAV, silence splitting, text
                         joins, cleanup turn + context budget, stumble strip,
                         decode-speed estimate, logger, exec, macOS signature
preload.js               the renderer's whitelisted IPC bridge
renderer/                overlay (mic capture → 16 kHz WAV, live transcript
                         preview), settings UI, first-run wizard, correction editor
  transcript.js          pure two-layer (raw/cleaned) reconcile helper
  recorder-worklet.js    AudioWorklet: PCM + level from the audio thread
  microphone.js          mic constraints + error classification (overlay)
  record-cues.js         optional start/stop/error tones: lifecycle reducer,
                         start-cue guard by capture frame, Web Audio playback
  chunk-boundary.js      where to cut a live chunk at the hard cap
  speech-probe.js        did a committed chunk carry speech?
  hotkey-capture.js      shared classic-script hotkey capture (settings + wizard);
                         suspends the global hotkeys while capturing
  double-tap.js          shortcut recognizer shared by main and wizard practice
  speech-meter.js        live waveform shared by the overlay and Practice
  settings-sync.js       forms follow settings saved while open (settings + wizard)
  correction.js          selected-range spelling edits and explicit corrected copy
  vocabulary.js          bounded remember operation + concurrent dictionary merge
  aliases.js             Always replace: alias records, deterministic replacement,
                         remember/merge/parse (shared with main and the pipeline)
  permission-status.js   status copy after "Fix auto-paste permission"
  i18n.js, i18n-client.js, locales/   UI-language catalogs and the window-side translator
  snippets.js, vocab-packs.js         snippet records and starter vocabulary packs (shared with main)
  mic-policy.js          automatic microphone choice (Bluetooth/virtual rules)
  settings.js            Settings window (ES module entry): form populate/collect, live apply;
                         imports its sections and boots the page
  settings/state.js      the state the Settings sections share, one setter per binding
  settings/request.js    shared Settings IPC request and failure handling
  settings/models.js     built-in engines, model downloads, connection tests, custom HF models
  settings/history.js    History list and kept recordings
  settings/automation.js formatting by destination and spoken snippets
  settings/system.js     wizard handoff, error log, macOS permissions, navigation, updates
  settings/init.js       window bootstrap (bootSettings, run by settings.js)
  forms/                 ES modules the Settings and wizard pages import (no bundler),
                         and Node tests import too; the other helpers stay classic
                         scripts the pages load first
  overlay.*, wizard.*    the recording overlay and the first-run wizard
  palette.*, command.*   the Commands and voice-command windows
  model-progress.js, model-save.js, runtime-stats.js, usage-stats.js, prompt-diff.js,
  confirm-dialog.js, hotkey-names.js, platform-context.js   small shared UI helpers
  ducking-status.js      "Lower other audio" status line (settings + wizard)
stt-server/              Python: FastAPI + onnx-asr Parakeet server (optional)
streamdeck/              Stream Deck plugin: CLI flags on keys, phase from status.json (docs/stream-deck.md)
```

The pipeline routes each stage to the in-process engine or the HTTP client
based on `stt.engine` / `cleanup.engine` ("builtin" | "remote").
STT and cleanup each run in their **own** `utilityProcess` worker, so they
parallelize (used by the live-transcript preview) and a native crash in one
engine can't take down the other. The native runtimes are loaded lazily inside
each worker, so the app boots and the HTTP paths keep working even if a model
isn't downloaded.

Model definitions route by `kind` and their `sherpa` or `gguf` payload rather
than an engine-name field. Custom models retain `source.repo`: the STT facade
uses it to reject previously saved unsupported families. Model-status rows
retain `kind` for removal announcements, catalog `bytes` (null when unknown)
an optional active `download` snapshot, and the last failed (not cancelled)
download's `error` until a new transfer starts, so a window opened after the
`models:done` broadcast (the wizard's Settings handoff) still shows it. Main owns transfer lifetimes;
wizard records survive step navigation and consume progress plus terminal
events. `models:download` with `join: true` returns an in-flight transfer's
own outcome instead of "Already downloading" (a reply with `running: true`),
without taking it over.
Settings' live apply uses it (`renderer/settings.js`, "live apply"). There is
no Save button: `requestSave` calls `saveSettings` a beat after a switch, select
or hotkey changes, and after a pause in typing or when a text field loses focus.
Number, base URL and API key fields apply only when their edit ends (change,
Enter, leaving the field, closing the window, a quit or an install); until
then a save sends their saved value, so a half-typed limit, address or key is
never stored. A lowered recordings limit also deletes nothing for two minutes
(`main/recordings.js`). A refused save stays in the header line with its
Retry until the edit is applied or reverted.
`renderer/model-save.js` lists the built-in models the form would run that
aren't downloaded; any the change newly selects go to `settings:save` held at
the saved value, then `downloadThenSwitch` downloads each (one transfer per
model) and applies the form again, which switches to it. A failed or cancelled
download keeps the previous model and says so in the header's save line; the
chosen model stays selected with its row's Retry, and later unrelated saves
keep holding it back without restarting the download (`failedSwitches`). Always replace or Dictionary text that doesn't parse is
likewise held at its last good value, with "Not applied — …" under the field.
The wizard starts the speech download after explicit consent and queues optional
cleanup until speech is ready. Saving retries a failed cleanup download in the
background if consent still applies to that model. The selected default comes from settings. Pipeline
availability checks bypass known missing cleanup files; successful downloads
signal readiness through injected main-process hooks and prime only while idle.
Settings destinations use an initial query or a navigation push to an existing
window, preserving its unsaved fields.

STT evaluation fingerprints hash `registry.js` and `engine-worker.js` byte for
byte, including comments. Changes to these files require fresh baselines;
runs from different fingerprints cannot be combined.

Design constraints worth keeping:

- **Few runtime npm dependencies.** The app stays close to Electron's built-ins
  and the platform's own tools (PowerShell, AppleScript, xdotool/wtype). The
  only runtime deps are the two native engines — `sherpa-onnx-node` (STT) and
  `node-llama-cpp` (cleanup) — which ship prebuilt binaries and are unpacked
  from the asar (`asarUnpack` in `electron-builder.yml`). Models are downloaded
  at first run, not bundled.
- **Model files and definitions stay consistent.** A model's `.complete`
  marker records each file's size and a fingerprint of its definition (each
  file's name and checksum, or its URL and size when it has no checksum;
  `definitionFingerprint` in `main/engines/model-manager.js`). Re-pinning a
  checksummed model to a new commit with the same bytes therefore keeps its
  install. A mismatch means "not installed", which
  matters for custom models: their id has no commit, so an upstream re-upload
  keeps the id. Markers written before fingerprints existed still count as
  installed, so upgrades never force a re-download. Instead, re-adding a custom
  model whose definition changed (or one with no stored definition) deletes the
  bytes under its id before saving the new definition. Removing a model first
  aborts and awaits its download (`main/ipc/models.js`). A delete that fails (e.g.
  EBUSY on Windows) is reported, and the custom definition is kept so the user
  can retry.
- **Updates stage privately and are re-verified before install.** The updater
  downloads into `userData/updates` (0700; a symlink, file, foreign or
  group/other-writable entry there is replaced, never trusted), never the
  shared system temp dir. Every write there removes the path first and then
  creates exclusively, so a planted symlink is replaced, not followed.
  `installNow` re-hashes the staged file against the feed's sha512 right
  before installing and refuses a mismatch (#186).
- **Each window holds only its own page and its own channels.** Every app
  window is built by `createAppWindow` in `main/windows.js`, which passes a role
  (`--earheart-role=overlay|settings|wizard|correction|palette|command`) to the
  sandboxed preload and installs the navigation guard from `main/window-guard.js`: a page can't
  navigate the window away (a dropped file or link, a `location` assignment),
  open a popup, or attach a `<webview>`. `preload.js` exposes only that role's
  channels, and a missing or unknown role gets none, so the overlay — which
  renders live transcript text — can't read or save settings. Microphone and
  clipboard-write are granted only to the app's own `renderer/*.html` pages.
  A new IPC channel goes into the role table of each window that uses it;
  `test/ipc-contract.test.js` fails on a channel a page uses but its role
  lacks, and on one its role carries but the page never uses.
- **The overlay captures dictation audio.** Main receives chunk WAVs while
  recording and a final WAV on stop. Their decodes drive the live preview
  (re-cleaned on pauses, best-effort) and, with the built-in engine, become the
  final transcript's prefix, so stop decodes only the tail (`main/live-preview.js`;
  see [docs/live-transcription-plan.md](docs/live-transcription-plan.md)).
- **Setup captures its own audio** in `renderer/forms/wizard-audio.js`. The
  microphone test only meters input. In `renderer/forms/wizard-practice.js`,
  Practice waits for the local speech worker to load the saved model before
  accepting the dictation shortcut. The first audio batch starts the clock
  and the overlay's waveform. Practice sends up to 30 seconds of mono samples
  at 16 kHz to `main/wizard-practice.js`. Only the requesting wizard receives
  progress and text. This path bypasses delivery, History, saved recordings
  and usage counts. Leaving the step cancels the take. If the worker is still
  processing it, Practice waits for it to finish before accepting another.
- **Audio ducking follows capture, not the state machine.** The overlay
  reports `record:capture` (first samples, pause, resume, a mic track that
  ended); `main/dictation/session.js` turns any exit from `recording` into "not
  capturing" and hands the edge to `main/ducking/` through
  `onCaptureChange`. The controller never blocks the pipeline: OS tools run
  serialized in the background with timeouts, and a restore writes the prior
  volume only to the device it lowered, and only while that device still
  reads exactly the lowered level. The tool is started at launch (Windows
  keeps one PowerShell helper running), so a take only reads and then sets
  the volume. See [docs/audio-ducking.md](docs/audio-ducking.md).
- **Never lose the user's words.** If cleanup fails, deliver the raw
  transcript; paste-tool failure leaves text on the clipboard. If another app
  replaced the clipboard, leave its copy alone and retain the transcript for
  **Copy last transcription**, even with History off. A later non-cancelled
  delivery supersedes it; Clear History drops it only if the delete succeeds,
  and deleting one History entry drops it only if it was saved as that entry
  (matched by entry id, never by words) and the delete succeeds.
  When enabled, History is written as
  soon as the final text exists, before delivery, so a paste cancelled
  mid-keystroke or a paste tool that throws still leaves the row; and the
  clipboard restore after an auto-paste
  puts back every format it captured (image, HTML, RTF, a file copy), never
  plain text alone, and restores nothing rather than `""` when it could
  capture nothing (`main/output/deliver.js`). Built-in speech is decoded one
  utterance at a time
  (`main/chunked-decode.js`, cut at pauses, ≤ 20 s per decode) because the
  model drops whole sentences when several share a decode — while a fragment
  a hesitation cut off joins its neighbour, and a click or tap is never
  decoded alone, since the model invents words for both; if the STT worker
  dies part-way, the words already decoded are still delivered, with a
  notification, and marked `incomplete` — on the overlay's done card and in
  the History entry, not only in the stored record. See
  [docs/long-recordings.md](docs/long-recordings.md). If transcription fails before
  producing text, retain one failed recording for retry and announce how to
  recover it; see the [README's retry instructions](README.md#using-earheart).
  Every pipeline notification opens Settings when clicked, and stays referenced
  until it is clicked or closed (`createNotifier` in `main/setup-notices.js`).
- **Failure copy never echoes a service's reply.** Remote STT, cleanup and the
  model list report `<service> error <status>` (with an API-key hint for
  401/403) and never read the body; transport failures read "Couldn't reach
  <host>" or "didn't answer within N s" (`main/services/transport-error.js`).
  The original error rides as `cause`, which the log writes out; a JSON parse
  error keeps no cause, because its message quotes the body. Providers echo
  keys and dictated text there, and users attach `earheart.log` to bug reports.
- **Settings have one commit path.** `settings.get()` returns a copy; nothing
  changes until `settings.save()` writes the file, so a failed save leaves
  memory equal to disk. Every writer spread-saves from a fresh `get()` read at
  the moment it saves, never a snapshot captured earlier (a menu build, or
  before an `await`). The Settings and wizard forms save through
  `commitSettings` in `main/ipc/settings.js`: keys only main writes (overlay position,
  custom models, updater bookkeeping) always keep their live value, and fields
  both sides write (output mode, update reminders) keep a main-side change the
  form hadn't seen yet, judged against the `baseline` the form sends. Every
  successful save fires `settings.onChanged`, which rebuilds the tray and
  sends `settings:changed` to the open forms; they apply only the fields that
  changed, so unsaved edits survive.
  Wizard completion applies edits from `WIZARD_FIELDS` to live settings before
  reconciling shared fields. These include the record shortcut and activation
  mode, microphone and sound, live preview, cleanup preferences and vocabulary,
  output, History, usage and start on login. Speech and cleanup providers stay
  under Settings' control. If remote cleanup would be active while Review
  shows Off, or its destination changed, main returns the user to Words
  before applying edits. Review follows the live Keep recordings preference.
  If enabling History would activate audio retention the user hasn't seen,
  main refuses the save and the wizard returns to Review with the draft intact.
  Vocabulary changes merge with the current lists.
- **Settings on disk are crash-safe and keys are encrypted where that's real.**
  `settings.json` is written to a temp file, fsynced, and renamed over the old
  one (owner-only `0600`); a file that isn't a JSON object is renamed to
  `settings.json.corrupt-<timestamp>` before defaults load. Remote API keys
  are stored as Electron `safeStorage` ciphertext (`apiKeyEncrypted`) when
  the OS provides real secret storage; on Linux without a keyring
  (`basic_text` backend) they stay plaintext and Settings says so. In main,
  `settings.get()` returns decrypted keys. `withoutSecrets` strips saved keys
  from replies to the forms. Only the async `safeStorage` methods are used (the sync ones
  are deprecated in Electron 45 and removed in 46): startup awaits
  `settings.init()` after app `ready`, which decrypts the keys once (and
  re-encrypts any `shouldReEncrypt` asks for); before it, `get()` isn't
  cached and `save()` refuses. `get()` and `save()` stay synchronous:
  `save()` writes ciphertext made beforehand, so code that saves a newly
  entered key awaits `settings.sealKeys(next)` first (the form commit does).
  See `main/secret-store.js`.
- **Settings have a schema version, and one set of rules.**
  `main/settings-schema.js` holds `schemaVersion`, the ordered one-shot
  migrations (a file without a version runs them all once, then is written
  back stamped, so a deliberate value is never "corrected" again), and
  `sanitize()`, which checks every field against DEFAULTS-derived rules
  (number ranges, enum values, types, list normalizers) on load and on every
  save. A new field needs a rule (a test enforces it); a format change needs
  a new migration appended with the next number, plus a fixture in
  `test/fixtures/settings/`. A file that can't be read or parsed is moved to
  `settings.json.corrupt-<timestamp>` and the user gets a notice with the
  path; if it can't be moved, `save()` refuses rather than write over it.
- **Every settings writer gets main's reactions.** `settings.save()` emits
  `onChanged`, and main.js hangs the pipeline, double-tap, updater, recording
  prune, ducking, Enter-to-stop and command-hotkey reactions there, so the
  tray, the updater, an overlay drag or a model handler can't skip them.
- **Kept recordings are opt-in and fail closed** (`main/audio-store.js`,
  `main/recordings.js`, #343). With `recordings.keep` off (the default)
  no new recording is written; ones kept earlier stay until pruned or
  deleted. When on, with History on and real `safeStorage`, each
  dictation's WAV is sealed with AES-256-GCM under a random data key whose
  only stored form is `safeStorage`-wrapped (`audio/key.json`), named by its
  History entry id, written a turn after `history.add` so it never delays the
  paste. Never plaintext; no secure storage means `settings.save()` refuses
  `keep`; a key that won't unwrap, or a missing key with recordings left, is
  reported, never replaced on its own. Limits prune by age, orphaned id, then
  oldest-first by size. A retranscription stores `entry.retry` beside the
  original (`history.setRetry`, ordered by `seq`) and never delivers. Format,
  limits and the failure table: [docs/retained-audio.md](docs/retained-audio.md).
- **History entries have stable ids** (`main/history.js`). Every entry in
  `history.json` carries an `id`: 1–64 characters of `[A-Za-z0-9_-]`, a UUID v4
  for new entries, stamped by `history.add()` before delivery and returned by
  it. An id never changes, History never generates one twice, and no two
  entries share one. A caller that needs it before the entry exists (e.g. a
  dictation session naming a file it keeps, #343) may pass its own
  `entry.id` to `add()`: a UUID v4 it generated for that session and never
  used before — History can't remember deleted entries' ids, so that is the
  caller's to guarantee; anything else, or an id a saved entry already has, is
  replaced. Rows saved before ids existed
  (or with a missing, malformed or duplicate id) get a UUID on load, written
  back once. Settings reads History only through `history:search`
  (`{ query, offset, limit }` → `{ ok, entries, total, offset, limit, all }`;
  query cut to 200 characters, NFKC + case-folded, whitespace-split terms all
  required, matched in `text` and `raw`; pages of at most 50; an offset past
  the matches falls back to the last page) and deletes one entry through
  `history:delete` (id → `{ ok: true, removed }` or `{ ok: false, error:
  <code> }`). A delete rewrites the file before the list changes, so a failed
  write keeps the entry (the same rule as Clear history, #287); the deferred
  flush writes the list as it is when it runs, so a write queued before a
  delete can't bring the entry back.
- **The UI has a design system.** [DESIGN.md](DESIGN.md) is derived from the
  shipped CSS and governs the overlay, settings and wizard: one coral accent
  reserved for the voice, filled-white for the primary action, no drop
  shadows. Both palettes (dark, and light under `prefers-color-scheme`) live
  in `renderer/tokens.css`; the Appearance setting drives
  `nativeTheme.themeSource` (`main/appearance.js`), so pages re-theme without
  a reload. One value is duplicated outside CSS: `INK_COLORS` in
  `main/windows.js` ↔ `--ink` per palette (`test/theme-contract.test.js` pins
  it, bans colour literals elsewhere, and checks WCAG contrast in both).
  Read it before changing any renderer CSS.

## README screenshots

The screenshots in [docs/screenshots/](docs/screenshots/) are captured
headlessly from the real windows (wizard, settings, correction, overlay in staged
recording/done states), in the dark palette whatever your desktop prefers; the
`-light` shots repeat the wizard, settings, correction and the recording
overlay in the light palette. If the UI changes, re-capture them:

```bash
make screenshots       # runs scripts/screenshots.js under xvfb
```

Set `EARHEART_SCREENSHOTS_DIR` to capture the comparison set in another
directory, including Usage and voice commands in both palettes.

The capture runs in a throwaway demo profile (`scripts/demo-profile.js`) with
fixed settings, never your own: your hotkeys, microphone and setup don't reach
the images, and your settings file is neither read nor migrated. The profile
lives in the OS temp dir. A detached helper monitors for up to ten minutes and
attempts deletion after exit; a longer-running capture or cleanup failure can
leave the directory behind. Overlay smoke uses the same isolation.

## Tray artwork

`make icons` regenerates the shared heart-and-waveform artwork. macOS and Linux
use the tray PNGs; Windows uses `tray.ico` and `tray-recording.ico`, each with
16, 20, 24, 32, 40, 48 and 64 pixel images for different display scales. Both
idle and recording icons come from the same renderer in `scripts/gen-icons.js`.
Pass the ICO path directly to Electron so Windows can choose the native size.
