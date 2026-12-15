// The draw page: set up a raffle, let the Dabao draw, show the QR code. The random number and the
// signature come from the Dabao; this page only asks for them and checks the reply.
import { BLANK, MAX_ENTRIES, drawText, encodeLink, fromHex, listBytes, listItems, parseText, pickOf, prizeSummary, problemWith, replay, sameAddress, sha256, toHex } from "./core.js";
import { cleanNames, decodeText, nameColumn, parseCsv } from "./csv.js";
import { Dabao, supported } from "./dabao.js";
import { $, boxAddress, drawNumberRow, el, prizeRows, receiptRow, shortAddress, ticketNumber, verifyMessage } from "./dom.js";
import { rowEditor } from "./rows.js";
import { closeSignup, deleteSignup, listSignups, openSignup, signupAvailable } from "./signup-api.js";

const STORE = "dabao-raffle"; // the raffle in progress survives a reload
const FORM = "dabao-raffle-form"; // so does what the host typed
const DRAFT = "dabao-raffle-signup"; // and an open signup
const CLOSED = "dabao-raffle-closed"; // a closed signup can be opened again until the raffle starts
const POLL_MS = 2000;
const MAX_QR = 2900; // longest link a QR code can hold, about
const DRAW_CHARS = 135; // what one more draw adds to the link
const MAX_SIGNUPS = 500; // the limit in supabase/schema.sql
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;

let official = null; // the address of the official demo box, from box.json
let box = null; // the connected Dabao: the official one or any other
let address = null; // its address
let game = null; // {raffle, places, draws, signer: the address of the Dabao that made the draws, parts: a long prize bag's earlier parts, [{raffle, draws, items}]}
let busy = false;
let csvRows = null; // the imported file, until the host edits the list
let csvBefore = ""; // the list before the import
let signup = null; // {key, title, seen: ids already in the box, names: the box} while signup is open
let joining = false; // the signup code fills the screen; false while the host edits the list
let prepared = false; // the host is past the first screen, which asks for the board
let looking = true; // for a board the browser already knows, before any screen shows
let polling = 0; // counts up when signup opens or closes, which ends the older polling loop

/** Show an error: at the top, or in the form right after `at`, the id of the field or button it's about. */
function showError(error, at = null) {
  document.querySelector("[aria-invalid]")?.removeAttribute("aria-invalid");
  document.querySelector("[aria-describedby=form-error]")?.removeAttribute("aria-describedby");
  $("error").hidden = $("form-error").hidden = true;
  if (!error) return;
  const note = $(at ? "form-error" : "error");
  const place = at && $(at);
  if (place) place.after(note);
  note.textContent = error.message ?? String(error);
  note.hidden = false;
  if (!place) return;
  const field = place.matches("input") ? place : place.querySelector(".what");
  if (field) {
    field.setAttribute("aria-invalid", "true");
    field.setAttribute("aria-describedby", "form-error");
    field.focus({ preventScroll: true });
  }
  note.scrollIntoView({ block: "center" });
}

// ------------------------------------------------------------------------------------------- the board
const CONNECT_STEPS = "Plug it in, press PROG next to the USB connector, then connect.";

/** The state in a few words for the corner, and what to do about it for the host. */
function showBox(text, state = "", help = "") {
  $("box-text").textContent = text;
  $("box").className = `status ${state}`;
  $("help-text").textContent = help;
  $("connect").hidden = !supported() || !!box;
  $("draw").disabled = !box;
  showView();
}

async function useBox(candidate) {
  box = null;
  if (!candidate) return showBox("No board connected", "", CONNECT_STEPS);
  showBox("Connecting…");
  try {
    const found = await candidate.address();
    if (game?.signer && !sameAddress(found, game.signer)) { // one raffle, one Dabao: its draws are a chain
      return showBox(`Another Dabao, ${shortAddress(found)}`, "", `Connect Dabao ${shortAddress(game.signer)}, which started this raffle, or start a new raffle.`);
    }
    [box, address] = [candidate, found];
    prepared = true;
    showBox(`Dabao ${shortAddress(address)} connected${sameAddress(address, official) ? "" : ", not the official demo box"}`, "ok");
  } catch (e) {
    showBox("No board connected", "", CONNECT_STEPS);
    showError(e);
  }
}

