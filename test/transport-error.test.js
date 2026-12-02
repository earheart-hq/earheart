// How requestJson classifies failures for the pipeline's retry (#427 M5): only
// a request the service can't have received may be sent again, since every
// retried remote call is a paid POST. Both error dialects are covered: Node's
// fetch (undici, `cause.code`) in plain tests, and Electron's net.fetch
// (`net::ERR_*` messages, AbortError on a body-read timeout) through fakes
// that reproduce the shapes probed under Electron 45 (scripts/net-smoke.js
// runs the real thing).

const { test } = require("node:test");
const assert = require("node:assert");
const http = require("node:http");

const { requestJson, parseRetryAfter } = require("../main/services/transport-error");
const { attemptsFor } = require("../main/util/retry");
const { createHttpFetch } = require("../main/util/http-fetch");

const opts = { service: "STT service", timeoutMs: 1000 };
const POST = { method: "POST", headers: { Authorization: "Bearer sk-test" }, body: "{}" };

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

// Swap the global fetch (what requestJson reaches outside Electron) for the
// rest of one test; a test may swap it several times.
const realFetch = globalThis.fetch;
function withFetch(t, impl) {
  globalThis.fetch = impl;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
}

test("requestJson: a connection reset after the upload is not retried (it may have been billed)", async () => {
  await withServer(
    (req) => {
      req.resume();
      req.on("end", () => req.socket.destroy());
    },
    async (base) => {
      const err = await requestJson(`${base}/v1/audio/transcriptions`, POST, opts).catch((e) => e);
      assert.strictEqual(err.code, "SERVICE_CONNECTION_FAILED");
      assert.strictEqual(err.message, `Couldn't reach ${new URL(base).host}`, "same plain copy as unreachable");
      assert.strictEqual(err.i18n.key, "error.serviceUnreachable");
      assert.strictEqual(attemptsFor(err), 1);
    }
  );
});

test("requestJson: a refused connection never reached the service, so it is retried", async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const err = await requestJson(`http://127.0.0.1:${port}/v1/x`, POST, opts).catch((e) => e);
  assert.strictEqual(err.code, "SERVICE_UNREACHABLE");
  assert.strictEqual(attemptsFor(err), 3);
});

test("requestJson: Node's DNS failures count as never sent, other socket errors don't", async (t) => {
  const failing = (cause) => async () => {
    throw new TypeError("fetch failed", { cause });
  };
  const cases = [
    [Object.assign(new Error("getaddrinfo ENOTFOUND x"), { code: "ENOTFOUND" }), "SERVICE_UNREACHABLE"],
    [Object.assign(new Error("getaddrinfo EAI_AGAIN x"), { code: "EAI_AGAIN" }), "SERVICE_UNREACHABLE"],
    [
      new AggregateError([
        Object.assign(new Error("a"), { code: "ECONNREFUSED" }),
        Object.assign(new Error("b"), { code: "ECONNREFUSED" }),
      ]),
      "SERVICE_UNREACHABLE",
    ],
    [Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }), "SERVICE_CONNECTION_FAILED"],
    [Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }), "SERVICE_CONNECTION_FAILED"],
    [new Error("something new"), "SERVICE_CONNECTION_FAILED"],
  ];
  for (const [cause, code] of cases) {
    withFetch(t, failing(cause));
    const err = await requestJson("https://api.example.test/v1/x", POST, opts).catch((e) => e);
    assert.strictEqual(err.code, code, cause.message);
  }
});

