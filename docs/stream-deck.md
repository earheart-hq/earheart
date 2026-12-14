# Stream Deck

The Earheart plugin for Elgato Stream Deck puts dictation on a key. The
**Record** key starts and stops dictation and changes its picture to show what
Earheart is doing:

| Key | Meaning |
| --- | --- |
| Coral heart | Ready |
| Red heart with a dot | Recording |
| Amber ring | Transcribing, cleaning up or pasting |
| Coral heart titled **Off** | Earheart isn't running. Pressing the key starts it. |

Each other action is one press of something Earheart already does:

| Action | Same as |
| --- | --- |
| **Record** | `earheart --toggle`: start, or stop and paste |
| **Record (hotkey)** | `earheart --tap`: a press of the record hotkey, so [double-tap activation](double-tap.md) applies when it's on. Shows the same pictures as Record. |
| **Pause** | `earheart --pause`: pause or resume the dictation in progress |
| **Discard** | `earheart --discard`: throw away the dictation in progress |
| **Retry** | `earheart --retry`: transcribe the last failed recording again |
| **Voice command** | `earheart --command`: [rewrite the selection by voice](commands.md) |
| **Correct last** | `earheart --correct-last`: fix a spelling in the last dictation |
| **Commands** | `earheart --palette`: open [Commands](command-palette.md) |
| **Enter** | `earheart --enter`: press Enter in the app you're working in, to send what was just pasted. Put it next to Record: stop, read the transcript, then press Enter without reaching for the keyboard. |

Two keys show live stats instead of running a command:

