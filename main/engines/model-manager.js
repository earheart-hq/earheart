// Downloads and tracks the in-process models (STT + cleanup).
//
// Everything is keyed off a base directory (Electron's userData/models in the
// app; a temp dir in tests) so this module is unit-testable against a local
// HTTP server. Downloads go through util/http-fetch.js: Electron's net.fetch in
// the app (system proxy, OS trust store), Node's fetch in tests.
//
// Each file is streamed to `<name>.part`, with resume metadata in
// `<name>.part.json`, then validated against its configured size (or, for a
// custom file without one, the size the server announced) and optional
// SHA-256 checksum or git blob id before being renamed into place — so a
// half-finished download never looks complete. A transfer that receives no
// bytes for a while fails as stalled, a download that cannot fit is refused
// up front, and a disk that fills mid-stream is reported in plain words (see
// util/download-guard.js). A model counts as installed once every file
// is present and a `.complete` marker has been written; see isInstalled() for
// how the marker's sizes and definition identity are checked.

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const { totalBytes, assertPathSegment } = require("./registry");
const { httpFetch } = require("../util/http-fetch");
const guard = require("../util/download-guard");

/** @import { ModelDef, ModelFile } from "./registry" */

/**
 * Where a file's partial download and its resume metadata live.
 * @typedef {{ part: string, meta: string }} PartialPaths
 */

/**
 * A partial's resume metadata, as read back from untrusted on-disk JSON.
 * @typedef {object} PartialMetadata
 * @property {unknown} [url]
 * @property {unknown} [expectedBytes]
 * @property {unknown} [etag]
 * @property {unknown} [lastModified]
 * @property {unknown} [totalBytes]
 */

/**
 * A partial download that is worth resuming.
 * @typedef {PartialPaths & { size: number, metadata: PartialMetadata }} PartialDownload
 */

/** @typedef {(dir: string) => Promise<{ bavail: number|bigint, bsize: number|bigint }>} StatfsProbe */

/**
 * @typedef {object} DownloadOptions
 * @property {(p: { received: number, total: number, fraction: number, file: string | null }) => void} [onProgress]
 *   - `file` is null on the final event and when no file is left to fetch
 * @property {AbortSignal} [signal]
 * @property {number} [idleTimeoutMs] - fail a transfer that receives nothing for this long
 * @property {StatfsProbe} [statfs] - free-space probe, for tests
 */

const MARKER = ".complete";

/**
 * @param {string} baseDir
 * @param {ModelDef} model
 */
function modelDir(baseDir, model) {
  const kind = assertPathSegment(model.kind, "kind");
  const id = assertPathSegment(model.id, "id");
  return path.join(baseDir, kind, id);
}

/**
 * @param {string} baseDir
 * @param {ModelDef} model
 * @param {ModelFile} file
 */
function filePath(baseDir, model, file) {
  return path.join(modelDir(baseDir, model), assertPathSegment(file.name, "filename"));
}

/**
 * @param {string} dest
 * @returns {PartialPaths}
 */
function partialPaths(dest) {
  const part = `${dest}.part`;
  return { part, meta: `${part}.json` };
}

// Identity of a definition's files. A custom model keeps its id across
// upstream re-uploads (the id has no commit), so this, not the id, tells
// whether the bytes on disk belong to the current definition. A file with a
// checksum is identified by its name and checksum alone, so re-pinning a
// built-in to a new commit with byte-identical files keeps its install; a file
// without one falls back to its URL (which pins the resolved commit) and size.
// Labels and notes are left out so a copy edit never invalidates a multi-GB
// install, and files are taken in name order because a re-listing may return
// the same files in another order.
/** @param {ModelDef} model */
function definitionFingerprint(model) {
  const files = (model.files || [])
    .map((f) =>
      f.sha256 ? { name: f.name, sha256: f.sha256 } : { name: f.name, url: f.url ?? null, bytes: f.bytes ?? null }
    )
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

// Read the completion marker. Returns { sizes, fingerprint }: the recorded
// {name: size} map (empty for a legacy pre-size marker) and the definition
// fingerprint (undefined for a marker written before fingerprints), or null
// when no marker is present.
/**
 * @param {string} dir
 * @returns {{ sizes: Record<string, number>, fingerprint?: string } | null}
 */
function readMarker(dir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(dir, MARKER), "utf8");
  } catch {
    return null; // no marker: not installed
  }
  if (!raw) return { sizes: {} }; // legacy empty marker: presence-only
  try {
    const parsed = JSON.parse(raw);
    return {
      sizes: parsed?.files || {},
      fingerprint: typeof parsed?.fingerprint === "string" ? parsed.fingerprint : undefined,
    };
  } catch {
    return { sizes: {} };
  }
}

