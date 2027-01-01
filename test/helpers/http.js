const http = require("node:http");

async function withServer(handler, run, prefix = "") {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}${prefix}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const withService = (handler, run) => withServer(handler, run, "/v1");

// A canned reply, sent once the request body is drained (STT posts a
// multipart upload; answering before it is read can reset the connection).
function withReply(status, body, run) {
  return withService((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    });
  }, run);
}

// A stalled Electron body read rejects with AbortError on timeout. Hold the
// event loop open like a real socket while Node's unref'd deadline runs.
function stalledBody(signal) {
  return new Promise((_resolve, reject) => {
    const socket = setTimeout(() => {}, 60_000);
    signal.addEventListener("abort", () => {
      clearTimeout(socket);
      reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
    });
  });
}

module.exports = { withServer, withService, withReply, stalledBody };
