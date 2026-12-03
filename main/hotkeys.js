// Global hotkey registration.
//
// Electron's globalShortcut grabs keys directly on Windows, macOS and
// Linux/X11. Wayland allows no direct grabs; there Electron (45+) binds
// through the org.freedesktop.portal.GlobalShortcuts portal, which knows the
// app by package.json's desktopName (dev.cleanunicorn.earheart.desktop, the
// reverse-DNS appId and the entry the .deb installs; GNOME 50 refuses binds
// for an id that isn't reverse-DNS). GNOME asks the user to approve the keys
// once per app id, so users of releases that used earheart.desktop are asked
// again once; KDE binds silently. A bind the portal refuses (no matching
// installed .desktop file, the prompt declined) can still report success here. Where the portal is missing or
// refuses (Sway, an AppImage with no installed entry), bind a system shortcut to
// `earheart --toggle` (and `earheart --pause`, `earheart --discard`) instead —
// the second instance forwards the action to the running app and exits (see
// main.js).
//
// How it is built: every hotkey is a slot in SLOTS. One canonical accelerator
// identity (acceleratorKey) decides every comparison — collisions, "did this
// slot change", which keys a swap must release first, Enter-to-stop. One
// primitive, transact(), moves a set of always-held slots to new keys: free
// keys are registered before the old ones are released, keys being exchanged
// are released first, and any failure restores the whole set. It carries the
// record/pause pair, the palette, and a correction key that moves onto a free
// key. applyAll runs the slots as ordered units (palette, correction, the
// pair, the discard probe); the two handoffs that cross units — a correction
// swap with a dictation slot, and a pair slot taking the old discard key —
// register their own key and, when it is refused, re-apply the earlier
// unit's previous keys through the same path (applyCorrection, vacateFailed).

const { globalShortcut } = require("electron");
const logger = require("./util/logger");
const { prettyHotkey, registrationHint } = require("./util/hotkey-label");
const { t } = require("./i18n");

/** @typedef {"record" | "pause" | "discard" | "correct" | "palette"} SlotId */
/** @typedef {"record" | "pause"} PairId */
/** @typedef {"record" | "pause" | "discard"} DictationId */
/** @typedef {"onRecord" | "onPause" | "onDiscard" | "onCorrect" | "onPalette"} CallbackKey */
/**
 * @typedef {{id: SlotId, label: string, setting: string, callback: CallbackKey,
 *   required?: boolean, whileLive?: boolean, optIn?: boolean}} Slot
 */
/**
 * What an apply asks for: each slot's accelerator and handler, keyed like
 * applyAll's argument. Internal steps pass partial requests along.
 * @typedef {{record?: string, pause?: string, discard?: string, correct?: string, palette?: string,
 *   command?: string, onRecord?: () => void, onPause?: () => void, onDiscard?: () => void,
 *   onCorrect?: () => void, onPalette?: () => void}} HotkeyRequest
 */
/** An always-held slot's binding. @typedef {{accelerator: string, onTrigger?: () => void}} HotkeyEntry */
/** `error`: what globalShortcut.register threw (Electron's parse error). @typedef {{ok: boolean, error?: Error}} Attempt */

/**
 * The hotkey slots, in the order results are reported.
 * - `label`: how messages name the slot: the suffix of its hotkey.slot.*
 *   locale key, resolved at call time in the UI language.
 * - `setting`: its settings.json key, and its key in toHotkeyResults.
 * - `callback`: the handler's key in applyAll's argument.
 * - `required`: record must stay bound; a cold start keeps it over pause.
 * - `whileLive`: held by the OS only while a dictation is live (armDiscard);
 *   otherwise the key is configured but left free for other apps.
 * - `optIn`: takes part in an apply only when the caller passes its
 *   accelerator or handler.
 */
/** @type {Slot[]} */
const SLOTS = [
  { id: "record", label: "record", setting: "hotkey", callback: "onRecord", required: true },
  { id: "pause", label: "pause", setting: "pauseHotkey", callback: "onPause" },
  { id: "discard", label: "discard", setting: "discardHotkey", callback: "onDiscard", whileLive: true },
  { id: "correct", label: "correct", setting: "correctHotkey", callback: "onCorrect", optIn: true },
  { id: "palette", label: "palette", setting: "paletteHotkey", callback: "onPalette", optIn: true },
];
const SLOT = Object.fromEntries(SLOTS.map((slot) => [slot.id, slot]));
// The dictation slots are the ones every apply carries; the pair, the
// always-held ones among them, move as one transaction.
const DICTATION = /** @type {DictationId[]} */ (SLOTS.filter((slot) => !slot.optIn).map((slot) => slot.id));
const PAIR = /** @type {PairId[]} */ (SLOTS.filter((slot) => !slot.optIn && !slot.whileLive).map((slot) => slot.id));
// The voice command hotkey is bound by main/commands, not here (it has its own
// suspension and status, and is applied after a save lands). It is named in
// messages like a slot, and the two sides check each other: applyAll refuses
// to move a slot onto the key it holds, and main/commands refuses a key a slot
// is saved with (commandHotkeyClash).
const COMMAND = { id: "command", label: "command" };

// A slot's name in messages ("the {slot} hotkey"), in the UI language.
/** @type {(id: string) => string} */
const slotName = (id) => t(`hotkey.slot.${(SLOT[id] || COMMAND).label}`);