test("requestJson: Electron net errors are classified the same way", async (t) => {
  const cases = [
    ["net::ERR_CONNECTION_REFUSED", "SERVICE_UNREACHABLE"],
    ["net::ERR_NAME_NOT_RESOLVED", "SERVICE_UNREACHABLE"],
    ["net::ERR_INTERNET_DISCONNECTED", "SERVICE_UNREACHABLE"],
    ["net::ERR_PROXY_CONNECTION_FAILED", "SERVICE_UNREACHABLE"],
    ["net::ERR_EMPTY_RESPONSE", "SERVICE_CONNECTION_FAILED"],
    ["net::ERR_CONNECTION_RESET", "SERVICE_CONNECTION_FAILED"],
  ];
  for (const [message, code] of cases) {
    withFetch(t, async () => {
      throw new Error(message);
    });
    const err = await requestJson("https://api.example.test/v1/x", POST, opts).catch((e) => e);
    assert.strictEqual(err.code, code, message);
    assert.strictEqual(err.message, "Couldn't reach api.example.test");
  }
});

test("requestJson: a body-read deadline that net.fetch reports as AbortError is a timeout, not a cancel", async (t) => {
  // Probed under Electron 45: AbortSignal.timeout firing mid-body rejects
  // .json() with a plain AbortError, not a TimeoutError.
  withFetch(t, async (_url, init) => ({
    ok: true,
    status: 200,
    json: () =>
      new Promise((_resolve, reject) => {
        // A real body read holds its socket open; without a stand-in, the
        // unref'd AbortSignal.timeout timer is all that is left and Node 22's
        // test runner sees an empty event loop before the deadline fires.
        const socket = setTimeout(() => {}, 60_000);
        init.signal.addEventListener("abort", () => {
          clearTimeout(socket);
          reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
        });
      }),
  }));
  const err = await requestJson("https://api.example.test/v1/x", POST, { ...opts, timeoutMs: 30 }).catch((e) => e);
  assert.strictEqual(err.code, "SERVICE_TIMEOUT");
  assert.strictEqual(err.message, "STT service didn't answer within 0.03 s");
});

test("requestJson: a caller's cancel stays an AbortError whatever the fetch rejected with", async (t) => {
  const controller = new AbortController();
  withFetch(t, async () => {
    controller.abort();
    throw new Error("net::ERR_ABORTED");
  });
  const err = await requestJson("https://api.example.test/v1/x", POST, { ...opts, signal: controller.signal }).catch(
    (e) => e
  );
  assert.strictEqual(err.name, "AbortError");
  assert.strictEqual(err.i18n, undefined, "not described as a failure");
});

test("requestJson: never follows a redirect, so the API key can't follow it to another host", async () => {
  let leaked = null;
  await withServer(
    (req, res) => {
      leaked = req.headers.authorization || "none";
      res.end("{}");
    },
    async (other) => {
      await withServer(
        (req, res) => {
          req.resume();
          req.on("end", () => {
            res.writeHead(307, { location: `${other}/v1/x` });
            res.end();
          });
        },
        async (base) => {
          const err = await requestJson(`${base}/v1/x`, POST, opts).catch((e) => e);
          assert.strictEqual(err.code, "SERVICE_REDIRECT");
          assert.strictEqual(err.i18n.key, "error.serviceRedirect");
          assert.match(err.message, /redirected/);
          assert.strictEqual(attemptsFor(err), 1);
        }
      );
    }
  );
  assert.strictEqual(leaked, null, "the redirect target was never contacted");
});

test("requestJson: asks fetch not to follow redirects, and reads net.fetch's refusal as a redirect", async (t) => {
  let seen;
  withFetch(t, async (_url, init) => {
    seen = init;
    throw new Error("Attempted to redirect, but redirect policy was 'error'");
  });
  const err = await requestJson("https://api.example.test/v1/x", POST, opts).catch((e) => e);
  assert.strictEqual(seen.redirect, "error");
  assert.strictEqual(err.code, "SERVICE_REDIRECT");
});

test("requestJson: a 429 or 503 carries its Retry-After for the retry's pause", async () => {
  for (const status of [429, 503]) {
    await withServer(
      (req, res) => {
        req.resume();
        req.on("end", () => {
          res.writeHead(status, { "retry-after": "3" });
          res.end("{}");
        });
      },
      async (base) => {
        const err = await requestJson(`${base}/v1/x`, POST, opts).catch((e) => e);
        assert.strictEqual(err.status, status);
        assert.strictEqual(err.retryAfterMs, 3000);
      }
    );
  }
});

