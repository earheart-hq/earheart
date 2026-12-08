// Discover the model files in a Hugging Face repo, so a user can add a custom
// model by pasting a repo URL (or a bare owner/model) instead of waiting for it
// to be added to the built-in registry. Pure (takes a `fetch`), no Electron
// deps, so it's unit-testable against a stub.
//
// Two discoverers, one per model kind:
//   - listGgufQuants   cleanup GGUFs for node-llama-cpp, grouped by quantization
//   - listSttVariants  sherpa-onnx transducer bundles (encoder/decoder/joiner
//                      .onnx + tokens.txt) and Whisper exports, grouped by
//                      precision (int8/fp16/…); other families are refused
// Both return the same shape ({ repo, commit, recommended, variants }) so the
// IPC layer and the settings UI treat the two kinds identically.
//
// Built-in models are pinned to an immutable commit + sha256 (see
// engines/registry.js). Custom Hugging Face files use the published LFS
// sha256 when available (and, for small files kept in git rather than LFS,
// their git blob id); we still pin the resolved commit so the download is
// reproducible, and we surface gated/private/404 errors clearly.

const { userError } = require("../error-text");
const { COHERE_MODEL_TYPE } = require("../engines/cohere");

const HF_HOSTS = new Set(["huggingface.co", "hf.co"]);
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/**
 * The fetch the discoverers take: util/http-fetch.js in the app, a stub in tests.
 * @typedef {(url: string, init?: RequestInit) => Promise<Response>} HfFetch
 */
/**
 * A repo as parseRepoInput reads it from a paste.
 * @typedef {{ owner: string, repo: string, ref?: string }} RepoId
 */
/**
 * One entry of the Hub's tree listing (its JSON, as far as it is read here).
 * @typedef {{ type?: string, path: string, size?: number, oid?: string, lfs?: { oid?: string, size?: number } }} HubTreeEntry
 */
/**
 * A file of the repo pinned to its commit, with what lets us verify it.
 * @typedef {{ path: string, name: string, bytes: number, sha256?: string, gitBlobSha1?: string }} TreeFile
 */
/**
 * A file of a variant: downloadable from the pinned commit.
 * @typedef {{ name: string, url: string, bytes?: number, sha256?: string, gitBlobSha1?: string }} VariantFile
 */
/**
 * The sherpa-onnx file map an STT variant carries (no joiner for Whisper).
 * @typedef {{ encoder: string, decoder: string, joiner?: string, tokens: string, modelType: string }} SherpaMap
 */
/**
 * One downloadable model a repo offers: a quantization or a precision.
 * @typedef {{ label: string, totalBytes: number, files: VariantFile[], sherpa?: SherpaMap }} Variant
 */
/**
 * What both discoverers return.
 * @typedef {{ repo: string, commit: string, recommended: string | null, variants: Variant[] }} HfListing
 */

// A refusal written for the user (a bad paste, a repo Earheart can't use),
// by its key (main/error-text.js KEYS), so Settings shows it translated; any
// other error there gets the generic text, its message going to the log.
/** @param {string} key @param {Record<string, string | number>} [params] */
const refused = (key, params) => userError("HF_REFUSED", key, params);

// A failure Settings words by its code, translated (main/error-text.js):
// HF_GATED, HF_NOT_FOUND, HF_RATE_LIMITED, or HF_HTTP with `params.status`.
// The English message is for the log.
/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, string | number>} [params]
 */
const coded = (code, message, params = {}) => Object.assign(new Error(message), { code, params });

// Where "Browse Hugging Face" sends the user: the model hub narrowed to repos
// the discoverers below can turn into a working model, trending first.
//
// Cleanup: chat GGUFs up to 12B parameters (the largest built-in). Filter on
// the "conversational" tag, not pipeline_tag=text-generation — the hub files
// Gemma 3 4B/12B GGUFs under image-text-to-text, and node-llama-cpp runs
// their text model fine, so the pipeline filter would hide two of the three
// built-in families. The size cap keeps 27B+ models that can't clean up a
// dictation in-process on a laptop out of the list.
//
// STT: sherpa-onnx exports carry no library tag, so this is a name search.
// A bare "sherpa-onnx" matches ~550 repos, mostly streaming, CTC, TTS and
// build artifacts the offline recognizer can't load; "…-nemo-parakeet-tdt"
// is the Parakeet TDT family used by most built-ins, and nearly every hit is
// a transducer bundle that loads.
/** @type {Record<string, string>} */
const HF_SEARCH = {
  cleanup:
    "https://huggingface.co/models?library=gguf&other=conversational" + "&num_parameters=min:0,max:12B&sort=trending",
  stt: "https://huggingface.co/models?search=sherpa-onnx-nemo-parakeet-tdt&sort=trending",
};

/**
 * The Hugging Face search page for models Earheart can run as `kind`.
 * @param {string} kind
 * @returns {string}
 */
