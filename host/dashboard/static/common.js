// Small helpers shared by all pages.

/** Create an element. Strings are added as text, never as HTML: names come from a sign-up form. */
export function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

/** POST an object as JSON (or a form with files) and return the JSON answer. Throws the server's error message. */
export async function post(url, data = {}) {
  const isForm = data instanceof FormData;
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: isForm ? {} : { "Content-Type": "application/json" },
      body: isForm ? data : JSON.stringify(data),
    });
  } catch {
    throw new Error("The dashboard server doesn't answer. Is it still running?");
  }
  const answer = await response.json().catch(() => ({ error: `Server error ${response.status}; see the terminal.` }));
  if (!response.ok) throw new Error(answer.error);
  return answer;
}

export function showError(error) {
  const target = document.getElementById("error");
  target.hidden = !error;
  target.textContent = error ? error.message : "";
}