// ------------------------------------------------------------------------------------------- setup
const mode = () => document.querySelector('input[name="mode"]:checked').value;
const typedNames = () => cleanNames($("names").value.split("\n"));
const editors = [
  rowEditor("names", { label: "Person", placeholder: "Name, or paste a list", parse: (text) => cleanNames(text.split("\n")).map((name) => ({ name })) }),
  rowEditor("prizes", { label: "Prize", placeholder: "For example, T-shirt", parse: parsePrizes, amounts: true }),
];

function showFields() {
  const bag = mode() === "prize-bag";
  $("winners-fields").hidden = bag;
  $("bag-fields").hidden = !bag;
  $("places").disabled = bag; // hidden fields must not block the form
  $("blanks").disabled = !bag;
  for (const editor of editors) editor.show();
  const names = typedNames();
  const seen = new Set();
  const twice = names.filter((name) => seen.has(name.toLowerCase()) || !seen.add(name.toLowerCase()));
  const more = twice.length > 3 ? ` and ${twice.length - 3} more` : "";
  $("count").textContent = names.length ? `${names.length} participant${names.length === 1 ? "" : "s"}${twice.length ? `. Listed twice: ${twice.slice(0, 3).join(", ")}${more}` : ""}` : "";
  showCapacity();
  localStorage.setItem(FORM, JSON.stringify({ ...formValues(), mode: mode() }));
  if (!signup) return;
  saveSignup();
  $("joined").textContent = names.length;
  $("joined-list").replaceChildren(...entryRows(names).reverse()); // the newest first
}

/** Names with their ticket numbers: the places in the list, which is what the Dabao draws. */
const entryRows = (names) => names.map((name, i) => el("li", {}, el("span", { class: "mono" }, ticketNumber(i + 1, names.length)), el("span", {}, name)));

const FIELDS = ["name", "names", "places", "prizes", "blanks"];
const formValues = () => Object.fromEntries(FIELDS.map((id) => [id, $(id).value]));

function fillForm(values) {
  for (const id of FIELDS) if (values[id] !== undefined) $(id).value = values[id];
  const choice = document.querySelector(`input[name="mode"][value="${values.mode === "prize-bag" ? "prize-bag" : "winners"}"]`);
  choice.checked = true;
}

/** Say before the start if the verify code will run out of room. Each draw adds 101 bytes to the link. */
function showCapacity() {
  const bag = mode() === "prize-bag";
  const prizes = bag ? parsePrizes($("prizes").value) : [];
  const amount = prizes.reduce((sum, p) => sum + p.amount, 0);
  const blanks = Number($("blanks").value) || 0;
  let draws = bag ? amount : Number($("places").value) || 0;
  // a blank goes back in: with k prizes left, it takes (k + blanks) / k draws on average to get one
  if (bag) for (let k = Math.min(amount, MAX_ENTRIES); k > 0; k--) draws += blanks / k;
  const listed = bag ? new TextEncoder().encode(JSON.stringify(prizes.map((p) => [p.name, p.amount]))).length : 0;
  const room = (MAX_QR - new URL("verify.html#", location.href).href.length) * 0.75 - 185 - listed;
  const most = Math.max(0, Math.floor(room / (bag ? 101 : 101 + 20))); // a winner's name takes about 20 bytes
  $("capacity").className = bag ? "muted" : "note"; // a prize bag goes on in parts by itself
  $("capacity").hidden = draws <= most;
  if (draws <= most) return;
  $("capacity").textContent = bag
    ? `Emptying this bag takes about ${Math.round(draws)} draws. A verify code has room for about ${most}, so the raffle continues by itself as “part 2” and so on, each with its own code.`
    : `The verify code only has room for about ${most} winners. After that there is only a link. Split them into smaller raffles to keep the code.`;
}

/** The imported names go below the ones already there, so none are lost. */
function fillFromCsv() {
  const rows = csvRows.slice($("heading").checked ? 1 : 0);
  $("names").value = [csvBefore, ...cleanNames(rows.map((row) => row[Number($("column").value)]))].filter(Boolean).join("\n");
  showFields();
}

/** Once the host edits the list, the import is over: choosing a column again would undo the edits. */
function endCsv() {
  csvRows = null;
  $("column").hidden = $("heading-row").hidden = $("csv-replace").hidden = true;
}