function searchUrl(kind) {
  const url = Object.hasOwn(HF_SEARCH, kind) ? HF_SEARCH[kind] : null;
  if (!url) throw refused("error.unknownModelKind", { kind: String(kind) });
  return url;
}

/**
 * Parse what the user pasted into { owner, repo, ref }. Accepts a bare
 * "owner/model" (what the Hugging Face site shows as the repo name), the repo
 * page URL, /tree/<ref>, /blob/<ref>/<path>, /resolve/<ref>/<path>, the
 * /models/<owner>/<repo> form, and scheme-less "huggingface.co/owner/model".
 * Throws a user-facing error otherwise.
 * @param {string | undefined} input
 * @returns {{ owner: string, repo: string, ref: string | undefined }}
 */
function parseRepoInput(input) {
  let raw = (input || "").trim();
  if (!raw) throw refused("error.hfPasteRepo");
  // Bare "owner/model" — exactly two path segments, no host, no scheme.
  if (/^[\w.-]+\/[\w.-]+$/.test(raw)) {
    const [owner, repo] = raw.split("/");
    // "." and ".." would be resolved away inside the API and download URLs
    // built from them, pointing those at some other path on the host.
    if (/^\.+$/.test(owner) || /^\.+$/.test(repo)) {
      throw refused("error.hfNotRepo", { input: raw });
    }
    return { owner, repo, ref: undefined };
  }
  // "huggingface.co/owner/model" pasted without the scheme.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw refused("error.hfNotRepo", { input: /** @type {string} */ (input).trim() });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw refused("error.hfHttpsOnly");
  }
  if (!HF_HOSTS.has(url.hostname.replace(/^www\./, ""))) {
    throw refused("error.hfHostOnly");
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === "models") parts.shift(); // /models/<owner>/<repo>
  if (parts.length < 2) {
    throw refused("error.hfRepoPath");
  }
  const [owner, repo] = parts;
  let ref;
  if (["tree", "blob", "resolve"].includes(parts[2]) && parts[3]) {
    try {
      ref = decodeURIComponent(parts[3]);
    } catch {
      throw refused("error.hfNotRepo", { input: /** @type {string} */ (input).trim() });
    }
  }
  return { owner, repo, ref };
}

/**
 * @param {HfFetch} fetchImpl
 * @param {string} url
 * @param {AbortSignal} [signal]
 * @param {number} [timeoutMs]
 * @returns {Promise<any>} the parsed JSON body
 */
async function hfJson(fetchImpl, url, signal, timeoutMs) {
  return (await hfPage(fetchImpl, url, signal, timeoutMs)).body;
}

// The URL of a `Link: <…>; rel="next"` header, or null.
/**
 * @param {string | null | undefined} header
 * @returns {string | null}
 */
function nextLink(header) {
  for (const part of String(header || "").split(",")) {
    const m = part.match(/^\s*<([^>]*)>\s*;(.*)$/);
    if (m && /(^|;)\s*rel="?next"?\s*(;|$)/i.test(m[2])) return m[1];
  }
  return null;
}

// One JSON response: its body and the next page's URL from the Link header.
/**
 * @param {HfFetch} fetchImpl
 * @param {string} url
 * @param {AbortSignal} [signal]
 * @param {number} [timeoutMs]
 * @returns {Promise<{ body: any, next: string | null }>} `body` is the parsed, unvalidated JSON
 */
async function hfPage(fetchImpl, url, signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  // Our own timer fired (not the caller's signal): report the timeout instead
  // of the error the abort surfaced as.
  const timedOut = () => timeout.signal.aborted && !signal?.aborted;
  /** @param {string} key */
  const failure = (key) => refused(timedOut() ? "error.hfTimeout" : key);
  // Two catches on purpose: one try around both phases would re-translate the
  // gated / not-found / HTTP status errors thrown between them.
  try {
    let res;
    try {
      res = await fetchImpl(url, {
        signal: requestSignal,
        headers: { Accept: "application/json" },
      });
    } catch (err) {
      if (timedOut()) throw failure("error.hfTimeout");
      // The message quotes the foreign error, so it is for the log; a window
      // gets the transport text by its key (error-text.js). The caller's own
      // cancel stays uncoded.
      const unreachable = new Error(`Could not reach Hugging Face: ${/** @type {Error} */ (err).message}`, {
        cause: err,
      });
      if (signal?.aborted) throw unreachable;
      throw Object.assign(unreachable, {
        code: "SERVICE_UNREACHABLE",
        i18n: { key: "error.serviceUnreachable", params: { host: new URL(url).host } },
      });
    }
    if (res.status === 401 || res.status === 403) {
      throw coded("HF_GATED", "This repository is gated or private — Earheart can only download public models");
    }
    if (res.status === 404) throw coded("HF_NOT_FOUND", "Model repository not found on Hugging Face");
    if (res.status === 429) {
      throw coded("HF_RATE_LIMITED", "Hugging Face returned HTTP 429", { status: 429 });
    }
    if (!res.ok) throw coded("HF_HTTP", `Hugging Face returned HTTP ${res.status}`, { status: res.status });
    try {
      const body = await res.json();
      return { body, next: nextLink(res.headers?.get?.("link")) };
    } catch {
      throw failure("error.hfBadReply");
    }
  } finally {
    clearTimeout(timer);
  }
}

