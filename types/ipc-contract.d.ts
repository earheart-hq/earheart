// The IPC contract: what each channel between main and the pages carries. One
// source of truth for both type-checks (tsconfig.json and
// tsconfig.renderer.json include this file, epic #427 M6):
//
// - renderer/types/bridge.d.ts derives `earheart.invoke/send/on` from it, so a
//   page sends each channel's payload and reads its reply as typed here.
// - main/ipc-guard.js types the guarded ipcMain's handle()/on() from it, so
//   each handler is checked against the same payload and reply, and
//   main/windows.js types its senders (sendToOverlay, broadcast, …) for the
//   main → page events.
//
// Every entry is written from what its handler or sender really returns or
// sends. Entries are `{ payload, reply }`, or `IpcNone` for a channel that
// carries nothing either way: no `payload` key is a channel that takes none, `payload?:` one the page may leave out (`optional(...)` in
// main/ipc-payloads.js), `payload:` one it must send. (The configs run with
// strictNullChecks off, where `X | undefined` is just X, so optionality is
// carried by the key.) An invoke with no `reply` key answers nothing.
//
// main/ipc-payloads.js keeps the runtime check of each payload's shape, and
// main/ipc-roles.js which window may use a channel. test/ipc-contract-types
// .test.js holds the channel names here equal to that role table and to
// preload.js's LISTEN lists; it reads this file as text, so keep one channel
// per entry, each starting on its own line as `  "channel": {` (or
// `  "channel": IpcNone;`).
//
// A global script (no import/export), with no Node, DOM or Electron types:
// both programs read it.

/* ---------- shared shapes ---------- */

/** A channel that carries no payload (and, for an invoke, answers nothing). */
type IpcNone = Record<never, never>;

// The settings tree, as a form reads and writes it. Its ~20 sections are
// defined by main/settings-schema.js and read field by field all over the
// pages; spelling them out is its own job, so the tree stays opaque here.
// biome-ignore lint/suspicious/noExplicitAny: the settings tree is not typed yet (see above)
type IpcSettingsValue = any;
type IpcSettings = { [section: string]: IpcSettingsValue };

/** The failure answer: from a handler, `wrap` (main/ipc.js), or the guard's refusal. */
interface IpcFailure {
  ok: false;
  error: string;
}
/** A success, and the base of every `ok: true` reply. `error?: undefined` says a
 * success carries no error, so `if (!reply.ok) … reply.error` checks: with
 * strictNullChecks off, `!reply.ok` alone does not narrow the union. */
interface IpcOk {
  ok: true;
  error?: undefined;
}

/** main/i18n.js snapshot(): the effective UI locale and its revision. */
interface IpcLocaleState {
  locale: string;
  rev: number;
}

/** Which sections hold a saved API key (main/secret-store.js withoutSecrets). */
type IpcKeyFlags = { [section: string]: boolean };

/** main/settings.js keyStorage(). */
interface IpcKeyStorage {
  secure: boolean;
  backend: string | null;
  unreadable: string[];
  unencrypted: string[];
}

/** One hotkey's registration (main/hotkeys.js, main/commands/index.js). */
interface IpcHotkeyResult {
  ok: boolean;
  empty?: boolean;
  /** The slot lost its own saved key (main/hotkeys.js). */
  unbound?: boolean;
  cleared?: boolean;
  error?: string;
  /** An allowed voice command key that costs something (main/commands/index.js). */
  warning?: string;
  accelerator?: string;
}
type IpcHotkeyStatus = { [setting: string]: IpcHotkeyResult };

/** What voice commands can do on this OS (main/commands/index.js capabilities). */
interface IpcCommandCapabilities {
  capture: { ok: boolean; reason?: string };
  apply: { ok: boolean; grain?: string; reason?: string };
}

