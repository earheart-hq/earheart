// The scripts a renderer page runs, read as text for the contract tests.
//
// A page loads classic scripts (<script src>) and, for Settings and the
// wizard, one ES module entry (<script type="module" src>) that imports the
// rest. A scan over only the <script> tags would silently skip every imported
// module, so this follows the static imports too.

const fs = require("node:fs");
const path = require("node:path");

const RENDERER = path.join(__dirname, "..", "..", "renderer");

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

module.exports = {
  RENDERER,
  pageModules,
  pageScriptFiles,
  // The page's own code: its module graph's sources, joined.
  pageModuleSource: (page) => read(pageModules(page)),
  // Everything the page runs, joined.
  pageScriptSource: (page) => read(pageScriptFiles(page)),
};
