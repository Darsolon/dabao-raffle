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

/** The Dabao's own count of its draws, like the number on a raffle ticket: people can compare two screens. */
export const drawNumber = ({ draw }) => `Dabao draw no. ${draw}`;

/** What a prize bag still holds, one <li> per prize. */
export function prizeLines(raffle, results) {
  const lines = prizeSummary(raffle, results).map(({ name, amount, picked }) =>
    el("li", picked === amount ? { class: "gone" } : {}, el("strong", {}, name), el("span", {}, `${picked} of ${amount} picked · ${amount - picked} left`)),
  );
  if (raffle.blanks) lines.push(el("li", {}, el("strong", {}, BLANK), el("span", { class: "muted" }, `${raffle.blanks} in the bag, put back if drawn`)));
  return lines;
}
