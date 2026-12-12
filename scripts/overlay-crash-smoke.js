// Kills the real overlay's renderer (webContents.forcefullyCrashRenderer) and
// verifies the crash-loop guard in main/windows.js (audit L4) against real
// Chromium events, which test/windows.test.js can only model with a fake
// window:
//
//   1. A single crash reloads at once, the error status the crash produced is
//      replayed into the reloaded page, and the overlay records again.
//   2. Further crashes within the minute wait 1 s, 2 s and 4 s before
//      reloading; the fifth stops reloading and fires the crash-loop notice,
//      once.
//   3. After giving up, the next dictation replaces the dead window with one
//      that records; the replaced window's `closed` leaves the new one alone,
//      and the new one has a fresh crash budget.
//   4. A dictation during a backoff wait reloads at once, and the cancelled
//      timer reloads nothing later.
//   5. A renderer that dies mid-reload is reloaded again and still comes back.
//
// Along the way it pins the Chromium behaviour the guard relies on:
// isLoading() is true as soon as reload() returns (so the pipeline's
// whenOverlayReady waits for the reload instead of sending record:start into
// nothing), and a dying page never reports did-fail-load (so the reload's
// failure listener cannot be settled by the crash it is recovering from).
//
// Run under Electron:
//
//   xvfb-run -a npx electron scripts/overlay-crash-smoke.js --no-sandbox   # Linux
//   npx electron scripts/overlay-crash-smoke.js                            # macOS/Win

const { app, ipcMain, session, nativeTheme } = require("electron");
// A throwaway profile, set before main/ loads (as in overlay-smoke.js).
const { isolateProfile, assertIsolated } = require("./demo-profile");
const profile = isolateProfile(app, { prefix: "earheart-overlay-smoke-" });
const windows = require("../main/windows");
windows.init();
const { whenOverlayReady } = require("../main/dictation/overlay-bridge");
const { waitForLoad } = require("./wait-for-load");
const { installPermissionHandler } = require("../main/window-guard");
const { wavToFloat32 } = require("../main/util/wav");

app.commandLine.appendSwitch("use-fake-device-for-media-stream");
app.commandLine.appendSwitch("use-fake-ui-for-media-stream");

// Replacing a gave-up overlay destroys the only window before making the next
// one; like main.js, stay alive in between instead of quitting.
app.on("window-all-closed", () => {});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// How late a backoff reload may start. Timers on a loaded CI runner fire late,
// never early; 600 ms is well under the gap between two steps of the schedule
// (1 s -> 2 s), so a wrong step still fails. Early is allowed a few ms for
// clock granularity.
const LATE_MS = 600;
const EARLY_MS = 25;
// "At once": the reload starts inside the render-process-gone handler, so
// did-start-loading lands in the same tick. Generous for a slow runner.
const AT_ONCE_MS = 250;

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok });
  const suffix = detail ? ` (${detail})` : "";
  console.log(`[overlay-crash-smoke] ${ok ? "ok  " : "FAIL"} ${name}${suffix}`);
}

function waitForMessage(channel, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ipcMain.removeListener(channel, handler);
      reject(new Error(`timed out waiting for ${channel}`));
    }, timeoutMs);
    const handler = (_event, payload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    ipcMain.once(channel, handler);
  });
}

const cardStatus = (win) => win.webContents.executeJavaScript(`document.getElementById("card")?.dataset.status`);