// Fetch a repo's file listing pinned to an immutable commit, so the files we
// download match what we listed even if the repo is updated in between.
// Returns { commit, files: [{ path, name, bytes, sha256 }] }.
/**
 * @param {RepoId} id
 * @param {HfFetch} fetchImpl
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts]
 * @returns {Promise<{ commit: string, files: TreeFile[] }>}
 */
async function repoTree({ owner, repo, ref }, fetchImpl, { signal, timeoutMs } = {}) {
  const base = `https://huggingface.co/api/models/${owner}/${repo}`;
  const info = await hfJson(fetchImpl, ref ? `${base}/revision/${encodeURIComponent(ref)}` : base, signal, timeoutMs);
  if (info.gated) {
    throw coded("HF_GATED", "This repository is gated — Earheart can only download public models");
  }
  // The commit everything below is pinned to. Never fall back to the ref or a
  // branch name: a branch can move between listing and download, or between a
  // partial download and its resume, and a non-LFS file has no hash to catch it.
  const commit = info.sha;
  if (typeof commit !== "string" || !/^[\da-f]{40}$/i.test(commit)) {
    throw refused("error.hfNoCommit");
  }
  const tree = await treePages(
    fetchImpl,
    `${base}/tree/${encodeURIComponent(commit)}?recursive=true`,
    signal,
    timeoutMs
  );
  const files = tree
    .filter((e) => e && e.type === "file")
    .map((e) => ({
      path: e.path,
      name: /** @type {string} */ (e.path.split("/").pop()),
      bytes: e.size || e.lfs?.size || 0,
      ...checksumsOf(e),
    }));
  return { commit, files };
}

// What a tree entry lets us verify. An LFS file has its content's sha256. A
// file kept in git has none, but its `oid` is the git blob id,
// sha1("blob <size>\0" + bytes), of exactly what /resolve/ serves. An LFS
// entry's `oid` hashes the pointer file instead, so it is never used.
/**
 * @param {HubTreeEntry} e
 * @returns {{ sha256: string } | { gitBlobSha1: string } | {}}
 */
function checksumsOf(e) {
  if (e.lfs) {
    return typeof e.lfs.oid === "string" && /^[\da-f]{64}$/i.test(e.lfs.oid) ? { sha256: e.lfs.oid.toLowerCase() } : {};
  }
  return typeof e.oid === "string" && /^[\da-f]{40}$/i.test(e.oid) ? { gitBlobSha1: e.oid.toLowerCase() } : {};
}

// The Hub pages a tree listing (1000 entries a page by default) and links the
// next page with `Link: <…>; rel="next"` (a cursor URL). Follow it to the end,
// so a large repo's later shards and quants are not silently missing — but only
// along the same endpoint: a link to another host, scheme or path, a repeated
// page, or a listing past MAX_TREE_PAGES fails rather than returning part of it.
const MAX_TREE_PAGES = 50;

/**
 * @param {HfFetch} fetchImpl
 * @param {string} firstUrl
 * @param {AbortSignal} [signal]
 * @param {number} [timeoutMs]
 * @returns {Promise<HubTreeEntry[]>} the Hub's entries, unvalidated
 */
async function treePages(fetchImpl, firstUrl, signal, timeoutMs) {
  const first = new URL(firstUrl);
  /** @type {HubTreeEntry[]} */
  const entries = [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string | null} */
  let url = firstUrl;
  while (url) {
    if (seen.size >= MAX_TREE_PAGES) {
      throw refused("error.hfListingTooLarge");
    }
    seen.add(url);
    const { body, next } = await hfPage(fetchImpl, url, signal, timeoutMs);
    if (Array.isArray(body)) entries.push(...body);
    url = null;
    if (next) {
      let target;
      try {
        target = new URL(next, first);
      } catch {
        target = null;
      }
      if (
        target?.protocol !== "https:" ||
        target.host !== first.host ||
        target.pathname !== first.pathname ||
        seen.has(target.href)
      ) {
        throw refused("error.hfListingUnexpected");
      }
      url = target.href;
    }
  }
  return entries;
}

/**
 * @param {string} owner
 * @param {string} repo
 * @param {string} commit
 * @param {string} filePath
 */
