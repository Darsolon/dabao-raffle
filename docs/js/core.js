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

/**
 * The draw inside a verify.html#SLUG/N/DATA link. DATA is base64url (no padding) of the JSON
 * {"message", "signature"}. Returns {message, signature}, or null if it is damaged.
 */
export function decodeDraw(data) {
  try {
    const binary = atob(data.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const { message, signature } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return typeof message === "string" && typeof signature === "string" ? { message, signature } : null;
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
  const problem = checkEntries(doc);
  if (problem) throw new Error(problem);
  return doc;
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
 *   counts    (3) total is the list's length, remaining is total minus earlier picks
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
    const remaining = total - i;
    const left = entries.filter((e) => !taken.has(e.id));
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
    checks.counts = !!f && remaining > 0 && f.total === String(total) && f.remaining === String(remaining);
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

    if (entry) taken.add(entry.id);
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
 *   chain: draws.json, or null if it couldn't be loaded
 *   number: the draw number from the link; message, signature: the draw itself
 * Returns {doc, fields, signer, pick, remaining, checks, chain, entry, left, ok}:
 *   checks  what the draw proves by itself: format, signature, list, total, pick
 *   chain   {remaining, prev}, checked against the earlier draws in draws.json;
 *           null while those aren't published yet
 *   entry   the winner or prize. "The 3rd entry still left" only has a name once the earlier picks
 *           are known, so it is null while chain is null, and when any check fails.
 *   ok      false if any check failed (a waiting chain check is not a failure)
 */
export async function checkLinked({ entriesBytes, chain, boxAddress, verifyMessage, number, message, signature }) {
  const listHash = await sha256Hex(entriesBytes);
  const doc = readEntries(entriesBytes);
  const total = doc.entries.length;
  const f = parseMessage(message);
  const signer = signerOf(verifyMessage, message, signature);
  const result = { doc, listHash, fields: f, signer, pick: null, remaining: null, chain: null, entry: null, left: [], ok: false };
  const numbersOk = !!f && [f.total, f.remaining, f.draw, f.pick].every((n) => DECIMAL.test(n)) && HEX64.test(f.random);
  const remaining = numbersOk ? Number(f.remaining) : 0;
  const inRange = remaining >= 1 && remaining <= total;
  if (inRange) {
    result.remaining = remaining;
    result.pick = Number(BigInt("0x" + f.random) % BigInt(remaining)) + 1;
  }
  result.checks = {
    format: numbersOk && f.mode === doc.mode && f.draw === number && (!chain || f.raffle === chain.raffle),
    signature: sameAddress(signer, boxAddress),
    list: !!f && f["list-sha256"] === listHash,
    total: inRange && f.total === String(total),
    pick: inRange && f.pick === String(result.pick),
  };
  if (!Object.values(result.checks).every(Boolean)) return result;

  // The chain. The signed text says how many draws came before this one: total - remaining.
  const drawNumber = (d) => {
    const n = parseMessage(d.message)?.draw;
    return n !== undefined && DECIMAL.test(n) ? BigInt(n) : -1n; // unreadable: replay() below fails it
  };
  const published = chain?.draws || [];
  const earlier = published.filter((d) => drawNumber(d) < BigInt(number));
  const notEarlier = published.filter((d) => drawNumber(d) >= BigInt(number));
  const needed = total - remaining;
  const firstIsFirst = (needed === 0) === (f.prev === "none");
  if (firstIsFirst && earlier.length < needed && !notEarlier.length) {
    result.ok = true; // nothing wrong so far, but the earlier draws aren't published yet
    return result;
  }
  const before = await replay({ entriesBytes, chain: { ...chain, raffle: f.raffle, draws: earlier }, boxAddress, verifyMessage });
  const expectedPrev = earlier.length ? await sha256Hex(earlier[earlier.length - 1].message) : "none";
  // if this draw number is published, it must be this very draw
  const same = notEarlier.every((d) => drawNumber(d) !== BigInt(number) || d.message === message);
  result.chain = { remaining: earlier.length === needed && before.allOk, prev: f.prev === expectedPrev && same };
  result.ok = result.chain.remaining && result.chain.prev;
  if (result.ok) {
    result.left = before.left;
    result.entry = before.left[result.pick - 1];
  }
  return result;
}
