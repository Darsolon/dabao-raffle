// Small helpers shared by both pages.
export const $ = (id) => document.getElementById(id);

/** el("p", {class: "x"}, "text", child): strings become text, never HTML. Null children are left out. */
export function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children.filter((child) => child !== null));
  return node;
}

/** The address of the one Dabao whose signatures count. */
export async function boxAddress() {
  const response = await fetch("box.json");
  if (!response.ok) throw new Error("box.json didn't load");
  return (await response.json()).address;
}

export const shortAddress = (address) => `${address.slice(0, 6)}…${address.slice(-4)}`;
export const verifyMessage = (text, signature) => window.ethers.verifyMessage(text, signature);
