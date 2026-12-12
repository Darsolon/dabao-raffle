"""Tests for the dashboard (run: python -m pytest host/). No box needed: draws come from a fake one."""
from __future__ import annotations

import io
import json
import subprocess
from pathlib import Path

import pytest
from flask.testing import FlaskClient

import server  # first: it makes `import raffle` work
import raffle  # noqa: I001

BOX = "0x" + "11" * 20


class FakeBox:
    def close(self) -> None:
        pass


@pytest.fixture
def picks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[int]:
    """Puts all files in a temporary folder; the fake box draws the picks a test puts in this list."""
    planned: list[int] = []

    def fake_draw(box: FakeBox, mode: str, chain: dict, total: int, left: list[dict], address: str) -> dict:
        pick, n = planned.pop(0), len(chain["draws"]) + 1
        return {"draw": n, "pick": pick, "remaining": len(left), "entry": left[pick - 1],
                "message": f"draw {n}", "signature": "0x00", "address": address}  # fmt: skip

    monkeypatch.setattr(server, "DATA", tmp_path / "host" / "data")
    monkeypatch.setattr(raffle, "REPO", tmp_path)
    monkeypatch.setattr(raffle, "RAFFLES", tmp_path / "docs" / "raffles")
    monkeypatch.setattr(raffle, "BOX_JSON", tmp_path / "docs" / "box.json")
    monkeypatch.setattr(raffle, "open_box", lambda emu: FakeBox())
    monkeypatch.setattr(raffle, "request_draw", fake_draw)
    raffle.write_pretty(raffle.BOX_JSON, {"address": BOX})
    return planned


@pytest.fixture
def client(picks: list[int]) -> FlaskClient:
    return server.app.test_client()


def new_bag(client: FlaskClient, prizes: list[tuple[str, int]], blanks: int) -> dict:
    rows = [{"name": n, "amount": str(a)} for n, a in prizes]
    return client.post("/bag", json={"raffle": "My Bag", "prizes": rows, "blanks": blanks}).get_json()


def draw(client: FlaskClient, slug: str, seen: int) -> dict:
    return client.post(f"/raffle/{slug}/draw", json={"seen": seen}).get_json()


def test_prizes_leave_the_bag_and_blanks_stay(client: FlaskClient, picks: list[int]) -> None:
    assert new_bag(client, [("Hoodie", 2), ("Sticker", 1)], 2) == {"url": "/raffle/my-bag"}
    data = (server.DATA / "my-bag" / "entries.json").read_bytes()
    assert data == b'{"blanks":2,"prizes":[{"amount":2,"name":"Hoodie"},{"amount":1,"name":"Sticker"}]}'

    picks += [4, 1, 2, 1]  # of 5: a blank; of 5: Hoodie; of 4: Sticker; of 3: the other Hoodie
    seen = [draw(client, "my-bag", i) for i in range(4)]
    assert [s["draws"][-1]["name"] for s in seen] == ["Blank", "Hoodie", "Sticker", "Hoodie"]
    assert [s["remaining"] for s in seen] == [5, 4, 3, 2]
    assert [p["left"] for p in seen[1]["prizes"]] == [1, 1]
    assert [s["done"] for s in seen] == [False, False, False, True]
    assert "over" in draw(client, "my-bag", 4)["error"]


def test_the_led_is_green_for_a_prize_and_red_for_a_blank(
    client: FlaskClient, picks: list[int], monkeypatch: pytest.MonkeyPatch
) -> None:
    shown: list[tuple[str, int]] = []
    monkeypatch.setattr(raffle, "show", lambda box, color, ms: shown.append((color, ms)))
    new_bag(client, [("Hoodie", 1)], 1)
    picks += [2, 1]  # the blank, then the hoodie
    draw(client, "my-bag", 0)
    draw(client, "my-bag", 1)
    assert shown == []  # drawing alone doesn't give it away
    for n in (1, 2):
        client.post("/raffle/my-bag/show", json={"n": n})
    assert shown == [("red", server.SHOW_MS), ("green", server.SHOW_MS)]
    assert "no such pull" in client.post("/raffle/my-bag/show", json={"n": 3}).get_json()["error"]

    def unsupported(box: FakeBox, color: str, ms: int) -> None:
        raise raffle.RaffleError("the box refused: error 3 (unsupported)")

    monkeypatch.setattr(raffle, "show", unsupported)  # older firmware: an error, and the box is free again
    assert client.post("/raffle/my-bag/show", json={"n": 1}).status_code == 400
    assert not server.BOX_LOCK.locked()


def test_asking_twice_draws_once(client: FlaskClient, picks: list[int]) -> None:
    new_bag(client, [("Hoodie", 2)], 0)
    picks += [1, 1]
    assert len(draw(client, "my-bag", 0)["draws"]) == 1
    assert len(draw(client, "my-bag", 0)["draws"]) == 1
    assert "out of date" in draw(client, "my-bag", 5)["error"]


