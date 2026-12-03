// Remote API keys at rest. settings.json holds each remote service's key
// (`stt.apiKey`, `cleanup.apiKey`, `commands.apiKey`); where the OS offers real secret storage,
// the file holds an Electron safeStorage ciphertext instead (`apiKeyEncrypted`,
// base64) and the plaintext only ever lives in memory.
//
// "Real" is the point: on Linux without a Secret Service (GNOME Keyring,
// KWallet), safeStorage still "encrypts" with a password hardcoded into
// Chromium (backend "basic_text"). That is obfuscation, not protection, so it
// counts as unavailable here: keys stay plaintext (in a 0600 file) and Settings
// says so, instead of implying a protection that isn't there.
//
// Pure helpers over a safeStorage-shaped object, so they can be tested without
// Electron. Only the async safeStorage methods are used (the sync ones are
// deprecated in Electron 45 and gone in 46; data the sync encryptString wrote
// decrypts with decryptStringAsync). safeStorage only answers after app
// `ready`; main/settings.js owns that timing and passes `null` before it.

// The settings sections that carry a remote API key.
const SECRET_SECTIONS = ["stt", "cleanup", "commands"];
const ENCRYPTED_FIELD = "apiKeyEncrypted";

// Linux backends that are not OS-backed secret storage. "unknown" is what
// Electron reports before `ready` or when it couldn't pick one.
/** @type {Set<string>} */
const INSECURE_LINUX_BACKENDS = new Set(["basic_text", "unknown"]);

/**
 * The parts of Electron's safeStorage the status check uses (tests pass a fake).
 * @typedef {Pick<Electron.SafeStorage, "isAsyncEncryptionAvailable" | "encryptStringAsync">
 *   & Partial<Pick<Electron.SafeStorage, "getSelectedStorageBackend">>} StatusSafeStorage
 */

// Whether keys can be encrypted at rest: `{ secure, backend }`. `backend` is
// the Linux storage backend name (null elsewhere); a reason for the UI is
// derived from it (see renderer/settings.js renderKeyStorage). Async: Electron
// 45 deprecated the synchronous safeStorage methods (removed in 46), and
// isAsyncEncryptionAvailable() settles once the async encryptor is up.
/**
 * @param {any} safeStorage - a StatusSafeStorage, or null before app `ready`. `any`: audio-store.js passes it typed
 *   as `object|null`; narrow to `StatusSafeStorage | null | undefined` once that caller is typed.
 * @param {string} platform - process.platform
 * @returns {Promise<{ secure: boolean, backend: string | null }>}
 */
async function storageStatus(safeStorage, platform) {
  let available = false;
  try {
    available = Boolean(await safeStorage?.isAsyncEncryptionAvailable());
  } catch {
    // An exception means the same as "no": keep keys usable in plaintext.
  }
  if (platform !== "linux") return { secure: available, backend: null };
  /** @type {string | null} */
  let backend = null;
  try {
    // Not deprecated, and settled by the availability check above.
    backend = safeStorage?.getSelectedStorageBackend?.() ?? null;
  } catch {
    // Treated like "unknown" below.
  }
  const secure =
    available &&
    Boolean(backend) &&
    !INSECURE_LINUX_BACKENDS.has(/** @type {string} */ (backend)) &&
    !(await usesHardcodedKey(/** @type {StatusSafeStorage} */ (safeStorage)));
  return { secure, backend };
}

// Chromium's Linux ciphertext starts with its key version: "v10" is sealed
// with the password hardcoded into Chromium (what basic_text uses), "v11"
// with a key from the keyring. The async encryptor can name a keyring
// backend yet seal with the hardcoded password when the keyring can't be
// reached (seen under Electron 45 with no Secret Service running), where the
// deprecated isEncryptionAvailable() said no. So one probe encryption per
// safeStorage object decides; the encryptor is set up once per process, so
// the answer holds. A probe that fails proves nothing either way (saving
// reports a key it can't encrypt) and isn't kept.
const HARDCODED_KEY_PREFIX = Buffer.from("v10", "latin1");
/** @type {WeakMap<object, Promise<boolean>>} */
const hardcodedKeyProbes = new WeakMap();

/**
 * @param {Pick<Electron.SafeStorage, "encryptStringAsync">} safeStorage
 * @returns {Promise<boolean>}
 */
