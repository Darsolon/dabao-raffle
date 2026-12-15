"""Tests for raffle.py (run: python -m pytest host/). No box needed: the signed draw below was
recorded from the emulator."""
from __future__ import annotations

import base64
import hashlib
import json
import zlib
from pathlib import Path

import pytest

import raffle

# A real reply from the emulator (first draw of a 4-entry winners raffle).
BOX = "0xc0C9DbB3Fd3B54468102149ba99bBf2e21209bB2"
LIST = "6bf2f4b191dc2c2a418e3334b1638629d9a6af9644464b521a1be699a8c0d504"
MESSAGE = (
    "Dabao Raffle Box v1\nmode: winners\nraffle: TBC Sponsor Night\n"
    f"list-sha256: {LIST}\ntotal: 4\nremaining: 4\nprev: none\ndraw: 1\n"
    "random: 454ef44d55a83d9a1cdca14c75f921ca751eede534bba9fc524f8439baf335f3\npick: 4"
)
SIGNATURE = bytes.fromhex(
    "ea2d2016a5e397daa69fdda77b76c8a87b4a6e568de5114aa234c1dd9908daa8"
    "12b2ff460ba1177fe5d05c8903c32659203ac948084f4c71822fcbb0647c21e81c"
)
EXPECTED = {
    "mode": "winners",
    "raffle": "TBC Sponsor Night",
    "list-sha256": LIST,
    "total": "4",
    "remaining": "4",
    "prev": "none",
}


def reply(message: str = MESSAGE, signature: bytes = SIGNATURE, address: str = BOX) -> dict:
    return {"message": message, "signature": signature, "address": address}


def test_a_genuine_draw_passes() -> None:
    fields = raffle.check_reply(reply(), EXPECTED, BOX, last_draw=0)
    assert (fields["draw"], fields["pick"]) == ("1", "4")
    # the address check doesn't depend on letter case
    raffle.check_reply(reply(address=BOX.lower()), EXPECTED, BOX.upper().replace("0X", "0x"), 0)


@pytest.mark.parametrize(
    "bad, why",
    [
        (reply(message=MESSAGE.replace("pick: 4", "pick: 3")), "edited pick"),
        (reply(message=MESSAGE.replace("Sponsor", "Sponsors")), "other raffle"),
        (reply(message=MESSAGE + "\n"), "trailing newline"),
        (reply(message=MESSAGE.replace("\n", "\r\n")), "CRLF"),
        (reply(signature=SIGNATURE[:64] + bytes([29])), "bad v"),
        (reply(signature=SIGNATURE[:-1]), "short signature"),
        (reply(signature=bytes([SIGNATURE[0] ^ 1]) + SIGNATURE[1:]), "other signature"),
        (reply(address="0x" + "11" * 20), "other address"),
        ({"message": MESSAGE}, "missing fields"),
    ],
)
def test_tampered_draws_fail(bad: dict, why: str) -> None:
    with pytest.raises(raffle.VerifyError):
        raffle.check_reply(bad, EXPECTED, BOX, last_draw=0)


def test_draw_must_match_the_request_and_move_forward() -> None:
    with pytest.raises(raffle.VerifyError, match="remaining"):
        raffle.check_reply(reply(), {**EXPECTED, "remaining": "3"}, BOX, 0)
    with pytest.raises(raffle.VerifyError, match="draw number"):
        raffle.check_reply(reply(), EXPECTED, BOX, last_draw=1)
    with pytest.raises(raffle.VerifyError):
        raffle.check_reply(reply(), EXPECTED, "0x" + "22" * 20, 0)


def test_pick_maps_to_the_entries_still_left() -> None:
    entries = [{"id": i, "name": n} for i, n in enumerate(["A", "B", "C", "D"], start=1)]
    draws = [{"entry": entries[3]}, {"entry": entries[0]}]  # D and A already drawn
    assert [e["name"] for e in raffle.entries_left(entries, draws)] == ["B", "C"]


def test_canonical_bytes() -> None:
    doc = {"mode": "winners", "entries": [{"name": "Grüße 🎟", "id": 1}]}
    data = raffle.canonical_bytes(doc)
    assert data == '{"entries":[{"id":1,"name":"Grüße 🎟"}],"mode":"winners"}'.encode()
    assert hashlib.sha256(data).hexdigest() == hashlib.sha256(raffle.canonical_bytes(json.loads(data))).hexdigest()


