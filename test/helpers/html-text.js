// A small HTML walker for the i18n coverage test: finds user-visible text
// (text nodes and the placeholder / title / aria-label / alt attributes) that
// is not routed through data-i18n / data-i18n-attr. Not a general HTML parser:
// it understands what the renderer pages use (void elements, comments,
// <script>/<style> bodies, quoted attributes) and nothing more.

const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);
const RAW = new Set(["script", "style"]);
// Attributes a user sees or a screen reader announces.
const TEXT_ATTRS = ["placeholder", "title", "aria-label", "alt"];

function parseAttrs(src) {
  const attrs = {};
  for (const m of src.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return attrs;
}

const decode = (s) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)));

// [{ kind: "text" | attr name, text, tag, line }] for every visible string in
// `html` that has no i18n marker. A text node is covered when its parent
// element has data-i18n; an attribute when data-i18n-attr names it.
function untranslated(html) {
  const found = [];
  const stack = [];
  const lineAt = (i) => html.slice(0, i).split("\n").length;
  const re =
    /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+)/gi;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const [whole, close, open, attrSrc, text] = m;
    if (close) {
      const tag = close.toLowerCase();
      const at = stack.map((e) => e.tag).lastIndexOf(tag);
      if (at >= 0) stack.length = at;
    } else if (open) {
      const tag = open.toLowerCase();
      const attrs = parseAttrs(attrSrc.replace(/\/\s*$/, ""));
      const covered = new Set(
        (attrs["data-i18n-attr"] || "")
          .split(";")
          .map((p) => p.split(":")[0].trim())
          .filter(Boolean)
      );
      for (const name of TEXT_ATTRS) {
        if (attrs[name]?.trim() && !covered.has(name)) {
          found.push({ kind: name, text: decode(attrs[name]).trim(), tag, line: lineAt(m.index) });
        }
      }
      if (RAW.has(tag)) {
        const end = html.toLowerCase().indexOf(`</${tag}`, re.lastIndex);
        re.lastIndex = end < 0 ? html.length : end;
        continue;
      }
      if (!VOID.has(tag) && !/\/\s*$/.test(attrSrc)) stack.push({ tag, i18n: "data-i18n" in attrs });
    } else if (text !== undefined) {
      const value = decode(text).replace(/\s+/g, " ").trim();
      const parent = stack[stack.length - 1];
      if (value && !parent?.i18n) {
        found.push({ kind: "text", text: value, tag: parent ? parent.tag : "", line: lineAt(m.index) });
      }
    }
    void whole;
  }
  return found;
}

module.exports = { untranslated, TEXT_ATTRS };
