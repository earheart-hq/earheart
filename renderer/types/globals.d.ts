// The classic-script globals the renderer pages share, for the renderer
// type-check (tsconfig.renderer.json, epic #427 M6).
//
// A page loads its shared helpers as classic <script src> tags (see each
// page's .html), so what one defines at top level is a global the next one,
// and the page's own script or module, uses. tsc reads every file as a module
// (most also `module.exports` for the unit tests), so it cannot see those
// globals; this file declares them. Wherever the defining file exports the
// name, its type comes from the implementation (`typeof import(...)`) rather
// than being spelled out twice. Only the names a window assigns onto `root`
// (i18n, confirmDialog, the catalogs) are written by hand.
//
// One program covers every page, so a script that uses a global its own page
// does not load still type-checks; test/ipc-contract.test.js and the smoke
// runs are what catch that.

/* ---------- assigned onto the window (`root.x = …`) ---------- */

/** The window's translator (i18n-client.js). */
declare var i18n: {
  t(key: string, params?: Record<string, unknown>): string;
  readonly locale: string;
  /** Called with the new locale after each applied change; returns the unsubscribe. */
  onChange(fn: (locale: string) => void): () => boolean;
  apply(state: { locale: string; rev: number }): boolean;
  refresh(): void;
  /** A reply's own worded `error`, as an Error errorText() shows as it is. */
  refusal(message: unknown): Error;
  /** What to show for a failure: a refusal's words, else the generic text (never a raw rejection). */
  errorText(err: unknown): string;
};

/** Shared live waveform in the overlay and setup wizard. */
declare var SpeechMeter: typeof import("../speech-meter.js");

/** The localization core (i18n.js). */
declare var EarheartI18n: typeof import("../i18n.js");

/** The catalogs the page loaded, by locale tag (locales/*.js). */
declare var EarheartLocales: Record<
  string,
  // An entry is a string or plural forms; the language's own name is a string.
  Record<string, string | Record<string, string>> & { "meta.name"?: string }
>;

/** Accelerator display names (hotkey-names.js). */
declare var EarheartHotkeyNames: typeof import("../hotkey-names.js");

/** confirm-dialog.js: resolves true only when the user picks the confirm button. */
declare var confirmDialog: (message: string, options?: { confirmLabel?: string; danger?: boolean }) => Promise<boolean>;

/* ---------- top-level declarations of the shared classic scripts ---------- */

declare const quietestOffset: typeof import("../chunk-boundary.js").quietestOffset;

declare const DuckingStatus: typeof import("../ducking-status.js");

declare const createDoubleTap: typeof import("../double-tap.js").createDoubleTap;
declare const acceleratorFromEvent: typeof import("../hotkey-capture.js").acceleratorFromEvent;
declare const displayHotkey: typeof import("../hotkey-capture.js").displayHotkey;
declare const setHotkeyPlatform: typeof import("../hotkey-capture.js").setHotkeyPlatform;
/** hotkey-capture.js (page-only, so not exported): `apply` stores a captured
 * accelerator, `restore` yields what blur should show. */
declare function wireHotkeyCapture(
  input: HTMLInputElement,
  handlers: { apply(accelerator: string): void; restore(): string }
): void;

declare const resolveMicrophone: typeof import("../mic-policy.js").resolveMicrophone;

declare const microphoneConstraints: typeof import("../microphone.js").microphoneConstraints;
declare const isMissingMicrophone: typeof import("../microphone.js").isMissingMicrophone;
declare const microphoneErrorMessage: typeof import("../microphone.js").microphoneErrorMessage;

declare const ModelProgress: typeof import("../model-progress.js");
declare const ModelSave: typeof import("../model-save.js");

declare const permissionFixStatus: typeof import("../permission-status.js").permissionFixStatus;
declare const permissionCheckStatus: typeof import("../permission-status.js").permissionCheckStatus;

/** platform-context.js (a page-only script with no exports): reveals the
 * `data-os` copy under `root` that applies to this system. */
declare function showForPlatform(root: ParentNode, context: { platform: string; wayland?: boolean }): void;

declare const diffLines: typeof import("../prompt-diff.js").diffLines;
declare const foldUnchanged: typeof import("../prompt-diff.js").foldUnchanged;

declare const guardEndFrame: typeof import("../record-cues.js").guardEndFrame;
declare const ingestPost: typeof import("../record-cues.js").ingestPost;
declare const initialCueState: typeof import("../record-cues.js").initialCueState;
declare const cueStep: typeof import("../record-cues.js").cueStep;
declare const playCue: typeof import("../record-cues.js").playCue;
declare const createCuePlayer: typeof import("../record-cues.js").createCuePlayer;

declare const sharedBaseline: typeof import("../settings-sync.js").sharedBaseline;
declare const displayedOutputMode: typeof import("../settings-sync.js").displayedOutputMode;
declare const followSettingsChanges: typeof import("../settings-sync.js").followSettingsChanges;

declare const SnippetsLib: typeof import("../snippets.js");

declare const chunkSpeechVerdict: typeof import("../speech-probe.js").chunkSpeechVerdict;

declare const reconcileTranscript: typeof import("../transcript.js").reconcileTranscript;

declare const plainHttpToRemote: typeof import("../url-safety.js").plainHttpToRemote;

declare const VOCAB_PACKS: typeof import("../vocab-packs.js").VOCAB_PACKS;
declare const PACK_TERMS_MAX: typeof import("../vocab-packs.js").PACK_TERMS_MAX;
declare const PROMPT_TERMS_MAX: typeof import("../vocab-packs.js").PROMPT_TERMS_MAX;
declare const mergePromptTerms: typeof import("../vocab-packs.js").mergePromptTerms;

declare const rememberVocabulary: typeof import("../vocabulary.js").rememberVocabulary;
declare const addVocabulary: typeof import("../vocabulary.js").addVocabulary;
declare const vocabularyTerms: typeof import("../vocabulary.js").vocabularyTerms;
declare const mergeVocabulary: typeof import("../vocabulary.js").mergeVocabulary;
declare const mergeVocabularyText: typeof import("../vocabulary.js").mergeVocabularyText;
declare const dictionaryProblem: typeof import("../vocabulary.js").dictionaryProblem;
declare const VOCAB_LIMITS: typeof import("../vocabulary.js").VOCAB_LIMITS;

declare const aliasKey: typeof import("../aliases.js").aliasKey;
declare const mergeAliases: typeof import("../aliases.js").mergeAliases;
declare const formatAliases: typeof import("../aliases.js").formatAliases;
declare const parseAliases: typeof import("../aliases.js").parseAliases;

/* ---------- Node, for the shared files' `require` fallbacks ---------- */

// Files main also loads (aliases.js, snippets.js, …) reach for `require` only
// under Node, behind a `typeof require` / `typeof module` guard. Declared here
// rather than pulling in @types/node, which would let page code use `process`
// or `Buffer` unchecked.
// biome-ignore lint/suspicious/noExplicitAny: whatever the Node-only fallback loads is not typed here
declare function require(id: string): any;