async function importCsv(file) {
  const rows = parseCsv(decodeText(new Uint8Array(await file.arrayBuffer())));
  const found = rows.length ? nameColumn(rows[0]) : -1;
  if (rows.length < (found < 0 ? 1 : 2)) throw new Error("There are no names in this file. Choose another one.");
  csvRows = rows;
  csvBefore = typedNames().join("\n");
  $("heading").checked = found >= 0; // an unknown first row may be a person: keep it unless the host says so
  $("heading-row").hidden = false;
  $("csv-replace").hidden = !csvBefore;
  $("column").replaceChildren(...csvRows[0].map((heading, i) => el("option", { value: i }, heading || `Column ${i + 1}`)));
  $("column").value = Math.max(found, 0);
  $("column").hidden = csvRows[0].length < 2;
  fillFromCsv();
}

function addNames(names) {
  const box = $("names");
  const { selectionStart, selectionEnd } = box; // the host may be typing in there, if the list is long
  box.value = [box.value.trimEnd(), ...names].filter(Boolean).join("\n");
  box.setSelectionRange(selectionStart, selectionEnd);
  showFields();
}

// ------------------------------------------------------------------------------------------- signup
// Names from phones land in the participants box, where the host can edit them like any others.
function saveSignup() {
  signup.title = $("name").value.trim() || signup.title;
  signup.names = $("names").value;
  localStorage.setItem(DRAFT, JSON.stringify(signup));
}

/** Put new signups into the box. One the host deleted stays deleted. */
function takeIn(list) {
  const fresh = list.filter(({ id }) => !signup.seen.includes(id));
  signup.seen.push(...fresh.map(({ id }) => id));
  if (fresh.length) addNames(fresh.map(({ name }) => name));
}

async function beginSignup() {
  showError(null);
  const title = $("name").value.trim();
  if (!title) return showError("Give the raffle a name first. It’s shown on the phones.", "name");
  $("open-signup").disabled = true;
  try {
    // the same key opens the same signup again, so nobody has to join twice
    const closed = JSON.parse(localStorage.getItem(CLOSED));
    const { key, seen } = closed ?? { key: toHex(crypto.getRandomValues(new Uint8Array(32))), seen: [] };
    await openSignup(key);
    localStorage.removeItem(CLOSED);
    signup = { key, title, seen, names: "" };
    endCsv();
    saveSignup();
    showJoining(true);
    $("open-signup").disabled = false;
    await showSignup(); // until signup closes
  } catch {
    showError("Signup can’t be reached. Type the names instead.", "open-signup");
  }
  $("open-signup").disabled = false;
}

function signupStatus(text) {
  $("signup-status").textContent = $("signup-count").textContent = text;
}

/** Switch between the signup code for the audience and the form for the host. Signup stays open. */
function showJoining(on) {
  joining = on;
  showView();
  $(on ? "edit-list" : "show-signup").focus();
}

async function showSignup() {
  $("open-signup").hidden = !!signup || !signupAvailable();
  $("signup-open").hidden = !signup;
  showView();
  $("csv-row").hidden = !!signup; // a CSV replaces the list, and with it the signups
  const run = ++polling;
  if (!signup) return;
  const room = toHex(await sha256(signup.key));
  const link = new URL(`signup.html#${room}/${encodeURIComponent(signup.title)}`, location.href).href;
  $("signup-qr").href = link;
  $("signup-qr").replaceChildren(qrSvg(link));
  signupStatus("Waiting for names…");
  while (run === polling) {
    try {
      const list = await listSignups(signup.key);
      if (run !== polling) return;
      takeIn(list);
      signupStatus(`${list.length} signed up${list.length >= MAX_SIGNUPS ? ". That’s the limit, type more names into the list" : ""}`);
    } catch {
      if (run === polling) signupStatus("Connection lost, trying again. You can also type names into the list.");
    }
    await wait(POLL_MS);
  }
}

/** Stop signup and take in the last names. False if the host wants to wait because the server is gone. */
async function endSignup() {
  if (!signup) return true;
  const { key } = signup;
  try {
    takeIn(await closeSignup(key));
    localStorage.setItem(CLOSED, JSON.stringify({ key, seen: signup.seen }));
  } catch {
    if (!confirm("Signup can’t be reached, so the last few names may be missing. Go on with the names in the list?")) return false;
  }
  signup = null;
  localStorage.removeItem(DRAFT);
  await showSignup();
  return true;
}

