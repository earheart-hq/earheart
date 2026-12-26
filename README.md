<p align="center">
  <img src="assets/icon.png" width="96" alt="Earheart" />
</p>

<h1 align="center">Earheart</h1>

<p align="center">
  <b>Talk to your coding agents.</b><br/>
  Press a hotkey, speak your prompt, press again — it lands in Claude Code,
  Codex, Cursor, or whatever else has focus.<br/>
  Runs on your machine by default: your audio and prompts never leave it.
</p>

<p align="center">
  <a href="https://github.com/earheart-hq/earheart/releases/latest"><img src="https://img.shields.io/github/v/release/earheart-hq/earheart?label=release" alt="Latest release" /></a>
  <a href="https://github.com/earheart-hq/earheart/releases"><img src="https://img.shields.io/github/downloads/earheart-hq/earheart/total" alt="Total downloads" /></a>
  <a href="https://github.com/earheart-hq/earheart/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/earheart-hq/earheart/ci.yml?branch=main&label=CI" alt="CI status" /></a>
  <a href="#install"><img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey" alt="Platforms: macOS, Linux, Windows" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/earheart-hq/earheart" alt="Apache 2.0 license" /></a>
  <a href="https://github.com/earheart-hq/earheart/stargazers"><img src="https://img.shields.io/github/stars/earheart-hq/earheart?style=flat" alt="GitHub stars" /></a>
</p>

<p align="center">
  <img src="docs/screenshots/overlay-recording.png" width="400" alt="Earheart overlay transcribing a spoken coding-agent prompt, dark appearance" />
  <img src="docs/screenshots/overlay-recording-light.png" width="400" alt="The same overlay in the light appearance" /><br/>
  <img src="docs/screenshots/overlay-processing.png" width="500" alt="Earheart overlay showing a progress bar while the transcript is cleaned up" /><br/>
  <img src="docs/screenshots/overlay-done.png" width="500" alt="Earheart overlay confirming an agent prompt was pasted" />
</p>

<p align="center">
  <sub>The overlay transcribes live as you speak, shows progress while it finishes up, then confirms where the text landed — without stealing focus. The bar can float, dock at any screen edge or above the Windows taskbar, or wrap around the MacBook notch.</sub>
</p>

## Watch Earheart in action

