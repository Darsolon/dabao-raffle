# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Host (primary):** a TUM Blockchain Club (TBC) member running a raffle at a club event. They collect participants or prizes, connect the Dabao and draw in front of people.
- **Attendees:** they join by phone, watch the draw, and can check the result on their own phone.

The product is for TBC only. Other organisers are not a target audience; the repository is public.

## Product Purpose

Run a raffle whose draws attendees can check for themselves. A Dabao board (Baochip-1x) picks with its hardware random number generator and signs the result; a QR code opens a page that verifies it.

## Positioning

The random number and the signature come from the same mostly open chip. The random number generator's design source (RTL) and the raffle firmware are public, so people can inspect where the randomness comes from instead of trusting the host's computer.

## Operating Context

Two settings matter equally:

- **Big screen:** the host's laptop is projected, the audience watches from a distance and scans codes from their seats.
- **Booth:** people walk up one at a time, for example for a prize-bag draw, and see the laptop up close.

Surfaces:

- **Draw page** (`docs/index.html`): host setup, signup code, drawing, result and verify code. Drawing needs Chrome or Edge on a computer (WebHID).
- **Signup page** (`docs/signup.html`): an attendee enters a display name on their phone.
- **Verify page** (`docs/verify.html`): opened from the QR code, works in any browser.

`host/raffle.py` is the command-line backup for the host.

## Capabilities and Constraints

- **Winners mode:** names are typed, pasted, imported from CSV or collected by phone signup. The host sets the number of winners.
- **Prize-bag mode:** draws prizes by amount, with optional blanks. A drawn blank goes back in.
- The raffle in progress and an open signup survive a page reload.
- Only the board draws. The name animation is suspense; the winner is already drawn and signed.
- Draws are chained: each signature includes the hash of the previous draw. The verify page warns when draw numbers skip.
- Winners links contain the winners' names and list positions, not the rest of the list. The signature covers the position, not the name; the saved list file lets someone check the name too.
- The signature shows the list didn't change after the first draw, not who signed up. The host can edit the list before starting.
- The chip is mostly open: its bus fabric, USB interface and analog blocks are not.
- Verify codes get denser with each draw and must stay scannable. Links that are too long for a QR code are shared as links.
- Signup needs Supabase; drawing and verifying don't.
- Current implementation: plain HTML, CSS and JavaScript in `docs/`, served by GitHub Pages without a build step, with a strict Content Security Policy.

Terminology: Dabao (the board), draw, winner, participant, prize bag, blank, host, verify link, list file.

## Brand Commitments

- Product name: Dabao Raffle.
- The TUM Blockchain Club name and logo (`docs/tbc-logo.png`, black on transparent) stay.

## Evidence on Hand

- Live site: https://darsolon.github.io/dabao-raffle/
- Firmware source: `raffle-app/`
- Random number generator RTL: https://github.com/baochip/baochip-1x/tree/main/rtl/modules/crypto_trng/rtl
- The board's signing address: `docs/box.json`
- No testimonials, usage numbers, event photos or security audit of the raffle are on hand. Don't invent any.

## Product Principles

1. The result and the way to check it belong together: every successful draw offers verification at once.
2. Claim only what the signature and the chip prove.
3. Work equally well from the back of a room and at arm's length.
4. Keep the event going: typing names still works when signup doesn't, and a reload loses nothing.

## Accessibility & Inclusion

No formal standard has been set. The site already honours reduced motion, shows keyboard focus and announces results to screen readers.
