// verify.html#SLUG: replay a raffle's chain, show the result, and every check per draw.
// verify.html#SLUG/N/DATA: check and show draw N, which is inside the link itself (made by
// raffle.py draw), so it works before draws.json is pushed.
import { checkLinked, decodeDraw, replay } from "./core.js";
import { el, getBytes, getJSON } from "./ui.js";

const POLL_MS = 20_000; // look for new draws this often
const SLUG = /^[a-z0-9-]{1,100}$/;
const REPO = "https://github.com/Darsolon/dabao-raffle";
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const app = document.getElementById("app");
const soundButton = document.getElementById("sound");

const state = {
  slug: null,
  box: null,
  bytes: null, // entries.json, exactly as served
  chain: null, // draws.json
  result: null, // replay()
  revealed: 0, // winners shown so far
  revealing: false,
  autoReveal: false, // after the first tap, new winners are revealed as they come in
  shownPull: -1, // index of the prize-bag pull last animated
  linked: null, // {number, message, signature, entriesBytes} of a draw link
  linkedShown: false, // its winner or prize was revealed
};

// ------------------------------------------------------------------------------------------- loading
async function load() {
  let hash = location.hash.slice(1);
  try {
    hash = decodeURIComponent(hash);
  } catch {
    // leave it: the checks below turn it down
  }
  const [slug, number, data, ...rest] = hash.split("/");
  if (!SLUG.test(slug)) return fail("No raffle chosen.", "Open a raffle from the front page.");
  if (!window.ethers) return fail("Couldn't load the signature checker (ethers.js).", "Check the connection and reload.");
  state.slug = slug;
  if (number) {
    const draw = /^[1-9][0-9]*$/.test(number) && data && !rest.length ? decodeDraw(data) : null;
    if (!draw) return fail("This draw link is damaged.", "Scan the QR code again, or copy the whole link.", true);
    state.linked = { number, ...draw };
  }
  try {
    const base = `raffles/${slug}`;
    [state.box, state.bytes, state.chain] = await Promise.all([
      getJSON("box.json"),
      loadList(`${base}/entries.json`),
      // a linked draw can be checked without draws.json, all but the chain
      state.linked ? getJSON(`${base}/draws.json`).catch(() => null) : getJSON(`${base}/draws.json`),
    ]);
    state.result = await check();
  } catch (e) {
    return fail("Couldn't load this raffle.", String(e.message || e));
  }
  if (state.linked) {
    document.title = `Draw ${state.linked.number} · Dabao Raffle Box`;
    renderLinked();
    setInterval(poll, POLL_MS);
    return;
  }
  document.title = `${state.chain.raffle} · Dabao Raffle Box`;
  // opened right after a pull (QR code): earlier pulls are shown at once, the newest one is animated
  state.shownPull = Math.max(-1, state.result.results.length - (reduceMotion ? 1 : 2));
  render();
  setInterval(poll, POLL_MS);
}

/** The list: out of the link if it has one. null: not published yet (fine for a linked draw). */
async function loadList(url) {
  if (state.linked?.entriesBytes) return state.linked.entriesBytes;
  try {
    return await getBytes(url);
  } catch (e) {
    if (state.linked && e.status === 404) return null;
    throw e;
  }
}

function check() {
  // A registration raffle's list is published together with draws.json. Until that is there, the list
  // is pending, even if entries.json happens to show up first. A bag in the link needs no publishing.
  const pending = state.linked && !state.linked.entriesBytes && !state.chain;
  const input = {
    entriesBytes: pending ? null : state.bytes,
    chain: state.chain,
    boxAddress: state.box.address,
    verifyMessage: (message, signature) => window.ethers.verifyMessage(message, signature),
  };
  return state.linked ? checkLinked({ ...state.linked, ...input }) : replay(input);
}

/** New draws pushed since the page opened? Draws arrive one at a time during a live raffle. */
async function poll() {
  if (document.visibilityState !== "visible" || state.revealing) return;
  try {
    const chain = await getJSON(`raffles/${state.slug}/draws.json`);
    if (state.bytes && JSON.stringify(chain) === JSON.stringify(state.chain)) return;
    if (!state.bytes) state.bytes = await loadList(`raffles/${state.slug}/entries.json`);
    state.chain = chain;
    state.result = await check();
    if (state.linked) renderLinked();
    else render();
  } catch {
    // offline for a moment: try again next time
  }
}