[![Download the Earheart demo: Talk to your coding agents](docs/videos/poster.jpg)](https://raw.githubusercontent.com/earheart-hq/earheart/refs/heads/main/docs/videos/earheart-horizontal.mp4)

“Retry it. Wait, don’t.” Watch Earheart’s default **Clean** style remove
a false start and paste the corrected prompt for review. The 36-second demo
also shows live dictation above the Windows taskbar and around the MacBook
notch. You can follow it with the sound off.

Download the [horizontal video (16:9)](https://raw.githubusercontent.com/earheart-hq/earheart/refs/heads/main/docs/videos/earheart-horizontal.mp4)
or the [vertical video (9:16)](https://raw.githubusercontent.com/earheart-hq/earheart/refs/heads/main/docs/videos/earheart-vertical.mp4) for social media.
Open either MP4 in your video player to watch. Both show an illustrated workflow;
see [video details](docs/videos/README.md).

---

Working with an agent is a conversation, but you type it like a form. The
prompts that actually work are long — context, constraints, the three things
you already tried, the "no, not like that." Typing all of that is the slow part
of the loop, and the reason people send a one-liner instead and then spend
several turns correcting it.

Earheart turns that part into talking. Press a global hotkey, say what you
want, press it again: your speech is transcribed on-device (NVIDIA Parakeet),
tidied up on-device (Granite 4.0 Micro drops the *ums*, false starts and
backtracking), and **pasted straight into whatever app has focus** — the
terminal running Claude Code, the Codex composer, Cursor's chat box, a GitHub
issue, an email.

**Your voice and transcripts stay on your machine**, which matters more for agent prompts than for
ordinary dictation: what you say to an agent is your own code, your file
layout, your architecture, your unshipped work. Out of the box both models run
**inside the app, on your computer** — no separate program, no Python, no
account, no telemetry. The setup wizard downloads a
[Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) speech model and
a [Granite 4.0 Micro](https://huggingface.co/ibm-granite/granite-4.0-micro)
cleanup model (with a progress bar) and runs them in-process.

It is still a general-purpose dictation app: the same hotkey works in email,
notes, issues, and any other focused text field.

Prefer your own servers or a hosted API? See
[Using other services](#using-other-services).

## Talking to agents

Earheart works with any agent you can type into — no integration, plugin, API
key, or account required. It pastes into the focused window and leaves the
prompt for you to review and submit.

### Quick start for agents

1. [Install Earheart](#install) and finish the first-run wizard.
2. Put the cursor in your agent's input — a terminal, editor chat, desktop app,
   or browser composer.
3. Press `Ctrl/Cmd+Shift+Space`, speak the full prompt, then press the hotkey
   again.
4. Review the pasted prompt and press Enter yourself.

Per-tool setup recipes — terminal newlines, Wayland hotkeys, and hotkeys that
do not collide with your editor — live in **[docs/agents.md](docs/agents.md)**.

| Where you're prompting | What to know |
| --- | --- |
| **Claude Code / Codex CLI** (terminal) | Paste lands in the TUI input like any paste. On Linux, auto-paste needs `xdotool`/`wtype` — see [Platform notes](#linux). |
| **Cursor, VS Code, JetBrains chat** | Nothing special — click the chat box and dictate. |
| **claude.ai, ChatGPT, agent web UIs** | Same. The overlay never steals focus, so the composer keeps it. |
| **Anywhere via a shortcut** | Bind a system shortcut, mouse button or foot pedal to `earheart --toggle` instead of using the built-in hotkey (Earheart must already be running). |
| **Stream Deck** | The [Earheart plugin](docs/stream-deck.md) puts Record, Pause, Discard, Enter and more on keys, and the Record key shows when Earheart is recording. |

A few settings are worth a minute for agent work:

- **Cleanup style** (Settings → Words). **Clean** — the default — removes
  *ums* and restarts but keeps your wording and intent. Switch to **Verbatim**
  for exact strings, commands, or code. Avoid **Polished** for prompts: it
  rewrites freely, restructuring sentences and changing words, which is not
  what you want done to an instruction.
- **Dictionary** (Settings → Words). Add the repo, service, tool, and teammate
  names you say every day — `pnpm`, `kubectl`, `PostgreSQL`, `useEffect` — so
  the cleanup model corrects near-misses to the exact spelling. It works through
  cleanup, so it has no effect with cleanup turned off.
- **Always replace** (Settings → Words). For a mishearing that keeps coming
  back, write an exact rule: `air heart, ear heart -> Earheart`. Each heard
  phrase is swapped for the spelling in every dictation, with cleanup on, off,
  or failing. See [Always replace](#always-replace).
- **Snippets** (Settings → Words → Snippets). Say a short phrase and get a saved block
  of text instead: an address, a signature, a standing brief for an agent. The
  text is inserted exactly, with cleanup on or off, and can include the
  clipboard, date, time and time zone. See [docs/snippets.md](docs/snippets.md).
- **System prompt** (Settings → Words → More options). Tell it to preserve file paths,
  flags, and identifiers exactly as spoken and never to answer the transcript.
  The default prompt already treats your dictation as text to clean, never as
  instructions to follow.

  The selected style's rules are added to your edited prompt, and Clean and
  Polished also strip the *um*/*uh* fillers and accidental repeated words the
  model leaves behind. **Custom values** (the style picker's last option) is the
  exception: it runs your prompt plus the dictionary, with no style rules and no
  safety net, so it must ask for filler and repetition removal itself.

**What it doesn't do yet.** You still press Enter yourself — Earheart pastes,
it does not submit. The agent cannot ask you a question by voice or talk back.
Those ideas are filed under the
[`agents`](https://github.com/earheart-hq/earheart/issues?q=is%3Aissue+label%3Aagents)
label, and opinions are welcome.

## Features

### New features at a glance

Use **Search settings** to find controls across all six Settings pages.
Try `memory` to see which models are loaded or `overlay` to find the live
transcript switch.

| Feature | How to use it | Details |
| --- | --- | --- |
| **Docked dictation bar** | See your last three lines above the Windows taskbar or below the MacBook notch. On Windows, macOS and Linux (X11), drag the bar to any screen edge to dock it there. Drag it away to float it. | [Docking the bar](#docking-the-bar) |
| **Microphone in use** | In Settings → Microphone & sound, check which mic Earheart will use next. Choose automatically or pick a device yourself. | [Microphone selection](docs/microphone-selection.md) |
| **Stream Deck** | Start, pause or discard a dictation from a key. The live Record, Models and Usage keys show recording status, loaded models and dictation totals. | [Stream Deck setup](docs/stream-deck.md) |
| **Model memory** | Settings → Models → More options → App statistics shows where models are loaded. Select **Unload models** to free memory between dictations. | [Model memory](#model-memory) |
| **Commands** (keyboard search) | `Ctrl+Shift+K` / `Cmd+Shift+K`, tray ▸ Commands…, or `Ctrl/Cmd+K` in Settings. Jump to a setting, copy or correct the last dictation, search History. | [command-palette.md](docs/command-palette.md) |
| **Voice commands** | Tray ▸ Voice command… (or set a hotkey in Settings → Dictation → Voice commands). Say "make this friendlier" over a selection, or "write a thank-you note" with nothing selected; review, then Replace or Copy. | [commands.md](docs/commands.md) |
| **Spoken snippets** | Settings → Words → Snippets. Save text under a trigger phrase, then say the phrase while dictating. | [snippets.md](docs/snippets.md) |
| **Formatting by destination** | Settings → Words → Formatting by destination. Per-website and per-app capitalization and punctuation. | [formatting-profiles.md](docs/formatting-profiles.md) |
| **Starter packs** | Settings → Words → Dictionary. Add vocabulary packs for coding agents, web, cloud and Python terms. | [Starter packs](#starter-packs) |
| **Double-tap to start** | Settings → Dictation → Hotkey activation. | [double-tap.md](docs/double-tap.md) |
| **Press Enter to stop and paste** | Settings → Dictation. | [Using Earheart](#using-earheart) |
| **Interface language** | Settings → System → Interface language. Independent of the language you dictate in. | [localization.md](docs/localization.md) |
| **Quieter background audio** | Settings → Microphone & sound → Background audio. | [audio-ducking.md](docs/audio-ducking.md) |

### All features

- **Live transcript while you speak (on by default)** — with the built-in
  engine the overlay fills in the text as you talk, with a cleaned-up version
  settling in behind the raw words on pauses. The live chunks also build the
  final transcript (even with the display off): on stop, only the audio after
  the last committed chunk is decoded, and if any chunk failed the whole
  recording is decoded again instead. Without stealing focus, the overlay
  draws your voice and tracks the finishing passes: transcription progress is
  estimated from your machine's measured decode speed and deliberately stops
  short of the end; cleanup follows actual generation. Toggle live transcription under Settings → Dictation.
- **Cleanup built for spoken prompts** — the default **Clean** style fixes
  punctuation and removes filler words and false starts without polishing away
  your intent. Choose **Verbatim** or **Polished** with the style slider and edit
  the prompt underneath. Granite 4.0 Micro runs in-process by default; any OpenAI-compatible
  chat API also works. If cleanup fails because the engine crashed or the
  service blinked, Earheart tries again; if it still fails, it delivers the raw
  transcript.
  Live-preview cleanup failures are recorded in the app log and retried after
  1, 2, 4, 8, 16, then 30 seconds (or the configured pause, if longer), so a
  failing model doesn't reload every pause. Worker crashes and timeouts are
  logged with the engine name and exit code or timeout, without transcript text.
- **A dictionary for technical names** — teach Earheart the exact spelling of
  repo and product names, `pnpm`, `kubectl`, `useEffect`, or colleagues' names.
  Select **Correct…** in History to fix a phrase and remember its spelling, or
  map a recurring mishearing to it with **Always replace**, which works with
  cleanup off.
- **Spoken snippets** — save a block of text under a trigger phrase and dictate
  just the phrase. See [docs/snippets.md](docs/snippets.md).
- **Pause and resume mid-dictation** — hold a take while you talk to someone or
  take a call, then resume it. Paused time is never captured or counted against
  the maximum length. You can also bind a global pause hotkey in Settings →
  Dictation → Other hotkeys, and a discard hotkey that throws a take away without reaching for
  the mouse.
- **Lower other audio while recording (optional)** — choose it on the setup
  wizard under Input → More input options, or later in Settings → Microphone & sound → Background audio,
  and music or a video drops to 20% of its volume (your choice, 0–80%) while
  the microphone is capturing, and comes back when you stop, pause, or cancel. A volume you change during the take is kept, muted
  output stays muted, and a switch to another output device leaves the new one
  alone. Uses `pactl`/`wpctl` on Linux, `osascript` on macOS, and Core Audio
  through PowerShell on Windows; when none is available the wizard and Settings
  say so and dictation works as usual. See [docs/audio-ducking.md](docs/audio-ducking.md).
- **Sounds when recording starts and stops (optional)** — turn on **Play sounds
  when recording starts and stops** in Settings → Microphone & sound →
  Recording sounds for a short tone once the microphone is really capturing,
  another when you stop, and a low one if the microphone fails. Speak after the start tone: it is kept out
  of the recording. Off by default. See [docs/record-sounds.md](docs/record-sounds.md).
- **Microphone selection** — in Settings → Microphone & sound → Microphone,
  **Microphone in use** shows which device the next dictation would use.
  If device names aren't available yet, Earheart decides when you start.
  **Choose automatically** hides the manual picker and lets you allow or
  exclude Bluetooth and virtual microphones. If no eligible device is
  available, Earheart uses the system default and tells you why. Switch
  back to manual mode to restore your saved choice. If a mic disconnects
  mid-dictation, Earheart keeps what you've already said while it switches
  inputs. See [Microphone selection](docs/microphone-selection.md).
- **Private by default** — speech and cleanup run in-process, with no account,
  telemetry, cloud requirement, or network hop.
- **Works anywhere without an integration** — the global hotkey (default
  `Ctrl/Cmd+Shift+Space`) starts and stops dictation without moving focus. Or,
  with Earheart running, bind `earheart --toggle` to a system shortcut, mouse
  button, or foot pedal; `earheart --pause` pauses and resumes. Prefer a
  hands-free double-tap? See [docs/double-tap.md](docs/double-tap.md).
- **Speech-to-text with NVIDIA Parakeet** — Parakeet TDT 0.6B v3 (multilingual,
  25 languages, int8 by default; full precision optional) runs in-process via sherpa-onnx / ONNX Runtime, faster than
  realtime on CPU. Or use any OpenAI-compatible transcription API or the
  optional [`earheart-stt`](stt-server/) server.
- **Auto-paste, clipboard, or both** — paste straight into the focused app
  (with clipboard restore; on Linux it is skipped when the paste can't be
  confirmed, e.g. in a terminal or on Wayland, so the transcript stays), paste *and* keep the transcript on the clipboard,
  or clipboard-only if you prefer to paste yourself. Turn on **Deliver as one
  line** (Settings → Dictation) when you dictate into an agent in a terminal,
  where a pasted line break can send the prompt before you're done. It applies
  to everything Earheart pastes or copies (code blocks lose their line
  structure too); History keeps the transcript as it was.
- **Local history** — recent transcriptions stay in a local JSON file, so a
  mis-aimed paste never loses a dictation. Search it, delete single entries,
  or turn it off.
- **Usage stats** — Settings → Activity → Usage shows how many takes and words you've
  dictated, your speaking speed, a streak, the last 14 days and an estimate
  of the typing time saved (against a typing speed you set, 40 WPM by
  default). Counts only, never your words, on this computer only; turn it
  off or reset it there. See [docs/usage-stats.md](docs/usage-stats.md).
- **Formatting by destination.** Format a dictation by where it lands: exact
  website rules (macOS Safari/Chromium browsers), application rules, and a
  default, kept apart from the Verbatim/Clean/Polished slider. Unavailable
  context falls back to the default and never blocks dictation. See
  [docs/formatting-profiles.md](docs/formatting-profiles.md).
- **Kept recordings (optional)** — opt in to keep each dictation's audio,
  encrypted with your OS keychain, then play, seek, export or retranscribe it
  from History. Off by default; 30 days and 1 GB unless you change them.
- **Start on login (optional)** — have Earheart launch into the tray
  automatically when you sign in, so the hotkey is always ready. Off by
  default. Enable it in setup on Review or in Settings → System. Works on Windows, macOS and
  Linux.
- **Light, dark or system appearance** — choose under Settings → System →
  Appearance. The floating bar and app windows follow your OS by default.
  A dock at the Windows taskbar matches it and the Mac notch stays black.
  On Linux, following the OS depends on your
  desktop reporting its colour scheme.

## Install

### 1. Download the right file for your OS

Open the **[latest release page](https://github.com/earheart-hq/earheart/releases/latest)**
and choose an asset (`<version>` is the version number, such as `0.8.0`):

| System | Download |
| --- | --- |
| 🪟 Windows | `Earheart-Setup-<version>.exe` for the installer, or `Earheart-<version>.exe` to run a portable build. Windows on ARM (Snapdragon X) uses these x64 builds under built-in emulation; both engines work, but there is no separate ARM build yet. |
| 🍎 macOS | `Earheart-<version>-arm64.dmg` for Apple Silicon (M1/M2/M3/M4), macOS 13 Ventura or later. Intel Macs are no longer supported: the last release with an Intel build was [v0.33.9](https://github.com/earheart-hq/earheart/releases/tag/v0.33.9), and Intel installs keep working on it but get no further updates. Check the Apple menu → **About This Mac**: an Apple Silicon Mac lists a “Chip”, an Intel Mac a “Processor”. |
| 🐧 Linux | `Earheart-<version>.AppImage` for any distro, or `earheart_<version>_amd64.deb` for Debian/Ubuntu. |

### 2. Install it

| Your download | What to do |
| --- | --- |
| `Earheart-Setup-<version>.exe` | Double-click and follow the installer. |
| `Earheart-<version>.exe` (portable) | Just double-click to run — no install. |
| `Earheart-<version>-arm64.dmg` | Open it, then drag **Earheart** into **Applications**. |
| `Earheart-<version>.AppImage` | In a terminal: `chmod +x Earheart-*.AppImage`, then double-click or run it. |
| `earheart_<version>_amd64.deb` | `sudo apt install ./earheart_<version>_amd64.deb` |

> **macOS:** releases are signed with Earheart's Apple Developer ID and
> notarized by Apple, so the app opens on first launch like any other
> download. **Updating from a release before Developer ID signing?** macOS
> sees the newly signed app as a different app, so it asks once more for
> **Accessibility** and **Automation** (auto-paste). Earheart re-asks by
> itself on that first launch; see [macOS](#macos) if auto-paste still
> doesn't work.

That's it — the built-in engines need nothing else installed. The first-run
wizard offers the speech download and an optional cleanup model.

### Updates

Earheart checks GitHub releases for a new version once a week, shortly after
launch when a week has passed since the last check (toggle under Settings →
System → Updates), and shows a notification plus an **Update to vX.Y.Z** entry
in the tray menu when one is out. It tells you what you'd be getting: the prompt on the dictation bar lists the top changes (every
version between yours and the new one — Settings → System → Updates shows the
full list), and after it updates itself the bar says what changed. The prompt
appears under a dictation that has just finished, never mid-sentence, or on
its own shortly after launch:

<p align="center">
  <img src="docs/screenshots/overlay-update.png" width="500" alt="Earheart update prompt above a finished dictation, with Update now, Skip this version and Don't remind me" /><br/>
  <img src="docs/screenshots/overlay-update-solo.png" width="500" alt="Earheart update prompt shown on its own" />
</p>

One click downloads the release, verifies its checksum and reinstalls in place:

- **Windows (installed):** the new installer runs silently and the app
  relaunches. The portable exe can't update itself — the app opens the
  releases page instead.
- **macOS:** the app bundle is swapped and the quarantine attribute is
  stripped automatically, so the updated app opens without going through
  Privacy & Security again.
- **Linux (AppImage):** the AppImage file is replaced in place (same path, so
  launchers and autostart keep working) and the app relaunches. A `.deb`
  install opens the releases page instead (upgrading needs `sudo`).

### Advanced: a local STT server with `uv`

If you'd rather run the [Parakeet STT server](stt-server/) as a separate
process (e.g. to share it with other tools or use a GPU), start it yourself and
point Earheart's speech-to-text at its URL (default `http://127.0.0.1:8484/v1`)
in Settings → Models → Speech-to-text. Running it needs
[uv](https://docs.astral.sh/uv/getting-started/installation/) installed:

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh   # Linux / macOS
winget install astral-sh.uv                       # Windows
cd stt-server && uv run --extra cpu earheart-stt  # start the server
```

Or point Earheart at a hosted transcription service (OpenAI, Groq, …) —
Settings → Models → Speech-to-text lets you enter its URL and API key instead.

> **Upgrading from 0.4.x?** The in-process engines are new defaults; your
> existing configured STT/cleanup endpoints are preserved and keep working
> (migrated to the "remote" engine). The old "start a local STT server
> automatically" option has been removed — run the server yourself as above.

### Build from source

If there's no release for your platform (requires Node 22.12+):

```bash
git clone https://github.com/earheart-hq/earheart
cd earheart
npm ci
npm run dist     # installers for the current platform land in dist/
```

(Or run it unpackaged with `npm start`.)

## First run

<p align="center">
  <img src="docs/screenshots/wizard.png" width="560" alt="Earheart setup wizard" />
</p>

Choose a coding prompt, an email or a note in **Preview**. **Replay** shows
how Earheart turns speech into text in a silent, four-second demo. Select
**Show result** to skip to the cleaned text. The examples work without
microphone access or downloads. Switching examples leaves your settings alone.

In **Input**, choose a shortcut and a microphone. **Test mic** checks the level
without saving audio. Open **More input options** for automatic device selection,
double-tap activation, live text, recording sounds and quieter background audio.
**Download speech** starts the local speech model (Parakeet int8, about 670 MB)
while you continue setup.

In **Words**, compare the same sentence with **Off**, **Verbatim**, **Clean**
and **Polished**. Off keeps the raw transcript and skips the cleanup download.
Verbatim uses a model for punctuation. You can add a preferred spelling,
choose vocabulary packs and change the cleanup model. **Download cleanup**
queues the selected model behind speech. The default Granite 4.0 Micro adds
about 2.1 GB, or about 2.8 GB for both models.

**Output** can paste into the active app, paste and keep a copy, or put text
on the clipboard for you to paste. **Deliver as one line** removes line breaks,
including those in code and paragraphs. Earheart never adds a submit keystroke.

**Review** shows download progress and lets you edit your choices. History
and usage counts have separate switches. Both start on. Audio retention and
start on login start off. If **Keep recordings** is on in Settings → Activity,
enabling History also saves audio for future dictations. Review shows this
before you save. Once speech is ready, **Save & finish** returns to
the tray. Cleanup can finish in the background. Saving retries a failed
cleanup download unless you deferred it. You can dictate raw text in the meantime.

**Save & try it** opens **Practice**. Wait for **Ready** while Earheart
loads the speech model. Press your shortcut to start (twice in double-tap
mode). When the bar says **Listening**, read the example or say something
of your own for up to 30 seconds. Press the shortcut once to finish.
The bar shows transcription and any cleanup. If cleanup is still
downloading, you can practice with the raw transcript.

The transcript stays in this window. Practice leaves other apps, the clipboard,
History, saved recordings and usage counts untouched. To test real delivery,
finish setup, focus a text field and use your shortcut there.

**Feature guide** opens the matching page in Settings for each topic. You
can reopen setup from Settings → System. Existing providers and custom styles
are preserved. Configurations that send speech or text to a service skip
local practice and open the provider settings.

If you enable remote cleanup in Settings while setup shows it as **Off**,
or change the service or remote model while setup is open, the wizard asks
you to review the service in **Words** before saving with cleanup on. Leave
cleanup **Off** or choose a style to use that service for future dictations.

**Set up later** lets you save your choices or keep the previous settings.
**Download later** on Review defers the remaining transfers. Both stop only
downloads started by this wizard. If speech is missing, finish its download
in Settings → Models before dictating. On the next launch, Earheart retries
missing selected local models, speech first, resuming partial files when possible.

You can choose another built-in model later in Settings → Models — full-precision
Parakeet (≈ 2.5 GB), Fluid Speech Pro (≈ 801 MB), or Gemma 3 1B (≈ 0.8 GB), for example.
Built-in choices show both their resource tier (Small, Medium, or Large) and
original model name, including in the wizard and selected-model summary.
[Fluid Speech Pro by FluidVoice](https://huggingface.co/FluidVoice-Labs/fluid-speech-pro)
is available for speech-to-text in 25 European languages through its official
int8 ONNX export, running locally on CPU under CC BY 4.0. It uses verbatim
transcription; Earheart's separate cleanup step remains optional.
See the [STT model benchmark](docs/stt-models.md) for an English subset comparison,
observed CPU decoding times, and evaluation limitations.
Settings has no Save button: every change applies on its own (switches and
menus at once, typed text after a short pause or when you leave the field;
numbers, server addresses and API keys when you press Enter or leave the
field), and a line at the top of the window says *Saving…*, *Saved*, or what
didn't apply. A save that failed stays on that line with **Retry** until it
applies. Close it with the window's own close button. Pick a model that isn't
downloaded yet and Earheart keeps using the current one while the new one
downloads, with its progress and **Cancel** in the model row, then switches
to it. If the download fails or you cancel it, Settings says why and your
previous model stays in use. Cleanup model choices are also available under
Customize in the wizard.

Every launch after that goes straight to the tray — no window to dismiss — and
posts a short "ready, press *your hotkey*" notification. Click it to open
Settings, or ignore it and start dictating. Settings is always in the tray menu.
Earheart says "ready" only when it is: if the hotkey could not be registered
(another app holds it, or the desktop blocks global shortcuts), Settings opens
with the reason under the hotkey field; if the selected built-in speech model
isn't downloaded yet, the notification names it and opens Settings to download
it. Starting at sign-in stays silent when everything works, and posts the same
notification when something doesn't. Pressing the hotkey without the speech
model shows that notification instead of starting a recording that couldn't be
transcribed.

If a saved microphone is disconnected, dictation temporarily tries the system
default and shows a notice on the recording bar. This fallback applies only to
that dictation; it does not change the microphone saved in Settings.

<p align="center">
  <img src="docs/screenshots/overlay-microphone-fallback.png" width="500" alt="Earheart overlay listening with the notice: Saved mic missing — using system default" />
</p>

### Transcript cleanup

Cleanup is **on by default** and runs the built-in Granite 4.0 Micro model in-process: a
language model fixes punctuation and removes filler words and false starts,
with no network hop. You can disable it or pick another built-in model in
Settings → Models → Cleanup, and edit the prompt in Settings → Words → More
options → System prompt.

Prefer to run cleanup elsewhere? Any OpenAI-compatible chat endpoint works. A
fully local example with [Ollama](https://ollama.com):

```bash
ollama pull llama3.1:8b
```

Then in Settings → Models → Cleanup: base URL
`http://127.0.0.1:11434/v1`, model `llama3.1:8b`. For a hosted service
instead, use its base URL, API key and model name (e.g. OpenRouter, Groq,
OpenAI).

#### Cleanup appears unchanged

Compare **Copy original** and **Copy** in History and check whether the entry
says **cleaned**. A completed cleanup can leave already clean text unchanged.
If cleanup returns no usable text or reaches its output limit, Earheart
notifies you, delivers the original transcript and records that cleanup failed.
Those two aren't retried: the default style samples greedily, so the same
transcript would give the same reply. A crashed or timed-out engine, an
unreachable service, or an HTTP 408, 429 or 5xx is retried first: up to three
tries in all, two after a timeout. The overlay shows "Retrying (try 2 of 3)…"
while it does.

For an unexpected result, include the exact app version, operating system,
selected cleanup model (including GGUF filename/revision), cleanup style,
original and delivered text, and the relevant app log error. Reasoning controls
and the distinction between output limits and context are explained in
[Cleanup models](docs/cleanup-models.md#cleanup-failures-and-reasoning).

## Using Earheart

1. Put your cursor wherever you want text — an email, an editor, a chat box.
2. Press the hotkey (default `Ctrl/Cmd+Shift+Space`). A slim bar shows your
   status, live waveform and timer without taking focus. It appears at the
   Windows taskbar, at the Mac camera notch, or near the bottom of the screen.
3. Speak, then press the hotkey again (or the bar's ✓ key). Earheart
   transcribes, optionally cleans up, and pastes the result right where you
   were typing. The ✕ key discards the dictation — nothing is typed.

The waveform reacts to your voice without scrolling sideways. The center
bars rise as you speak and pulses travel out to both edges. Steady background
noise, like a fan, fades from the display as Earheart adjusts to the room.

### Docking the bar

Drag the bar to the top, bottom, left or right edge of any display and release
when the docking cue appears. It docks where you drop it along the edge, and
Earheart remembers the place. Drag it away to float it. This works on Windows,
macOS and Linux with X11. On Wayland the bar always floats, because apps can't
place their own windows there.

A docked bar sits next to the taskbar, menu bar, Dock or panel at that edge. If
a taskbar or panel is hidden, the bar stops just short of the edge so you can
still open it with the pointer. It leaves no gap on a display where another app
keeps its own bar at an edge, or on macOS, where the Dock opens without one.
The bar always floats while it shows an update.

**On Windows**, the bar docks above the center of the main display's bottom
taskbar. The latest three lines appear above the controls. Drag the bar away
to float it. If you've already moved it, Earheart keeps your saved position.

Until you move the bar, it floats if the taskbar is auto-hidden, on another
edge, or can't be detected. It always floats in Windows high contrast mode.

Earheart checks the taskbar's position and reads up to seven pixels along its
top edge to match the visible tint. This happens locally at startup and when
display or color settings change. No screenshot is saved. If the taskbar is
covered, the dock can use the Windows light or dark theme instead. At an edge
without a taskbar, the bar follows Earheart's own appearance setting.

<p align="center">
  <img src="docs/screenshots/overlay-taskbar-dark.png" width="426" alt="Earheart docked above a dark Windows taskbar with live text above the controls" />
  <img src="docs/screenshots/overlay-taskbar-light.png" width="426" alt="The same Earheart dock with a light taskbar tint" />
</p>

**On a MacBook with a notch**, make the built-in screen your main display.
The recording light and timer sit on either side of the camera. The waveform
sits beside **Listening…**, above the latest three lines of transcription.

If you’ve moved the bar before, Earheart keeps it at that spot. Drag the bar
up to the notch during dictation. When you see **Release to dock at the
notch**, let go. Once you’ve done this, the tip about dragging it there stays
hidden, even if you drag the bar away to float it again. Drop the bar beside
the notch instead and it docks below the menu bar.

<p align="center">
  <img src="docs/screenshots/overlay-notch.png" width="388" alt="Earheart at the Mac notch with the recording light and timer beside the camera, the waveform next to Listening and the transcript below" />
</p>

### Recording controls

The bar's pause key (or your pause hotkey) holds a take: the timer stops,
the waveform settles to a row of dots, and nothing is captured until you
resume.

<p align="center">
  <img src="docs/screenshots/overlay-paused.png" width="500" alt="Earheart overlay paused mid-dictation, with a resume key and the waveform at rest" />
</p>

The overlay never takes focus, so its keys have global hotkeys instead: the
record hotkey is ✓, and Settings → Dictation → Other hotkeys can bind an
optional **pause hotkey** and **discard hotkey** (both unset by default). The discard hotkey
does exactly what ✕ does — throws the take away while recording or
transcribing, only dismisses the bar once the paste is under way — and is
held only while a dictation is running, so the combination is free the rest of
the time. When set, ✕'s tooltip names it.

**Press Enter to stop and paste** (Settings → Dictation, off by default) makes
Enter finish the dictation like the record hotkey: it stops, transcribes,
cleans and delivers as usual. Enter is held globally only while the microphone
is capturing — never idle, before the mic is ready, or while paused — and is
consumed, so the app you are dictating into never sees it, and Earheart never
sends an Enter after pasting. Because the grab is global, Enter is also
swallowed in every other app during that window, including while you compose
text with an input method (IME). If the system refuses the grab (for example
Wayland) or Enter is already one of your hotkeys, it is left off with a note in
the log and the hotkey, overlay and tray still stop the take.

Earheart lives in your system tray. From the tray menu you can start a
dictation, open the transcription history, or change any choice you made in
the wizard:

<p align="center">
  <img src="docs/screenshots/settings.png" width="640" alt="Earheart settings window" />
</p>

A mis-aimed paste never loses your words: Settings → Activity → History
keeps recent transcriptions in a local file (you can turn this off).

Type in **Search transcriptions** to find an old prompt: every word you type
must appear in the entry (or in its transcript before cleanup), in any order,
ignoring case — `ÉCOLE` finds `école`, but accents still count, so `cafe` does
not find `café`. **Delete** on an entry removes just that one, for good; if the
file can't be changed (a backup or antivirus scan holding it), the entry stays
and the card says why. Deleting the entry also drops it from **Copy last
transcription** if it was the transcript held back there.

**Keep recordings** (off by default) also saves each dictation's audio with
its History entry, so you can **Play** it (with seeking), **Export…** it as a
WAV, or **Retranscribe** it with your current settings. A retranscription
never pastes anything and never replaces the original: it shows under it with
its own Copy button. Recordings are encrypted with a key held by your OS
keychain; where there is none (Linux without GNOME Keyring or KWallet) the
switch stays off and says why. They are deleted after 30 days, or oldest first
past 1 GB (both adjustable), and with their History entry or Clear history.
Turning it off keeps no new recordings; to remove the ones already kept, use
**Delete all recordings**. See [docs/retained-audio.md](docs/retained-audio.md) for the storage format,
encryption and recovery.

A failed transcription doesn't lose the recording either. When the speech
service times out or the model won't load, Earheart keeps that one recording in
memory for 10 minutes. You can fix the service or switch engines in Settings,
then choose **Retry transcription** on the overlay or **Retry failed
transcription** from the tray, or run `earheart --retry`. You don't have to say
it all again. **Discard** (or `earheart --discard`) lets it go. The recording is
never written to disk. Quit, Discard, or expiry releases it. A new complete,
nonempty dictation supersedes it after the delivery step; an empty or incomplete
take does not. If retrying fails at transcription again, the recording
is kept for another ten minutes. If a separate new dictation fails too, Earheart
keeps the longer recording.

To fix a technical name, choose **Correct…** on a history entry or **Correct last
transcription…** from the tray. You can also configure **Correct last transcript
hotkey** in Settings → Dictation → Other hotkeys (unbound by default), or bind
`earheart --correct-last` in your desktop's shortcut settings while Earheart is
running. Correction opens after dictation finishes, so it cannot steal a pending
paste's focus.

Select the mistaken words in the full transcript, press Tab, and type the exact
spelling. **Replace & remember** (Enter in the spelling field) changes only that
occurrence and adds the spelling to your dictionary; **Replace only** makes a
one-off correction. Tick **Always replace the selected words with this
spelling** before **Replace & remember** to also save the selected words as an
alias, so future dictations get the spelling wherever those exact words come
back, cleanup or not (see [Always replace](#always-replace)). Shift+Tab back to the transcript keeps your pending spelling.
Repeat for other terms, or edit the transcript directly.
**Undo replacement** reverses these replacements without removing words already
remembered. Direct typing starts a new replacement-undo history.
**Copy corrected prompt & close** (`Ctrl/Cmd+Enter`) copies the full draft. Back
in your coding agent, select the existing prompt before pasting if you want to
replace it. Earheart does not automatically resend or submit the corrected text.

The original history entry stays unchanged; the correction draft lasts until
you close the editor. Closing, quitting, or restarting to update with uncopied
changes asks whether to
keep editing or discard the draft. Escape in the spelling field cancels just
that pending spelling. If another transcript is requested while a correction is
open, Earheart keeps the active draft and explains how to finish it first.
Remembered words save immediately and can be edited or
removed in Settings → Words → Dictionary. New remembered spellings are limited
to 120 characters each, 256 unique entries and 8,192 total dictionary characters.
They guide the cleanup model rather than retraining speech recognition, and only
influence future dictations while cleanup is enabled. Exact duplicate spellings
are ignored; differently cased identifiers remain distinct.

![Correct a transcript and remember a spelling](docs/screenshots/correction.png)

A small [held-out text evaluation](docs/evaluations/vocabulary-corrections.json)
on the Qwen3 4B model, the default when it ran (Clean style, CPU, seed 17) measured:

| Measure | Empty dictionary | Six remembered spellings |
| --- | ---: | ---: |
| Exact spelling in 12 technical prompts | 3/12 | 11/12 |
| Dictionary terms incorrectly inserted in six unrelated prompts | 0/6 | 0/6 |
| Median cleanup time across 18 prompts | 5,183 ms | 5,839 ms |

These are synthetic text prompts on one AMD Ryzen 9 3900X, not a speech-recognition
accuracy claim or a guarantee for other models. No prompt tuning used these
cases. Reproduce with `node scripts/eval-vocabulary.mjs /path/to/model.gguf
/tmp/vocabulary.json`; use the catalog's Qwen3 4B Instruct 2507 Q4_K_M model.
The script uses the shipped cleanup prompt and scores the final postprocessed
text. A missing exact spelling remains possible even after remembering it.

### Commands

Press **Ctrl+Shift+K** (**Cmd+Shift+K** on macOS) for keyboard-searchable
Settings navigation, Copy/Correct last transcription, update checks, the
error log and recent saved dictations. Settings also offers **Commands…**
and **Ctrl/Cmd+K**; the tray keeps its existing controls and adds Commands.
Change or disable the global binding in Settings → Dictation → Other hotkeys,
or bind your
desktop to `earheart --palette`.

Use arrows and Enter to select, Tab to reach Close, and Escape to dismiss.
History searches saved and original text and opens the selected card in
Settings. Commands refuses to open during a take; pressing record or retry
while it is open only closes it. Focus your destination before pressing the
dictation key again. [Commands and focus behavior](docs/command-palette.md).

### Voice commands

Dictation never treats your words as instructions. When you *do* want to give
one, use the separate **voice command** mode (tray ▸ Voice command…, or the
optional hotkey in Settings → Dictation → Voice commands): say "make this friendlier" over a
selection, or "write a two-line thank-you note" with nothing selected, review
the result on the card, then **Replace selection** or **Copy**. It runs on your
Cleanup model by default; a remote service is used only if you name one. See
[docs/commands.md](docs/commands.md).

### Starter packs

Settings → Words → Dictionary offers **starter packs** so you don't have to
type every identifier: toggleable lists for Coding agents, JS / Web, Cloud /
Kubernetes and Python / Data (at most 40 terms each). Enabled packs are added
to the cleanup prompt *after* your own terms and are never copied into your
list, so switching one off removes exactly its words. The prompt carries at
most 400 terms in total; your own terms are never dropped, packs only fill
what room is left.

The cleanup directive still tells the model to never force a term in where the
speaker clearly said something else. `node scripts/eval-vocabulary.mjs
/path/to/model.gguf /tmp/vocabulary.json` now also runs a large-dictionary arm
(your list plus every pack) over the original prompts and six extra controls
that say pack words in an ordinary sense ("move the cursor…"); it exits non-zero
if any control gets a term forced in, and the report records SHA-256 hashes of
the model and of each arm's prompt so a rerun is comparable. It needs a local
cleanup model, so CI only tests the evaluation logic, and the result is a small
synthetic text check on one model, not a guarantee, and **the large-dictionary
arm has not been run yet**. Some pack words are also ordinary words ("Cursor",
"Claude", "Lambda", "Prettier"); packs are off by default for that reason, and
if one misfires, switch the pack off or use the dictionary directly. A dictionary
over the 256-term / 8,192-character limits is never truncated: Settings keeps
the last list that fit and says "Not applied — …" under the field.

### Always replace

Settings → Words → **Always replace** holds exact rules, one canonical
spelling per line, the misheard phrases before the arrow:

```
air heart, ear heart -> Earheart
cooper netties -> Kubernetes
```

Every delivered dictation goes through these rules after cleanup, or in place
of it when cleanup is off or fails. History keeps the original transcript; the
delivered text carries the replacement. The rules are deliberately narrow:

- **Whole words, any capitalization.** `Air Heart` matches; `fair heart`,
  `air hearted` and `airheart` don't. The spelling is written exactly as you
  typed it. Spaces inside a phrase match any run of spaces or line breaks.
- **One pass, no chains.** Replaced text is never scanned again, and where two
  phrases start at the same place the longer one wins.
- **Code stays as spoken.** Text in backticks, URLs and anything that looks
  like a path (`/`, `\`, `~`) is left alone.
- **One owner per phrase.** A phrase can map to one spelling only. A second
  owner, or a phrase that is itself another rule's spelling, isn't applied:
  Settings keeps the last good rules and says "Not applied — …" with the line
  number under the field.
- **Bounded.** Phrases and spellings are up to 120 characters on one line, with
  up to 256 phrases in total. No fuzzy or sound-alike matching; nothing is
  learned automatically.

Alias spellings also join the dictionary's guidance to the cleanup model.
They are stored as `cleanup.aliases` beside the dictionary, which older
versions ignore, so downgrading keeps every dictionary word.


When something goes wrong (a service can't be reached, cleanup fails and the
raw transcript is used, auto-paste fails and the text waits on the clipboard)
a notification says so; clicking it opens Settings, where the service, its key
and the paste options live.

If another app changes the clipboard in the moment between Earheart copying
your transcript and pasting it (another copy, or a clipboard manager), Earheart
pastes nothing rather than paste someone else's text, and leaves that newer
copy alone. **Copy last transcription** in the tray menu has your transcript,
even with History turned off (successfully clearing History clears it too).
The check runs just before the keystroke; the operating system's own paste can't
be made atomic, so a change in the last instant can still win. On Wayland the check is
skipped: there an app without focus can't reliably read the clipboard, and a
false alarm would stop every paste.

### Dictation length

**Max dictation length** (Settings → Dictation → More options) defaults to
10 minutes. In the last minute, the overlay says “Stopping soon…” and counts
down before Earheart stops and transcribes the recording. Earheart limits
the setting to 10–3600 seconds. A blank field keeps the saved value.

### Model memory

Open **Settings → Models → More options → App statistics** to check app
memory use and see which local models are loaded. For the cleanup model,
Earheart shows whether it uses RAM, GPU memory (VRAM), or both.
When the models are idle, select **Unload models** to free memory. Earheart
reloads them on the next dictation.

**Unload models after idle** frees memory automatically after 2 minutes
by default. Set it to 0 to keep models loaded. Earheart adjusts out-of-range
values to the nearest limit (0–240 minutes) and treats a blank field as 0.

## Using other services

Both speech-to-text and cleanup steps are also **modular,
OpenAI-compatible HTTP clients**, so you can choose where your voice goes:

- **Built-in (default)**: Parakeet + Granite run in-process — fully private,
  nothing to install.
- **Local server**: run the [Parakeet STT server](stt-server/) and an
  [Ollama](https://ollama.com)/llama.cpp model yourself.
- **Mix and match**: local STT with a hosted LLM for cleanup, or any other
  combination. Switching is just a base URL in Settings.

Anything that implements the OpenAI API shapes works out of the box:

| Component | Endpoint used | Examples |
| --- | --- | --- |
| Speech-to-text | `{base URL}/audio/transcriptions` | `earheart-stt` (local Parakeet), [speaches](https://github.com/speaches-ai/speaches), Groq (`https://api.groq.com/openai/v1`), OpenAI (`https://api.openai.com/v1`) |
| Cleanup | `{base URL}/chat/completions` | Ollama, llama.cpp server, LM Studio, vLLM, OpenRouter, OpenAI, … |

The reverse is also true: `earheart-stt` is a standalone OpenAI-compatible
transcription server, usable from any other dictation app that supports custom
endpoints (e.g. OpenWhispr) or from scripts via the OpenAI SDK. See
[stt-server/README.md](stt-server/README.md) for GPU use and other models.

### Advanced: add a model from Hugging Face

The built-in engines can also run a model that isn't in Earheart's list,
straight from a Hugging Face repo:

- **Speech-to-text** (Settings → Models → Speech-to-text): a sherpa-onnx transducer
  bundle (encoder, decoder, joiner + `tokens.txt`, e.g. the Parakeet TDT
  exports) or a sherpa-onnx Whisper export (encoder, decoder + `tokens.txt`,
  e.g. `csukuangfj/sherpa-onnx-whisper-turbo`). Other families, such as NeMo
  Canary, are refused.
- **Cleanup** (Settings → Models → Cleanup): a GGUF chat model, e.g.
  `unsloth/gemma-3-1b-it-GGUF`. Smaller models clean up faster.

Under **Add a model from Hugging Face** (a fold under each model list), paste the repo URL or `owner/model`
(**Browse Hugging Face** opens the hub pre-filtered to models that fit), click
**Find versions**, pick a quantization or precision, then **Add** and
**Download** (or just select it: Earheart downloads it, then switches to it). The download is pinned to the repo's commit at the time you
added it. **Remove** deletes the files and forgets the model.

**Checksums are weaker than for the built-in models.** Built-in models are
pinned to a commit and a SHA-256 Earheart ships with. A custom model's files are
verified against the SHA-256 Hugging Face publishes for files stored in Git LFS
(the model weights); files without one, such as a small `tokens.txt`, are
checked only for size. Each custom model's description in Settings says
whether it is checksum-verified, partially checksum-verified, or not
checksum-verified. Only add models from repos you trust.

## Platform notes

### Linux

- **Auto-paste** needs a keystroke tool: `xdotool` (X11) or `wtype`/`ydotool`
  (Wayland). Without one, Earheart falls back to clipboard-only and tells you.

  ```bash
  sudo apt install xdotool        # X11
  sudo apt install wtype          # wlroots Wayland (Sway, Hyprland, …)
  ```

- **Global hotkeys on Wayland**: Wayland doesn't let apps grab keys
  directly. On GNOME and KDE Plasma, Earheart's hotkeys go through the desktop's
  global-shortcuts portal instead. GNOME should ask once, the first time
  Earheart binds them, with a dialog listing the keys; approve it, and later
  launches re-bind silently. KDE binds without asking, and the keys show up in
  System Settings → Shortcuts. The portal finds Earheart by its
  `dev.cleanunicorn.earheart.desktop` entry, which the `.deb` installs
  (earlier releases used `earheart.desktop`, so GNOME may ask once more
  after you update). An AppImage has no entry of that name unless you
  install one, so the portal may refuse it. A
  refused bind can still look registered to Earheart, so if the hotkey does
  nothing, use the fallback. Desktops whose portal has no global shortcuts
  (Sway and other wlroots compositors) need the fallback too.

  The fallback: bind a system keyboard shortcut (GNOME Settings → Keyboard →
  Custom Shortcuts) to:

  ```bash
  earheart --toggle
  ```

  Earheart runs single-instance; with the app already running, a second
  invocation just toggles dictation in it. Use the full path to the binary if
  `earheart` isn't on your `PATH`, e.g.
  `~/Applications/Earheart-<version>.AppImage --toggle`. The same works for
  pause/resume with `earheart --pause`, for discarding the dictation in
  progress with `earheart --discard`, and for retrying a failed transcription
  with `earheart --retry`. With double-tap activation enabled, bind
  `earheart --tap` instead of `--toggle` (see [docs/double-tap.md](docs/double-tap.md)).
  `earheart --enter` presses Enter in the focused app, to send what was just
  pasted.

### macOS

- Releases are signed with Earheart's Apple Developer ID and notarized by
  Apple, so Gatekeeper opens a fresh download without an **Open Anyway** step.
- **Updating from an older self-signed release:** the signature changed, so
  macOS asks for Accessibility and Automation once more (see below), and
  Earheart re-asks by itself on that first launch. If an old copy you
  downloaded by hand still says *"Apple could not verify Earheart is free of
  malware"*, replace it with the current release, or clear the quarantine flag
  in a terminal:

  ```bash
  xattr -dr com.apple.quarantine /Applications/Earheart.app
  ```

- The first dictation asks for **Microphone** permission.
- Auto-paste simulates Cmd+V via System Events, which requires two
  permissions: **Accessibility** (System Settings → Privacy & Security →
  Accessibility → enable Earheart) and **Automation** (allow Earheart to
  control System Events when macOS asks on the first paste; later under
  Privacy & Security → Automation → Earheart → System Events). Releases are
  signed with the same Developer ID every time, so both permissions carry over
  across updates. Updating from an older unsigned (v0.31.5 or earlier) or
  self-signed (v0.32.0 until the switch to Developer ID) release asks once
  more, and Earheart re-asks by itself on that first launch. If auto-paste
  stops working, use Settings → Dictation → **Fix auto-paste permission**: it
  clears a stale entry, re-asks, and opens the pane for whichever permission
  is off. If Earheart is still listed as on under
  Accessibility, remove it with **−** and add it again.
  When a paste fails, the text stays on the clipboard. The overlay and a
  notification name the permission that blocked it, or say to paste with ⌘V
  when the cause is something else. What the paste tool reported is written to
  `~/Library/Logs/Earheart/earheart.log`.
- Clicking the overlay (Stop, Pause, Cancel, a drag) leaves the focus in the
  app you're dictating into, so the paste lands there. Should Earheart ever
  end up in front anyway, it hands the front back to the app you started in
  before pasting; if that app can't be brought back, nothing is typed and the
  text stays on the clipboard to paste with ⌘V. If you switched to another
  app yourself, the paste goes there.

### Windows

- No special permissions needed. Auto-paste uses PowerShell `SendKeys`.

## Privacy

- The built-in engines process audio and transcripts on your computer
  without sending them to a service.
- If you point speech-to-text at an HTTP service instead, audio is held in
  memory and sent only to the STT endpoint **you** configure (e.g. `127.0.0.1`
  for the optional local Parakeet server).
- Transcripts go to an external cleanup endpoint only if you switch cleanup to
  a remote service; the default built-in cleanup stays on your machine.
- History and settings live in local files in Electron's user data directory,
  readable only by your user account. Remote API keys in the settings file are
  encrypted with your OS's secure storage (macOS Keychain, Windows DPAPI, or
  the Linux Secret Service such as GNOME Keyring or KWallet). On Linux without
  a keyring they are saved unencrypted, and Settings says so under each API key
  field — set up a keyring and restart Earheart to encrypt them.
- For the [Stream Deck plugin](docs/stream-deck.md), Earheart keeps a small
  `status.json` in the same folder while it runs: whether it is recording,
  which built-in models are in memory and when they unload, and your usage
  counts (no counts when usage stats are off). It never holds audio, text or
  model names, and it is deleted when Earheart quits.
- A settings file damaged by a crash or a bad hand-edit is kept as
  `settings.json.corrupt-<timestamp>` next to the fresh one, so nothing is
  silently thrown away.
- Voice commands send your selected text and spoken instruction only to the
  writing model you chose: the built-in Cleanup model on your machine (the
  default) or a remote service you name for them. They are never saved to
  History or logged ([docs/commands.md](docs/commands.md)).
- Earheart requires no account and sends no usage telemetry or crash
  reports. The network requests Earheart's own code makes are:
  - **Hugging Face** — downloading the built-in models you choose (first run,
    or later in Settings), and, only when you add a custom model in Settings,
    reading that repository's file list from the Hugging Face API.
  - **GitHub Releases** — the update check (`latest*.yml` and
    `release-notes.json`) and, when you accept an update, the installer
    itself, verified against the feed's SHA-512. Automatic checks run at most
    once a week; turn them off in Settings → System →
    Updates (a manual **Check for updates** still works).
  - **Services you configure** — a remote speech-to-text, cleanup or voice
    command endpoint you set up in Settings. It receives audio or text only
    when that stage uses it, plus a short test request or a model-list request
    when you press the matching button in Settings.

  These go through your system's proxy settings and trusted certificates, so
  they work behind a corporate proxy or TLS-inspecting gateway. Chromium's
  spellchecker is off, so it never downloads dictionaries from Google.

## Star history

<!--
  These SVGs are generated by the "Star history" GitHub Action and live on the
  orphan `star-history` branch. They only appear once that workflow has run
  successfully (see .github/workflows/star-history.yml for the one-time PAT
  setup). Until then the images 404, which is expected.
-->
<a href="https://github.com/earheart-hq/earheart/stargazers">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/earheart-hq/earheart/star-history/assets/my-star-history/star-history-dark.svg" />
    <img alt="Star history chart for earheart-hq/earheart" src="https://raw.githubusercontent.com/earheart-hq/earheart/star-history/assets/my-star-history/star-history-light.svg" />
  </picture>
</a>

## Contributing

Bug reports, documentation fixes, and feedback from macOS, Windows, and Linux
users are welcome. Use the [issue forms](https://github.com/earheart-hq/earheart/issues/new/choose)
to report a bug or suggest an improvement.

Want to hack on Earheart? It's plain JavaScript with no bundler and only two
runtime dependencies (the native STT and cleanup engines). See
[CONTRIBUTING.md](CONTRIBUTING.md) for the development setup and how to build
installers, and [ARCHITECTURE.md](ARCHITECTURE.md) for how the processes,
windows and dictation pipeline fit together.

Our [code of conduct](CODE_OF_CONDUCT.md) covers participation in Earheart’s
project spaces.

## License

[Apache License 2.0](LICENSE)
