---
name: Earheart
description: The quiet transcription bar. The live words are the interface, and coral speaks only for the voice.
colors:
  bar-ink: "#090b0c"
  surface: "#161b1d"
  sidebar: "#161b1d"
  menu-active: "#22292b"
  primary: "#077a70"
  primary-hover: "#087e75"
  primary-text: "#f0fdfa"
  focus: "#65b9b2"
  chart: "#ff6900"
  coral-voice: "#fb4d5c"
  text-primary: "#f9fbfb"
  text-status: "#d4dbdc"
  text-dim: "#9ca8ab"
  text-faint: "rgba(255, 255, 255, 0.28)"
  hairline-edge: "rgba(255, 255, 255, 0.1)"
  seam: "rgba(255, 255, 255, 0.08)"
  hover-wash: "rgba(255, 255, 255, 0.08)"
  wash-faint: "rgba(255, 255, 255, 0.04)"
  track: "rgba(255, 255, 255, 0.12)"
  tray: "rgba(0, 0, 0, 0.25)"
  scrim: "rgba(0, 0, 0, 0.5)"
  step-dot: "rgba(255, 255, 255, 0.35)"
  field: "#111719"
  field-edge: "#718287"
  delivered-green: "#34d399"
  failed-red: "#f87171"
  idle-gray: "#71717a"
  section-dictation: "#79a7e2"
  section-sound: "#9cae65"
  section-models: "#48b7c2"
  section-words: "#b49ce1"
  section-activity: "#d389ba"
  section-system: "#c49f4d"
  state-private: "#16bbbc"
  state-external: "#ea9941"
  # The light palette: the same roles under prefers-color-scheme: light.
  bar-ink-light: "#ffffff"
  surface-light: "#ffffff"
  sidebar-light: "#f9fbfb"
  menu-active-light: "#f1f3f3"
  primary-light: "#00786f"
  primary-hover-light: "#00655e"
  primary-text-light: "#f0fdfa"
  focus-light: "#00786f"
  chart-light: "#ca3500"
  coral-voice-light: "#d42a3c"
  text-primary-light: "#090b0c"
  text-status-light: "#39474a"
  text-dim-light: "#586a6e"
  text-faint-light: "rgba(0, 0, 0, 0.32)"
  hairline-edge-light: "#e3e7e8"
  seam-light: "#e3e7e8"
  hover-wash-light: "rgba(0, 0, 0, 0.06)"
  wash-faint-light: "rgba(0, 0, 0, 0.04)"
  track-light: "rgba(0, 0, 0, 0.1)"
  tray-light: "rgba(0, 0, 0, 0.05)"
  scrim-light: "rgba(0, 0, 0, 0.3)"
  step-dot-light: "rgba(0, 0, 0, 0.45)"
  field-light: "#f9fbfb"
  field-edge-light: "#758187"
  delivered-green-light: "#047857"
  failed-red-light: "#b91c1c"
  idle-gray-light: "#71717a"
  section-dictation-light: "#3e6596"
  section-sound-light: "#5d6b2b"
  section-models-light: "#14707a"
  section-words-light: "#6a578f"
  section-activity-light: "#854e73"
  section-system-light: "#7b5f1b"
  state-private-light: "#006869"
  state-external-light: "#994500"
typography:
  transcript:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "15px"
    fontWeight: 500
    lineHeight: 1.5
  window-title:
    fontFamily: "Outfit, system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "16px"
    fontWeight: 650
    letterSpacing: "-0.01em"
  group-title:
    fontFamily: "Outfit, system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "14.5px"
    fontWeight: 650
    letterSpacing: "-0.005em"
  settings-body:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.45
  card-title:
    fontFamily: "Outfit, system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "13px"
    fontWeight: 600
  label:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "13px"
    fontWeight: 550
  status-word:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "12.5px"
    fontWeight: 550
  summary:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "12.5px"
    fontWeight: 400
    lineHeight: 1.5
  hint:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.55
  caption:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "11.5px"
    fontWeight: 400
  mono-value:
    fontFamily: "ui-monospace, Cascadia Code, monospace"
    fontSize: "13px"
    fontWeight: 400
    letterSpacing: "0.02em"
  timer:
    fontFamily: "ui-monospace, Cascadia Code, monospace"
    fontSize: "12px"
    fontWeight: 400
    letterSpacing: "0.03em"
  mono-meta:
    fontFamily: "ui-monospace, Cascadia Code, monospace"
    fontSize: "11px"
    fontWeight: 400
    letterSpacing: "0.02em"
rounded:
  hairline: "2px"
  chip: "4px"
  control: "6px"
  icon: "9px"
  row: "10px"
  switch: "11px"
  card: "0.81rem"
  pill: "1.17rem"
  full: "999px"
  key: "50%"
spacing:
  hairline-gap: "4px"
  tight: "6px"
  gap: "8px"
  row-gap: "10px"
  inset: "12px"
  row-inset-y: "13px"
  text-inset: "16px"
  page-head: "20px"
  page-x: "28px"
  group: "32px"
