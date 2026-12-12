#!/usr/bin/env python3
"""Dashboard for the Dabao Raffle Box: set up a raffle, draw it on a projector, publish the results.

    pip install -r host/requirements.txt
    python host/dashboard/server.py [--emu] [--port 5000] [--box-button]      then open http://localhost:5000

How it fits together (Flask in four sentences):
  * The browser asks for an address like /bag/new. Flask looks for the function below whose
    @app.get("...") or @app.post("...") line has that address (a "route") and calls it.
  * GET routes return a page: render_template("x.html", name=value) fills in templates/x.html.
  * POST routes do something (create a raffle, draw, publish) and return JSON, which the page's
    JavaScript reads.
  * Files in static/ (CSS, JavaScript, logo) are sent as they are.

Files on disk, one folder per raffle, never committed:
  host/data/SLUG/entries.json     the list; its SHA-256 goes into every draw, so it never changes
  host/data/SLUG/draws.json       {"raffle", "list_sha256", "closed_at", "places", "draws": [...]}
  host/data/SLUG/published.json   how many draws were published so far
Publish copies the first two to docs/raffles/SLUG/, commits and pushes.
"""
from __future__ import annotations

import argparse
import os
import re
import struct
import subprocess
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from flask import Flask, Response, jsonify, render_template, request, url_for
from werkzeug.exceptions import HTTPException
from werkzeug.serving import make_server

HOST_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HOST_DIR))  # so `import raffle` finds host/raffle.py
import raffle  # noqa: E402
from raffle import RaffleError  # noqa: E402

DATA = HOST_DIR / "data"
BLANK = "Blank"
# The longest link a QR code can hold (2953 bytes), with a little room.
MAX_QR_LINK = 2900
SHOW_MS = 3000  # how long the box's green or red LED is lit after a pull

app = Flask(__name__)
app.config.update(EMU=False, BOX_BUTTON=False, MAX_CONTENT_LENGTH=10 * 1024 * 1024)  # CSV up to 10 MB

# Flask answers several requests at once, each in its own thread, but the box does one thing at a time.
# Whoever holds this lock may talk to it; the others wait.
BOX_LOCK = threading.Lock()


# ------------------------------------------------------------------------------------------- raffles on disk
class Raffle:
    """One raffle, as loaded from host/data/SLUG/."""

    def __init__(self, slug: str) -> None:
        if not re.fullmatch(r"[a-z0-9-]{1,100}", slug) or not (DATA / slug / "draws.json").exists():
            raise RaffleError(f"There is no raffle called {slug!r} here.")
        self.slug = slug
        self.dir = DATA / slug
        self.list_bytes = (self.dir / "entries.json").read_bytes()
        self.doc: dict = raffle.load_json(self.dir / "entries.json")
        self.chain: dict = raffle.load_json(self.dir / "draws.json")
        if raffle.sha256_hex(self.list_bytes) != self.chain["list_sha256"]:
            raise RaffleError("entries.json was changed after the raffle started. Restore it, or make a new raffle.")
        self.bag: dict | None = self.doc if "prizes" in self.doc else None
        self.mode = "prize-bag" if self.bag else "winners"
        self.entries = bag_items(self.bag) if self.bag else self.doc["entries"]

    @property
    def draws(self) -> list[dict]:
        return self.chain["draws"]

    def left(self) -> list[dict]:
        """What can still be drawn, in list order. A pick of p means the p-th of these.
        A drawn prize or person is out; a blank goes back into the bag."""
        taken = {d["entry"]["id"] for d in self.draws if not self.is_blank(d["entry"])}
        return [e for e in self.entries if e["id"] not in taken]

    def is_blank(self, entry: dict) -> bool:
        return self.bag is not None and entry["name"] == BLANK

    def done(self) -> bool:
        if self.bag:
            return all(self.is_blank(e) for e in self.left())  # no prizes left
        return len(self.draws) >= self.chain["places"]

    def published(self) -> int:
        path = self.dir / "published.json"
        return raffle.load_json(path)["draws"] if path.exists() else 0


def bag_items(bag: dict) -> list[dict]:
    """The bag as a numbered list: every prize `amount` times, in list order, then the blanks."""
    names = [p["name"] for p in bag["prizes"] for _ in range(p["amount"])] + [BLANK] * bag["blanks"]
    return [{"id": i, "name": n} for i, n in enumerate(names, start=1)]


