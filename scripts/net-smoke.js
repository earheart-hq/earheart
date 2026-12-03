// Runs the app's HTTP client under real Electron (#427 M5): util/http-fetch.js
// must pick net.fetch (system proxy, OS trust store), and transport-error.js
// must read net.fetch's error dialect the way the unit tests' fakes assume —
// `node --test` only ever exercises Node's fetch. Against local servers only:
//
//   - a refused connection is SERVICE_UNREACHABLE (retried),
//   - a reset after the upload is SERVICE_CONNECTION_FAILED (not retried),
//   - a redirect is refused and the API key never reaches the other host,
//   - a body that stalls after the headers is a timeout, not a cancel,
//   - a 429 carries its Retry-After,
//   - a ranged download streams through a redirect with its headers intact,
//   - a model download survives a cut, resumes, verifies, cancels, and fails
//     as stalled when its host goes quiet,
//   - the session proxy carries the request.
//
//   xvfb-run -a npx electron scripts/net-smoke.js --no-sandbox   # Linux
//   npx electron scripts/net-smoke.js                            # macOS/Win

const { app, net } = require("electron");
const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { Readable } = require("node:stream");

app.setPath("userData", fs.mkdtempSync(path.join(os.tmpdir(), "earheart-net-smoke-")));

const { httpFetch } = require("../main/util/http-fetch");
const { requestJson } = require("../main/services/transport-error");
const { attemptsFor } = require("../main/util/retry");

function serve(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}
const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;

function check(ok, what) {
  if (!ok) throw new Error(`net-smoke: ${what}`);
  console.log(`[net-smoke] ok: ${what}`);
}

const opts = { service: "STT service", timeoutMs: 2000 };
const POST = { method: "POST", headers: { Authorization: "Bearer sk-smoke" }, body: "{}" };

async function main() {
  // Count calls, to prove httpFetch went through the real net module.
  const realNetFetch = net.fetch;
  let viaNet = 0;
  net.fetch = (...args) => {
    viaNet++;
    return realNetFetch.apply(net, args);
  };

  // Another origin: a redirect's target. It serves the ranged file, and
  // records any other request (which must never come).
  let leaked = null;
  const other = await serve((req, res) => {
    if (req.url === "/file") {
      res.writeHead(206, { "content-range": "bytes 5-9/10", "x-range": String(req.headers.range) });
      return res.end("56789");
    }
    leaked = req.headers.authorization || "none";
    res.end("{}");
  });
  const main = await serve((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/reset") return req.socket.destroy();
      if (req.url === "/redirect") {
        res.writeHead(307, { location: `${urlOf(other).replace("127.0.0.1", "localhost")}/v1/x` });
        return res.end();
      }
      if (req.url === "/stall") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.write('{"te');
      }
      if (req.url === "/limited") {
        res.writeHead(429, { "retry-after": "3" });
        return res.end("{}");
      }
      if (req.url === "/moved") {
        res.writeHead(302, { location: `${urlOf(other).replace("127.0.0.1", "localhost")}/file` });
        return res.end();
      }
      res.end("{}");
    });
  });
  const closed = await serve(() => {});
  const closedUrl = urlOf(closed);
  await new Promise((resolve) => closed.close(resolve));

  try {
    const base = urlOf(main);
    const fail = (url, o = opts) => requestJson(url, POST, o).catch((e) => e);

    let err = await fail(`${closedUrl}/v1/x`);
    check(
      err.code === "SERVICE_UNREACHABLE" && attemptsFor(err) === 3,
      `refused is retried (${err.code}: ${err.cause?.message})`
    );

    err = await fail(`${base}/reset`);
    check(
      err.code === "SERVICE_CONNECTION_FAILED" && attemptsFor(err) === 1,
      `reset after upload is not retried (${err.code}: ${err.cause?.message})`
    );

    err = await fail(`${base}/redirect`);
    check(
      err.code === "SERVICE_REDIRECT" && leaked === null,
      `redirect refused, key kept (${err.code}, leaked=${leaked})`
    );

    err = await fail(`${base}/stall`, { ...opts, timeoutMs: 300 });
    check(err.code === "SERVICE_TIMEOUT", `stalled body is a timeout (${err.code || err.name})`);

    err = await fail(`${base}/limited`);
    check(err.status === 429 && err.retryAfterMs === 3000, `429 carries Retry-After (${err.retryAfterMs})`);

    const res = await httpFetch(`${base}/moved`, { headers: { Range: "bytes=5-" } });
    const chunks = [];
    for await (const chunk of Readable.fromWeb(res.body)) chunks.push(chunk);
    check(
      res.status === 206 && res.headers.get("x-range") === "bytes=5-" && Buffer.concat(chunks).toString() === "56789",
      "a ranged download streams through a redirect"
    );

    check(viaNet === 6, `every request went through net.fetch (${viaNet} of 6)`);
    await modelDownload();
    await proxied();
  } finally {
    main.closeAllConnections();
    main.close();
    other.closeAllConnections();
    other.close();
  }
}