| Key | What it shows | Press |
| --- | --- | --- |
| **Models** | A ring around a countdown to when the built-in models unload to free memory (Settings → Models → *Unload models after idle (min)*). The ring drains as time runs out. Beside it, a tall bar for each model, full and glowing teal while it is in memory: **Speech** on the left, **Clean** (cleanup) on the right. In the ring, the Earheart heart turns red while you dictate, glows teal when the models are loaded with no countdown, and dims once they're unloaded; **∞** means they never unload, and **Cloud** (amber dashed) or **Off** marks a job done by a remote service or turned off. | Opens Settings → Activity |
| **Usage** | Four views: **Today** (words, speaking time and a bar for each of the last 7 days, with today in Chart Orange), **All time** (words, speaking time, takes), **Streak** (days in a row you've dictated, and your best), **Time saved** (against typing, at your typing speed from Settings → Activity). Dots at the top show which view you're on. | Tap for the next view; hold for half a second to open Settings → Activity |

The Usage key remembers its view — and you can also pick its view directly in
the key's settings panel — so you can put two Usage keys side by side, for
example Today and Streak. It shows **Stats off** when usage stats are turned
off in Settings → Activity.

If you give a live key your own image in the Stream Deck app, Stream Deck shows
that image instead, and the key no longer changes picture.

Every key carries the Earheart heart on the dark Mist surface: Record is the
coral full mark, and each other action's symbol sits inside a neutral Mist heart
outline so Record stands out at a glance.

A successful press of a key other than Record shows Stream Deck's check mark.
A key shows a warning triangle if Earheart wasn't found or couldn't be started.

## Requirements

- Stream Deck 7.1 or later, on macOS 13+ or Windows 10+ (Elgato's app runs
  only on those two).
- Earheart installed. The plugin finds it in the standard places:
  - macOS: `/Applications/Earheart.app` or `~/Applications/Earheart.app`
  - Windows: `%LOCALAPPDATA%\Programs\Earheart\Earheart.exe` (the installer's
    default), or `Earheart` under Program Files
- For the live keys (Record's picture, Models, Usage), an Earheart release
  newer than 0.61.0. Older versions still respond to every key, but they
  don't publish their state: Record stays a plain coral heart, and Models
  and Usage show a dim heart with **Update Earheart**.
- For the Enter key, an Earheart release newer than 0.67.0. An older one
  doesn't know `earheart --enter` and opens Settings instead.

If Earheart is somewhere else (a portable build, a custom install folder),
select any Earheart key in the Stream Deck app and enter the path under
**App path**. On macOS, the path to `Earheart.app` is enough. The path applies
to every Earheart key, and the panel shows which app it will use and whether
Earheart is running.

## Install

Until the plugin is in the Elgato Marketplace, build it from this repository:

```bash
npm install -g @elgato/cli@latest   # Elgato's plugin tool (needs Node 24+)
make streamdeck-pack                # writes dist/dev.cleanunicorn.earheart.streamDeckPlugin
```

Double-click the `.streamDeckPlugin` file to install it. Then drag the actions
from the **Earheart** category onto keys.

For development, `streamdeck link streamdeck/dev.cleanunicorn.earheart.sdPlugin`
installs the folder itself, so changes apply after `streamdeck restart
dev.cleanunicorn.earheart`.

## How it works

The plugin never talks to Earheart over the network, and Earheart opens no
port for it.

- **Presses** run the Earheart executable with the action's flag, exactly
  like a keyboard shortcut bound to `earheart --toggle`. Earheart runs as a
  single instance, so the new process hands the flag to the running app and
  exits. If Earheart isn't running, the press starts it. The flag doesn't act
  on that launch, so press again once it's up.
- **The live keys** read `status.json` in Earheart's data folder
  (`~/Library/Application Support/Earheart` on macOS, `%APPDATA%\Earheart` on
  Windows). Earheart rewrites it when something on it changes, and deletes it
  on quit. It holds:
  - whether dictation is ready, recording or working, and since when
  - Earheart's process id and version
  - for speech and cleanup, whether each runs built in or on a remote
    service (or is off) and whether the built-in model is in memory; when idle
    unloading will free them; the idle window
  - the counts Settings → Activity shows: takes, words and speaking time for
    today, each of the last 7 days and in total; your streak; words per minute;
    time saved. Left out when usage stats are off.

  It never holds audio, text or model names. If Earheart crashes, the plugin
  sees that its process is gone and shows **Off**. The countdown ticks on the
  key itself, so the file isn't rewritten every second.

The Enter key's keystroke comes from Earheart, through the same tool as its
auto-paste (System Events on macOS, SendKeys on Windows), so it needs no new
permission. It sends nothing while a dictation is still being transcribed or
pasted (press again once the text is in), and on macOS nothing while an
Earheart window is in front.

Pausing isn't shown on the key: the overlay handles pause on its own, and
the rest of the app doesn't track it.

## Linux

Elgato's Stream Deck app doesn't run on Linux. [OpenDeck](https://github.com/nekename/OpenDeck)
can run Stream Deck plugins there, but this plugin hasn't been tested with it.
On Linux the plugin looks for the `.deb` install (`/opt/Earheart/earheart`,
`/usr/bin/earheart`); an AppImage needs its path entered under **App path**.

## For contributors

| Path | What |
| --- | --- |
| `streamdeck/dev.cleanunicorn.earheart.sdPlugin/manifest.json` | Actions, icons, Stream Deck and Node versions |
| `…/bin/plugin.js` | Entry point: Stream Deck's WebSocket, registration |
| `…/bin/controller.js` | Events → presses and key pictures |
| `…/bin/actions.js` | Action ↔ CLI flag table |
| `…/bin/launch.js` | Finding and running the Earheart executable |
| `…/bin/status.js` | Reading and following `status.json` |
| `…/bin/render.js` | Drawing the Models and Usage keys (SVG) |
| `…/ui/` | The key's settings panel (App path) |
| `main/status-file.js` | The app side: writes `status.json` |
| `scripts/gen-streamdeck-icons.js` | Draws `…/imgs/` (`make streamdeck-icons`) |
| `scripts/streamdeck-smoke.js` | Runs the plugin against a stand-in Stream Deck (`make streamdeck-smoke`, in CI) |

The plugin has no npm dependencies: Node 24's built-in WebSocket client handles
the Stream Deck protocol. `test/streamdeck-plugin.test.js` checks the manifest
against the code and against the flags `main/main.js` handles.
