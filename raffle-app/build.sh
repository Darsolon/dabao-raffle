#!/bin/bash
# Build the dabao raffle box.
# Expects xous-core checked out next to ethereum-app (../../xous-core) and the
# Xous toolchain installed (`cargo xtask install-toolkit` in xous-core).
#   ./build.sh emu     host binary for `cargo xtask dabao-emu`
#   ./build.sh device  riscv binary
#   ./build.sh image   riscv binary and the three UF2 files to copy to the board
#   ./build.sh         emu and device
set -e
cd "$(dirname "$0")"
what=${1:-all}
case "$what" in
    emu|device|image|all) ;;
    *) echo "usage: $0 [emu|device|image|all]" >&2; exit 2 ;;
esac
if [ "$what" = emu ] || [ "$what" = all ]; then
    cargo build --release
    echo "emulator binary: $(pwd)/target/release/raffle-box"
fi
if [ "$what" != emu ]; then
    cargo build --release --target riscv32imac-unknown-xous-elf --features board-dabao,bao1x
    device="$(pwd)/target/riscv32imac-unknown-xous-elf/release/raffle-box"
    echo "device binary: $device"
fi
if [ "$what" = image ]; then
    cd ../../xous-core
    out=target/riscv32imac-unknown-xous-elf/release
    # recent cargo versions nest build output one folder deeper than xtask expects
    mkdir -p $out/build
    [ -e $out/build/SVD_PATH ] || ln -sf utralib/SVD_PATH $out/build/SVD_PATH
    # the app path must come before the flags
    cargo xtask dabao "$device" --feature usb-bao1x/generic-hid
    echo "copy to the BAOCHIP drive: $(pwd)/$out/{loader,xous,apps}.uf2"
fi