function fail(title, detail, linkToRaffle = false) {
  const back = linkToRaffle ? el("a", { href: `#${state.slug}` }, "See the whole raffle") : el("a", { href: "./" }, "← All raffles");
  app.replaceChildren(el("div", { class: "card" }, el("h2", {}, title), el("p", { class: "muted" }, detail), el("p", {}, back)));
}

// ------------------------------------------------------------------------------------------- page
function render() {
  const { doc, results } = state.result;
  const bag = doc.mode === "prize-bag";
  // Draws not revealed yet stay hidden everywhere on the page, not just on the stage.
  const pendingPull = bag && results.length - 1 > state.shownPull;
  const visible = bag ? results.slice(0, state.shownPull + 1) : results.slice(0, state.revealed);
  app.replaceChildren(
    el("h1", {}, state.chain.raffle),
    el("p", {}, el("span", { class: "badge" }, bag ? "🎒 Prize bag" : "🏆 Winners"), " ", el("span", { class: "badge" }, `${doc.entries.length} entries`)),
    verdict(),
    ...(bag ? prizeBag(visible, pendingPull) : winners()),
    listCard(),
    ...checksSection(visible),
    el("p", { class: "small muted" }, `Checked at ${new Date().toLocaleTimeString()}. New draws show up here within a minute or so of being published.`),
  );
  soundButton.hidden = results.length === 0;
  if (pendingPull) pullAnimation();
  else if (!bag && state.autoReveal) revealAll();
}

function verdict() {
  const { results, allOk, listHash } = state.result;
  const failed = results.filter((r) => !r.ok).length;
  if (state.chain.list_sha256 && state.chain.list_sha256 !== listHash) {
    return el("div", { class: "verdict bad" }, "✘ The list changed after it was closed. Don't trust this raffle.");
  }
  if (!results.length) return el("div", { class: "verdict" }, "No draws yet. This page checks for new ones every 20 seconds.");
  if (allOk) {
    return el("div", { class: "verdict ok" }, `✔ ${results.length === 1 ? "The draw checks" : `All ${results.length} draws check`} out: signed by the box, chained, and picked from the published list.`);
  }
  return el("div", { class: "verdict bad" }, `✘ ${failed} of ${results.length} draws failed a check. Don't trust them; see the details below.`);
}

const mark = (ok) => el("span", { class: `mark ${ok ? "ok" : "bad"}`, "aria-label": ok ? "passed" : "failed" }, ok ? "✓" : "✗");

/** Places are drawn from the last one up to 1st (draws.json "places", set by the dashboard). */
function winnerLabel(i) {
  const places = state.chain?.places;
  if (places > i) return `${ordinal(places - i)} place`;
  return state.chain ? `Winner ${i + 1}` : "Winner"; // before the push, the place isn't known here
}

const waitingMark = () => el("span", { class: "mark wait", "aria-label": "waiting" }, "…");

// ------------------------------------------------------------------------------------------- one draw, from its link
function renderLinked() {
  const r = state.result;
  const { number, message, signature } = state.linked;
  const bag = r.mode === "prize-bag";
  const stage = el("div", { class: "stage", id: "stage" });
  const reveal = r.entry && !state.linkedShown;
  app.replaceChildren(
    el("h1", {}, r.fields?.raffle ?? state.slug),
    el("p", {}, el("span", { class: "badge" }, bag ? "🎒 Prize bag" : "🏆 Winners"), " ", el("span", { class: "badge" }, `Draw ${number}`)),
    r.ok
      ? el("div", { class: "verdict ok" }, linkedVerdict(r))
      : el("div", { class: "verdict bad" }, "✘ This draw failed a check. Don't trust it; see below."),
    stage,
    linkedChecks(),
    el("div", { id: "linked-bag" }),
    el("p", {}, el("a", { href: `#${state.slug}` }, "See the whole raffle")),
    el(
      "details",
      {},
      el("summary", {}, "Signed text and signature"),
      el("pre", {}, message),
      el("p", { class: "small muted" }, "Signature (EIP-191):"),
      el("p", { class: "mono small" }, signature),
    ),
  );
  soundButton.hidden = !r.entry;
  if (reveal) revealLinked(stage);
  else {
    fillLinked(stage, false);
    showLinkedBag();
  }
}

