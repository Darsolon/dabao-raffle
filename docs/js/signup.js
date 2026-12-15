// The page behind the signup QR code: signup.html#ROOM/RAFFLE-NAME
import { toHex } from "./core.js";
import { $, el } from "./dom.js";
import { signUp, signupAvailable } from "./signup-api.js";

/** Replace the page, and move the focus so screen readers say what happened. */
function show(title, text) {
  const heading = el("h1", { tabindex: "-1" }, title);
  $("app").replaceChildren(heading, el("p", { class: "lead" }, text));
  heading.focus();
}

function main() {
  const [room, title = ""] = location.hash.slice(1).split("/");
  if (!/^[0-9a-f]{64}$/.test(room) || !signupAvailable()) return show("Nothing to sign up for", "Scan the signup code on the host’s screen.");
  try {
    $("title").textContent = decodeURIComponent(title);
  } catch {
    // damaged name: the form works without it
  }
  const store = `signup-${room}`;
  const saved = JSON.parse(localStorage.getItem(store) ?? "null") ?? { ticket: toHex(crypto.getRandomValues(new Uint8Array(16))) };
  const done = () => show(`You’re in, ${saved.name}!`, "Watch the host’s screen for the draw. Wrong name? Tell the host.");
  if (saved.name) return done();
  localStorage.setItem(store, JSON.stringify(saved)); // the same ticket after a reload: never signed up twice

  // If an answer got lost, the name may already be in: then only the same name can be sent again.
  const lock = (name) => {
    saved.sent = name;
    localStorage.setItem(store, JSON.stringify(saved));
    $("name").readOnly = !!name;
    if (name) $("name").value = name;
  };
  if (saved.sent) lock(saved.sent);
  $("form").hidden = false;
  $("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = $("name").value.trim().replace(/\s+/g, " ");
    if (!name) return;
    const fail = (text) => {
      $("error").textContent = text;
      $("error").hidden = false;
      $("name").focus();
    };
    $("send").disabled = true;
    $("send").textContent = "Signing up…";
    $("error").hidden = true;
    try {
      const answer = await signUp(room, saved.ticket, name);
      if (answer === "ok") {
        saved.name = name;
        localStorage.setItem(store, JSON.stringify(saved));
        return done();
      }
      lock(undefined);
      if (answer === "taken") fail("Someone already has this name. Add an initial or pick another one.");
      else if (answer === "full") fail("This raffle is full. Ask the host if they can still add you.");
      else return show("Signup is closed", "Ask the host if they can still add you.");
    } catch {
      lock(name);
      fail("No answer from the server. Try again, or tell the host your name.");
    }
    $("send").disabled = false;
    $("send").textContent = "Sign up";
  });
}

main();
addEventListener("hashchange", () => location.reload());
