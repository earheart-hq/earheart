// The preload bridge every page sees as `earheart` (window.earheart), typed
// for the renderer type-check (tsconfig.renderer.json, epic #427 M6).
//
// EarheartRoles mirrors preload.js ROLES: per window role, the channels it may
// LISTEN on (main → page), SEND (fire-and-forget) and INVOKE (request/response).
// test/renderer-types.test.js holds the two equal, so a channel added to the
// preload allowlist without a line here (or the other way round) fails the
// suite. One channel per line: that test reads this file as text.
//
// Payloads stay `Unchecked`: the bridge enforces only the channel name, and
// the shapes behind each channel are main's (main/ipc/*), not typed yet.

// biome-ignore lint/suspicious/noExplicitAny: payloads cross IPC from main/ handlers this config does not check
type Unchecked = any;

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
      | "overlay:pointer";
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
    listen:
      | "i18n:changed";
    send: never;
    invoke:
      | "i18n:get"
      | "palette:query"
      | "palette:execute"
      | "palette:close";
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
    send:
      | "hotkeys:capture"
      | "settings:dirty"
      | "settings:close-cancelled";
    invoke:
      | "palette:open"
      | "i18n:get"
      | "settings:get"
      | "settings:save"
      | "settings:close"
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
    listen:
      | "correction:notice"
      | "i18n:changed";
    send:
      | "correction:dirty";
    invoke:
      | "i18n:get"
      | "correction:get"
      | "correction:remember"
      | "transcript:copy"
      | "correction:close";
  };
  command: {
    listen:
      | "i18n:changed"
      | "command:state";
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
      | "models:progress"
      | "models:done"
      | "settings:changed"
      | "i18n:changed";
    send:
      | "hotkeys:capture";
    invoke:
      | "i18n:get"
      | "settings:get"
      | "wizard:complete"
      | "wizard:skip"
      | "models:status"
      | "models:download"
      | "models:cancel"
      | "ducking:status";
  };
}

type EarheartRole = keyof EarheartRoles;

/** The bridge one role's window gets. The global below accepts every role's
 * channels: shared classic scripts (i18n-client.js, ducking-status.js, …) run
 * in several windows, and at runtime the preload refuses a foreign channel. */
interface EarheartBridge<R extends EarheartRole = EarheartRole> {
  /** This machine's process.platform ("darwin", "win32", "linux", …). */
  readonly platform: string;
  /** Subscribe to a main → page push; returns the unsubscribe function. */
  on(channel: EarheartRoles[R]["listen"], callback: (payload: Unchecked) => void): () => void;
  send(channel: EarheartRoles[R]["send"], payload?: Unchecked): void;
  invoke(channel: EarheartRoles[R]["invoke"], payload?: Unchecked): Promise<Unchecked>;
}

declare var earheart: EarheartBridge;

interface Window {
  earheart: EarheartBridge;
}
