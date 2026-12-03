// The shared guards of the model and update downloads (#427 audit 05 L2/L3):
// a no-bytes idle watchdog, a free-space preflight, and the disk-full error
// the UI shows instead of a raw "ENOSPC: no space left on device, write".

const { test } = require("node:test");
const assert = require("node:assert");
const os = require("node:os");

const guard = require("../main/util/download-guard");
const { describeError } = require("../main/error-text");

const GB = 1024 ** 3;
const fakeStatfs = (freeBytes) => async () => ({ bavail: freeBytes / 4096, bsize: 4096 });

test("the idle watchdog aborts once no bytes arrive for its interval", async () => {
  const watchdog = guard.idleWatchdog(40);
  try {
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(watchdog.stalled, true);
    assert.strictEqual(watchdog.signal.aborted, true);
  } finally {
    watchdog.stop();
  }
});

test("every touch re-arms the idle watchdog", async () => {
  const watchdog = guard.idleWatchdog(600);
  try {
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 100));
      watchdog.touch();
    }
    assert.strictEqual(watchdog.stalled, false, "steady bytes never trip it");
  } finally {
    watchdog.stop();
  }
});

test("a stopped watchdog never fires, and the caller's abort is not a stall", async () => {
  const stopped = guard.idleWatchdog(20);
  stopped.stop();
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(stopped.stalled, false);

  const user = new AbortController();
  const watchdog = guard.idleWatchdog(1000, user.signal);
  try {
    user.abort();
    assert.strictEqual(watchdog.signal.aborted, true, "the combined signal follows the caller");
    assert.strictEqual(watchdog.stalled, false, "a cancel is not reported as a stall");
    assert.strictEqual(user.signal.aborted, true);
  } finally {
    watchdog.stop();
  }
});

test("the stalled error names the interval and maps to its translated text", () => {
  const err = guard.stalledError(30_000);
  assert.strictEqual(err.code, "ESTALLED");
  assert.match(err.message, /30 s/);
  assert.strictEqual(describeError(err), err.message);
});

test("ensureFreeSpace refuses a download that would not fit, with both sizes in the message", async () => {
  await assert.rejects(
    () => guard.ensureFreeSpace(os.tmpdir(), 7e9, { statfs: fakeStatfs(2e9) }),
    (err) => {
      assert.strictEqual(err.code, "ENOSPC");
      assert.match(err.message, /7\.3 GB/, "the stated need includes the margin");
      assert.match(err.message, /2 GB/);
      assert.doesNotMatch(err.message, /ENOSPC/);
      assert.strictEqual(describeError(err), err.message);
      return true;
    }
  );
});

test("ensureFreeSpace keeps a safety margin above the bytes still to fetch", async () => {
  const needed = 1 * GB;
  await guard.ensureFreeSpace(os.tmpdir(), needed, {
    statfs: fakeStatfs(needed + guard.FREE_SPACE_MARGIN_BYTES),
  });
  await assert.rejects(
    () => guard.ensureFreeSpace(os.tmpdir(), needed, { statfs: fakeStatfs(needed + 4096) }),
    (err) => {
      assert.strictEqual(err.code, "ENOSPC");
      // 1.07 GB free against 1.07 GB + the margin: the message must not read
      // as if the download fits.
      assert.match(err.message, /1\.3 GB/);
      assert.match(err.message, /1\.1 GB/);
      return true;
    }
  );
});

test("ensureFreeSpace fails open when the free space can't be read, and skips nothing-to-fetch", async () => {
  const broken = async () => {
    throw Object.assign(new Error("not supported"), { code: "ENOSYS" });
  };
  await guard.ensureFreeSpace(os.tmpdir(), 100 * GB, { statfs: broken });
  let called = false;
  await guard.ensureFreeSpace(os.tmpdir(), 0, {
    statfs: async () => {
      called = true;
      return { bavail: 0, bsize: 4096 };
    },
  });
  assert.strictEqual(called, false);
});

test("asDiskFull turns a raw ENOSPC into user copy and leaves anything else alone", () => {
  const raw = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  const mapped = guard.asDiskFull(raw);
  assert.notStrictEqual(mapped, raw);
  assert.strictEqual(mapped.code, "ENOSPC");
  assert.doesNotMatch(mapped.message, /ENOSPC/);
  assert.match(mapped.message, /space/i);
  assert.strictEqual(describeError(mapped), mapped.message);

  const other = new Error("Checksum mismatch for x");
  assert.strictEqual(guard.asDiskFull(other), other);
  const already = guard.asDiskFull(mapped);
  assert.strictEqual(already, mapped, "an already-mapped error passes through");
});

test("asWriteRefused turns a models folder Earheart can't write into its own code, keeping the cause", () => {
  for (const code of ["EACCES", "EPERM", "EROFS"]) {
    const raw = Object.assign(new Error(`${code}: operation not permitted, open '/home/someone/models/x.part'`), {
      code,
    });
    const mapped = guard.asWriteRefused(raw);
    assert.strictEqual(mapped.code, "DOWNLOAD_NOT_PERMITTED", code);
    assert.strictEqual(mapped.cause, raw, code);
    const text = describeError(mapped);
    assert.match(text, /permissions/, code);
    assert.doesNotMatch(text, /someone|\.part/, code);
  }
  const other = new Error("Checksum mismatch for x");
  assert.strictEqual(guard.asWriteRefused(other), other);
});