components:
  key-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.text-dim}"
    rounded: "{rounded.key}"
    size: "32px"
  key-ghost-hover:
    backgroundColor: "{colors.hover-wash}"
    textColor: "{colors.text-primary}"
  key-done:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-text}"
    rounded: "{rounded.key}"
    size: "32px"
  key-done-hover:
    backgroundColor: "{colors.primary-hover}"
  key-done-disabled:
    backgroundColor: "transparent"
    textColor: "{colors.text-faint}"
  key-discard-hover:
    backgroundColor: "rgba(248, 113, 113, 0.12)"
    textColor: "{colors.failed-red}"
  pill-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-text}"
    rounded: "{rounded.pill}"
    height: "26px"
    padding: "0 11px"
  pill-quiet:
    backgroundColor: "transparent"
    textColor: "{colors.text-dim}"
    rounded: "{rounded.pill}"
    height: "26px"
    padding: "0 11px"
  update-panel:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.card}"
    padding: "10px 12px"
  rail:
    backgroundColor: "{colors.sidebar}"
    width: "200px"
  rail-compact:
    backgroundColor: "{colors.sidebar}"
    width: "56px"
  rail-entry:
    backgroundColor: "transparent"
    textColor: "{colors.text-dim}"
    rounded: "{rounded.control}"
    padding: "8px 10px"
  rail-entry-hover:
    backgroundColor: "{colors.wash-faint}"
    textColor: "{colors.text-primary}"
  rail-entry-active:
    backgroundColor: "{colors.menu-active}"
    textColor: "{colors.text-primary}"
  rail-search:
    backgroundColor: "{colors.field}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.control}"
    padding: "7px 10px 7px 30px"
  page-title:
    textColor: "{colors.text-primary}"
    typography: "{typography.window-title}"
  group-title:
    textColor: "{colors.text-primary}"
    typography: "{typography.group-title}"
  list-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.card}"
    padding: "0"
  list-row:
    backgroundColor: "transparent"
    textColor: "{colors.text-primary}"
    padding: "13px 16px"
  settings-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.card}"
    padding: "16px 18px"
  input:
    backgroundColor: "{colors.field}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.control}"
    padding: "9px 12px"
  button-standard:
    backgroundColor: "{colors.hover-wash}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.control}"
    padding: "8px 14px"
  button-standard-hover:
    backgroundColor: "rgba(255, 255, 255, 0.14)"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-text}"
    rounded: "{rounded.control}"
    padding: "9px 20px"
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.text-dim}"
    rounded: "{rounded.control}"
    padding: "8px 14px"
  button-ghost-hover:
    backgroundColor: "{colors.wash-faint}"
    textColor: "{colors.text-primary}"
  segmented:
    backgroundColor: "{colors.field}"
    rounded: "{rounded.control}"
    padding: "3px"
  segmented-chosen:
    backgroundColor: "rgba(255, 255, 255, 0.14)"
    textColor: "{colors.text-primary}"
  state-badge-private:
    textColor: "{colors.state-private}"
    rounded: "{rounded.full}"
    padding: "5px 12px 5px 10px"
  state-badge-external:
    textColor: "{colors.state-external}"
    rounded: "{rounded.full}"
    padding: "5px 12px 5px 10px"
  save-line:
    textColor: "{colors.text-dim}"
    typography: "{typography.hint}"
---

# Design System: Earheart

## Overview

**Creative North Star: "The Quiet Transcription Bar"**

Earheart is a clean, minimal dictation bar, played straight in the manner of
Wispr Flow and superwhisper and held to a craft standard. The live words are
the interface. The floating bar sits low on the screen with a transcript that
grows upward. At a Mac camera notch the words flow down from the controls. Every
key on the bar is a glyph people already know (pause, check, X), so nothing on
it needs a label, a legend or a manual.

The framed windows (Settings, the setup wizard, Commands, Voice command and
Correct transcript) extend the same materials: solid Bar Ink, Mist surfaces
with hairline edges, teal for the primary action and checked state, the system
UI face for text, Outfit for headings, and monoline Lucide glyphs. The base is
shadcn preset b2xar39I1o (Maia shapes, Mist surfaces, teal). Outfit loads
offline from `renderer/fonts/`. Settings is a desktop settings pane done
precisely: six job pages, one shown at a time, chosen from a hue-glyph rail
with a search field at the top. Each page leads with the controls people come
to change and folds the rest away. Changes apply as they are made.

Coral is the voice. It marks the capture dot, the waveform and the dictation
progress, and nothing else, apart from one sanctioned moment in the framed
windows. Settings adds two local colour families: six wayfinding hues that
name a page, and two consequence hues that say where an engine sends your
data. Green and red stay miniature. The hardware metaphor (tape, lamps,
labels under keys, eject) is retired and does not return.

**Key Characteristics:**
- Solid near-black surfaces; nothing translucent under text.
- One coral accent, reserved for the voice being heard or captured.
- Familiar glyphs in circular ghost keys, plus one teal Done key.
- Teal for the primary action and the checked state, with the focus colour for rings.
- Hairline edges, seams and soft washes instead of shadows.
- The transcript is the largest type in the system; chrome stays quiet around it.
- Settings: six pages, inset lists divided by seams, live apply and no Save button.

## Colors

The palette is near-black Mist neutrals with one teal action colour, one coral
voice, and small local hue families that each have one job.

### Appearance: two palettes, one grammar
Earheart ships a dark and a light palette. The Appearance setting on the
System page offers System (the default), Light or Dark. Main sets
`nativeTheme.themeSource` from it, and every page resolves
`prefers-color-scheme` on first paint and again live, with no reload.
- **Both palettes, one file.** `renderer/tokens.css` holds the dark `:root`
  and a `@media (prefers-color-scheme: light)` `:root` that sets every colour
  token the dark one sets. Type and radii are shared by both.
- **Washes are the foreground at an alpha.** `rgb(var(--fg-rgb) / a)` is white
  in dark and black in light at the same strength. Coral and red washes use
  `--accent-rgb` and `--err-rgb` the same way.
