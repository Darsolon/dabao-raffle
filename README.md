# Dabao Raffle

A raffle you can check. A [Dabao](https://www.crowdsupply.com/baochip/dabao) board (Baochip-1x) picks the
winner with its hardware random number generator and signs the result. Everyone can scan a QR code and verify
it on their phone.

**Live: https://darsolon.github.io/dabao-raffle/**

## Why an open chip?

Most raffles ask you to trust someone's computer. Here the random number and the signature come from a chip
whose [random number generator's design source (RTL)](https://github.com/baochip/baochip-1x/tree/main/rtl/modules/crypto_trng/rtl)
is public, and so is [our firmware](raffle-app). The chip is mostly open: its bus fabric, USB interface and
analog blocks are not.

## How it works

1. The draw page talks to the board over USB (WebHID). It sends the raffle's name, the SHA-256 of the
   participant list and how many entries are left.
2. The board takes 32 random bytes, computes `pick = random mod remaining + 1`, raises its draw counter, and
   signs all of it together with the hash of the previous draw (EIP-191).
3. The page shows a QR code at once. The link holds the draws, the signatures, the winners' names and
   positions, and the list's hash. The other names stay private.
4. The verify page rebuilds the signed texts in the phone's browser and checks them against the address of the
   board that signed, which is in the link. It needs no backend.

**Which board:** any Dabao with our firmware works. The verify page shows the address that signed, and whether
it is our official demo box, the one in [`docs/box.json`](docs/box.json). For any other address, the signature
shows that nothing was changed, but not that the key is in a Dabao: compare the address with the one the draw
page shows for that board.

**What the signature covers:** the winner's number on the list, not the name. To check the name as well, open
the list file ("Save list file" on the draw page) on the verify page; its hash must match. If a draw number is
missing between two draws, the verify page says so.

A QR code holds about 19 prize-bag draws. Before it runs out of room, the raffle continues as "part 2" with the
prizes that are left. Each part is signed as its own raffle, so the signatures don't prove that a part holds
exactly what was left of the one before. The board's draw numbers continue without a gap if nothing was drawn
in between.

## Signup

Attendees can scan a code on the draw page and add their own name. The names wait in a small Supabase
database until the host starts the raffle. Then the host's browser takes the final list, and the Dabao signs
its SHA-256 with every draw. Drawing and verifying never contact the database, and the host can always type
or paste names or import a CSV instead.

To use your own project, run [`supabase/schema.sql`](supabase/schema.sql) in its SQL editor and put its URL and
publishable key into [`docs/js/config.js`](docs/js/config.js). With empty values, signup is hidden.

The signature shows the list didn't change after the first draw. It doesn't show who signed up: the host can
edit the list before starting.

## Run a raffle

You need Chrome or Edge on a computer. Plug the board in, **press PROG** (the button next to the USB
connector) to start the app, open the live page and click *Connect board*.

Backup without a browser: `host/raffle.py` makes the same draws and links from the command line.

```sh
pip install -r host/requirements.txt
python host/raffle.py import names.csv --raffle "Friday raffle"
python host/raffle.py draw friday-raffle
```

## Run it on your own Dabao

> [!WARNING]
> **Flashing this firmware can't be undone.** It is signed with the public developer key. The first time it
> starts, the chip **erases its factory secrets and switches to developer mode for good**
> ([boot chain](https://github.com/btchip/xous-core/blob/devcon8-workshop/bao1x-boot/BOOTCHAIN.md)). Flashing
> the original firmware again doesn't bring them back. In developer mode, anyone who gets hold of the board can
> also flash code that reads its raffle key. Don't use a board whose factory secrets you still need.

1. Install [Rust](https://rustup.rs), then get the sources next to each other and build the image:

   ```sh
   git clone https://github.com/Darsolon/dabao-raffle
   git clone -b devcon8-workshop https://github.com/btchip/xous-core
   git clone -b devcon8-workshop https://github.com/btchip/ethereum-app
   (cd xous-core && cargo xtask install-toolkit)   # the Rust target for Xous
   dabao-raffle/raffle-app/build.sh image
   ```

2. Plug the board in. It shows up as a drive called `BAOCHIP`. If it doesn't, hold PROG while plugging it in.
3. Copy `loader.uf2`, `xous.uf2` and `apps.uf2` from `xous-core/target/riscv32imac-unknown-xous-elf/release/`
   to the drive, and eject it.
4. Press PROG. On the first start the board makes its own signing key and keeps it across restarts.
5. Open the [live page](https://darsolon.github.io/dabao-raffle/) in Chrome or Edge, click *Connect board* and
   draw. The verify page shows "Signed by Dabao 0x…" with your board's address and says that it isn't the
   official demo box. You don't need to change `docs/box.json`.

If the board ran btchip's `eth-burner` before, our app doesn't start, because it won't overwrite that key.
Details and the USB protocol: [`raffle-app/`](raffle-app).

## Credits

The firmware is based on [btchip/ethereum-app](https://github.com/btchip/ethereum-app)
(`dabao-app-eth-burner`), Apache-2.0. The site includes [ethers](https://github.com/ethers-io/ethers.js) and
[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator), both MIT.
