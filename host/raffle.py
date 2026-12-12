#!/usr/bin/env python3
"""Host tool for the Dabao Raffle Box.

A raffle goes through four steps:

    1. Make the list of entries (once per raffle):
         raffle.py import FORM.csv --raffle "TBC Sponsor Night"            # winners: names from a form export
         raffle.py bag PRIZES.txt --raffle "TBC Prize Bag" --blanks 10     # prize bag: one prize per line + blanks
       Both write docs/raffles/SLUG/entries.json, where SLUG comes from the raffle name
       ("TBC Sponsor Night" -> "tbc-sponsor-night").

    2. Freeze the list:
         raffle.py close SLUG
       This rewrites entries.json in a fixed ("canonical") form and prints its SHA-256. Push it to
       GitHub BEFORE drawing: then everyone can see the list existed before any draw.

    3. Draw:
         raffle.py draw SLUG [--count K] [--emu]
       Each draw asks the box for a signed pick, checks the reply here, and appends it to
       docs/raffles/SLUG/draws.json. It prints a link (and QR code) that carries the signed draw itself,
       so a phone can check it before draws.json is pushed. Only the first draw's name shows up before
       a push: later picks count the entries still left, so the page needs the earlier draws.

    Once per box: raffle.py address [--emu] writes the box's signing address to docs/box.json.

--emu talks to the emulator over TCP (127.0.0.1:7600, or $RAFFLE_BOX_PORT) instead of USB HID.

Requirements: Python 3.9+, `pip install hidapi qrcode` (see requirements.txt). ethlib.py, next to this
file, is a copy of ethereum-app/dabao-app-eth-burner/tools/ethlib.py: Keccak-256, secp256k1 public key
recovery and EIP-191 hashing, all in plain Python.
"""
from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import io
import json
import os
import shutil
import socket
import struct
import sys
import unicodedata
import webbrowser
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

# ethlib.py sits next to this file; make it importable whatever directory we're run from.
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import ethlib  # noqa: E402

# ------------------------------------------------------------------------------------------- settings
REPO = HERE.parent  # the repository root (this file is in host/)
DOCS = REPO / "docs"  # published by GitHub Pages
RAFFLES = DOCS / "raffles"
BOX_JSON = DOCS / "box.json"
SITE = "https://darsolon.github.io/dabao-raffle"

USB_VID, USB_PID = 0x1D50, 0x6197  # the box's USB IDs
EMU_HOST, EMU_PORT = "127.0.0.1", 7600
TIMEOUT_S = 10  # how long to wait for the box to answer

TYPE_CUSTOM = 0x02  # get-address, get-version and all error replies
TYPE_DRAW = 0x03  # DRAW request and reply
TYPE_SHOW = 0x04  # SHOW request and reply: the result LEDs
SIGNING_PATH = "m/44'/60'/0'/0/0"  # the key the box signs draws with
MAX_TOTAL = 100_000  # the box accepts 1..100000 entries
MAX_RAFFLE_LEN = 64  # characters
MODES = ("winners", "prize-bag")
HEADER = "Dabao Raffle Box v1"  # first line of every signed draw
FIELDS = ["mode", "raffle", "list-sha256", "total", "remaining", "prev", "draw", "random", "pick"]
ERRORS = {1: "user-rejected", 2: "invalid-request", 3: "unsupported", 4: "busy", 5: "internal", 6: "not-ready"}


class RaffleError(Exception):
    """Something the user has to fix; printed without a traceback."""


class VerifyError(RaffleError):
    """A reply from the box failed a check: don't trust it."""


# ------------------------------------------------------------------------------------------- CBOR
# The box speaks CBOR, a compact binary form of JSON. Only the parts we need are here.
# (Copied from the burner's eth_client.py, plus `None` -> CBOR null.)
class Tag:
    """A CBOR tag: a number that says how to read the value after it (e.g. 304 = key path)."""

    def __init__(self, tag: int, value: Any) -> None:
        self.tag, self.value = tag, value