function parsePrizes(text) {
  const amounts = new Map(); // the same prize on two lines counts as one
  for (const line of cleanNames(text.split("\n"))) {
    const [, amount, name] = /^(?:(\d+)\s*[x×]?\s+)?(.+)$/i.exec(line);
    amounts.set(name, (amounts.get(name) ?? 0) + Number(amount ?? 1));
  }
  return [...amounts].map(([name, amount]) => ({ name, amount }));
}

async function start(event) {
  event.preventDefault();
  if (busy) return;
  busy = true;
  try {
    await startRaffle();
  } catch (e) {
    showError(e, "start");
  }
  busy = false;
  if (game) {
    scrollTo(0, 0);
    focusStage();
  }
}

/** Put the keyboard on the draw button, or on the heading if there is nothing to press. */
function focusStage() {
  const button = $("draw");
  (button.hidden || button.disabled ? $(game.draws.length ? "winner" : "live-name") : button).focus({ preventScroll: true });
}

function raffleFromForm() {
  const name = $("name").value.trim();
  if (mode() === "winners") return { name, mode: "winners", names: typedNames() };
  return { name, mode: "prize-bag", prizes: parsePrizes($("prizes").value), blanks: Number($("blanks").value) };
}

/** Show what is wrong with the form, next to the field. True if it can't start like this. */
function formProblem() {
  const raffle = raffleFromForm();
  const problem = problemWith(raffle);
  if (problem) {
    const onlyName = problemWith({ name: raffle.name, mode: "winners", names: ["x"] });
    const onlyBlanks = raffle.mode === "prize-bag" && problemWith({ ...raffle, blanks: 0 }) === null;
    showError(problem, onlyName ? "name" : onlyBlanks ? "blanks" : raffle.mode === "winners" ? "names-list" : "prizes-list");
    return true;
  }
  const people = raffle.names?.length;
  if (!(Number($("places").value) > people)) return false;
  showError(`There ${people === 1 ? "is only 1 participant" : `are only ${people} participants`}. Add names or draw fewer winners.`, "places");
  return true;
}

async function startRaffle() {
  showError(null);
  // Check before signup closes, so a mistake doesn't end it. Then again, with the last names in.
  if (formProblem() || !(await endSignup()) || formProblem()) return;
  const closed = JSON.parse(localStorage.getItem(CLOSED));
  if (closed) deleteSignup(closed.key).catch(() => {}); // the names are here now; leftovers go after 2 days
  localStorage.removeItem(CLOSED);
  endCsv();
  const raffle = raffleFromForm();
  game = { raffle, places: raffle.mode === "winners" ? Number($("places").value) : null, draws: [] };
  save();
  await render();
}

// ------------------------------------------------------------------------------------------- drawing
const save = () => localStorage.setItem(STORE, JSON.stringify(game));
const check = ({ raffle, draws, signer } = game) => replay(raffle, draws, signer, verifyMessage);

/** A long prize bag goes on as a new raffle, "part 2", with what is left, before the verify code runs out
 * of room. Returns the game the next draw belongs to: this one, or the new part. */
async function partForNextDraw() {
  const { raffle, draws, signer, parts = [] } = game;
  if (raffle.mode !== "prize-bag" || !draws.length) return game;
  const state = await check();
  if ((await verifyLink(game, state)).length + DRAW_CHARS <= MAX_QR) return game;
  const suffix = ` · part ${parts.length + 2}`;
  const first = [...(parts[0]?.raffle ?? raffle).name].slice(0, 64 - suffix.length).join("").trimEnd();
  const prizes = prizeSummary(raffle, state.results).map(({ name, amount, picked }) => ({ name, amount: amount - picked }));
  const rest = { name: first + suffix, mode: raffle.mode, prizes: prizes.filter((p) => p.amount), blanks: raffle.blanks };
  const next = { raffle: rest, places: null, draws: [], signer, parts: [...parts, { raffle, draws, items: state.results.map((r) => r.item) }] };
  const fits = (await verifyLink(next, null)).length + DRAW_CHARS <= MAX_QR;
  return fits ? next : game; // a list too long for any code: a new part wouldn't help
}