// ---- accelerator identity

// Electron accepts several spellings of one key (modifier aliases, any order,
// any case: "Shift+CmdOrCtrl+Space" is "CommandOrControl+Shift+Space"). The
// OS sees one key, so every comparison must too — including against an idle
// discard key, which the OS cannot check because nothing holds it.
// Beyond the display table: Electron reads Command/Cmd as Super/Meta off
// macOS, where the table names them apart (checked against Electron's parser).
/** @type {Record<string, string>} */
const KEY_ALIASES = { return: "enter", esc: "escape", cmd: process.platform === "win32" ? "win" : "super" };

/**
 * The canonical identity of an accelerator on this platform ("" for none).
 * Modifier aliases map through the display table in renderer/hotkey-names.js,
 * so two spellings are equal exactly when they read the same to the user.
 * @param {string} [accelerator]
 * @returns {string}
 */
function acceleratorKey(accelerator) {
  if (typeof accelerator !== "string" || !accelerator) return "";
  return prettyHotkey(accelerator)
    .toLowerCase()
    .split("+")
    .map((part) => KEY_ALIASES[part] || part)
    .sort()
    .join("+");
}

/**
 * Whether two bound accelerators are the same key (never true for an empty one).
 * @param {string} [a]
 * @param {string} [b]
 * @returns {boolean}
 */
function sameAccelerator(a, b) {
  const key = acceleratorKey(a);
  return !!key && key === acceleratorKey(b);
}

/**
 * Whether a slot holding `a` asked for `b` is unchanged (two empties are equal).
 * @param {string} [a]
 * @param {string} [b]
 * @returns {boolean}
 */
function sameBinding(a, b) {
  return acceleratorKey(a) === acceleratorKey(b);
}

// ---- state

// Always-held slots ("record", "pause", "correct", "palette"), each holding at
// most one accelerator and the callback needed to restore it on rollback.
/** @type {Map<string, HotkeyEntry>} */
const registered = new Map();

// The discard slot (whileLive). Armed (registered with the OS) only while a
// dictation is live — a third global grab held all day would shadow some app's
// shortcut for nothing — so it is probed at Save, not held: `accelerator` is
// the configured binding, `armed` whether the OS currently holds it for us.
/** @type {{accelerator: string, onTrigger: (() => void) | null | undefined, armed: boolean, live: boolean}} */
const discard = { accelerator: "", onTrigger: null, armed: false, live: false };

// While Settings or the wizard captures a new combination, the global
// shortcuts must not hold the keys (see suspend).
let suspended = false;

/** @type {(id: string) => string} */
const accelerator = (id) => (SLOT[id].whileLive ? discard.accelerator : registered.get(id)?.accelerator || "");

// ---- results

/**
 * One slot's outcome, as Settings reads it. `accelerator` is added by
 * toHotkeyResults (and by the voice command hotkey's status); `warning` only
 * by the voice command hotkey's status (commandHotkeyNotice).
 *
 * @typedef {{ok: boolean, empty?: boolean, unbound?: boolean, cleared?: boolean, error?: string, accelerator?: string,
 *   warning?: string}} HotkeyResult
 */

/** @typedef {{record: HotkeyResult, pause: HotkeyResult}} PairResults */
/** @typedef {PairResults & {discard: HotkeyResult}} LiveResults */
/**
 * @typedef {{record: HotkeyResult, pause: HotkeyResult, discard: HotkeyResult,
 *   correct?: HotkeyResult, palette?: HotkeyResult}} AllResults
 */

/** @type {(key: string) => HotkeyResult} */
const ok = (key) => (key ? { ok: true } : { ok: true, empty: true });

/**
 * @param {string} key
 * @param {(() => void) | undefined} onTrigger
 * @returns {Attempt}
 */
function attemptRegister(key, onTrigger) {
  try {
    // Set: applyAll's one caller (main.js applyHotkeys) passes all five handlers.
    return globalShortcut.register(key, /** @type {() => void} */ (onTrigger)) ? { ok: true } : { ok: false };
  } catch (error) {
    return /** @type {Attempt} */ ({ ok: false, error });
  }
}

/**
 * @param {string} key
 * @param {Attempt} attempt
 * @returns {string}
 */
function registrationFailure(key, attempt) {
  // `detail` is Electron's own accelerator parse error: local, short, clipped.
  return attempt.error
    ? t("hotkey.invalid", { key: prettyHotkey(key), detail: String(attempt.error.message).slice(0, 120) })
    : t("hotkey.registerFailed", { key: prettyHotkey(key), hint: registrationHint() });
}

/**
 * @param {string} id
 * @param {string} key
 * @returns {string}
 */
function usedBy(id, key) {
  return t("hotkey.usedBy", { key: prettyHotkey(key), slot: slotName(id) });
}

/**
 * @param {string} id
 * @returns {string}
 */
function notChanged(id) {
  return t("hotkey.notChanged", { slot: slotName(id) });
}

/**
 * @param {string} error
 * @param {string} sentence
 * @returns {string}
 */
function withSentence(error, sentence) {
  return `${error}${/[.!?]$/.test(error) ? " " : ". "}${sentence}`;
}

// A rollback could not take a slot's previous key back: say so, and log it.
// `saved`: the slot's saved key (not only an attempted one) is what is lost.
/**
 * @param {string} id
 * @param {string} key
 * @param {Attempt | null} attempt
 * @param {{saved?: boolean}} [options]
 * @returns {string}
 */