def create(name: str, doc: dict, places: int | None = None) -> str:
    """Fix the list and start a raffle. Returns its slug."""
    raffle.check_raffle_name(name)
    slug = raffle.slugify(name)
    if not slug:
        raise RaffleError("The raffle name needs at least one letter or digit.")
    if (DATA / slug).exists() or (raffle.RAFFLES / slug).exists():
        raise RaffleError(f"There already is a raffle called {slug!r}. Pick another name.")
    data = raffle.canonical_bytes(doc)
    chain: dict[str, Any] = {
        "raffle": name,
        "list_sha256": raffle.sha256_hex(data),
        "closed_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "draws": [],
    }
    if places:
        chain["places"] = places
    (DATA / slug).mkdir(parents=True)
    (DATA / slug / "entries.json").write_bytes(data)
    raffle.write_pretty(DATA / slug / "draws.json", chain)
    return slug


def view(r: Raffle) -> dict:
    """Everything the live and results pages need to know about a raffle."""
    left = r.left()
    draws = []
    for i, d in enumerate(r.draws):
        draws.append(
            {
                "n": i + 1,
                "draw": d["draw"],
                "pick": d["pick"],
                "remaining": d["remaining"],
                "name": d["entry"]["name"],
                "ticket": d["entry"]["id"],
                "blank": r.is_blank(d["entry"]),
                "place": r.chain["places"] - i if not r.bag else None,  # place k first, 1st place last
                "url": verify_link(r, d),
                "qr": url_for("qr_code", slug=r.slug, n=i + 1),
            }
        )
    state = {
        "slug": r.slug,
        "raffle": r.chain["raffle"],
        "mode": r.mode,
        "listHash": r.chain["list_sha256"],
        "total": len(r.entries),
        "remaining": len(left),
        "places": r.chain.get("places"),
        "draws": draws,
        "done": r.done(),
        "published": r.published(),
        "boxButton": app.config["BOX_BUTTON"],
        "reel": sorted({e["name"] for e in left})[:80],  # names that flicker past before a reveal
    }
    if r.bag:
        ids_left = {e["id"] for e in left}
        prizes, first = [], 1
        for p in r.bag["prizes"]:
            ids = range(first, first + p["amount"])
            prizes.append({"name": p["name"], "amount": p["amount"], "left": sum(i in ids_left for i in ids)})
            first += p["amount"]
        state.update(prizes=prizes, blanks=r.bag["blanks"])
    return state


def verify_link(r: Raffle, record: dict) -> str:
    """The public link that checks this draw. A bag goes along in the link, unless the QR code
    couldn't hold it: then the phone can only check the list after publishing."""
    url = raffle.draw_url(r.slug, record, r.bag)
    return url if len(url) <= MAX_QR_LINK else raffle.draw_url(r.slug, record)


# ------------------------------------------------------------------------------------------- the box
def box_address() -> str | None:
    """The address draws must be signed by: docs/box.json, where the verify page looks too.
    The emulator has its own key, so there we go by whatever it says."""
    if app.config["EMU"] or not raffle.BOX_JSON.exists():
        return None
    return raffle.load_json(raffle.BOX_JSON)["address"]


def draw_next(r: Raffle) -> None:
    """One DRAW: ask the box, check its reply (raffle.py does both), save it. Call with BOX_LOCK held."""
    if r.done():
        raise RaffleError("This raffle is over: there is nothing left to draw.")
    expected = box_address()
    if not app.config["EMU"] and expected is None:
        raise RaffleError("docs/box.json is missing. Run: python host/raffle.py address")
    box = None
    try:
        box = raffle.open_box(app.config["EMU"])
        if expected is None:
            expected = r.draws[0]["address"] if r.draws else raffle.get_address(box)[0]
        record = raffle.request_draw(box, r.mode, r.chain, len(r.entries), r.left(), expected)
    except (OSError, struct.error, KeyError, IndexError, ValueError) as e:  # unplugged, timeout, garbage
        raise RaffleError(f"Lost the connection to the box ({e or type(e).__name__}). Check the cable and try again.")
    finally:
        if box:
            box.close()
    r.draws.append(record)
    raffle.write_pretty(r.dir / "draws.json", r.chain)  # on disk before anyone sees it


