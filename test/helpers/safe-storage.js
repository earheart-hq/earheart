// Electron's safeStorage as the app may use it from Electron 45 on: the async
// methods only. The deprecated sync ones (removed in Electron 46) throw, so a
// test fails if any caller still reaches for them.
//
// `asyncOnly` turns a sync-shaped fake ({ available, backend, encrypt(text)
// → Buffer, decrypt(buffer) → string, reEncrypt?(buffer) → boolean }) into
// that shape; encrypt/decrypt may throw, as a locked keyring does.
function asyncOnly({
  available = () => true,
  backend = () => "gnome_libsecret",
  encrypt,
  decrypt,
  reEncrypt = () => false,
}) {
  const removed = (name) => () => {
    throw new Error(`safeStorage.${name} is deprecated in Electron 45 and removed in 46`);
  };
  return {
    isAsyncEncryptionAvailable: async () => available(),
    getSelectedStorageBackend: () => backend(),
    encryptStringAsync: async (text) => encrypt(text),
    decryptStringAsync: async (buffer) => {
      const result = decrypt(buffer);
      return { shouldReEncrypt: Boolean(reEncrypt(buffer)), result };
    },
    isEncryptionAvailable: removed("isEncryptionAvailable"),
    encryptString: removed("encryptString"),
    decryptString: removed("decryptString"),
  };
}

// A reversible keyring that tags its ciphertext, for tests that only need
// keys and recordings to round-trip.
function keyring({ available = true, backend = "gnome_libsecret" } = {}) {
  return asyncOnly({
    available: () => available,
    backend: () => backend,
    encrypt: (text) => Buffer.from(`k:${text}`),
    decrypt: (buffer) => buffer.toString().slice(2),
  });
}

module.exports = { asyncOnly, keyring };
