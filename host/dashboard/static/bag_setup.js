// Prize bag setup: rows of prize + amount.
import { post, showError } from "./common.js";

const form = document.getElementById("form");
const rows = document.getElementById("prizes");

function addRow(focus = true) {
  rows.append(document.getElementById("row").content.cloneNode(true));
  if (focus) rows.lastElementChild.querySelector(".name").focus();
  update();
}

const prizes = () =>
  [...rows.children].map((row) => ({ name: row.querySelector(".name").value, amount: row.querySelector(".amount").value }));

function update() {
  const count = prizes().reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  const blanks = Number(form.elements.blanks.value) || 0;
  const chance = count ? Math.round((100 * count) / (count + blanks)) : 0;
  document.getElementById("summary").textContent = `${count} prizes + ${blanks} blanks: ${chance}% chance of a prize on the first pull.`;
  for (const button of rows.querySelectorAll(".remove")) button.disabled = rows.children.length === 1;
}

document.getElementById("add").addEventListener("click", () => addRow());
rows.addEventListener("click", (event) => {
  if (!event.target.closest(".remove")) return;
  event.target.closest(".prize-row").remove();
  update();
});
form.addEventListener("input", update);
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  showError(null);
  try {
    const { url } = await post("/bag", { raffle: form.elements.raffle.value, prizes: prizes(), blanks: form.elements.blanks.value });
    location.href = url;
  } catch (e) {
    showError(e);
  }
});

addRow(false);
