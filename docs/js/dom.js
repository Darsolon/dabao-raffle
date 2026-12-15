// Small helpers shared by the pages.
import { BLANK, prizeSummary } from "./core.js";

export const $ = (id) => document.getElementById(id);

/** el("p", {class: "x"}, "text", child): strings become text, never HTML. Null children are left out. */
export function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children.filter((child) => child !== null));
  return node;
}

/** The address of the official demo box. Other Dabaos work too, but the pages say that they are not this one. */
export async function boxAddress() {
  const response = await fetch("box.json");
  // Without ethers no signature could be checked, and a good one would look forged.
  if (!response.ok || !window.ethers) throw new Error("The page didn’t load completely. Check your connection and reload.");
  return (await response.json()).address;
}

export const shortAddress = (address) => `${address.slice(0, 6)}…${address.slice(-4)}`;
export const verifyMessage = (text, signature) => window.ethers.verifyMessage(text, signature);

/** The components in style.css, for the parts of the pages that scripts build. */
export const perforation = () => el("div", { class: "perforation", "aria-hidden": "true" });

/** ticket([...], [...]): each list of nodes is one part, with a perforation in between. */
export const ticket = (...parts) => el("article", { class: "ticket" }, ...parts.flatMap((nodes, i) => [i ? perforation() : null, el("div", {}, ...nodes)]));

/** Label, dotted leader, value. Numbers, counts and keys are set in mono. */
export const receiptRow = (label, value, mono = true, gone = false) => el("div", gone ? { class: "gone" } : {}, el("dt", {}, label), el("dd", mono ? { class: "mono" } : {}, String(value)));
export const receipt = (...rows) => el("dl", { class: "receipt" }, ...rows);

export const note = (text) => el("p", { class: "note" }, text);

/** A place in the list, as a ticket number: 31 is 031. */
export const ticketNumber = (position, total) => String(position).padStart(Math.max(3, String(total).length), "0");

/** The Dabao's own count of its draws: people can compare two screens. */
export const drawNumberRow = ({ draw }) => receiptRow("Dabao draw no.", draw);

/** What a prize bag still holds, one row per prize. */
export function prizeRows(raffle, results) {
  const rows = prizeSummary(raffle, results).map(({ name, amount, picked }) => receiptRow(name, `${amount - picked} of ${amount} left`, true, picked === amount));
  if (raffle.blanks) rows.push(receiptRow(BLANK, `${raffle.blanks}, put back if drawn`));
  return rows;
}