- **Every pair is measured.** Text holds at least 4.5:1 and UI components at
  least 3:1 in both palettes. `scripts/theme-contrast.js` computes this from
  the tokens on the pixels the CSS actually composites, and the contract test
  enforces it. The Electron overlay smoke test checks the countdown and
  status indicators against sampled taskbar fills on both sides of each
  luminance threshold.

### Primary
- **Mist Teal** (`primary`, hover `primary-hover`, foreground `primary-text`):
  the overlay's Done key, the overlay's primary pills, a checked switch or
  checkbox, the wizard's primary action, and the rare primary button in
  Settings ("Add snippet"). **Focus Teal** (`focus`) draws every focus outline
  and the inputs' focus edge and ring.
- **Coral Voice** (`coral-voice`, declared only as `--accent`): the dictation
  colour, taken from the waveform-heart in the app icon. On the overlay it
  marks the filled capture dot, the hollow warming and paused rings, the canvas
  waveform, the dictation progress fill, and the timer's last-minute countdown.
  The canvas reads `--accent` from the stylesheet, so it follows the palette.
  Outside the overlay it appears only under The Capture Exception.

### Secondary
- **Chart Orange** (`chart`): the Usage group's per-day bars on the Activity
  page, and nothing else.

### Tertiary
Two small, local hue families, both confined to the settings window.
- **Wayfinding hues**, one per page, each worn by that page's rail glyph and
  page-title glyph: **Dictation Blue** (`section-dictation`, mic),
  **Sound Lime** (`section-sound`, speaker), **Models Cyan**
  (`section-models`, chip), **Words Violet** (`section-words`, sparkle),
  **Activity Magenta** (`section-activity`, clock), **System Gold**
  (`section-system`, sliders). They share one OKLCH lightness and chroma
  (about L 0.72, C 0.10 in dark and L 0.50, C 0.09 in light), so no page
  outranks another. They are measured on Bar Ink and Surface in both palettes.
- **Consequence hues**: **Private Teal** (`state-private`) means the engine
  runs on this device and nothing leaves it. **External Amber**
  (`state-external`) means the engine sends audio (speech-to-text) or the
  transcript (Cleanup) to the configured endpoint. Each holds at least 4.5:1
  as text on its own 12% wash over a card.

### Neutral
- **Bar Ink** (`bar-ink`, `--ink`): the overlay and every framed window. Main
  paints it before load through `INK_COLORS` in `main/windows.js`, which must
  match `--ink`.
- **Surface** (`surface`): list cards, the snippet editor card, the confirm
  dialog and the overlay's update panel. **Sidebar** (`sidebar`): the settings
  rail. **Active Menu** (`menu-active`): the current rail entry and the
  selected Commands result.
- **Primary Text** (`text-primary`): settled transcript, titles, labels,
  values, white download fills, the slider knob, and chosen radio cores.
- **Status Text** (`text-status`): the overlay's one-word status.
- **Dim Text** (`text-dim`): hints, page summaries, rail labels at rest, the
  save line, placeholders, rail counts, the streaming raw tail and idle key
  glyphs. It holds at least 4.5:1 on Bar Ink.
- **Faint Text** (`text-faint`): disabled key glyphs and decorative markers only.
- **Hairline Edge** (`hairline-edge`): card, panel, dialog and segmented-track
  borders. **Seam** (`seam`): dividers between regions, such as the header's
  bottom edge, the rail's right edge, the seams between list rows, and the
  overlay's transcript/control divider.
- **Hover Wash** (`hover-wash`, `--wash`): standard button fill, ghost-key
  hover, the held pause key and the snippet row being edited. **Faint Wash**
  (`wash-faint`): quiet hovers on rail entries, option rows and ghost buttons.
- **Field** (`field`): input wells, a step below the ink. **Field Edge**
  (`field-edge`): input boundaries, switch tracks, radio rings and the slider
  track, chosen to clear 3:1.
- **Track** (`track`): empty progress tracks. **Tray** (`tray`): the inset
  model tray inside a row. **Scrim** (`scrim`): behind the confirm dialog.
  **Step Dot** (`step-dot`): the overlay grip.

### Status hues
- **Delivered Green** (`delivered-green`, `--ok`): the overlay's done dot and
  `.status.ok` text, including the header's "Saved".
- **Failed Red** (`failed-red`, `--err`): the overlay's error dot,
  `.status.err` text (the save line's failures and each "Not applied — …"
  note), and the Destructive Hover Exception.
- **Idle Gray** (`idle-gray`, `--idle`): the idle or nothing-heard dot.

### Named Rules
**The One Voice Rule.** Coral is spent only on the dictation itself: the capture dot, the waveform, the dictation progress fill and the last-minute countdown. When the app talks about itself, its download bars fill with Primary Text and its primary action is teal.

**The Capture Exception.** In the framed windows coral appears in exactly two places. The first is a hotkey field mid-capture (`.capturing`: coral border at 0.9 alpha so the edge holds 3:1 against its own wash and ring in both palettes, a coral wash at 0.07 and a 0-blur coral ring at 0.16), because the field is literally capturing a key press. The second is the wizard's mini-bar demo, which depicts the real bar. No third use exists.

