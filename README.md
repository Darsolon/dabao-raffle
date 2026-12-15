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
4. The verify page rebuilds the signed texts in the phone's browser and checks that the board in
   [`docs/box.json`](docs/box.json) signed them. It needs no backend.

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
connector) to start the app, open the live page and click *Connect Dabao*.

Backup without a browser: `host/raffle.py` makes the same draws and links from the command line.

```sh
pip install -r host/requirements.txt
python host/raffle.py import names.csv --raffle "Friday raffle"
python host/raffle.py draw friday-raffle
```

## Build the firmware

Check out btchip's [xous-core](https://github.com/btchip/xous-core) and
[ethereum-app](https://github.com/btchip/ethereum-app) (branch `devcon8-workshop`) next to this repository,
then run `raffle-app/build.sh image`. Plug the board in and copy `loader.uf2`, `xous.uf2` and `apps.uf2` to
the `BAOCHIP` drive. Details and the USB protocol: [`raffle-app/`](raffle-app).

## Credits

The firmware is based on [btchip/ethereum-app](https://github.com/btchip/ethereum-app)
(`dabao-app-eth-burner`), Apache-2.0. The site includes [ethers](https://github.com/ethers-io/ethers.js) and
[qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator), both MIT.