def test_names_and_slugs() -> None:
    assert raffle.slugify("TBC Sponsor Night") == "tbc-sponsor-night"
    assert raffle.slugify("  Grüße — Party!! 2027 ") == "grusse-party-2027"
    raffle.check_raffle_name("Bob")
    for bad in ["", " TBC", "TBC ", "a\nb", "x" * 65]:
        with pytest.raises(raffle.RaffleError):
            raffle.check_raffle_name(bad)
    assert raffle.clean_entry("  Ada \n Lovelace ") == "Ada Lovelace"


def test_name_column() -> None:
    assert raffle.pick_column(["Timestamp", "Email", "Display name"], None) == "Display name"
    assert raffle.pick_column(["Email", "Nick"], "Nick") == "Nick"
    with pytest.raises(raffle.RaffleError):
        raffle.pick_column(["Timestamp", "Email"], None)


def test_import(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(raffle, "RAFFLES", tmp_path / "data")
    form = tmp_path / "form.csv"
    form.write_text("\ufeffEmail,Name\na@x,Alice\nb@x,\nc@x,Bob\n", encoding="utf-8")
    assert raffle.main(["import", str(form), "--raffle", "Test Night"]) == 0
    d = tmp_path / "data" / "test-night"
    data = (d / "entries.json").read_bytes()
    assert [e["name"] for e in json.loads(data)["entries"]] == ["Alice", "Bob"]
    assert json.loads((d / "draws.json").read_text())["list_sha256"] == hashlib.sha256(data).hexdigest()
    assert raffle.main(["import", str(form), "--raffle", "Test Night"]) == 1  # never overwritten


def test_a_drawn_blank_goes_back_into_the_bag() -> None:
    items = raffle.list_items({"prizes": [{"name": "Hoodie", "amount": 1}], "blanks": 1})
    draws = [{"entry": items[1]}, {"entry": items[0]}]
    assert raffle.entries_left(items, draws, bag=True) == [items[1]]


def test_link_keeps_the_participants_private() -> None:
    entries = [{"id": i, "name": n} for i, n in enumerate(["Ann", "Bob", "Cem", "Dana"], start=1)]
    record = {"draw": 1, "message": MESSAGE, "signature": "0x" + SIGNATURE.hex(), "entry": entries[3], "address": BOX}
    chain = {"raffle": "TBC Sponsor Night", "list_sha256": LIST, "draws": [record]}
    data = raffle.draw_url(chain, {"mode": "winners", "entries": entries}).removeprefix(raffle.SITE + "/verify.html#")
    raw = base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))
    size = int.from_bytes(raw[2:5], "big")
    body = zlib.decompress(raw[5 : 5 + size], -15) if raw[1] else raw[5 : 5 + size]
    assert json.loads(body) == {"n": "TBC Sponsor Night", "h": LIST, "t": 4, "w": ["Dana"], "a": BOX[2:].lower()}
    assert raw[-65:] == SIGNATURE and len(raw) == 5 + size + 101


@pytest.mark.parametrize("address", [BOX, "0x" + "11" * 20])
def test_a_raffle_stays_with_its_first_box(address: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Any box can start a raffle, not only the one in docs/box.json. Later draws must come from the same one."""
    asked: list[str] = []

    class Box:
        def close(self) -> None:
            pass

    def fake_draw(box: Box, mode: str, chain: dict, total: int, left: list[dict], box_address: str) -> dict:
        asked.append(box_address)
        return {"draw": 2, "pick": 1, "remaining": 1, "entry": left[0], "message": MESSAGE, "signature": "0x" + SIGNATURE.hex(), "address": box_address}

    monkeypatch.setattr(raffle, "RAFFLES", tmp_path)
    monkeypatch.setattr(raffle, "open_box", lambda emu: Box())
    monkeypatch.setattr(raffle, "get_address", lambda box: (address, b""))
    monkeypatch.setattr(raffle, "request_draw", fake_draw)
    raffle.start_raffle("Own box", {"mode": "winners", "entries": [{"id": 1, "name": "Ann"}, {"id": 2, "name": "Bob"}]})
    assert raffle.main(["draw", "own-box"]) == 0
    monkeypatch.setattr(raffle, "get_address", lambda box: ("0x" + "22" * 20, b""))  # another box is plugged in
    assert raffle.main(["draw", "own-box"]) == 0
    assert asked == [address, address]