async function drawOnce() {
  const target = await partForNextDraw();
  const { raffle, signer = address } = target; // the first draw decides which Dabao this raffle belongs to
  const before = await check(target);
  const [total, remaining] = [before.total, before.left.length];
  const request = { mode: raffle.mode, name: raffle.name, total, remaining };
  const reply = await box.draw({ ...request, hash: await sha256(listBytes(raffle)), prev: before.prev && fromHex(before.prev) });

  // Believe nothing: the text must be the one we expect, and replay() checks who signed it.
  const fields = parseText(reply.message);
  const random = fields?.random ?? "";
  const draw = Number(fields?.draw);
  const good = /^[0-9a-f]{64}$/.test(random) && Number.isInteger(draw) && draw > 0 && draw <= 0xffffffff;
  const want = good && drawText({ ...request, hash: before.hash, prev: before.prev ?? "none", draw, random, pick: pickOf(random, remaining) });
  if (!good || reply.message !== want) throw new Error("The Dabao’s reply doesn’t match this raffle. Nothing was saved.");
  const draws = [...target.draws, { draw, random, signature: `0x${toHex(reply.signature)}` }];
  if (!(await check({ raffle, draws, signer })).ok) throw new Error("The signature isn’t by this Dabao. Nothing was saved.");
  game = { ...target, draws, signer }; // a new part only counts once its first draw is in
  save();
}

async function onDraw() {
  if (busy || !box) return;
  const extra = game.places !== null && game.draws.length >= game.places;
  if (extra && !confirm("Draw one more winner, for example if someone isn’t here? The draw is signed and can’t be taken back.")) return;
  busy = true;
  $("draw").setAttribute("aria-disabled", "true"); // not `disabled`: that would lose the keyboard focus
  $("reset").disabled = $("edit-raffle").disabled = true;
  showError(null);
  $("announce").textContent = "";
  let drawn = false;
  try {
    const { left } = await check();
    $("ready").hidden = true;
    $("ticket").hidden = false;
    $("raffle-name").textContent = game.raffle.name;
    $("label").textContent = "The Dabao is drawing…";
    $("facts").replaceChildren();
    $("signed").textContent = "";
    styleDraw(false);
    showCode(null, "The verify code appears here after the draw.");
    showBig("…");
    const items = listItems(game.raffle);
    const still = left.map((position) => ({ position, item: items[position - 1] }));
    await drawOnce();
    drawn = true;
    await roll(still);
  } catch (e) {
    showError(e);
  }
  busy = false;
  $("reset").disabled = $("edit-raffle").disabled = false;
  $("draw").removeAttribute("aria-disabled");
  await render();
  if (document.activeElement === document.body || $("draw").hidden) focusStage();
  if (!drawn) return;
  $("announce").textContent = `${$("label").textContent}: ${$("winner").textContent}`;
  $("stub").classList.add("landing");
  $("stub").addEventListener("animationend", () => $("stub").classList.remove("landing"), { once: true });
}

/** Tickets flicker past, for suspense only: the winner is already drawn and signed. */
async function roll(entries) {
  if (calm) return;
  $("label").textContent = "Drawing…";
  const step = Math.max(1, Math.floor(entries.length / 18));
  const shown = Array.from({ length: 18 }, (_, i) => entries[(i * step) % entries.length]);
  const longest = shown.reduce((a, b) => (b.item.length > a.item.length ? b : a));
  showBig(longest.item, longest.position); // one size for all, so they don't jump
  for (let i = 0, delay = 40; i < 18; i++, delay *= 1.12) {
    $("winner").textContent = shown[i].item;
    $("ticket-number").textContent = ticketNumber(shown[i].position, game.raffle.names?.length);
    await wait(delay);
  }
}

// ------------------------------------------------------------------------------------------- the page
/** The first screen, setup, the signup code or the raffle: one at a time. The last two fill the window (style.css). */
function showView() {
  const view = game ? "live" : signup && joining ? "join" : supported() && (prepared || signup) ? "setup" : looking ? "" : "connect";
  document.body.dataset.view = view;
  $("plug").hidden = view !== "connect";
  $("intro").hidden = $("setup").hidden = view !== "setup";
  $("why").hidden = !["connect", "setup"].includes(view);
  $("signup").hidden = view !== "join";
  $("live").hidden = view !== "live";
  $("help").hidden = !$("help-text").textContent || !["setup", "live"].includes(view);
  if (signup) $("signup-name").textContent = signup.title;
}

