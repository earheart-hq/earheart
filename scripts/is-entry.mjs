import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

// import.meta.url may resolve a symlink while argv[1] keeps the path as invoked.
export function isEntryScript(url, argv1) {
  if (!argv1) return false;
  if (pathToFileURL(argv1).href === url) return true;
  try {
    return pathToFileURL(realpathSync(argv1)).href === url;
  } catch {
    return false;
  }
}
