// main/window-guard.js: which URLs count as the app's own pages, the
// permission policy built on that, and the navigation guard every app window
// gets. Plain node — the guard takes the webContents it guards, so a recording
// fake stands in for Electron.

const { test } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  isAppPage,
  guardNavigation,
  shouldGrantPermission,
  installPermissionHandler,
  disableSpellchecker,
  appMenuTemplate,
} = require("../main/window-guard");

// Every role a menu template uses, nested submenus included.
function menuRoles(items) {
  return items.flatMap((item) => [item.role, ...menuRoles(item.submenu || [])]).filter(Boolean);
}

test("the packaged app menu keeps editing and window keys, and drops reload and DevTools", () => {
  // Reload would drop a correction draft or a half-done wizard with no
  // confirm; DevTools would hand the bridge to whoever is at the keyboard.
  for (const platform of ["darwin", "win32", "linux"]) {
    const roles = menuRoles(appMenuTemplate(platform));
    assert.ok(roles.includes("editMenu"), `${platform}: copy and paste keep their shortcuts`);
    assert.ok(roles.includes("windowMenu"), platform);
    // Close Window (Cmd+W) on macOS, Quit elsewhere.
    assert.ok(roles.includes("fileMenu"), platform);
    for (const banned of ["viewMenu", "reload", "forceReload", "toggleDevTools"]) {
      assert.ok(!roles.includes(banned), `${platform}: no ${banned}`);
    }
  }
  assert.ok(menuRoles(appMenuTemplate("darwin")).includes("appMenu"), "macOS keeps Hide and Quit");
});

test("disableSpellchecker turns the session's spellchecker off and clears its languages", () => {
  // Probed on Linux, Electron 45: the session downloads en-US Hunspell
  // dictionaries from Google's CDN even with every window's spellcheck off
  // and setSpellCheckerEnabled(false); only an empty language list stops it.
  const calls = [];
  disableSpellchecker({
    setSpellCheckerEnabled: (on) => calls.push(["enabled", on]),
    setSpellCheckerLanguages: (langs) => calls.push(["languages", langs]),
  });
  assert.deepStrictEqual(calls, [
    ["enabled", false],
    ["languages", []],
  ]);
});

test("disableSpellchecker survives a platform where languages can't be set (macOS)", () => {
  const calls = [];
  disableSpellchecker({
    setSpellCheckerEnabled: (on) => calls.push(["enabled", on]),
    setSpellCheckerLanguages: () => {
      throw new Error("not supported");
    },
  });
  assert.deepStrictEqual(calls, [["enabled", false]]);
});

const RENDERER = path.join(__dirname, "..", "renderer");
const page = (name) => pathToFileURL(path.join(RENDERER, name)).href;

test("isAppPage accepts the three renderer pages, with or without a query", () => {
  for (const name of [
    "overlay.html",
    "settings.html",
    "wizard.html",
    "correction.html",
    "palette.html",
    "command.html",
  ]) {
    assert.ok(isAppPage(page(name)), name);
  }
  assert.ok(isAppPage(`${page("settings.html")}?wizard=1`));
  assert.ok(isAppPage(`${page("settings.html")}#general`));
});

test("isAppPage refuses anything that is not one of those pages", () => {
  const refused = [
    page("evil.html"), // another file in the renderer directory
    page("overlay.js"),
    pathToFileURL(path.join(RENDERER, "..", "settings.html")).href, // a sibling directory
    pathToFileURL(path.join(RENDERER, "sub", "settings.html")).href, // a subdirectory
    pathToFileURL(path.join(RENDERER, "sub", "..", "..", "x", "settings.html")).href,
    "https://example.com/settings.html",
    "http://127.0.0.1:8484/renderer/settings.html",
    "data:text/html,<p>hi",
    "about:blank",
    "not a url",
    "",
    undefined,
  ];
  for (const url of refused) assert.strictEqual(isAppPage(url), false, String(url));
});

test("permissions: only microphone and clipboard-write, and only for app pages", () => {
  assert.ok(shouldGrantPermission("media", page("overlay.html")));
  assert.ok(shouldGrantPermission("clipboard-sanitized-write", page("settings.html")));
  assert.strictEqual(shouldGrantPermission("media", "https://example.com/"), false);
  assert.strictEqual(shouldGrantPermission("media", page("evil.html")), false);
  assert.strictEqual(shouldGrantPermission("geolocation", page("overlay.html")), false);
  assert.strictEqual(shouldGrantPermission("notifications", page("settings.html")), false);
});

// A session that records the three handlers installPermissionHandler sets.
function fakeSession() {
  const handlers = {};
  return {
    handlers,
    setPermissionRequestHandler: (h) => (handlers.request = h),
    setPermissionCheckHandler: (h) => (handlers.check = h),
    setDevicePermissionHandler: (h) => (handlers.device = h),
  };
}

test("permissions: the microphone is audio-only, and only for the pages that record", () => {
  // Overlay records; Settings and the wizard run the microphone picker/test.
  for (const name of ["overlay.html", "settings.html", "wizard.html"]) {
    assert.ok(shouldGrantPermission("media", page(name), ["audio"]), name);
  }
  // The correction, palette and command cards never open a stream.
  for (const name of ["correction.html", "palette.html", "command.html"]) {
    assert.strictEqual(shouldGrantPermission("media", page(name), ["audio"]), false, name);
  }
  // A camera, alone or alongside the microphone, is never granted.
  assert.strictEqual(shouldGrantPermission("media", page("overlay.html"), ["video"]), false);
  assert.strictEqual(shouldGrantPermission("media", page("settings.html"), ["audio", "video"]), false);
});