/**
 * True once the completion marker exists and every file is on disk at the size
 * recorded when it was downloaded (including custom files without a configured
 * `bytes` value). A finished file that was later truncated is not installed.
 * A marker that records a definition fingerprint must match the current
 * definition; one written before
 * fingerprints existed is trusted, so upgrading never forces a re-download.
 * @param {string} baseDir
 * @param {ModelDef} model
 * @returns {boolean}
 */
function isInstalled(baseDir, model) {
  // A model whose id or filenames can't name a path inside the managed
  // directory is never installed; answer false rather than throwing so one
  // bad entry can't take down a whole model listing.
  let dir;
  try {
    dir = modelDir(baseDir, model);
  } catch {
    return false;
  }
  const marker = readMarker(dir);
  if (marker === null) return false;
  if (marker.fingerprint !== undefined && marker.fingerprint !== definitionFingerprint(model)) {
    return false; // bytes from a different revision of this id
  }
  const sizes = marker.sizes;
  return model.files.every((f) => {
    let p;
    try {
      p = filePath(baseDir, model, f);
    } catch {
      return false;
    }
    const expected = sizes[f.name];
    if (expected === undefined) return fs.existsSync(p); // legacy marker
    try {
      return fs.statSync(p).size === expected;
    } catch {
      return false; // missing or unreadable
    }
  });
}

// The marker goes first, on its own: a delete that fails part-way (a file
// still locked on Windows) then leaves a model that reads "not installed" and
// re-downloads, never a marker over missing files. Retries ride out the
// moment a just-exited worker's handles take to close on Windows.
/**
 * Free a model's disk space.
 * @param {string} baseDir
 * @param {ModelDef} model
 */
async function remove(baseDir, model) {
  const dir = modelDir(baseDir, model);
  await fsp.rm(path.join(dir, MARKER), { force: true });
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

// A pass-through stream that counts and hashes bytes as they are written. With
// a `limit`, the stream fails as soon as more than that many bytes arrive (the
// error has `oversize` set): a host that never stops sending must not fill the
// disk before the size check after the stream can run.
/**
 * @param {(bytes: number) => void} onChunk
 * @param {crypto.Hash | null} hash
 * @param {number | null} [limit]
 */
function makeMeter(onChunk, hash, limit = null) {
  let seen = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      seen += chunk.length;
      if (limit !== null && seen > limit) {
        cb(Object.assign(new Error("more bytes than expected"), { oversize: true }));
        return;
      }
      hash?.update(chunk);
      onChunk(chunk.length);
      cb(null, chunk);
    },
  });
}

/**
 * @param {string} filename
 * @param {crypto.Hash} hash
 * @param {AbortSignal} [signal]
 */
async function updateHashFromFile(filename, hash, signal) {
  signal?.throwIfAborted();
  for await (const chunk of fs.createReadStream(filename)) {
    signal?.throwIfAborted();
    hash.update(chunk);
  }
  signal?.throwIfAborted();
}

/** @param {string} filename @param {AbortSignal} [signal] */
async function hashFile(filename, signal) {
  const hash = crypto.createHash("sha256");
  await updateHashFromFile(filename, hash, signal);
  return hash.digest("hex");
}

// A file's git blob id, sha1("blob <size>\0" + bytes): what the Hugging Face
// tree API reports as `oid` for a file kept in git rather than LFS (small
// files such as tokens.txt), which have no published sha256.
/** @param {string} filename @param {AbortSignal} [signal] */
async function gitBlobSha1Of(filename, signal) {
  const { size } = await fsp.stat(filename);
  const hash = crypto.createHash("sha1").update(`blob ${size}\0`);
  await updateHashFromFile(filename, hash, signal);
  return hash.digest("hex");
}

/**
 * @param {string} filename
 * @param {ModelFile} file
 * @param {AbortSignal} [signal]
 */
async function verifyFile(filename, file, signal) {
  let stat;
  try {
    stat = await fsp.stat(filename);
  } catch {
    return false;
  }
  if (file.bytes && stat.size !== file.bytes) return false;
  if (file.sha256 && (await hashFile(filename, signal)) !== file.sha256) return false;
  if (file.gitBlobSha1 && (await gitBlobSha1Of(filename, signal)) !== file.gitBlobSha1) return false;
  return true;
}