def _head(major: int, n: int) -> bytes:
    """A CBOR item header: 3 bits of type ("major") and a length or number."""
    if n < 24:
        return bytes([major << 5 | n])
    for ai, fmt in ((24, ">B"), (25, ">H"), (26, ">I"), (27, ">Q")):
        if n < 1 << (8 * struct.calcsize(fmt)):
            return bytes([major << 5 | ai]) + struct.pack(fmt, n)
    raise ValueError("number too large for CBOR")


def cbor_encode(v: Any) -> bytes:
    if v is None:
        return b"\xf6"
    if isinstance(v, bool):  # before int: in Python, True is also an int
        return b"\xf5" if v else b"\xf4"
    if isinstance(v, int):
        return _head(0, v) if v >= 0 else _head(1, -1 - v)
    if isinstance(v, bytes):
        return _head(2, len(v)) + v
    if isinstance(v, str):
        b = v.encode()
        return _head(3, len(b)) + b
    if isinstance(v, list):
        return _head(4, len(v)) + b"".join(map(cbor_encode, v))
    if isinstance(v, dict):
        return _head(5, len(v)) + b"".join(cbor_encode(k) + cbor_encode(x) for k, x in v.items())
    if isinstance(v, Tag):
        return _head(6, v.tag) + cbor_encode(v.value)
    raise TypeError(f"can't encode {v!r} as CBOR")


def cbor_decode(b: bytes, i: int = 0) -> tuple[Any, int]:
    """Decode one item starting at b[i]; returns (value, index after it)."""
    ib = b[i]
    major, ai = ib >> 5, ib & 31
    i += 1
    if ai < 24:
        n = ai
    else:
        size = {24: 1, 25: 2, 26: 4, 27: 8}[ai]
        n = int.from_bytes(b[i : i + size], "big")
        i += size
    if major == 0:
        return n, i
    if major == 1:
        return -1 - n, i
    if major in (2, 3):
        d = b[i : i + n]
        return (d if major == 2 else d.decode()), i + n
    if major == 4:
        out = []
        for _ in range(n):
            x, i = cbor_decode(b, i)
            out.append(x)
        return out, i
    if major == 5:
        m = {}
        for _ in range(n):
            k, i = cbor_decode(b, i)
            m[k], i = cbor_decode(b, i)
        return m, i
    if major == 6:
        x, i = cbor_decode(b, i)
        return Tag(n, x), i
    if major == 7:
        return {20: False, 21: True, 22: None}[ai], i
    raise ValueError("unsupported CBOR")


# ------------------------------------------------------------------------------------------- talking to the box
# Every message, both ways, is framed as: length (4 bytes, big-endian) || type (1 byte) || CBOR.
# `length` counts the type byte and the CBOR.
def frame(ty: int, message: bytes) -> bytes:
    return struct.pack(">I", len(message) + 1) + bytes([ty]) + message


class TcpBox:
    """The emulator: frames go over a plain TCP socket."""

    def __init__(self) -> None:
        port = int(os.environ.get("RAFFLE_BOX_PORT", EMU_PORT))
        try:
            self.s = socket.create_connection((EMU_HOST, port), timeout=TIMEOUT_S)
        except OSError as e:
            raise RaffleError(f"can't reach the emulator on {EMU_HOST}:{port} ({e}); is it running?")

    def exchange(self, data: bytes) -> bytes:
        """Send one frame, return the reply's `type || CBOR`."""
        self.s.sendall(data)
        n = struct.unpack(">I", self._read(4))[0]
        return self._read(n)

    def close(self) -> None:
        self.s.close()

    def _read(self, n: int) -> bytes:
        out = b""
        while len(out) < n:
            chunk = self.s.recv(n - len(out))
            if not chunk:
                raise RaffleError("the emulator closed the connection")
            out += chunk
        return out


