// What the Settings and wizard page modules both start from (epic #427 M7).
//
// renderer/forms/ holds the form modules the two pages import (most of them
// both pages; settings-form.js only Settings). Its package.json marks them as
// ES modules for Node too, so the unit tests can import them; the pages load
// them as <script type="module"> imports (no bundler).

/** The page's element with this id, typed by the tag that carries it in
 * settings.html or wizard.html (renderer/types/page-ids.d.ts).
 * The cast: the tag behind an id is in the markup, which tsc cannot see;
 * page-ids.d.ts records it and test/renderer-types.test.js keeps it in step.
 * @type {ById<SettingsPageIds & WizardPageIds>} */
export const $ = (id) => /** @type {any} */ (document.getElementById(id));

/** @typedef {{ error?: string } | null | undefined} Refusal */

/** A reply that should carry `field`, or a throw with why it doesn't: the IPC
 * guard's { ok: false, error } refusal, or nothing at all. `t` is the window's
 * translator. The throw is worded already, so i18n.errorText shows it as it
 * is (i18n-client.js).
 * @template T
 * @param {T} reply
 * @param {string} field
 * @param {(key: string) => string} t
 * @returns {T} */
export function loadedReply(reply, field, t) {
  if (reply && typeof reply === "object" && /** @type {Record<string, unknown>} */ (reply)[field]) return reply;
  throw Object.assign(new Error(/** @type {Refusal} */ (reply)?.error || t("rt.noReply")), { refusal: true });
}
