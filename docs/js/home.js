// Front page: the box address and the list of raffles (docs/raffles/index.json, kept by host/raffle.py).
import { el, getJSON } from "./ui.js";

async function showBox() {
  const target = document.getElementById("box-address");
  try {
    const box = await getJSON("box.json");
    target.textContent = box.address;
  } catch {
    target.textContent = "No box published yet.";
  }
}

async function showRaffles() {
  const list = document.getElementById("raffles");
  let raffles = [];
  try {
    raffles = (await getJSON("raffles/index.json")).raffles || [];
  } catch {
    // no raffles/index.json yet
  }
  if (!raffles.length) {
    list.replaceChildren(el("li", { class: "muted" }, "No raffles yet."));
    return;
  }
  list.replaceChildren(
    ...raffles.map((r) => {
      const kind = r.mode === "prize-bag" ? "🎒 Prize bag" : "🏆 Winners";
      const when = r.closed_at ? new Date(r.closed_at).toLocaleDateString() : "";
      const drawn = r.mode === "prize-bag" ? `${r.draws} of ${r.entries} pulled` : `${r.draws} drawn from ${r.entries}`;
      return el(
        "li",
        {},
        el(
          "a",
          { href: `verify.html#${encodeURIComponent(r.slug)}` },
          el("div", { class: "card" }, el("h3", {}, r.raffle), el("p", { class: "muted" }, [kind, drawn, when].filter(Boolean).join(" · "))),
        ),
      );
    }),
  );
}

showBox();
showRaffles();
