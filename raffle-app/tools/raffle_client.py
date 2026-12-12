#!/usr/bin/env python3
"""Host client for the dabao raffle box (protocol.cddl).

    raffle_client.py [--tcp HOST:PORT | --hid] get-version
    raffle_client.py [--tcp HOST:PORT | --hid] get-address ["m/44'/60'/0'/0/0"]
    raffle_client.py [--tcp HOST:PORT | --hid] draw --raffle NAME --list FILE --total N --remaining N
                     [--mode winners|prize-bag] [--prev FILE] [--out FILE] [--expect 0x..]
    raffle_client.py [--tcp HOST:PORT | --hid] show green|red|off [--ms N]

draw sends a DRAW request, then checks the reply independently of the device:
the signed text has exactly the v1 format and echoes the request, `pick` is
`int(random) % remaining + 1`, and the EIP-191 signature recovers to the
returned address (and to --expect, if given). --list is the participant list
file (its SHA-256 goes in the request); --prev is the previous draw's message
file (its SHA-256 goes in `prev`); --out saves this draw's message.

--tcp (default 127.0.0.1:7600) talks to the emulator; --hid needs the
`hidapi` Python package and talks to the device (vendor HID, 64-byte reports).
No other dependencies: a minimal CBOR encoder/decoder is included.
"""
import argparse, hashlib, os, socket, struct, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ethlib  # noqa: E402

TYPE_CUSTOM = 0x02
TYPE_DRAW = 0x03
TYPE_SHOW = 0x04
ERRORS = {1: "user-rejected", 2: "invalid-request", 3: "unsupported", 4: "busy", 5: "internal", 6: "not-ready"}

# ---------------------------------------------------------------- CBOR (subset)
def _head(major, n):
    if n < 24: return bytes([major << 5 | n])
    for ai, fmt in ((24, ">B"), (25, ">H"), (26, ">I"), (27, ">Q")):
        if n < 1 << (8 * struct.calcsize(fmt)):
            return bytes([major << 5 | ai]) + struct.pack(fmt, n)

class Tag:
    def __init__(self, tag, value): self.tag, self.value = tag, value

def cbor_encode(v):
    if v is None: return b"\xf6"
    if isinstance(v, bool): return b"\xf5" if v else b"\xf4"
    if isinstance(v, int): return _head(0, v) if v >= 0 else _head(1, -1 - v)
    if isinstance(v, bytes): return _head(2, len(v)) + v
    if isinstance(v, str): b = v.encode(); return _head(3, len(b)) + b
    if isinstance(v, list): return _head(4, len(v)) + b"".join(map(cbor_encode, v))
    if isinstance(v, dict): return _head(5, len(v)) + b"".join(cbor_encode(k) + cbor_encode(x) for k, x in v.items())
    if isinstance(v, Tag): return _head(6, v.tag) + cbor_encode(v.value)
    raise TypeError(v)

def cbor_decode(b, i=0):
    ib = b[i]; major, ai = ib >> 5, ib & 31; i += 1
    if ai < 24: n = ai
    else:
        size = {24: 1, 25: 2, 26: 4, 27: 8}[ai]
        n = int.from_bytes(b[i:i + size], "big"); i += size
    if major == 0: return n, i
    if major == 1: return -1 - n, i
    if major in (2, 3):
        d = b[i:i + n]; return (d if major == 2 else d.decode()), i + n
    if major == 4:
        out = []
        for _ in range(n): x, i = cbor_decode(b, i); out.append(x)
        return out, i
    if major == 5:
        out = {}
        for _ in range(n): k, i = cbor_decode(b, i); out[k], i = cbor_decode(b, i)
        return out, i
    if major == 6: x, i = cbor_decode(b, i); return Tag(n, x), i
    if major == 7: return {20: False, 21: True, 22: None}[ai], i
    raise ValueError("unsupported CBOR")

# ---------------------------------------------------------------- transports
def frame(ty, msg): return struct.pack(">I", len(msg) + 1) + bytes([ty]) + msg

class TcpTransport:
    def __init__(self, addr):
        host, port = addr.rsplit(":", 1)
        self.s = socket.create_connection((host, int(port)))
    def exchange(self, data):
        self.s.sendall(data)
        n = struct.unpack(">I", self._read(4))[0]
        return self._read(n)
    def _read(self, n):
        out = b""
        while len(out) < n:
            chunk = self.s.recv(n - len(out))
            if not chunk: raise ConnectionError("device closed the connection")
            out += chunk
        return out

class HidTransport:
    VID, PID = 0x1D50, 0x6197
    def __init__(self):
        import hid
        self.d = hid.device(); self.d.open(self.VID, self.PID)
    def exchange(self, data):
        for off in range(0, len(data), 64):
            chunk = data[off:off + 64].ljust(64, b"\0")
            self.d.write(b"\0" + chunk)  # report id 0
        buf = bytes(self.d.read(64, 0))
        n = struct.unpack(">I", buf[:4])[0]
        while len(buf) < 4 + n: buf += bytes(self.d.read(64, 0))
        return buf[4:4 + n]