// The first-run model download on net.fetch: a redirect to a CDN-like host
// (as Hugging Face does), a connection cut mid-file, a resume with Range and
// If-Range that appends to the partial, SHA-256 verification, and a cancel.
async function modelDownload() {
  const manager = require("../main/engines/model-manager");
  const body = crypto.randomBytes(2 * 1024 * 1024);
  const sha256 = crypto.createHash("sha256").update(body).digest("hex");
  const etag = '"smoke-v1"';
  let cutFirst = true;
  const ranges = [];
  const cdn = await serve((req, res) => {
    const range = /^bytes=(\d+)-$/.exec(req.headers.range || "");
    ranges.push(req.headers.range || null);
    if (req.url === "/stall") {
      res.writeHead(200, { "content-length": body.length, etag });
      return res.write(body.subarray(0, 64 * 1024));
    }
    if (range && req.headers["if-range"] === etag) {
      const start = Number(range[1]);
      res.writeHead(206, {
        "content-length": body.length - start,
        "content-range": `bytes ${start}-${body.length - 1}/${body.length}`,
        etag,
      });
      return res.end(body.subarray(start));
    }
    res.writeHead(200, { "content-length": body.length, etag });
    if (cutFirst) {
      cutFirst = false;
      res.write(body.subarray(0, body.length / 2));
      return setTimeout(() => res.socket.destroy(), 100);
    }
    res.end(body);
  });
  const hub = await serve((req, res) => {
    res.writeHead(302, { location: `${urlOf(cdn).replace("127.0.0.1", "localhost")}${req.url}` });
    res.end();
  });
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "earheart-net-smoke-models-"));
  const model = (id, file) => ({
    id,
    kind: "stt",
    files: [{ name: "model.bin", url: `${urlOf(hub)}/${file}`, bytes: body.length, sha256 }],
  });
  try {
    const m = model("smoke", "model.bin");
    const first = await manager.download(baseDir, m).catch((e) => e);
    check(first instanceof Error && !manager.isInstalled(baseDir, m), `a cut download fails (${first?.message})`);
    const part = fs.statSync(path.join(manager.modelDir(baseDir, m), "model.bin.part")).size;
    check(part > 0 && part < body.length, `the partial is kept (${part} bytes)`);
    await manager.download(baseDir, m);
    check(ranges.at(-1) === `bytes=${part}-`, `the retry resumed with Range (${ranges.at(-1)})`);
    const installed = fs.readFileSync(manager.filePath(baseDir, m, m.files[0]));
    check(manager.isInstalled(baseDir, m) && installed.equals(body), "the resumed file is installed and verified");

    const c = model("cancel", "stall");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const cancelled = await manager.download(baseDir, c, { signal: controller.signal }).catch((e) => e);
    check(
      cancelled instanceof Error && controller.signal.aborted && !manager.isInstalled(baseDir, c),
      `a cancel mid-stream stops the download (${cancelled?.name})`
    );

    // A host that goes quiet mid-body is a stall (an error the user sees),
    // not a cancel, and the partial stays for a resume (#427 audit 05 L2).
    const s = model("stall", "stall");
    const stalled = await manager.download(baseDir, s, { idleTimeoutMs: 500 }).catch((e) => e);
    const stalledPart = fs.statSync(path.join(manager.modelDir(baseDir, s), "model.bin.part")).size;
    check(
      stalled?.code === "ESTALLED" && stalledPart > 0 && !manager.isInstalled(baseDir, s),
      `a stalled download fails as stalled and keeps its partial (${stalled?.code}, ${stalledPart} bytes)`
    );
  } finally {
    for (const s of [cdn, hub]) {
      s.closeAllConnections();
      s.close();
    }
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
}

// The point of net.fetch: the session's proxy (the system's, by default)
// carries the request. A host that only the proxy can resolve proves it.
async function proxied() {
  const seen = [];
  const proxy = await serve((req, res) => {
    seen.push(req.url);
    res.end("via proxy");
  });
  const { session } = require("electron");
  try {
    await session.defaultSession.setProxy({ proxyRules: `http=127.0.0.1:${proxy.address().port}` });
    const res = await httpFetch("http://models.proxy-only.invalid/file");
    const text = await res.text();
    check(
      text === "via proxy" && seen[0] === "http://models.proxy-only.invalid/file",
      `the session proxy carries the request (${seen[0]})`
    );
  } finally {
    await session.defaultSession.setProxy({ mode: "direct" });
    proxy.closeAllConnections();
    proxy.close();
  }
}

app.whenReady().then(async () => {
  try {
    await main();
    console.log("[net-smoke] OK");
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