function lostOnRollback(id, key, attempt, { saved = false } = {}) {
  const pretty = prettyHotkey(key);
  const restore = attempt?.error
    ? t("hotkey.restoreFailedDetail", { key: pretty, detail: String(attempt.error.message).slice(0, 120) })
    : t("hotkey.restoreFailed", { key: pretty });
  const message = `${restore} ${t(saved ? "hotkey.savedNowUnbound" : "hotkey.nowUnbound", { slot: slotName(id) })}`;
  logger.warn(message);
  return message;
}

// ---- the registrar

/**
 * Move a set of always-held slots to new keys as one transaction.
 *
 * Free replacements are registered before their old shortcuts are released,
 * preserving the previous binding if Electron rejects the new one (#132). A
 * swap is the exception: keys being exchanged within the set are released
 * first. If any registration fails, everything this call registered is
 * released and every released key is taken back; a key that cannot be taken
 * back leaves its slot `unbound` and says so. A slot asking for its own key in
 * another spelling is unchanged.
 *
 * Collisions are the caller's: the targets must already be distinct.
 *
 * @param {string[]} ids slot ids, in registration order
 * @param {Record<string, HotkeyEntry>} target
 * @returns {Record<string, HotkeyResult>}
 */
function transact(ids, target) {
  const previous = new Map(ids.map((id) => [id, registered.get(id)]));
  const changed = ids.filter((id) => !sameBinding(previous.get(id)?.accelerator, target[id].accelerator));
  const results = Object.fromEntries(ids.map((id) => [id, ok(target[id].accelerator)]));
  const held = ids.map((id) => previous.get(id)?.accelerator).filter(Boolean);
  /** @param {string} key */
  const isHeld = (key) => held.some((heldKey) => sameAccelerator(heldKey, key));
  const nonEmpty = changed.filter((id) => target[id].accelerator);
  const free = nonEmpty.filter((id) => !isHeld(target[id].accelerator));
  const crossed = nonEmpty.filter((id) => isHeld(target[id].accelerator));
  /** @type {string[]} */
  const added = [];
  /** @type {[string, HotkeyEntry][]} */
  const released = [];

  /**
   * @param {string} id
   * @returns {string | null} the failure message, or null once registered
   */
  function tryRegister(id) {
    const { accelerator: key, onTrigger } = target[id];
    const attempt = attemptRegister(key, onTrigger);
    if (!attempt.ok) return registrationFailure(key, attempt);
    added.push(id);
    return null;
  }

  /**
   * @param {string} failed
   * @param {string} failure
   * @returns {Record<string, HotkeyResult>}
   */
  function rollBack(failed, failure) {
    // Older versions could persist a rejected pair. On a cold start, keep the
    // required slot if it alone registered, so dictation still has its
    // shortcut while Settings asks for a different one for the other.
    const required = ids.find((id) => SLOT[id].required);
    const coldStart = ids.every((id) => !previous.get(id));
    if (coldStart && required && failed !== required && added.length === 1 && added[0] === required) {
      registered.set(required, target[required]);
      results[failed] = { ok: false, error: failure };
      return results;
    }
    for (const id of added) globalShortcut.unregister(target[id].accelerator);
    for (const id of changed) {
      results[id] = id === failed ? { ok: false, error: failure } : { ok: false, error: notChanged(failed) };
    }
    for (const [id, entry] of released) {
      const attempt = attemptRegister(entry.accelerator, entry.onTrigger);
      if (attempt.ok) {
        registered.set(id, entry);
        continue;
      }
      registered.delete(id);
      const lost = lostOnRollback(id, entry.accelerator, attempt);
      // `unbound`: this result is about the slot itself — its saved hotkey
      // is gone — not only about the accelerator that was attempted.
      // The failure that made it roll back, said as a fact rather than as
      // "Not changed": this slot did change, it lost its key.
      const prior = id === failed ? failure : t("hotkey.slotFailed", { slot: slotName(failed) });
      results[id] = { ok: false, unbound: true, error: withSentence(prior, lost) };
    }
    return results;
  }

  for (const id of free) {
    const failure = tryRegister(id);
    if (failure) return rollBack(id, failure);
  }

  // Only crossed targets require an early release (including a direct swap).
  for (const id of ids) {
    const entry = previous.get(id);
    if (entry && crossed.some((other) => sameAccelerator(target[other].accelerator, entry.accelerator))) {
      globalShortcut.unregister(entry.accelerator);
      released.push([id, entry]);
    }
  }
  for (const id of crossed) {
    const failure = tryRegister(id);
    if (failure) return rollBack(id, failure);
  }

  const releasedIds = new Set(released.map(([id]) => id));
  for (const id of changed) {
    const entry = previous.get(id);
    if (entry && !releasedIds.has(id)) globalShortcut.unregister(entry.accelerator);
    if (target[id].accelerator) registered.set(id, target[id]);
    else registered.delete(id);
  }
  return results;
}

/**
 * Apply the record and pause hotkeys as one transaction (see transact).
 *
 * The final pair must differ. A clash is charged to the slot that changed
 * into it; when both changed, both keep their bindings. On a cold start (a
 * hand-edited or older settings file) record is registered alone and pause
 * reports the clash.
 *
 * @param {HotkeyRequest} next
 * @returns {PairResults}
 */