/** settings:get, and what a page loads its form from. */
interface IpcSettingsSnapshot {
  settings: IpcSettings;
  keys: IpcKeyFlags;
  defaults: IpcSettings;
  platform: string;
  wayland: boolean;
  version: string;
  hotkeyStatus: IpcHotkeyStatus | null;
  commandCapabilities: IpcCommandCapabilities | null;
  keyStorage: IpcKeyStorage;
  /** kind: "previous-default" or "custom". */
  promptOffer: { id: string; kind: string } | null;
  formattingStyles: { id: string; label: string; hint: string }[];
  cleanupStyles: { id: string; label: string; hint: string; sampling: IpcSettingsValue }[];
}

/** A form save (Settings, wizard): parseCommitRequest in main/ipc/settings.js. */
interface IpcCommitRequest {
  settings: IpcSettings;
  baseline?: IpcSettings;
  clearKeys?: string[];
}

/** The wizard's save: it shows no API key, so it can't name keys to clear. */
type IpcWizardCommitRequest = Omit<IpcCommitRequest, "clearKeys"> & {
  clearKeys?: never;
  action?: "practice" | "finish" | "later";
};
type IpcWizardCommitFailure = IpcFailure & { cleanupChanged?: true; retentionChanged?: true };

/** What a form save answers. */
interface IpcCommitResponse {
  settings: IpcSettings;
  keys: IpcKeyFlags;
  keyStorage: IpcKeyStorage;
  droppedKeys: string[];
  hotkey: IpcHotkeyResult;
  pauseHotkey: IpcHotkeyResult;
  discardHotkey: IpcHotkeyResult;
  correctHotkey: IpcHotkeyResult;
  paletteHotkey: IpcHotkeyResult;
  commandsHotkey: IpcHotkeyResult | undefined;
}

/** main/ducking/controller.js getStatus(). */
interface IpcDuckingStatus {
  available: boolean | null;
  mechanism: string | null;
  reason: string;
  state: string;
  detail: string;
  lastError: string;
  notice: string;
  enabled: boolean;
}

/** main/mic-probe.js: one input's class, by the OS's own tools. */
interface IpcMicRecord {
  name: string;
  /** null: the OS tool didn't say. */
  bluetooth: boolean | null;
  virtual: boolean | null;
}

/** An audio input as the overlay last enumerated it with labels (mics:seen). */
interface IpcMicDevice {
  deviceId: string;
  label: string;
  groupId?: string;
}

/** Auto-paste permission (main/output/mac-permissions.js). */
interface IpcPastePermissions {
  granted: boolean;
  accessibility?: boolean;
  automation?: string;
  pane?: "accessibility" | "automation";
  opened?: boolean;
  reset?: boolean;
}

/** A model a Hugging Face repo offers (main/services/hf-models.js). */
interface IpcHfVariant {
  label: string;
  totalBytes: number;
  [field: string]: IpcSettingsValue;
}

/** The custom model definitions saved in settings.customModels. */
type IpcCustomModels = IpcSettings[];

/** A download's progress (main/engines/model-manager.js). */
interface IpcDownloadProgress {
  received: number;
  total?: number;
  fraction?: number;
  /** null on a download's last event. */
  file?: string | null;
}

/** A models:progress event: every one carries `total` and `fraction`
 * (main/engines/model-manager.js), unlike a status row's `download`. */
interface IpcDownloadProgressEvent extends IpcDownloadProgress {
  total: number;
  fraction: number;
}

/** One model's row in models:status. */
interface IpcModelStatus {
  id: string;
  kind: string;
  label: string;
  note?: string;
  custom: boolean;
  installed: boolean;
  bytes: number | null;
  download?: IpcDownloadProgress;
  error?: string;
}

/** How a download ended (models:download reply, models:done event). */
interface IpcDownloadResult {
  ok: boolean;
  cancelled?: boolean;
  /** Refused because this model is already downloading (another window's transfer). */
  running?: boolean;
  error?: string;
}

/** A History entry (main/history.js), with the kept recording's state. */
interface IpcHistoryEntry {
  id: string;
  text: string;
  at: string;
  /** main/audio-store.js availability(): "kept" or "unreadable". */
  audio?: string;
  [field: string]: IpcSettingsValue;
}

