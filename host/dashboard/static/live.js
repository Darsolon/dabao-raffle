// The projector screen. One round: press -> the server asks the box -> spin -> reveal.
//
// Who presses what? Normally the button on this screen (or the space bar, or a presenter's "next"
// key) starts a draw. With `server.py --box-button` the box has a button of its own: then each round
// starts by itself, and the box only answers once somebody pressed it.
import { el, post } from "./common.js";

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
let state = JSON.parse($("state").textContent);
const bag = state.mode === "prize-bag";
let boxButton = state.boxButton;
let busy = false;

const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th")}`;
const nextPlace = () => state.places - state.draws.length;
const invitation = () => (bag ? "Press the button!" : `Press the button for ${ordinal(nextPlace())} place`);

// ------------------------------------------------------------------------------------------- what's on screen
function showWaiting() {
  $("stage").replaceChildren(el("div", "emoji idle", bag ? "🎒" : "🏆"), el("div", "big", invitation()));
}

function showResult(d, animate) {
  const label = bag ? `Pull ${d.n}` : `${ordinal(d.place)} place`;
  const qr = new Image();
  qr.src = d.qr;
  qr.alt = "QR code to verify this draw";
  const link = el("a", "qr", qr, el("span", "", "Scan to verify"));
  link.href = d.url;
  link.target = "_blank";
  link.rel = "noopener";
  const text = el(
    "div",
    "result-text",
    el("div", "label", label),
    el("div", `emoji${d.blank && animate ? " wobble" : ""}`, d.blank ? "🙈" : bag ? "🎁" : ["🥇", "🥈", "🥉"][d.place - 1] ?? "🎉"),
    el("div", `big${d.blank ? " muted" : " gold"}${animate ? " land" : ""}${d.name.length > 18 ? " long" : ""}`, d.name),
    el("div", "muted", d.blank ? "Not this time! The blank goes back into the bag." : bag ? "Congratulations!" : `Ticket #${d.ticket}`),
  );
  $("stage").replaceChildren(el("div", "result", text, link));
  if (d.blank && animate && !reduceMotion) $("stage").append(bubbles());
}

function bubbles() {
  return el("div", "bubbles", ...[12, 25, 38, 50, 63, 76, 88].map((left, i) => {
    const b = el("span");
    b.style.left = `${left}%`;
    b.style.animationDelay = `${i * 0.15}s`;
    return b;
  }));
}

function showSide() {
  if (bag) {
    const left = state.prizes.reduce((sum, p) => sum + p.left, 0);
    const prizes = state.prizes.map((p) => el("li", p.left ? "" : "gone", el("span", "grow", p.name), el("strong", "", `${p.left}`)));
    $("side").replaceChildren(
      el("h2", "", `${left} prize${left === 1 ? "" : "s"} left`),
      el("ul", "counts", ...prizes, el("li", "blank", el("span", "grow", "Blanks"), el("strong", "", `${state.blanks}`))),
    );
  } else {
    const places = Array.from({ length: state.places }, (_, i) => {
      const d = state.draws.find((x) => x.place === i + 1);
      return el("li", d ? "" : "blank", el("strong", "place", `${i + 1}.`), el("span", "grow", d ? d.name : "· · ·"));
    });
    $("side").replaceChildren(el("h2", "", `${state.total} tickets`), el("ul", "counts", ...places));
  }
}

/** Below the stage: what to do next. */
function showPrompt(error) {
  const children = [];
  if (error) children.push(el("p", "error", error.message));
  if (state.done) {
    const link = el("a", "button", bag ? "No prizes left! See the results →" : "Show the podium →");
    link.href = `/raffle/${state.slug}/results`;
    children.push(link);
  } else if (boxButton && !error) {
    children.push(el("p", "press-box", state.draws.length ? invitation() : "The box is ready"));
  } else {
    const button = el("button", "press", error ? "Try again" : state.draws.length ? invitation() : "Draw");
    button.addEventListener("click", press);
    children.push(button);
  }
  $("prompt").replaceChildren(...children);
}