class HidBox:
    """The real box: frames are cut into 64-byte USB HID reports (the last one padded with zeros)."""

    def __init__(self) -> None:
        try:
            import hid  # the `hidapi` package; imported here so the other commands work without it
        except ImportError:
            raise RaffleError("USB needs the hidapi package: pip install hidapi (or use --emu)")
        self.d = hid.device()
        try:
            self.d.open(USB_VID, USB_PID)
        except OSError:
            raise RaffleError("no raffle box found on USB (VID 0x1d50, PID 0x6197); is it plugged in?")

    def exchange(self, data: bytes) -> bytes:
        for off in range(0, len(data), 64):
            self.d.write(b"\0" + data[off : off + 64].ljust(64, b"\0"))  # b"\0": report ID 0
        buf = self._read()
        n = struct.unpack(">I", buf[:4])[0]
        while len(buf) < 4 + n:
            buf += self._read()
        return buf[4 : 4 + n]

    def close(self) -> None:
        self.d.close()

    def _read(self) -> bytes:
        r = bytes(self.d.read(64, TIMEOUT_S * 1000))
        if not r:
            raise RaffleError("the box didn't answer in time")
        return r


def open_box(emu: bool) -> TcpBox | HidBox:
    return TcpBox() if emu else HidBox()


def call(box: TcpBox | HidBox, ty: int, request: dict) -> tuple[int, dict]:
    """Send a request, return (reply type, reply map). An error reply raises RaffleError."""
    body = box.exchange(frame(ty, cbor_encode(request)))
    reply, _ = cbor_decode(body, 1)
    if body[0] == TYPE_CUSTOM and reply.get(1) != 0:  # key 1 is `status`; 0 means OK
        code = reply.get(1)
        raise RaffleError(f"the box refused: error {code} ({ERRORS.get(code, '?')}) {reply.get(6, '')}".rstrip())
    return body[0], reply


def show(box: TcpBox | HidBox, color: str, ms: int) -> None:
    """Light the box's "green" or "red" LED for `ms` milliseconds ("off": both off). Signs nothing."""
    call(box, TYPE_SHOW, {"color": color, "ms": ms})


def keypath(path: str) -> Tag:
    """"m/44'/60'/0'/0/0" as an ERC-4527 crypto-keypath (tag 304): [index, hardened, index, hardened, ...]."""
    comps: list = []
    for c in path.split("/")[1:]:
        comps += [int(c.rstrip("'")), c.endswith("'")]
    return Tag(304, {1: comps})


# ------------------------------------------------------------------------------------------- files
def raffle_dir(slug: str) -> Path:
    if not slug or any(c not in "abcdefghijklmnopqrstuvwxyz0123456789-" for c in slug):
        raise RaffleError(f"bad slug {slug!r}: use lowercase letters, digits and -")
    return RAFFLES / slug


def load_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise RaffleError(f"{path.relative_to(REPO)} doesn't exist")


def write_pretty(path: Path, data: Any) -> None:
    """Human-readable JSON (for files nobody hashes)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    # write a temporary file, then swap it in: a crash halfway can't leave a broken draws.json
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def canonical_bytes(data: Any) -> bytes:
    """The one fixed way to write the list, so its SHA-256 is well defined: keys sorted, no spaces,
    no trailing newline, UTF-8 (non-ASCII characters as-is, not \\u escapes)."""
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# ------------------------------------------------------------------------------------------- names
def check_raffle_name(name: str) -> None:
    """The box's rules for the raffle name (it is one line of every signed draw)."""
    if not 1 <= len(name) <= MAX_RAFFLE_LEN:
        raise RaffleError(f"the raffle name must be 1 to {MAX_RAFFLE_LEN} characters")
    if name.strip() != name:
        raise RaffleError("the raffle name can't start or end with a space")
    if any(unicodedata.category(c) == "Cc" or c in "  " for c in name):
        raise RaffleError("the raffle name can't contain line breaks or control characters")


def slugify(name: str) -> str:
    """"TBC Sponsor Night" -> "tbc-sponsor-night" (accents dropped, everything else becomes -)."""
    name = name.replace("ß", "ss")  # ß has no accent-free form, so it would vanish below
    ascii_name = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    slug = "".join(c if c.isalnum() else "-" for c in ascii_name.lower())
    return "-".join(part for part in slug.split("-") if part)


def clean_entry(name: str) -> str:
    """An entry name on one line: whitespace runs (tabs, line breaks) become one space."""
    return " ".join(name.split())


