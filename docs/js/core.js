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

/** Lowercase hex SHA-256 of bytes (Uint8Array) or of a string's UTF-8 bytes. */
export async function sha256Hex(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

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
  let doc;
  try {
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(entriesBytes));
  } catch {
    throw new Error("entries.json isn't valid JSON");
  }
  const problem = checkEntries(doc);
  if (problem) throw new Error(problem);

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

    let signer = null;
    try {
      signer = verifyMessage(record.message, record.signature);
    } catch {
      signer = null; // malformed signature
    }
    checks.signature = !!signer && signer.toLowerCase() === boxAddress.toLowerCase();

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
