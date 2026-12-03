// Update-feed logic for the in-app updater. Pure (no Electron deps), so it's
// unit-testable: parses electron-builder's latest*.yml metadata that CI
// already publishes with every GitHub release, compares versions, and decides
// how this particular install can be updated.
//
// The yml files are the same feed electron-updater would consume — version,
// asset filename and a base64 sha512 — but we read them ourselves rather than
// ship electron-updater as another runtime dependency, and so every platform
// installs through the same checksum-verified path (see updates.js).

const REPO_SLUG = "earheart-hq/earheart";
const DEFAULT_FEED_BASE = `https://github.com/${REPO_SLUG}/releases/latest/download`;
const RELEASES_PAGE = `https://github.com/${REPO_SLUG}/releases/latest`;

/**
 * Platform feed. macOS ships Apple Silicon only (Intel builds stopped after
 * v0.33.9), so any other Mac architecture throws and check() reports it.
 * @param {string} platform - process.platform
 * @param {string} [arch] - process.arch
 * @returns {string}
 */
function feedFileFor(platform, arch = process.arch) {
  if (platform === "darwin") {
    if (arch === "arm64") return "latest-mac.yml";
    throw new Error(`Unsupported macOS architecture: ${arch}`);
  }
  if (platform === "linux") return "latest-linux.yml";
  return "latest.yml";
}

/**
 * Parse the flat latest*.yml schema into { version, path, sha512, size }.
 * The top-level `path`/`sha512` always point at the asset we install (NSIS
 * setup, mac zip, AppImage); `size` comes from the matching `files` entry so
 * download progress has a denominator. Throws when required keys are missing
 * so a mangled feed fails loudly instead of installing garbage.
 *
 * @param {string} text
 * @param {{ platform?: string, arch?: string }} [target]
 * @returns {{ version: string, path: string, sha512: string, size: number }}
 */
function parseLatestYml(text, { platform, arch } = {}) {
  const lines = String(text).split(/\r?\n/);
  /** @type {Record<string, string>} */
  const top = {};
  /** @type {Array<Record<string, string>>} */
  const files = [];
  /** @type {Record<string, string> | null} */
  let current = null;
  for (const line of lines) {
    const item = line.match(/^\s+-\s+url:\s*(.+?)\s*$/);
    if (item) {
      current = { url: unquote(item[1]) };
      files.push(current);
      continue;
    }
    const nested = line.match(/^\s+(\w+):\s*(.+?)\s*$/);
    if (nested && current && line.startsWith("    ")) {
      current[nested[1]] = unquote(nested[2]);
      continue;
    }
    const flat = line.match(/^(\w+):\s*(.+?)\s*$/);
    if (flat) {
      top[flat[1]] = unquote(flat[2]);
      current = null;
    }
  }
  const { version, path, sha512 } = top;
  if (!version || !path || !sha512) {
    throw new Error("Update feed is missing version, path or sha512");
  }
  // Fail closed if a mispublished macOS feed points at another CPU's build (or
  // a DMG instead of the ZIP the updater extracts). Only Apple Silicon ships.
  if (platform === "darwin" && (arch !== "arm64" || !path.endsWith("-arm64-mac.zip"))) {
    throw new Error(`Update artifact is incompatible with macOS ${arch}: ${path}`);
  }
  const entry = files.find((f) => f.url === path);
  const parsedSize = entry?.size ? Number(entry.size) : 0;
  const size = Number.isFinite(parsedSize) && parsedSize >= 0 ? parsedSize : 0;
  return { version, path, sha512, size };
}

/**
 * @param {string} value
 * @returns {string}
 */
function unquote(value) {
  const m = value.match(/^'(.*)'$/) || value.match(/^"(.*)"$/);
  return m ? m[1] : value;
}

/**
 * Compare two versions: -1, 0 or 1. Strips a leading "v", compares numeric
 * dot-segments (missing segments count as 0), and sorts any prerelease
 * suffix ("0.13.0-beta.1") below the bare release.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareVersions(a, b) {
  /** @param {string} v */
  const split = (v) => {
    const withoutBuild = String(v).trim().replace(/^v/i, "").split("+")[0];
    const [core, ...pre] = withoutBuild.split("-");
    return {
      nums: core.split(".").map((n) => parseInt(n, 10) || 0),
      pre: pre.join("-").split(".").filter(Boolean),
    };
  };
  const va = split(a);
  const vb = split(b);
  for (let i = 0; i < Math.max(va.nums.length, vb.nums.length); i++) {
    const na = va.nums[i] || 0;
    const nb = vb.nums[i] || 0;
    if (na !== nb) return na < nb ? -1 : 1;
  }
  if (va.pre.length === 0 || vb.pre.length === 0) {
    if (va.pre.length === vb.pre.length) return 0;
    return va.pre.length === 0 ? 1 : -1; // release > prerelease
  }
  for (let i = 0; i < Math.max(va.pre.length, vb.pre.length); i++) {
    if (i >= va.pre.length) return -1;
    if (i >= vb.pre.length) return 1;
    const pa = va.pre[i];
    const pb = vb.pre[i];
    if (pa === pb) continue;
    const aNumeric = /^\d+$/.test(pa);
    const bNumeric = /^\d+$/.test(pb);
    if (aNumeric && bNumeric) return BigInt(pa) < BigInt(pb) ? -1 : 1;
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return pa < pb ? -1 : 1;
  }
  return 0;
}

