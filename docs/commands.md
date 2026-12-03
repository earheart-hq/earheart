# Voice commands

Issue #344. A separate, explicit mode for **writing or rewriting by voice**:
say what to do ("make this friendlier", "write a two-line thank-you note"),
review the result, then replace the selection or copy it.

Ordinary dictation is unchanged and never turns into a command. Its cleanup
prompt still says the transcript is dictated speech, never instructions, and
nothing you say in a normal dictation is run as one. A command only starts from
its own entry points:

- the **Voice command hotkey** (Settings → Dictation → Voice commands; unset by
  default)
- the tray item **Voice command…**
- `earheart --command` (bind it in your desktop settings where global hotkeys
  can't bind, such as a Wayland desktop without the shortcuts portal)

Agent tasks, MCP execution, a spoken "send" grammar and per-app presets are
out of scope: this mode only produces text.

## How a command runs

1. **Speak immediately.** The overlay starts the same recorder and
   speech-to-text as dictation as soon as the command starts. Press the hotkey
   again (or **Finish speaking**) to stop, even while the selection is being read.
2. **Capture alongside speech.** On Linux Earheart first reads the PRIMARY
   selection (the text you last selected) directly, with no keystroke and
   without touching the clipboard. Otherwise it sends Copy to the app that has
   the keyboard, reads the selection and puts your clipboard back exactly as it
   was, then identifies the window. **Copy is not sent to a window it
   recognises as a terminal, or can't identify** (see below). Waiting for hotkey release, copying and window checks never hold up
   recording. With nothing selected (or a selection it can't read), the command
   **drafts** from your spoken brief instead, and the card says why. If speech
   is transcribed first, the command waits for these checks before generating
   a result. If the app answers Copy only after Earheart stopped waiting, a
   clipboard change in the next half second is taken to be that late copy and
   undone, unless the pointer has moved. Earheart can't tell it from a copy you
   make yourself, so a copy made by keyboard alone in that half second is
   undone too.
3. **Transform.** The instruction and the selection go to the writing model:
   the Cleanup model on your computer by default, or a remote service you
   name. The prompt is its own ([`main/util/transform-turn.js`](../main/util/transform-turn.js));
   the cleanup prompt and its output budget are not involved.
4. **Review.** The card shows the selected text, what you said and the result.
   **Replace selection** pastes the result over the selection. **Copy** puts it
   on the clipboard. Nothing is pasted until you press a button.

The card never takes the keyboard (it is a non-focusable window), so the paste
lands in the app the selection came from.

## What can go wrong, and what happens

The spoken instruction is never pasted, and the selection is never replaced,
except by an explicit **Replace selection** of a complete result over an
unchanged target.

| Situation | Result |
| --- | --- |
| Nothing selected | Drafts from the brief; Replace pastes at the cursor, after re-checking at Apply time that nothing has been selected since |
| Selection exists but can't be read (secure field, copy timeout, app refuses), or the app can't be asked | Drafts from the brief, **Copy only**: Replace is never offered, so a draft can't overwrite it |
| A terminal (or an editor with a built-in terminal: VS Code, Cursor, JetBrains) has the keyboard on Linux or Windows, and there is no PRIMARY selection to read | No Copy is sent (Ctrl+C would stop the running program); drafts from the brief, **Copy only** |
| The focused window can't be identified on Linux or Windows (Wayland, probe failed), and there is no PRIMARY selection | No Copy is sent (it could be a terminal); drafts from the brief, **Copy only** |
| Hotkey keys still held when Copy would be sent | Capture refused ("release the hotkey's keys"), nothing is sent |
| macOS secure input active | Capture refused; nothing is read |
| Selection longer than 20,000 characters | Refused (never cut) |
| You cancel (the card at any stage, or the overlay while recording) | Everything stops; nothing is pasted; a late result is dropped |
| Speech not heard / speech service down | Card stays with your selection; **Speak again**. The take is not kept for a dictation retry |
| Model returns nothing, hits its length limit, or times out | Card keeps the selection and what you said; **Retry**; no Apply, no Copy of partial text |
| Focused window changed since capture | Replace is refused; Copy is offered |
| Selection in that window changed (re-read at Apply) | Replace is refused; Copy is offered |
| Window can't be identified (Wayland, probe failed) | Copy only |
| Paste tool fails or clipboard taken over | Result stays on the card; clipboard note shown |
| A new command starts | The previous one is cancelled; its card and late results are ignored (every action carries a command id) |

## Where the text goes

- **Local (default).** Selection and instruction stay on this computer. The
  local engine borrows the Cleanup model, so it must be downloaded (Settings →
  Models). A long selection grows the model's context up to its limit; beyond
  that the command fails before generating.
- **Remote (explicit).** Settings → Dictation → Voice commands → *A remote
  service I name here*. Your **selected text and what you say** are sent to
  that service, and only to it: there is no fallback to the Cleanup or
  Speech-to-text service. Requests use the same transport and plain-language
  errors as the other remote services. The API key is encrypted at rest like
  the others. The card says when a command used a remote service.
- **Speech.** What you say is transcribed by your Speech-to-text setting. If
  that is a remote service, the audio of your spoken instruction goes to it,
  exactly as in dictation.
- **Logs and History.** The selection, instruction and result are never
  logged, saved to History or counted in usage. Logs name only the stage and an
  error's own message.

## Platform capabilities

The commands depend on native keystrokes and window queries, which unit tests
and CI can't prove. This table is what the code does per OS, and what has been
verified.

| | Read the selection | Hotkey modifiers | Identify the window | Secure field | Replace selection |
| --- | --- | --- | --- | --- | --- |
| **macOS** | Cmd+C via System Events (needs Accessibility); also in terminals, where Cmd+C is copy, never an interrupt | waits for release (AppKit, ≤1.5 s) | frontmost **app** only | detected (`IsSecureEventInputEnabled`) | yes, with the selection re-read at Apply to catch a different window in the same app |
| **Windows** | Ctrl+C via SendKeys, not to a window recognised as a terminal: by window class (console windows, Windows Terminal, mintty, ConEmu, PuTTY) or process (cmd, PowerShell, VS Code, …); re-checked in the same script right before the keystroke | waits for release (`GetAsyncKeyState`, ≤1.5 s) | foreground window handle + process | **not detectable** | yes (not in terminals: Copy only) |
| **Linux X11** | PRIMARY selection first; else Ctrl+C via `xdotool` (`--clearmodifiers`), only to an identified window not recognised as a terminal (WM_CLASS via `xprop`, or the window's process name), and only if it still has the keyboard when the keystroke goes out | cleared by xdotool, plus a 250 ms wait | active window id (`xdotool`) | **not detectable** | yes |
| **Linux Wayland** | PRIMARY selection only, where the compositor offers primary-selection; no keystroke, since the window can't be identified | none needed | **no** | **not detectable** | **no** (Copy only) |

**Terminals.** Ctrl+C in a terminal is SIGINT: it would kill the agent or dev
server you are dictating to. Ctrl+Shift+C is not a safe substitute either:
xterm, urxvt and st pass it through as ^C, and browsers open DevTools on it.
So on Linux and Windows Earheart sends no copy keystroke to a window it
can't identify, or that it recognises as a terminal. Recognition is a
deny-list, not proof: known terminal names, Windows console window classes
(which catch a console whatever program it runs: WSL, Python, ssh…), and
names with a word like "term", "terminal", "console" or "…tty". A terminal
none of these match still gets Ctrl+C. The keystroke is sent only if the
window that was checked still has the keyboard at that moment (on Windows,
checked in the same script that sends it). On Linux that costs nothing:
every terminal puts a selection in PRIMARY, which Earheart reads directly. On
Windows a selection in a terminal can't be read; the command drafts from the
brief, Copy only. Apply's re-read of the selection takes the same path, so on
Linux it reads PRIMARY again and sends nothing.

**PRIMARY caveats (Linux).** PRIMARY is the text last selected *anywhere*, so a
selection in another window that is still held there is read as the
selection; the card always shows what was read. Electron copies Earheart's own
clipboard writes into PRIMARY; Earheart clears them again
(`forgetOwnPrimary` in `main/output/deliver.js`) so a transcript or your
restored clipboard is never mistaken for a selection.

Verification status for this change:

- Unit tests fake the tools and cover every decision above; `make command-smoke`
  drives the real card in Electron (no focus, text-only rendering, Apply/Copy
  rules, cancel, sender checks).
- **Not yet verified by hand on a real desktop:** the native Copy and paste
  paths on macOS, Windows, X11 and Wayland, that the card stays out of focus
  on each, and the macOS secure-input and modifier probes. Until each OS is
  checked, treat Replace as unproven there; Copy always works. The PR records
  which OSes were tried.

Password fields can't be detected outside macOS. Don't run a command with one
focused. The real safety nets are that Replace is always your click, and that
the card shows exactly what was read.

## Settings

Settings → Dictation → Voice commands: the hotkey, the writing model (this
computer, or a remote service with URL, key and model), and **Let me replace the
selection from the result card** (turn off for Copy only). The output length and
timeout live in `settings.json` under `commands` (`maxOutputTokens` 64–8192,
default 1024; `timeoutMs` 5–600 s, default 120 s).

## Code map

| Piece | File |
| --- | --- |
| State machine, stale-id and race rules | [`main/commands/session.js`](../main/commands/session.js) |
| Selection capture, clipboard restore | [`main/commands/selection.js`](../main/commands/selection.js) |
| Per-OS keystrokes, PRIMARY, window fingerprint | [`main/commands/platform.js`](../main/commands/platform.js) |
| Terminal detection, secure input (shared with dictation's paste) | [`main/util/focus-target.js`](../main/util/focus-target.js) |
| Role-checked IPC | [`main/commands/ipc.js`](../main/commands/ipc.js) |
| Wiring, hotkey, local/remote routing | [`main/commands/index.js`](../main/commands/index.js) |
| Prompt and budget | [`main/util/transform-turn.js`](../main/util/transform-turn.js) |
| Remote client | [`main/services/transform.js`](../main/services/transform.js) |
| In-process engine op | `transform` in [`main/engines/engine-worker.js`](../main/engines/engine-worker.js) |
| Command take in the pipeline | `startCommandRecording` in [`main/pipeline.js`](../main/pipeline.js) |
| Card | [`renderer/command.html`](../renderer/command.html) |
