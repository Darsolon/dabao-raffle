// Replays a raffle's chain of signed draws and checks every step. No DOM here, so it can be
// tested outside a browser: the page passes in ethers.verifyMessage.
//
// Nothing in draws.json is trusted except the signed text and its signature: the pick, the
// remaining count and the chain are all re-derived from the signed text and entries.json.

export const HEADER = "Dabao Raffle Box v1";
export const FIELDS = ["mode", "raffle", "list-sha256", "total", "remaining", "prev", "draw", "random", "pick"];
export const MODES = ["winners", "prize-bag"];
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** The fields of a signed draw, or null unless it is exactly the v1 format. */
export function parseMessage(text) {
  if (typeof text !== "string") return null;
  const lines = text.split("\n");
  if (lines[0] !== HEADER || lines.length !== 1 + FIELDS.length) return null;
  const fields = {};
  for (const [i, name] of FIELDS.entries()) {
    const line = lines[i + 1];
    if (!line.startsWith(name + ": ")) return null;
    fields[name] = line.slice(name.length + 2);
  }
  return fields;
}

/** A prize bag as the exact bytes raffle.py hashes: keys sorted, no spaces, UTF-8. */
function bagBytes(bag) {
  const prizes = bag.prizes.map(({ amount, name }) => ({ amount, name }));
  return new TextEncoder().encode(JSON.stringify({ blanks: bag.blanks, prizes }));
}

/**
 * The draw inside a verify.html#SLUG/N/DATA link. DATA is base64url (no padding) of the JSON
 * {"message", "signature", "bag"}; only prize bags from the dashboard have "bag".
 * Returns {message, signature, entriesBytes}, or null if it is damaged.
 */