test("requestJson: a status error from a fake reply without headers has no Retry-After", async (t) => {
  withFetch(t, async () => ({ ok: false, status: 429 }));
  const err = await requestJson("https://api.example.test/v1/x", POST, opts).catch((e) => e);
  assert.strictEqual(err.status, 429);
  assert.strictEqual(err.retryAfterMs, undefined);
});

test("requestJson: an error status cancels the unread body so the connection is let go", async (t) => {
  // Unread, the body keeps its socket until garbage collection.
  let cancelled = 0;
  withFetch(t, async () => ({
    ok: false,
    status: 500,
    headers: new Headers(),
    body: {
      cancel: async () => {
        cancelled++;
      },
    },
  }));
  const err = await requestJson("https://api.example.test/v1/x", POST, opts).catch((e) => e);
  assert.strictEqual(err.status, 500);
  assert.strictEqual(cancelled, 1);
  // A cancel that fails is not the error the caller hears about.
  withFetch(t, async () => ({
    ok: false,
    status: 503,
    body: {
      cancel: async () => {
        throw new Error("locked");
      },
    },
  }));
  const err2 = await requestJson("https://api.example.test/v1/x", POST, opts).catch((e) => e);
  assert.strictEqual(err2.status, 503);
});

test("parseRetryAfter reads delta-seconds and HTTP-dates, and ignores anything else", () => {
  const now = Date.parse("2026-12-01T10:00:00Z");
  assert.strictEqual(parseRetryAfter("0", now), 0);
  assert.strictEqual(parseRetryAfter(" 7 ", now), 7000);
  assert.strictEqual(parseRetryAfter("Tue, 01 Dec 2026 10:00:05 GMT", now), 5000);
  assert.strictEqual(parseRetryAfter("Tue, 01 Dec 2026 09:59:00 GMT", now), 0, "a past date means now");
  for (const bad of [null, undefined, "", "-1", "1.5", "soon", "Infinity"]) {
    assert.strictEqual(parseRetryAfter(bad, now), undefined, String(bad));
  }
});

test("httpFetch: uses Electron's net.fetch, without the HTTP cache or cookies", async () => {
  const calls = [];
  const net = {
    fetch: async (url, init) => {
      calls.push([url, init]);
      return "net";
    },
  };
  const httpFetch = createHttpFetch({ loadElectron: () => ({ net, app: { isReady: () => true } }) });
  assert.strictEqual(await httpFetch("https://x.test/a", { method: "POST", signal: null }), "net");
  assert.deepStrictEqual(calls, [
    ["https://x.test/a", { cache: "no-store", credentials: "omit", method: "POST", signal: null }],
  ]);
});

test("httpFetch: waits for the app to be ready instead of going around the proxy", async () => {
  let ready = false;
  let release;
  const app = { isReady: () => ready, whenReady: () => new Promise((r) => (release = r)) };
  const net = {
    fetch: async () => {
      assert.ok(ready, "net.fetch only runs once the app is ready");
      return "net";
    },
  };
  const pending = createHttpFetch({ loadElectron: () => ({ net, app }) })("https://x.test/");
  await new Promise((r) => setImmediate(r));
  ready = true;
  release();
  assert.strictEqual(await pending, "net");
});

test("httpFetch: outside Electron it uses the global fetch, looked up per call", async (t) => {
  // In plain Node, require("electron") is the binary's path, a string.
  const httpFetch = createHttpFetch({ loadElectron: () => "/path/to/electron" });
  withFetch(t, async (url) => `global ${url}`);
  assert.strictEqual(await httpFetch("https://x.test/"), "global https://x.test/");
  const stub = createHttpFetch({ loadElectron: () => ({ app: {} }) });
  assert.strictEqual(await stub("https://y.test/"), "global https://y.test/", "a stub without net falls back too");
});
