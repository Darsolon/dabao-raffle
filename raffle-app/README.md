# Raffle box for dabao

`raffle-box` turns a bare [dabao](../../xous-core/apps-dabao/README.md) (Xous on a bao1x, no screen) into a
verifiable raffle box. It draws picks from the chip TRNG and signs each draw with a device key, so anyone can
check afterwards that a draw came from the box, and in which order. Forked from btchip's
`dabao-app-eth-burner`.

The host talks to it over a single vendor-defined USB HID interface (xous-core's
`--feature usb-bao1x/generic-hid`) or, in the emulator, over a TCP socket. Messages are
`length (u32 BE) || type || CBOR`; see [`protocol.cddl`](protocol.cddl).

* **It signs nothing but its own draws.** The burner's ERC-4527 path (transactions, EIP-712, arbitrary
  EIP-191 messages) is removed; message type `0x01` is answered with `unsupported`. Only get-version,
  get-address, DRAW and SHOW remain.
* **DRAW** (type `0x03`): the host sends the raffle's mode (`winners` or `prize-bag`), name, the SHA-256 of
  the participant list, `total`, `remaining` and the SHA-256 of the previous draw's message (or null). The
  box takes 32 bytes from the TRNG (domain `raffle/v1`), increments its draw counter and stores it, then
  computes `pick = int(random) mod remaining + 1`. It signs this text as an EIP-191 personal message with the
  key at `m/44'/60'/0'/0/0`:

  ```text
  Dabao Raffle Box v1
  mode: winners
  raffle: TBC Sponsor Night
  list-sha256: <64 hex>
  total: 42
  remaining: 41
  prev: <64 hex sha256 of previous signed message, or none>
  draw: 7
  random: <64 hex>
  pick: 17
  ```

  The lines are separated by LF, with no trailing newline. Hex is lowercase, without `0x`. The reply holds
  the message, the 65-byte `r || s || v` signature and the address.
* **SHOW** (type `0x04`): `{"color": "green" | "red" | "off", "ms": uint}` lights a result LED for `ms`
  milliseconds: green on PB4, red on PB5, active high (pin, series resistor, LED, GND; 8 mA drive
  strength). It is answered at once, a newer SHOW replaces the one still showing, and it signs nothing and
  uses no draw number. The emulator writes a log line instead.
* **Draw numbers never repeat.** The counter is stored before anything is signed, in keystore application
  slot 134 (a magic, the u64 and a SHA-256 check). A request that fails validation consumes no number; a
  failure after the counter is stored leaves a gap. A damaged counter slot makes every draw fail rather than
  restart at 1.
* The raffle name can be any name or alias of 1 to 64 characters (an emoji or `ü` counts as one). It
  can't be only spaces, start or end with a space, or contain line breaks or other control characters,
  because it has to show up exactly as typed on its one line of the signed text.
* On the first boot it creates a random seed (32 bytes of BIP-39 entropy) from the chip TRNG. The seed is
  stored in keystore application slots 132 (entropy) and 133 (`RAFSEED1` and a SHA-256 check, written
  last); later boots load it. The seed is never shown or exported. If slot 133 already holds something
  else, such as a seed from btchip's eth-burner, the box refuses to start rather than overwrite that key:
  erase slots 132..134 first.
* The signing address is logged at boot (serial console), along with the number of draws so far.
* In the emulator, the seed lives in a host file: `target/raffle-box-seed.bin` in this crate, or
  `$RAFFLE_BOX_SEED`. The counter lives in `target/raffle-box-counter.bin` or `$RAFFLE_BOX_COUNTER`.
  Delete both files for a fresh box. On the device, a new box needs slots 132..134 erased.

## Build and run

With xous-core checked out next to `ethereum-app` and the Xous toolchain installed
(`cargo xtask install-toolkit` in xous-core):

```sh
./build.sh               # host and device binaries (or ./build.sh emu / ./build.sh device)
cargo test --release     # unit tests (host)
cargo fmt                # uses rustfmt.toml (xous-core's style, stable options only)

# emulator: only the base services (ticktimer, log, names)
cd ../../xous-core
cargo xtask dabao-emu ../dabao-raffle/raffle-app/target/release/raffle-box
# in another terminal, from this directory
tools/raffle_client.py get-version
tools/raffle_client.py get-address
tools/raffle_client.py draw --raffle "TBC Sponsor Night" --list participants.txt --total 42 --remaining 42 \
    --out draw1.txt --expect <the address logged at boot>
tools/raffle_client.py draw --raffle "TBC Sponsor Night" --list participants.txt --total 42 --remaining 41 \
    --prev draw1.txt --out draw2.txt --expect <address>
tools/raffle_client.py show green --ms 3000

# device image: the app path must come before the flags
cargo xtask dabao ../dabao-raffle/raffle-app/target/riscv32imac-unknown-xous-elf/release/raffle-box \
    --feature usb-bao1x/generic-hid
tools/raffle_client.py --hid get-address    # needs `pip install hidapi`
```

`tools/raffle_client.py draw` checks the reply independently of the device. It confirms that the text has
exactly the format above and echoes the request, recomputes `pick` from `random`, and recovers the signer
from the EIP-191 signature (`tools/ethlib.py`: Keccak-256 and secp256k1 recovery, no dependencies). It also
prints the message's SHA-256, which is the next draw's `prev`. `--hid` uses `hidapi` and opens VID 0x1d50 /
PID 0x6197. `RAFFLE_BOX_PORT` changes the emulator's TCP port (default 7600).

## Hardware tests

So far the raffle box has only run in the emulator. The checks to run on a real board are in xous-core's
[apps-dabao/HARDWARE-TESTS.md](../../xous-core/apps-dabao/HARDWARE-TESTS.md); in addition, check that the
draw counter survives a power cycle, and that `show green` and `show red` light the LEDs on PB4 and PB5.

## Layout

| Path | Role |
|---|---|
| `src/main.rs` | seed and draw-counter storage (keystore slots or host files), request handling, signing |
| `src/raffle.rs` | the draw: pick computation and signed text format (unit tested) |
| `src/leds.rs` | the result LEDs: GPIO (device) or log lines (emulator) |
| `src/protocol.rs` | framing, CBOR requests and replies, HID chunking (unit tested) |
| `src/transport.rs` | HID (device) and TCP (emulator) transports; answers get-version |
| `protocol.cddl` | protocol definition |
| `tools/raffle_client.py`, `tools/ethlib.py` | host client and its Ethereum helpers |