test("the installed handler judges the requesting URL, falling back to the page URL", () => {
  const session = fakeSession();
  installPermissionHandler(session);
  const handler = session.handlers.request;
  const ask = (permission, details, pageUrl) => {
    let granted;
    handler({ getURL: () => pageUrl }, permission, (v) => (granted = v), details);
    return granted;
  };
  assert.strictEqual(ask("media", { requestingUrl: page("overlay.html") }, "https://evil/"), true);
  assert.strictEqual(ask("media", { requestingUrl: "https://evil/" }, page("overlay.html")), false);
  assert.strictEqual(ask("media", {}, page("settings.html")), true);
  assert.strictEqual(ask("media", undefined, "https://evil/"), false);
  assert.strictEqual(ask("media", { requestingUrl: page("overlay.html"), mediaTypes: ["audio"] }), true);
  assert.strictEqual(ask("media", { requestingUrl: page("overlay.html"), mediaTypes: ["video"] }), false);
  assert.strictEqual(ask("media", { requestingUrl: page("palette.html"), mediaTypes: ["audio"] }), false);
});

test("permission checks follow the same policy, and device pickers are refused", () => {
  // Without a check handler Electron answers every check (permissions.query,
  // device labels) with true, for any page.
  const session = fakeSession();
  installPermissionHandler(session);
  const check = (permission, details, pageUrl) =>
    session.handlers.check(pageUrl === null ? null : { getURL: () => pageUrl }, permission, "file:///", details);
  assert.strictEqual(check("media", { requestingUrl: page("overlay.html"), mediaType: "audio" }), true);
  assert.strictEqual(check("media", { mediaType: "audio" }, page("settings.html")), true);
  assert.strictEqual(check("media", { requestingUrl: page("overlay.html"), mediaType: "video" }), false);
  assert.strictEqual(check("media", { requestingUrl: page("command.html"), mediaType: "audio" }), false);
  assert.strictEqual(check("media", { requestingUrl: "https://evil/", mediaType: "audio" }), false);
  assert.strictEqual(check("media", {}, null), false);
  assert.strictEqual(check("geolocation", { requestingUrl: page("overlay.html") }), false);
  assert.strictEqual(check("clipboard-sanitized-write", { requestingUrl: page("settings.html") }), true);
  assert.strictEqual(session.handlers.device({ deviceType: "usb", origin: "file://" }), false);
});

function fakeWebContents() {
  const handlers = {};
  return {
    handlers,
    on: (event, handler) => (handlers[event] = handler),
    setWindowOpenHandler: (handler) => (handlers.windowOpen = handler),
  };
}

function navEvent(props) {
  return {
    ...props,
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
  };
}

test("guardNavigation refuses leaving the page, popups and webviews", () => {
  const wc = fakeWebContents();
  const blocked = [];
  guardNavigation(wc, { onBlocked: (what, url) => blocked.push([what, url]) });

  // A dropped file or link, or a location assignment: a cross-document load.
  for (const url of [page("wizard.html"), "https://example.com/", "file:///tmp/evil.html"]) {
    const event = navEvent({ url, isSameDocument: false });
    wc.handlers["will-navigate"](event);
    assert.ok(event.prevented, `navigation to ${url} must be prevented`);
  }
  assert.deepStrictEqual(wc.handlers.windowOpen({ url: "https://example.com/" }), { action: "deny" });
  const webview = navEvent({});
  wc.handlers["will-attach-webview"](webview);
  assert.ok(webview.prevented, "a <webview> must not attach");
  assert.deepStrictEqual(
    blocked.map(([what]) => what),
    ["navigation", "navigation", "navigation", "window.open", "webview"]
  );
});

test("guardNavigation lets same-document navigation through", () => {
  const wc = fakeWebContents();
  guardNavigation(wc);
  const event = navEvent({ url: `${page("settings.html")}#history`, isSameDocument: true });
  wc.handlers["will-navigate"](event);
  assert.strictEqual(event.prevented, false);
});

// The pages' own half of the guard: each meta CSP shuts the directives that
// default-src does not cover (finding 02 N-1). A <base> would redirect every
// relative script and module URL, a <form> could post the page off-app, and
// object-src names plugins outright rather than leaving them to default-src.
test("every app page's CSP sets base-uri, form-action and object-src to 'none'", () => {
  const fs = require("node:fs");
  const renderer = path.join(__dirname, "..", "renderer");
  const pages = fs.readdirSync(renderer).filter((f) => f.endsWith(".html"));
  assert.ok(pages.length >= 6, `expected the six pages, got ${pages.length}`);
  for (const file of pages) {
    const html = fs.readFileSync(path.join(renderer, file), "utf8");
    const csp = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)?.[1];
    assert.ok(csp, `${file} must set a meta CSP`);
    for (const directive of ["base-uri 'none'", "form-action 'none'", "object-src 'none'"]) {
      assert.ok(csp.split(/\s*;\s*/).includes(directive), `${file}: CSP must include ${directive}`);
    }
  }
});
