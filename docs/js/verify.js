// The verify page: everything it checks comes from the link itself. Draws by any Dabao can be checked. The
// only other input is box.json, which says which one is the official demo box.
import { BLANK, decodeLink, namesFromFile, replay, sameAddress } from "./core.js";
import { $, boxAddress, drawNumber, el, prizeLines, shortAddress, verifyMessage } from "./dom.js";

const show = (...nodes) => $("app").replaceChildren(...nodes.filter(Boolean));
const message = (title, text, ...more) => show(el("h1", {}, title), el("p", { class: "lead" }, text), ...more);

async function main() {
  const data = location.hash.slice(1);
  if (!data) return message("Nothing to verify yet", "Scan the QR code shown after a draw.");
  let link;
  try {
    link = await decodeLink(data);
  } catch {
    if (!canUnpack()) return message("This browser is too old", "Update it, or open the link in another browser.");
    return message("This link is damaged", "Scan the QR code again, or copy the whole link.");
  }
  await render(link, await boxAddress());
}

/** Links are compressed. Phone browsers from before 2023 can't unpack them. */
function canUnpack() {
  try {
    return !!new DecompressionStream("deflate-raw");
  } catch {
    return false;
  }
}

/** Who should have signed. Older links don't say: then it was the official box, or if not, whoever signed all
 * the draws. One draw alone can't tell: a changed one yields some address, too. */
async function expectedSigner({ raffle, draws, signer }, official) {
  if (signer) return signer;
  const { ok, results } = await replay(raffle, draws, official, verifyMessage);
  const other = results[0].signer;
  return !ok && results.length > 1 && other && results.every((r) => r.signer === other) ? other : official;
}

async function render({ raffle, draws, claimed, signer }, official) {
  const expected = await expectedSigner({ raffle, draws, signer }, official);
  const state = await replay(raffle, draws, expected, verifyMessage);
  if (!state.ok && !signer && draws.length === 1) {
    return message("Can’t check who signed this", "It’s an older link that doesn’t name its Dabao, and the official demo box didn’t sign it like this. Ask the host for a new code.");
  }
  if (!state.ok) {
    return show(el("h1", { class: "bad cross" }, "Not valid"), el("p", { class: "lead" }, "The signature doesn’t match this result, so something was changed after the draw. Don’t trust it. Scan the code again, and if it still fails, show this page to the host."));
  }
  const address = state.results[0].signer; // written like on the draw page, in mixed case
  const demoBox = sameAddress(address, official);
  const { results } = state;
  const last = results.at(-1);
  const several = results.length > 1;
  const nameOf = (r) => r.item ?? claimed[results.indexOf(r)];
  const bag = raffle.mode === "prize-bag";
  const number = `number ${last.position} of ${state.total}`;
  const drawn = claimed ? number : bag && last.item === BLANK ? "a blank" : last.item;
  const which = bag ? `Draw ${results.length} from the bag` : `Winner ${results.length}`;
  const later = /· part \d+$/.test(raffle.name);
  const numbers = state.gap ? results.map((r) => r.draw).join(", ") : `${results[0].draw} to ${last.draw}`;

  // The headline says only what the signature proves. A name from the link is the host's word.
  show(
    el("p", { class: "muted" }, `${raffle.name} · ${which}`),
    el("h1", {}, el("span", { class: "ok" }, demoBox ? "Verified:" : "Signature valid:"), " ", el("span", bag ? { class: "whole" } : {}, drawn), " was drawn"),
    claimed ? el("p", { class: "claim" }, `The host says number ${last.position} is `, el("strong", {}, nameOf(last)), ". The name itself isn’t signed.") : null,
    claimed || bag ? null : el("p", { class: "claim" }, `They are ${number} on the signed list.`),
    el("p", { class: "signer" }, `Signed by Dabao ${shortAddress(address)}`),
    demoBox
      ? el("p", { class: "ok check" }, "Official demo box")
      : el("p", { class: "warn" }, "Not the official demo box. Anyone can sign with their own key, so compare the address with the host’s Dabao."),
    el("p", { class: "number" }, drawNumber(last)),
    state.gap ? el("p", { class: "warn" }, `This Dabao also made ${missingDraws(results)}, not shown here. Ask the host why.`) : null,
    bag ? more("Prizes after this draw", el("ul", { class: "prizes" }, ...prizeLines(raffle, results))) : null,
    !bag && several ? more(`All ${results.length} winners`, el("ol", { class: "winners" }, ...results.map((r) => (claimed ? el("li", {}, `Number ${r.position}`, el("span", { class: "muted" }, ` · ${nameOf(r)}`)) : el("li", {}, nameOf(r)))))) : null,
    more(
      "What was checked",
      el(
        "ul",
        {},
        el("li", {}, several ? `The same key signed all ${results.length} draws, in this order. None of them was changed.` : "The signature matches this draw. It wasn’t changed."),
        el("li", {}, `The pick follows from the signed random number: place ${last.pick} of the ${last.remaining} still in.`),
        el("li", {}, `The Dabao counts every draw it makes. ${several ? `These were numbers ${numbers}` : `This was number ${last.draw}`}.`),
      ),
      el("h2", {}, "What this can’t show"),
      el(
        "ul",
        {},
        el("li", {}, "Draws made after this link was created."),
        demoBox ? null : el("li", {}, "Whether this address really belongs to a Dabao that runs our firmware."),
        el("li", {}, bag ? "Whether the host ran an earlier raffle and started over." : "Who signed up: the host could change the list before the first draw, or start over."),
        later ? el("li", {}, "Whether this bag holds exactly what was left of the part before. Compare both codes: the draw numbers should continue without a gap.") : null,
      ),
      claimed ? listCheck(raffle, draws, address, official) : null,
      more("Signed text and signature", el("pre", {}, last.text), el("pre", {}, last.signature), el("p", { class: "small muted" }, "The Dabao’s address"), el("pre", {}, address)),
    ),
  );
}

