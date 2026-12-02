// Type-check boundary (#427 M6). main/ducking/index.js imports main/settings.js,
// which imports renderer/ modules; neither main/ root nor renderer/ is
// type-checked yet, and following the import would pull them into the program.
// `tsc` resolves `require("../settings")` to this declaration instead of the .js
// file, so it stops here. Node ignores it. It spells out only what the covered
// directories use; every other export is `Unchecked`, as an unchecked JS module
// would be. Delete it once main/ root and renderer/ are covered.

// biome-ignore lint/suspicious/noExplicitAny: stands in for the unchecked JS this shim does not describe
type Unchecked = any;

/** The saved settings: only the parts the covered directories read are spelled out. */
export type Settings = {
  audio?: { duckOtherAudio?: boolean; duckLevelPercent?: number; [key: string]: Unchecked };
  [section: string]: Unchecked;
};

export function get(): Settings;
/** The same settings as one deeply frozen snapshot, replaced on save: for read-only hot paths. */
export function peek(): Readonly<Settings>;
export function onChanged(fn: (change: { previous: Settings; current: Settings }) => void): () => boolean;

export function init(): Promise<void>;
export function save(next: Settings, opts?: { forgetKeys?: string[] }): Unchecked;
export function sealKeys(next: Settings): Promise<Unchecked>;
export function effectiveOutputMode(output: Unchecked): string;
export function isFirstRun(): boolean;
export function keyStorage(): { secure: boolean; backend: string | null; unreadable: string[]; unencrypted: string[] };
export function takeLoadProblem(): { reason: "corrupt" | "unreadable"; backup: string | null } | null;
export function migrateLegacy(stored: Unchecked): Unchecked;
export function deepMerge(base: Unchecked, override: Unchecked): Unchecked;
export function cleanupPromptOffer(cfg: Unchecked): Unchecked;
export function promptFingerprint(text: string): string;
export const DEFAULTS: Settings;
export const PREVIOUS_DEFAULT_PROMPTS: Set<string>;
