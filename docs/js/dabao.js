// Talks to the Dabao over USB from the browser (WebHID: Chrome and Edge on a computer).
//
// A message is: length (4 bytes, big-endian) | type (1) | CBOR, where length counts type and CBOR. It is
// cut into 64-byte HID reports, the last one padded with zeros. See raffle-app/protocol.cddl.

const FILTER = { vendorId: 0x1d50, productId: 0x6197 };
const TIMEOUT_MS = 10_000;
const TYPE_CUSTOM = 0x02; // get-address, and every error reply
const TYPE_DRAW = 0x03;
// m/44'/60'/0'/0/0, the key that signs draws, as [index, hardened, ...]
const SIGNING_PATH = [44, true, 60, true, 0, true, 0, false, 0, false];

// ------------------------------------------------------------------------------------------- CBOR
/** Encode numbers, strings, booleans, null, bytes, arrays and Maps. */
export function cborEncode(value) {
  const out = [];
  const head = (major, n) => {
    if (n < 24) out.push((major << 5) | n);
    else if (n < 0x100) out.push((major << 5) | 24, n);
    else if (n < 0x10000) out.push((major << 5) | 25, n >> 8, n & 255);
    else out.push((major << 5) | 26, n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255);
  };
  const put = (v) => {
    if (v === null) out.push(0xf6);
    else if (typeof v === "boolean") out.push(v ? 0xf5 : 0xf4);
    else if (Number.isInteger(v) && v >= 0 && v <= 0xffffffff) head(0, v);
    else if (v instanceof Uint8Array) head(2, v.length), v.forEach((b) => out.push(b));
    else if (typeof v === "string") {
      const b = new TextEncoder().encode(v);
      head(3, b.length);
      b.forEach((x) => out.push(x));
    } else if (Array.isArray(v)) head(4, v.length), v.forEach(put);
    else if (v instanceof Map) head(5, v.size), v.forEach((x, k) => (put(k), put(x)));
    else throw new TypeError("can’t encode this as CBOR");
  };
  put(value);
  return Uint8Array.from(out);
}

/** Decode what the Dabao sends: numbers, bytes, strings, arrays, maps (as Map), simple values. */
export function cborDecode(bytes) {
  let at = 0;
  const take = (n) => {
    if (at + n > bytes.length) throw new Error("reply cut short");
    return bytes.slice(at, (at += n));
  };
  const item = () => {
    const [first] = take(1);
    const [major, info] = [first >> 5, first & 31];
    if (major === 7) return { 20: false, 21: true, 22: null }[info];
    if (info > 26) throw new Error("unsupported CBOR");
    const n = info < 24 ? info : take(2 ** (info - 24)).reduce((sum, b) => sum * 256 + b, 0);
    if (major === 0) return n;
    if (major === 2) return take(n);
    if (major === 3) return new TextDecoder("utf-8", { fatal: true }).decode(take(n));
    if (major === 4) return Array.from({ length: n }, item);
    if (major === 5) return new Map(Array.from({ length: n }, () => [item(), item()]));
    throw new Error("unsupported CBOR");
  };
  return item();
}

// ------------------------------------------------------------------------------------------- USB
export const supported = () => "hid" in navigator;

export class Dabao {
  #device;
  #queue = Promise.resolve();

  constructor(device) {
    this.#device = device;
  }

  /** Let the user choose the board. Must be called from a click. Null if they cancel. */
  static async choose() {
    const [device] = await navigator.hid.requestDevice({ filters: [FILTER] });
    return device ? new Dabao(device) : null;
  }

  /** A board this site was already allowed to use and that is plugged in, or null. */
  static async remembered() {
    const devices = await navigator.hid.getDevices();
    const device = devices.find((d) => d.vendorId === FILTER.vendorId && d.productId === FILTER.productId);
    return device ? new Dabao(device) : null;
  }

  is(device) {
    return this.#device === device;
  }

  /** The address the board signs with. */
  async address() {
    const [, reply] = await this.#call(TYPE_CUSTOM, new Map([[1, 1], [2, new Map([[1, SIGNING_PATH]])]]));
    return reply.get(3);
  }

  /** One signed draw: {message, signature (bytes), address}. The board picks the random number. */
  async draw({ mode, name, hash, total, remaining, prev }) {
    const request = new Map([["mode", mode], ["raffle", name], ["list_sha256", hash], ["total", total], ["remaining", remaining], ["prev", prev]]);
    const [type, reply] = await this.#call(TYPE_DRAW, request);
    if (type !== TYPE_DRAW) throw new Error("unexpected reply from the Dabao");
    return { message: reply.get("message"), signature: reply.get("signature"), address: reply.get("address") };
  }

  /** One request at a time: the board can't tell two apart. */
  #call(type, request) {
    const result = this.#queue.then(() => this.#exchange(type, cborEncode(request)));
    this.#queue = result.catch(() => {});
    return result;
  }

  async #exchange(type, cbor) {
    const device = this.#device;
    if (!device.opened) await device.open();
    const frame = new Uint8Array(5 + cbor.length);
    new DataView(frame.buffer).setUint32(0, cbor.length + 1);
    frame[4] = type;
    frame.set(cbor, 5);

    let timer;
    let onReport;
    try {
      const body = await new Promise((resolve, reject) => {
        let received = new Uint8Array(0);
        onReport = ({ data }) => {
          const part = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          const joined = new Uint8Array(received.length + part.length);
          joined.set(received);
          joined.set(part, received.length);
          received = joined;
          const length = new DataView(received.buffer).getUint32(0);
          if (length < 2 || length > 65536) reject(new Error("the Dabao sent something unreadable"));
          else if (received.length >= 4 + length) resolve(received.slice(4, 4 + length));
        };
        device.addEventListener("inputreport", onReport);
        timer = setTimeout(() => reject(new Error("The Dabao didn’t answer. Unplug it, plug it back in and try again.")), TIMEOUT_MS);
        (async () => {
          for (let at = 0; at < frame.length; at += 64) {
            const report = new Uint8Array(64);
            report.set(frame.subarray(at, at + 64));
            await device.sendReport(0, report);
          }
        })().catch(reject);
      });
      const reply = cborDecode(body.subarray(1));
      if (body[0] === TYPE_CUSTOM && reply.get(1) !== 0) {
        throw new Error(`The Dabao refused: ${reply.get(6) || `error ${reply.get(1)}`}`);
      }
      return [body[0], reply];
    } catch (e) {
      await device.close().catch(() => {}); // drop whatever is still on its way
      throw e;
    } finally {
      clearTimeout(timer);
      device.removeEventListener("inputreport", onReport);
    }
  }
}