/** @param {PartialPaths} paths */
async function discardPartial(paths) {
  await Promise.all([fsp.rm(paths.part, { force: true }), fsp.rm(paths.meta, { force: true })]);
}

/**
 * @param {string} dest
 * @param {ModelFile} file
 * @returns {Promise<PartialDownload | null>}
 */
async function readPartial(dest, file) {
  const paths = partialPaths(dest);
  let stat;
  /** @type {PartialMetadata | null} */
  let meta;
  try {
    [stat, meta] = await Promise.all([fsp.stat(paths.part), fsp.readFile(paths.meta, "utf8").then(JSON.parse)]);
  } catch {
    await discardPartial(paths);
    return null;
  }
  const expectedBytes = file.bytes || null;
  if (
    !meta ||
    meta.url !== file.url ||
    meta.expectedBytes !== expectedBytes ||
    stat.size <= 0 ||
    (expectedBytes && stat.size > expectedBytes) ||
    (!file.sha256 && !ifRangeValue(meta))
  ) {
    await discardPartial(paths);
    return null;
  }
  return { ...paths, size: stat.size, metadata: meta };
}

/**
 * @param {Response} res
 * @param {ModelFile} file
 * @param {number | null} totalBytesHint
 */
function responseMetadata(res, file, totalBytesHint) {
  return {
    url: file.url,
    expectedBytes: file.bytes || null,
    etag: res.headers.get("etag") || null,
    lastModified: res.headers.get("last-modified") || null,
    totalBytes: file.bytes || totalBytesHint || null,
  };
}

// The validators recorded in a partial's metadata, or null where absent or
// not a string (the metadata file is untrusted on-disk JSON).
/** @param {PartialMetadata} metadata */
function validators(metadata) {
  return {
    etag: typeof metadata.etag === "string" ? metadata.etag : null,
    lastModified: typeof metadata.lastModified === "string" ? metadata.lastModified : null,
  };
}

/** @param {PartialMetadata} metadata */
function ifRangeValue(metadata) {
  // RFC 9110 forbids weak entity tags in If-Range. Last-Modified is the next
  // best validator; with neither, the final SHA-256 still prevents installation
  // of bytes combined from incompatible representations.
  const { etag, lastModified } = validators(metadata);
  if (etag && !etag.startsWith("W/")) return etag;
  return lastModified;
}

/** @param {string | null} value - a Content-Range header */
function parseContentRange(value) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value || "");
  if (!match) return null;
  return { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) };
}

/**
 * @param {Response} res
 * @param {PartialDownload} partial
 * @param {ModelFile} file
 */
function resumedResponseIsCompatible(res, partial, file) {
  const range = parseContentRange(res.headers.get("content-range"));
  if (!range || range.start !== partial.size || range.end < range.start) return false;
  if (file.bytes && range.total !== file.bytes) return false;
  if (partial.metadata.totalBytes && range.total !== partial.metadata.totalBytes) return false;

  const { etag: oldEtag, lastModified: oldModified } = validators(partial.metadata);
  const strongEtag = oldEtag && !oldEtag.startsWith("W/");
  if (strongEtag && res.headers.get("etag") !== oldEtag) return false;
  if (!strongEtag && oldModified && res.headers.get("last-modified") !== oldModified) {
    return false;
  }
  // A weak ETag cannot go in If-Range, but it is still useful as a consistency
  // check when Last-Modified is unavailable.
  if (!strongEtag && !oldModified && oldEtag && res.headers.get("etag") !== oldEtag) {
    return false;
  }
  return true;
}

/** @param {ModelFile} file @param {Response} res */
function httpError(file, res) {
  return guard.downloadError("DOWNLOAD_HTTP", `Download failed for ${file.name}: HTTP ${res.status}`, {
    status: res.status,
  });
}

// The request for a file. A rejection before any response (offline, DNS, a
// refused connection) is DOWNLOAD_UNREACHABLE; a cancel or the idle
// watchdog's abort is passed through untouched, for the caller to tell apart.
/**
 * @param {ModelFile} file
 * @param {RequestInit} init
 */
async function request(file, init) {
  try {
    return await httpFetch(file.url, init);
  } catch (err) {
    if (init.signal?.aborted) throw err;
    throw guard.downloadError(
      "DOWNLOAD_UNREACHABLE",
      `Download failed for ${file.name}: ${/** @type {Error} */ (err)?.message}`,
      {},
      err
    );
  }
}

