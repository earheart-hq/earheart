// Type-check boundary (#427 M6). The shared renderer modules (aliases,
// snippets, vocabulary) fall back to `require("../main/i18n")` where main loads
// them, so the renderer program (tsconfig.renderer.json: DOM, no Node types)
// would follow that into main/i18n.js and fail on Node's `process`. `tsc`
// resolves the require to this declaration instead, so it stops here; Node
// ignores it. main/i18n.js itself is checked by tsconfig.json, but main's own
// requires of it resolve here too: keep the two in step.

export function t(key: string, params?: Record<string, unknown>): string;
export function getLocale(): string;
export function snapshot(): { locale: string; rev: number };
export function onChange(fn: (snap: { locale: string; rev: number }) => void): () => boolean;
export function bind(deps: {
  settings: {
    get(): { uiLanguage?: string };
    onChanged(fn: (change: { current: { uiLanguage?: string } }) => void): unknown;
  };
  systemLanguages?: () => string[];
}): void;
export function apply(preference: string | undefined, systemLanguages: string[]): boolean;
export function setLocale(next: string): boolean;
export function systemLanguagesOf(app: { getPreferredSystemLanguages(): string[]; getLocale(): string }): string[];