/** Show the ticket number and the name, or the prize, as large as the space allows, without splitting words. */
function showBig(text, position = null) {
  const node = $("winner");
  const space = $("result");
  const names = game.raffle.names;
  node.textContent = text;
  node.classList.remove("split");
  $("ticket-number").hidden = !names;
  $("ticket-number").classList.toggle("none", position === null);
  if (names) $("ticket-number").textContent = position === null ? "---" : ticketNumber(position, names.length);
  let fit = 1;
  const scale = () => space.style.setProperty("--fit", fit);
  const tooBig = () => node.scrollWidth > node.clientWidth + 1 || space.firstElementChild.offsetHeight > space.clientHeight + 1 || $("ticket-number").offsetWidth > space.clientWidth;
  scale();
  while (fit > 0.3 && tooBig()) {
    fit *= 0.95;
    scale();
  }
  node.classList.toggle("split", tooBig()); // one endless word: better split than cut off
}

/** One primary button: the next draw, or a new raffle once all winners are drawn. Before the first draw it fills the row. */
function styleDraw(ready, next = true) {
  $("draw").className = ready ? "primary wide" : next ? "primary" : "";
  $("reset").className = next ? "" : "primary";
}

/** The verify code, or the reason why there is none, in the same place. */
function showCode(link, text) {
  $("qr").hidden = $("qr-text").hidden = !link;
  $("qr").replaceChildren(...(link ? [qrSvg(link)] : []));
  $("no-code").hidden = !!link;
  $("no-code").textContent = link ? "" : text;
}

async function verifyLink({ raffle, draws, signer }, state) {
  const base = new URL("verify.html", location.href).href.split("#")[0];
  return `${base}#${await encodeLink(raffle, draws, state, signer)}`;
}