function applyPair(next) {
  const target = Object.fromEntries(
    PAIR.map((id) => [id, { accelerator: next[id] || "", onTrigger: next[SLOT[id].callback] }])
  );
  // Validate the requested final pair, rather than comparing one requested
  // slot with the other slot's current registration (which rejects swaps).
  if (!sameAccelerator(target.record.accelerator, target.pause.accelerator))
    return /** @type {PairResults} */ (transact(PAIR, target));

  if (PAIR.every((id) => !registered.get(id))) {
    const recordOnly = applyPair({ ...next, pause: "" });
    return {
      record: recordOnly.record,
      pause: {
        ok: false,
        error: recordOnly.record.ok ? usedBy("record", target.pause.accelerator) : notChanged("record"),
      },
    };
  }
  const results = /** @type {PairResults} */ (Object.fromEntries(PAIR.map((id) => [id, ok(target[id].accelerator)])));
  for (const id of PAIR) {
    if (sameBinding(accelerator(id), target[id].accelerator)) continue;
    results[id] = { ok: false, error: usedBy(id === "record" ? "pause" : "record", target[id].accelerator) };
  }
  return results;
}

// Take a new discard binding, or keep the old one and say why not. A changed
// accelerator is registered once on the spot (a probe), so a combination
// Electron rejects or another app holds fails at Save instead of silently
// mid-dictation; unless a dictation is live it is released straight away.
/**
 * @param {string} key
 * @param {(() => void) | undefined} onTrigger
 * @returns {HotkeyResult}
 */
function setDiscard(key, onTrigger) {
  discard.onTrigger = onTrigger;
  if (sameBinding(key, discard.accelerator)) return ok(key);
  if (!key) {
    if (discard.armed) globalShortcut.unregister(discard.accelerator);
    discard.armed = false;
    discard.accelerator = "";
    return { ok: true, empty: true };
  }
  const attempt = attemptRegister(key, () => discard.onTrigger?.());
  if (!attempt.ok) return { ok: false, error: registrationFailure(key, attempt) };
  if (discard.armed) globalShortcut.unregister(discard.accelerator);
  discard.accelerator = key;
  // Keep the new binding held whenever a dictation is live — including one
  // whose old binding failed to arm — not only when the old one was held.
  discard.armed = discard.live && !suspended;
  if (!discard.armed) globalShortcut.unregister(key);
  return { ok: true };
}

/**
 * Apply every hotkey slot (see SLOTS): record, pause, discard, and — when
 * passed — correction and palette. Each result says whether its slot now
 * holds the requested key, and if not, why; a slot that did not move keeps
 * its previous binding.
 *
 * All keys must differ. A clash is charged to the slot that changed into it,
 * and the other keeps working; when both (or neither) changed, the later slot
 * in SLOTS yields. Record and pause are peers instead (see applyPair), and
 * the palette never hands its key over, even while moving off it (see
 * applyPalette).
 *
 * The slots move as units, in this order: palette (never part of a handoff),
 * correction when its new key is unclaimed, the record/pause pair, the
 * discard probe, and correction when it takes a key a dictation slot is
 * leaving. A unit that fails after an earlier one moved onto its old key
 * re-applies the earlier unit's previous keys (vacateFailed, and the
 * correction swap's rollback).
 *
 * `command` is the key the voice command hotkey holds (see COMMAND): no slot
 * may move onto it, and one that asks to is charged with the clash.
 *
 * @param {{record?: string, pause?: string, discard?: string, correct?: string, palette?: string,
 *   command?: string, onRecord: () => void, onPause: () => void, onDiscard: () => void,
 *   onCorrect?: () => void, onPalette?: () => void}} next
 * @returns {{record: HotkeyResult, pause: HotkeyResult, discard: HotkeyResult, correct?: HotkeyResult, palette?: HotkeyResult}}
 */
function applyAll(next) {
  // A save lands on live shortcuts, so every registration is really checked
  // against the OS; if a field is still capturing (another window's), the
  // hotkeys stand down again afterwards.
  const wasSuspended = suspended;
  suspend(false);
  try {
    return applyCommandClaim(next);
  } finally {
    if (wasSuspended) suspend(true);
  }
}

/** @type {(id: SlotId, next: HotkeyRequest) => boolean} */
const takesPart = (id, next) => !SLOT[id].optIn || next[id] !== undefined || next[SLOT[id].callback] !== undefined;

// The voice command hotkey's key is held outside this module, so it is never
// handed over: a slot that changed onto it keeps its previous key and is
// charged with the clash. A slot already holding it is left to main/commands,
// which refuses the command key instead.
/**
 * @param {HotkeyRequest} next
 * @returns {AllResults}
 */
function applyCommandClaim(next) {
  const claimed = next.command || "";
  if (!claimed) return applyPalette(next);
  const adjusted = { ...next };
  /** @type {Partial<Record<SlotId, HotkeyResult>>} */
  const charged = {};
  for (const { id } of SLOTS) {
    if (!takesPart(id, next) || !sameAccelerator(next[id], claimed) || sameBinding(next[id], accelerator(id))) continue;
    adjusted[id] = accelerator(id);
    // next[id] is set: it matched the claimed key above.
    charged[id] = { ok: false, error: usedBy(COMMAND.id, /** @type {string} */ (next[id])) };
  }
  return { ...applyPalette(adjusted), ...charged };
}