# ------------------------------------------------------------------------------------------- pages (GET)
@app.get("/")
def home() -> str:
    raffles = []
    for path in DATA.glob("*/draws.json"):
        r = Raffle(path.parent.name)
        raffles.append({**view(r), "closed_at": r.chain["closed_at"]})
    raffles.sort(key=lambda r: r["closed_at"], reverse=True)
    # raffles made with raffle.py on the command line only have their public page
    index = raffle.RAFFLES / "index.json"
    here = {r["slug"] for r in raffles}
    others = [r for r in raffle.load_json(index)["raffles"] if r["slug"] not in here] if index.exists() else []
    return render_template("home.html", raffles=raffles, others=others, site=raffle.SITE)


@app.get("/bag/new")
def bag_setup() -> str:
    return render_template("bag_setup.html")


@app.get("/winners/new")
def winners_setup() -> str:
    return render_template("winners_setup.html")


@app.get("/raffle/<slug>")
def live(slug: str) -> str:
    return render_template("live.html", state=view(Raffle(slug)))


@app.get("/raffle/<slug>/results")
def results(slug: str) -> str:
    return render_template("results.html", state=view(Raffle(slug)), site=raffle.SITE)


@app.get("/raffle/<slug>/qr/<int:n>.svg")
def qr_code(slug: str, n: int) -> Response:
    """The verify link of the raffle's n-th draw as a QR code, drawn as one SVG path."""
    import qrcode

    r = Raffle(slug)
    if not 1 <= n <= len(r.draws):
        raise RaffleError("There is no such draw.")
    # lowest error correction: the link is long, and this keeps the squares big
    qr = qrcode.QRCode(border=4, error_correction=qrcode.constants.ERROR_CORRECT_L)
    qr.add_data(verify_link(r, r.draws[n - 1]))
    rows = qr.get_matrix()  # True = dark square
    path = "".join(f"M{x} {y}h1v1h-1z" for y, row in enumerate(rows) for x, dark in enumerate(row) if dark)
    size = len(rows)
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" shape-rendering="crispEdges">'
        f'<rect width="{size}" height="{size}" fill="#fff"/><path d="{path}"/></svg>'
    )
    return Response(svg, mimetype="image/svg+xml")


@app.get("/api/box")
def box_status() -> Response:
    """Is the box there, and is it the right one? Home asks this after it has loaded."""
    expected = box_address()
    if not BOX_LOCK.acquire(timeout=1):
        return jsonify(address=expected, status="busy")
    box = None
    try:
        box = raffle.open_box(app.config["EMU"])
        address = raffle.get_address(box)[0]
    except (RaffleError, OSError, struct.error, KeyError, IndexError, ValueError) as e:
        return jsonify(address=expected, status="offline", error=str(e))
    finally:
        if box:
            box.close()
        BOX_LOCK.release()
    known = app.config["EMU"] or (expected is not None and address.lower() == expected.lower())
    return jsonify(address=address, expected=expected, status="ok" if known else "unknown")


# ------------------------------------------------------------------------------------------- actions (POST)
def whole_number(value: Any, what: str, low: int, high: int = raffle.MAX_TOTAL) -> int:
    try:
        n = int(str(value).strip())
    except ValueError:
        raise RaffleError(f"{what} must be a whole number.")
    if not low <= n <= high:
        raise RaffleError(f"{what} must be between {low} and {high}.")
    return n


@app.post("/bag")
def bag_create() -> Response:
    form = request.get_json()
    prizes: list[dict] = []
    for row in form["prizes"]:
        name = raffle.clean_entry(str(row["name"]))
        if not name:
            raise RaffleError("Every prize needs a name.")
        if name.casefold() == BLANK.casefold():
            raise RaffleError(f"A prize can't be called {BLANK!r}. Use the number of blanks below.")
        if any(p["name"] == name for p in prizes):
            raise RaffleError(f"{name!r} is in the list twice. Put both into one row.")
        prizes.append({"name": name, "amount": whole_number(row["amount"], f"The amount of {name!r}", 1)})
    if not prizes:
        raise RaffleError("Add at least one prize.")
    bag = {"prizes": prizes, "blanks": whole_number(form["blanks"], "The number of blanks", 0)}
    if raffle.list_info(bag)[1] > raffle.MAX_TOTAL:
        raise RaffleError(f"The bag can hold at most {raffle.MAX_TOTAL} items.")
    slug = create(raffle.clean_entry(str(form["raffle"])), bag)
    return jsonify(url=url_for("live", slug=slug))