/** main/audio-store.js status(). */
interface IpcRecordingsStatus {
  secure: boolean;
  /** Why recordings can't be encrypted; null while storage is secure. */
  reason: string | null;
  key: "ok" | "locked" | "lost" | "none";
  count: number;
  bytes: number;
  /** The last failed write, until one succeeds. */
  lastError: { code: string; at: string } | null;
}

/** A History change result (main/history.js remove/clear). A failure always
 * carries its error code. */
type IpcHistoryChange =
  | (IpcOk & {
      removed?: boolean;
      /** The kept recording could not be deleted. */
      audioError?: string;
    })
  | IpcFailure;

/** main/recordings.js createRetranscriber run(). */
interface IpcRetranscribeResult {
  ok: boolean;
  error?: string;
  stored?: boolean;
  retry?: { seq: number; at: string; status: string; [field: string]: IpcSettingsValue };
}

/** main/usage.js summary(). */
interface IpcUsageBucket {
  takes: number;
  words: number;
  speechMs: number;
}
interface IpcUsageSummary {
  since: string | null;
  totals: IpcUsageBucket;
  avgWpm: number | null;
  timeSavedMs: number | null;
  typingWpm: number;
  streak: { current: number; longest: number };
  days: (IpcUsageBucket & { date: string })[];
  /** Why counting is paused: a newer version's file, or one that couldn't be read. */
  readOnly: false | "newer" | "unreadable";
}

/** usage:runtime: memory, the loaded models, and where cleanup runs. */
interface IpcRuntimeStats {
  memoryKiB: number | null;
  stt: string | null;
  cleanup: string | null;
  sttMemoryKiB: number | null;
  cleanupMemoryKiB: number | null;
  cleanupPlacement: {
    backend: string | null;
    gpuLayers: number | null;
    totalLayers: number | null;
    modelBytes: number | null;
  } | null;
  gpu: { used: number; total: number; unified: boolean } | null;
}

/** main/updates.js state (updates:get, updates:state). */
interface IpcUpdateState {
  /** idle | checking | available | downloading | ready | installing | error */
  status: string;
  current: string;
  latest: string | null;
  progress: { received: number; total: number; fraction: number } | null;
  error: string | null;
  method: string;
  hint: string | null;
  notes: { version: string; date?: string; items: string[] }[];
}

/** One palette row (main/palette.js query). */
interface IpcPaletteItem {
  id: string;
  label: string;
  group: string;
  keywords?: string;
  disabled?: boolean;
  entryId?: string;
}

/** The command card's view (main/commands/session.js view()). */
interface IpcCommandView {
  id: number;
  phase: string;
  /** "rewrite" or "draft". */
  mode: string;
  selection: string | null;
  instruction: string | null;
  output: string | null;
  error: { kind: string; message: string } | null;
  notice: string | null;
  captureNote: string | null;
  selectionPending: boolean;
  remote: boolean;
  canApply: boolean;
  applyNote: string | null;
  canCopy: boolean;
  canRetry: boolean;
}

/** What a command button answers (main/commands/session.js, main/commands/ipc.js). */
interface IpcCommandResult {
  ok: boolean;
  error?: string;
  id?: number;
  stopped?: boolean;
  busy?: boolean;
  stale?: boolean;
  cancelled?: boolean;
  blocked?: boolean;
  reason?: string | null;
}

/** A command id, as the card names the command a button acts on. */
interface IpcCommandRequest {
  id: number;
}

/** A models:* request naming one model. */
interface IpcModelRef {
  kind: string;
  modelId: string;
}

/** The fields of a form section a Test or a model lookup sends. */
type IpcServiceConfig = IpcSettings;

/* ---------- page → main, request/response (earheart.invoke) ---------- */

type IpcPracticeStage = "retrying" | "cleaning";
type IpcPracticeReadiness =
  | { state: "ready"; modelId: string; cleanupId?: string; cleanupReady: boolean }
  | { state: "missing" | "downloading" | "loadFailed"; modelId: string }
  | { state: "localOnly" | "inactive" | "changed" };

