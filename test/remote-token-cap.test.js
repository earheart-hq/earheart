// The generation cap a remote cleanup or command request sends
// (main/services/token-cap.js): servers that refuse `max_tokens` (OpenAI's
// reasoning models want `max_completion_tokens`) and reasoning models whose
// thinking outruns the ordinary allowance must still clean up, not fall back
// to the raw transcript on every dictation.

const { test } = require("node:test");
const assert = require("node:assert");
const http = require("node:http");

const { clean } = require("../main/services/cleanup");
const { transform } = require("../main/services/transform");
const { remoteCleanMaxTokens, REMOTE_REASONING_MODEL_TOKENS } = require("../main/util/clean-budget");

// A chat-completions server whose answer the test computes from each request
// body; every body is recorded.
async function withChat(answer, run) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      seen.push(body);
      const { status = 200, json } = answer(body);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}/v1`, seen);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const ok = (content, extra = {}) => ({
  json: { choices: [{ message: { content }, finish_reason: "stop" }], ...extra },
});
// OpenAI's reply to `max_tokens` on an o-series / gpt-5 model.
const OPENAI_UNSUPPORTED = {
  status: 400,
  json: {
    error: {
      message:
        "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
      type: "invalid_request_error",
      param: "max_tokens",
      code: "unsupported_parameter",
    },
  },
};

test("token cap: a 400 refusing max_tokens is retried once as max_completion_tokens, and remembered", async () => {
  const said = "um hello there";
  await withChat(
    (body) => ("max_tokens" in body ? OPENAI_UNSUPPORTED : ok("Hello there.")),
    async (base, seen) => {
      const cfg = { baseUrl: base, model: "o4-mini" };
      assert.strictEqual(await clean(said, cfg), "Hello there.");
      assert.strictEqual(seen.length, 2);
      assert.ok("max_tokens" in seen[0], "the first request keeps the usual spelling");
      assert.ok(!("max_tokens" in seen[1]));
      // A server that wants max_completion_tokens counts reasoning against it.
      assert.strictEqual(seen[1].max_completion_tokens, remoteCleanMaxTokens(said, 1, { reasoning: true }));
      // The next request goes straight to the spelling the server took.
      assert.strictEqual(await clean(said, cfg), "Hello there.");
      assert.strictEqual(seen.length, 3);
      assert.ok("max_completion_tokens" in seen[2] && !("max_tokens" in seen[2]));
      // The command transform to the same server does too.
      assert.strictEqual(await transform({ instruction: "say hi" }, { ...cfg, maxOutputTokens: 300 }), "Hello there.");
      assert.strictEqual(seen.length, 4);
      assert.strictEqual(seen[3].max_completion_tokens, 300 + REMOTE_REASONING_MODEL_TOKENS);
    }
  );
});

test("token cap: the command transform retries a refused max_tokens on its own too", async () => {
  await withChat(
    (body) => ("max_tokens" in body ? OPENAI_UNSUPPORTED : ok("Hi!")),
    async (base, seen) => {
      const text = await transform({ instruction: "say hi" }, { baseUrl: base, model: "o3", maxOutputTokens: 300 });
      assert.strictEqual(text, "Hi!");
      assert.strictEqual(seen.length, 2);
      assert.strictEqual(seen[0].max_tokens, 300);
      assert.strictEqual(seen[1].max_completion_tokens, 300 + REMOTE_REASONING_MODEL_TOKENS);
    }
  );
});

test("token cap: a server refusing both spellings gets the request without a cap", async () => {
  const refuse = { status: 400, json: { error: { message: "Unrecognized request argument supplied: max_tokens" } } };
  const refuse2 = { status: 400, json: { error: { message: "unknown field `max_completion_tokens`" } } };
  await withChat(
    (body) => ("max_tokens" in body ? refuse : "max_completion_tokens" in body ? refuse2 : ok("Hello there.")),
    async (base, seen) => {
      const cfg = { baseUrl: base, model: "m" };
      assert.strictEqual(await clean("um hello there", cfg), "Hello there.");
      assert.strictEqual(seen.length, 3);
      assert.ok(!("max_tokens" in seen[2]) && !("max_completion_tokens" in seen[2]));
      assert.strictEqual(await clean("um hello there", cfg), "Hello there.");
      assert.strictEqual(seen.length, 4, "remembered: no refused request first");
    }
  );
});

test("token cap: any other 400 is one request, its body never reaches the error", async () => {
  const refuse = { status: 400, json: { error: { message: "content rejected: private dictated sentence" } } };
  await withChat(
    () => refuse,
    async (base, seen) => {
      await assert.rejects(clean("private dictated sentence", { baseUrl: base, model: "m" }), (err) => {
        assert.strictEqual(err.message, "Cleanup service error 400");
        assert.strictEqual(err.status, 400);
        assert.doesNotMatch(JSON.stringify({ ...err, cause: String(err.cause) }), /private dictated|content rejected/);
        return true;
      });
      assert.strictEqual(seen.length, 1);
    }
  );
});

test("token cap: a reasoning model cut off while thinking gets one re-send with reasoning room", async () => {
  const said = "um hello there";
  const small = remoteCleanMaxTokens(said, 1);
  await withChat(
    (body) =>
      body.max_tokens <= small
        ? {
            json: {
              choices: [{ message: { content: "" }, finish_reason: "length" }],
              usage: { completion_tokens: small, completion_tokens_details: { reasoning_tokens: small } },
            },
          }
        : ok("Hello there."),
    async (base, seen) => {
      const cfg = { baseUrl: base, model: "thinker" };
      assert.strictEqual(await clean(said, cfg), "Hello there.");
      assert.strictEqual(seen.length, 2);
      assert.strictEqual(seen[1].max_tokens, remoteCleanMaxTokens(said, 1, { reasoning: true }));
      // Known to reason now: the next dictation gets the room at once.
      assert.strictEqual(await clean(said, cfg), "Hello there.");
      assert.strictEqual(seen.length, 3);
      assert.strictEqual(seen[2].max_tokens, remoteCleanMaxTokens(said, 1, { reasoning: true }));
    }
  );
});

test("token cap: reasoning shown in a reply (field or leading <think>) gives the next request room", async () => {
  const said = "um hello there";
  for (const reply of [
    { message: { content: "Hello there.", reasoning_content: "The user said hello." }, finish_reason: "stop" },
    { message: { content: "Hello there.", reasoning: "The user said hello." }, finish_reason: "stop" },
    { message: { content: "<think>hmm</think>Hello there." }, finish_reason: "stop" },
  ]) {
    await withChat(
      () => ({ json: { choices: [reply] } }),
      async (base, seen) => {
        const cfg = { baseUrl: base, model: "thinker" };
        await clean(said, cfg);
        await clean(said, cfg);
        assert.strictEqual(seen[0].max_tokens, remoteCleanMaxTokens(said, 1));
        assert.strictEqual(seen[1].max_tokens, remoteCleanMaxTokens(said, 1, { reasoning: true }));
      }
    );
  }
});

test("token cap: a cut-off answer with no sign of reasoning is not sent again", async () => {
  await withChat(
    () => ({ json: { choices: [{ message: { content: "Answer so far." }, finish_reason: "length" }] } }),
    async (base, seen) => {
      await assert.rejects(clean("um hello", { baseUrl: base, model: "m" }), { code: "CLEANUP_RUNAWAY" });
      assert.strictEqual(seen.length, 1);
      // Nor is a reasoning model's second cut-off: the room it got was the most it gets.
    }
  );
  await withChat(
    () => ({
      json: {
        choices: [{ message: { content: "" }, finish_reason: "length" }],
        usage: { completion_tokens_details: { reasoning_tokens: 900 } },
      },
    }),
    async (base, seen) => {
      await assert.rejects(clean("um hello", { baseUrl: base, model: "m" }), { code: "CLEANUP_RUNAWAY" });
      assert.strictEqual(seen.length, 2, "one re-send with reasoning room, then the fallback");
    }
  );
});
