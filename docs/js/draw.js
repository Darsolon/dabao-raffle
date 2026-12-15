// The draw page: set up a raffle, let the Dabao draw, show the QR code. The random number and the
// signature come from the Dabao; this page only asks for them and checks the reply.
import { BLANK, drawText, encodeLink, fromHex, listBytes, listItems, parseText, pickOf, problemWith, replay, sha256, toHex } from "./core.js";
import { cleanNames, decodeText, nameColumn, parseCsv } from "./csv.js";
import { Dabao, supported } from "./dabao.js";
import { $, boxAddress, el, prizeLines, shortAddress, verifyMessage } from "./dom.js";
import { closeSignup, deleteSignup, listSignups, openSignup, signupAvailable } from "./signup-api.js";

const STORE = "dabao-raffle"; // the raffle in progress survives a reload
const DRAFT = "dabao-raffle-signup"; // an open signup survives a reload too
const POLL_MS = 2000;
const MAX_QR = 2900; // longest link a QR code can hold, about
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;

let expected = null; // the address draws must be signed by
let box = null; // the connected Dabao
let game = null; // {raffle, places, draws}
let busy = false;
let csvRows = null;
let signup = null; // {key, title, seen: ids already in the box, names: the box} while signup is open
let polling = 0; // counts up when signup opens or closes, which ends the older polling loop

function showError(error) {
  $("error").textContent = error ? (error.message ?? String(error)) : "";
  $("error").hidden = !error;
}

// ------------------------------------------------------------------------------------------- the board
function showBox(text, state = "") {
  $("box-text").textContent = text;
  $("box").className = `box ${state}`;
  $("connect").hidden = !supported() || !!box;
  $("draw").disabled = !box || busy;
}

async function useBox(candidate) {
  box = null;
  if (!candidate) return showBox("Dabao not connected");
  showBox("Connecting…");
  try {
    const address = await candidate.address();
    if (address.toLowerCase() !== expected.toLowerCase()) {
      return showBox(`This is another Dabao (${shortAddress(address)}). Its draws wouldn't verify here.`, "bad");
    }
    box = candidate;
    showBox(`Dabao connected · ${shortAddress(address)}`, "ok");
  } catch (e) {
    showBox("Dabao not connected");
    showError(e);
  }
}

// ------------------------------------------------------------------------------------------- setup
const mode = () => document.querySelector('input[name="mode"]:checked').value;
const typedNames = () => cleanNames($("names").value.split("\n"));

function showFields() {
  const bag = mode() === "prize-bag";
  $("winners-fields").hidden = bag;
  $("bag-fields").hidden = !bag;
  $("places").disabled = bag; // hidden fields must not block the form
  $("blanks").disabled = !bag;
  const n = typedNames().length;
  const twice = n - new Set(typedNames().map((name) => name.toLowerCase())).size;
  $("count").textContent = n ? `${n} participant${n === 1 ? "" : "s"}${twice ? `, ${twice} listed twice` : ""}` : "";
  if (signup) saveSignup();
}

function fillFromColumn(index) {
  $("names").value = cleanNames(csvRows.slice(1).map((row) => row[index])).join("\n");
  showFields();
}

async function importCsv(file) {
  csvRows = parseCsv(decodeText(new Uint8Array(await file.arrayBuffer())));
  if (csvRows.length < 2) throw new Error("This CSV file needs a heading row and at least one name.");
  const found = nameColumn(csvRows[0]);
  $("column").replaceChildren(...csvRows[0].map((heading, i) => el("option", { value: i }, heading || `Column ${i + 1}`)));
  $("column").value = Math.max(found, 0);
  $("column").hidden = csvRows[0].length < 2;
  fillFromColumn(Math.max(found, 0));
}

function addNames(names) {
  const box = $("names");
  const { selectionStart, selectionEnd } = box; // the host may be typing in there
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
  if (!title) {
    $("name").focus();
    return showError("Give the raffle a name first. It's shown on the phones.");
  }
  $("open-signup").disabled = true;
  try {
    const key = toHex(crypto.getRandomValues(new Uint8Array(32)));
    await openSignup(key);
    signup = { key, title, seen: [], names: "" };
    saveSignup();
    await showSignup();
  } catch {
    showError("Signup can't be reached. Type the names instead.");
  }
  $("open-signup").disabled = false;
}