/** The bag this pull came from. Not shown before the reveal: it would give the prize away. */
function showLinkedBag() {
  const r = state.result;
  if (!r.ok || !r.doc?.blanksStay) return;
  const known = !!r.chain; // which prizes were gone is only known from the earlier draws
  const left = known ? r.left.filter((e) => e.id !== r.entry.id || e.name === "Blank") : r.doc.entries;
  const prizes = r.remaining - r.doc.blanks;
  const after = r.entry?.name === "Blank" ? `still ${prizes}, the blank went back in` : `${prizes - 1}, the prize is out`;
  document.getElementById("linked-bag").replaceChildren(
    el(
      "div",
      { class: "card" },
      el("h3", {}, known ? "The bag after this pull" : "The full bag at the start"),
      prizeCounts(r.doc, left),
      el("p", { class: "small muted" }, `Prizes left before this pull: ${prizes}. After it: ${after}.`),
    ),
  );
}

function linkedVerdict(r) {
  if (!r.doc) return "✔ Signed by the box, and the pick is right. The list check is pending publication.";
  return `✔ This draw checks out: signed by the box and picked from ${state.linked.entriesBytes ? "this bag" : "the published list"}.`;
}

function fillLinked(stage, animate) {
  const r = state.result;
  const { number } = state.linked;
  if (!r.ok) {
    stage.replaceChildren(el("div", { class: "emoji" }, "⚠️"), el("div", { class: "big" }, "Not a valid draw"));
  } else if (!r.entry) {
    stage.replaceChildren(
      el("div", { class: "label" }, `Draw ${number}`),
      r.isPrize ? el("div", { class: "emoji" }, "🎁") : "",
      el("div", { class: "big" }, r.isPrize ? "A prize!" : `Pick ${r.pick} of ${r.remaining}`),
      el("div", { class: "muted" }, `The ${r.mode === "prize-bag" ? "prize" : "name"} shows up here once ${r.doc ? "the earlier draws are" : "the raffle is"} published.`),
    );
  } else if (r.mode === "prize-bag") {
    fillPull(stage, { entry: r.entry, draw: number, ok: true }, null, animate);
  } else {
    stage.replaceChildren(
      el("div", { class: "label" }, winnerLabel(r.total - r.remaining)),
      el("div", { class: "big landed" }, r.entry.name),
    );
  }
}

async function revealLinked(stage) {
  const r = state.result;
  const blank = r.mode === "prize-bag" && r.entry.name === "Blank";
  state.revealing = true; // no polling meanwhile
  if (r.mode === "prize-bag") {
    await wobble(stage);
    fillLinked(stage, true);
    if (blank) playBlank();
    else playCrash();
  } else {
    await drumRoll(stage, r.left.map((e) => e.name), r.entry.name, winnerLabel(r.total - r.remaining));
  }
  state.revealing = false;
  state.linkedShown = true;
  showLinkedBag();
  if (!blank) celebrate();
}