# ------------------------------------------------------------------------------------------- import / bag
NAME_COLUMNS = ["display name", "displayname", "name", "nickname", "alias", "full name"]


def pick_column(headers: list[str], wanted: str | None) -> str:
    """The CSV column holding display names: --column if given, else a column with a usual name."""
    if wanted is not None:
        if wanted not in headers:
            raise RaffleError(f"no column {wanted!r}; columns: {', '.join(headers)}")
        return wanted
    by_lower = {h.strip().lower(): h for h in headers}
    for candidate in NAME_COLUMNS:
        if candidate in by_lower:
            return by_lower[candidate]
    raise RaffleError(f"which column has the names? use --column; columns: {', '.join(headers)}")


def read_csv(data: bytes) -> tuple[list[str], list[dict[str, str]]]:
    """A form export as (column names, rows). Handles what Excel does to CSV files: an invisible
    byte-order mark at the start (utf-8-sig), the old Windows encoding, and ; instead of commas."""
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = data.decode("cp1252", errors="replace")
    first_line = text.split("\n", 1)[0]
    delimiter = max(",;\t", key=first_line.count)
    reader = csv.DictReader(io.StringIO(text, newline=""), delimiter=delimiter)
    try:
        return list(reader.fieldnames or []), list(reader)
    except csv.Error as e:
        raise RaffleError(f"can't read this CSV file: {e}")


def column_names(rows: list[dict[str, str]], column: str) -> list[str]:
    names = [clean_entry(row.get(column) or "") for row in rows]
    return [n for n in names if n]  # skip empty answers


def read_form_names(csv_path: Path, column: str | None) -> list[str]:
    headers, rows = read_csv(csv_path.read_bytes())
    col = pick_column(headers, column)
    print(f"names from column {col!r}")
    return column_names(rows, col)


def read_prizes(txt_path: Path, blanks: int) -> list[str]:
    if blanks < 0:
        raise RaffleError("--blanks can't be negative")
    prizes = [clean_entry(line) for line in txt_path.read_text(encoding="utf-8").splitlines()]
    return [p for p in prizes if p] + ["Blank"] * blanks


def write_entries(raffle: str, slug: str | None, mode: str, names: list[str]) -> None:
    """Shared by import and bag: write entries.json and start draws.json."""
    check_raffle_name(raffle)
    slug = slug or slugify(raffle)
    if not slug:
        raise RaffleError("can't make a slug from that name; pass --slug")
    d = raffle_dir(slug)
    chain_path = d / "draws.json"
    if chain_path.exists() and load_json(chain_path).get("list_sha256"):
        raise RaffleError(f"{slug} is already closed: its list can't change any more")
    if not 1 <= len(names) <= MAX_TOTAL:
        raise RaffleError(f"a raffle needs 1 to {MAX_TOTAL} entries, this has {len(names)}")
    duplicates = len(names) - len(set(names))
    if duplicates and mode == "winners":  # in a prize bag, repeats ("Blank") are normal
        print(f"note: {duplicates} name(s) appear more than once (each copy is its own entry)")

    entries = [{"id": i, "name": n} for i, n in enumerate(names, start=1)]
    write_pretty(d / "entries.json", {"mode": mode, "entries": entries})
    # draws.json keeps the raffle name and, after close, the list's SHA-256 and the draws
    write_pretty(chain_path, {"raffle": raffle, "list_sha256": None, "draws": []})
    print(f"{len(entries)} entries ({mode}) written to {(d / 'entries.json').relative_to(REPO)}")
    print(f"check them, then: raffle.py close {slug}")


def cmd_import(a: argparse.Namespace) -> None:
    write_entries(a.raffle, a.slug, "winners", read_form_names(Path(a.file), a.column))


def cmd_bag(a: argparse.Namespace) -> None:
    write_entries(a.raffle, a.slug, "prize-bag", read_prizes(Path(a.file), a.blanks))


