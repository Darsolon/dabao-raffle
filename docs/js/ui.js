// Small DOM and fetch helpers shared by the pages.

/**
 * Create an element. Children may be elements or strings; strings are always added as text, never
 * parsed as HTML, because names come from a sign-up form.
 *   el("p", {class: "muted"}, "Hello ", el("b", {}, name))
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value === null || value === undefined) continue;
    node.setAttribute(key, value === true ? "" : String(value));
  }
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

/** Fetch past every cache: a draw pushed a minute ago should show up now. */
async function fresh(url) {
  const sep = url.includes("?") ? "&" : "?";
  const response = await fetch(`${url}${sep}t=${Date.now()}`, { cache: "no-store" });
  if (!response.ok) {
    const error = new Error(`${url}: ${response.status === 404 ? "not found" : response.status}`);
    error.status = response.status;
    throw error;
  }
  return response;
}

export async function getJSON(url) {
  return (await fresh(url)).json();
}

/** The exact bytes of a file (what its SHA-256 is computed over). */
export async function getBytes(url) {
  return new Uint8Array(await (await fresh(url)).arrayBuffer());
}
