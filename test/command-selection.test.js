// Selection capture (main/commands/selection.js, #344): the user's clipboard is
// borrowed and must come back on every path, and a failed capture must say
// why instead of returning an empty or stale selection.

const { test } = require("node:test");
const assert = require("node:assert");
const { createSelectionCapture } = require("../main/commands/selection");
const { MAX_SELECTION_CHARS } = require("../main/util/transform-turn");

// A clipboard fake holding text plus an "other" payload (an image, say) that
// only the snapshot/restore pair can bring back.
function fakeClipboard(initial = { text: "USER-CLIPBOARD", other: "image-bytes" }) {
  const state = { ...initial };
  return {
    state,
    readText: async () => state.text ?? "",
    async writeText(text) {
      state.text = text;
      delete state.other;
    },
    clear() {
      delete state.text;
      delete state.other;
    },
  };
}

// `lateCopyMs: null` keeps the shipped default; `cursor` is the pointer
// position the late-copy watch reads.
function rig({
  copies,
  platform = {},
  clipboard = fakeClipboard(),
  copyTimeoutMs = 60,
  lateCopyMs = 50,
  cursor = null,
  snapshotFails = false,
} = {}) {
  const calls = { copy: 0, restores: 0, snapshots: 0 };
  const fakePlatform = {
    captureSupport: () => ({ ok: true }),
    secureInputActive: async () => false,
    waitForModifiersReleased: async () => true,
    // What the target app does when sent Ctrl+C: puts `copies` on the clipboard.
    sendCopy: async () => {
      calls.copy++;
      if (typeof copies === "function") return copies(clipboard);
      if (copies !== undefined) clipboard.state.text = copies;
    },
    ...platform,
  };
  const capture = createSelectionCapture({
    clipboard,
    snapshot: async () => {
      calls.snapshots++;
      if (snapshotFails) throw new Error("type not present");
      return clipboard.state.text !== undefined || clipboard.state.other !== undefined ? { ...clipboard.state } : null;
    },
    restore: async (snap) => {
      calls.restores++;
      for (const k of Object.keys(clipboard.state)) delete clipboard.state[k];
      Object.assign(clipboard.state, snap);
    },
    platform: fakePlatform,
    copyTimeoutMs,
    ...(lateCopyMs === null ? {} : { lateCopyMs }),
    ...(cursor ? { cursorPoint: () => ({ ...cursor }) } : {}),
    modifierWaitMs: 10,
  });
  return { capture: (signal) => capture.capture(signal), settle: () => capture.settle(), clipboard, calls };
}

const unchanged = (r) => assert.deepStrictEqual(r.clipboard.state, { text: "USER-CLIPBOARD", other: "image-bytes" });

test("a selection is returned and the clipboard is put back exactly", async () => {
  const r = rig({ copies: "selected words" });
  const result = await r.capture();
  assert.deepStrictEqual(result, { ok: true, text: "selected words" });
  unchanged(r);
});

test("an empty selection fails as empty and leaves the clipboard unchanged", async () => {
  const r = rig({ copies: undefined });
  const result = await r.capture();
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, "empty");
  unchanged(r);
});

test("a selection of only whitespace is empty", async () => {
  const r = rig({ copies: "  \n\t " });
  assert.strictEqual((await r.capture()).reason, "empty");
  unchanged(r);
});

test("the same text already on the clipboard is not mistaken for 'nothing selected'", async () => {
  // The sentinel makes a copy of identical text distinguishable from no copy.
  const r = rig({ clipboard: fakeClipboard({ text: "same" }), copies: "same" });
  assert.deepStrictEqual(await r.capture(), { ok: true, text: "same" });
  assert.deepStrictEqual(r.clipboard.state, { text: "same" });
});

test("a clipboard that can't be snapshotted is left alone: no marker, no copy keystroke", async () => {
  const r = rig({ copies: "selected words", snapshotFails: true });
  const result = await r.capture();
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, "unavailable");
  assert.strictEqual(r.calls.copy, 0, "no copy chord without a way to put the clipboard back");
  unchanged(r);
});

