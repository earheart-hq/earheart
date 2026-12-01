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
//   - a ranged download streams through a redirect with its headers intact.
//
//   xvfb-run -a npx electron scripts/net-smoke.js --no-sandbox   # Linux
//   npx electron scripts/net-smoke.js                            # macOS/Win

const { app, net } = require("electron");
const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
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
    check(err.code === "SERVICE_UNREACHABLE" && attemptsFor(err) === 3, `refused is retried (${err.code}: ${err.cause?.message})`);

    err = await fail(`${base}/reset`);
    check(err.code === "SERVICE_CONNECTION_FAILED" && attemptsFor(err) === 1, `reset after upload is not retried (${err.code}: ${err.cause?.message})`);

    err = await fail(`${base}/redirect`);
    check(err.code === "SERVICE_REDIRECT" && leaked === null, `redirect refused, key kept (${err.code}, leaked=${leaked})`);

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
  } finally {
    main.closeAllConnections();
    main.close();
    other.closeAllConnections();
    other.close();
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