# ---------------------------------------------------------------- commands
def keypath(path):
    comps = []
    for c in path.split("/")[1:]:
        comps += [int(c.rstrip("'h")), c.endswith("'") or c.endswith("h")]
    return Tag(304, {1: comps})

def request(t, msg):
    body = t.exchange(frame(TYPE_CUSTOM, cbor_encode(msg)))
    return check(body)

def check(body):
    """Decode a reply body; print and return None on an error-response."""
    resp, _ = cbor_decode(body[1:])
    if body[0] == TYPE_CUSTOM and resp.get(1) != 0:
        code = resp.get(1)
        print(f"error {code} ({ERRORS.get(code, '?')}): {resp.get(6, '')}")
        return None
    return resp

FIELDS = ["mode", "raffle", "list-sha256", "total", "remaining", "prev", "draw", "random", "pick"]

def parse_draw_message(text):
    """The fields of a signed draw, in order; raises ValueError if the format is off."""
    lines = text.split("\n")
    if lines[0] != "Dabao Raffle Box v1" or len(lines) != 1 + len(FIELDS):
        raise ValueError("not a v1 draw")
    out = {}
    for name, line in zip(FIELDS, lines[1:]):
        if not line.startswith(name + ": "):
            raise ValueError(f"expected {name!r}, got {line!r}")
        out[name] = line[len(name) + 2:]
    return out

def draw(t, a):
    list_sha256 = hashlib.sha256(open(a.list, "rb").read()).digest()
    prev = hashlib.sha256(open(a.prev, "rb").read()).digest() if a.prev else None
    req = {"mode": a.mode, "raffle": a.raffle, "list_sha256": list_sha256,
           "total": a.total, "remaining": a.remaining, "prev": prev}
    body = t.exchange(frame(TYPE_DRAW, cbor_encode(req)))
    resp = check(body)
    if resp is None:
        return None
    if body[0] != TYPE_DRAW:
        print("unexpected reply type", body[0]); return None
    text, sig, address = resp["message"], resp["signature"], resp["address"]
    print(text)
    print()
    f = parse_draw_message(text)
    expected = {"mode": a.mode, "raffle": a.raffle, "list-sha256": list_sha256.hex(), "total": str(a.total),
                "remaining": str(a.remaining), "prev": prev.hex() if prev else "none"}
    for k, v in expected.items():
        if f[k] != v:
            print(f"MISMATCH: {k} is {f[k]!r}, sent {v!r}"); return None
    if int(f["pick"]) != int(f["random"], 16) % a.remaining + 1:
        print("MISMATCH: pick is not random % remaining + 1"); return None
    if len(sig) != 65:
        print("bad signature length", len(sig)); return None
    r, s_, v = int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:64], "big"), sig[64]
    digest = ethlib.eip191_digest(text.encode())
    signer = ethlib.recover_address(bytes.fromhex(digest[2:]), r, s_, v - 27)
    print("signature  ", sig.hex())
    print("signer     ", signer)
    print("message sha", hashlib.sha256(text.encode()).hexdigest(), "(prev of the next draw)")
    if signer != address:
        print("MISMATCH: device says", address); return None
    if a.expect and a.expect.lower() != signer.lower():
        print("MISMATCH: expected", a.expect); return None
    if a.out:
        with open(a.out, "w", newline="") as out:
            out.write(text)
    print(f"draw {f['draw']}: pick {f['pick']} of {a.remaining}")
    return resp

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tcp", default="127.0.0.1:7600")
    ap.add_argument("--hid", action="store_true")
    ap.add_argument("command", choices=["get-version", "get-address", "draw", "show"])
    ap.add_argument("arg", nargs="?", help="path for get-address, color for show")
    ap.add_argument("--path", default="m/44'/60'/0'/0/0")
    ap.add_argument("--mode", choices=["winners", "prize-bag"], default="winners")
    ap.add_argument("--raffle")
    ap.add_argument("--list", help="participant list file (hashed with SHA-256)")
    ap.add_argument("--total", type=int)
    ap.add_argument("--remaining", type=int)
    ap.add_argument("--prev", help="previous draw's message file (hashed with SHA-256)")
    ap.add_argument("--out", help="save this draw's message here")
    ap.add_argument("--expect", help="address the recovered signer must equal")
    ap.add_argument("--ms", type=int, default=3000, help="how long show lights the LED")
    a = ap.parse_args()
    if a.command == "draw" and None in (a.raffle, a.list, a.total, a.remaining):
        ap.error("draw needs --raffle, --list, --total and --remaining")
    if a.command == "show" and a.arg not in ("green", "red", "off"):
        ap.error("show needs a color: green, red or off")
    t = HidTransport() if a.hid else TcpTransport(a.tcp)
    if a.command == "get-version":
        r = request(t, {1: 2})
        if r: print("version", r[5])
    elif a.command == "get-address":
        r = request(t, {1: 1, 2: keypath(a.arg or a.path)})
        if r:
            print("public key", r[2].hex())
            print("address   ", r[3])
            print("chain code", r[4].hex())
    elif a.command == "show":
        r = check(t.exchange(frame(TYPE_SHOW, cbor_encode({"color": a.arg, "ms": a.ms}))))
    else:
        r = draw(t, a)
    sys.exit(1 if r is None else 0)

if __name__ == "__main__":
    main()