# ------------------------------------------------------------------------------------------- close
def check_entries(doc: Any) -> None:
    """entries.json must still look like what import/bag wrote (it may have been edited by hand)."""
    if not isinstance(doc, dict) or set(doc) != {"mode", "entries"} or doc["mode"] not in MODES:
        raise RaffleError('entries.json must be {"mode": "winners" or "prize-bag", "entries": [...]}')
    entries = doc["entries"]
    if not isinstance(entries, list) or not 1 <= len(entries) <= MAX_TOTAL:
        raise RaffleError(f"entries.json needs 1 to {MAX_TOTAL} entries")
    for i, e in enumerate(entries, start=1):
        if not (isinstance(e, dict) and set(e) == {"id", "name"} and e["id"] == i and isinstance(e["name"], str)):
            raise RaffleError(f'entry {i} must be {{"id": {i}, "name": "..."}} (ids count from 1, in order)')


def list_url(slug: str) -> str:
    return f"{SITE}/raffles/{slug}/entries.json"


def draw_url(slug: str, record: dict, bag: dict | None = None) -> str:
    """verify.html#SLUG/N/DATA, N being the draw number. DATA is the signed draw as base64url: base64
    with - and _ instead of + and /, and without the = padding, so it is safe inside a link.
    `bag` (dashboard prize bags) goes along, so the list can be checked before it is published."""
    draw = {"message": record["message"], "signature": record["signature"]}
    if bag is not None:
        draw["bag"] = bag
    data = json.dumps(draw, ensure_ascii=False, separators=(",", ":")).encode()
    return f"{SITE}/verify.html#{slug}/{record['draw']}/{base64.urlsafe_b64encode(data).decode().rstrip('=')}"


def cmd_close(a: argparse.Namespace) -> None:
    d = raffle_dir(a.slug)
    chain = load_json(d / "draws.json")
    if chain.get("list_sha256"):
        # closing twice is harmless: just show the hash again
        digest = sha256_hex((d / "entries.json").read_bytes())
        if digest != chain["list_sha256"]:
            raise RaffleError("entries.json changed after close! restore it with git (git checkout -- docs/)")
        print(f"{a.slug} was already closed")
    else:
        doc = load_json(d / "entries.json")
        check_entries(doc)
        data = canonical_bytes(doc)
        (d / "entries.json").write_bytes(data)  # from now on, the file IS the canonical bytes
        digest = sha256_hex(data)
        closed_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        chain = {"raffle": chain["raffle"], "list_sha256": digest, "closed_at": closed_at, "draws": chain["draws"]}
        write_pretty(d / "draws.json", chain)
        update_index()
        print(f"closed {a.slug}: {len(doc['entries'])} entries")
    print(f"\nlist SHA-256: {digest}\n")
    print(f"list URL: {list_url(a.slug)}")
    show_qr(list_url(a.slug))
    print("Now publish the list BEFORE drawing:")
    print(f'  git add docs/raffles && git commit -m "Close {a.slug}" && git push')


def list_info(doc: dict) -> tuple[str, int]:
    """(mode, number of entries) of an entries.json. The dashboard's prize bags are written as
    {"blanks", "prizes": [{"amount", "name"}]}; every other list has a "mode" and "entries"."""
    if "prizes" in doc:
        return "prize-bag", sum(p["amount"] for p in doc["prizes"]) + doc["blanks"]
    return doc["mode"], len(doc["entries"])


def update_index() -> None:
    """docs/raffles/index.json: the closed raffles, newest first, for the site's front page
    (a static site can't list folders by itself)."""
    raffles = []
    for chain_path in sorted(RAFFLES.glob("*/draws.json")):
        chain = load_json(chain_path)
        if not chain.get("list_sha256"):
            continue  # not closed yet: not public
        mode, entries = list_info(load_json(chain_path.parent / "entries.json"))
        raffles.append(
            {
                "slug": chain_path.parent.name,
                "raffle": chain["raffle"],
                "mode": mode,
                "entries": entries,
                "draws": len(chain["draws"]),
                "closed_at": chain.get("closed_at"),
            }
        )
    raffles.sort(key=lambda r: r["closed_at"] or "", reverse=True)
    write_pretty(RAFFLES / "index.json", {"raffles": raffles})