interface IpcInvokeContract {
  "wizard:prepare-practice": { reply: IpcPracticeReadiness | IpcFailure };
  "wizard:practice": { payload: Float32Array; reply: { text: string; cleaned: boolean } | IpcFailure };
  "i18n:get": { reply: IpcLocaleState };
  "settings:get": { reply: IpcSettingsSnapshot };
  "settings:save": { payload: IpcCommitRequest; reply: IpcCommitResponse | IpcFailure };
  "wizard:open": IpcNone;
  "wizard:complete": { payload: IpcWizardCommitRequest; reply: IpcCommitResponse | IpcWizardCommitFailure };
  "wizard:skip": { reply: { settings: IpcSettings; keys: IpcKeyFlags } | IpcFailure };
  "permissions:accessibility-check": { reply: IpcPastePermissions };
  "permissions:accessibility-fix": { reply: IpcPastePermissions };
  "cleanup:prompt-offer": {
    payload: { decision: "use" | "keep" };
    reply: (IpcOk & { systemPrompt: string; promptOfferDecided: string }) | IpcFailure;
  };
  "ducking:status": { reply: IpcDuckingStatus };
  "mics:classes": {
    payload?: { wait?: number };
    reply: { records: IpcMicRecord[]; available: boolean; devices: IpcMicDevice[] };
  };
  "palette:open": { reply: IpcOk | IpcFailure };
  "palette:query": {
    payload: string;
    reply: (IpcOk & { items: IpcPaletteItem[]; total: number; notice: string }) | IpcFailure;
  };
  "palette:execute": { payload: { id: string; entryId?: string; query: string }; reply: IpcOk | IpcFailure };
  "palette:close": { reply: IpcOk | IpcFailure };
  "stt:test": { payload: IpcServiceConfig; reply: IpcOk | IpcFailure };
  "cleanup:test": { payload: IpcServiceConfig; reply: (IpcOk & { sample: string }) | IpcFailure };
  "models:list-remote": {
    payload: IpcServiceConfig & { section?: string };
    reply: (IpcOk & { models: string[] }) | IpcFailure;
  };
  "models:hf-variants": {
    payload: { kind: string; url: string };
    reply:
      | (IpcOk & { repo: string; commit: string; recommended: string | null; variants: IpcHfVariant[] })
      | IpcFailure;
  };
  "models:browse-hf": { payload: { kind: string }; reply: IpcOk | IpcFailure };
  "models:add-custom": {
    payload: { kind: string; url: string; variant?: string };
    reply: (IpcOk & { modelId: string; customModels: IpcCustomModels }) | IpcFailure;
  };
  "models:remove-custom": {
    payload: { modelId: string };
    reply: (IpcOk & { customModels: IpcCustomModels; kind: string; model: string }) | IpcFailure;
  };
  "models:status": { reply: { stt: IpcModelStatus[]; cleanup: IpcModelStatus[] } };
  "models:download": { payload: IpcModelRef & { owner?: string; join?: boolean }; reply: IpcDownloadResult };
  "models:cancel": { payload: IpcModelRef & { owner?: string }; reply: IpcOk };
  "models:remove": { payload: IpcModelRef; reply: IpcOk | IpcFailure };
  "history:search": {
    payload: { query?: string; offset?: number; limit?: number };
    reply:
      | (IpcOk & { entries: IpcHistoryEntry[]; total: number; offset: number; limit: number; all: number })
      | IpcFailure;
  };
  "history:delete": { payload: string; reply: IpcHistoryChange };
  "history:clear": { reply: IpcHistoryChange };
  "history:audio-get": { payload: string; reply: (IpcOk & { wav: Uint8Array }) | IpcFailure };
  "history:audio-export": { payload: string; reply: IpcOk | IpcFailure | { ok: false; cancelled: true } };
  "history:retranscribe": { payload: string; reply: IpcRetranscribeResult };
  "recordings:status": { reply: IpcRecordingsStatus };
  "recordings:clear": { reply: IpcOk | IpcFailure };
  "correction:open": { payload: { id: string }; reply: IpcOk | IpcFailure };
  "correction:get": { reply: { text: string; cleanupEnabled: boolean } };
  "correction:remember": {
    payload: { spelling: string; heard?: string };
    reply: (IpcOk & { cleanupEnabled: boolean; alias: boolean }) | IpcFailure;
  };
  "correction:close": IpcNone;
  "transcript:copy": { payload: string; reply: IpcOk | IpcFailure };
  "usage:get": { reply: (IpcOk & { summary: IpcUsageSummary }) | IpcFailure };
  "usage:reset": { reply: IpcOk | IpcFailure };
  "usage:runtime": { reply: IpcRuntimeStats };
  "usage:unload-models": { reply: IpcOk | { ok: false; reason: "dictating" | "busy" } };
  "updates:get": { reply: IpcUpdateState };
  "updates:check": { reply: IpcUpdateState };
  "updates:apply": { reply: IpcOk };
  "updates:install": { reply: IpcOk };
  "updates:cancel": { reply: IpcOk };
  "updates:skip": { reply: IpcOk };
  "updates:dismiss": { reply: IpcOk };
  "updates:remind-off": { reply: IpcOk };
  "logs:open": {
    reply: (IpcOk & { path: string; action: "folder" | "opened" | "revealed" }) | (IpcFailure & { path?: string });
  };
  "command:get": { reply: (IpcOk & { view: IpcCommandView | null }) | IpcFailure };
  "command:stop": { payload: IpcCommandRequest; reply: IpcCommandResult };
  "command:cancel": { payload: IpcCommandRequest; reply: IpcCommandResult };
  "command:retry": { payload: IpcCommandRequest; reply: IpcCommandResult };
  "command:restart": { payload: IpcCommandRequest; reply: IpcCommandResult };
  "command:apply": { payload: IpcCommandRequest; reply: IpcCommandResult };
  "command:copy": { payload: IpcCommandRequest; reply: IpcCommandResult };
  "command:close": { payload?: { id?: number }; reply: IpcOk | IpcFailure };
}