function usesHardcodedKey(safeStorage) {
  if (hardcodedKeyProbes.has(safeStorage)) return /** @type {Promise<boolean>} */ (hardcodedKeyProbes.get(safeStorage));
  const probe = (async () => {
    try {
      const blob = await safeStorage.encryptStringAsync("earheart key storage probe");
      return Buffer.from(blob).subarray(0, HARDCODED_KEY_PREFIX.length).equals(HARDCODED_KEY_PREFIX);
    } catch {
      hardcodedKeyProbes.delete(safeStorage);
      return false;
    }
  })();
  hardcodedKeyProbes.set(safeStorage, probe);
  return probe;
}

/**
 * A parsed settings object (JSON from the file or a renderer: unvalidated).
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The stored file's secrets with nothing decrypted: a copy of `stored` whose
// sections never carry the ciphertext field — so nothing downstream, the
// renderer included, can mistake a blob for a key — plus `unreadable`:
// section → its ciphertext. Each such section's key is "" in memory;
// encodeSecrets() writes its ciphertext back until the user enters a new key,
// so a temporarily locked keyring never costs them the stored key. What
// settings use before secure storage has answered.
/**
 * @param {unknown} stored - the parsed settings file
 * @returns {{ stored: any, unreadable: Record<string, string> }}
 */
function lockedSecrets(stored) {
  /** @type {Record<string, string>} */
  const unreadable = {};
  if (!isObject(stored)) return { stored, unreadable };
  const out = { ...stored };
  for (const section of SECRET_SECTIONS) {
    if (!isObject(out[section]) || !Object.hasOwn(out[section], ENCRYPTED_FIELD)) continue;
    const { [ENCRYPTED_FIELD]: blob, ...rest } = out[section];
    out[section] = rest;
    if (typeof blob !== "string" || blob === "") continue;
    rest.apiKey = "";
    unreadable[section] = blob;
  }
  return { stored: out, unreadable };
}

// lockedSecrets(), then each ciphertext decrypted where safeStorage can.
// Returns `{ stored, unreadable, sealed, reEncrypt }`: `unreadable` keeps only
// what could not be decrypted (no safeStorage yet, keyring locked or replaced,
// file from another machine); `sealed` maps each decrypted key to the
// ciphertext it came from, so writes can reuse it without encrypting again;
// `reEncrypt` lists the sections safeStorage asked to re-encrypt
// (`shouldReEncrypt`: the key was rotated, or a stronger one is available).
/**
 * @param {unknown} stored - the parsed settings file
 * @param {Pick<Electron.SafeStorage, "decryptStringAsync"> | null | undefined} safeStorage - null before app `ready`
 * @returns {Promise<{ stored: any, unreadable: Record<string, string>, sealed: Map<string, string>,
 *   reEncrypt: string[] }>}
 */
async function decodeSecrets(stored, safeStorage) {
  const { stored: out, unreadable } = lockedSecrets(stored);
  /** @type {Map<string, string>} */
  const sealed = new Map();
  /** @type {string[]} */
  const reEncrypt = [];
  if (!safeStorage) return { stored: out, unreadable, sealed, reEncrypt };
  for (const [section, blob] of Object.entries(unreadable)) {
    try {
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(blob, "base64"));
      if (typeof result !== "string") throw new Error("no plaintext");
      out[section].apiKey = result;
      delete unreadable[section];
      sealed.set(result, blob);
      if (shouldReEncrypt) reEncrypt.push(section);
    } catch {
      // Stays unreadable: kept on disk, "" in memory.
    }
  }
  return { stored: out, unreadable, sealed, reEncrypt };
}

// Encrypt the keys in `settings` that `sealed` (key → ciphertext) has no
// ciphertext for, and those of the sections in `force` (safeStorage asked
// for re-encryption). Returns a Map of just the new ciphertexts, for the
// caller to merge. A key that fails to encrypt is left out — it is written
// plaintext and reported (encodeSecrets) — and a forced one keeps its old
// ciphertext, which still decrypts. Nothing happens without secure storage.
/**
 * @param {Record<string, any>} settings
 * @param {object} [opts]
 * @param {{secure: boolean}} [opts.status] the key storage's status (settings.keyStorage)
 * @param {{encryptStringAsync(text: string): Promise<Buffer>}} [opts.safeStorage]
 * @param {Map<string, string>} [opts.sealed] key → ciphertext already made
 * @param {string[]} [opts.force] sections to re-encrypt even if sealed
 * @param {(section: string, err: Error) => void} [opts.onError]
 * @returns {Promise<Map<string, string>>}
 */