def uploaded_list() -> dict:
    """The names in the uploaded CSV file, as a numbered list. The file itself (it may hold email
    addresses) is never saved: only the chosen column is kept."""
    file = request.files.get("csv")
    if not file:
        raise RaffleError("Choose a CSV file first.")
    columns, rows = raffle.read_csv(file.read())
    if not columns:
        raise RaffleError("This CSV file is empty.")
    column = request.form.get("column") or None
    if column is None:
        try:
            column = raffle.pick_column(columns, None)
        except RaffleError:
            pass  # no usual name: the page asks
    elif column not in columns:
        raise RaffleError(f"There is no column {column!r} in this file.")
    names = raffle.column_names(rows, column) if column else []
    if len(names) > raffle.MAX_TOTAL:
        raise RaffleError(f"At most {raffle.MAX_TOTAL} tickets, this file has {len(names)}.")
    doc = {"mode": "winners", "entries": [{"id": i, "name": n} for i, n in enumerate(names, start=1)]}
    return {
        "columns": columns,
        "column": column,
        "doc": doc,
        "sha256": raffle.sha256_hex(raffle.canonical_bytes(doc)),
        "duplicates": len(names) - len(set(names)),
        "emails": sum("@" in n for n in names),
    }


@app.post("/winners/preview")
def winners_preview() -> Response:
    """Show the list before anything is fixed. Nothing is saved."""
    return jsonify(uploaded_list())


@app.post("/winners")
def winners_create() -> Response:
    upload = uploaded_list()
    entries = upload["doc"]["entries"]
    if not entries:
        raise RaffleError("There are no names in this column.")
    if upload["sha256"] != request.form.get("sha256"):
        raise RaffleError("The list isn't the one shown on this page. Upload the file again.")
    places = whole_number(request.form.get("places"), "The number of winners", 1, len(entries))
    slug = create(raffle.clean_entry(request.form.get("raffle", "")), upload["doc"], places)
    return jsonify(url=url_for("live", slug=slug))


@app.post("/raffle/<slug>/draw")
def draw(slug: str) -> Response:
    """Draw once. The page sends how many draws it has `seen`. If there already is one more than that
    (a double click, or a page reloaded in the middle of a draw), it gets that one, not a new draw."""
    seen = whole_number(request.get_json()["seen"], "seen", 0)
    with BOX_LOCK:
        r = Raffle(slug)
        if seen > len(r.draws):
            raise RaffleError("This page is out of date. Reload it.")
        if seen == len(r.draws):
            draw_next(r)
    return jsonify(view(r))


@app.post("/raffle/<slug>/show")
def show(slug: str) -> Response:
    """Light the box's LED for pull `n` of a prize bag: green for a prize, red for a blank. The page asks
    for this when it reveals the result, not when it is drawn, so the LED doesn't give it away."""
    r = Raffle(slug)
    n = whole_number(request.get_json()["n"], "n", 1)
    if not r.bag or n > len(r.draws):
        raise RaffleError("There is no such pull.")
    color = "red" if r.is_blank(r.draws[n - 1]["entry"]) else "green"
    if not BOX_LOCK.acquire(timeout=1):
        raise RaffleError("The box is busy.")
    box = None
    try:
        box = raffle.open_box(app.config["EMU"])
        raffle.show(box, color, SHOW_MS)
    except (OSError, struct.error, KeyError, IndexError, ValueError) as e:
        raise RaffleError(f"Lost the connection to the box ({e or type(e).__name__}).")
    finally:
        if box:
            box.close()
        BOX_LOCK.release()
    return jsonify(color=color)


