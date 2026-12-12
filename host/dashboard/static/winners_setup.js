// Registration raffle setup: upload the CSV, pick the column, check the list, close it.
import { el, post, showError } from "./common.js";

const form = document.getElementById("form");
const $ = (id) => document.getElementById(id);
const SHOWN = 500; // a longer list is cut off on screen (not in the raffle)
let sha256 = null;
let latest = 0;

async function preview(newFile) {
  const mine = ++latest;
  showError(null);
  sha256 = null;
  $("preview").hidden = true;
  $("warning").hidden = true;
  if (newFile) {
    $("column").replaceChildren(); // the old file's columns
    $("column-label").hidden = true;
  }
  if (!form.elements.csv.files.length) return;
  try {
    const list = await post("/winners/preview", new FormData(form));
    if (mine === latest) show(list);
  } catch (e) {
    if (mine === latest) showError(e);
  }
}

function show({ columns, column, doc, sha256: hash, duplicates, emails }) {
  const choose = el("option", "", "Choose…");
  choose.value = "";
  choose.disabled = true;
  $("column").replaceChildren(choose, ...columns.map((c) => Object.assign(el("option", "", c), { value: c })));
  $("column").value = column ?? "";
  $("column-label").hidden = false;
  if (!column) return;

  const notes = [];
  if (emails) notes.push(`${emails} of these look like email addresses. This list goes on the projector and, when you publish, on the internet.`);
  if (duplicates) notes.push(`${duplicates} name(s) appear more than once. Each copy is its own ticket.`);
  $("warning").textContent = notes.join(" ");
  $("warning").hidden = !notes.length;

  const { entries } = doc;
  $("count").textContent = `${entries.length} tickets`;
  $("tickets").replaceChildren(
    ...entries.slice(0, SHOWN).map((e) => el("li", "", el("span", "muted", `#${e.id}`), " ", e.name)),
    ...(entries.length > SHOWN ? [el("li", "muted", `… and ${entries.length - SHOWN} more`)] : []),
  );
  $("sha").textContent = hash;
  $("preview").hidden = !entries.length;
  if (!entries.length) showError(new Error("There are no names in this column."));
  form.elements.places.max = entries.length;
  sha256 = hash;
}

form.elements.csv.addEventListener("change", () => preview(true));
$("column").addEventListener("change", () => preview(false));
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!sha256) return;
  showError(null);
  const data = new FormData(form);
  data.set("sha256", sha256); // the server checks that this is still the list you saw
  try {
    location.href = (await post("/winners", data)).url;
  } catch (e) {
    showError(e);
  }
});
