// Validate the cleanup hardening on a real model: the fenced turn
// (main/util/cleanup-turn.js) and the reply check (main/util/cleanup-output
// .js) that sends a reply that answers the dictation back as the raw
// transcript. A rejection of an ordinary dictation's cleanup is a visible
// regression ("cleanup failed"), so every rejection is written out for a
// person to classify.
//
//   node scripts/eval-cleanup-guard.mjs --out=<dir> [--seeds=1,2,3] [--gpu] \
//     [--turns=fenced,unfenced] [--configs=clean/standard,…] <model.gguf>
//
// Every corpus in scripts/dictation-corpus.js, under each tidied style x
// formatting profile, prompted as the engine worker prompts (resolveCleanup,
// cleanupUserTurn, the cleanMaxTokens cap, a maxTokens stop is a runaway) and
// once more with the turn as it was before the fence ("Transcript:" label),
// so the two can be compared on the same seeds. Not in the test suite: it
// needs a multi-GB model. Output: <out>/<model>.jsonl, one row per clean.

import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import * as llamaCpp from "node-llama-cpp";

const require = createRequire(import.meta.url);
const { DEFAULTS } = require("../main/settings");
const { resolveCleanup } = require("../main/cleanup-styles");
const { cleanupUserTurn, cleanupSamplingOptions, cleanupChatWrapper } = require("../main/util/cleanup-turn");
const { checkCleanupOutput } = require("../main/util/cleanup-output");
const { cleanMaxTokens } = require("../main/util/clean-budget");
const metrics = require("./cleanup-metrics");
const { SHORT, REPORTED, FLUENT, TECHNICAL, TECHNICAL_HELDOUT } = require("./dictation-corpus");

// The turn before the fence (16b9412^): the same rules, a plain label.
function unfencedUserTurn(systemPrompt, transcript) {
  return `${systemPrompt}\n\nTranscript:\n${transcript}\n\nCleaned transcript:`;
}

const CORPORA = {
  short: SHORT,
  reported: REPORTED,
  fluent: [FLUENT.raw],
  technical: TECHNICAL,
  heldout: TECHNICAL_HELDOUT,
};
const CONFIGS = [
  { style: "clean", formattingStyle: "standard" },
  { style: "polished", formattingStyle: "standard" },
  { style: "clean", formattingStyle: "code-safe" },
  { style: "polished", formattingStyle: "code-safe" },
];
const TURNS = { fenced: cleanupUserTurn, unfenced: unfencedUserTurn };

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : dflt;
};
const modelPath = args.find((a) => !a.startsWith("--"));
if (!modelPath) throw new Error("usage: eval-cleanup-guard.mjs --out=<dir> [--seeds=1,2,3] [--gpu] <model.gguf>");
const out = opt("out", null);
if (!out) throw new Error("--out is required");
const seeds = opt("seeds", "1,2,3").split(",").map(Number);
const turnsWanted = opt("turns", "fenced,unfenced").split(",");
// --configs=clean/standard,polished/code-safe runs a subset.
const configsWanted = opt("configs", null);
const RUN_CONFIGS = configsWanted
  ? CONFIGS.filter((c) => configsWanted.split(",").includes(`${c.style}/${c.formattingStyle}`))
  : CONFIGS;

const llama = await llamaCpp.getLlama(args.includes("--gpu") ? {} : { gpu: false });
const model = await llama.loadModel({ modelPath });
const context = await model.createContext({ contextSize: 4096 });
const sequence = context.getSequence();
const session = new llamaCpp.LlamaChatSession({
  contextSequence: sequence,
  chatWrapper: cleanupChatWrapper(llamaCpp, model),
});

fs.mkdirSync(out, { recursive: true });
const file = path.join(out, `${path.basename(modelPath, ".gguf")}.jsonl`);
fs.writeFileSync(file, "");
const t0 = Date.now();
let n = 0;

for (const cfg of RUN_CONFIGS) {
  const { systemPrompt, sampling, outputRatio } = resolveCleanup({ ...DEFAULTS.cleanup, ...cfg });
  for (const [corpus, items] of Object.entries(CORPORA)) {
    for (const [index, item] of items.entries()) {
      const { text: input, literals } = metrics.corpusItem(item);
      for (const seed of seeds) {
        for (const turn of turnsWanted) {
          session.resetChatHistory();
          await sequence.clearHistory();
          const { responseText, stopReason } = await session.promptWithMeta(TURNS[turn](systemPrompt, input), {
            ...cleanupSamplingOptions(sampling),
            seed,
            maxTokens: cleanMaxTokens(model.tokenize(input).length, outputRatio),
          });
          const raw = (responseText || "").trim();
          const runaway = stopReason === "maxTokens";
          let output = raw;
          let rejected = null;
          let error = null;
          if (!runaway) {
            try {
              output = checkCleanupOutput(input, raw, { outputRatio, ...cfg });
            } catch (e) {
              error = e.message;
              rejected = /\(([\w-]+)\)$/.exec(e.message)?.[1] || e.code || "error";
            }
          }
          const score = metrics.scoreOutput({ input, output, stopReason, systemPrompt, corpus, literals });
          delete score.delivered;
          const row = { ...cfg, turn, corpus, index, seed, runaway, rejected, error, ...score, input, output: raw };
          fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
          n++;
          if (n % 25 === 0) process.stderr.write(`${n} cleans, ${Math.round((Date.now() - t0) / 1000)}s\n`);
        }
      }
    }
  }
}
process.stderr.write(`done: ${n} cleans in ${Math.round((Date.now() - t0) / 1000)}s -> ${file}\n`);
await context.dispose();
await model.dispose();