function linkedChecks() {
  const r = state.result;
  const c = r.checks;
  const rows = [
    [c.signature, r.signer ? `Signed by the box${c.signature ? "" : `: no, by ${r.signer}`}` : "Signature is invalid"],
    ...(r.doc ? [[c.list, `Quotes the SHA-256 of ${state.linked.entriesBytes ? "the bag in this link" : "the published list"}`]] : []),
    [c.total, `total = ${r.total}${r.doc?.blanksStay ? ` in the full bag, ${r.doc.blanks} of them blanks` : r.mode === "prize-bag" ? " items in the full bag" : " entries"}`],
    [c.pick, r.pick === null ? "pick = random mod remaining + 1" : `pick = random mod ${r.remaining} + 1 = ${r.pick}, the ${ordinal(r.pick)} entry still left`],
    [c.format, `Signed text is a v1 draw of this raffle, number ${state.linked.number}`],
  ];
  if (r.chain) {
    rows.push(
      [r.chain.remaining, `Chain: remaining = ${r.remaining} fits the earlier draws`],
      [r.chain.prev, r.fields.prev === "none" ? "Chain: first draw, prev is none" : "Chain: prev = SHA-256 of the previous draw's signed text"],
    );
  }
  const items = rows.map(([ok, text]) => el("li", {}, mark(ok), el("span", {}, text)));
  if (!r.doc && r.ok) {
    const text = "List check: pending publication. The full list is published after the raffle; its SHA-256 must then be the one this draw quotes: ";
    items.push(el("li", { class: "waiting" }, waitingMark(), el("span", {}, text, el("span", { class: "mono" }, r.fields["list-sha256"]))));
  }
  // after another failure the chain isn't looked at, so there is nothing to wait for
  if (!r.chain && r.ok) items.push(el("li", { class: "waiting" }, waitingMark(), el("span", {}, "Chain check: pending publication of the earlier draws")));
  return el("div", { class: "card" }, el("h3", {}, "Checks, done in your browser"), el("ul", { class: "checks" }, ...items));
}

// ------------------------------------------------------------------------------------------- winners
function winners() {
  const { results } = state.result;
  const stage = el("div", { class: "stage", id: "stage" });
  if (!results.length) {
    stage.append(el("div", { class: "emoji" }, "🥁"), el("div", { class: "big" }, "Nothing drawn yet"));
  } else if (state.revealed < results.length && !state.revealing) {
    const reveal = el("button", { type: "button" }, `🥁 Reveal ${results.length - state.revealed === 1 ? "the winner" : "the winners"}`);
    const skip = el("button", { type: "button", class: "secondary" }, "Show all now");
    reveal.addEventListener("click", () => {
      unlockAudio();
      state.autoReveal = true;
      revealAll();
    });
    skip.addEventListener("click", () => {
      state.autoReveal = true;
      state.revealed = results.length;
      render();
    });
    stage.append(el("div", { class: "emoji" }, "🥁"), el("div", { class: "label" }, `${results.length} winner${results.length === 1 ? "" : "s"} drawn`), el("div", { class: "actions", style: null }, reveal, skip));
  } else if (!state.revealing) {
    const last = results[results.length - 1];
    stage.append(el("div", { class: "label" }, state.chain.places ? winnerLabel(results.length - 1) : results.length === 1 ? "Winner" : `Winner ${results.length}`), el("div", { class: "big landed" }, last.entry?.name ?? "?"));
  }
  const list = el("ol", { class: "winners", id: "winner-list" }, ...results.map((r, i) => winnerItem(r, i)));
  return [stage, results.length ? el("h2", {}, "Winners") : null, list].filter(Boolean);
}

function winnerItem(r, i) {
  const shown = i < state.revealed;
  return el(
    "li",
    { id: `winner-${i}` },
    el("span", { class: "n" }, state.chain.places > i ? ordinal(state.chain.places - i) : `${i + 1}.`),
    shown ? el("span", { class: "name" }, r.entry?.name ?? "?") : el("span", { class: "name hidden" }, "• • •"),
    shown ? mark(r.ok) : null,
  );
}

/** Reveal the hidden winners one by one: drum-roll, name, confetti. */
async function revealAll() {
  const { results, doc } = state.result;
  if (state.revealing || state.revealed >= results.length) return; // also stops render() <-> revealAll() looping
  state.revealing = true;
  const stage = document.getElementById("stage");
  while (state.revealed < results.length) {
    const r = results[state.revealed];
    const won = new Set(results.slice(0, state.revealed).map((x) => x.entry?.id));
    const candidates = doc.entries.filter((e) => !won.has(e.id)).map((e) => e.name);
    await drumRoll(stage, candidates, r.entry?.name ?? "?", winnerLabel(state.revealed));
    document.getElementById(`winner-${state.revealed}`)?.replaceWith(winnerItem(r, state.revealed++));
    if (r.ok) celebrate();
    await sleep(reduceMotion ? 0 : 1500);
  }
  state.revealing = false;
  render(); // now the checks of the revealed winners can be shown
}