/* ---------- page → main, fire-and-forget (earheart.send) ---------- */

/** Recorded audio: the WAV bytes the overlay encoded. */
type IpcAudio = ArrayBuffer | ArrayBufferView;

interface IpcSendContract {
  "wizard:resize": { payload: { height: number } };
  "wizard:cancel-practice": IpcNone;
  "wizard:exit": { payload: { section?: string } };
  "audio:captured": { payload: { sid: number; wav: IpcAudio } };
  "audio:partial": {
    payload: { sid: number; seq: number; final: boolean; fromSample: number; hasSpeech?: boolean; wav: IpcAudio };
  };
  "record:cancelled": { payload: { sid: number } };
  "record:error": { payload: { sid: number; message?: string } };
  "record:capture": { payload: { sid: number; live: boolean } };
  "pipeline:cancel": { payload?: { dismiss?: boolean } };
  "pipeline:retry": IpcNone;
  "pipeline:discard-take": IpcNone;
  "overlay:drag-start": { payload: { x: number; y: number } };
  "overlay:drag": { payload: { x: number; y: number } };
  "overlay:drag-end": { payload: { cancelled: boolean } };
  "overlay:resize": { payload: { height: number } };
  "overlay:pointer": IpcNone;
  "mics:seen": { payload: { devices: IpcMicDevice[] } };
  "hotkeys:capture": { payload: boolean };
  "settings:dirty": { payload: boolean };
  "settings:draft-dropped": IpcNone;
  "correction:dirty": { payload: boolean };
}

/* ---------- main → page pushes (earheart.on) ---------- */

/** pipeline:status: the overlay's phase, and per phase what it shows. */
type IpcPipelineStatus =
  | { status: "transcribing" | "cleaning"; detail?: { retry: { attempt: number; of: number } } }
  | { status: "empty" | "delivering"; detail?: undefined }
  | {
      status: "done";
      detail: {
        preview: string;
        method: string;
        note?: string;
        info?: string;
        incomplete: boolean;
        rawReason: string | null;
      };
    }
  | {
      status: "error";
      detail: { message?: string; failedTake?: { expiresInSec: number; earlier?: boolean } };
    };