async function sealSecrets(settings, { status, safeStorage, sealed = new Map(), force = [], onError } = {}) {
  const fresh = new Map();
  if (!status?.secure || !safeStorage || !isObject(settings)) return fresh;
  for (const section of SECRET_SECTIONS) {
    const key = settings[section]?.apiKey;
    if (typeof key !== "string" || key === "" || fresh.has(key)) continue;
    if (sealed.has(key) && !force.includes(section)) continue;
    try {
      fresh.set(key, (await safeStorage.encryptStringAsync(key)).toString("base64"));
    } catch (err) {
      onError?.(section, /** @type {Error} */ (err));
    }
  }
  return fresh;
}

// The on-disk form of `settings` (plaintext keys in memory). Synchronous, so
// a save stays one atomic step: with secure storage each non-empty key is
// written as the ciphertext `sealed` (key → ciphertext, made beforehand by
// sealSecrets) holds for it. A key without one (encrypting it failed, or it
// was never sealed) stays plaintext — it keeps working, as it does without
// secure storage. An empty key whose stored ciphertext was unreadable keeps
// that ciphertext (see lockedSecrets). Returns `{ disk, encrypted,
// unencrypted }`: the sections written as ciphertext, and those written
// plaintext although storage is secure (so Settings must not call them
// encrypted).
/**
 * @param {Record<string, any>} settings
 * @param {object} [opts]
 * @param {{secure: boolean}} [opts.status] the key storage's status (settings.keyStorage)
 * @param {Map<string, string>} [opts.sealed] key → ciphertext (sealSecrets)
 * @param {Record<string, string>} [opts.unreadable] section → ciphertext that could not be decrypted
 */
function encodeSecrets(settings, { status, sealed = new Map(), unreadable = {} } = {}) {
  const disk = { ...settings };
  /** @type {string[]} */
  const encrypted = [];
  /** @type {string[]} */
  const unencrypted = [];
  for (const section of SECRET_SECTIONS) {
    if (!isObject(disk[section])) continue;
    const { [ENCRYPTED_FIELD]: _ignored, ...rest } = disk[section];
    disk[section] = rest;
    const key = typeof rest.apiKey === "string" ? rest.apiKey : "";
    if (key === "") {
      if (unreadable[section]) {
        rest.apiKey = "";
        rest[ENCRYPTED_FIELD] = unreadable[section];
        encrypted.push(section);
      }
      continue;
    }
    if (!status?.secure) continue;
    const blob = sealed.get(key);
    if (blob) {
      rest.apiKey = "";
      rest[ENCRYPTED_FIELD] = blob;
      encrypted.push(section);
    } else {
      unencrypted.push(section);
    }
  }
  return { disk, encrypted, unencrypted };
}

// True when the stored file holds a key in plaintext — what a load with secure
// storage available migrates to ciphertext.
/** @param {unknown} stored - the parsed settings file */
function hasPlaintextSecrets(stored) {
  if (!isObject(stored)) return false;
  return SECRET_SECTIONS.some(
    (section) => typeof stored[section]?.apiKey === "string" && stored[section].apiKey !== ""
  );
}

// What a renderer may see of `settings`: a copy without any section's key,
// plus `keys`, section → whether a key is set. Keys stay in main: the forms
// show "a key is saved", send a new key only when one is typed, and the Test
// buttons use the saved key in main (main/ipc/models.js).
/**
 * @param {IpcSettings} settings
 * @returns {{ settings: IpcSettings, keys: IpcKeyFlags }}
 */
function withoutSecrets(settings) {
  /** @type {IpcKeyFlags} */
  const keys = {};
  if (!isObject(settings)) return { settings, keys };
  const out = { ...settings };
  for (const section of SECRET_SECTIONS) {
    keys[section] = typeof out[section]?.apiKey === "string" && out[section].apiKey !== "";
    if (!isObject(out[section])) continue;
    const { apiKey: _key, [ENCRYPTED_FIELD]: _blob, ...rest } = out[section];
    out[section] = rest;
  }
  return { settings: out, keys };
}

module.exports = {
  SECRET_SECTIONS,
  ENCRYPTED_FIELD,
  storageStatus,
  lockedSecrets,
  decodeSecrets,
  sealSecrets,
  encodeSecrets,
  hasPlaintextSecrets,
  withoutSecrets,
};