async function waitForStatus(win, want, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await cardStatus(win);
    if (status === want) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for status "${want}" (at "${status}")`);
    await sleep(10);
  }
}

// Every load and crash event of every overlay window, in order, with the time
// it arrived and what isLoading() said then. Registered after createOverlay(),
// so on render-process-gone this runs after windows.js's own handler — and
// isLoading() there says whether that handler reloaded.
const events = [];
const watched = new WeakSet();
function watch(win) {
  if (watched.has(win)) return;
  watched.add(win);
  const wc = win.webContents;
  const id = wc.id;
  const push = (name, extra = {}) => events.push({ id, name, at: Date.now(), loading: wc.isLoading(), ...extra });
  for (const name of ["did-start-loading", "did-finish-load"]) wc.on(name, () => push(name));
  wc.on("did-fail-load", (_event, code, _description, _url, isMainFrame) =>
    push("did-fail-load", { code, isMainFrame })
  );
  wc.on("render-process-gone", (_event, details) => push("render-process-gone", { reason: details.reason }));
  // Nothing in here may throw: an exception out of a `closed` listener that
  // destroy() emits wedges Electron 45's main loop (no timer fires again).
  win.on("closed", () => events.push({ id, name: "closed", at: Date.now() }));
}

// The next event named `name` on `win` after index `from`, waiting up to
// `timeoutMs`; null when none came.
async function nextEvent(win, name, from, timeoutMs) {
  const id = win.webContents.id;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = events.slice(from).find((e) => e.id === id && e.name === name);
    if (found) return found;
    if (Date.now() > deadline) return null;
    await sleep(5);
  }
}

// Kill the renderer and wait for its render-process-gone; returns that event
// and the index the crash's events start from. A reload windows.js runs from
// its own render-process-gone handler logs did-start-loading BEFORE this
// file's gone event (reload() emits it synchronously, and windows.js's
// listener runs first), so a reload is looked for from `from`.
async function crash(win) {
  const from = events.length;
  win.webContents.forcefullyCrashRenderer();
  const gone = await nextEvent(win, "render-process-gone", from, 5000);
  if (!gone) throw new Error("forcefullyCrashRenderer produced no render-process-gone");
  return { gone, from };
}

// Crash, then time the reload windows.js schedules for it: the delay from the
// renderer's death to the reload's did-start-loading, and its load finishing.
async function crashAndReload(win, waitMs) {
  const { gone, from } = await crash(win);
  const started = await nextEvent(win, "did-start-loading", from, waitMs);
  if (!started) return { gone, delay: null };
  const finished = await nextEvent(win, "did-finish-load", events.indexOf(started) + 1, 15000);
  if (!finished) throw new Error("the reload never finished loading");
  return { gone, delay: started.at - gone.at };
}

const ERROR_STATUS = {
  status: "error",
  detail: { message: "Recording lost because the overlay stopped unexpectedly" },
};

// did-finish-load queues the layout and held status. The new page can still
// show its initial "starting" state until the renderer processes both pushes.
async function checkReplayedError(win, name) {
  await waitForStatus(win, "error", 5000);
  const { visible, detail } = await win.webContents.executeJavaScript(`({
    visible: document.getElementById("card").classList.contains("visible"),
    detail: document.getElementById("detail-text").textContent
  })`);
  check(name, visible && detail === ERROR_STATUS.detail.message, `visible=${visible} detail=${detail}`);
}

let rendererGone = 0;
let crashLoops = 0;
let crashLoopAt = 0;

// A dictation's start and stop, the way the pipeline drives the overlay:
// createOverlay() (which may reload or replace a crashed one), wait until it
// can hear (main/dictation/overlay-bridge), show it, record:start, and a
// record:stop answered with audio:captured.
let nextSid = 1;
async function dictate() {
  const sid = nextSid++;
  const win = windows.createOverlay();
  watch(win);
  const loadingAtAsk = win.webContents.isLoading();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("whenOverlayReady never settled")), 15000);
    whenOverlayReady(
      win,
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        reject(new Error("the overlay failed to load"));
      }
    );
  });
  windows.showOverlay();
  windows.sendToOverlay("record:start", { sid, deviceId: null, maxSeconds: 30, livePreview: { enabled: false } });
  await waitForStatus(win, "recording");
  await sleep(300);
  const captured = waitForMessage("audio:captured");
  windows.sendToOverlay("record:stop");
  const { sid: capturedSid, wav } = await captured;
  const samples = wavToFloat32(Buffer.from(wav)).samples.length;
  return {
    win,
    loadingAtAsk,
    ok: capturedSid === sid && samples > 0,
    detail: `sid=${capturedSid}/${sid} samples=${samples}`,
  };
}

const within = (delay, want) => delay !== null && delay >= want - EARLY_MS && delay <= want + LATE_MS;

app.whenReady().then(async () => {
  try {
    assertIsolated(app, profile);
    nativeTheme.themeSource = "dark";
    installPermissionHandler(session.defaultSession);
    ipcMain.on("record:error", (_event, payload) => {
      console.error("[overlay-crash-smoke] record:error:", payload?.message);
    });

    const win = windows.createOverlay({
      // As the pipeline does when a take was in progress: report the loss
      // through sendToOverlay(), which must hold it for the reloaded page.
      onOverlayRendererGone: () => {
        rendererGone++;
        windows.sendToOverlay("pipeline:status", ERROR_STATUS);
      },
      onOverlayCrashLoop: () => {
        crashLoops++;
        crashLoopAt = Date.now();
      },
    });
    watch(win);
    // did-finish-load fires while isLoading() still says true; did-stop-loading
    // follows in the same task. Ask whenOverlayReady from inside that gap: its
    // did-finish-load is already past, and it must still settle as ready.
    let gapLoading = null;
    const gapReady = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("whenOverlayReady asked in the load gap never settled")), 15000);
      win.webContents.once("did-finish-load", () => {
        gapLoading = win.webContents.isLoading();
        whenOverlayReady(
          win,
          () => {
            clearTimeout(timer);
            resolve("ready");
          },
          () => {
            clearTimeout(timer);
            resolve("failed");
          }
        );
      });
    });
    await waitForLoad(win.webContents);
    const gapOutcome = await gapReady;
    check(
      "asked between did-finish-load and did-stop-loading, whenOverlayReady settles as ready",
      gapLoading === true && gapOutcome === "ready",
      `isLoading=${gapLoading} outcome=${gapOutcome}`
    );
    const baseline = await dictate();
    check("the overlay records before any crash", baseline.ok, baseline.detail);

    // ---- 1. A single crash reloads at once and the overlay works after ----
    const first = await crashAndReload(win, 5000);
    check(
      "the first crash reloads at once",
      first.delay !== null && first.delay <= AT_ONCE_MS,
      `delay=${first.delay} ms`
    );
    check(
      "isLoading() is already true when the crash handler's reload() returns",
      first.gone.loading === true,
      `isLoading=${first.gone.loading}`
    );
    check("the renderer-gone hook ran", rendererGone === 1, `calls=${rendererGone}`);
    await checkReplayedError(
      win,
      "the error status sent while the renderer was dead is replayed into the reloaded page"
    );
    const afterFirst = await dictate();
    check("after one crash the same window records again", afterFirst.win === win && afterFirst.ok, afterFirst.detail);

    // ---- 2. The backoff schedule, then giving up -------------------------
    for (const [n, want] of [
      [2, 1000],
      [3, 2000],
      [4, 4000],
    ]) {
      const { gone, delay } = await crashAndReload(win, want + 3000);
      check(`crash ${n} waits ${want} ms before reloading`, within(delay, want), `delay=${delay} ms`);
      check(`crash ${n}: nothing is loading during the wait`, gone.loading === false, `isLoading=${gone.loading}`);
      await checkReplayedError(win, `crash ${n}: the reloaded page is up and shows the held error`);
    }
    check("no crash-loop notice before the fifth crash", crashLoops === 0, `calls=${crashLoops}`);
    const fifth = await crash(win);
    check(
      "the fifth crash fires the crash-loop notice once, at once",
      crashLoops === 1 && crashLoopAt - fifth.gone.at <= AT_ONCE_MS,
      `calls=${crashLoops}`
    );
    // Longer than the longest wait the schedule ever used.
    const late = await nextEvent(win, "did-start-loading", fifth.from, 4500);
    check(
      "the fifth crash is not reloaded",
      late === null && win.webContents.isCrashed(),
      late ? `reloaded ${late.at - fifth.gone.at} ms later` : "still crashed"
    );

    // ---- 3. A dictation after giving up gets a working overlay -----------
    const closedBefore = events.length;
    const deadId = win.webContents.id;
    const revived = await dictate();
    const replacement = revived.win;
    check("a dictation after giving up gets a new window", replacement !== win && win.isDestroyed());
    check("the new window was loading when the dictation asked for it, so it waited", revived.loadingAtAsk === true);
    check("the new window records", revived.ok, revived.detail);
    // destroy() emits the dead window's `closed` synchronously, before the
    // replacement exists; windows.js's handler must see it is no longer the
    // overlay and leave the state alone, so asking again gets the same window.
    const closed = events.slice(closedBefore).filter((e) => e.name === "closed");
    const firstOfNew = events.slice(closedBefore).findIndex((e) => e.id === replacement.webContents.id);
    const again = windows.createOverlay();
    check(
      "the replaced window's closed arrives (during destroy) and leaves the new window alone",
      closed.length === 1 &&
        closed[0].id === deadId &&
        events.indexOf(closed[0]) < closedBefore + firstOfNew &&
        again === replacement,
      `closed=${closed.length} same=${again === replacement}`
    );
    const fresh = await crashAndReload(replacement, 5000);
    check(
      "the new window has a fresh budget: its first crash reloads at once",
      fresh.delay !== null && fresh.delay <= AT_ONCE_MS && crashLoops === 1,
      `delay=${fresh.delay} ms`
    );

    // ---- 4. A dictation during a backoff wait reloads now ----------------
    const { from: waitingFrom } = await crash(replacement); // its 2nd: waits 1 s
    const askedAt = Date.now();
    const hurried = await dictate();
    const hurriedStart = await nextEvent(replacement, "did-start-loading", waitingFrom, 0);
    check(
      "a dictation during the wait reloads at once",
      hurried.win === replacement && hurriedStart !== null && hurriedStart.at - askedAt <= AT_ONCE_MS,
      hurriedStart ? `${hurriedStart.at - askedAt} ms after asking` : "no reload"
    );
    check("isLoading() is true when createOverlay() returns from that reload", hurried.loadingAtAsk === true);
    check("the hurried overlay records", hurried.ok, hurried.detail);
    const afterHurry = events.length;
    await sleep(1500);
    const stray = events
      .slice(afterHurry)
      .filter((e) => e.id === replacement.webContents.id && e.name === "did-start-loading");
    check("the cancelled backoff timer reloads nothing later", stray.length === 0, `${stray.length} stray reload(s)`);

    // ---- 5. A renderer that dies mid-reload comes back -------------------
    // Its 3rd crash waits 2 s; kill the reload's renderer as soon as that
    // reload commits (its 4th crash, 4 s), before the page could finish
    // loading. Not at did-start-loading: on macOS and Windows the reload's new
    // renderer process doesn't exist yet there, so the kill would do nothing.
    const midFrom = events.length;
    replacement.webContents.once("did-navigate", () => replacement.webContents.forcefullyCrashRenderer());
    replacement.webContents.forcefullyCrashRenderer();
    const midGone = await nextEvent(replacement, "render-process-gone", midFrom, 9000);
    const secondGone =
      midGone && (await nextEvent(replacement, "render-process-gone", events.indexOf(midGone) + 1, 9000));
    check("a crash during the reload is its own crash", secondGone !== null);
    const recovered =
      secondGone && (await nextEvent(replacement, "did-finish-load", events.indexOf(secondGone) + 1, 9000));
    check("after dying mid-reload the overlay loads again", recovered !== null && !replacement.webContents.isCrashed());
    const afterMid = await dictate();
    check("and records", afterMid.win === replacement && afterMid.ok, afterMid.detail);
    // Only this file's own watchers are left: neither the reload that died
    // (windows.js) nor any wait for it (overlay-bridge) kept a listener.
    const leftover = ["did-finish-load", "did-fail-load", "did-stop-loading"].map(
      (name) => `${name}=${replacement.webContents.listenerCount(name)}`
    );
    check(
      "no load listener outlives the reload that died",
      leftover.join(" ") === "did-finish-load=1 did-fail-load=1 did-stop-loading=0",
      leftover.join(" ")
    );

    // Across every crash above, a dying page never reported a failed load:
    // the only listener a crash could misfire is windows.js's own.
    const fails = events.filter((e) => e.name === "did-fail-load");
    check("no did-fail-load from any dying page", fails.length === 0, JSON.stringify(fails));
    check("no crash-loop notice besides the one give-up", crashLoops === 1, `calls=${crashLoops}`);

    const failed = checks.filter((c) => !c.ok);
    if (failed.length > 0) throw new Error(`${failed.length} check(s) failed`);
    console.log(`[overlay-crash-smoke] all ${checks.length} checks passed`);
    windows.destroyOverlay();
    app.exit(0);
  } catch (err) {
    console.error("[overlay-crash-smoke] failed:", err?.message || err);
    windows.destroyOverlay();
    app.exit(1);
  }
});