async function showSignup() {
  $("open-signup").hidden = !!signup || !signupAvailable();
  $("signup").hidden = !signup;
  $("csv-row").hidden = !!signup; // a CSV replaces the list, and with it the signups
  const run = ++polling;
  if (!signup) return;
  const room = toHex(await sha256(signup.key));
  const link = new URL(`signup.html#${room}/${encodeURIComponent(signup.title)}`, location.href).href;
  $("signup-qr").href = link;
  $("signup-qr").replaceChildren(qrSvg(link));
  $("signup-status").textContent = "Waiting for names…";
  while (run === polling) {
    try {
      const list = await listSignups(signup.key);
      if (run !== polling) return;
      takeIn(list);
      $("signup-status").textContent = `${list.length} signed up`;
    } catch {
      if (run === polling) $("signup-status").textContent = "Connection lost, trying again. You can type names below.";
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
    deleteSignup(key).catch(() => {}); // the names are here now; leftovers go after 2 days
  } catch {
    if (!confirm("Signup can't be reached, so the last few names may be missing. Go on with the names in the list?")) return false;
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
    showError(e);
  }
  busy = false;
  $("draw").disabled = !box;
}

async function startRaffle() {
  showError(null);
  if (!(await endSignup())) return;
  const name = $("name").value.trim();
  const raffle =
    mode() === "winners"
      ? { name, mode: "winners", names: typedNames() }
      : { name, mode: "prize-bag", prizes: parsePrizes($("prizes").value), blanks: Number($("blanks").value) };
  const problem = problemWith(raffle);
  if (problem) return showError(problem);
  const places = raffle.mode === "winners" ? Number($("places").value) : null;
  if (places > raffle.names?.length) return showError(`There are only ${raffle.names.length} participants.`);
  game = { raffle, places, draws: [] };
  save();
  await render();
}

// ------------------------------------------------------------------------------------------- drawing
const save = () => localStorage.setItem(STORE, JSON.stringify(game));
const check = (draws = game.draws) => replay(game.raffle, draws, expected, verifyMessage);

async function drawOnce() {
  const { raffle } = game;
  const before = await check();
  const [total, remaining] = [before.total, before.left.length];
  const request = { mode: raffle.mode, name: raffle.name, total, remaining };
  const reply = await box.draw({ ...request, hash: await sha256(listBytes(raffle)), prev: before.prev && fromHex(before.prev) });

  // Believe nothing: the text must be the one we expect, and replay() checks who signed it.
  const fields = parseText(reply.message);
  const random = fields?.random ?? "";
  const draw = Number(fields?.draw);
  const good = /^[0-9a-f]{64}$/.test(random) && Number.isInteger(draw) && draw > 0 && draw <= 0xffffffff;
  const want = good && drawText({ ...request, hash: before.hash, prev: before.prev ?? "none", draw, random, pick: pickOf(random, remaining) });
  if (!good || reply.message !== want) throw new Error("The Dabao's reply doesn't match this raffle. Nothing was saved.");
  const draws = [...game.draws, { draw, random, signature: `0x${toHex(reply.signature)}` }];
  if (!(await check(draws)).ok) throw new Error("The signature isn't by this Dabao. Nothing was saved.");
  game.draws = draws;
  save();
}

async function onDraw() {
  if (busy || !box) return;
  busy = true;
  $("draw").disabled = $("reset").disabled = true;
  showError(null);
  try {
    const { left } = await check();
    await drawOnce();
    $("qr-box").hidden = $("signed").hidden = true;
    const items = listItems(game.raffle);
    await roll(left.map((position) => items[position - 1]));
  } catch (e) {
    showError(e);
  }
  busy = false;
  $("reset").disabled = false;
  $("draw").disabled = !box;
  await render();
}

/** Names flicker past, for suspense only: the winner is already drawn and signed. */
async function roll(names) {
  if (calm) return;
  $("label").textContent = "Drawing…";
  const step = Math.max(1, Math.floor(names.length / 18));
  for (let i = 0, delay = 40; i < 18; i++, delay *= 1.12) {
    $("winner").textContent = names[(i * step) % names.length];
    await wait(delay);
  }
}

// ------------------------------------------------------------------------------------------- the page
async function verifyLink(state) {
  const base = new URL("verify.html", location.href).href.split("#")[0];
  return `${base}#${await encodeLink(game.raffle, game.draws, state)}`;
}

function qrSvg(text) {
  const code = window.qrcode(0, "L"); // 0: as small as possible
  code.addData(text, "Byte");
  code.make();
  const size = code.getModuleCount();
  let path = "";
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (code.isDark(y, x)) path += `M${x} ${y}h1v1h-1z`;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `-4 -4 ${size + 8} ${size + 8}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  const dark = document.createElementNS("http://www.w3.org/2000/svg", "path");
  dark.setAttribute("d", path);
  svg.append(dark);
  return svg;
}

async function render() {
  $("setup").hidden = !!game;
  $("intro").hidden = !!game;
  $("live").hidden = !game;
  if (!game) return showFields();

  const { raffle, places, draws } = game;
  const bag = raffle.mode === "prize-bag";
  const state = await check();
  const { results } = state;
  const last = results.at(-1);
  const done = state.done || (!bag && draws.length >= places);
  $("live-name").textContent = raffle.name;
  $("progress").textContent = bag
    ? `${state.left.length - raffle.blanks} of ${state.total - raffle.blanks} prizes left`
    : `${raffle.names.length} participants · ${draws.length} of ${places} drawn`;
  $("label").textContent = !last ? "" : bag ? `Draw ${results.length}` : places === 1 ? "Winner" : `Winner ${results.length}`;
  $("winner").textContent = !last ? "Ready to draw" : bag && last.item === BLANK ? "Blank, not this time" : last.item;
  $("signed").hidden = !last;
  $("signed").textContent = state.ok ? `✓ signed by Dabao ${shortAddress(expected)}` : "✗ The saved draws don't verify";
  $("signed").className = state.ok ? "ok" : "bad";
  $("draw").hidden = done;
  $("draw").textContent = bag ? "Draw a prize" : places === 1 ? "Draw the winner" : `Draw winner ${draws.length + 1}`;
  $("list").replaceChildren(...results.map((r) => el("li", {}, r.item ?? "?")));
  $("list").hidden = bag || results.length < 2;
  $("prize-list").replaceChildren(...(bag ? prizeLines(raffle, results) : []));

  $("qr-box").hidden = $("copy").hidden = !last || !state.ok;
  $("save").hidden = true;
  if (!last || !state.ok) return;
  const link = await verifyLink(state);
  const fits = link.length <= MAX_QR;
  $("copy").onclick = async () => {
    await navigator.clipboard.writeText(link);
    $("copy").textContent = "Copied";
    setTimeout(() => ($("copy").textContent = "Copy verify link"), 1500);
  };
  $("save").hidden = bag;
  $("qr").href = link;
  $("qr-box").classList.toggle("large", link.length > 700); // more draws, finer code: keep it scannable
  $("qr").replaceChildren(...(fits ? [qrSvg(link)] : []));
  $("qr-text").textContent = fits ? "Scan to verify" : "Too many draws for a QR code. Share the link instead.";
}

function saveList() {
  const url = URL.createObjectURL(new Blob([listBytes(game.raffle)], { type: "application/json" }));
  el("a", { href: url, download: "participants.json" }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function newRaffle() {
  if (game?.draws.length && !confirm("Start a new raffle? Copy the verify link first if you still need this one.")) return;
  game = null;
  $("names").value = ""; // the next raffle starts with an empty list
  localStorage.removeItem(STORE);
  showError(null);
  render();
}

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE));
    if (saved && !problemWith(saved.raffle) && Array.isArray(saved.draws)) game = saved;
  } catch {
    // unreadable: start fresh
  }
  try {
    const draft = JSON.parse(localStorage.getItem(DRAFT));
    if (draft && !game) {
      [$("name").value, $("names").value] = [draft.title, draft.names];
      signup = draft;
    }
  } catch {
    // same here
  }
}

async function main() {
  $("setup").addEventListener("submit", start);
  $("setup").addEventListener("input", showFields);
  $("csv").addEventListener("change", () => {
    showError(null);
    const [file] = $("csv").files;
    if (file) importCsv(file).catch(showError);
    $("csv").value = ""; // so the same file can be chosen again
  });
  $("add").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault(); // don't start the raffle
    addNames(cleanNames([$("add").value]));
    $("add").value = "";
  });
  $("open-signup").addEventListener("click", beginSignup);
  $("close-signup").addEventListener("click", endSignup);
  $("column").addEventListener("change", () => fillFromColumn(Number($("column").value)));
  $("draw").addEventListener("click", onDraw);
  $("reset").addEventListener("click", newRaffle);
  $("save").addEventListener("click", saveList);
  $("connect").addEventListener("click", async () => {
    showError(null);
    try {
      await useBox(await Dabao.choose());
    } catch (e) {
      showError(e);
    }
  });

  expected = await boxAddress();
  load();
  await render();
  showSignup();
  if (!supported()) return showBox("To draw, open this page in Chrome or Edge on a computer. Verifying works in any browser.");
  navigator.hid.addEventListener("connect", async () => !box && !busy && useBox(await Dabao.remembered()));
  navigator.hid.addEventListener("disconnect", ({ device }) => {
    if (!box?.is(device)) return;
    box = null;
    showBox("Dabao unplugged", "bad");
  });
  await useBox(await Dabao.remembered());
}

main().catch(showError);
