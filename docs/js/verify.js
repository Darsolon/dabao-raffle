// The verify page: everything it checks comes from the link itself. The only other input is the
// Dabao's address in box.json.
import { BLANK, decodeLink, namesFromFile, replay } from "./core.js";
import { $, boxAddress, el, prizeLines, verifyMessage } from "./dom.js";

const show = (...nodes) => $("app").replaceChildren(...nodes.filter(Boolean));
const message = (title, text) => show(el("h1", {}, title), el("p", { class: "lead" }, text));

async function main() {
  const data = location.hash.slice(1);
  if (!data) return message("Nothing to verify yet", "Scan the QR code shown after a draw.");
  let link;
  try {
    link = await decodeLink(data);
  } catch {
    return message("This link is damaged", "Scan the QR code again, or copy the whole link.");
  }
  await render(link, await boxAddress());
}

async function render({ raffle, draws, claimed }, address) {
  const state = await replay(raffle, draws, address, verifyMessage);
  if (!state.ok) {
    return show(el("h1", { class: "bad" }, "✗ Not valid"), el("p", { class: "lead" }, "This result was not signed by our Dabao, or it was changed afterwards. Don't trust it."));
  }
  const { results } = state;
  const last = results.at(-1);
  const nameOf = (r) => r.item ?? claimed[results.indexOf(r)];
  const bag = raffle.mode === "prize-bag";
  const blank = bag && last.item === BLANK;

  show(
    el("p", { class: "muted" }, raffle.name),
    el("h1", { class: "big" }, blank ? "Blank, not this time" : nameOf(last)),
    el("p", { class: "lead" }, claimed ? `Number ${last.position} of ${state.total} on the list, ${results.length === 1 ? "the winner" : `winner ${results.length}`}` : bag ? `Draw ${results.length} from the bag` : results.length === 1 ? "won the draw" : `is winner ${results.length}`),
    el("div", { class: "verdict" }, el("strong", {}, "Verified ✓"), " signed by Dabao ", el("span", { class: "mono" }, address)),
    claimed ? el("p", { class: "small muted" }, "The signature covers the number on the list. The name next to it comes from the organiser’s list, which is kept private.") : null,
    state.gap ? el("p", { class: "warn" }, "The draw numbers skip: this Dabao also made a draw that isn't shown here. Ask the organiser why.") : null,
    bag ? el("h2", {}, "Prizes after this draw") : null,
    bag ? el("ul", { class: "prizes" }, ...prizeLines(raffle, results)) : null,
    !bag && results.length > 1 ? el("ol", { class: "winners" }, ...results.map((r) => el("li", {}, nameOf(r), claimed ? el("span", { class: "muted" }, ` · number ${r.position}`) : null))) : null,
    el(
      "details",
      {},
      el("summary", {}, "What was checked"),
      el(
        "ul",
        {},
        el("li", {}, `${results.length === 1 ? "The signature is" : `All ${results.length} signatures are`} by our Dabao.`),
        el("li", {}, `The pick follows from the signed random number: place ${last.pick} of the ${last.remaining} still in.`),
        claimed ? null : el("li", {}, `It points to this name in the signed list of ${state.total}.`),
        results.length > 1 ? el("li", {}, "Each draw is chained to the one before, so none was dropped, swapped or reordered.") : null,
      ),
      claimed ? listCheck(raffle, draws, address) : null,
      el("p", { class: "small muted" }, "Signed text"),
      el("pre", {}, last.text),
      el("p", { class: "small muted" }, "Signature"),
      el("pre", {}, last.signature),
    ),
  );
}

/** The Dabao signs positions in the list, not names, and the link leaves the list out to keep it private.
 * So the names are the organiser's until someone checks them against the list file. */
function listCheck(raffle, draws, address) {
  const input = el("input", { type: "file", accept: ".json", id: "list-file", class: "visually-hidden" });
  const note = el("p", { class: "small" }, "To check the name too, ask the organiser for the list file. It must have the SHA-256 in the signed text.");
  input.addEventListener("change", async () => {
    const names = await namesFromFile(new Uint8Array(await input.files[0].arrayBuffer()), raffle.hash);
    if (names) await render({ raffle: { name: raffle.name, mode: raffle.mode, names }, draws, claimed: null }, address);
    else note.textContent = "That isn't the list this Dabao signed.";
  });
  return el("div", {}, note, el("label", { class: "button secondary", for: "list-file" }, "Check with the list file"), input);
}

const run = () => main().catch((e) => message("Couldn't check this", `Reload the page. (${e.message})`));
addEventListener("hashchange", run);
run();
