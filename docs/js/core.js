// The raffle rules: list hash, signed text, verify links, checking. No DOM here, so node can test it.
//
// A raffle is {name, mode: "winners", names: [...]} or
//             {name, mode: "prize-bag", prizes: [{name, amount}], blanks}.
// A draw is   {draw, random, signature}: everything else in the signed text follows from the list and
// the draws before it. So checking means rebuilding the text and asking who signed it: if anything was
// changed, the signer is no longer the Dabao.

export const BLANK = "Blank";
export const MAX_ENTRIES = 100_000;
const HEADER = "Dabao Raffle Box v1";
const FIELDS = ["mode", "raffle", "list-sha256", "total", "remaining", "prev", "draw", "random", "pick"];
const LINK_VERSION = 2;
const DRAW_BYTES = 4 + 32 + 65; // draw number, random, signature
const utf8 = new TextEncoder();

export const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
export const fromHex = (hex) => Uint8Array.from(hex.replace(/^0x/, "").match(/../g) ?? [], (h) => parseInt(h, 16));
export const sameAddress = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export async function sha256(data) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", typeof data === "string" ? utf8.encode(data) : data));
}

// ------------------------------------------------------------------------------------------- the list
/** The list as the exact bytes whose SHA-256 is signed: JSON with sorted keys and no spaces. */
export function listBytes(raffle) {
  const doc =
    raffle.mode === "winners"
      ? { entries: raffle.names.map((name, i) => ({ id: i + 1, name })), mode: "winners" }
      : { blanks: raffle.blanks, prizes: raffle.prizes.map(({ amount, name }) => ({ amount, name })) };
  return utf8.encode(JSON.stringify(doc));
}

/** Everything that can be drawn, in order: the names, or each prize `amount` times and then the blanks. */
export function listItems(raffle) {
  if (raffle.mode === "winners") return raffle.names;
  return [...raffle.prizes.flatMap((p) => Array(p.amount).fill(p.name)), ...Array(raffle.blanks).fill(BLANK)];
}

/** Why this raffle can't be drawn, or null. The name rules are the firmware's. */
export function problemWith(raffle) {
  const { name } = raffle;
  if (typeof name !== "string" || !name || [...name].length > 64 || name.trim() !== name || /[\p{Cc}\u2028\u2029]/u.test(name)) {
    return "The raffle needs a name of 1 to 64 characters.";
  }
  const text = (s) => typeof s === "string" && s !== "";
  const whole = (n, min) => Number.isInteger(n) && n >= min && n <= MAX_ENTRIES;
  if (raffle.mode === "winners") {
    if (!Array.isArray(raffle.names) || !raffle.names.length || !raffle.names.every(text)) return "Add at least one participant.";
    if (raffle.names.length > MAX_ENTRIES) return `At most ${MAX_ENTRIES} participants.`;
    return null;
  }
  if (raffle.mode !== "prize-bag") return "Unknown kind of raffle.";
  if (!Array.isArray(raffle.prizes) || !raffle.prizes.length) return "Add at least one prize.";
  if (!raffle.prizes.every((p) => text(p?.name) && p.name !== BLANK && whole(p.amount, 1))) return "Every prize needs a name and an amount.";
  if (!whole(raffle.blanks, 0)) return "The number of blanks must be 0 or more.";
  const total = raffle.prizes.reduce((sum, p) => sum + p.amount, raffle.blanks);
  return total > MAX_ENTRIES ? `At most ${MAX_ENTRIES} items in the bag.` : null;
}

// ------------------------------------------------------------------------------------------- the signed text
/** The text the Dabao signs (raffle-app/src/raffle.rs composes the same one). */
export function drawText({ mode, name, hash, total, remaining, prev, draw, random, pick }) {
  const values = [mode, name, hash, total, remaining, prev, draw, random, pick];
  return [HEADER, ...FIELDS.map((field, i) => `${field}: ${values[i]}`)].join("\n");
}

/** {field: value} of a signed text, or null if it isn't one. */
export function parseText(text) {
  const lines = String(text).split("\n");
  if (lines[0] !== HEADER || lines.length !== FIELDS.length + 1) return null;
  const out = {};
  for (const [i, field] of FIELDS.entries()) {
    if (!lines[i + 1].startsWith(`${field}: `)) return null;
    out[field] = lines[i + 1].slice(field.length + 2);
  }
  return out;
}

export const pickOf = (random, remaining) => Number(BigInt(`0x${random}`) % BigInt(remaining)) + 1;

/**
 * Walk through the draws and check each one.
 *   raffle: as above, or {name, mode, hash, total} when the list itself isn't at hand
 *   verifyMessage(text, signature) -> address of the signer (ethers.verifyMessage)
 * Returns {hash, total, results, ok, prev, left, done, gap}:
 *   results  [{draw, pick, remaining, random, signature, text, signer, ok, position, item}]: position is
 *            the place in the full list, item the name there (null without the list)
 *   prev     hash of the last text, for the next draw; left: positions still in, in order
 *   gap      true if the draw numbers skip one: the Dabao made a draw that isn't shown here
 */
