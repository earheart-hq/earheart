// The real card and session together: background selection work must not
// prevent the user from stopping or cancelling a restarted recording.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { createCommandSession } = require("../main/commands/session");

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function restartedCard() {
  const gate = deferred();
  const nodes = new Map();
  const element = (id) => {
    if (!nodes.has(id))
      nodes.set(id, {
        addEventListener(_event, fn) {
          this.click = fn;
        },
      });
    return nodes.get(id);
  };
  const listeners = {};
  let slow = false,
    handlers,
    sid = 0;
  const calls = { stops: 0, cancels: 0, channels: [] };
  const session = createCommandSession({
    getConfig: () => ({}),
    selection: { capture: () => (slow ? gate.promise : Promise.resolve({ ok: true, text: "selection" })) },
    platform: { fingerprintSupport: () => ({ ok: false }) },
    startRecording: (h) => {
      handlers = h;
      return ++sid;
    },
    stopRecording: () => {
      calls.stops++;
    },
    cancelRecording: () => {
      calls.cancels++;
    },
    onView: (view) => listeners["command:state"]?.(view),
  });
  vm.runInNewContext(fs.readFileSync(require.resolve("../renderer/command.js"), "utf8"), {
    document: { getElementById: element },
    // The card's i18n client (renderer/i18n-client.js), in English.
    i18n: { t: require("../renderer/i18n").createTranslator().t, onChange: () => () => {} },
    earheart: {
      on: (channel, fn) => {
        listeners[channel] = fn;
      },
      invoke: (channel, payload) => {
        calls.channels.push(channel);
        if (channel === "command:get") return Promise.resolve({ ok: true, view: session.peek() });
        if (channel === "command:restart") return session.restart(payload.id);
        if (channel === "command:stop") return Promise.resolve(session.stop(payload.id));
        if (channel === "command:cancel") return Promise.resolve(session.cancel(payload.id));
        throw new Error(`Unexpected IPC: ${channel}`);
      },
    },
  });
  await session.begin();
  handlers.onEnd(sid, "empty");
  slow = true;
  const restarting = element("again").click();
  assert.equal(session.peek().phase, "recording");
  assert.equal(element("finish").hidden, false);
  return {
    session,
    calls,
    element,
    async cleanup() {
      gate.resolve({ ok: true, text: "selection" });
      await restarting;
      session.dispose();
    },
  };
}

test("Finish speaking works while Speak again is waiting for the selection", async (t) => {
  const r = await restartedCard();
  t.after(() => r.cleanup());
  await r.element("finish").click();
  await r.element("finish").click();
  assert.equal(r.calls.stops, 1);
  assert.equal(r.session.peek().phase, "transcribing");
  // Interrupt completion must not release the outstanding restart's guard.
  await r.element("again").click();
  assert.equal(r.calls.channels.filter((c) => c === "command:restart").length, 1);
});

test("Cancel works while Speak again is waiting for the selection", async (t) => {
  const r = await restartedCard();
  t.after(() => r.cleanup());
  await r.element("cancel").click();
  assert.equal(r.calls.cancels, 1);
  assert.equal(r.session.peek(), null);
});

// The card alone, over a scripted bridge: what a button's reply puts on screen.
// `reply` answers the action channels; command:state pushes a view.
function card(reply) {
  const nodes = new Map();
  const element = (id) => {
    if (!nodes.has(id))
      nodes.set(id, {
        hidden: false,
        disabled: false,
        textContent: "",
        addEventListener(_event, fn) {
          this.click = fn;
        },
      });
    return nodes.get(id);
  };
  const listeners = {};
  vm.runInNewContext(fs.readFileSync(require.resolve("../renderer/command.js"), "utf8"), {
    document: { getElementById: element },
    i18n: { t: require("../renderer/i18n").createTranslator().t, onChange: () => () => {} },
    earheart: {
      on: (channel, fn) => {
        listeners[channel] = fn;
      },
      invoke: (channel, payload) =>
        channel === "command:get" ? Promise.resolve({ ok: true, view: null }) : reply(channel, payload),
    },
  });
  const push = (view) => listeners["command:state"](view);
  const notice = () => (element("notice").hidden ? "" : element("notice").textContent);
  return { element, push, notice };
}

const READY = {
  id: 3,
  mode: "rewrite",
  phase: "ready",
  selection: "old",
  instruction: "fix it",
  output: "new",
  selectionPending: false,
  remote: false,
  error: null,
  captureNote: null,
  notice: null,
  applyNote: null,
  canApply: true,
  canCopy: true,
  canRetry: false,
};

test("a failure that carries only an error is shown, not dropped", async () => {
  const c = card(async () => ({ ok: false, error: "The command failed" }));
  c.push(READY);
  await c.element("copy").click();
  assert.equal(c.notice(), "The command failed");
  await c.element("apply").click();
  assert.equal(c.notice(), "The command failed");
});

test("a reply's reason is shown even when the view carries no notice", async () => {
  const c = card(async () => ({ ok: false, blocked: true, reason: "Apply is off" }));
  c.push(READY);
  await c.element("apply").click();
  assert.equal(c.notice(), "Apply is off");
});

test("a reply with both a reason and an error shows both, once each", async () => {
  const c = card(async () => ({ ok: false, reason: "Nothing was replaced.", error: "The command failed" }));
  c.push(READY);
  await c.element("apply").click();
  assert.equal(c.notice(), "Nothing was replaced. The command failed");
  const same = card(async () => ({ ok: false, reason: "Same", error: "Same" }));
  same.push(READY);
  await same.element("apply").click();
  assert.equal(same.notice(), "Same");
});

test("a rejected request says the action failed", async () => {
  const c = card(async () => {
    throw new Error("gone");
  });
  c.push(READY);
  await c.element("copy").click();
  assert.equal(c.notice(), "That didn't work. Try again.");
});

test("a failed Copy replaces an earlier success notice", async () => {
  const c = card(async () => ({ ok: false, error: "The command failed" }));
  c.push({ ...READY, notice: "Copied to the clipboard" });
  await c.element("copy").click();
  assert.equal(c.notice(), "The command failed");
});

test("the next view from main clears a reply's error", async () => {
  const c = card(async () => ({ ok: false, error: "The command failed" }));
  c.push(READY);
  await c.element("copy").click();
  c.push({ ...READY, notice: "Copied to the clipboard" });
  assert.equal(c.notice(), "Copied to the clipboard");
  c.push(READY);
  assert.equal(c.notice(), "");
});

test("a quiet failure (stale, cancelled) adds no text", async () => {
  const c = card(async () => ({ ok: false, stale: true }));
  c.push(READY);
  await c.element("apply").click();
  assert.equal(c.notice(), "");
});

// Electron rejects an invoke whose handler threw with "Error invoking remote
// method …" around the raw cause; no button may put any of it on the card.
test("no rejected request puts the raw rejection on the card", async () => {
  const { rejection, leaksRaw } = require("./helpers/i18n-client");
  for (const button of ["copy", "apply", "retry", "again", "finish", "cancel"]) {
    const c = card(async (channel) => {
      throw rejection(channel);
    });
    c.push({ ...READY, canRetry: true, phase: button === "finish" ? "recording" : "ready" });
    await c.element(button).click();
    const texts = ["notice", "error", "output", "instruction", "selection"].map((id) => c.element(id).textContent);
    assert.ok(!texts.some(leaksRaw), `${button}: ${JSON.stringify(texts)}`);
    assert.equal(c.notice(), "That didn't work. Try again.", button);
  }
});
