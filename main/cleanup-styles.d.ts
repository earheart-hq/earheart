// Type-check boundary (#427 M6). main/engines and main/services import
// main/cleanup-styles.js, which imports renderer/ modules; neither main/ root
// nor renderer/ is type-checked yet, and following the import would pull them
// into the program. `tsc` resolves `require("../cleanup-styles")` to this
// declaration instead of the .js file, so it stops here. Node ignores it.
// Delete it once main/ root and renderer/ are covered.

export type Sampling = { temperature?: number; topP?: number; topK?: number; minP?: number };

export type Style = {
  id: string;
  label: string;
  hint: string;
  directive: string;
  sampling: Sampling;
  outputRatio?: number;
};

export const STYLES: Style[];
export const DEFAULT_STYLE: string;
export const NEUTRAL_SAMPLING: Sampling;
export function styleById(id: string): Style;
export function resolveCleanup(cfg: {
  systemPrompt?: string;
  style?: string;
  formattingStyle?: string;
  custom?: Sampling;
  dictionary?: string[];
  aliases?: unknown;
  vocabPacks?: unknown;
}): { systemPrompt: string; sampling: Sampling; outputRatio: number };
export function remoteSamplingBody(sampling: Sampling): { temperature?: number; top_p?: number };