function resolveUrl(owner, repo, commit, filePath) {
  return `https://huggingface.co/${owner}/${repo}/resolve/${encodeURIComponent(commit)}/${filePath
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

// A repo-tree file as a variant lists it: downloadable from the pinned commit,
// with its LFS checksum or git blob id when Hugging Face published one.
/**
 * @param {{ owner: string, repo: string, commit: string }} pinned
 * @returns {(f: TreeFile) => VariantFile}
 */
function toFile({ owner, repo, commit }) {
  return (f) => ({
    name: f.name,
    bytes: f.bytes || undefined,
    ...checksumFields(f),
    url: resolveUrl(owner, repo, commit, f.path),
  });
}

/**
 * @param {{ sha256?: string, gitBlobSha1?: string }} f
 * @returns {{ sha256: string } | { gitBlobSha1: string } | {}}
 */
function checksumFields(f) {
  if (f.sha256) return { sha256: f.sha256 };
  return f.gitBlobSha1 ? { gitBlobSha1: f.gitBlobSha1 } : {};
}

// The first file name a variant uses twice, or null. The download manager
// writes a model's files into one flat directory, so two files with the same
// name from different folders of a repo would overwrite each other (#427
// audit 05 N4). Keeping the repo's folders on disk would need every saved
// model's file names, load paths and install markers re-keyed, so a colliding
// variant is refused instead; it needs an unusual repo layout to happen.
// Case-blind, as the macOS and Windows filesystems are.
/**
 * @param {Array<{ name: string }>} files
 * @returns {string | null}
 */
function duplicateName(files) {
  /** @type {Set<string>} */
  const seen = new Set();
  for (const f of files) {
    const key = f.name.toLowerCase();
    if (seen.has(key)) return f.name;
    seen.add(key);
  }
  return null;
}

/**
 * The recommended (default-selected) variant for a sorted variants list.
 * @param {Array<{ label: string }>} variants
 * @returns {string | null}
 */
function recommendedVariant(variants) {
  return variants.length ? variants[0].label : null;
}

// The shape both discoverers return. Sorts best-first by `priority` (lower is
// better), then smallest download, so variants[0] is the recommended default
// and anything the ranking doesn't know falls back to the smallest download.
// A variant whose files collide on name is left out; when that leaves none,
// the collision is the error.
/**
 * @param {{ owner: string, repo: string, commit: string }} pinned
 * @param {Variant[]} allVariants
 * @param {(label: string) => number} priority
 * @returns {HfListing}
 */
function rankedResult({ owner, repo, commit }, allVariants, priority) {
  const variants = allVariants.filter((v) => !duplicateName(v.files));
  if (variants.length === 0 && allVariants.length) {
    throw refused("error.hfNameClash", { name: /** @type {string} */ (duplicateName(allVariants[0].files)) });
  }
  variants.sort((a, b) => priority(a.label) - priority(b.label) || a.totalBytes - b.totalBytes);
  return { repo: `${owner}/${repo}`, commit, recommended: recommendedVariant(variants), variants };
}

/* ---------------- cleanup: GGUF quantizations ---------------- */

// Pull the quantization token out of a GGUF filename: "model-Q4_K_M.gguf" ->
// "Q4_K_M", "model.IQ4_XS.gguf" -> "IQ4_XS". Falls back to the filename minus
// any shard suffix and extension when no known token is present, so unlabeled
// GGUFs still group sensibly.
const QUANT_RE = /\b(IQ\d+[A-Z0-9_]*|Q\d+(?:_[A-Z0-9]+)*|BF16|FP?16|FP?32|MXFP4)\b/i;
const SHARD_RE = /-\d{5}-of-\d{5}\.gguf$/i;

/**
 * @param {string} name
 * @returns {string}
 */
function quantOf(name) {
  const m = name.match(QUANT_RE);
  if (m) return m[1].toUpperCase();
  return name.replace(SHARD_RE, "").replace(/\.gguf$/i, "");
}

// Rank for the "best" default — guides the user toward Q4_K_M, the usual
// quality/size sweet spot for laptops. Lower is better; unknown labels sort
// last and fall back to the smallest download.
const QUANT_RANK = ["Q4_K_M", "Q4_K_S", "Q4_0", "Q4_1", "Q4_K", "Q5_K_M", "Q5_K_S", "Q5_0", "Q3_K_M", "Q6_K", "Q8_0"];
/**
 * @param {string} label
 * @returns {number}
 */
function quantPriority(label) {
  const i = QUANT_RANK.indexOf(label.toUpperCase());
  if (i !== -1) return i;
  if (/^Q4/i.test(label)) return QUANT_RANK.length; // any other Q4 variant next
  return QUANT_RANK.length + 1;
}

/**
 * List the GGUF quantizations available in a model repo.
 * @param {RepoId} id
 * @param {HfFetch} fetchImpl
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<HfListing>}
 */
async function listGgufQuants({ owner, repo, ref }, fetchImpl, options = {}) {
  const { commit, files } = await repoTree({ owner, repo, ref }, fetchImpl, options);
  const ggufs = files.filter(
    (f) => /\.gguf$/i.test(f.path) && !/(?:^|[-_.])(?:mmproj|projector|imatrix)(?:[-_.]|$)/i.test(f.name)
  );
  if (ggufs.length === 0) {
    throw refused("error.hfNoGguf");
  }

  // Group by quantization. Sharded quants ("...-00001-of-00003.gguf") collapse
  // into one entry whose files are all the shards in name order; node-llama-cpp
  // loads the rest once pointed at the first shard.
  /** @type {Map<string, TreeFile[]>} */
  const groups = new Map();
  for (const f of ggufs) {
    const label = quantOf(f.name);
    if (!groups.has(label)) groups.set(label, []);
    /** @type {TreeFile[]} */ (groups.get(label)).push(f);
  }

  const variants = [...groups.entries()].map(([label, group]) => {
    group.sort((a, b) => a.name.localeCompare(b.name));
    return {
      label,
      totalBytes: group.reduce((s, f) => s + (f.bytes || 0), 0),
      files: group.map(toFile({ owner, repo, commit })),
    };
  });
  // Unlabeled repos fall back to the smallest file.
  return rankedResult({ owner, repo, commit }, variants, quantPriority);
}

/** @param {string} s */
function slug(s) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * @param {number} totalBytes
 * @returns {string | null}
 */
function humanGb(totalBytes) {
  if (!totalBytes) return null;
  return (totalBytes / 1e9).toFixed(totalBytes < 1e9 ? 2 : 1);
}

/**
 * @param {string} repoFull
 * @param {Variant} variant
 */
function customNote(repoFull, variant) {
  const gb = humanGb(variant.totalBytes);
  const files = variant.files || [];
  /** @param {VariantFile} f */
  const checked = (f) => f.sha256 || f.gitBlobSha1;
  const checksumNote = files.some(checked)
    ? files.every(checked)
      ? " · checksum-verified"
      : " · partially checksum-verified"
    : " · not checksum-verified";
  return `Runs on this computer · Hugging Face · ${repoFull} · ${variant.label}${gb ? ` · ~${gb} GB` : ""}${checksumNote}`;
}

// Build a registry-shaped model entry from a chosen variant, so the download
// manager / engines / IPC treat it exactly like a built-in. LFS SHA-256 values
// are retained when Hugging Face publishes them. `sourceKey` names what the
// variant label is (a quant, a precision); `runtime` is the kind's loader
// config, last in the entry.
/**
 * @param {string} repoFull
 * @param {Variant} variant
 * @param {{ kind: string, sourceKey: string, runtime: Record<string, unknown> }} spec
 */
function buildModel(repoFull, variant, { kind, sourceKey, runtime }) {
  const duplicate = duplicateName(variant.files);
  if (duplicate) throw refused("error.hfNameClash", { name: duplicate });
  const repoName = repoFull.split("/")[1] || repoFull;
  return {
    id: `custom-${slug(repoFull)}-${slug(variant.label)}`,
    kind,
    label: `${repoName} · ${variant.label}`,
    note: customNote(repoFull, variant),
    custom: true,
    source: { repo: repoFull, [sourceKey]: variant.label },
    files: variant.files.map((f) => ({
      name: f.name,
      url: f.url,
      bytes: f.bytes,
      ...checksumFields(f),
    })),
    ...runtime,
  };
}

/**
 * A registry-shaped cleanup model entry from a chosen quantization.
 * @param {string} repoFull
 * @param {Variant} variant
 */
function buildCleanupModel(repoFull, variant) {
  return buildModel(repoFull, variant, {
    kind: "cleanup",
    sourceKey: "quant",
    runtime: { gguf: { file: variant.files[0].name } },
  });
}

/* ---------------- STT: sherpa-onnx model bundles ---------------- */

// The in-process STT engine runs three sherpa-onnx offline model families:
//   - transducer  encoder/decoder/joiner .onnx + tokens.txt — the shape of the
//                 csukuangfj/sherpa-onnx-* bundles the built-in Parakeet
//                 models come from
//   - whisper     encoder/decoder .onnx + tokens.txt, no joiner — the
//                 csukuangfj/sherpa-onnx-whisper-* exports
//   - cohere      encoder/decoder .onnx + tokens.txt, no joiner — the
//                 sherpa-onnx-cohere-transcribe-* exports (main/engines/cohere.js)
// A joiner marks a transducer. A missing joiner does NOT mark Whisper or Cohere: other
// encoder-decoder families (NeMo Canary, FireRedASR …) ship the same files, so
// Whisper and Cohere need their own positive markers (see assertSttFamily) and everything else is
// rejected rather than guessed. Each variant's `sherpa` map carries the
// family's explicit modelType, which is what the engine routes on.
//
// Repos often ship several precisions of the same model side by side
// ("encoder.onnx" and "encoder.int8.onnx"), so group the files by precision
// the way GGUF repos group by quantization.
//
// Layouts vary. sherpa's own bundles keep everything at the top level and put
// the precision in the file name; the onnx-community/* conversions nest their
// weights under "onnx/" and use a suffix ("encoder_model_fp16.onnx"); others
// use a directory per precision ("int8/encoder.onnx"). So we consider .onnx
// files at any depth and read the precision off the whole path.

const ONNX_RE = /\.onnx$/i;

// Precision/quantization labels seen in the wild, matched as whole
// "/", "." , "-" or "_"-delimited path segments. Beyond sherpa's own int8/fp16,
// this covers the transformers.js-style quantizations the onnx-community
// conversions ship, so files that differ only by quantization don't collapse
// into one entry (and get an accurate label instead of a wrong "fp32").
const PRECISION_TOKENS = new Set([
  "int8",
  "uint8",
  "uint8f16",
  "q4",
  "q4f16",
  "q8",
  "q8f16",
  "bnb4",
  "quantized",
  "fp16",
  "half",
  "fp32",
]);
/** @type {Record<string, string>} */
const PRECISION_ALIASES = { half: "fp16" };

// Recommended-first. int8 is what sherpa's bundles ship and what the built-in
// Parakeet models use. Labels missing here (q4, uint8, bnb4 …) are still
// offered, they just never become the default — sherpa's transducer runtime
// usually can't load them.
const PRECISION_RANK = ["int8", "quantized", "q8", "uint8", "fp16", "fp32"];

/**
 * @param {string} filePath
 * @returns {string}
 */
function precisionOf(filePath) {
  const segments = filePath
    .replace(ONNX_RE, "")
    .toLowerCase()
    .split(/[/.\-_]+/);
  // Last match wins, so the file name beats the directory it sits in.
  for (let i = segments.length - 1; i >= 0; i--) {
    if (PRECISION_TOKENS.has(segments[i])) {
      return PRECISION_ALIASES[segments[i]] || segments[i];
    }
  }
  return "fp32";
}

/**
 * @param {string} label
 * @returns {number}
 */
function precisionPriority(label) {
  const i = PRECISION_RANK.indexOf(label);
  return i === -1 ? PRECISION_RANK.length : i;
}

// Deliberately reads the role off the file name and not the full path: the
// download manager writes every file of a variant into one flat directory, and
// distinct role names are what keeps those on-disk names from colliding.
/**
 * @param {string} name
 * @returns {string | null}
 */
function componentOf(name) {
  if (!ONNX_RE.test(name)) return null;
  const m = name.match(/encoder|decoder|joiner/i);
  return m ? m[0].toLowerCase() : null;
}

/** @param {string} filePath */
function dirOf(filePath) {
  return filePath.slice(0, filePath.lastIndexOf("/") + 1);
}

// sherpa's Whisper exports prefix every file of a bundle with the model name
// ("tiny.en-encoder.onnx", "tiny.en-tokens.txt"), so the symbol table can only
// be matched by that shared prefix rather than a fixed "tokens.txt".
const TOKENS_RE = /(^|[-_.])tokens\.txt$/i;

/** @param {string} name */
function bundlePrefix(name) {
  const m = name.match(/^(.*?)[-_.]?(?:encoder|decoder|joiner)/i);
  return m ? m[1].toLowerCase() : "";
}

/** @param {string} name */
function tokensPrefix(name) {
  return name.replace(/[-_.]?tokens\.txt$/i, "").toLowerCase();
}

// The symbol table belonging to a given encoder: same prefix first, then an
// unprefixed tokens.txt, then whatever the repo has. Candidates arrive
// shallowest-first, so the fallbacks stay deterministic.
/**
 * @param {TreeFile[]} candidates - never empty (assertSttFamily checked)
 * @param {TreeFile} encoder
 * @returns {TreeFile}
 */
function tokensFor(candidates, encoder) {
  const prefix = bundlePrefix(encoder.name);
  return (
    candidates.find((f) => tokensPrefix(f.name) === prefix) ||
    candidates.find((f) => tokensPrefix(f.name) === "") ||
    candidates[0]
  );
}

// A marker word that stands on its own between non-alphanumerics ("_", "-",
// "." and "/" all count), so "my_whisper_export" matches and "notwhisperer"
// doesn't.
/** @param {string} word */
const markerRe = (word) => new RegExp(`(^|[^a-z0-9])${word}([^a-z0-9]|$)`, "i");
const WHISPER_RE = markerRe("whisper");
// Only sherpa's own Cohere exports carry a tokens.txt; the onnx-community and
// other conversions keep tokenizer.json and are refused for that below.
const COHERE_RE = markerRe("cohere");

// Encoder-decoder families sherpa-onnx ships that Earheart has no config for,
// by the marker their exports carry. The label is what the user is told.
const UNSUPPORTED_STT_FAMILIES = [{ marker: markerRe("canary"), label: "NeMo Canary" }];

// The k2-fsa Whisper exports name every file of a bundle after the Whisper
// model ("tiny.en-encoder.onnx", "distil-small.en-tokens.txt", "turbo-…").
const WHISPER_PREFIX_RE = /^(distil-)?(tiny|base|small|medium|large(-v\d)?|turbo)(\.en)?$/;

/**
 * The unsupported encoder-decoder family named anywhere in `text` (repo
 * names, file names, a saved model's id/label), or null. Shared with the
 * engine facade so entries saved before discovery checked this are caught
 * at load time too.
 * @param {string} text
 * @returns {string|null}
 */
function unsupportedSttFamily(text) {
  const hit = UNSUPPORTED_STT_FAMILIES.find((f) => f.marker.test(text || ""));
  return hit ? hit.label : null;
}

// Name a few of the files we did find, so "this isn't a model Earheart can
// run" never reads as "your repo is empty" when it plainly isn't.
/**
 * @param {Array<{ path: string }>} files
 * @param {number} [limit]
 */
function samplePaths(files, limit = 3) {
  return (
    files
      .slice(0, limit)
      .map((f) => f.path)
      .join(", ") + (files.length > limit ? ", …" : "")
  );
}

// Check the repo holds a speech model family Earheart can run, and say what's
// wrong when it doesn't. `byDepth` is the repo's files, shallowest first.
// Returns the role .onnx files, the tokens.txt candidates and the family
// ("transducer" | "whisper" | "cohere"); throws a readable error for anything else.
/**
 * @param {string} repoFull
 * @param {TreeFile[]} byDepth
 * @returns {{ onnx: TreeFile[], tokensFiles: TreeFile[], family: "transducer" | "whisper" | "cohere" }}
 */
function assertSttFamily(repoFull, byDepth) {
  const allOnnx = byDepth.filter((f) => ONNX_RE.test(f.name));
  if (allOnnx.length === 0) throw refused("error.hfNoOnnx");
  const onnx = byDepth.filter((f) => componentOf(f.name));
  if (onnx.length === 0) {
    throw refused("error.hfNoRoleOnnx", { count: allOnnx.length, files: samplePaths(allOnnx) });
  }
  // Which roles the repo has at all, before worrying about precisions or the
  // symbol table: an encoder and a decoder are needed by every family, and
  // saying which part is missing beats complaining about a tokens.txt that
  // was never the real problem.
  /** @param {string} part */
  const has = (part) => onnx.some((f) => componentOf(f.name) === part);
  const hasJoiner = has("joiner");
  const missing = ["encoder", "decoder"].filter((part) => !has(part));
  if (missing.length) {
    const found = { count: onnx.length, files: samplePaths(onnx) };
    throw missing.length === 2
      ? refused("error.hfMissingEncoderDecoder", found)
      : refused("error.hfMissingRole", { ...found, part: missing[0] });
  }
  // sherpa's Whisper exports name it "<model>-tokens.txt"; transducer bundles
  // use a plain "tokens.txt". Match either; assembleVariants pairs one to each encoder.
  const tokensFiles = byDepth.filter((f) => TOKENS_RE.test(f.name));

  // The family needs a positive marker. A joiner is one. Without it, an
  // encoder + decoder is only Whisper when something says so: a family we
  // know we can't run is named before anything else (even a missing
  // tokens.txt wouldn't be the real problem), and an unidentified bundle is
  // rejected rather than guessed.
  const markerText = [repoFull, ...onnx.map((f) => f.path), ...tokensFiles.map((f) => f.path)].join(" ");
  const unsupported = hasJoiner ? null : unsupportedSttFamily(markerText);
  if (unsupported) {
    throw refused("error.hfUnsupportedFamily", { family: unsupported });
  }
  if (tokensFiles.length === 0) {
    throw refused(hasJoiner ? "error.hfNoTokensTransducer" : "error.hfNoTokensWhisper");
  }
  const whisperPrefixed = onnx.some((f) => {
    const prefix = bundlePrefix(f.name);
    return WHISPER_PREFIX_RE.test(prefix) && tokensFiles.some((t) => tokensPrefix(t.name) === prefix);
  });
  const family = hasJoiner
    ? "transducer"
    : WHISPER_RE.test(markerText) || whisperPrefixed
      ? "whisper"
      : COHERE_RE.test(markerText)
        ? "cohere"
        : null;
  if (!family) throw refused("error.hfUnknownFamily", { files: samplePaths(onnx) });
  return { onnx, tokensFiles, family };
}

// One variant per precision whose encoder lines up with the other roles the
// family needs, each with its sidecars, its tokens.txt and the `sherpa` map
// the engine wires together. Throws when no precision forms a whole model.
/**
 * @param {{ byDepth: TreeFile[], onnx: TreeFile[], tokensFiles: TreeFile[], family: string, modelType: string,
 *   fileOf: (f: TreeFile) => VariantFile }} parts
 * @returns {Variant[]}
 */
function assembleVariants({ byDepth, onnx, tokensFiles, family, modelType, fileOf }) {
  // First (shallowest) file per component+precision.
  /** @type {Map<string, TreeFile>} */
  const component = new Map(); // "encoder:int8" -> file
  for (const f of onnx) {
    const key = `${componentOf(f.name)}:${precisionOf(f.path)}`;
    if (!component.has(key)) component.set(key, f);
  }
  // Quantized bundles often keep the small decoder/joiner at full precision;
  // fall back per component so an int8 encoder still forms a variant.
  /**
   * @param {string} part
   * @param {string} precision
   */
  const pick = (part, precision) => component.get(`${part}:${precision}`) || component.get(`${part}:fp32`);

  // One variant per precision that actually has an encoder, rather than a fixed
  // int8/fp16/fp32 list, so repos shipping other quantizations still show up.
  const precisions = [...new Set(onnx.map((f) => precisionOf(f.path)))];

  /** @type {Variant[]} */
  const variants = [];
  for (const precision of precisions) {
    const encoder = component.get(`encoder:${precision}`);
    if (!encoder) continue;
    const decoder = pick("decoder", precision);
    if (!decoder) continue;
    const joiner = family === "transducer" ? pick("joiner", precision) : null;
    if (family === "transducer" && !joiner) continue;
    const parts = joiner ? [encoder, decoder, joiner] : [encoder, decoder];
    // External-data sidecars (e.g. the fp32 Parakeet's "encoder.weights") must
    // sit next to their .onnx for the loader to find them. Match within the
    // .onnx's own directory so a nested layout can't pull in a same-named
    // sidecar belonging to a different copy of the model.
    const sidecars = byDepth.filter(
      (f) =>
        /\.(weights|data|onnx_data)$/i.test(f.name) &&
        parts.some((p) => dirOf(f.path) === dirOf(p.path) && f.name.startsWith(p.name.replace(ONNX_RE, "")))
    );
    const tokens = tokensFor(tokensFiles, encoder);
    const all = [...parts, ...sidecars, tokens];
    variants.push({
      label: precision,
      totalBytes: all.reduce((s, f) => s + (f.bytes || 0), 0),
      files: all.map(fileOf),
      sherpa: {
        encoder: encoder.name,
        decoder: decoder.name,
        // Omitted for Whisper and Cohere. The engine routes on modelType, and rejects a
        // map whose joiner and modelType disagree.
        ...(joiner ? { joiner: joiner.name } : {}),
        tokens: tokens.name,
        modelType,
      },
    });
  }
  // Every role the family needs is present by here, so the only way to reach
  // this is a precision that never lines up (e.g. an fp16 encoder whose joiner
  // ships int8-only, with no fp32 of either to fall back to).
  if (variants.length === 0) {
    throw refused(family === "whisper" ? "error.hfNoPrecisionWhisper" : "error.hfNoPrecisionTransducer", {
      files: samplePaths(onnx),
    });
  }
  return variants;
}

/**
 * List the precisions (int8 / fp16 / fp32 / …) available in a sherpa-onnx
 * transducer or Whisper repo. Same return shape as listGgufQuants; each variant
 * additionally carries the `sherpa` file map the engine wires together — with a
 * `joiner` for transducers and without one for Whisper. Throws a readable
 * error for any other encoder-decoder family (Canary, or one it can't name).
 * @param {RepoId} id
 * @param {HfFetch} fetchImpl
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
 * @returns {Promise<HfListing>}
 */
async function listSttVariants({ owner, repo, ref }, fetchImpl, options = {}) {
  const { commit, files } = await repoTree({ owner, repo, ref }, fetchImpl, options);

  // Shallowest path wins when the same file name appears twice (files land in
  // one flat directory on disk), so flat bundles keep their top-level files.
  const byDepth = [...files].sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  const { onnx, tokensFiles, family } = assertSttFamily(`${owner}/${repo}`, byDepth);

  // sherpa-onnx needs to know the model flavor; for transducers the NeMo
  // bundles (the Parakeet family this feature targets) say so in their repo
  // names.
  const modelType =
    family === "whisper"
      ? "whisper"
      : family === "cohere"
        ? COHERE_MODEL_TYPE
        : /nemo|parakeet/i.test(`${owner}/${repo}`)
          ? "nemo_transducer"
          : "transducer";

  const variants = assembleVariants({
    byDepth,
    onnx,
    tokensFiles,
    family,
    modelType,
    fileOf: toFile({ owner, repo, commit }),
  });
  // Unranked quantizations sort last.
  return rankedResult({ owner, repo, commit }, variants, precisionPriority);
}

/**
 * A registry-shaped STT model entry from a chosen precision variant.
 * @param {string} repoFull
 * @param {Variant} variant
 */
function buildSttModel(repoFull, variant) {
  return buildModel(repoFull, variant, {
    kind: "stt",
    sourceKey: "variant",
    runtime: { sherpa: variant.sherpa },
  });
}

module.exports = {
  parseRepoInput,
  searchUrl,
  listGgufQuants,
  listSttVariants,
  unsupportedSttFamily,
  recommendedVariant,
  buildCleanupModel,
  buildSttModel,
  quantOf,
};