# ------------------------------------------------------------------------------------------- checking a draw
def parse_message(text: str) -> dict[str, str]:
    """The fields of a signed draw. Raises VerifyError unless it is exactly the v1 format:
    the header line, then the nine fields in order, as "name: value", separated by \\n."""
    lines = text.split("\n")
    if lines[0] != HEADER or len(lines) != 1 + len(FIELDS):
        raise VerifyError("the signed text isn't a 'Dabao Raffle Box v1' draw")
    fields = {}
    for name, line in zip(FIELDS, lines[1:]):
        if not line.startswith(name + ": "):
            raise VerifyError(f"expected the {name!r} line, got {line!r}")
        fields[name] = line[len(name) + 2 :]
    return fields


def is_hex64(s: str) -> bool:
    return len(s) == 64 and all(c in "0123456789abcdef" for c in s)


def check_reply(reply: dict, expected: dict[str, str], box_address: str, last_draw: int) -> dict[str, str]:
    """Check everything in a DRAW reply ourselves, without trusting the box:
    * the text is a v1 draw, and says what we asked for (`expected`);
    * the draw number went up since the last draw in draws.json;
    * pick = random mod remaining + 1;
    * the signature is by the box's address from docs/box.json.
    Returns the message's fields."""
    message, sig, address = reply.get("message"), reply.get("signature"), reply.get("address")
    if not (isinstance(message, str) and isinstance(sig, bytes) and isinstance(address, str)):
        raise VerifyError("the reply needs message (text), signature (bytes) and address (text)")
    if address.lower() != box_address.lower():
        raise VerifyError(f"the reply comes from {address}, not the box in docs/box.json ({box_address})")

    fields = parse_message(message)
    for name, value in expected.items():
        if fields[name] != value:
            raise VerifyError(f"{name} is {fields[name]!r}, but we asked for {value!r}")
    draw, pick = fields["draw"], fields["pick"]
    if not (draw.isdigit() and int(draw) > last_draw and str(int(draw)) == draw):
        raise VerifyError(f"draw number {draw!r} isn't above the last one ({last_draw})")
    if not is_hex64(fields["random"]):
        raise VerifyError("random isn't 64 lowercase hex digits")
    remaining = int(expected["remaining"])
    if pick != str(int(fields["random"], 16) % remaining + 1):
        raise VerifyError("pick isn't random mod remaining + 1")

    # The signature: r (32 bytes) || s (32 bytes) || v (1 byte, 27 or 28). ecrecover finds the public
    # key that made it over the EIP-191 hash of the message; its address must be the box's.
    if len(sig) != 65 or sig[64] not in (27, 28):
        raise VerifyError("the signature must be 65 bytes ending in 27 or 28")
    r, s = int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:64], "big")
    digest = bytes.fromhex(ethlib.eip191_digest(message.encode())[2:])
    try:
        signer = ethlib.recover_address(digest, r, s, sig[64] - 27)
    except (ValueError, TypeError, ZeroDivisionError):
        raise VerifyError("the signature is malformed")
    if signer.lower() != box_address.lower():
        raise VerifyError(f"signed by {signer}, not by the box ({box_address})")
    return fields


# ------------------------------------------------------------------------------------------- draw
def entries_left(entries: list[dict], draws: list[dict]) -> list[dict]:
    """Entries not drawn yet, in list order. A pick of p means the p-th of these."""
    taken = {d["entry"]["id"] for d in draws}
    return [e for e in entries if e["id"] not in taken]