/** Names flicker past, slowing down, until the real one lands. */
async function drumRoll(stage, names, winner, label) {
  const big = el("div", { class: "big rolling" }, "…");
  stage.replaceChildren(el("div", { class: "label" }, label), big);
  const seconds = reduceMotion ? 0 : 2.6;
  playDrumRoll(seconds);
  const start = performance.now();
  let delay = 50;
  while (performance.now() - start < seconds * 1000) {
    big.textContent = names[Math.floor(Math.random() * names.length)];
    await sleep(delay);
    delay *= 1.12; // slow down
  }
  big.className = "big landed";
  big.textContent = winner;
  playCrash();
}

// ------------------------------------------------------------------------------------------- prize bag
/** The prize bag, as far as `visible` pulls go; `pending`: a newer pull is about to be animated. */
function prizeBag(visible, pending) {
  const { doc } = state.result;
  const stage = el("div", { class: "stage", id: "stage" });
  if (pending) {
    fillWobble(stage);
  } else if (!visible.length) {
    stage.append(el("div", { class: "emoji" }, "🎒"), el("div", { class: "big" }, "The bag is full"), el("div", { class: "muted" }, "Nothing pulled yet."));
  } else {
    fillPull(stage, visible[visible.length - 1], visible.length, state.justPulled);
  }
  const takenIds = new Set(visible.map((r) => r.entry?.id));
  // where blanks go back into the bag, they never run out: count only the prizes
  const shown = doc.blanksStay ? doc.entries.filter((e) => e.name !== "Blank") : doc.entries;
  const left = shown.filter((e) => !takenIds.has(e.id));
  const chip = (e) =>
    el("li", { class: [takenIds.has(e.id) ? "gone" : "", e.name === "Blank" ? "blank" : ""].join(" ").trim() || null }, e.name);
  const contents = doc.blanksStay ? el("div", { class: "card" }, prizeCounts(doc, left)) : el("ul", { class: "bag" }, ...shown.map(chip));
  const what = doc.blanksStay ? " prizes" : "";
  const pulls = [...visible].reverse().map((r) =>
    el("li", {}, el("span", { class: "n" }, `${r.index + 1}.`), el("span", { class: "name" }, r.entry?.name ?? "?"), mark(r.ok)),
  );
  return [
    stage,
    el("h2", {}, left.length ? `The bag: ${left.length} of ${shown.length}${what} left` : doc.blanksStay ? "All prizes are gone" : "The bag is empty"),
    contents,
    visible.length ? el("h2", {}, "Pulls, latest first") : null,
    el("ol", { class: "winners" }, ...pulls),
  ].filter(Boolean);
}

/** One line per prize, as on the dashboard: how many of `left` there are. Blanks always stay. */
function prizeCounts(doc, left) {
  const count = (entries, name) => entries.filter((e) => e.name === name).length;
  const names = [...new Set(doc.entries.map((e) => e.name))].filter((name) => name !== "Blank");
  const line = (name, n, total) =>
    el("li", { class: n ? null : "gone" }, el("span", { class: "name" }, name), el("span", {}, el("strong", {}, String(n)), el("span", { class: "muted" }, ` of ${total}`)));
  return el(
    "ul",
    { class: "counts" },
    ...names.map((name) => line(name, count(left, name), count(doc.entries, name))),
    doc.blanks ? el("li", { class: "blank" }, el("span", { class: "name" }, "Blanks (go back in)"), el("strong", {}, String(doc.blanks))) : null,
  );
}

function fillWobble(stage) {
  stage.className = "stage blank"; // reuses the wobble
  stage.replaceChildren(el("div", { class: "label" }, "Reaching into the bag…"), el("div", { class: "emoji" }, "🎒"));
}