/** @param {PartialPaths} paths @param {string} dest */
async function installPart(paths, dest) {
  await fsp.rename(paths.part, dest); // atomic: only a verified file lands in place
  await fsp.rm(paths.meta, { force: true });
}

/** @param {ModelFile} file @param {AbortSignal} [signal] */
async function fetchFull(file, signal) {
  const res = await request(file, { signal });
  if (res.status !== 200 || !res.body) throw httpError(file, res);
  return res;
}

// A crash can happen after the last byte lands but before verification and
// rename. Finish that work locally instead of issuing an unsatisfiable range.
// Returns { installed } when the partial was the whole verified file, else the
// partial still worth resuming (null once a corrupted one is discarded).
/**
 * @param {PartialPaths} paths
 * @param {string} dest
 * @param {ModelFile} file
 * @param {PartialDownload | null} partial
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ installed: true, partial?: undefined } | { installed?: undefined, partial: PartialDownload | null }>}
 */
async function finalizePartial(paths, dest, file, partial, signal) {
  if (!(partial && file.bytes && partial.size === file.bytes)) return { partial };
  if (await verifyFile(paths.part, file, signal)) {
    signal?.throwIfAborted();
    await installPart(paths, dest);
    return { installed: true };
  }
  await discardPartial(paths);
  return { partial: null };
}

// Request the rest of a partial (Range + If-Range), or the whole file when
// there is none or the server cannot honour the range. Returns the response
// and the byte offset its body starts at (0 means it replaces the partial).
/**
 * @param {PartialPaths} paths
 * @param {ModelFile} file
 * @param {PartialDownload | null} partial
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ res: Response, offset: number }>}
 */
async function openResumableFetch(paths, file, partial, signal) {
  if (!partial) return { res: await fetchFull(file, signal), offset: 0 };

  /** @type {Record<string, string>} */
  const headers = { Range: `bytes=${partial.size}-` };
  const validator = ifRangeValue(partial.metadata);
  if (validator) headers["If-Range"] = validator;
  const res = await request(file, { headers, signal });

  if (res.status === 206 && resumedResponseIsCompatible(res, partial, file)) {
    return { res, offset: partial.size };
  } else if (res.status === 200 && res.body) {
    // The host ignored Range or If-Range detected changed content. The body
    // is already a complete representation, so safely truncate rather than
    // append (and avoid wasting it on a second request).
    return { res, offset: 0 };
  } else if (res.status === 206 || res.status === 416) {
    // Malformed ranges, 416, or a changed validator on a non-compliant 206
    // invalidate the partial. Cancel that body and explicitly fetch afresh.
    await res.body?.cancel().catch(() => {});
    await discardPartial(paths);
    return { res: await fetchFull(file, signal), offset: 0 };
  } else {
    // A temporary HTTP error says nothing about the partial's validity. Keep
    // it for the next attempt just as we do for a dropped connection.
    await res.body?.cancel().catch(() => {});
    throw httpError(file, res);
  }
}

// The whole file's size as this response announces it: the Content-Range
// total of a resumed body, or the Content-Length of a full one. A
// Content-Length counts encoded bytes, so it says nothing once fetch has
// decoded a compressed body.
/**
 * @param {Response} res
 * @param {number} offset
 * @returns {number | null}
 */
function announcedTotal(res, offset) {
  if (offset) return parseContentRange(res.headers.get("content-range"))?.total || null;
  const encoding = (res.headers.get("content-encoding") || "identity").toLowerCase();
  const length = res.headers.get("content-length");
  if (encoding !== "identity" || length === null || !/^\d+$/.test(length.trim())) return null;
  return Number(length); // 0 is a real size: an empty file
}

// A response body's chunks, a failure to read them (the connection lost
// mid-transfer) coded DOWNLOAD_UNREACHABLE. Only the read side: a write
// failure (ENOSPC) or an oversize body keeps its own error, and a cancel or
// the idle watchdog's abort passes through.
/**
 * @param {ModelFile} file
 * @param {NonNullable<Response["body"]>} body
 * @param {AbortSignal} [signal]
 */
async function* bodyChunks(file, body, signal) {
  try {
    for await (const chunk of Readable.fromWeb(body)) yield chunk;
  } catch (err) {
    if (signal?.aborted) throw err;
    throw guard.downloadError(
      "DOWNLOAD_UNREACHABLE",
      `Download failed for ${file.name}: ${/** @type {Error} */ (err)?.message}`,
      {},
      err
    );
  }
}