def request_draw(box: TcpBox | HidBox, mode: str, chain: dict, total: int, left: list[dict], box_address: str) -> dict:
    """Ask the box for one DRAW out of `left` (the entries still in the raffle), check the reply, and
    return the record for draws.json. Doesn't save it."""
    draws, remaining = chain["draws"], len(left)
    # prev chains each draw to the one before: the SHA-256 of its signed text, so no draw can be
    # dropped or swapped without breaking the chain.
    prev = sha256_hex(draws[-1]["message"].encode()) if draws else None
    request = {
        "mode": mode,
        "raffle": chain["raffle"],
        "list_sha256": bytes.fromhex(chain["list_sha256"]),
        "total": total,
        "remaining": remaining,
        "prev": bytes.fromhex(prev) if prev else None,
    }
    ty, reply = call(box, TYPE_DRAW, request)
    if ty != TYPE_DRAW:
        raise VerifyError(f"unexpected reply type {ty:#04x}")
    expected = {
        "mode": mode,
        "raffle": chain["raffle"],
        "list-sha256": chain["list_sha256"],
        "total": str(total),
        "remaining": str(remaining),
        "prev": prev or "none",
    }
    last_draw = int(parse_message(draws[-1]["message"])["draw"]) if draws else 0
    try:
        fields = check_reply(reply, expected, box_address, last_draw)
    except VerifyError:
        print("rejected reply from the box (not saved):", reply, file=sys.stderr)
        raise
    pick = int(fields["pick"])
    return {
        "draw": int(fields["draw"]),
        "pick": pick,
        "remaining": remaining,
        "entry": left[pick - 1],
        "message": reply["message"],
        "signature": "0x" + reply["signature"].hex(),
        "address": reply["address"],
    }


def draw_once(box: TcpBox | HidBox, slug: str, chain: dict, doc: dict, box_address: str) -> dict:
    """One DRAW, added to the chain and saved at once."""
    entries, draws = doc["entries"], chain["draws"]
    left = entries_left(entries, draws)
    assert len(left) == len(entries) - len(draws), "draws.json picks an entry twice"
    record = request_draw(box, doc["mode"], chain, len(entries), left, box_address)
    draws.append(record)
    write_pretty(raffle_dir(slug) / "draws.json", chain)  # save after every draw
    return record


def cmd_draw(a: argparse.Namespace) -> None:
    d = raffle_dir(a.slug)
    chain = load_json(d / "draws.json")
    if not chain.get("list_sha256"):
        raise RaffleError(f"close the list first: raffle.py close {a.slug}")
    # the list on disk must be exactly the one that was closed (and published)
    if sha256_hex((d / "entries.json").read_bytes()) != chain["list_sha256"]:
        raise RaffleError("entries.json changed after close! restore it with git (git checkout -- docs/)")
    doc = load_json(d / "entries.json")
    if "prizes" in doc:
        raise RaffleError("this prize bag was made in the dashboard; pull from it there")
    box_address = load_json(BOX_JSON)["address"]

    left = len(entries_left(doc["entries"], chain["draws"]))
    if left == 0:
        print("The bag is empty." if doc["mode"] == "prize-bag" else "Everyone has been drawn.")
        return
    if doc["mode"] == "prize-bag" and a.count != 1:
        raise RaffleError("prize bag: one pick per call (no --count)")
    if not 1 <= a.count <= left:
        raise RaffleError(f"--count must be 1 to {left} (entries left)")

    box = open_box(a.emu)
    try:
        for _ in range(a.count):
            record = draw_once(box, a.slug, chain, doc, box_address)
            show_result(doc["mode"], record)
            print(f"verify: {draw_url(a.slug, record)}\n")
    finally:
        update_index()  # even if a later draw fails, list the ones that were saved
    if doc["mode"] == "prize-bag" and not entries_left(doc["entries"], chain["draws"]):
        print("The bag is now empty.")
    print(f"saved in {(d / 'draws.json').relative_to(REPO)}; push it so others can check the chain:")
    print(f'  git add docs/raffles && git commit -m "Draws for {a.slug}" && git push')
    url = draw_url(a.slug, record)  # the last draw
    print(f"\nscan to verify draw {record['draw']}:")
    show_qr(url)
    webbrowser.open(url)


# ------------------------------------------------------------------------------------------- address
def get_address(box: TcpBox | HidBox) -> tuple[str, bytes]:
    """The box's signing address and public key."""
    _, reply = call(box, TYPE_CUSTOM, {1: 1, 2: keypath(SIGNING_PATH)})  # command 1: get-address
    public_key, address = reply[2], reply[3]
    # don't take the address on trust: it must be the one of the public key next to it
    if ethlib.checksum(ethlib.keccak256(public_key[1:])[12:]) != address:
        raise VerifyError("the box's address doesn't match its public key")
    return address, public_key