// ------------------------------------------------------------------------------------------- one round
async function press() {
  if (busy || state.done) return;
  busy = true;
  const asked = performance.now();
  const reel = state.reel; // who or what could come up now
  const from = state.draws.length;
  const answer = post(`/raffle/${state.slug}/draw`, { seen: from });
  answer.catch(() => {}); // handled at `await answer` below
  let error = null;
  try {
    if (!boxButton) {
      $("prompt").replaceChildren();
      await spin(reel, from, answer);
    }
    const next = await answer;
    const waited = performance.now() - asked;
    if (boxButton) {
      $("prompt").replaceChildren();
      await spin(reel, from);
    }
    state = next;
    const d = state.draws[from];
    showResult(d, true);
    showSide();
    // the box's LED: green or red. Only for show, so the raffle goes on without it (older firmware).
    if (bag) post(`/raffle/${state.slug}/show`, { n: d.n }).catch((e) => console.warn("LED:", e.message));
    if (d.blank) playBlank();
    else {
      playCrash();
      celebrate(d.place === 1);
    }
    await sleep(1500); // so a double press doesn't skip the result
    if (boxButton && waited < 500) {
      boxButton = false; // nobody is that fast: without this the bag would empty itself
      error = new Error("The box answered without a button press, so its firmware doesn't wait for one. Use the button here.");
    }
  } catch (e) {
    error = e;
    if (from) showResult(state.draws[from - 1], false);
    else showWaiting();
  }
  busy = false;
  showPrompt(error);
  if (boxButton && !error) press(); // straight on to the next round
}

/** Names flicker past, slowing down. Goes on until the box has answered. */
async function spin(names, index, answer = null) {
  const seconds = reduceMotion ? 0 : bag ? 1.8 : 3.2;
  const big = el("div", "big rolling", "…");
  const label = bag ? "Reaching into the bag…" : `And ${ordinal(state.places - index)} place goes to…`;
  $("stage").replaceChildren(el("div", "label", label), el("div", "emoji shake", bag ? "🎒" : "🥁"), big);
  playDrumRoll(seconds);
  let answered = !answer;
  answer?.then(() => (answered = true), () => (answered = true));
  const start = performance.now();
  let delay = 45;
  while (performance.now() - start < seconds * 1000 || !answered) {
    const name = names[Math.floor(Math.random() * names.length)];
    big.textContent = name;
    big.classList.toggle("long", name.length > 18);
    await sleep(delay);
    delay = Math.min(delay * 1.08, 350);
  }
}

// ------------------------------------------------------------------------------------------- effects
function celebrate(grand) {
  if (reduceMotion) return;
  const burst = (x, count) => window.confetti({ particleCount: count, spread: 80, startVelocity: 55, origin: { x, y: 0.7 } });
  burst(0.2, 120);
  burst(0.8, 120);
  if (grand) for (let i = 1; i <= 5; i++) setTimeout(() => burst(Math.random(), 100), i * 350);
}

// Sounds are made with the Web Audio API. Browsers only allow sound after a click, so it starts off.
let audio = null;
let noise = null;
$("sound").addEventListener("click", (event) => {
  event.currentTarget.blur(); // the space bar should draw, not toggle the sound
  if (audio?.state === "running") audio.suspend();
  else {
    audio ??= new AudioContext();
    audio.resume();
    if (!noise) {
      noise = audio.createBuffer(1, audio.sampleRate, audio.sampleRate);
      const samples = noise.getChannelData(0);
      for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
    }
  }
  audio.onstatechange = () => ($("sound").textContent = audio.state === "running" ? "🔊 Sound" : "🔇 Sound");
});
const soundOn = () => audio?.state === "running";

function hit(time, volume, length, frequency) {
  const source = audio.createBufferSource();
  const filter = audio.createBiquadFilter();
  const gain = audio.createGain();
  source.buffer = noise;
  filter.type = "bandpass";
  filter.frequency.value = frequency;
  gain.gain.setValueAtTime(volume, time);
  gain.gain.exponentialRampToValueAtTime(0.001, time + length);
  source.connect(filter).connect(gain).connect(audio.destination);
  source.start(time);
  source.stop(time + length);
}
function playDrumRoll(seconds) {
  if (!soundOn()) return;
  for (let t = 0; t < seconds; t += 0.045) hit(audio.currentTime + t, 0.1 + (0.3 * t) / seconds, 0.06, 1800);
}
function playCrash() {
  if (soundOn()) hit(audio.currentTime, 0.7, 1.4, 6000);
}
function playBlank() {
  if (!soundOn()) return;
  const t = audio.currentTime;
  const tone = audio.createOscillator();
  const gain = audio.createGain();
  tone.type = "triangle";
  tone.frequency.setValueAtTime(520, t);
  tone.frequency.exponentialRampToValueAtTime(180, t + 0.6);
  gain.gain.setValueAtTime(0.3, t);
  gain.gain.exponentialRampToValueAtTime(0.001, t + 0.7);
  tone.connect(gain).connect(audio.destination);
  tone.start(t);
  tone.stop(t + 0.7);
}

// ------------------------------------------------------------------------------------------- start
document.addEventListener("keydown", (event) => {
  if (![" ", "Enter", "PageDown"].includes(event.key) || event.target.closest("a, #sound")) return;
  event.preventDefault();
  if (!event.repeat && !boxButton) press();
});

showSide();
if (state.draws.length) showResult(state.draws[state.draws.length - 1], false);
else showWaiting();
showPrompt();
if (boxButton && !state.done) press();
