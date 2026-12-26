const { test } = require("node:test");
const assert = require("node:assert/strict");
const { practice } = require("../main/wizard-practice");
const { wavPcm16 } = require("../main/util/wav");

function fixture() {
  const calls = [];
  const settings = {
    stt: { engine: "builtin" },
    cleanup: { engine: "builtin", enabled: true },
    audio: { maxRecordingSeconds: 600 },
  };
  const services = {
    engines: { getSttReadiness: () => ({ ok: true }), getCleanupReadiness: () => ({ ok: true }) },
    route: {
      async transcribe(wav, cfg) {
        const { frameCount, sampleRate } = wavPcm16(wav);
        calls.push(["speech", cfg.engine, frameCount, sampleRate]);
        return "um fix the bug";
      },
      async clean(raw, cfg) {
        calls.push(["clean", cfg.engine, raw]);
        return "Fix the bug.";
      },
    },
  };
  const controller = new AbortController();
  return {
    calls,
    settings,
    services,
    controller,
    run: (report) => practice(services, settings, new Float32Array(1600), controller.signal, report),
  };
}
test("practice only returns text to its caller, using the local speech and optional cleanup engines", async () => {
  const { run, calls } = fixture();
  assert.deepEqual(await run(), { text: "Fix the bug.", cleaned: true });
  assert.deepEqual(calls, [
    ["speech", "builtin", 1600, 16000],
    ["clean", "builtin", "um fix the bug"],
  ]);
});
test("a worker exit retries the same local take and reports progress through cleanup", async () => {
  const { run, services } = fixture();
  const stages = [];
  const { transcribe } = services.route;
  let attempts = 0;
  services.route.transcribe = (...args) => {
    if (++attempts === 1) throw Object.assign(new Error("worker stopped"), { code: "ENGINE_EXITED" });
    return transcribe(...args);
  };
  assert.deepEqual(await run((stage) => stages.push(stage)), { text: "Fix the bug.", cleaned: true });
  assert.equal(attempts, 2);
  assert.deepEqual(stages, ["retrying", "cleaning"]);
});
for (const key of ["stt", "cleanup"])
  test(`practice refuses remote ${key} before processing any samples`, async () => {
    const { settings, run, calls } = fixture();
    settings[key].engine = "remote";
    await assert.rejects(run);
    assert.deepEqual(calls, []);
  });
for (const reason of ["off", "downloading", "failed", "empty"])
  test(`practice keeps raw speech if cleanup is ${reason}`, async () => {
    const { services, settings, run } = fixture();
    if (reason === "off") settings.cleanup.enabled = false;
    if (reason === "downloading") services.engines.getCleanupReadiness = () => ({ ok: false });
    if (reason === "failed")
      services.route.clean = async () => {
        throw Error("unavailable");
      };
    if (reason === "empty") services.route.clean = async () => " ";
    assert.deepEqual(await run(), { text: "um fix the bug", cleaned: false });
  });
test("cancelling practice during speech or cleanup discards late results", async () => {
  for (const stage of ["transcribe", "clean"]) {
    const { services, controller, run } = fixture();
    services.route[stage] = async () => {
      controller.abort();
      return "stale";
    };
    await assert.rejects(run, { name: "AbortError" });
  }
});