/**
 * The message naming the slot a voice command hotkey would collide with, or
 * null. `cfg` is the settings object: each slot is read by its settings key.
 * @param {Record<string, any>} cfg
 * @param {string} key
 * @returns {string | null}
 */
function commandHotkeyClash(cfg, key) {
  const slot = SLOTS.find((candidate) => sameAccelerator(cfg?.[candidate.setting], key));
  return slot ? usedBy(slot.id, key) : null;
}

/**
 * A warning for a voice command hotkey that is allowed but costs something,
 * or null. Plain Enter is not refused while Enter-to-stop is on: that grab is
 * held only during a take and yields to any configured Enter (armEnter), so
 * the command key binds and Enter-to-stop is what goes quiet.
 * @param {Record<string, any>} cfg
 * @param {string} key
 * @returns {string | null}
 */
function commandHotkeyNotice(cfg, key) {
  if (!cfg?.enterToStop || !sameAccelerator(key, "Enter")) return null;
  return t("hotkey.enterToStopSkipped");
}

// The optional palette slot never takes part in a handoff: it may not take any
// key another slot holds or asks for (an idle discard key included), and no
// slot may take the key it holds. So it is its own one-slot transaction, and a
// rejected convenience shortcut never changes a dictation binding.
/**
 * @param {HotkeyRequest} next
 * @returns {AllResults}
 */
function applyPalette(next) {
  if (!takesPart("palette", next)) return applyCorrection(next);
  /** @type {SlotId[]} */
  const others = ["record", "pause", "discard", "correct"];
  const held = accelerator("palette");
  const desired = next.palette || "";
  const adjusted = { ...next };
  /** @type {Partial<Record<SlotId, HotkeyResult>>} */
  const charged = {};
  for (const id of others) {
    if (sameAccelerator(held, next[id])) {
      adjusted[id] = accelerator(id);
      charged[id] = { ok: false, error: usedBy("palette", held) };
    }
  }
  const blocker = others.find((id) => sameAccelerator(accelerator(id), desired) || sameAccelerator(next[id], desired));
  const result = blocker
    ? { ok: false, error: usedBy(blocker, desired) }
    : transact(["palette"], { palette: { accelerator: desired, onTrigger: next.onPalette } }).palette;
  return { ...applyCorrection(adjusted), ...charged, palette: result };
}

// The handlers the record/pause slots run now, keyed like applyAll's
// argument. A rollback restores each key with the handler it had, not the
// one the refused save brought.
/** @returns {HotkeyRequest} */
function pairTriggers() {
  /** @type {HotkeyRequest} */
  const triggers = {};
  for (const id of PAIR) {
    const entry = registered.get(id);
    if (entry) triggers[SLOT[id].callback] = entry.onTrigger;
  }
  return triggers;
}

// The accelerator each dictation slot holds now. Discard counts while idle
// (configured, not armed): it re-grabs that key at the next dictation.
/** @returns {Record<DictationId, string>} */
function dictationAccelerators() {
  return /** @type {Record<DictationId, string>} */ (Object.fromEntries(DICTATION.map((id) => [id, accelerator(id)])));
}

// The correction shortcut is always available, unlike the live-only discard
// shortcut, so it takes part in the dictation slots' transaction: a clash is
// charged to the slot that changed into it, and a swap or transfer with a
// dictation slot either completes or leaves both bindings as they were.
/**
 * @param {HotkeyRequest} next
 * @returns {AllResults}
 */
