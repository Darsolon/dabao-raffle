// The draw page: set up a raffle, let the Dabao draw, show the QR code. The random number and the
// signature come from the Dabao; this page only asks for them and checks the reply.
import { BLANK, drawText, encodeLink, fromHex, listBytes, listItems, parseText, pickOf, problemWith, replay, sha256, toHex } from "./core.js";
import { cleanNames, decodeText, nameColumn, parseCsv } from "./csv.js";
import { Dabao, supported } from "./dabao.js";
import { $, boxAddress, el, shortAddress, verifyMessage } from "./dom.js";

const STORE = "dabao-raffle"; // the raffle in progress survives a reload
const MAX_QR = 2900; // longest link a QR code can hold, about
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;

let expected = null; // the address draws must be signed by
let box = null; // the connected Dabao
let game = null; // {raffle, places, draws}
let busy = false;
let csvRows = null;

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
  $("count").textContent = n ? `${n} participant${n === 1 ? "" : "s"}` : "";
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

function parsePrizes(text) {
  return cleanNames(text.split("\n")).map((line) => {
    const [, amount, name] = /^(?:(\d+)\s*[x×]?\s+)?(.+)$/i.exec(line);
    return { name, amount: Number(amount ?? 1) };
  });
}

function start(event) {
  event.preventDefault();
  showError(null);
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
  render();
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
    ? `${state.left.length - raffle.blanks} prizes and ${raffle.blanks} blanks in the bag`
    : `${raffle.names.length} participants · ${draws.length} of ${places} drawn`;
  $("label").textContent = !last ? "" : bag ? `Draw ${results.length}` : places === 1 ? "Winner" : `Winner ${results.length}`;
  $("winner").textContent = !last ? "Ready to draw" : bag && last.item === BLANK ? "Blank, not this time" : last.item;
  $("signed").hidden = !last;
  $("signed").textContent = state.ok ? `✓ signed by Dabao ${shortAddress(expected)}` : "✗ The saved draws don't verify";
  $("signed").className = state.ok ? "ok" : "bad";
  $("draw").hidden = done;
  $("draw").textContent = bag ? "Draw a prize" : places === 1 ? "Draw the winner" : `Draw winner ${draws.length + 1}`;
  $("list").replaceChildren(...results.map((r) => el("li", {}, r.item ?? "?")));
  $("list").hidden = results.length < 2;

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