// Stream the response into the .part file (appending at a non-zero offset),
// then check the whole file's size and checksum. `hash` already holds the
// partial's prefix; a full response starts it over. Bad bytes are discarded.
// A custom file without a configured size is held to the size the server
// announces; one whose size nobody states could never be verified, so it is
// refused rather than streamed without a cap.
/**
 * @param {PartialPaths} paths
 * @param {ModelFile} file
 * @param {{ res: Response, offset: number, hash: crypto.Hash | null, onSize: (bytes: number) => void,
 *   onChunk: () => void, signal?: AbortSignal, statfs?: StatfsProbe }} opts
 */
async function streamAndVerify(paths, file, { res, offset, hash, onSize, onChunk, signal, statfs }) {
  if (!res.body) throw httpError(file, res);
  // A full response replaces, rather than extends, any previously hashed prefix.
  if (!offset && hash) hash = crypto.createHash("sha256");
  const responseTotal = announcedTotal(res, offset);
  const expected = file.bytes || responseTotal;
  try {
    if (expected === null) {
      throw guard.downloadError(
        "DOWNLOAD_NO_SIZE",
        `Download failed for ${file.name}: the server did not say how large the file is`
      );
    }
    if (!file.bytes) await guard.ensureFreeSpace(path.dirname(paths.part), expected - offset, { statfs });
  } catch (err) {
    await res.body.cancel().catch(() => {});
    throw err;
  }
  await fsp.writeFile(paths.meta, JSON.stringify(responseMetadata(res, file, responseTotal)));

  let streamed = 0;
  try {
    await pipeline(
      bodyChunks(file, res.body, signal),
      makeMeter(
        (n) => {
          onChunk();
          streamed += n;
          onSize(offset + streamed);
        },
        hash,
        expected - offset
      ),
      fs.createWriteStream(paths.part, { flags: offset ? "a" : "w" }),
      { signal }
    );
  } catch (err) {
    if (!(/** @type {{ oversize?: boolean } | undefined} */ (err)?.oversize)) throw err;
    await discardPartial(paths);
    throw guard.downloadError("DOWNLOAD_CHECKSUM", `Size mismatch for ${file.name}`);
  }

  const actualSize = (await fsp.stat(paths.part)).size;
  if (actualSize !== expected) {
    await discardPartial(paths);
    throw guard.downloadError("DOWNLOAD_CHECKSUM", `Size mismatch for ${file.name}`);
  }
  signal?.throwIfAborted();
  if (
    (hash && hash.digest("hex") !== file.sha256) ||
    (file.gitBlobSha1 && (await gitBlobSha1Of(paths.part, signal)) !== file.gitBlobSha1)
  ) {
    await discardPartial(paths);
    throw guard.downloadError("DOWNLOAD_CHECKSUM", `Checksum mismatch for ${file.name}`);
  }
  signal?.throwIfAborted();
}

/**
 * @param {string} baseDir
 * @param {ModelDef} model
 * @param {ModelFile} file
 * @param {{ partial: PartialDownload | null, onSize: (bytes: number) => void, signal?: AbortSignal,
 *   idleTimeoutMs: number, statfs?: StatfsProbe }} opts
 */
async function downloadFile(baseDir, model, file, { partial, onSize, signal, idleTimeoutMs, statfs }) {
  const dir = modelDir(baseDir, model);
  await fsp.mkdir(dir, { recursive: true });
  const dest = filePath(baseDir, model, file);
  const paths = partialPaths(dest);

  const finalized = await finalizePartial(paths, dest, file, partial, signal);
  if (finalized.installed) return;
  partial = finalized.partial;

  const hash = file.sha256 ? crypto.createHash("sha256") : null;
  if (hash && partial) await updateHashFromFile(paths.part, hash, signal);

  // Armed from the request on (a host that never answers stalls too) and
  // re-armed by every chunk; hashing a partial beforehand is not timed.
  const watchdog = guard.idleWatchdog(idleTimeoutMs, signal);
  try {
    const { res, offset } = await openResumableFetch(paths, file, partial, watchdog.signal);
    await streamAndVerify(paths, file, {
      res,
      offset,
      hash,
      onSize,
      onChunk: watchdog.touch,
      signal: watchdog.signal,
      statfs,
    });
  } catch (err) {
    if (watchdog.stalled) throw guard.stalledError(idleTimeoutMs);
    throw err;
  } finally {
    watchdog.stop();
  }
  await installPart(paths, dest);
}