function applyCorrection(next) {
  if (!takesPart("correct", next)) return applyLive(next);
  const desired = next.correct || "";
  const previous = registered.get("correct");
  const held = previous?.accelerator || "";
  const before = dictationAccelerators();
  const triggers = pairTriggers();
  const target = /** @type {Record<DictationId, string>} */ (
    Object.fromEntries(DICTATION.map((id) => [id, next[id] || ""]))
  );
  const dictation = { ...next };
  /** @type {Partial<Record<DictationId, string>>} */
  const charged = {};
  /** @type {(id: DictationId, error: string) => void} */
  const keep = (id, error) => {
    dictation[id] = before[id];
    charged[id] = error;
  };
  /** @type {(key: string) => DictationId | undefined} */
  const holderOf = (key) => {
    const now = dictationAccelerators();
    return DICTATION.find((id) => sameAccelerator(now[id], key));
  };
  /** @type {(applied: AllResults, correct: HotkeyResult) => AllResults} */
  const finish = (applied, correct) => {
    const out = { ...applied, correct };
    for (const id of /** @type {DictationId[]} */ (Object.keys(charged))) out[id] = { ok: false, error: charged[id] };
    return out;
  };

  // A clash in the requested settings goes to the slot that changed into it.
  // When both changed — or on a cold start, where nothing is held yet — the
  // optional correction key yields, so dictation keeps its shortcut.
  /** @type {string | null} */
  let correctError = null;
  for (const id of DICTATION) {
    if (!sameAccelerator(target[id], desired)) continue;
    if (sameBinding(desired, held) && !sameBinding(target[id], before[id])) keep(id, usedBy("correct", desired));
    else correctError ??= usedBy(id, desired);
  }
  const goal = correctError ? held : desired;

  if (sameBinding(goal, held)) {
    // The correction key stays put: no dictation slot may take it.
    for (const id of DICTATION) {
      if (sameAccelerator(target[id], held) && !charged[id]) keep(id, usedBy("correct", held));
    }
    return finish(applyLive(dictation), correctError ? { ok: false, error: correctError } : ok(held));
  }

  // Dictation slots asking for the key the correction shortcut is leaving.
  const takers = DICTATION.filter((id) => sameAccelerator(target[id], held) && !charged[id]);

  if (!holderOf(goal)) {
    // The new key is free: a unit of its own, moved before the dictation
    // slots so they can take the key it leaves.
    const result = transact(["correct"], { correct: { accelerator: goal, onTrigger: next.onCorrect } }).correct;
    if (!result.ok) for (const id of takers) keep(id, notChanged("correct"));
    return finish(applyLive(dictation), result);
  }

  // A dictation slot holds the new key and should be moving off it. In a swap
  // it moves onto the correction key, which must be released first.
  const releasedEarly = takers.length > 0;
  if (releasedEarly) globalShortcut.unregister(held);
  // `reserved`: the key correction is about to take; a discard undo must not
  // put a pair slot back on it.
  let applied = applyLive(dictation, { reserved: goal });
  const blocker = holderOf(goal);
  const attempt = blocker ? null : attemptRegister(goal, next.onCorrect);
  if (attempt?.ok) {
    if (!releasedEarly && held) globalShortcut.unregister(held);
    registered.set("correct", { accelerator: goal, onTrigger: next.onCorrect });
    return finish(applied, ok(goal));
  }

  const error = blocker
    ? applied[blocker]?.ok === false
      ? notChanged(blocker)
      : usedBy(blocker, goal)
    : registrationFailure(goal, /** @type {Attempt} */ (attempt));
  if (!releasedEarly) return finish(applied, { ok: false, error });

  // The swap failed halfway: a dictation slot may already hold the old
  // correction key. Put every dictation slot back, then retake that key.
  if (holderOf(held)) applied = revertDictation({ ...next, ...triggers }, before, target, charged);
  else {
    for (const id of takers) {
      if (applied[id]?.ok !== false) applied[id] = { ok: false, error: notChanged("correct") };
    }
  }
  // `held` is non-empty here (takers matched it), so `previous` is set.
  const back = attemptRegister(held, /** @type {HotkeyEntry} */ (previous).onTrigger);
  if (!back.ok) {
    registered.delete("correct");
    const lost = lostOnRollback("correct", held, back);
    return finish(applied, { ok: false, unbound: true, error: withSentence(error, lost) });
  }
  return finish(applied, { ok: false, error });
}

// Undo the dictation units of a correction swap that failed halfway, through
// the same path that applied them. Returns the dictation results to report.
/**
 * @param {HotkeyRequest} next
 * @param {Record<DictationId, string>} before
 * @param {Record<DictationId, string>} target
 * @param {Partial<Record<DictationId, string>>} charged
 * @returns {AllResults}
 */
function revertDictation(next, before, target, charged) {
  // A combined transfer may have armed discard on an old record/pause key.
  // Release that grab before restoring the pair, otherwise rollback rejects
  // our own binding. Keep its configured value so applyLive still restores
  // discard to its original key and reports a real OS failure if it cannot.
  if (discard.armed && PAIR.some((id) => sameAccelerator(before[id], discard.accelerator))) {
    globalShortcut.unregister(discard.accelerator);
    discard.armed = false;
  }
  // No transfer to undo here: this IS the undo, and its "previous" is the
  // temporary state (see vacateFailed).
  const reverted = applyLive({ ...next, ...before }, { vacate: false });
  // If restoring discard itself fails, drop its temporary binding. Keeping
  // it could shadow the old correction key or re-arm a rejected setting.
  if (!reverted.discard.ok && !sameBinding(discard.accelerator, before.discard)) {
    setDiscard("", next.onDiscard);
  }
  const restored = dictationAccelerators();
  /** @type {AllResults} */
  const results = { ...reverted };
  for (const id of DICTATION) {
    if (!sameBinding(restored[id], before[id])) {
      // applyPair preserves its current pair when a restore is refused.
      // Those are temporary settings here: release them rather than leaving
      // a rejected callback armed (possibly on the old correction key).
      if (id === "discard") setDiscard("", next.onDiscard);
      else {
        const temporary = registered.get(id);
        if (temporary) globalShortcut.unregister(temporary.accelerator);
        registered.delete(id);
      }
      results[id] = before[id]
        ? { ok: false, unbound: true, error: lostOnRollback(id, before[id], null, { saved: true }) }
        : { ok: false, error: notChanged("correct") };
      continue;
    }
    if (!sameBinding(target[id], before[id]) && !charged[id]) {
      results[id] = reverted[id].ok ? { ok: false, error: notChanged("correct") } : reverted[id];
    }
  }
  return results;
}

// The record/pause pair and the discard probe. A pair slot and discard that
// ask for one key: the one that changed into it is charged; when both
// changed, discard — the optional, newest slot — yields.
/**
 * @param {HotkeyRequest} next
 * @param {{vacate?: boolean, reserved?: string}} [options]
 * @returns {LiveResults}
 */