**The Tiny Dot Rule.** Green and red stay miniature on the overlay (8px status
dots when floating, 10px at the notch) and in single lines of 12–13px status
text in framed windows (the header save line, a row's `.status`, a "Not
applied — …" note). The Destructive Hover Exception allows the overlay's
discard key and `button.danger` to take Failed Red text and a red wash on
hover. They stay gray at rest.

**The Wayfinding Hue Rule.** The six page hues live on the settings rail glyphs and the matching page-title glyphs, and nowhere else. Each hue stays fixed for its page through hover, active and search. "You are here" is shown by Active Menu and Primary Text on the label, never by the hue. Labels, cards, edges and controls stay neutral; the hue rides the glyph alone. A new page takes a new hue at the same OKLCH lightness and chroma, never a brighter one.

**The Consequence Color Rule.** Colour may name a consequence at the moment the user chooses it. The engine state badge is the only sanctioned case. It wears Private Teal or External Amber end to end (glyph, text, a 12% wash and a 38% edge, all mixed from one variable), because reading the colour is reading the answer. The choice controls themselves (the segmented control, radios and switches) keep the shared control colours, and the colour never travels alone: the glyph and the sentence say the same thing.

## Typography

**Body Font:** the system UI face (`system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`)
**Heading Font:** Outfit (variable, shipped offline), with the system UI face as fallback
**Mono Font:** ui-monospace (with "Cascadia Code", monospace), for machine values only

**Character:** invisible craftsmanship. The platform face reads as native on
every OS, and Outfit gives titles a soft geometric edge. Sizes stay small and
close together; weight and the gray steps carry the hierarchy. The transcript
is the largest type in the system, and window chrome never goes above 16px.

### Hierarchy
- **Transcript** (500, 15px, 1.5): the live words. Settled cleaned text is in
  Primary Text, and the still-streaming raw tail is in Dim Text.
- **Window Title** (Outfit 650, 16px, -0.01em): window h1s, wizard step h2s,
  and each settings page title.
- **Group Title** (Outfit 650, 14.5px, -0.005em): settings group headings, a
  step above the 13px row labels and still below the page title.
- **Settings Body** (400, 14px, 1.45): base text in Settings and the wizard.
  Running copy keeps a 62ch measure.
- **Card Title** (Outfit 600, 13px): the snippet editor card and the overlay
  update headline.
- **Label** (550, 13px): settings row labels, field labels and fold summaries.
  Button labels are 13px/500, and the primary button uses 600.
- **Status Word** uses weight 550 at 12.5px when floating and 14px at the notch.
- **Summary** (400, 12.5px, 1.5): the one-line page summary under a page
  title, in Dim Text.
- **Hint** (400, 12px, 1.55): row hints, group descriptions, the header
  tagline and save line, and the search result count, all in Dim Text.
- **Caption** uses weight 400 at 11.5px for the floating detail line and update
  note, and 12px for the detail line at the notch.
- **Mono Value** (400, 13px mono, 0.02em): hotkey accelerators, the prompt and
  dictionary textareas, and the version numeral (tabular figures).
- **Timer** (400, 12px mono, tabular figures, 0.03em): captured-audio time,
  which counts down (`−0:42`) in Coral Voice during the last minute. On a
  midtone taskbar, the countdown uses black or white with a coral underline.
  At the notch the timer uses weight 500 at 13px.
- **Mono Meta** (400, 11px mono, tabular figures, 0.02em): history
  timestamps and retranscription heads, and rail match counts (10px on the
  compact rail). Usage counts are mono too, at 12px per day and 15px/600 for
  the six figures.

### Named Rules
**The Pending Text Rule.** Streaming, not-yet-settled words render in Dim Text and brighten to Primary Text when cleanup settles them. The "pending" signal is done with colour alone: no italics, no spinners.

**The Machine Values Rule.** Monospace is for machine notation only: accelerators, timestamps, counts, the version numeral, the dictionary and prompt textareas, `code` and `kbd`. Prose is never mono. The hotkey fields' placeholders ("Click, then press…") render in the body face even though the field itself is mono.

## Layout

**The floating bar.** One slim card pinned to the bottom of a transparent
window with a 12px margin. From top to bottom it holds the grip, an optional
docking tip or update panel, the transcript and the 44px control row. The
transcript grows upward until the window reaches its height limit, then
scrolls to keep the newest words and controls visible. The row holds the
status dot and word, waveform (which fills the remaining width), timer, pause, Done, and
discard, with an extra 10px gap separating discard from Done. The transcript's
16px side padding lines its text up with the control row. Mid-flow overlays
are absolutely positioned, so they never change the card height. When the
transcript grows, the card eases its own height over 0.18s.

**The Windows taskbar.** A 406px card with two 10px shoulders meets the
center of the main display's bottom taskbar. It uses a solid fill sampled
from the visible taskbar tint. Text follows the contrast of that fill even
when the app appearance differs. During capture the 50px control row stays
fixed against the edge. Up to three lines of live words grow above it.
Delivery warnings wrap and take the space of the inactive Pause and Done
keys. Dragging away restores the floating bar. While dragging, a release cue
appears in the drop zone.

**The screen edges.** On Windows, macOS and Linux X11 the same card docks at
any edge of any display, next to a taskbar, menu bar, Dock or panel if one is
there. On Wayland it always floats. It stays horizontal. Its shoulders join the
edge it sits on, so at the left and right they are above and below the card.
At the top the live words grow down; elsewhere they grow up. The keys never
move during a take. An edge with a Windows taskbar uses its tint, or the
Windows light or dark color. Every other edge uses Bar Ink. When a taskbar or
Linux panel may be hidden, the dock stops a few pixels short of the edge so the
pointer can still open it.

**The Mac notch.** When the main display has a camera cutout, the bar extends
its black silhouette with curved shoulders and rounded lower corners. It keeps
the dark palette in either appearance. The status dot sits to the left of the
camera and the timer to the right. A 48px row beneath it lets the waveform
or progress track fill the gap between the status and the three keys. A
result can wrap into the space left by Pause and Done. The latest three
lines of transcript stay below the controls.

Dragging away restores the floating bar. When docking is available, a tip
below the floating handle explains the gesture and changes to a release cue
over the drop zone. The notch wins there over the top edge it is on. The first
successful manual drop retires the tip for that profile; the release cue
stays. Automatic docking leaves the tip available. Update prompts
always use the floating bar without a tip.

**The settings window** (772×780 by default, 560×480 minimum, framed, solid
Bar Ink) has three parts:

- **Header.** A 34px icon, the 16px title, a 12px tagline, the save line and a
  ghost "Commands…" button, with a seam below. There is no footer.
- **Rail.** 200px wide, Sidebar fill, seam on its right. A "Search settings"
  field sits at the top and stays put; below it, only the list of entries
  scrolls.
- **Page.** A scrolling `main` with padding `22px 28px 40px`, holding a
  column capped at 640px.

**One page at a time.** Settings has six job pages: Dictation, Microphone &
sound, Models, Words, Activity and System. Exactly one shows at a time; the
rail switches them. The rail is one tab stop with a roving tabindex, the arrow
keys move through it and switch pages as they go, and choosing an entry moves
focus to the page title. A page opens with its page head: an 18px hue glyph,
the 16px title 10px after it, and a one-line 12.5px summary indented 28px to
sit under the title text, with 20px below. Groups follow, 32px apart. A
group is a 14.5px title with an optional 12px description, then an inset list
card, then an optional foot line; a page's lead group (the essentials) may go
untitled. A page leads with the controls people come
to change. Its rarer controls wait in a closed "More options" fold at the end,
and individual rows can carry their own inline fold.

**Rows.** Every row is either inline or stacked. An inline row puts the label
and its Dim hint on the left and the control on the right, in a
`1fr auto` grid with a 20px gap. Selects and field+button controls are 240px
wide, and short numbers are 92px. A status line can run under both columns.
Wide controls (option lists, textareas, the model tray, the history list)
stack under their label with a 7px gap. Rows pad `13px 16px` and are divided
by seams.

**Search.** Typing in the rail's field filters every page in place. Rows,
groups and pages without a match step out. Every page that holds a match
shows, one after another and 34px apart, under its own page head. Folds that
hold a match open, and the "More options" summaries hide. Each rail entry
shows its match count in mono, and an entry with none drops to 0.45 opacity.
A 12px count line sits above the results, and a centred 13px Dim line stands
in when nothing matches.

**Compact width (below 600px).**
- The rail narrows to a 56px icon rail of 40×36px entries with 18px glyphs.
  The labels are visually hidden but stay as each button's name and tooltip.
  Counts ride on each icon as a 10px corner figure in Primary Text.
- The search field folds to its glyph and opens to 260px over the page when
  it takes focus or holds a query. While searching, the page leaves 52px clear
  at its top.
- The header drops its tagline and tightens to a 28px icon, `10px 16px`
  padding and a 10px gap. The page pads `18px 16px 32px`.
- Inline rows stack: label and hint first, then the control at full width
  9px below.

**The setup wizard** opens 700px wide and fits its height to the active step.
It allows 680px of space for short steps and grows for expanded controls,
messages and transcripts. The frame stays within the display's work area.
When space runs out, only the middle scrolls, using a standard-width
scrollbar. The six-step header and footer actions stay in reach. After
saving, the optional Practice step offers a feature guide and Finish setup.

**Commands** (620×600, 420×360 minimum) is a singleton window that opens only
while dictation is idle. A labelled combobox owns an active descendant in a
listbox. Results sit under 12px Dim group labels (Navigation, Actions,
History). The selected row takes Active Menu with a focus-coloured edge.
**Voice command** and **Correct transcript** are plain form windows on Bar
Ink, with Field wells, Field Edge buttons and a teal primary.

## Elevation & Depth

Flat by necessity and by conviction. The overlay window is transparent and
cannot take focus, and soft shadows band and halo on transparent windows, so
the bar casts nothing; the framed windows keep the same flatness by choice.
Depth comes from hairline edges, seams, foreground washes (0.04 to 0.14), and
a single step of solid layering: Field marks wells, Tray marks the inset model
tray, Surface fills cards, and Sidebar sets the rail apart. The confirm dialog
floats on a Scrim backdrop, not on a shadow.

### Shadow Vocabulary
- **Capture bloom** (`box-shadow: 0 0 6px rgb(var(--accent-rgb) / 0.45)`): the
  recording dot, so it reads as lit.
- **Focus ring** (`box-shadow: 0 0 0 3px color-mix(in srgb, var(--focus) 25%, transparent)`):
  a focused input, paired with a Focus border.
- **Capture ring** (`box-shadow: 0 0 0 3px rgb(var(--accent-rgb) / 0.16)`): a
  hotkey field mid-capture.
- **Chosen-segment ring** (`box-shadow: inset 0 0 0 1px var(--text)`): the
  chosen segment of the segmented control.
- **Keycap lip** (`box-shadow: 0 1px 0 rgb(var(--fg-rgb) / 0.16)`): the
  wizard demo's `kbd` keycaps, a 0-blur bottom edge under their 1px border.

### Named Rules
**The No Surface Shadow Rule.** No blurred drop shadow on any surface, card, key, pill or dialog, ever. The shadow vocabulary above is the complete list of sanctioned `box-shadow` uses, and none of them is elevation: the coral bloom is light coming from a tiny dot, and the rest are 0-blur rings or a 1px lip that hug their own border and cast nothing.

**The Solid Ground Rule.** Text never sits on translucency over the desktop. The bar is solid Bar Ink, framed windows are painted Bar Ink before load, and in-window washes are safe because solid ink sits beneath them.

## Shapes

The radius scale starts from Maia's `0.45rem`. Cards, panels and the confirm
dialog use `0.81rem`. Rows and insets inside a card (option rows, the model
tray, the prompt diff and the snippet preview) use `10px`, one step under the
card so the nesting reads. Every text-bearing control in the windows uses
`6px` (`--radius-control`): fields, selects, textareas, buttons, rail entries,
the search field, fold summaries and the segmented track, whose segments are
concentric at 3px. A pill's curve would either crowd text that runs to the
edge or force a padding wide enough to look adrift. Rounder shapes are kept
for places no text reaches a curved end: switch tracks (11px), icon-led status
chips such as the state badge (999px), the overlay's capsule pills and the
wizard's mini bar (`1.17rem`, `--radius-button`), and the 32px circular keys. Progress tracks and
the grip use 2px; checkboxes and `code` chips use 4px. Borders are 1px
hairlines. The fold chevron is drawn from two 1.5px hairline edges of a 6px
square, not a glyph.

## Components

### Keys (overlay circular icon buttons)
- **Character:** quiet glyphs people already know; state changes through
  colour and fill, never position.
- **Shape:** a 32px circle, with an invisible `::before` halo (inset -5px)
  that extends the hit area to about 42px.
- **Ghost (pause, discard):** transparent with a Dim glyph. On hover it takes
  Hover Wash and Primary Text, and it presses to `scale(0.92)`.
- **Done:** a teal fill with its paired foreground. During processing it stays
  in its slot with a faint glyph.
- **Discard:** a plain X, gray until hovered, when it takes the Destructive
  Hover Exception. It sits 10px further from Done, and its label follows the
  action: "Discard" before delivery and "Dismiss" after.
- **Pause:** latching (`aria-pressed`); while paused it holds Hover Wash and
  swaps to the play glyph.
- **Focus:** a 2px Focus outline at a 2px offset, the focus treatment used on
  every surface.
- **Named rule — The Keys Keep Their Slots Rule.** Keys keep their slots
  through processing. At the notch a final result takes the space of the
  disabled Pause and Done keys. Dismiss stays in place.

### Pills (overlay)
- 26px tall with `0 11px` padding, 12px text, and the `1.17rem` capsule
  radius. The primary pill is teal; the quiet pill is transparent with a Dim
  500 label and a wash on hover. Used by the update panel and the failed-take
  row (Retry transcription / Discard).

### Buttons (framed windows)
- **Shape:** 6px radius, `8px 14px` padding, 13px/500. Pressing scales to
  0.97. Disabled buttons drop to 0.6 opacity, except ghost buttons, which keep
  full opacity and take a Seam edge, because their labels are usually
  in-flight text ("Checking…") that must stay readable.
- **Standard:** a Hover Wash fill that brightens to a 0.14 wash on hover.
- **Ghost:** transparent, with a 1px foreground edge at 0.14 and a Dim
  label. On hover it takes Faint Wash and Primary Text. Used for the header's
  "Commands…" and row actions such as Reset.
- **Primary:** teal, weight 600, `9px 20px` padding. Settings has no Save
  button, so teal appears there only on a primary action inside a group (Add
  snippet). In the wizard it marks the primary action.
- **Danger:** gray at rest. On hover it takes Failed Red text, a red wash at
  0.12 and a red edge at 0.4.
- Commands, Voice command and Correct transcript use a plainer form-window
  button: a Field fill with a Field Edge border and a 6px radius, with the
  same teal primary.

### Settings rail (navigation)
- A 200px Sidebar column with a seam on its right. The search field sits on
  top: a Field well with a 14px magnifier glyph inset at the left, 13px text,
  and `7px 10px 7px 30px` padding.
- Each entry is a 6px-radius button: a 16px glyph in its page's wayfinding
  hue, then a 13px/500 Dim label, 9px apart, padded `8px 10px`, with 2px
  between entries. On hover the label brightens over Faint Wash. The active
  entry takes Active Menu and Primary Text, with no markers and no dots.
- While searching, each entry right-aligns an 11px mono count, and an entry
  with no matches fades to 0.45.
- Below 600px the rail becomes a 56px column of 40×36px icon buttons. The
  counts become corner figures, and the search field opens over the page.

### Page head
- The page title (`.legend`, an h2 with tabindex -1) is the page's glyph at
  18px in its hue, then the 16px/650 Outfit title. When the keyboard moves
  focus here it shows a 2px Focus ring at a 3px offset.
- Under it sits a one-line 12.5px Dim summary, indented 28px.

### Groups and inset lists
- **Group title:** 14.5px/650 Outfit in Primary Text, 9px above its card. A
  group head can put a small action on the right of the title.
- **Inset list card:** Surface fill, 1px Hairline Edge, `0.81rem` radius, no
  padding, and clipped. Rows run edge to edge with `13px 16px` padding, each
  carrying a 1px top Seam that tucks under the card's top edge, so the first
  visible row never shows a seam whichever rows are hidden.
- **Row:** label (13px/550) and hint (12px Dim, 3px below) on the left, the
  control on the right. Its status line (`.status`) runs underneath. Below
  600px the control drops under the label at full width.
- **Standalone card:** Surface, hairline, `0.81rem`, `16px 18px` padding with
  a 13px/600 card title. Used today only by the snippet editor.

### Folds
- **More options** (`details.more`) closes a page. **Inline folds**
  (`details.fold`) hang off a single row (custom model import, recording
  limits). Both use a 13px/550 Dim summary led by a hairline chevron: a 6px
  square drawn from two 1.5px `currentColor` edges, pointing right when closed
  and turning down when open over 0.15s. The summary brightens to Primary Text
  on hover and shows a 2px Focus ring for the keyboard.

### Save line and live apply
- Changes apply as they are made, and there is no Save button and no footer.
  A single 12px line in the header (max 340px, ellipsized, with the full text
  as a tooltip and announced politely) reports the last change: "Saving…",
  then "Saved" in Delivered Green, which clears after four seconds, or the
  failure in Failed Red. A partial apply reads "Saved, except …".
- An invalid list (Dictionary, Always replace) keeps its last good value. A
  Failed Red "Not applied — …" note appears under that field (`role="alert"`)
  until the text parses.
- A newly chosen built-in model that isn't downloaded yet starts downloading
  ("Downloading … — switches when it's done") and switches when it's ready. If
  the download fails, the line says so and the previous model stays in use.

### Inputs / Fields
- **Style:** a Field fill with a 1px Field Edge, 6px radius, `9px 12px`
  padding and 13px text. Placeholders and the self-drawn select caret are Dim.
- **Focus:** the border turns Focus, with the 3px focus ring at 25%.
- **Textareas** (prompt, dictionary): 13px mono, line height 1.55, vertical
  resize.
- **Hotkey fields:** read-only, mono, click to capture. On hover they hint
  that they can be changed (a Dim border and a foreground wash at 0.06). While
  capturing they wear The Capture Exception's coral border, wash and ring.

### Segmented control (engine choice)
- A Field track with a 6px radius, 3px padding and a Hairline Edge, holding
  segments with a concentric 3px radius. Real radios are stretched invisibly
  over each segment. The chosen segment takes a foreground wash at 0.14,
  Primary Text and a 1px inset Primary Text ring. Keyboard focus shows as a
  ring on the label.

### Engine state badge
- A 999px chip under the engine choice: a 14px glyph and one 12px sentence in
  Private Teal or External Amber, used end to end. The two states swap inside
  one `aria-live="polite"` slot. It is never green or red, and the colour
  never touches the control above it.

### Option rows (radios)
- 10px-radius rows with a transparent border, which take Faint Wash on hover.
  The chosen row takes a foreground wash at 0.07 and an edge at 0.22. The 16px
  radio is a Field Edge ring with a Primary Text core. On "Where the text
  goes", each option carries a distinct 16px pictogram that is Dim at rest and
  turns Primary Text on the chosen row.

### Switches, checkboxes, slider
- **Switch:** a 40×22px track with a Field Edge border and a Dim knob. When
  checked, the track and knob use the teal primary pair.
- **Checkbox (`.choice`):** a 16px box with a 4px radius and a Field Edge
  border, filled teal when checked.
- **Slider:** a 4px Field Edge track under a 16px Primary Text knob. The live
  readout above it is the bright 14px element.

### Icons
- Monoline Lucide SVG at 14–18px with `stroke="currentColor"` and a 1.8
  stroke (1.6 for option pictograms). The rail and page titles share each
  page's glyph. Icons are `aria-hidden`, and adjacent text supplies the name.
  An icon appears only where it aids recognition or names a consequence.

### Lists inside cards (Activity, Words)
- History entries and saved snippets are list rows (padding `12px 16px` and
  `11px 16px`) divided by seams. Each history entry clamps to three lines of
  13px text, with an 11px mono meta row (timestamp left, small 12px buttons
  right). A retranscription sits under its original, set apart by a seam.
  The snippet row being edited takes Hover Wash.
- **Model tray:** an inset inside a row, with a Tray fill, a 1px foreground
  edge at 0.07, a 10px radius and `12px 14px` padding. It holds the model
  note, its download bar and its buttons.
- **Usage:** six figures in a three-column grid (two columns below 600px).
  Each figure is a 12px Dim label over a 15px/600 mono value. Below it, 14
  days of 6px Track bars fill in Chart Orange, with a mono count beside each.

### Status dot and word (overlay)
- When floating or docked at an edge, the overlay pairs an 8px dot with a
  12.5px word. At the notch a 10px dot sits beside the camera and a 14px
  label below. Working states pulse the dot in Dim. Done, error and idle
  are steady green, red and gray.
- **Named rule — The Filled Dot Contract.** The filled, pulsing coral dot, the
  moving waveform and the running timer together mean "audio is being captured
  right now". Mic warm-up is a pulsing hollow coral ring, and paused is a
  steady hollow ring. Never show the filled dot before samples actually flow.
  With reduced motion, the warming ring uses a dotted border in an edge dock
  and dims to 55% elsewhere.

### Waveform (signature component)
- **Ripple · Pulses.** A fixed row of fully rounded 3px Coral Voice bars on a
  2px gap, centred in the strip. The bars never move sideways. The middle bars
  swell with the voice (an adaptive noise floor in dB follows the quietest
  moments, so room tone settles the row to round dots while speech spans full
  height), and every word or phrase burst sends a crest out to both edges,
  fading as it travels at 100px/s, like rings from a stone dropped in water.
  Silence settles the row to round dots, a dotted line. Bars stop 4px short of
  the strip's top and bottom. Both ends fade over 24px when floating and
  8px at the notch.
- A burst crest emits when the voice rises above the noise gate after a dip
  (at most one every 156ms) or at a 240ms cadence during sustained speech, and
  grows to the burst's peak over its first 120ms. The waveform always ripples
  while capturing, regardless of `prefers-reduced-motion`.
- Nothing is kept per take. On pause or stop the crests in flight finish, the
  glow falls, and the row comes to rest as dots; outside capture those dots dim
  to 0.25 opacity, and to 0.07 when the detail line needs the space. The
  notch puts the detail below the waveform, keeps paused dots at 0.6
  opacity and hides the waveform for progress and final results.
- **Named rule — The Whole Pixel Rule.** Bar width and gap are rounded to
  whole device pixels at every display scale, every bar sits on a whole
  device pixel, and the backing store is sized from the device-pixel content
  box. A fractional bar anti-aliases differently at each position, which is
  how identical bars came to look uneven at 125% and 150% scaling on Windows.
  Heights are the one fractional measure: each bar is centred on the
  midline, so its two caps anti-alias as mirror images and a height change
  reads as smooth rather than as 1px steps.

### Progress fills
- Overlay tracks are 3px Track with a 2px radius. Dictation progress fills in
  Coral Voice; the update download fills white.
- Download bars use Track with Primary Text fills. They are 6px high in
  Settings and 8px high in the wizard.
- All fills ease `width 0.15s linear`.

### Update panel (overlay) and banners (settings)
- The update panel is a Surface note inside the card (`0.81rem` radius,
  hairline edge, `10px 12px` padding). It lists up to three caption-size
  what's-new bullets with Faint markers, plus a Dim line counting the rest.
- The settings banner and the new-prompt offer use the same grammar on a
  foreground wash at 0.05, with `11px 14px` padding: the message on the left
  and a ghost button on the right.

### Wizard
- Preview, Input, Words, Output, Review and Practice have 5px progress
  segments. A tick marks a step the user has passed. Device checks and model
  readiness have their own text. Focus moves to the heading on each step.
- Preview shows the configured shortcut as mono keycaps and a miniature
  dictation bar. Replay shows the cleanup step and offers Show result.
  With reduced motion the waveform and full spoken sentence stay still
  while the timer advances. Each example carries through Words and Output
  without changing a preference.
- Name the download and remaining size on each consent button. Review
  distinguishes required speech from optional cleanup and offers practice
  as soon as speech is installed.
- Practice waits for the speech model to load before showing the shortcut.
  Keep the selected example visible. Use the saved shortcut to start and
  finish, with the overlay's live waveform, timer and processing states.
  Show optional cleanup progress separately and keep the result in the wizard.

### Motion
- The floating card fades in from `translateY(8px) scale(0.98)` over 0.2s.
  An edge dock slides in from its edge. The notch fades in place.
  Height changes ease over 0.18s.
- State changes: 0.12s ease for keys, buttons, rail entries, inputs and
  options; 0.16s for switches; 0.15s for the fold chevron. Presses take 0.08s.
- Dot pulses fade opacity from 1 to 0.45: 2s while recording, 1.2s while
  working, 1s while warming. During recording at either dock only the halo pulses.
  In an edge dock, the warming and working indicators pulse in size at full opacity.
- Under `prefers-reduced-motion`, the framed windows collapse transitions to
  0.01ms and run infinite animations once. On the overlay, the dot pulses stop
  and transitions collapse, while the waveform keeps rippling as live capture
  feedback.

## Do's and Don'ts

### Do:
- **Do** keep every surface under text solid. Framed windows and the floating bar use Bar Ink (#090b0c dark, #ffffff light). Keep `INK_COLORS` in `main/windows.js` in sync with these values. The Mac notch uses black. An edge dock follows the Windows taskbar tint, or uses Bar Ink at any other edge.
- **Do** reserve Coral Voice for the dictation itself (capture dot, waveform, dictation progress, countdown) and the two Capture Exception moments, and declare it only as `--accent` in `tokens.css`.
- **Do** use teal for the primary action and the checked state, Focus Teal for rings, and Chart Orange only for the Usage bars.
- **Do** show Settings as six job pages, one at a time, chosen from the rail. Each page opens with its page head, leads with the controls people come to change, and folds the rest into "More options".
- **Do** build settings groups as a 14.5px group title over an inset list card whose rows are divided by seams, with the label and hint on the left and the control on the right, stacking below 600px.
- **Do** apply changes as they are made and report them on the one header save line. Keep an invalid list's last good value and say "Not applied — …" under the field.
- **Do** keep search filtering rows in place across every page, with match counts on the rail.
- **Do** keep each wayfinding hue on its rail glyph and page-title glyph across all states.
- **Do** keep keys in their slots across all states: disable and fade, never remove or reflow.
- **Do** honour the Filled Dot Contract.
- **Do** extend hit areas invisibly (`::before` halos, radios stretched over their row) instead of enlarging painted controls.
- **Do** set machine values in mono and keep prose, including the hotkey placeholders, in the body face.

### Don't:
- **Don't** put a blurred drop shadow on any surface, key, pill or dialog. The only sanctioned `box-shadow` uses are the ones in the Shadow Vocabulary.
- **Don't** use green or red beyond miniature status signals, except the Destructive Hover Exception, which is red on hover only.
- **Don't** spend coral outside the voice and the two Capture Exception moments. A third coral use in a framed window is a defect, not a precedent.
- **Don't** add a third settings hue family, or bring the wayfinding or consequence hues to the overlay, the wizard or the other windows.
- **Don't** add a Save button or a commit footer to Settings.
- **Don't** write a colour literal outside `renderer/tokens.css`, add a token to one palette only, or animate the switch between palettes.
- **Don't** make chrome text larger than the transcript (15px) on the bar, or larger than the 16px window title in framed windows.
- **Don't** reintroduce the hardware metaphor: no tape reels, lamps, labels under keys or eject glyphs.
