// The reporting take for word loss and stray capitals at piece joins
// (test/fixtures/huge-pr-review-join.wav), decoded by the real model through
// main/chunked-decode.js: without a live-preview snapshot, and with the
// broken snapshot's chunk committed at 5.2 s (where the user's was) and at
// 5.0 and 5.12 s (where the old cuts invented a word). Exits 1 if any
// scenario loses a word of the reference or comes back partial. Not in the
// unit suite: it needs the int8 Parakeet model.
//
//   xvfb-run -a npx electron scripts/piece-joins-check.js --no-sandbox \
//     --model-dir <dir of parakeet-tdt-0.6b-v3-int8> [--record]
//
// --record writes test/fixtures/huge-pr-review-join.replay.json: every input
// the model was given (by the sha1 of the WAV) with its text, added to the
// ones already there, and each scenario with the text it came to.
// test/salvage-pieces.test.js replays it through a fake worker, so re-record
// whenever the cuts change. The file also holds the decodes of the cuts
// before the fix (recorded the same way from that code), so the test shows
// what those cuts lost rather than just a missing recording.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const registry = require("../main/engines/registry");
const { transcribeChunked } = require("../main/chunked-decode");
const { SAMPLE_RATE } = require("../main/util/wav");
const e = require("./stt-eval");

const FIXTURE = path.join(__dirname, "..", "test", "fixtures", "huge-pr-review-join.wav");
const REPLAY = path.join(__dirname, "..", "test", "fixtures", "huge-pr-review-join.replay.json");
const REFERENCE = "Okay. Uh can you do another review? I need to make sure this huge PR is doing well.";
// The user's live-preview text for its first chunk, as near as the log
// shows it: inferred from the delivered (cleaned) text, not recorded.
const LIVE_TEXT = "Okay. Can you do another review? I need to make sure this";

const chunkAt = (sec) => ({
  salvageChunks: [{ from: 0, to: Math.round(sec * SAMPLE_RATE), text: LIVE_TEXT }],
  salvageText: LIVE_TEXT,
});
const SCENARIOS = [
  { name: "without a live-preview snapshot", options: {} },
  { name: "with the live chunk committed at 5.2 s", options: chunkAt(5.2) },
  { name: "with the live chunk committed at 5.0 s", options: chunkAt(5.0) },
  { name: "with the live chunk committed at 5.12 s", options: chunkAt(5.12) },
  // The final pass as it ships: a take within the cap is decoded whole too.
  { name: "as the final pass decodes it", options: { wholeTake: true } },
  { name: "as the final pass decodes it after the 5.2 s chunk", options: { ...chunkAt(5.2), wholeTake: true } },
];

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--model-dir");
  if (at < 0 || !args[at + 1]) throw new Error("--model-dir <dir> is required");
  const record = args.includes("--record");
  const model = registry.getModel("stt", "parakeet-tdt-0.6b-v3-int8");
  const { createHost } = require("../main/engines/host");
  const host = createHost({ serviceName: "earheart-piece-joins" });
  await host.request(
    "load-stt",
    { dir: path.resolve(args[at + 1]), sherpa: model.sherpa, modelId: model.id },
    { timeoutMs: 600000 }
  );
  const decodes = record && fs.existsSync(REPLAY) ? JSON.parse(fs.readFileSync(REPLAY, "utf8")).decodes : {};
  const runTranscribe = async (wav) => {
    const ab = wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength);
    const reply = await host.request("transcribe", { wav: ab }, { timeoutMs: 120000 });
    const text = (reply?.text || "").trim();
    decodes[crypto.createHash("sha1").update(wav).digest("hex")] = text;
    return text;
  };
  const wav = fs.readFileSync(FIXTURE);
  const ref = e.normalise(REFERENCE);
  let failed = false;
  const scenarios = [];
  try {
    for (const s of SCENARIOS) {
      const r = await transcribeChunked(wav, { runTranscribe, ...s.options });
      const hyp = e.normalise(r.text);
      const missing = ref.filter((w) => !hyp.includes(w));
      const ok = !r.partial && !missing.length;
      if (!ok) failed = true;
      console.log(`${ok ? "ok  " : "FAIL"} ${s.name}: ${JSON.stringify(r.text)}${r.partial ? " (partial)" : ""}`);
      if (missing.length) console.log(`     missing: ${missing.join(" ")}`);
      scenarios.push({ ...s, expected: r.text });
    }
  } finally {
    host.stop();
  }
  if (record) {
    fs.writeFileSync(REPLAY, `${JSON.stringify({ reference: REFERENCE, scenarios, decodes }, null, 2)}\n`);
    console.log(`recorded ${Object.keys(decodes).length} decodes to ${path.relative(process.cwd(), REPLAY)}`);
  }
  return failed ? 1 : 0;
}

const { app } = require("electron");
app.whenReady().then(() =>
  main().then(
    (code) => app.exit(code),
    (err) => {
      console.error(err?.stack || err);
      app.exit(1);
    }
  )
);
