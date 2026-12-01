// Type-check boundary (#427 M6). The directories tsconfig.json covers import
// main/i18n.js, which imports renderer/i18n.js; renderer/ is not type-checked
// yet, and following the import would pull it into the program. `tsc` resolves
// `require("../i18n")` to this declaration instead of the .js file, so it stops
// here. Node ignores it. Delete it once main/ root and renderer/ are covered.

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