/** Shake the bag for a moment before a pull is shown. */
async function wobble(stage) {
  fillWobble(stage);
  playDrumRoll(1.4);
  await sleep(reduceMotion ? 0 : 1400);
}

function fillPull(stage, r, number, animate) {
  const name = r.entry?.name ?? "?";
  const blank = name === "Blank";
  stage.className = blank ? "stage blank" : "stage";
  const parts = [
    el("div", { class: "label" }, number ? `Pull ${number} · draw ${r.draw}` : `Draw ${r.draw}`),
    el("div", { class: "emoji" }, blank ? "🙈" : "🎁"),
    el("div", { class: `big${blank ? "" : " gold"}${animate && !blank ? " landed" : ""}` }, name),
    el("div", { class: "muted" }, blank ? blankText() : r.ok ? "Congratulations!" : "This pull failed a check."),
  ];
  if (blank && animate && !reduceMotion) {
    parts.push(el("div", { class: "bubbles", "aria-hidden": "true" }, ...[20, 38, 55, 70, 84].map((x, i) => bubble(x, i))));
  }
  stage.replaceChildren(...parts);
}

function blankText() {
  return state.result.doc?.blanksStay ? "Not this time! The blank goes back into the bag." : "A blank! Not this time, thanks for playing.";
}

function bubble(leftPercent, i) {
  const b = el("span");
  b.style.left = `${leftPercent}%`; // set from script: allowed by the page's CSP
  b.style.animationDelay = `${i * 0.18}s`;
  return b;
}

/** The bag wobbles for a moment, then the newest pull is shown: confetti for a prize, bubbles for a blank. */
async function pullAnimation() {
  state.revealing = true;
  await wobble(document.getElementById("stage"));
  const { results } = state.result;
  state.shownPull = results.length - 1;
  state.revealing = false;
  state.justPulled = true;
  render();
  state.justPulled = false;
  const r = results[results.length - 1];
  if (r.entry?.name === "Blank") playBlank();
  else {
    playCrash();
    if (r.ok) celebrate();
  }
}

// ------------------------------------------------------------------------------------------- the checks
function listCard() {
  const { listHash } = state.result;
  const closed = state.chain.list_sha256;
  const base = `raffles/${state.slug}`;
  return el(
    "div",
    { class: "card" },
    el("h3", {}, "The published list"),
    el("p", { class: "small muted" }, "SHA-256 of entries.json, computed in your browser:"),
    el("p", { class: "mono" }, listHash),
    el("ul", { class: "checks" }, el("li", {}, mark(closed === listHash), el("span", {}, "Same as when the list was closed"))),
    el(
      "p",
      { class: "small" },
      el("a", { href: `${base}/entries.json` }, "entries.json"),
      " · ",
      el("a", { href: `${base}/draws.json` }, "draws.json"),
      " · ",
      el("a", { href: `${REPO}/commits/main/docs/${base}/entries.json` }, "when was it published?"),
    ),
  );
}

/** The checks of the draws already revealed (the verdict at the top covers all of them). */
function checksSection(visible) {
  const { results, allOk } = state.result;
  if (!results.length) return [];
  const details = el("details", { open: !allOk }, el("summary", {}, `Check every draw (${visible.length} of ${results.length} shown)`));
  details.append(...visible.map(drawCard));
  if (visible.length < results.length) {
    details.append(el("p", { class: "small muted" }, "The others show up here once they are revealed."));
  }
  return [details];
}