function qrSvg(text) {
  const code = window.qrcode(0, "L"); // 0: as small as possible
  code.addData(text, "Byte");
  code.make();
  const size = code.getModuleCount();
  let path = "";
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (code.isDark(y, x)) path += `M${x} ${y}h1v1h-1z`;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true"); // the link around it has the label
  svg.setAttribute("viewBox", `-4 -4 ${size + 8} ${size + 8}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  const dark = document.createElementNS("http://www.w3.org/2000/svg", "path");
  dark.setAttribute("d", path);
  svg.append(dark);
  return svg;
}

async function render() {
  showView();
  if (!game) return showFields();

  const { raffle, places, draws, signer, parts = [] } = game;
  const whole = parts[0]?.raffle ?? raffle; // a prize bag's counts are for all its parts together
  const earlier = parts.flatMap((part) => part.items.map((item) => ({ item })));
  const bag = raffle.mode === "prize-bag";
  const state = await check();
  const { results } = state;
  const last = results.at(-1);
  const planned = !bag && draws.length >= places; // more can follow, if a winner isn't there
  const extras = bag ? 0 : Math.max(0, draws.length - places);
  const link = last && state.ok ? await verifyLink(game, state) : "";

  // Before the first draw: who or what is in.
  $("ready").hidden = !!last;
  $("ticket").hidden = !last;
  if (!last) {
    $("live-name").textContent = raffle.name;
    $("ready-count").textContent = bag ? listItems(raffle).length - raffle.blanks : raffle.names.length;
    $("ready-what").textContent = bag ? "prizes in the bag" : "in the raffle";
    $("ready-plan").textContent = bag ? "" : places === 1 ? "1 winner" : `${places} winners`;
    $("ready-list").replaceChildren(...(bag ? [] : entryRows(raffle.names)));
    $("ready-prizes").replaceChildren(...(bag ? prizeRows(raffle, []) : []));
  }
  $("ready-list").hidden = bag;
  $("ready-prizes").hidden = !bag;

  // After it: the ticket.
  $("raffle-name").textContent = raffle.name;
  $("label").textContent = !last ? "" : bag ? `Draw ${results.length}` : extras ? `Winning ticket ${results.length}, extra draw` : places === 1 ? "Winning ticket" : `Winning ticket ${results.length} of ${places}`;
  $("facts").replaceChildren(
    ...(last ? [bag ? receiptRow("Prizes left", `${state.left.length - raffle.blanks} of ${listItems(whole).length - whole.blanks}`) : receiptRow("Tickets in the raffle", raffle.names.length)] : []),
    ...(last && state.ok ? [drawNumberRow(last)] : []), // the same number is on the verify page
  );
  $("list").replaceChildren(...results.slice(0, -1).map((r, i) => receiptRow(`Winner ${i + 1}`, `${ticketNumber(r.position ?? 0, state.total)} ${r.item ?? "?"}`)).reverse());
  $("list").hidden = bag || results.length < 2;
  $("prize-list").replaceChildren(...(bag && last ? prizeRows(whole, [...earlier, ...results]) : []));
  $("prize-list").hidden = !bag;
  $("signed").className = state.ok || !last ? "" : "note";
  $("signed").replaceChildren(...(!last ? [] : state.ok ? ["Signed by Dabao ", el("span", { class: "mono" }, shortAddress(last.signer))] : ["The saved draws don’t verify"]));

  const large = link.length > 700 && link.length <= MAX_QR; // more draws, finer code: keep it scannable
  $("live").className = `full${bag ? " bag" : ""}${large ? " large" : ""}`;
  const home = $(large ? "ticket-main" : "live");
  if ($("actions").parentElement !== home) home.append($("actions"));
  styleDraw(!last, !planned && !state.done);
  $("draw").hidden = state.done;
  $("edit-raffle").hidden = !!last;
  $("edit-raffle").textContent = bag ? "Edit prizes" : "Edit list";
  $("draw").textContent = bag ? "Draw a prize" : planned ? "Draw one more" : places === 1 ? "Draw the winner" : `Draw winner ${draws.length + 1}`;
  $("copy").hidden = !last || !state.ok;
  $("save").hidden = bag || !last || !state.ok;
  if (!last) return;
  showCode(link.length <= MAX_QR ? link : null, "Too many draws for a QR code. Share the link instead.");
  if (!link) showCode(null, "No verify code.");
  showBig(bag && last.item === BLANK ? "Blank, not this time" : last.item ?? "?", last.position); // last: it takes the space that’s left
  if (!link) return;
  const copyText = parts.length ? "Copy verify links" : "Copy verify link";
  $("copy").textContent = copyText;
  $("copy").onclick = async () => {
    const older = await Promise.all(parts.map((part) => verifyLink({ ...part, signer }, null)));
    const text = [...older, link].join("\n");
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return prompt("The browser didn’t allow copying. Copy the link from here:", text);
    }
    $("copy").textContent = "Copied";
    setTimeout(() => ($("copy").textContent = copyText), 1500);
  };
  $("qr").href = link;
}

function saveList() {
  const url = URL.createObjectURL(new Blob([listBytes(game.raffle)], { type: "application/json" }));
  const slug = game.raffle.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "raffle";
  el("a", { href: url, download: `${slug}-${new Date().toISOString().slice(0, 10)}-list.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Before the first draw nothing is signed yet, so the host can go back and change everything. */
async function editRaffle() {
  if (busy || game.draws.length) return;
  const { raffle, places } = game;
  fillForm({
    name: raffle.name,
    mode: raffle.mode,
    ...(raffle.mode === "winners"
      ? { names: raffle.names.join("\n"), places }
      : { prizes: raffle.prizes.map((p) => `${p.amount} ${p.name}`).join("\n"), blanks: raffle.blanks }),
  });
  game = null;
  prepared = true;
  localStorage.removeItem(STORE);
  showError(null);
  await render();
  $(raffle.mode === "winners" ? "names-add" : "prizes-add").focus();
}

function newRaffle() {
  const { raffle, draws } = game;
  const names = raffle.mode === "winners";
  const kept = names ? "Copy the verify link and save the list file first: without the file, nobody can check the winners’ names later." : "Copy the verify link first if you still need it.";
  const question = draws.length
    ? `Start a new raffle? This one is deleted here. ${kept}`
    : `Start a new raffle? ${names ? "The list of names" : "This raffle"} is deleted. To change it instead, choose “${names ? "Edit list" : "Edit prizes"}”.`;
  if (!confirm(question)) return;
  game = null;
  prepared = true;
  $("names").value = ""; // the next raffle starts with an empty list
  localStorage.removeItem(STORE);
  showError(null);
  render();
  if (!box && supported()) Dabao.remembered().then(useBox); // it may have been the wrong one for the last raffle
}

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE));
    if (saved && !problemWith(saved.raffle) && Array.isArray(saved.draws)) {
      game = saved;
      if (game.draws.length) game.signer ??= official; // saved before other Dabaos were allowed
    }
  } catch {
    // unreadable: start fresh
  }
  try {
    const form = JSON.parse(localStorage.getItem(FORM));
    if (form) fillForm(form);
    prepared = !!(form?.name || form?.names || form?.prizes); // back to what the host was typing
  } catch {
    // same here
  }
  try {
    const draft = JSON.parse(localStorage.getItem(DRAFT));
    if (draft && !game) {
      [$("name").value, $("names").value] = [draft.title, draft.names];
      signup = draft;
      joining = true;
    }
  } catch {
    // same here
  }
}