function applyLive(next, { vacate = true, reserved = "" } = {}) {
  const target = /** @type {Record<DictationId, string>} */ (
    Object.fromEntries(DICTATION.map((id) => [id, next[id] || ""]))
  );
  const previous = dictationAccelerators();
  const undo = { ...next, ...pairTriggers() };
  /** @type {Partial<Record<DictationId, string>>} */
  const charged = {};
  for (const id of PAIR) {
    if (!sameAccelerator(target[id], target.discard)) continue;
    const discardChanged = !sameBinding(target.discard, previous.discard);
    const otherChanged = !sameBinding(target[id], previous[id]);
    if (otherChanged && !discardChanged) charged[id] = usedBy("discard", target[id]);
    else charged.discard = usedBy(id, target.discard);
  }
  const pairNext = { ...next };
  for (const id of PAIR) {
    if (charged[id]) pairNext[id] = previous[id];
  }
  const pair = applyPair(pairNext);
  for (const id of PAIR) {
    if (charged[id]) pair[id] = { ok: false, error: charged[id] };
  }

  // A pair slot that failed keeps its old binding, which can be the very key
  // discard asked for; that is a collision too, not a registration failure.
  const holder = PAIR.find((id) => sameAccelerator(accelerator(id), target.discard));
  const discardError = charged.discard || (holder && usedBy(holder, target.discard));
  if (!discardError) {
    const discardResult = setDiscard(target.discard, next.onDiscard);
    const yielded = discardResult.ok || !vacate ? null : vacateFailed(pair, previous, undo, discardResult, reserved);
    return { ...pair, discard: yielded || discardResult };
  }
  discard.onTrigger = next.onDiscard;
  const failure = { ok: false, error: discardError };
  if (vacate) {
    // Before the spread: vacateFailed rewrites the pair results it undoes.
    const yielded = vacateFailed(pair, previous, undo, failure, reserved);
    return { ...pair, discard: yielded || failure };
  }
  // Keep the old binding unless the pair now holds it.
  if (PAIR.some((id) => sameAccelerator(accelerator(id), discard.accelerator))) setDiscard("", next.onDiscard);
  return { ...pair, discard: failure };
}

// A pair slot moved onto the old discard key in the same save that moved
// discard off it — and discard's move failed (its new key wouldn't register,
// or clashed), so it never left (#286). Two slots now claim one key; the next
// dictation's discard can't arm. The transfer is one change, so it fails as
// one: the pair slot goes back to its previous key (both pair slots, when the
// other one moved onto that key) and says why. Should that key be gone too
// (another app took it meanwhile), or never have differed (a hand-edited file
// at launch), discard — the optional slot — yields instead, so the bindings
// always differ.
// Returns the discard result to report when discard had to yield, else null.
/**
 * @param {PairResults} pair
 * @param {Record<DictationId, string>} previous
 * @param {HotkeyRequest} next
 * @param {HotkeyResult} failure
 * @param {string} [reserved]
 * @returns {HotkeyResult | null}
 */
function vacateFailed(pair, previous, next, failure, reserved = "") {
  const taker = PAIR.find((id) => sameAccelerator(accelerator(id), discard.accelerator));
  if (!taker) return null;
  const kept = discard.accelerator;
  const other = taker === "record" ? "pause" : "record";
  const pairNow = { record: accelerator("record"), pause: accelerator("pause") };
  // An undo onto the key correction is taking would only trade one clash
  // for another (and set off correction's own rollback): yield instead.
  /** @param {string} key */
  const free = (key) => !sameAccelerator(key, reserved);
  // Holds `taker`'s result from the start, and `other`'s once both move.
  let undo = /** @type {PairResults} */ ({ [taker]: { ok: false } });
  let both = false;
  if (free(previous[taker])) {
    undo = applyPair({ ...next, ...pairNow, [taker]: previous[taker] });
    if (!undo[taker].ok && sameAccelerator(accelerator(other), previous[taker]) && free(previous[other])) {
      undo = applyPair({ ...next, record: previous.record, pause: previous.pause });
      both = true;
    }
  }
  // A binding the undo itself lost (rejected, and its own rollback refused)
  // must be reported, not left looking like the change that worked.
  for (const id of PAIR) {
    if (undo[id]?.unbound) pair[id] = undo[id];
  }
  if (undo[taker].ok && !sameAccelerator(accelerator(taker), kept)) {
    /** @type {(id: PairId, key: string) => string} */
    const stillHeld = (id, key) =>
      t("hotkey.stillHeld", { key: prettyHotkey(key), slot: slotName(id === taker ? "discard" : taker) });
    pair[taker] = { ok: false, error: stillHeld(taker, kept) };
    if (both && undo[other].ok) pair[other] = { ok: false, error: stillHeld(other, previous[taker]) };
    return null;
  }
  setDiscard("", next.onDiscard);
  // `cleared`: the slot is now empty and is saved that way — unlike
  // `unbound`, where the saved key stands for the next save or launch.
  return {
    ok: false,
    cleared: true,
    error: withSentence(
      /** @type {string} */ (failure.error),
      t("hotkey.discardMoved", { key: prettyHotkey(kept), slot: slotName(taker) })
    ),
  };
}

/**
 * Register the discard hotkey while a dictation is live, release it otherwise.
 * Idempotent. A failure is logged, not thrown: the overlay's ✕ and the tray's
 * Cancel still work, and Settings showed the binding working when it was saved.
 *
 * @param {boolean} live
 */