/** record:start: what the overlay needs to record one take (dictation/overlay-bridge.js). */
interface IpcRecordStart {
  sid: number;
  deviceId: string;
  mic: { mode: string; includeBluetooth: boolean; includeVirtual: boolean };
  maxSeconds: number;
  sounds: { volume: number } | null;
  discardHotkey: string;
  livePreview: { enabled: boolean; display?: boolean; [field: string]: IpcSettingsValue };
}

/** A side of the screen the overlay docks at (main/overlay-edges.js). */
type IpcOverlayEdge = "bottom" | "top" | "left" | "right";

/** updates:prompt: the overlay's update card, or null to take it down. */
interface IpcUpdatePrompt {
  /** "update" or "whatsnew". */
  kind: string;
  version: string;
  current: string;
  status: string;
  method: string;
  progress: IpcUpdateState["progress"];
  error: string | null;
  solo: boolean;
  notes: string[];
  notesMore: number;
}

/** The form-shared fields settings:changed carries (formSyncFields). */
type IpcFormSync = IpcSettings;

interface IpcEventContract {
  "wizard:practice-stage": { payload: IpcPracticeStage };
  "wizard:toggle": { payload: boolean };
  "i18n:changed": { payload: IpcLocaleState };
  "record:start": { payload: IpcRecordStart };
  "record:stop": IpcNone;
  "record:cancel": IpcNone;
  "record:pause-toggle": IpcNone;
  "record:discard": IpcNone;
  "record:destination": { payload: { sid: number; label: string } };
  "pipeline:status": { payload: IpcPipelineStatus };
  "pipeline:partial": { payload: { kind: "raw" | "cleaned"; text: string } };
  "pipeline:progress": { payload: { phase: string; fraction: number } };
  "pipeline:take-released": IpcNone;
  "overlay:show": {
    payload: {
      notchHeight: number;
      notchHint: "drag" | "release" | null;
      /** Docked on Windows: at the taskbar, or at any edge of the screen. */
      taskbar?: { color: string | null; dark: boolean; muted: boolean; edge: IpcOverlayEdge };
      edgeHint?: IpcOverlayEdge | "taskbar";
    };
  };
  "overlay:hide": IpcNone;
  "updates:prompt": { payload: IpcUpdatePrompt | null };
  "settings:navigate": {
    payload: { fromWizard: boolean; section: string | undefined; model: boolean; query?: string; entryId?: string };
  };
  "history:changed": { payload?: { updated: true } };
  "models:progress": { payload: IpcModelRef & IpcDownloadProgressEvent };
  "models:done": { payload: IpcModelRef & IpcDownloadResult };
  "updates:state": { payload: IpcUpdateState };
  "settings:changed": { payload: { previous: IpcFormSync; current: IpcFormSync } };
  "usage:changed": IpcNone;
  "settings:close-request": IpcNone;
  "correction:notice": { payload: string };
  "command:state": { payload: IpcCommandView };
}

/* ---------- derived ---------- */

type IpcInvokeChannel = keyof IpcInvokeContract;
type IpcSendChannel = keyof IpcSendContract;
type IpcEventChannel = keyof IpcEventContract;

/** A contract entry's payload type (undefined for a channel that takes none). */
type IpcPayloadOf<E> = "payload" extends keyof E ? E["payload" & keyof E] : undefined;

/** The arguments after the channel: none, an optional payload, or a required one. */
type IpcArgsOf<E> = E extends { payload: infer P }
  ? [payload: P]
  : "payload" extends keyof E
    ? [payload?: IpcPayloadOf<E>]
    : [];

/** What an invoke channel's handler answers (undefined for one with no `reply`). */
type IpcReplyOf<C extends IpcInvokeChannel> = "reply" extends keyof IpcInvokeContract[C]
  ? IpcInvokeContract[C]["reply" & keyof IpcInvokeContract[C]]
  : undefined;