@pytest.mark.parametrize(
    "prizes, blanks, why",
    [
        ([], 1, "at least one prize"),
        ([(" ", 1)], 1, "needs a name"),
        ([("BLANK", 1)], 1, "can't be called"),
        ([("Mug", 1), ("Mug ", 1)], 1, "twice"),
        ([("Mug", 0)], 1, "between"),
        ([("Mug", 1)], -1, "between"),
        ([("Mug", 100_000)], 1, "at most"),
    ],
)
def test_bad_bags(client: FlaskClient, prizes: list, blanks: int, why: str) -> None:
    assert why in new_bag(client, prizes, blanks)["error"]
    assert not server.DATA.exists()


def upload(client: FlaskClient, url: str, csv: bytes, **fields: str) -> dict:
    return client.post(url, data={"csv": (io.BytesIO(csv), "form.csv"), **fields}).get_json()


def test_winners_from_csv(client: FlaskClient, picks: list[int]) -> None:
    csv = "Email;Name\na@x;Jörg\nb@x;\nc@x;Li\n".encode("cp1252")  # as German Excel saves it
    shown = upload(client, "/winners/preview", csv)
    assert (shown["column"], [e["name"] for e in shown["doc"]["entries"]]) == ("Name", ["Jörg", "Li"])
    assert upload(client, "/winners/preview", csv, column="Email")["emails"] == 3
    assert upload(client, "/winners/preview", b"a,b\n1,2\n")["column"] is None  # the page asks

    fields = {"raffle": "Night", "column": "Name", "sha256": shown["sha256"]}
    assert "isn't the one" in upload(client, "/winners", csv, **{**fields, "sha256": "0"}, places="2")["error"]
    assert "between 1 and 2" in upload(client, "/winners", csv, **fields, places="3")["error"]
    assert upload(client, "/winners", csv, **fields, places="2") == {"url": "/raffle/night"}
    assert "already is" in upload(client, "/winners", csv, **fields, places="2")["error"]
    assert b"@x" not in b"".join(p.read_bytes() for p in server.DATA.rglob("*.json"))  # no emails on disk

    picks += [2, 1]
    draw(client, "night", 0)
    end = draw(client, "night", 1)
    assert [(d["place"], d["name"]) for d in end["draws"]] == [(2, "Li"), (1, "Jörg")]
    assert end["done"]


def test_a_changed_list_is_refused(client: FlaskClient) -> None:
    new_bag(client, [("Mug", 1)], 1)
    path = server.DATA / "my-bag" / "entries.json"
    path.write_bytes(path.read_bytes().replace(b"Mug", b"Jug"))
    assert "changed after" in draw(client, "my-bag", 0)["error"]


def test_publish(client: FlaskClient, picks: list[int], tmp_path: Path) -> None:
    def git(*args: str) -> str:
        return subprocess.run(["git", "-C", str(tmp_path), *args], check=True, capture_output=True, text=True).stdout

    git("init", "-b", "main")
    git("config", "user.name", "Test")
    git("config", "user.email", "test@example.invalid")
    (tmp_path / "other.txt").write_text("not yours")
    git("add", "other.txt")  # staged by somebody else: must not end up in the commit

    new_bag(client, [("Mug", 1)], 1)
    url = "/raffle/my-bag/publish"
    assert "Nothing was drawn" in client.post(url).get_json()["error"]
    picks += [1]
    draw(client, "my-bag", 0)
    git("commit", "--allow-empty", "-m", "start", "--only")
    assert "git push failed" in client.post(url).get_json()["error"]  # no remote yet
    assert server.Raffle("my-bag").published() == 0

    git("init", "--bare", str(tmp_path / "remote.git"))
    git("remote", "add", "origin", str(tmp_path / "remote.git"))
    assert client.post(url).get_json()["url"].endswith("verify.html#my-bag")  # trying again works
    assert server.Raffle("my-bag").published() == 1
    files = git("ls-tree", "-r", "--name-only", "origin/main").split()
    assert files == ["docs/raffles/index.json", "docs/raffles/my-bag/draws.json", "docs/raffles/my-bag/entries.json"]
    index = json.loads((raffle.RAFFLES / "index.json").read_text())["raffles"]
    assert [(r["slug"], r["mode"], r["entries"], r["draws"]) for r in index] == [("my-bag", "prize-bag", 2, 1)]


def test_draws_of_another_box_are_not_published(client: FlaskClient, picks: list[int]) -> None:
    new_bag(client, [("Mug", 1)], 0)
    picks += [1]
    draw(client, "my-bag", 0)
    raffle.write_pretty(raffle.BOX_JSON, {"address": "0x" + "22" * 20})
    assert "weren't made by the box" in client.post("/raffle/my-bag/publish").get_json()["error"]


def test_only_this_computer(client: FlaskClient) -> None:
    assert client.get("/", headers={"Host": "evil.example"}).status_code == 403
    assert client.post("/bag", json={}, headers={"Origin": "http://evil.example"}).status_code == 403
    assert client.get("/raffle/../x").status_code == 404
    assert client.get("/raffle/nope").status_code == 404
