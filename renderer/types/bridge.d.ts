// The preload bridge every page sees as `earheart` (window.earheart), typed
// for the renderer type-check (tsconfig.renderer.json, epic #427 M6).
//
// EarheartRoles mirrors preload.js ROLES: per window role, the channels it may
// LISTEN on (main → page), SEND (fire-and-forget) and INVOKE (request/response).
// test/renderer-types.test.js holds the two equal, so a channel added to the
// preload allowlist without a line here (or the other way round) fails the
// suite. One channel per line: that test reads this file as text.
//
// What each channel carries comes from the IPC contract (types/ipc-contract
// .d.ts), the one the main-side handlers are checked against too: a page
// sends a channel's payload and reads its reply as typed there.

interface EarheartRoles {
  overlay: {
    listen:
      | "i18n:changed"
      | "record:start"
      | "record:stop"
      | "record:cancel"
      | "record:pause-toggle"
      | "record:discard"
      | "record:destination"
      | "pipeline:status"
      | "pipeline:partial"
      | "pipeline:progress"
      | "pipeline:take-released"
      | "overlay:show"
      | "overlay:hide"
      | "updates:prompt";
    send:
      | "audio:captured"
      | "audio:partial"
      | "record:cancelled"
      | "record:error"
      | "record:capture"
      | "pipeline:cancel"
      | "pipeline:retry"
      | "pipeline:discard-take"
      | "overlay:drag-start"
      | "overlay:drag"
      | "overlay:drag-end"
      | "overlay:resize"
      | "overlay:pointer"
      | "mics:seen";
    invoke:
      | "i18n:get"
      | "updates:apply"
      | "updates:install"
      | "updates:cancel"
      | "updates:skip"
      | "updates:dismiss"
      | "updates:remind-off"
      | "mics:classes";
  };
  palette: {
    listen: "i18n:changed";
    send: never;
    invoke: "i18n:get" | "palette:query" | "palette:execute" | "palette:close";
  };
  settings: {
    listen:
      | "i18n:changed"
      | "settings:navigate"
      | "history:changed"
      | "models:progress"
      | "models:done"
      | "updates:state"
      | "settings:changed"
      | "usage:changed"
      | "settings:close-request";
    send: "hotkeys:capture" | "settings:dirty" | "settings:draft-dropped";
    invoke:
      | "palette:open"
      | "i18n:get"
      | "settings:get"
      | "settings:save"
      | "ducking:status"
      | "mics:classes"
      | "wizard:open"
      | "permissions:accessibility-check"
      | "permissions:accessibility-fix"
      | "stt:test"
      | "cleanup:test"
      | "cleanup:prompt-offer"
      | "models:list-remote"
      | "models:hf-variants"
      | "models:browse-hf"
      | "models:add-custom"
      | "models:remove-custom"
      | "history:search"
      | "history:delete"
      | "history:audio-get"
      | "history:audio-export"
      | "history:retranscribe"
      | "recordings:status"
      | "recordings:clear"
      | "correction:open"
      | "transcript:copy"
      | "history:clear"
      | "usage:get"
      | "usage:runtime"
      | "usage:unload-models"
      | "usage:reset"
      | "models:status"
      | "models:download"
      | "models:cancel"
      | "models:remove"
      | "updates:get"
      | "updates:check"
      | "updates:apply"
      | "updates:install"
      | "updates:cancel"
      | "updates:skip"
      | "logs:open";
  };
  correction: {
    listen: "correction:notice" | "i18n:changed";
    send: "correction:dirty";
    invoke: "i18n:get" | "correction:get" | "correction:remember" | "transcript:copy" | "correction:close";
  };
  command: {
    listen: "i18n:changed" | "command:state";
    send: never;
    invoke:
      | "i18n:get"
      | "command:get"
      | "command:stop"
      | "command:cancel"
      | "command:retry"
      | "command:restart"
      | "command:apply"
      | "command:copy"
      | "command:close";
  };
  wizard: {
    listen:
      | "wizard:toggle"
      | "wizard:practice-stage"
      | "models:progress"
      | "models:done"
      | "settings:changed"
      | "i18n:changed";
    send: "hotkeys:capture" | "wizard:resize" | "wizard:cancel-practice" | "wizard:exit";
    invoke:
      | "i18n:get"
      | "settings:get"
      | "wizard:complete"
      | "wizard:prepare-practice"
      | "wizard:practice"
      | "mics:classes"
      | "permissions:accessibility-check"
      | "wizard:skip"
      | "models:status"
      | "models:download"
      | "models:cancel"
      | "ducking:status";
  };
}

type EarheartRole = keyof EarheartRoles;

// Every channel a role lists has a contract entry, or this fails to compile;
// test/ipc-contract-types.test.js checks the converse.
type EarheartAssert<T extends true> = T;
type EarheartListensAreEvents = EarheartAssert<
  EarheartRoles[EarheartRole]["listen"] extends IpcEventChannel ? true : false
>;
type EarheartSendsAreSends = EarheartAssert<EarheartRoles[EarheartRole]["send"] extends IpcSendChannel ? true : false>;
type EarheartInvokesAreInvokes = EarheartAssert<
  EarheartRoles[EarheartRole]["invoke"] extends IpcInvokeChannel ? true : false
>;

// Each push's listener, as a map: indexed by the channel a call names it is
// one concrete function type, so a listener's parameter (and a destructuring
// default) checks against that channel's payload, not a generic one.
type EarheartListeners = { [C in IpcEventChannel]: (payload: IpcPayloadOf<IpcEventContract[C]>) => void };

/** The bridge one role's window gets. The global below accepts every role's
 * channels: shared classic scripts (i18n-client.js, ducking-status.js, …) run
 * in several windows, and at runtime the preload refuses a foreign channel. */
interface EarheartBridge<R extends EarheartRole = EarheartRole> {
  /** This machine's process.platform ("darwin", "win32", "linux", …). */
  readonly platform: string;
  /** Subscribe to a main → page push; returns the unsubscribe function. */
  on<C extends EarheartRoles[R]["listen"] & IpcEventChannel>(channel: C, callback: EarheartListeners[C]): () => void;
  send<C extends EarheartRoles[R]["send"] & IpcSendChannel>(
    channel: C,
    ...payload: IpcArgsOf<IpcSendContract[C]>
  ): void;
  /**
   * Resolves to the handler's reply (rejects when the handler throws). A
   * request main refuses (wrong window, malformed payload: main/ipc-guard.js)
   * is answered `{ ok: false, error }` instead, which only a page bug or a
   * compromised page can cause, so it is left out of the reply types.
   */
  invoke<C extends EarheartRoles[R]["invoke"] & IpcInvokeChannel>(
    channel: C,
    ...payload: IpcArgsOf<IpcInvokeContract[C]>
  ): Promise<IpcReplyOf<C>>;
}

declare var earheart: EarheartBridge;

interface Window {
  earheart: EarheartBridge;
}
