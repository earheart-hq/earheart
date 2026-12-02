---
version: 1
slug: "renderer-settings-html"
primary_target: "renderer/settings.html"
related_targets: ["renderer/settings.css","renderer/settings.js","renderer/wizard.html","renderer/wizard.css","renderer/wizard.js","main/windows.js"]
---

# Surface brief: settings window (+ setup wizard)

**Scope:** the framed settings window (`renderer/settings.{html,css,js}`,
`renderer/settings/*.js`, window chrome in `main/windows.js`) and the first-run
wizard (`renderer/wizard.{html,css,js}`; wizard.css layers on settings.css and
shares its tokens, and the settings-contract test guards that coupling). The
2026-12 redesign restructures Settings only; the wizard keeps its own look.

**Visitor mode:** Operate. People open it now and then to fix one thing (a
hotkey clash, an endpoint, a model, updates) or right after the wizard. Finding
one setting fast, working by keyboard, and scanning easily matter more than
expression.

**Audience & job:** developers and power users configuring engines and
endpoints; motor/RSI users needing forgiving targets and no fiddly interactions.

**World:** The Quiet Transcription Bar (DESIGN.md), unchanged: Bar Ink ground,
Surface cards with hairline edges, teal primary/checked, section wayfinding
hues on glyphs only, consequence teal/amber on engine badges, coral only for
the hotkey Capture Exception.

**Constraints:** CSP forbids inline styles; `[hidden]` must win; keyboard-first
(roving-tabindex rail, visible focus rings); prefers-reduced-motion respected;
both appearance palettes; `--ink` stays in sync with INK_COLORS in windows.js;
the deep-link section names main sends (general, live, stt, cleanup, history,
usage, advanced) keep working.

## Direction contract

THESIS: Settings is six job pages, each leading with the controls people
actually come to change, with the rest folded below. It refuses the incumbent
arrangement: one endless scroll in which a system prompt weighs as much as the
hotkey, and changes wait behind a Save button.

OWN-WORLD: Bar Ink window; a Sidebar-tinted rail (search field on top,
hue-glyph entries); pages of grouped inset lists (Surface, hairline edge,
0.81rem radius) whose rows put the label and its Dim hint on the left and the
control on the right, divided by seams. Wide controls (option lists, textareas,
model trays) stack under their label. Teal for checked and primary states, mono
for accelerators and values. No footer: a quiet save line in the header says
Saving… / Saved / what failed.

STORY: The visitor knows from the rail where a job lives, or types in the
search field. They change a control, and it applies within a beat; the header
confirms it. A hotkey that fails to register keeps the old key and says why on
its row. A model that isn't downloaded starts downloading and switches when
it's ready. Invalid text keeps the last good value and is flagged inline.

FIRST VIEWPORT: Header 56px (icon, title, save line, Commands…). A 200px rail:
"Search settings" field, then Dictation, Microphone & sound, Models, Words,
Activity, System. The Dictation page: an 18px hue glyph plus a 16px title with
a one-line summary, then the essentials list (Global hotkey [mono field,
Reset], Activation [select], Where the text goes [three pictogram options],
Deliver as one line, Enter to stop, Live transcript). Below it come Other
hotkeys and Voice commands, then a closed "More options" fold.

FORM: Essentials First, the desktop OS settings pane played precisely: 3rd of
5 on the ordered list, dealt third of three. seed:b33325e40795f59a.
Signature move: the search field filters every page in place to the matching
rows. Results group under page titles, the rail shows match counts, and More
options folds open when they hold a match.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

## History

- 2026-07-31: moved off Tape Transport onto The Quiet Transcription Bar
  (single scroll + sticky index + footer Save).
- 2026-08-22: icon pass, then the wayfinding/consequence hue families.
- 2026-11-26/27: compact icon rail under 600px; 6px control radius.
- 2026-12-01: Essentials First redesign (this contract): job pages, live
  apply, search. Replaces the one-scrolling-page rule and footer Save.

**Unresolved:** none.
