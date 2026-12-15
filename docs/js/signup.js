// The page behind the signup QR code: signup.html#ROOM/RAFFLE-NAME
import { toHex } from "./core.js";
import { $, el } from "./dom.js";
import { signUp, signupAvailable } from "./signup-api.js";

const show = (title, text) => $("app").replaceChildren(el("h1", {}, title), el("p", { class: "lead" }, text));

function main() {
  const [room, title = ""] = location.hash.slice(1).split("/");
  if (!/^[0-9a-f]{64}$/.test(room) || !signupAvailable()) return show("Nothing to sign up for", "Scan the signup code on the host's screen.");
  try {
    $("title").textContent = decodeURIComponent(title);
  } catch {
    // damaged name: the form works without it
  }
  const store = `signup-${room}`;
  const saved = JSON.parse(localStorage.getItem(store) ?? "null") ?? { ticket: toHex(crypto.getRandomValues(new Uint8Array(16))) };
  const done = () => show(`You're in, ${saved.name}!`, "Watch the host's screen for the draw.");
  if (saved.name) return done();
  localStorage.setItem(store, JSON.stringify(saved)); // the same ticket after a reload: never signed up twice

  $("form").hidden = false;
  $("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = $("name").value.trim().replace(/\s+/g, " ");
    if (!name) return;
    const fail = (text) => {
      $("error").textContent = text;
      $("error").hidden = false;
    };
    $("send").disabled = true;
    $("error").hidden = true;
    try {
      const answer = await signUp(room, saved.ticket, name);
      if (answer === "ok") {
        saved.name = name;
        localStorage.setItem(store, JSON.stringify(saved));
        return done();
      }
      if (answer === "taken") fail("Someone already has this name. Add an initial or pick another one.");
      else if (answer === "full") fail("This raffle is full.");
      else return show("Signup is closed", "Ask the host if they can still add you.");
    } catch {
      fail("That didn't work. Try again, or tell the host your name.");
    }
    $("send").disabled = false;
  });
}

main();
addEventListener("hashchange", () => location.reload());