/**
 * Download every file of a model, reporting aggregate progress.
 *
 * Failed, stalled or cancelled transfers leave valid partial state for the
 * next retry; incompatible state is discarded and downloaded afresh. Progress
 * credits all reusable on-disk bytes in its first event and never moves
 * backward. Files are installed only after their exact size and configured
 * checksum are verified. A download whose remaining bytes won't fit on the
 * disk is refused before any request.
 *
 * @param {string} baseDir
 * @param {ModelDef} model - a registry entry
 * @param {DownloadOptions} [opts]
 */
async function download(baseDir, model, opts = {}) {
  try {
    return await downloadModel(baseDir, model, opts);
  } catch (err) {
    throw guard.asWriteRefused(guard.asDiskFull(err));
  }
}

/** @param {string} baseDir @param {ModelDef} model @param {DownloadOptions} opts */
async function downloadModel(baseDir, model, { onProgress, signal, idleTimeoutMs = guard.DOWNLOAD_IDLE_MS, statfs }) {
  // Every file lands in one flat directory: two with the same name (from
  // different folders of a repo) would overwrite each other — case-blind,
  // as the macOS and Windows filesystems are.
  const names = new Set();
  for (const file of model.files) {
    const key = String(file.name).toLowerCase();
    if (names.has(key)) {
      throw guard.downloadError("DOWNLOAD_NAME_CLASH", `Two files of this model have the same name: ${file.name}`);
    }
    names.add(key);
  }

  // Catalog sizes are exact; custom files may omit size metadata. Clamp below
  // 100% until every file has been verified and the completion marker written.
  const total = totalBytes(model) || 1;
  let received = 0;
  const report = (/** @type {string | null} */ file) =>
    onProgress?.({
      received,
      total,
      fraction: Math.min(received / total, 0.999),
      file,
    });

  // Validate and credit everything reusable before the first progress event.
  // This makes a resumed setup open at its real on-disk byte count rather than
  // briefly flashing zero. Credits are high-water marks: if a server forces a
  // safe restart, fresh bytes do not make aggregate progress move backward.
  /** @type {{ complete: boolean, partial: PartialDownload | null, credit: number }[]} */
  const reusable = [];
  for (const file of model.files) {
    const dest = filePath(baseDir, model, file);
    if (fs.existsSync(dest)) {
      if (await verifyFile(dest, file, signal)) {
        const size = fs.statSync(dest).size;
        reusable.push({ complete: true, partial: null, credit: size });
        received += size;
        continue;
      }
      await fsp.rm(dest, { force: true });
    }
    const partial = await readPartial(dest, file);
    const credit = partial?.size || 0;
    reusable.push({ complete: false, partial, credit });
    received += credit;
  }
  if (received) report(model.files.find((_, i) => !reusable[i].complete)?.name || null);

  // Only the bytes still to fetch need room; a size-less custom file is
  // checked once its response announces a size.
  const dir = modelDir(baseDir, model);
  await fsp.mkdir(dir, { recursive: true });
  await guard.ensureFreeSpace(dir, totalBytes(model) - received, { statfs });

  for (let i = 0; i < model.files.length; i++) {
    const file = model.files[i];
    const state = reusable[i];
    if (state.complete) continue;
    await downloadFile(baseDir, model, file, {
      signal,
      idleTimeoutMs,
      statfs,
      partial: state.partial,
      onSize: (size) => {
        if (size <= state.credit) return;
        received += size - state.credit;
        state.credit = size;
        report(file.name);
      },
    });
  }

  // Save verified sizes and definition identity for isInstalled().
  /** @type {Record<string, number>} */
  const sizes = {};
  for (const file of model.files) {
    sizes[file.name] = fs.statSync(filePath(baseDir, model, file)).size;
  }
  signal?.throwIfAborted();
  const marker = path.join(modelDir(baseDir, model), MARKER);
  await fsp.writeFile(marker, JSON.stringify({ files: sizes, fingerprint: definitionFingerprint(model) }));
  if (signal?.aborted) {
    await fsp.rm(marker, { force: true });
    signal.throwIfAborted();
  }
  onProgress?.({ received: total, total, fraction: 1, file: null });
}

module.exports = {
  modelDir,
  filePath,
  isInstalled,
  definitionFingerprint,
  remove,
  download,
  MARKER,
};