test("a keystroke tool that fails reports unavailable and restores the clipboard", async () => {
  const r = rig({
    copies: () => {
      throw new Error("xdotool: no display");
    },
  });
  const result = await r.capture();
  assert.strictEqual(result.reason, "unavailable");
  unchanged(r);
});

test("a keystroke tool that hangs reports a timeout and restores the clipboard", async () => {
  const r = rig({
    copies: () => {
      throw Object.assign(new Error("timed out"), { killed: true });
    },
  });
  const result = await r.capture();
  assert.strictEqual(result.reason, "timeout");
  unchanged(r);
});

test("hotkey modifiers still held: no copy is sent, the clipboard is untouched", async () => {
  const r = rig({ copies: "never", platform: { waitForModifiersReleased: async () => false } });
  const result = await r.capture();
  assert.strictEqual(result.reason, "modifiers-held");
  assert.strictEqual(r.calls.copy, 0, "Ctrl+Alt+C must never be sent");
  unchanged(r);
});

test("the copy waits for the modifiers before it is sent", async () => {
  const order = [];
  const r = rig({
    copies: "words",
    platform: {
      waitForModifiersReleased: async () => {
        order.push("released");
        return true;
      },
      sendCopy: async () => {
        order.push("copy");
        r.clipboard.state.text = "words";
      },
    },
  });
  await r.capture();
  assert.deepStrictEqual(order, ["released", "copy"]);
});

test("a secure field refuses the capture before anything is sent or written", async () => {
  const r = rig({ copies: "password", platform: { secureInputActive: async () => true } });
  const result = await r.capture();
  assert.strictEqual(result.reason, "secure");
  assert.strictEqual(r.calls.copy, 0);
  unchanged(r);
});

test("an unsupported platform is reported without touching the clipboard", async () => {
  const r = rig({ copies: "x", platform: { captureSupport: () => ({ ok: false, reason: "Install xdotool" }) } });
  const result = await r.capture();
  assert.deepStrictEqual([result.ok, result.reason, result.message], [false, "unavailable", "Install xdotool"]);
  assert.strictEqual(r.calls.copy, 0);
  unchanged(r);
});

test("a selection over the limit is refused, not truncated", async () => {
  const r = rig({ copies: "a".repeat(MAX_SELECTION_CHARS + 1) });
  assert.strictEqual((await r.capture()).reason, "too-long");
  unchanged(r);
  const ok = rig({ copies: "a".repeat(MAX_SELECTION_CHARS) });
  assert.strictEqual((await ok.capture()).ok, true);
});

test("cancelling before or during the capture leaves the clipboard unchanged", async () => {
  const early = rig({ copies: "x" });
  const controller = new AbortController();
  controller.abort();
  assert.strictEqual((await early.capture(controller.signal)).reason, "cancelled");
  assert.strictEqual(early.calls.copy, 0);
  unchanged(early);

  const live = new AbortController();
  const during = rig({ copies: undefined, copyTimeoutMs: 1000 });
  const pending = during.capture(live.signal);
  setTimeout(() => live.abort(), 30);
  assert.strictEqual((await pending).reason, "cancelled");
  unchanged(during);
});

test("a cancelled keystroke reports cancelled", async () => {
  const controller = new AbortController();
  const r = rig({
    copies: () => {
      controller.abort();
      throw Object.assign(new Error("aborted"), { aborted: true });
    },
  });
  assert.strictEqual((await r.capture(controller.signal)).reason, "cancelled");
  unchanged(r);
});

test("another app's copy during the capture is never overwritten by the restore", async () => {
  const r = rig({
    copies: (clipboard) => {
      clipboard.state.text = "selected";
    },
  });
  // Between the capture and the restore, something else copies.
  const realRead = r.clipboard.readText;
  let reads = 0;
  r.clipboard.readText = async () => {
    const value = await realRead();
    // The final check before restoring sees a foreign copy.
    return ++reads > 1 ? "FOREIGN COPY" : value;
  };
  const result = await r.capture();
  assert.strictEqual(result.ok, true);
  assert.strictEqual(r.calls.restores, 0, "the user's newer copy wins");
  assert.strictEqual(r.clipboard.state.text, "selected");
});

