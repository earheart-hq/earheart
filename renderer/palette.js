// The cast: the tag behind an id is in the markup, which tsc cannot see;
// renderer/types/page-ids.d.ts records it (test/renderer-types.test.js).
/** @type {ById<PalettePageIds>} */
const $ = (id) => /** @type {any} */ (document.getElementById(id));
const search = $("search");
const results = $("results");
const status = $("status");
let items = /** @type {IpcPaletteItem[]} */ ([]),
  selected = -1,
  generation = 0,
  executing = false;
/** @param {number} index the option to mark selected; -1 for none */
function select(index) {
  selected = index;
  for (const [i, option] of [...results.querySelectorAll('[role="option"]')].entries()) {
    option.setAttribute("aria-selected", String(i === selected));
  }
  const active = document.getElementById(`option-${selected}`);
  if (active) {
    search.setAttribute("aria-activedescendant", active.id);
    active.scrollIntoView({ block: "nearest" });
  } else search.removeAttribute("aria-activedescendant");
}
async function refresh() {
  const version = ++generation;
  const value = search.value;
  try {
    const response = await earheart.invoke("palette:query", value);
    if (version !== generation || executing) return;
    if (!response.ok) throw i18n.refusal(response.error);
    const old = items[selected];
    items = response.items;
    results.replaceChildren();
    /** @type {string | undefined} */
    let group;
    items.forEach((item, i) => {
      if (item.group !== group) {
        group = item.group;
        const heading = document.createElement("div");
        heading.className = "group";
        heading.textContent = group;
        heading.setAttribute("role", "presentation");
        results.append(heading);
      }
      const option = document.createElement("div");
      option.id = `option-${i}`;
      option.className = "option";
      option.setAttribute("role", "option");
      option.setAttribute("aria-disabled", String(!!item.disabled));
      option.textContent = item.label;
      // Keep the combobox focused; a pointer selection must not blur-close it.
      option.addEventListener("mousedown", (event) => event.preventDefault());
      option.addEventListener("click", () => {
        select(i);
        activate();
      });
      results.append(option);
    });
    const previous = items.findIndex(
      (item) => old && item.id === old.id && item.entryId === old.entryId && !item.disabled
    );
    select(previous >= 0 ? previous : items.findIndex((item) => !item.disabled));
    status.textContent = response.notice;
  } catch (error) {
    if (version !== generation) return;
    items = [];
    results.replaceChildren();
    select(-1);
    status.textContent = i18n.errorText(error);
  }
}
async function activate() {
  const item = items[selected];
  if (executing || !item || item.disabled) return;
  executing = true;
  ++generation;
  search.disabled = true;
  try {
    const response = await earheart.invoke("palette:execute", {
      id: item.id,
      entryId: item.entryId,
      query: search.value,
    });
    if (!response.ok) throw i18n.refusal(response.error);
  } catch (error) {
    status.textContent = i18n.t("palette.executeFailed", { message: i18n.errorText(error) });
    $("close").focus();
  }
}
// A close main refuses answers { ok: false, error }: say so, don't sit there.
// A rejected close (a handler that threw) says so in translated words.
async function close() {
  let response;
  try {
    response = await earheart.invoke("palette:close");
  } catch (err) {
    status.textContent = i18n.errorText(err);
    return;
  }
  if (response && !response.ok) status.textContent = response.error;
}
$("close").addEventListener("click", close);
search.addEventListener("input", () => {
  select(-1);
  refresh();
});
document.addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  if (event.key === "Tab") {
    event.preventDefault();
    if (event.target === search || search.disabled) $("close").focus();
    else search.focus();
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    close();
    return;
  }
  if (event.target !== search || executing) return;
  const eligible = items.map((item, i) => (item.disabled ? -1 : i)).filter((i) => i >= 0);
  if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
    event.preventDefault();
    let at = eligible.indexOf(selected);
    if (event.key === "Home") at = 0;
    else if (event.key === "End") at = eligible.length - 1;
    else at = (at + (event.key === "ArrowDown" ? 1 : -1) + eligible.length) % eligible.length;
    select(eligible[at] ?? -1);
  } else if (event.key === "Enter") {
    event.preventDefault();
    if (!event.repeat) activate();
  }
});
search.focus();
refresh();
// Labels and the status come from main in the current language: ask again.
i18n.onChange(() => {
  if (!executing) refresh();
});
// Search is bounded and local; refresh saved dictations while open, including
// deletes made by another window. Generation guards discard older replies.
setInterval(() => {
  if (!executing && !document.hidden) refresh();
}, 1500);