async function main() {
  $("setup").addEventListener("submit", start);
  $("setup").addEventListener("input", () => {
    if (!$("form-error").hidden) showError(null);
    showFields();
  });
  $("csv").addEventListener("change", () => {
    showError(null);
    const [file] = $("csv").files;
    if (file) importCsv(file).catch((e) => showError(e, "csv-row"));
    $("csv").value = ""; // so the same file can be chosen again
  });
  $("open-signup").addEventListener("click", beginSignup);
  $("close-signup").addEventListener("click", async () => {
    if (await endSignup()) $("open-signup").focus();
  });
  $("edit-list").addEventListener("click", () => showJoining(false));
  $("show-signup").addEventListener("click", () => showJoining(true));
  // Presenters send PageDown. Only where nothing scrolls, and never for an extra draw.
  addEventListener("keydown", (event) => {
    if (![" ", "PageDown"].includes(event.key) || event.repeat || !game) return;
    if (event.key === " " && event.target.closest("button, a")) return; // the browser presses that one
    if (document.documentElement.scrollHeight > innerHeight || $("draw").hidden || !$("draw").classList.contains("primary")) return;
    event.preventDefault();
    onDraw();
  });
  const refit = async () => game?.draws.length && !busy && showBig($("winner").textContent, (await check()).results.at(-1).position);
  addEventListener("resize", refit);
  document.fonts.ready.then(refit); // sizes measured before the font was there are off
  $("column").addEventListener("change", fillFromCsv);
  $("heading").addEventListener("change", fillFromCsv);
  $("csv-replace").addEventListener("click", () => {
    csvBefore = "";
    $("csv-replace").hidden = true;
    fillFromCsv();
  });
  $("names").addEventListener("input", endCsv);
  $("draw").addEventListener("click", onDraw);
  $("reset").addEventListener("click", newRaffle);
  $("edit-raffle").addEventListener("click", editRaffle);
  $("save").addEventListener("click", saveList);
  const connect = async () => {
    showError(null);
    try {
      await useBox(await Dabao.choose());
    } catch (e) {
      showError(e);
    }
  };
  $("connect").addEventListener("click", connect);
  $("connect-first").addEventListener("click", connect);
  $("skip").addEventListener("click", () => {
    prepared = true;
    showView();
    $("name").focus();
  });

  official = await boxAddress();
  load();
  await render();
  showSignup();
  if (!supported()) {
    const text = "To draw, open this page in Chrome or Edge on a computer. Verifying works in any browser.";
    $("plug-note").textContent = text;
    $("plug-note").className = "note";
    $("connect-first").hidden = $("skip").hidden = true;
    looking = false;
    return showBox("No board connected", "", text);
  }
  navigator.hid.addEventListener("connect", async () => !box && !busy && useBox(await Dabao.remembered()));
  navigator.hid.addEventListener("disconnect", ({ device }) => {
    if (!box?.is(device)) return;
    box = null;
    showBox("Board unplugged", "", CONNECT_STEPS);
  });
  const known = await Dabao.remembered();
  looking = !!known;
  await useBox(known);
  looking = false;
  showView();
}

main().catch((e) => {
  looking = false;
  showView();
  showError(e);
});
