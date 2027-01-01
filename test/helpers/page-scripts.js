// The scripts a renderer page runs, read as text for the contract tests.
//
// A page loads classic scripts (<script src>) and, for Settings and the
// wizard, one ES module entry (<script type="module" src>) that imports the
// rest. A scan over only the <script> tags would silently skip every imported
// module, so this follows the static imports too.

const fs = require("node:fs");
const path = require("node:path");

const assert = require("node:assert");
const { withStubs } = require("./stub-modules");

const ROOT = path.join(__dirname, "..", "..");
const RENDERER = path.join(ROOT, "renderer");
const PRELOAD = path.join(ROOT, "preload.js");

const STATIC_IMPORT = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["'];?/gm;

// The page's module files, relative to renderer/: each entry, then what the
// entries import, breadth-first, each once.
function pageModules(page) {
  const html = fs.readFileSync(path.join(RENDERER, page), "utf8");
  const queue = [...html.matchAll(/<script\s+type="module"\s+src="([^"]+)"/g)].map((m) => m[1]);
  const seen = [];
  while (queue.length) {
    const file = path.posix.normalize(queue.shift());
    if (seen.includes(file)) continue;
    seen.push(file);
    const source = fs.readFileSync(path.join(RENDERER, file), "utf8");
    for (const m of source.matchAll(STATIC_IMPORT)) {
      queue.push(path.posix.join(path.posix.dirname(file), m[1]));
    }
  }
  return seen;
}

// Every script file the page runs, relative to renderer/: the classic ones in
// tag order (they all run before the deferred modules), then its modules.
function pageScriptFiles(page) {
  const html = fs.readFileSync(path.join(RENDERER, page), "utf8");
  const classic = [...html.matchAll(/<script\s+src="([^"]+)"/g)].map((m) => m[1]);
  return [...classic, ...pageModules(page)];
}

const read = (files) => files.map((file) => fs.readFileSync(path.join(RENDERER, file), "utf8")).join("\n");

function scriptSources(dir = path.join(ROOT, "main")) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) return scriptSources(p);
    return entry.name.endsWith(".js") ? [[path.relative(ROOT, p), fs.readFileSync(p, "utf8")]] : [];
  });
}

function readScripts(dir) {
  return scriptSources(dir)
    .map(([, text]) => `${text}\n`)
    .join("");
}

// Run preload.js with `argv` as the renderer's command line and return the
// window.earheart bridge it exposes.
function bridgeFor(argv) {
  let bridge = null;
  const electron = {
    contextBridge: {
      exposeInMainWorld: (key, api) => {
        if (key === "earheart") bridge = api;
      },
    },
    ipcRenderer: { on() {}, removeListener() {}, send() {}, invoke: async () => {} },
  };
  const previous = process.argv;
  process.argv = argv;
  try {
    withStubs({ [require.resolve("electron")]: electron }, [PRELOAD], () => require(PRELOAD));
  } finally {
    process.argv = previous;
  }
  assert.ok(bridge, "preload.js should expose window.earheart");
  return bridge;
}

module.exports = {
  bridgeFor,
  scriptSources,
  readScripts,
  RENDERER,
  pageModules,
  pageScriptFiles,
  // The page's own code: its module graph's sources, joined.
  pageModuleSource: (page) => read(pageModules(page)),
  // Everything the page runs, joined.
  pageScriptSource: (page) => read(pageScriptFiles(page)),
};