/**
 * Absolute URL for a release asset. Normally tag-pinned so a release
 * published between check and download 404s cleanly instead of silently
 * mixing versions. With `overridden` (EARHEART_UPDATE_FEED test feeds) the
 * asset is served next to the yml, so resolve relative to the feed base.
 *
 * The path and version come from the feed, so they may only name something
 * under that base (#427 audit 05 N1): "." and ".." segments survive
 * encodeURIComponent and the URL parser would resolve them, and an empty
 * segment means an absolute or scheme-relative path. Anything that doesn't
 * resolve inside the base throws.
 * @param {string} feedBase
 * @param {string} version
 * @param {string} filePath
 * @param {{ overridden?: boolean }} [opts]
 * @returns {string}
 */
function assetUrl(feedBase, version, filePath, { overridden = false } = {}) {
  const segments = String(filePath).split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..") || !String(version)) {
    throw new Error(`Update feed names an asset outside the release download: ${filePath}`);
  }
  const encoded = segments.map(encodeURIComponent).join("/");
  const base = overridden
    ? `${feedBase.replace(/\/$/, "")}/`
    : `https://github.com/${REPO_SLUG}/releases/download/v${encodeURIComponent(version)}/`;
  const url = new URL(encoded, base).href;
  if (!url.startsWith(new URL(base).href)) {
    throw new Error(`Update feed names an asset outside the release download: ${filePath}`);
  }
  return url;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Where to read the update feed from. EARHEART_UPDATE_FEED points a dev
 * (unpackaged) build at a local test feed: https, http on loopback, or file.
 * A packaged build always reads the release feed — an environment variable
 * must not be able to redirect what an installed app downloads and runs.
 * `ignored` explains a set-but-unused override, for the log.
 * @param {{ env: NodeJS.ProcessEnv, isPackaged: boolean }} facts
 * @returns {{ base: string, overridden: boolean, ignored: string | null }}
 */
function resolveFeedBase({ env, isPackaged }) {
  const value = env.EARHEART_UPDATE_FEED;
  /** @param {string | null} ignored */
  const fallback = (ignored) => ({ base: DEFAULT_FEED_BASE, overridden: false, ignored });
  if (!value) return fallback(null);
  if (isPackaged) return fallback("EARHEART_UPDATE_FEED is ignored in packaged builds");
  let url;
  try {
    url = new URL(value);
  } catch {
    return fallback(`EARHEART_UPDATE_FEED is not a URL (${value}); using the release feed`);
  }
  const ok =
    url.protocol === "https:" ||
    url.protocol === "file:" ||
    (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  if (!ok) {
    return fallback(
      `EARHEART_UPDATE_FEED must be https://, http://localhost or file:// (got ${value}); using the release feed`
    );
  }
  return { base: value, overridden: true, ignored: null };
}

/**
 * How this install can be updated. Fed facts instead of reading process
 * globals so every branch is unit-testable:
 *   "nsis"             installed Windows build — silent setup upgrade
 *   "win-portable"     portable exe — no install dir, open releases page
 *   "mac-app"          normal .app bundle — download/swap/xattr
 *   "mac-translocated" Gatekeeper-translocated — user must move to
 *                      /Applications and de-quarantine once
 *   "appimage"         replace the AppImage file in place
 *   "linux-pkg"        deb install — upgrading needs sudo, open releases page
 *   "dev"              unpackaged — dry-run only
 * @param {{ platform: string, isPackaged: boolean, execPath: string, env: NodeJS.ProcessEnv }} facts
 * @returns {string}
 */
function detectInstallKind({ platform, isPackaged, execPath, env }) {
  if (!isPackaged) return "dev";
  if (platform === "win32") {
    return env.PORTABLE_EXECUTABLE_FILE ? "win-portable" : "nsis";
  }
  if (platform === "darwin") {
    if (String(execPath).includes("/AppTranslocation/")) return "mac-translocated";
    return "mac-app";
  }
  return env.APPIMAGE ? "appimage" : "linux-pkg";
}

// The oldest macOS the builds on the feed run on. electron-builder writes it
// into Info.plist (mac.minimumSystemVersion) but not into latest-mac.yml, so
// the updater can't learn it from the feed: bump it with electron-builder.yml
// whenever an Electron major raises the floor. update-feed.test.js pins the
// two together.
const MIN_MACOS = "13.0";

/**
 * Whether this Mac is too old for the builds on the feed — offering one would
 * download an update that macOS then refuses to open. `systemVersion` is
 * process.getSystemVersion() ("12.7.4"); without one there's nothing to go on.
 * @param {{ platform: string, systemVersion?: string, minimum?: string }} facts
 * @returns {boolean}
 */
function macosTooOld({ platform, systemVersion, minimum = MIN_MACOS }) {
  if (platform !== "darwin" || !systemVersion) return false;
  return compareVersions(systemVersion, minimum) < 0;
}

module.exports = {
  REPO_SLUG,
  MIN_MACOS,
  macosTooOld,
  DEFAULT_FEED_BASE,
  RELEASES_PAGE,
  feedFileFor,
  parseLatestYml,
  compareVersions,
  assetUrl,
  detectInstallKind,
  resolveFeedBase,
};
