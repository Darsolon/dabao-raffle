"""Tests for raffle.py (run: python -m pytest host/). No box needed: the signed draw below was
recorded from the emulator."""
from __future__ import annotations

import base64
import hashlib
import json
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


def test_show_request() -> None:
    sent: list[bytes] = []

    class Box:
        def exchange(self, data: bytes) -> bytes:
            sent.append(data)
            return b"\x04\xa0"  # type 0x04, empty map

    raffle.show(Box(), "green", 3000)
    assert sent == [bytes.fromhex("00000014" "04" "a2" "65") + b"color\x65green\x62ms\x19\x0b\xb8"]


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


def test_import_close_flow(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(raffle, "REPO", tmp_path)
    monkeypatch.setattr(raffle, "RAFFLES", tmp_path / "docs" / "raffles")
    form = tmp_path / "form.csv"
    form.write_text("﻿Email,Name\na@x,Alice\nb@x,\nc@x,Bob\n", encoding="utf-8")
    assert raffle.main(["import", str(form), "--raffle", "Test Night"]) == 0
    d = tmp_path / "docs" / "raffles" / "test-night"
    assert [e["name"] for e in json.loads((d / "entries.json").read_text())["entries"]] == ["Alice", "Bob"]

    assert raffle.main(["close", "test-night"]) == 0
    data = (d / "entries.json").read_bytes()
    assert json.loads((d / "draws.json").read_text())["list_sha256"] == hashlib.sha256(data).hexdigest()
    assert raffle.main(["import", str(form), "--raffle", "Test Night"]) == 1  # closed: can't change
    index = json.loads((tmp_path / "docs" / "raffles" / "index.json").read_text())["raffles"]
    assert [(r["slug"], r["entries"], r["draws"]) for r in index] == [("test-night", 2, 0)]


def test_draw_link_carries_the_signed_draw() -> None:
    message = MESSAGE.replace("TBC", "Grüße 🎟")
    url = raffle.draw_url("tbc", {"draw": 12, "message": message, "signature": "0x" + SIGNATURE.hex(), "pick": 4})
    slug, number, data = url.removeprefix(raffle.SITE + "/verify.html#").split("/")
    assert (slug, number) == ("tbc", "12")
    assert "=" not in data
    decoded = json.loads(base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)))
    assert decoded == {"message": message, "signature": "0x" + SIGNATURE.hex()}