function armDiscard(live) {
  discard.live = live;
  // Suspended, the OS holds nothing; suspend(false) arms it if still live.
  if (suspended) return;
  if (live && !discard.armed && discard.accelerator) {
    const attempt = attemptRegister(discard.accelerator, () => discard.onTrigger?.());
    if (attempt.ok) discard.armed = true;
    else logger.warn(`discard hotkey: ${registrationFailure(discard.accelerator, attempt)}`);
  } else if (!live && discard.armed) {
    globalShortcut.unregister(discard.accelerator);
    discard.armed = false;
  }
}

// The optional Enter-to-stop grab (#338). Held only while the caller says a
// take is capturing and the preference is on, and released before the stop is
// requested: the OS consumes the key (RegisterHotKey / Carbon / XGrabKey), so
// Enter never reaches the destination app, and a held key cannot repeat into
// a second stop. Nothing is synthesized.
/** @type {{want: boolean, onTrigger: (() => void) | null, commandKey: () => string, armed: boolean}} */
const enter = { want: false, onTrigger: null, commandKey: () => "", armed: false };

// Whether the user's own hotkeys already use plain Enter (or Return),
// including the voice command hotkey (held by main/commands, so read live).
function enterTaken() {
  const keys = [...registered.values(), discard].map((entry) => entry.accelerator);
  return [...keys, enter.commandKey()].some((key) => sameAccelerator(key, "Enter"));
}

function releaseEnter() {
  if (enter.armed) globalShortcut.unregister("Enter");
  enter.armed = false;
}

/**
 * Hold plain Enter globally (true) or release it (false). Idempotent. A
 * failure (Wayland, another app holding Enter) is logged, not thrown: the
 * toggle hotkey, the overlay and the tray still stop the take.
 *
 * @param {boolean} want
 * @param {() => void} [onTrigger] called once per grab, after the grab is released
 * @param {() => string} [commandKey] the key the voice command hotkey holds now
 *   (main/commands' getAccelerator); Enter is not grabbed while it is Enter
 * @returns {boolean} whether Enter is held now
 */
function armEnter(want, onTrigger, commandKey) {
  enter.want = want;
  if (onTrigger) enter.onTrigger = onTrigger;
  if (commandKey) enter.commandKey = commandKey;
  if (suspended) return false;
  if (want && !enter.armed) {
    if (enterTaken()) {
      logger.warn("enter-to-stop: skipped, Enter is already a configured hotkey");
      return false;
    }
    const attempt = attemptRegister("Enter", () => {
      releaseEnter();
      enter.onTrigger?.();
    });
    if (attempt.ok) enter.armed = true;
    else logger.warn(`enter-to-stop: ${registrationFailure("Enter", attempt)}`);
  } else if (!want) {
    releaseEnter();
  }
  return enter.armed;
}

/**
 * Release (true) or restore (false) every registered global hotkey without
 * changing the configured bindings. Idempotent. While Settings or the wizard
 * captures a new combination, the OS would otherwise swallow the press — the
 * field never sees it, and the record hotkey starts a dictation instead of
 * being typed back in. A binding that cannot be restored is logged, left
 * unbound, and named in the result so the caller can re-apply and report it.
 *
 * @param {boolean} on
 * @returns {string[]} the slots ("record", "pause", ...) that could not be restored
 */
function suspend(on) {
  if (on === suspended) return [];
  suspended = on;
  if (on) {
    for (const entry of registered.values()) globalShortcut.unregister(entry.accelerator);
    if (discard.armed) globalShortcut.unregister(discard.accelerator);
    discard.armed = false;
    releaseEnter();
    return [];
  }
  /** @type {string[]} */
  const lost = [];
  for (const [id, entry] of [...registered]) {
    const attempt = attemptRegister(entry.accelerator, entry.onTrigger);
    if (!attempt.ok) {
      registered.delete(id);
      lost.push(id);
      logger.warn(`${id} hotkey: ${registrationFailure(entry.accelerator, attempt)} after capture`);
    }
  }
  armDiscard(discard.live);
  armEnter(enter.want);
  return lost;
}

function unregisterAll() {
  globalShortcut.unregisterAll();
  registered.clear();
  discard.armed = false;
  enter.armed = false;
  suspended = false;
}

/**
 * Adapt slot results to the app contract, keyed by each slot's settings key:
 * record is required (empty is an error), the rest are optional. Slots the
 * apply did not report (correction and palette, unless passed) are left out.
 * Given the accelerators that were applied, each result also records its own,
 * so a later reader (Settings, on open) can tell whether a failure still
 * describes the value in the field.
 *
 * @param {Record<string, HotkeyResult>} results applyPair or applyAll output
 * @param {Record<string, string>} [accelerators] the settings that were applied
 * @returns {Record<string, HotkeyResult>}
 */
function toHotkeyResults(results, accelerators) {
  /** @type {Record<string, HotkeyResult>} */
  const out = {};
  for (const slot of SLOTS) {
    let result = results[slot.id];
    if (!result) continue;
    if (slot.required && result.empty) result = { ok: false, empty: true, error: t("hotkey.none") };
    out[slot.setting] = accelerators ? { ...result, accelerator: accelerators[slot.setting] || "" } : result;
  }
  return out;
}

module.exports = {
  applyPair,
  applyAll,
  armDiscard,
  armEnter,
  suspend,
  toHotkeyResults,
  unregisterAll,
  sameAccelerator,
  commandHotkeyClash,
  commandHotkeyNotice,
};