export async function replay(raffle, draws, boxAddress, verifyMessage) {
  const items = raffle.hash ? null : listItems(raffle);
  const hash = raffle.hash ?? toHex(await sha256(listBytes(raffle)));
  const total = raffle.hash ? raffle.total : items.length;
  const left = Array.from({ length: total }, (_, i) => i + 1);
  const prizesLeft = () => (raffle.mode === "prize-bag" ? left.length - raffle.blanks : left.length);
  const results = [];
  let prev = null;
  let gap = false;
  for (const { draw, random, signature } of draws) {
    const remaining = left.length;
    const last = results.at(-1)?.draw ?? null;
    if (prizesLeft() < 1 || (last !== null && draw <= last)) {
      results.push({ draw, random, signature, remaining, ok: false, text: "", signer: null, pick: null, position: null, item: null });
      break; // nothing after this can be right
    }
    gap ||= last !== null && draw !== last + 1;
    const pick = pickOf(random, remaining);
    const position = left[pick - 1];
    const text = drawText({ mode: raffle.mode, name: raffle.name, hash, total, remaining, prev: prev ?? "none", draw, random, pick });
    let signer = null;
    try {
      signer = verifyMessage(text, signature);
    } catch {
      // malformed signature
    }
    const item = items?.[position - 1] ?? null;
    if (!(raffle.mode === "prize-bag" && item === BLANK)) left.splice(pick - 1, 1); // a blank goes back in
    results.push({ draw, random, signature, remaining, pick, position, item, text, signer, ok: sameAddress(signer, boxAddress) });
    prev = toHex(await sha256(text));
  }
  return { hash, total, results, ok: results.length > 0 && results.every((r) => r.ok), prev, left, done: prizesLeft() < 1, gap };
}

/** For a prize bag: [{name, amount, picked}], from the draws replay() checked. */
export function prizeSummary(raffle, results) {
  return raffle.prizes.map(({ name, amount }) => ({ name, amount, picked: results.filter((r) => r.item === name).length }));
}

// ------------------------------------------------------------------------------------------- verify links
// DATA = base64url( version (1) | flags (1) | length of meta (3) | meta | draws (101 bytes each) )
// meta is JSON, deflated if flags & 1. Short keys keep the QR code small.
async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

/**
 * Everything needed to check the draws, as text for a link. Participants stay private: of their list,
 * only its hash, its length and the winners' names go in. `state` is what replay() returned.
 * `signer` is the address of the Dabao that signed. It has to be in the link: a changed text still yields
 * some address, so without knowing which one to expect, a changed draw would look like another Dabao's.
 */
export async function encodeLink(raffle, draws, state, signer) {
  let meta;
  if (raffle.mode === "winners") meta = { n: raffle.name, h: state.hash, t: state.total, w: state.results.map((r) => r.item) };
  else meta = { n: raffle.name, p: raffle.prizes.map((p) => [p.name, p.amount]), b: raffle.blanks };
  if (signer) meta.a = signer.slice(2).toLowerCase();
  let body = utf8.encode(JSON.stringify(meta));
  let flags = 0;
  const deflated = await pipe(body, new CompressionStream("deflate-raw"));
  if (deflated.length < body.length) [body, flags] = [deflated, 1];
  const out = new Uint8Array(5 + body.length + draws.length * DRAW_BYTES);
  out.set([LINK_VERSION, flags, body.length >> 16, (body.length >> 8) & 255, body.length & 255]);
  out.set(body, 5);
  draws.forEach(({ draw, random, signature }, i) => {
    const at = 5 + body.length + i * DRAW_BYTES;
    new DataView(out.buffer).setUint32(at, draw);
    out.set(fromHex(random), at + 4);
    out.set(fromHex(signature), at + 36);
  });
  let binary = "";
  for (const byte of out) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** The other way round: {raffle, draws, claimed, signer}. Throws if the link is damaged.
 * signer: the address the draws should be signed by; null in links from before 15 December 2026.
 * claimed: the winners' names in the link. The Dabao signs positions, so only the list confirms names. */
export async function decodeLink(data) {
  const binary = atob(data.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  if (bytes[0] !== LINK_VERSION) throw new Error("unknown link version");
  const length = (bytes[2] << 16) | (bytes[3] << 8) | bytes[4];
  let body = bytes.slice(5, 5 + length);
  if (bytes[1] & 1) body = await pipe(body, new DecompressionStream("deflate-raw"));
  const meta = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));

  const rest = bytes.slice(5 + length);
  if (body.length === 0 || rest.length === 0 || rest.length % DRAW_BYTES) throw new Error("link cut short");
  const draws = [];
  for (let at = 0; at < rest.length; at += DRAW_BYTES) {
    draws.push({
      draw: new DataView(rest.buffer).getUint32(at),
      random: toHex(rest.slice(at + 4, at + 36)),
      signature: `0x${toHex(rest.slice(at + 36, at + DRAW_BYTES))}`,
    });
  }

  if (meta.a !== undefined && !/^[0-9a-f]{40}$/.test(meta.a)) throw new Error("bad address in link");
  const signer = meta.a ? `0x${meta.a}` : null;

  if (meta.h !== undefined) {
    const good = /^[0-9a-f]{64}$/.test(meta.h) && Number.isInteger(meta.t) && meta.t >= 1 && meta.t <= MAX_ENTRIES;
    const claimed = Array.isArray(meta.w) && meta.w.length === draws.length ? meta.w.map(String) : null;
    if (!good || !claimed || problemWith({ name: meta.n, mode: "winners", names: ["x"] })) throw new Error("bad raffle in link");
    return { raffle: { name: meta.n, mode: "winners", hash: meta.h, total: meta.t }, draws, claimed, signer };
  }
  const raffle = { name: meta.n, mode: "prize-bag", prizes: (meta.p ?? []).map(([name, amount]) => ({ name, amount })), blanks: meta.b };
  const problem = problemWith(raffle);
  if (problem) throw new Error(problem);
  return { raffle, draws, claimed: null, signer };
}

/** The names in a list file saved by the draw page, if its SHA-256 is `hash`; else null. */
export async function namesFromFile(bytes, hash) {
  if (toHex(await sha256(bytes)) !== hash) return null;
  return JSON.parse(new TextDecoder().decode(bytes)).entries.map((e) => e.name);
}
