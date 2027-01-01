/** earheart.invoke, for one channel C.
 * @template {SettingsChannel} C
 * @typedef {(channel: C, payload?: IpcPayloadOf<IpcInvokeContract[C]>) => Promise<IpcReplyOf<C>>} SafeInvoke */

/** Every key of any member of the union R.
 * @template R
 * @typedef {R extends unknown ? keyof R : never} ReplyKeys */
/** What invokeSafe resolves to: the channel's reply, or { ok: false, error }.
 * A reply with no `ok` of its own reads as `ok` absent (a success); the
 * failure has none of the reply's other fields.
 * @template R
 * @typedef {(R extends { ok: unknown } ? R : R & { ok?: true, error?: undefined }) | (IpcFailure & { [K in Exclude<ReplyKeys<R>, "ok" | "error">]?: undefined })} SafeReply */
/** A channel this window may invoke.
 * @typedef {IpcInvokeChannel & EarheartRoles["settings"]["invoke"]} SettingsChannel */

// earheart.invoke that never rejects: a throw in the handler, a channel the
// bridge refuses, or no reply at all all come back as { ok: false, error },
// the same shape as a handler's own failure (and the IPC guard's refusal).
/**
 * @template {SettingsChannel} C
 * @param {C} channel
 * @param {IpcPayloadOf<IpcInvokeContract[C]>} [payload]
 * @returns {Promise<SafeReply<IpcReplyOf<C>>>}
 */
export async function invokeSafe(channel, payload) {
  try {
    // The bridge's argument list, for a channel known here only as C.
    const res = await (payload === undefined
      ? /** @type {SafeInvoke<C>} */ (earheart.invoke)(channel)
      : /** @type {SafeInvoke<C>} */ (earheart.invoke)(channel, payload));
    return /** @type {SafeReply<IpcReplyOf<C>>} */ (
      res && typeof res === "object" ? res : { ok: false, error: i18n.t("rt.noReply") }
    );
  } catch (err) {
    return /** @type {SafeReply<IpcReplyOf<C>>} */ ({ ok: false, error: i18n.errorText(err) });
  }
}