test("an empty clipboard is left empty after a capture", async () => {
  const r = rig({ clipboard: fakeClipboard({}), copies: "words" });
  assert.strictEqual((await r.capture()).ok, true);
  assert.deepStrictEqual(r.clipboard.state, {});
});

test("a failing restore doesn't lose the selection", async () => {
  const clipboard = fakeClipboard();
  const capture = createSelectionCapture({
    clipboard,
    snapshot: () => ({ text: "x" }),
    restore: () => {
      throw new Error("clipboard busy");
    },
    platform: {
      captureSupport: () => ({ ok: true }),
      secureInputActive: async () => false,
      waitForModifiersReleased: async () => true,
      sendCopy: async () => {
        clipboard.state.text = "words";
      },
    },
    copyTimeoutMs: 50,
    modifierWaitMs: 1,
  });
  assert.deepStrictEqual(await capture.capture(), { ok: true, text: "words" });
});

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a replacement capture waits for the aborted capture to restore the clipboard", async () => {
  const oldCopy = deferred();
  const newCopy = deferred();
  const firstControl = new AbortController();
  let copies = 0;
  const r = rig({
    platform: {
      sendCopy: async () => {
        if (++copies === 1) return oldCopy.promise;
        await newCopy.promise;
        r.clipboard.state.text = "replacement selection";
      },
    },
  });
  const first = r.capture(firstControl.signal);
  await tick(); // the old sentinel is on the clipboard, Copy still pending
  firstControl.abort();
  const second = r.capture();
  await tick();
  const copiesBeforeCleanup = copies;
  oldCopy.reject(Object.assign(new Error("aborted"), { aborted: true }));
  assert.strictEqual((await first).reason, "cancelled");
  await tick();
  newCopy.resolve();
  assert.deepStrictEqual(await second, { ok: true, text: "replacement selection" });
  unchanged(r);
  assert.strictEqual(copiesBeforeCleanup, 1, "a second Copy cannot borrow the first sentinel");
});

test("a cancelled queued capture never borrows the clipboard or sends Copy", async () => {
  const copying = deferred();
  const r = rig({
    copies: async (clipboard) => {
      await copying.promise;
      clipboard.state.text = "selection";
    },
  });
  const first = r.capture();
  await tick();
  const controller = new AbortController();
  const second = r.capture(controller.signal);
  controller.abort();
  copying.resolve();
  await first;
  assert.strictEqual((await second).reason, "cancelled");
  assert.strictEqual(r.calls.copy, 1);
  assert.strictEqual(r.calls.snapshots, 1);
  unchanged(r);
});

test("a rejected capture does not strand later clipboard captures", async () => {
  let checks = 0;
  const r = rig({
    copies: "selection",
    platform: {
      captureSupport: () => {
        if (++checks === 1) throw new Error("native probe failed");
        return { ok: true };
      },
    },
  });
  const first = r.capture();
  const second = r.capture();
  await assert.rejects(first, /native probe failed/);
  assert.deepStrictEqual(await second, { ok: true, text: "selection" });
  unchanged(r);
});

// --- a copy that arrives after the deadline (#427 L6) --------------------------
// Fake timers: the poll's sleeps and the deadline (Date) are mocked;
// setImmediate is not, so the promise chain between ticks can be flushed.

const flush = async () => {
  for (let i = 0; i < 5; i++) await tick();
};
async function advance(t, ms, step = 25) {
  for (let left = ms; left > 0; left -= step) {
    await flush();
    t.mock.timers.tick(Math.min(step, left));
  }
  await flush();
}

test("a copy answered after the deadline is undone, and is never the next capture's selection", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let copies = 0;
  const r = rig({
    copyTimeoutMs: 700,
    lateCopyMs: 2000,
    // The slow app: the first Copy gets no answer in time; the second one is
    // answered 200 ms after it is sent.
    copies: (clipboard) => {
      if (++copies === 2)
        setTimeout(() => {
          clipboard.state.text = "fresh selection";
          delete clipboard.state.other;
        }, 200);
    },
  });
  const first = r.capture();
  await advance(t, 800);
  assert.strictEqual((await first).reason, "empty");
  unchanged(r);

  // A new command starts at once, and the first Copy's answer lands while
  // the new one would be polling.
  const second = r.capture();
  await advance(t, 100);
  assert.strictEqual(r.calls.copy, 1, "the new Copy waits while the old one may still be answered");
  r.clipboard.state.text = "late selection";
  delete r.clipboard.state.other;
  await advance(t, 600);
  assert.deepStrictEqual(await second, { ok: true, text: "fresh selection" }, "not the first capture's late copy");
  unchanged(r);
});