@app.post("/raffle/<slug>/publish")
def publish(slug: str) -> Response:
    """Copy the raffle to docs/raffles/SLUG/, commit it and push. Only when something was drawn."""
    r = Raffle(slug)
    if not r.draws:
        raise RaffleError("Nothing was drawn yet, so there is nothing to publish.")
    expected = raffle.load_json(raffle.BOX_JSON)["address"]
    if any(d["address"].lower() != expected.lower() for d in r.draws):
        raise RaffleError("These draws weren't made by the box in docs/box.json (emulator?), so the public page would reject them.")
    branch = git("rev-parse", "--abbrev-ref", "HEAD").strip()
    if branch != "main":
        raise RaffleError(f"The public site is built from the main branch, but {branch!r} is checked out.")

    target = raffle.RAFFLES / slug
    target.mkdir(parents=True, exist_ok=True)
    (target / "entries.json").write_bytes(r.list_bytes)  # byte for byte, or the SHA-256 changes
    raffle.write_pretty(target / "draws.json", r.chain)
    raffle.update_index()  # the list of raffles on the public front page

    paths = [str(target), str(raffle.RAFFLES / "index.json")]
    git("add", "--", *paths)
    if git("status", "--porcelain", "--", *paths):  # empty when an earlier try got as far as the commit
        git("commit", "-m", f"Publish {slug}", "--", *paths)  # only these files, whatever else is staged
    git("push", "origin", "main")
    raffle.write_pretty(r.dir / "published.json", {"draws": len(r.draws)})
    return jsonify(url=f"{raffle.SITE}/verify.html#{slug}")


def git(*args: str) -> str:
    """Run a git command in the repository; an error becomes a message on the page."""
    try:
        done = subprocess.run(
            ["git", "-C", str(raffle.REPO), *args],
            capture_output=True,
            text=True,
            timeout=90,
            stdin=subprocess.DEVNULL,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},  # fail instead of waiting for a password
        )
    except subprocess.TimeoutExpired:
        raise RaffleError(f"git {args[0]} took too long. Is there an internet connection?")
    if done.returncode:
        raise RaffleError(f"git {args[0]} failed:\n{(done.stderr or done.stdout).strip()}")
    return done.stdout


# ------------------------------------------------------------------------------------------- errors, safety
@app.errorhandler(RaffleError)
def show_error(e: RaffleError) -> tuple[Any, int]:
    """Any RaffleError raised above ends up here: JSON for the page's JavaScript, else a page."""
    if request.method == "POST":
        return jsonify(error=str(e)), 400
    return render_template("error.html", message=str(e)), 404


@app.errorhandler(HTTPException)
def show_http_error(e: HTTPException) -> tuple[Any, int]:
    if request.method == "POST":
        return jsonify(error=e.description), e.code or 500
    return render_template("error.html", message=e.description), e.code or 500


@app.before_request
def only_from_this_computer() -> tuple[Any, int] | None:
    """Other websites open in the same browser must not be able to draw or publish."""
    origin = request.headers.get("Origin")
    local = urlsplit(f"//{request.host}").hostname in ("localhost", "127.0.0.1", "::1")
    if not local or (request.method == "POST" and origin and urlsplit(origin).netloc != request.host):
        return jsonify(error="Only this computer can use the dashboard."), 403
    return None


@app.context_processor
def for_every_template() -> dict:
    return {"emu": app.config["EMU"]}


# ------------------------------------------------------------------------------------------- start
def main() -> None:
    ap = argparse.ArgumentParser(description="Dashboard for the Dabao Raffle Box.")
    ap.add_argument("--emu", action="store_true", help="talk to the emulator over TCP instead of the box on USB")
    ap.add_argument("--port", type=int, default=5000)
    ap.add_argument(
        "--box-button",
        action="store_true",
        help="the box itself waits for a button press before it answers DRAW (needs firmware that does)",
    )
    a = ap.parse_args()
    app.config.update(EMU=a.emu, BOX_BUTTON=a.box_button)
    if a.box_button:
        raffle.TIMEOUT_S = 600  # the box answers when someone presses the button

    # "localhost" can mean 127.0.0.1 or ::1, so listen on both. On a Mac, AirPlay also sits on port
    # 5000; listening on these exact addresses goes before it.
    servers = []
    for host in ("127.0.0.1", "::1"):
        try:
            servers.append(make_server(host, a.port, app, threaded=True))
        except (OSError, SystemExit) as e:
            print(f"can't listen on {host} port {a.port} ({e}); try --port 5001", file=sys.stderr)
    if not servers:
        sys.exit(1)
    for s in servers:
        threading.Thread(target=s.serve_forever, daemon=True).start()
    print(f"Raffle dashboard{' (emulator)' if a.emu else ''}: http://localhost:{a.port}   (Ctrl+C stops it)")
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        print()


if __name__ == "__main__":
    main()
