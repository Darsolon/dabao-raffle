// The lists in the setup form: one row per person or prize, and a plus button for the next one.
// The text box behind the rows holds the list itself, one entry per line. Import, signup and the saved form use that.
import { MAX_ENTRIES } from "./core.js";
import { cleanNames } from "./csv.js";
import { $, el } from "./dom.js";

const MOST_ROWS = 1000; // a longer list is edited in the text box, so the page stays fast
const whole = (value) => Math.min(MAX_ENTRIES, Math.max(1, Math.floor(Number(value)) || 1));

/**
 * The editor for the text box `id`, with its rows in `${id}-rows` and its plus button `${id}-add`.
 * parse(text) -> [{name, amount}]. With `amounts`, each row also says how many, and a line is "3 T-shirt".
 * Every edit reaches the form as an input event of the text box. Call show() after changing the box elsewhere.
 */
export function rowEditor(id, { label, placeholder, parse, amounts = false }) {
  const [box, list, add] = [$(id), $(`${id}-rows`), $(`${id}-add`)];
  const nameOf = (row) => row.querySelector(".what");
  const amountOf = (row) => row.querySelector("[type=number]");

  function newRow({ name = "", amount = 1 } = {}) {
    const what = el("input", { class: "what", autocomplete: "off", spellcheck: "false", "aria-label": label, placeholder });
    what.value = name;
    const row = el("li", {}, what);
    if (amounts) {
      const number = el("input", { type: "number", min: 1, max: MAX_ENTRIES, "aria-label": "How many" });
      const step = (by, text, title) => {
        const button = el("button", { type: "button", "aria-label": title }, text);
        button.addEventListener("click", () => {
          set(whole(number.value) + by);
          save();
        });
        return button;
      };
      const fewer = step(-1, "−", "One less");
      const atLeast = () => fewer.setAttribute("aria-disabled", whole(number.value) === 1);
      const set = (value) => {
        number.value = whole(value);
        atLeast();
      };
      set(amount);
      number.addEventListener("input", atLeast);
      number.addEventListener("change", () => set(number.value)); // after typing, not while
      row.append(el("div", { class: "stepper" }, fewer, number, step(1, "+", "One more")));
    }
    const remove = el("button", { type: "button", class: "remove", "aria-label": `Remove this ${label.toLowerCase()}` }, "×");
    remove.addEventListener("click", () => {
      const near = row.nextElementSibling ?? row.previousElementSibling;
      row.remove();
      if (!near) list.append(newRow());
      (near?.querySelector(".remove") ?? add).focus();
      save();
    });
    row.append(remove);
    return row;
  }

  /** The rows as [{name, amount}], without the empty ones. */
  const filled = () => [...list.children].flatMap((row) => cleanNames([nameOf(row).value]).map((name) => ({ name, amount: amounts ? whole(amountOf(row).value) : 1 })));
  const line = ({ name, amount }) => (amounts ? `${amount} ${name}` : name);

  function save() {
    box.value = filled().map(line).join("\n");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function addRow(after = list.lastElementChild) {
    const row = newRow();
    after.after(row);
    nameOf(row).focus();
  }

  /** Bring the rows in line with the text box. New entries at the end leave the other rows, and the typing, alone. */
  function show() {
    const wanted = parse(box.value);
    const long = wanted.length > MOST_ROWS || document.activeElement === box;
    box.hidden = !long;
    list.hidden = add.hidden = long;
    if (long) return list.replaceChildren();
    const now = filled().map(line);
    const lines = wanted.map(line);
    if (list.children.length && now.join("\n") === box.value) return;
    if (now.length <= lines.length && now.every((text, i) => text === lines[i])) {
      for (const row of [...list.children]) if (!nameOf(row).value.trim() && !row.contains(document.activeElement)) row.remove();
      list.append(...wanted.slice(now.length).map(newRow));
    } else {
      list.replaceChildren(...wanted.map(newRow));
    }
    if (!list.children.length) list.append(newRow());
  }

  add.addEventListener("click", () => addRow());
  list.addEventListener("input", (event) => {
    event.stopPropagation(); // save() sends its own
    save();
  });
  list.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing || !event.target.matches("input")) return;
    event.preventDefault(); // don't start the raffle
    const row = event.target.closest("li");
    if (amounts) amountOf(row).value = whole(amountOf(row).value);
    if (row.nextElementSibling) nameOf(row.nextElementSibling).focus();
    else if (nameOf(row).value.trim()) addRow();
  });
  // A pasted list becomes one row per line.
  list.addEventListener("paste", (event) => {
    const text = event.clipboardData.getData("text");
    if (!event.target.matches(".what") || cleanNames(text.split("\n")).length < 2) return;
    event.preventDefault();
    const row = event.target.closest("li");
    const rows = parse(text).map(newRow);
    row.after(...rows);
    if (!nameOf(row).value.trim()) row.remove();
    nameOf(rows.at(-1)).focus();
    save();
  });
  return { show };
}