def cmd_address(a: argparse.Namespace) -> None:
    address, public_key = get_address(open_box(a.emu))
    if BOX_JSON.exists():
        old = load_json(BOX_JSON)["address"]
        if old.lower() != address.lower() and not a.force:
            raise RaffleError(
                f"docs/box.json has another box ({old}); raffles drawn with it can only be checked against "
                "that address. Use --force to replace it anyway."
            )
    write_pretty(BOX_JSON, {"address": address, "path": SIGNING_PATH, "public_key": "0x" + public_key.hex()})
    print(f"box address: {address}\nwritten to {BOX_JSON.relative_to(REPO)}")


# ------------------------------------------------------------------------------------------- display
def bold(s: str) -> str:
    return f"\033[1m{s}\033[0m" if sys.stdout.isatty() else s


def show_result(mode: str, record: dict) -> None:
    """The result in a big box, letters spaced out, so a room can read it off a projector."""
    label = "PRIZE" if mode == "prize-bag" else "WINNER"
    name = record["entry"]["name"]
    lines = [f"{label}   (draw {record['draw']}, pick {record['pick']} of {record['remaining']})", "", " ".join(name.upper())]
    width = max(len(line) for line in lines) + 6
    print("\n╔" + "═" * width + "╗")
    for line in lines:
        print("║   " + bold(line.ljust(width - 3)) + "║")
    print("╚" + "═" * width + "╝\n")


def show_qr(url: str) -> None:
    try:
        import qrcode
    except ImportError:
        print("(pip install qrcode to show a QR code here)")
        return
    # draw links are long: the lowest error correction keeps the code as small as possible
    qr = qrcode.QRCode(border=1, error_correction=qrcode.constants.ERROR_CORRECT_L)
    qr.add_data(url)
    qr.make()
    width = qr.modules_count + 2  # one character per module, plus the border
    if sys.stdout.isatty() and shutil.get_terminal_size().columns < width:
        print(f"(QR code needs a terminal {width} columns wide: widen the window, or make the font smaller)")
        return
    qr.print_ascii(invert=True)


# ------------------------------------------------------------------------------------------- command line
def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Host tool for the Dabao Raffle Box (see the top of this file).")
    sub = ap.add_subparsers(dest="command", required=True)

    p = sub.add_parser("import", help="winners raffle: display names from a form export (CSV)")
    p.add_argument("file")
    p.add_argument("--raffle", required=True, help="raffle name, 1 to 64 characters")
    p.add_argument("--column", help="CSV column with the names (default: 'Display name', 'Name', ...)")
    p.add_argument("--slug", help="folder name under docs/raffles (default: from the raffle name)")
    p.set_defaults(run=cmd_import)

    p = sub.add_parser("bag", help="prize bag: one prize per line, plus blanks")
    p.add_argument("file")
    p.add_argument("--raffle", required=True, help="raffle name, 1 to 64 characters")
    p.add_argument("--blanks", type=int, default=0, help='number of "Blank" entries to add')
    p.add_argument("--slug", help="folder name under docs/raffles (default: from the raffle name)")
    p.set_defaults(run=cmd_bag)

    p = sub.add_parser("close", help="freeze the list and print its SHA-256")
    p.add_argument("slug")
    p.set_defaults(run=cmd_close)

    p = sub.add_parser("draw", help="draw with the box")
    p.add_argument("slug")
    p.add_argument("--count", type=int, default=1, help="winners mode: picks in a row (default 1)")
    p.add_argument("--emu", action="store_true", help="use the emulator (TCP) instead of USB")
    p.set_defaults(run=cmd_draw)

    p = sub.add_parser("address", help="fetch the box's signing address into docs/box.json")
    p.add_argument("--emu", action="store_true", help="use the emulator (TCP) instead of USB")
    p.add_argument("--force", action="store_true", help="replace a different address in docs/box.json")
    p.set_defaults(run=cmd_address)

    a = ap.parse_args(argv)
    try:
        a.run(a)
    except RaffleError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