function drawCard(r) {
  const f = r.checks;
  const total = state.result.doc.entries.length;
  const rows = [
    [f.signature, r.signer ? `1. Signed by the box${f.signature ? "" : `: no, by ${r.signer}`}` : "1. Signature is invalid"],
    [f.list, "2. Quotes the SHA-256 of the published list"],
    [f.counts, `3. total = ${total} entries, remaining = ${r.remaining} (${total - r.remaining} ${state.result.doc.blanksStay ? "prizes " : ""}out before)`],
    [f.prev, r.index === 0 ? "4. First draw: prev is none" : "4. prev = SHA-256 of the previous draw's signed text"],
    [f.pick, `5. pick = random mod ${r.remaining} + 1 = ${r.pick}, the ${ordinal(r.pick)} entry still left`],
    [f.format, "Signed text is a v1 draw of this raffle, draw number goes up"],
  ];
  return el(
    "div",
    { class: "card draw-card" },
    el("h3", {}, `Draw ${r.draw} · ${r.entry?.name ?? "?"}`),
    el("ul", { class: "checks" }, ...rows.map(([ok, text]) => el("li", {}, mark(ok), el("span", {}, text)))),
    el(
      "details",
      {},
      el("summary", { class: "small" }, "Signed text and signature"),
      el("pre", {}, r.record.message ?? ""),
      el("p", { class: "small muted" }, "Signature (EIP-191):"),
      el("p", { class: "mono small" }, r.record.signature ?? ""),
    ),
  );
}

function ordinal(n) {
  const v = Number(n) % 100;
  const suffix = v >= 11 && v <= 13 ? "th" : { 1: "st", 2: "nd", 3: "rd" }[v % 10] || "th";
  return `${n}${suffix}`;
}

// ------------------------------------------------------------------------------------------- effects
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let confetti = null;

function celebrate() {
  if (reduceMotion || !window.confetti) return;
  // no web worker: the page's CSP doesn't allow one
  confetti ??= window.confetti.create(null, { useWorker: false, resize: true });
  const burst = (x) => confetti({ particleCount: 90, spread: 70, startVelocity: 45, origin: { x, y: 0.7 }, disableForReducedMotion: true });
  burst(0.25);
  burst(0.75);
}

// Sound is made on the spot with the Web Audio API (no files). Browsers only allow it after a tap,
// so it starts off until the reveal button or the sound button is pressed.
let audio = null;
let noise = null;

function unlockAudio() {
  try {
    audio ??= new AudioContext();
    audio.resume();
    noise ??= makeNoise(audio);
    soundButton.textContent = "🔊 Sound";
  } catch {
    audio = null;
  }
}

soundButton.addEventListener("click", () => {
  if (audio && audio.state === "running") {
    audio.suspend();
    soundButton.textContent = "🔇 Sound";
  } else {
    unlockAudio();
  }
});

function makeNoise(ctx) {
  const buffer = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  return buffer;
}

/** One filtered noise burst: a snare hit, or a cymbal when long and high. */
function hit(time, volume, length, frequency) {
  const src = audio.createBufferSource();
  src.buffer = noise;
  const filter = audio.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = frequency;
  const gain = audio.createGain();
  gain.gain.setValueAtTime(volume, time);
  gain.gain.exponentialRampToValueAtTime(0.001, time + length);
  src.connect(filter).connect(gain).connect(audio.destination);
  src.start(time);
  src.stop(time + length);
}

const soundOn = () => audio && audio.state === "running" && noise;

function playDrumRoll(seconds) {
  if (!soundOn() || seconds <= 0) return;
  const t0 = audio.currentTime;
  for (let t = 0; t < seconds; t += 0.045) hit(t0 + t, 0.1 + 0.3 * (t / seconds), 0.06, 1800);
}

function playCrash() {
  if (!soundOn()) return;
  const t = audio.currentTime;
  hit(t, 0.6, 1.3, 6000);
  const kick = audio.createOscillator();
  const gain = audio.createGain();
  kick.frequency.setValueAtTime(140, t);
  kick.frequency.exponentialRampToValueAtTime(40, t + 0.3);
  gain.gain.setValueAtTime(0.8, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + 0.4);
  kick.connect(gain).connect(audio.destination);
  kick.start(t);
  kick.stop(t + 0.4);
}

/** A friendly "boing" going down: no winner this time. */
function playBlank() {
  if (!soundOn()) return;
  const t = audio.currentTime;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.type = "triangle";
  osc.frequency.setValueAtTime(520, t);
  osc.frequency.exponentialRampToValueAtTime(180, t + 0.6);
  gain.gain.setValueAtTime(0.3, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + 0.7);
  osc.connect(gain).connect(audio.destination);
  osc.start(t);
  osc.stop(t + 0.7);
}

window.addEventListener("hashchange", () => location.reload());
load();
