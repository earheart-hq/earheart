// Retry a synchronous fs call that failed for a reason expected to pass in a
// moment: on Windows an antivirus scan, the search indexer or a sync client
// holding the file (EBUSY, EPERM, EACCES), or a process briefly out of file
// descriptors (EMFILE). The callers are synchronous by contract (settings
// load and save, the small userData stores), so the wait blocks; it is
// bounded to about 100 ms in all.

const DELAYS_MS = [10, 20, 30, 40];

/** @param {number} ms */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `fn`, and run it again after each of `delays` while it throws an error
 * whose code is in `codes`. Any other error, or the last one, is thrown.
 * @template T
 * @param {() => T} fn
 * @param {{ codes: Set<string>, delays?: number[], sleep?: (ms: number) => void }} opts
 * @returns {T}
 */
function retrySync(fn, { codes, delays = DELAYS_MS, sleep = sleepSync }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (attempt >= delays.length || !codes.has(/** @type {any} */ (err)?.code)) throw err;
      sleep(delays[attempt]);
    }
  }
}

module.exports = { retrySync, sleepSync, DELAYS_MS };