/** A row that opens on tap, for what most people don't need. */
const more = (title, ...content) => el("details", {}, el("summary", {}, title), ...content);

/** The draw numbers skipped between the draws shown, as text: "draw 43" or "draws 43, 45 to 47". */
function missingDraws(results) {
  const ranges = results.slice(1).map((r, i) => [results[i].draw + 1, r.draw - 1]).filter(([from, to]) => from <= to);
  const one = ranges.length === 1 && ranges[0][0] === ranges[0][1];
  return `${one ? "draw" : "draws"} ${ranges.map(([from, to]) => (from === to ? from : `${from} to ${to}`)).join(", ")}`;
}

/** The Dabao signs positions in the list, not names, and the link leaves the list out to keep it private.
 * So the names are the host's word until someone checks them against the list file. */
function listCheck(raffle, draws, signer, official) {
  const input = el("input", { type: "file", accept: ".json,application/json", id: "list-file", class: "visually-hidden" });
  const note = el("p", { class: "small" }, "To check the name too, ask the host for the list file.");
  input.addEventListener("change", async () => {
    if (!input.files.length) return; // the file picker was cancelled
    const names = await namesFromFile(new Uint8Array(await input.files[0].arrayBuffer()), raffle.hash);
    if (!names) return void (note.textContent = "That isn’t the list this Dabao signed.");
    await render({ raffle: { name: raffle.name, mode: raffle.mode, names }, draws, claimed: null, signer }, official);
    scrollTo(0, 0); // the headline changed
  });
  return el("div", {}, note, el("label", { class: "button secondary", for: "list-file" }, "Check with the list file"), input);
}

function failed() {
  const again = el("button", { type: "button" }, "Try again");
  again.addEventListener("click", () => location.reload());
  message("Couldn’t check this", "Check your connection and reload the page.", again);
}

const run = () => main().catch(failed);
addEventListener("hashchange", run);
run();
