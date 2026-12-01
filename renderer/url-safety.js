// Whether a remote service address sends its traffic (the API key, audio,
// transcripts) unencrypted to another machine: plain http:// to a host that
// isn't this computer. Settings warns about it under each Base URL field but
// still accepts it, since a server on the local network is a real setup.
// Pure: no DOM, no Electron; loaded as a classic script and by tests.

function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "[::1]") return true;
  // WHATWG URL parsing normalizes IPv4 hosts, so a dotted quad here is a real
  // address and not a name that merely starts with digits.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function plainHttpToRemote(url) {
  if (typeof url !== "string" || !url.trim()) return false;
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  return parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname);
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { plainHttpToRemote };
}
