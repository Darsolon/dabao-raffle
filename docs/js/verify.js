// The verify page: everything it checks comes from the link itself. Draws by any Dabao can be checked. The
// only other input is box.json, which says which one is the official demo box.
import { BLANK, decodeLink, namesFromFile, replay, sameAddress } from "./core.js";
import { $, boxAddress, drawNumberRow, el, note, prizeRows, receipt, receiptRow, shortAddress, ticket, ticketNumber, verifyMessage } from "./dom.js";

const show = (...nodes) => $("app").replaceChildren(...nodes.filter(Boolean));
const message = (title, text, ...more) => show(ticket([el("h1", { class: "result" }, title), el("p", {}, text)]), ...more);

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
    return message("Not valid", "The signature doesn’t match this result, so something was changed after the draw. Don’t trust it. Scan the code again, and if it still fails, show this page to the host.");
  }
  const address = state.results[0].signer; // written like on the draw page, in mixed case
  const demoBox = sameAddress(address, official);
  const { results, total } = state;
  const last = results.at(-1);
  const several = results.length > 1;
  const nameOf = (r) => r.item ?? claimed[results.indexOf(r)];
  const bag = raffle.mode === "prize-bag";
  const number = ticketNumber(last.position, total);
  const later = /· part \d+$/.test(raffle.name);
  const numbers = state.gap ? results.map((r) => r.draw).join(", ") : `${results[0].draw} to ${last.draw}`;

  // The stamp covers only what the signature proves. A name from the link is the host's word.
  show(
    ticket(
      [
        el("p", {}, bag ? `Draw ${results.length} from the bag` : several ? `Winning ticket, winner ${results.length}` : "Winning ticket"),
        bag ? null : el("p", { class: "ticket-number" }, number),
        el("h1", { class: bag ? "result alone" : "result" }, bag && last.item === BLANK ? "Blank" : nameOf(last)),
        claimed ? el("p", { class: "small muted" }, `The Dabao signed ticket ${number}. The host says it belongs to ${nameOf(last)}.`) : null,
        claimed || bag ? null : el("p", { class: "small muted" }, `Ticket ${number} on the signed list.`),
        receipt(
          receiptRow("Raffle", raffle.name, false),
          bag ? null : receiptRow("Tickets", total),
          drawNumberRow(last),
          receiptRow("Official demo box", demoBox ? "Yes" : "No", false),
        ),
      ],
      [stamp(demoBox, address), demoBox ? null : note("Not the official demo box. Anyone can sign with their own key, so compare the address with the host’s Dabao.")],
    ),
    state.gap ? note(`This Dabao also made ${missingDraws(results)}, not shown here. Ask the host why.`) : null,
    el(
      "div",
      { class: "folds" },
      bag ? fold("Prizes after this draw", receipt(...prizeRows(raffle, results))) : null,
      !bag && several ? fold(`All ${results.length} winners`, receipt(...results.map((r) => receiptRow(nameOf(r), ticketNumber(r.position, total))))) : null,
      fold(
        "What was checked",
        el(
          "ul",
          {},
          el("li", {}, several ? `The same key signed all ${results.length} draws, in this order. None of them was changed.` : "The signature matches this draw. It wasn’t changed."),
          el("li", {}, "The pick follows from the signed random number."),
          el("li", {}, `The Dabao counts every draw it makes. ${several ? `These were numbers ${numbers}` : `This was number ${last.draw}`}.`),
        ),
        el("h3", {}, "What this can’t show"),
        el(
          "ul",
          {},
          el("li", {}, "Draws made after this link was created."),
          demoBox ? null : el("li", {}, "Whether this address really belongs to a Dabao that runs our firmware."),
          el("li", {}, bag ? "Whether the host ran an earlier raffle and started over." : "Who signed up: the host could change the list before the first draw, or start over."),
          later ? el("li", {}, "Whether this bag holds exactly what was left of the part before. Compare both codes: the draw numbers should continue without a gap.") : null,
        ),
        claimed ? listCheck(raffle, draws, address, official) : null,
      ),
      fold(
        "Technical details",
        proof(
          ["Random number from the Dabao", `0x${last.random}`],
          ["How it picks", `random number mod ${last.remaining} = ${last.pick - 1}\n${last.pick - 1} + 1 = place ${last.pick} of the ${last.remaining} still in\n${bag ? `That is ${last.item}` : `That is ticket ${number}`}`],
          [bag ? "Fingerprint of the bag (SHA-256)" : "Fingerprint of the ticket list (SHA-256)", `0x${state.hash}`],
          ["Address of the Dabao", address],
          ["Signed text", last.text],
          ["Signature", last.signature],
        ),
      ),
    ),
  );
}

const stamp = (demoBox, address) =>
  el("div", { class: "stamp" }, el("div", {}, el("p", { class: demoBox ? "display" : "display long" }, demoBox ? "Verified" : "Signature valid"), el("p", {}, "signed by Dabao", el("span", { class: "mono" }, shortAddress(address)))));

/** Long values, each under its name. */
const proof = (...pairs) => el("dl", { class: "proof" }, ...pairs.map(([name, value]) => el("div", {}, el("dt", {}, name), el("dd", {}, value))));

/** A row that opens on tap, for what most people don't need. */
const fold = (title, ...content) => el("details", { class: "fold" }, el("summary", {}, title), el("div", {}, ...content));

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
  const hint = el("p", {}, "To check the name too, ask the host for the list file.");
  input.addEventListener("change", async () => {
    if (!input.files.length) return; // the file picker was cancelled
    const names = await namesFromFile(new Uint8Array(await input.files[0].arrayBuffer()), raffle.hash);
    if (!names) return void (hint.textContent = "That isn’t the list this Dabao signed.");
    await render({ raffle: { name: raffle.name, mode: raffle.mode, names }, draws, claimed: null, signer }, official);
    scrollTo(0, 0); // the headline changed
  });
  return el("div", { class: "field" }, hint, el("label", { class: "button", for: "list-file" }, "Check with the list file"), input);
}

function failed() {
  const again = el("button", { type: "button", class: "primary" }, "Try again");
  again.addEventListener("click", () => location.reload());
  message("Couldn’t check this", "Check your connection and reload the page.", again);
}

const run = () => main().catch(failed);
addEventListener("hashchange", run);
run();