test("with no late copy, the watch ends on its own and leaves the clipboard alone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const r = rig({ copyTimeoutMs: 700, lateCopyMs: 2000, copies: undefined });
  const first = r.capture();
  await advance(t, 800);
  assert.strictEqual((await first).reason, "empty");
  await advance(t, 2100);
  unchanged(r);
  assert.strictEqual(r.calls.restores, 1, "restored once, at the deadline");
  // The watch is over: a later copy by the user stays.
  r.clipboard.state.text = "the user's copy";
  await advance(t, 100);
  assert.strictEqual(r.clipboard.state.text, "the user's copy");
});

test("settle() ends the watch before Earheart writes the clipboard itself", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const r = rig({ copyTimeoutMs: 700, lateCopyMs: 2000, copies: undefined });
  const first = r.capture();
  await advance(t, 800);
  assert.strictEqual((await first).reason, "empty");
  r.settle(); // the card's Copy, or Apply's paste
  r.clipboard.state.text = "command result";
  await advance(t, 200);
  assert.strictEqual(r.clipboard.state.text, "command result", "our own write is not undone");
});

test("Windows: an empty read while the app holds the clipboard open is not the answer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const r = rig({
    copyTimeoutMs: 700,
    copies: (clipboard) => {
      clipboard.state.text = ""; // OpenClipboard held by the copying app
      setTimeout(() => {
        clipboard.state.text = "words";
      }, 300);
    },
  });
  const pending = r.capture();
  await advance(t, 400);
  assert.deepStrictEqual(await pending, { ok: true, text: "words" });
  unchanged(r);
});

// The watch can't tell a slow app's late copy from one the user makes. It is
// narrowed so the user's own copy survives in the likely cases: it undoes only
// in a short window right after the deadline, and never once the pointer has
// moved (the user is busy elsewhere). The next capture still waits the longer
// hold out, so a late copy can't become its selection.
test("a copy the user makes a second after a failed capture is kept", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const r = rig({ copyTimeoutMs: 700, lateCopyMs: null, copies: undefined });
  const first = r.capture();
  await advance(t, 800);
  assert.strictEqual((await first).reason, "empty");
  await advance(t, 1000);
  r.clipboard.state.text = "the user's copy";
  await advance(t, 1500);
  assert.strictEqual(r.clipboard.state.text, "the user's copy");
});

test("a late change right after the deadline is still undone with the shipped window", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const r = rig({ copyTimeoutMs: 700, lateCopyMs: null, copies: undefined });
  const first = r.capture();
  await advance(t, 800);
  assert.strictEqual((await first).reason, "empty");
  r.clipboard.state.text = "late selection";
  await advance(t, 200);
  unchanged(r);
});

test("once the pointer moves, a clipboard change is the user's and stays", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const cursor = { x: 10, y: 10 };
  const r = rig({ copyTimeoutMs: 700, lateCopyMs: 2000, copies: undefined, cursor });
  const first = r.capture();
  await advance(t, 800);
  assert.strictEqual((await first).reason, "empty");
  cursor.x = 300; // the user selects something with the mouse...
  await advance(t, 100);
  r.clipboard.state.text = "the user's copy"; // ...and copies it
  await advance(t, 300);
  assert.strictEqual(r.clipboard.state.text, "the user's copy");
});

test("the next capture still waits out the hold after the undo window ends", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let copies = 0;
  const r = rig({
    copyTimeoutMs: 700,
    lateCopyMs: null,
    copies: () => {
      copies++;
    },
  });
  const first = r.capture();
  await advance(t, 800);
  assert.strictEqual((await first).reason, "empty");
  await advance(t, 900); // past the undo window, inside the hold
  r.capture();
  await advance(t, 100);
  assert.strictEqual(copies, 1, "no second Copy while the first may still be answered");
  await advance(t, 2000);
  assert.strictEqual(copies, 2);
});