export function decodeDraw(data) {
  try {
    const binary = atob(data.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const { message, signature, bag } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (typeof message !== "string" || typeof signature !== "string") return null;
    return { message, signature, entriesBytes: bag ? bagBytes(bag) : null };
  } catch {
    return null;
  }
}

/** Lowercase hex SHA-256 of bytes (Uint8Array) or of a string's UTF-8 bytes. */
export async function sha256Hex(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Parse and check the bytes of entries.json. */
function readEntries(entriesBytes) {
  let doc;
  try {
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(entriesBytes));
  } catch {
    throw new Error("entries.json isn't valid JSON");
  }
  if (Array.isArray(doc?.prizes)) return expandBag(doc);
  const problem = checkEntries(doc);
  if (problem) throw new Error(problem);
  return doc;
}

/**
 * The dashboard's prize bags are {"prizes": [{"name", "amount"}], "blanks"}. The items in the bag are
 * the prizes, each `amount` times, in list order, then the blanks. A pulled prize leaves the bag; a
 * pulled blank goes back in. (In the older kind, with "entries", blanks leave the bag too.)
 */
function expandBag({ prizes, blanks }) {
  const whole = (n, min) => Number.isInteger(n) && n >= min && n <= 100_000;
  const good = prizes.length > 0 && prizes.every((p) => typeof p?.name === "string" && p.name !== "Blank" && whole(p.amount, 1));
  const total = good && whole(blanks, 0) ? prizes.reduce((sum, p) => sum + p.amount, blanks) : 0;
  if (total < 1 || total > 100_000) throw new Error("entries.json isn't a valid prize bag");
  const names = prizes.flatMap((p) => Array(p.amount).fill(p.name));
  const entries = [...names, ...Array(blanks).fill("Blank")].map((name, i) => ({ id: i + 1, name }));
  return { mode: "prize-bag", entries, blanks, blanksStay: true };
}

/** Who signed this message? null if the signature is malformed. */
function signerOf(verifyMessage, message, signature) {
  try {
    return verifyMessage(message, signature);
  } catch {
    return null;
  }
}

const sameAddress = (a, b) => !!a && a.toLowerCase() === b.toLowerCase();

/** entries.json as written by raffle.py: {"mode", "entries": [{"id": 1, "name"}, ...]}. */
function checkEntries(doc) {
  if (!doc || typeof doc !== "object" || !MODES.includes(doc.mode) || !Array.isArray(doc.entries)) {
    return "entries.json isn't a raffle list";
  }
  for (const [i, e] of doc.entries.entries()) {
    if (!e || e.id !== i + 1 || typeof e.name !== "string") return `entry ${i + 1} is malformed`;
  }
  return doc.entries.length ? null : "entries.json is empty";
}

/**
 * Replay a raffle.
 *   entriesBytes: the exact bytes of entries.json (Uint8Array)
 *   chain: draws.json ({raffle, list_sha256, draws: [{message, signature, entry, ...}]})
 *   boxAddress: the box's address from box.json
 *   verifyMessage(message, signature) -> signer address (ethers.verifyMessage)
 * Returns {doc, listHash, results: [...], allOk, left}. Each result has the draw's checks:
 *   format    the text is a v1 draw for this raffle and mode, its draw number goes up
 *   signature (1) the signature is valid and made by the box
 *   list      (2) list-sha256 is the SHA-256 of entries.json's bytes
 *   counts    (3) total is the list's length, remaining is what earlier picks left
 *   prev      (4) prev is the SHA-256 of the previous signed text ("none" for the first)
 *   pick      (5) pick = random mod remaining + 1, and it names the entry draws.json says
 */
export async function replay({ entriesBytes, chain, boxAddress, verifyMessage }) {
  const listHash = await sha256Hex(entriesBytes);
  const doc = readEntries(entriesBytes);
  const entries = doc.entries;
  const total = entries.length;
  const taken = new Set(); // ids drawn so far
  const results = [];
  let previousMessage = null;
  let lastDraw = 0n; // draw numbers are u64 on the box: BigInt
  for (const [i, record] of (chain.draws || []).entries()) {
    const f = parseMessage(record.message);
    const left = entries.filter((e) => !taken.has(e.id));
    const remaining = left.length;
    const checks = {};

    checks.format =
      !!f &&
      f.mode === doc.mode &&
      f.raffle === chain.raffle &&
      [f.total, f.remaining, f.draw, f.pick].every((n) => DECIMAL.test(n)) &&
      HEX64.test(f.random) &&
      BigInt(f.draw) > lastDraw;

    const signer = signerOf(verifyMessage, record.message, record.signature);
    checks.signature = sameAddress(signer, boxAddress);

    checks.list = !!f && f["list-sha256"] === listHash;
    // a bag whose blanks stay ends with its last prize
    const canDraw = remaining > (doc.blanksStay ? doc.blanks : 0);
    checks.counts = !!f && canDraw && f.total === String(total) && f.remaining === String(remaining);
    const expectedPrev = previousMessage === null ? "none" : await sha256Hex(previousMessage);
    checks.prev = !!f && f.prev === expectedPrev;

    let entry = null;
    let pick = null;
    if (f && HEX64.test(f.random) && remaining > 0) {
      pick = (BigInt("0x" + f.random) % BigInt(remaining)) + 1n;
      entry = left[Number(pick) - 1];
    }
    checks.pick =
      !!entry && f.pick === String(pick) && record.entry?.id === entry.id && record.entry?.name === entry.name;

    if (entry && !(doc.blanksStay && entry.name === "Blank")) taken.add(entry.id);
    previousMessage = record.message;
    if (f && DECIMAL.test(f.draw)) lastDraw = BigInt(f.draw);
    results.push({
      index: i,
      draw: f?.draw ?? "?",
      pick: pick === null ? "?" : String(pick),
      remaining,
      entry, // computed here, not taken from draws.json
      signer,
      checks,
      ok: Object.values(checks).every(Boolean),
      record,
    });
  }
  return {
    doc,
    listHash,
    results,
    allOk: results.every((r) => r.ok),
    left: entries.filter((e) => !taken.has(e.id)),
  };
}

/**
 * Check one draw that came in a link, which may not be in draws.json yet.
 *   entriesBytes: the list (from the link, or entries.json), or null if it isn't published yet
 *   chain: draws.json, or null if it isn't published yet
 *   number: the draw number from the link; message, signature: the draw itself
 * Returns {doc, mode, fields, signer, pick, remaining, total, checks, chain, entry, isPrize, left, ok}:
 *   checks  what the draw proves by itself: format, signature, list, total, pick.
 *           list is null while the list isn't published
 *   chain   {remaining, prev}, checked against the earlier draws in draws.json;
 *           null while those aren't published yet
 *   entry   the winner or prize, null while it can't be known: "the 3rd entry still left" only has
 *           a name once the earlier picks are known. Also null when any check fails.
 *   isPrize true if this is a prize, even though which one isn't known yet
 *   ok      false if any check failed (waiting is not a failure)
 */
export async function checkLinked({ entriesBytes, chain, boxAddress, verifyMessage, number, message, signature }) {
  const doc = entriesBytes ? readEntries(entriesBytes) : null;
  const f = parseMessage(message);
  const signer = signerOf(verifyMessage, message, signature);
  const result = { doc, mode: doc?.mode ?? f?.mode, fields: f, signer, pick: null, remaining: null, total: null, chain: null, entry: null, isPrize: false, left: [], ok: false };
  const numbersOk = !!f && [f.total, f.remaining, f.draw, f.pick].every((n) => DECIMAL.test(n)) && HEX64.test(f.random);
  const total = doc ? doc.entries.length : numbersOk ? Number(f.total) : 0;
  const remaining = numbersOk ? Number(f.remaining) : 0;
  const blanks = doc?.blanksStay ? doc.blanks : 0;
  const inRange = remaining > blanks && remaining <= total;
  result.total = total;
  if (inRange) {
    result.remaining = remaining;
    result.pick = Number(BigInt("0x" + f.random) % BigInt(remaining)) + 1;
  }
  result.checks = {
    format: numbersOk && MODES.includes(f.mode) && f.mode === result.mode && f.draw === number && (!chain || f.raffle === chain.raffle),
    signature: sameAddress(signer, boxAddress),
    list: doc ? !!f && f["list-sha256"] === (await sha256Hex(entriesBytes)) : null,
    total: inRange && f.total === String(total),
    pick: inRange && f.pick === String(result.pick),
  };
  if (Object.values(result.checks).includes(false)) return result;
  if (!doc) {
    result.ok = true; // nothing wrong so far; the list and the chain have to wait
    return result;
  }

  const drawNumber = (d) => {
    const n = parseMessage(d.message)?.draw;
    return n !== undefined && DECIMAL.test(n) ? BigInt(n) : -1n; // unreadable: replay() below fails it
  };
  const published = chain?.draws || [];
  const earlier = published.filter((d) => drawNumber(d) < BigInt(number));
  const notEarlier = published.filter((d) => drawNumber(d) >= BigInt(number));
  const before = await replay({ entriesBytes, chain: { raffle: f.raffle, draws: earlier }, boxAddress, verifyMessage });
  const expectedPrev = earlier.length ? await sha256Hex(earlier[earlier.length - 1].message) : "none";

  if (f.prev !== expectedPrev && f.prev !== "none" && !notEarlier.length && before.allOk) {
    // This draw follows one that isn't published. Fine, if the missing draws can explain `remaining`:
    // each one takes an entry out, except for blanks that go back in.
    const left = before.left.length;
    if (doc.blanksStay ? left >= remaining : left > remaining) {
      result.ok = true;
      if (doc.blanksStay) guessFromBag(result);
      return result;
    }
  }
  // if this draw number is published, it must be this very draw
  const same = notEarlier.every((d) => drawNumber(d) !== BigInt(number) || d.message === message);
  result.chain = { remaining: before.left.length === remaining && before.allOk, prev: f.prev === expectedPrev && same };
  result.ok = result.chain.remaining && result.chain.prev;
  if (result.ok) {
    result.left = before.left;
    result.entry = before.left[result.pick - 1];
  }
  return result;
}

/**
 * What a pull must be, without knowing the earlier ones. Blanks are always last in the bag, so it is
 * clear whether this is a blank. For a prize: with m prizes gone, the pick-th item left was between
 * place pick and place pick + m in the full bag. If those all have the same name, that's the prize.
 */
function guessFromBag(result) {
  const { doc, pick, remaining, total } = result;
  if (pick > remaining - doc.blanks) {
    result.entry = doc.entries[total - 1];
    return;
  }
  result.isPrize = true;
  const prizes = doc.entries.slice(0, total - doc.blanks);
  const candidates = prizes.slice(pick - 1, pick + (total - remaining));
  if (candidates.every((e) => e.name === candidates[0].name)) result.entry = candidates[0];
}
