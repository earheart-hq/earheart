// Shared hotkey-capture machinery for the settings window and the setup
// wizard (both load this as a classic script before their page module). The
// OS whose key names apply is set once main reports it (setHotkeyPlatform);
// until then it reads as Linux, as the pages did before they loaded.

// How an accelerator reads on this computer ("Ctrl+Shift+Space", or
// "Cmd+Shift+Space" on macOS), from the table renderer/hotkey-names.js shares
// with main's notifications. Display only: settings keep the stored
// accelerator, and the capture fields show this form of it. Pages load
// hotkey-names.js first; under require() (unit tests) it is required here.
const hotkeyNames = typeof EarheartHotkeyNames !== "undefined" ? EarheartHotkeyNames : require("./hotkey-names");

// A process.platform value, from settings:get.
let hotkeyPlatform = "linux";
/** @param {string} platform */
function setHotkeyPlatform(platform) {
  hotkeyPlatform = platform;
}

/** @param {string} accelerator */
function displayHotkey(accelerator) {
  return hotkeyNames.formatHotkey(accelerator, hotkeyPlatform);
}

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta"]);

/** @type {Record<string, string>} */
const PRINTABLE_KEY_CODES = {
  NumpadEnter: "Enter",
  NumpadDecimal: "numdec",
  NumpadAdd: "numadd",
  NumpadSubtract: "numsub",
  NumpadMultiply: "nummult",
  NumpadDivide: "numdiv",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
};
for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") PRINTABLE_KEY_CODES[`Key${letter}`] = letter;
for (const digit of "0123456789") {
  PRINTABLE_KEY_CODES[`Digit${digit}`] = digit;
  PRINTABLE_KEY_CODES[`Numpad${digit}`] = `num${digit}`;
}

/**
 * @param {KeyboardEvent} event
 * @returns {string | null}
 */
function acceleratorFromEvent(event) {
  if (MODIFIER_KEYS.has(event.key)) return null;
  const parts = [];
  // On macOS, physical Ctrl must stay Ctrl — CommandOrControl would register Cmd.
  if (event.ctrlKey) parts.push(hotkeyPlatform === "darwin" ? "Control" : "CommandOrControl");
  if (event.metaKey) parts.push(hotkeyPlatform === "darwin" ? "Command" : "Super");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (parts.length === 0) return null; // require at least one modifier

  let key = event.key;
  if (key === "Dead") return null;
  if (event.code === "Space" || key === " ") key = "Space";
  else if (Object.hasOwn(PRINTABLE_KEY_CODES, event.code)) key = PRINTABLE_KEY_CODES[event.code];
  else if (event.code && (event.code.startsWith("Numpad") || event.code.startsWith("Digit"))) return null;
  else if (key.length === 1) return null;
  else if (key.startsWith("Arrow")) key = key.slice(5);
  parts.push(key);
  return parts.join("+");
}

// One capture wiring for a click-to-capture hotkey field: `apply` stores a
// captured accelerator, `restore` yields what blur should show.
//
// While capturing, main releases the global hotkeys (hotkeys:capture):
// otherwise the OS swallows a press of the current record hotkey — the
// field never sees it, and a dictation starts instead.
/**
 * @param {HTMLInputElement} input
 * @param {{ apply(accelerator: string): void, restore(): string }} handlers
 */
// biome-ignore lint/correctness/noUnusedVariables: a classic-script global the pages call
function wireHotkeyCapture(input, { apply, restore }) {
  function startCapture() {
    if (!input.classList.contains("capturing")) earheart.send("hotkeys:capture", true);
    input.classList.add("capturing");
    input.value = i18n.t("hotkey.pressKeys");
  }
  function endCapture() {
    if (input.classList.contains("capturing")) earheart.send("hotkeys:capture", false);
    input.classList.remove("capturing");
    input.value = displayHotkey(restore());
  }
  input.addEventListener("click", startCapture);
  input.addEventListener("blur", endCapture);
  input.addEventListener("keydown", (event) => {
    // Keyboard users can't click, so Enter/Space on the focused field arms
    // capture — matching what a mouse click does.
    if (!input.classList.contains("capturing")) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        startCapture();
      }
      return;
    }
    // Tab is never a hotkey and must keep working while capturing, or a
    // keyboard user is trapped in the field: let it move focus (the blur
    // handler ends capture and restores the value).
    if (event.key === "Tab") return;
    event.preventDefault();
    // Ending capture keeps focus in the field (blur() would strand a
    // keyboard user's Tab position at <body>); the blur listener still
    // handles click-away.
    if (event.key === "Escape") {
      // Leave capture without changing the binding.
      endCapture();
      return;
    }
    const accelerator = acceleratorFromEvent(event);
    if (accelerator) {
      apply(accelerator);
      endCapture();
    }
  });
}

// Only the pure mapping is exported for unit tests (transcript.js pattern);
// MODIFIER_KEYS stays private, and wireHotkeyCapture's consumers are the
// pages, through the globals this classic script defines, not require().
if (typeof module !== "undefined" && module.exports) {
  module.exports = { acceleratorFromEvent, displayHotkey, setHotkeyPlatform };
}
