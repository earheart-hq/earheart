// How long one local cleanup may wait on a worker that is alive but silent
// (main/util/clean-budget.js cleanWaitBudgetMs), and that the engines facade
// sends it with every clean. The host side (a request kept open by heartbeats
// ends at its ceiling, and is not retried) is in host.test.js.

const { test } = require("node:test");
const assert = require("node:assert");
const os = require("node:os");
const path = require("node:path");

const {
  cleanWaitBudgetMs,
  CLEAN_WAIT_MAX_MS,
  CLEAN_CONTEXT_MAX,
  cleanTranscriptBudget,
} = require("../main/util/clean-budget");
const registry = require("../main/engines/registry");
const { withStubs } = require("./helpers/stub-modules");

const MINUTE = 60 * 1000;
// The built-in Clean prompt is about 2,100 characters.
const PROMPT = 2100;

test("cleanup wait: a short dictation on a warm model gets minutes, not the old 20-minute ceiling", () => {
  const warm = cleanWaitBudgetMs({ promptChars: PROMPT, transcriptChars: 300, outputRatio: 1, cold: false });
  assert.ok(warm >= 2 * MINUTE && warm <= 5 * MINUTE, `${warm / MINUTE} min`);
});

test("cleanup wait: a cold load and a longer input each add to the budget", () => {
  const base = { promptChars: PROMPT, transcriptChars: 300, outputRatio: 1, cold: false };
  const warm = cleanWaitBudgetMs(base);
  const cold = cleanWaitBudgetMs({ ...base, cold: true });
  const longer = cleanWaitBudgetMs({ ...base, transcriptChars: 3000 });
  const rewrite = cleanWaitBudgetMs({ ...base, outputRatio: 2 });
  assert.ok(cold > warm, "a cold load adds time");
  assert.ok(longer > warm, "a longer input adds time");
  assert.ok(rewrite > warm, "a style that may write more adds time");
  // A long custom prompt or dictionary is prefilled too.
  assert.ok(cleanWaitBudgetMs({ ...base, promptChars: PROMPT * 4 }) > warm);
});

test("cleanup wait: the longest dictation on a slow CPU keeps the full allowance, and nothing gets more", () => {
  // The largest transcript the biggest context holds, behind a cold load.
  const chars = CLEAN_CONTEXT_MAX * 3;
  const longest = cleanWaitBudgetMs({ promptChars: PROMPT, transcriptChars: chars, outputRatio: 2, cold: true });
  assert.strictEqual(longest, CLEAN_WAIT_MAX_MS);
  assert.strictEqual(CLEAN_WAIT_MAX_MS, 20 * MINUTE);
  // A dictation of the default Max dictation length (10 minutes) on a warm
  // model still gets well over ten minutes of silence before it is given up.
  const tenMinutes = cleanTranscriptBudget(10 * 60) * 4;
  const warmLong = cleanWaitBudgetMs({ promptChars: PROMPT, transcriptChars: tenMinutes, outputRatio: 1, cold: false });
  assert.ok(warmLong > 10 * MINUTE && warmLong <= CLEAN_WAIT_MAX_MS, `${warmLong / MINUTE} min`);
  // Nonsense in is a budget out, never NaN or less than nothing.
  const odd = cleanWaitBudgetMs({ promptChars: Number.NaN, transcriptChars: -5, outputRatio: undefined });
  assert.ok(Number.isFinite(odd) && odd > 0);
});

// engines/index.js with its host and model manager faked: the clean request
// carries the budget for its own input and the worker's load state.
function loadFacade(loaded) {
  const indexPath = require.resolve("../main/engines/index");
  const electronPath = require.resolve("electron", { paths: [path.dirname(indexPath)] });
  const sent = [];
  const host = {
    createHost: () => ({
      request: async (type, args, opts) => {
        sent.push({ type, args, opts });
        return type === "clean" ? args.transcript : { ready: true };
      },
      getLoadedModel: () => loaded,
      stop() {},
      onExit() {},
    }),
  };
  const manager = { isInstalled: () => true, modelDir: (base, model) => path.join(base, model.kind, model.id) };
  const facade = withStubs(
    {
      [electronPath]: { app: { getPath: () => os.tmpdir() } },
      [require.resolve("../main/engines/host")]: host,
      [require.resolve("../main/engines/model-manager")]: manager,
    },
    [indexPath],
    () => require(indexPath)
  );
  return { facade, sent };
}

test("cleanup wait: engines.clean sends its budget as the request's heartbeat ceiling", async () => {
  const model = registry.DEFAULT_CLEANUP_MODEL;
  const cfg = { builtin: { model }, style: "clean" };
  const said = "Hello there, this is a short dictation.";

  const warm = loadFacade(model);
  await warm.facade.clean(said, cfg);
  const warmCeiling = warm.sent.find((r) => r.type === "clean").opts.heartbeatCeilingMs;

  const cold = loadFacade(null);
  await cold.facade.clean(said, cfg);
  const coldCeiling = cold.sent.find((r) => r.type === "clean").opts.heartbeatCeilingMs;

  assert.ok(Number.isFinite(warmCeiling) && warmCeiling < 5 * MINUTE, `${warmCeiling / MINUTE} min`);
  assert.ok(coldCeiling > warmCeiling, "a model that isn't loaded gets its load time");

  const long = loadFacade(model);
  await long.facade.clean(said.repeat(60), cfg);
  assert.ok(long.sent.find((r) => r.type === "clean").opts.heartbeatCeilingMs > warmCeiling);
});
