//! Raffle box for the dabao (no screen, no PIN): draws verifiable raffle
//! picks from the chip TRNG and signs each draw with a device key.
//!
//! The host talks to it over USB HID (a single vendor-defined interface) or,
//! in the emulator, a TCP socket; see `protocol.cddl`. It answers get-version,
//! get-address, DRAW and SHOW (two LEDs). It does not sign anything else: the only text it
//! signs is a draw it composed itself (`raffle::message`).
//!
//! A random seed is created on the first boot from the chip TRNG and kept in
//! the keystore's application slots; it is never shown. The draw counter is
//! kept in the next slot, so draw numbers never repeat, even across reboots.
mod leds;
#[allow(dead_code)] // error codes and helpers the raffle box doesn't use
mod protocol;
mod raffle;
mod transport;

use protocol::{ErrorCode, Request, TYPE_CUSTOM, TYPE_DRAW, TYPE_SHOW};
use sha2::{Digest, Sha256};
use signer_core::{DerivationPath, MessageKind, PersonalMessage, SignRequest};
use signer_signing::{PublicNode, SigningKey};
use std::sync::mpsc;
use zeroize::Zeroizing;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Persistent storage, in 32-byte slots.
/// * seed slot 0: the entropy (that of a 24-word BIP-39 phrase);
/// * seed slot 1: `MAGIC` and the first 24 bytes of SHA-256(entropy), written
///   last, so a seed is only used once it is completely stored;
/// * counter slot: the draw counter (see [`counter_slot`](super::counter_slot)).
mod store {
    pub const MAGIC: &[u8; 8] = b"RAFSEED1";
    pub type Slot = [u8; 32];

    pub trait Slots {
        fn read(&mut self, i: usize) -> Option<Slot>;
        fn write(&mut self, i: usize, data: &Slot) -> bool;
    }

    /// Keystore application slots (`_Keystore server_`, `AppKeyOp`), as the
    /// keystore crate's client does. Dabao's BIO configuration uses 0..123.
    /// Index `i` is slot `132 + i`: 132 and 133 hold the seed, 134 the draw counter.
    #[cfg(target_os = "xous")]
    #[derive(Clone, Copy)]
    pub struct Keystore(xous::CID);

    #[cfg(target_os = "xous")]
    impl Keystore {
        const BASE: usize = 132;
        /// Index of the draw counter: keystore slot 134.
        pub const COUNTER: usize = 2;

        pub fn open() -> Self {
            let xns = xous_names::XousNames::new().unwrap();
            Keystore(xns.request_connection_blocking(keystore_api::SERVER_NAME_KEYS).expect("keystore"))
        }

        fn call(&self, op: keystore_api::AppKey) -> keystore_api::AppKey {
            use keystore_api::AppKey;
            let Ok(mut buf) = xous_ipc::Buffer::into_buf(op) else { return AppKey::InternalError };
            if buf.lend_mut(self.0, keystore_api::Opcode::AppKeyOp as u32).is_err() {
                return AppKey::InternalError;
            }
            buf.to_original::<AppKey, _>().unwrap_or(AppKey::InternalError)
        }
    }

    #[cfg(target_os = "xous")]
    impl Slots for Keystore {
        fn read(&mut self, i: usize) -> Option<Slot> {
            use keystore_api::{AppKey, APPKEY_GUARD};
            match self.call(AppKey::ReadRequest { guard: APPKEY_GUARD, index: Self::BASE + i }) {
                AppKey::ReadResponse { data } => Some(data),
                e => {
                    log::error!("keystore read: {e:?}");
                    None
                }
            }
        }

        fn write(&mut self, i: usize, data: &Slot) -> bool {
            use keystore_api::{AppKey, APPKEY_GUARD};
            match self.call(AppKey::Write { guard: APPKEY_GUARD, index: Self::BASE + i, data: *data }) {
                AppKey::Success => true,
                // not `{e:?}`: an unanswered request still holds the data
                e @ (AppKey::AccessDenied | AppKey::WriteError | AppKey::InternalError) => {
                    log::error!("keystore write: {e:?}");
                    false
                }
                _ => {
                    log::error!("keystore write: unexpected reply");
                    false
                }
            }
        }
    }

    /// Emulator: a host file of `count` slots, at `$var` or `target/<name>` in
    /// this crate. Not secret. A missing file reads as zeros; a file of the
    /// wrong size can't be read.
    #[cfg(not(target_os = "xous"))]
    pub struct HostFile {
        path: std::path::PathBuf,
        count: usize,
    }

    #[cfg(not(target_os = "xous"))]
    impl HostFile {
        pub fn open(var: &str, name: &str, count: usize) -> Self {
            let path = std::env::var_os(var).map(std::path::PathBuf::from).unwrap_or_else(|| {
                std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join(name)
            });
            log::info!("emulated storage: {path:?} (not secret)");
            HostFile { path, count }
        }

        /// The emulated seed: 2 slots.
        pub fn seed() -> Self {
            Self::open("RAFFLE_BOX_SEED", "raffle-box-seed.bin", 2)
        }

        /// The emulated draw counter: 1 slot (index 0).
        pub fn counter() -> Self {
            Self::open("RAFFLE_BOX_COUNTER", "raffle-box-counter.bin", 1)
        }
    }

    #[cfg(not(target_os = "xous"))]
    impl Slots for HostFile {
        fn read(&mut self, i: usize) -> Option<Slot> {
            match std::fs::read(&self.path) {
                Ok(d) if d.len() == 32 * self.count => d[32 * i..32 * i + 32].try_into().ok(),
                Ok(_) => {
                    log::error!("{:?} has the wrong size", self.path);
                    None
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some([0; 32]),
                Err(e) => {
                    log::error!("can't read {:?}: {e}", self.path);
                    None
                }
            }
        }

        fn write(&mut self, i: usize, data: &Slot) -> bool {
            let size = 32 * self.count;
            let mut d =
                std::fs::read(&self.path).ok().filter(|d| d.len() == size).unwrap_or_else(|| vec![0; size]);
            d[32 * i..32 * i + 32].copy_from_slice(data);
            if let Some(dir) = self.path.parent() {
                std::fs::create_dir_all(dir).ok();
            }
            std::fs::write(&self.path, d).map_err(|e| log::error!("can't write {:?}: {e}", self.path)).is_ok()
        }
    }
}

use store::Slots;

fn header(entropy: &[u8; 32]) -> store::Slot {
    let mut h = [0u8; 32];
    h[..8].copy_from_slice(store::MAGIC);
    h[8..].copy_from_slice(&Sha256::digest(entropy)[..24]);
    h
}

/// The stored entropy, if a complete seed is stored.
fn load(slots: &mut impl Slots) -> Option<Zeroizing<[u8; 32]>> {
    let h = slots.read(1)?;
    if &h[..8] != store::MAGIC {
        return None;
    }
    let entropy = Zeroizing::new(slots.read(0)?);
    (header(&entropy) == h).then_some(entropy)
}

/// 32 bytes from the chip TRNG: the TRNG service (`getrandom`) and the
/// kernel's hardware entropy pool (server IDs), mixed with SHA-256 under
/// `domain`, so the seed and the draws never share an output.
fn fresh_entropy(domain: &[u8]) -> Zeroizing<[u8; 32]> {
    let mut pool = Zeroizing::new([0u8; 64]);
    getrandom::getrandom(&mut pool[..32]).expect("TRNG");
    for chunk in pool[32..].chunks_mut(16) {
        let id = xous::create_server_id().expect("kernel entropy").to_array();
        for (j, w) in id.iter().enumerate() {
            chunk[4 * j..4 * j + 4].copy_from_slice(&w.to_le_bytes());
        }
    }
    let mut h = Sha256::new();
    h.update(domain);
    h.update(&pool[..]);
    Zeroizing::new(h.finalize().into())
}

/// Domain of the seed's entropy.
const SEED_DOMAIN: &[u8] = b"raffle-box/seed/v1";
/// Domain of each draw's random value.
const DRAW_DOMAIN: &[u8] = b"raffle/v1";

/// A slot that was never written: all zeros, or all ones (erased).
fn blank(s: &store::Slot) -> bool {
    *s == [0; 32] || *s == [0xff; 32]
}

/// A new seed may only be created over a blank header slot. Anything else
/// (an eth-burner seed, a damaged header) is someone's key: never replace it
/// silently. A written entropy slot with a blank header is a creation cut
/// short by a power loss, and is redone.
fn may_create_seed(slots: &mut impl Slots) -> Result<(), &'static str> {
    match slots.read(1) {
        Some(h) if blank(&h) => Ok(()),
        Some(_) => Err("the seed slots hold something that isn't a raffle-box seed (an eth-burner seed?); \
                        refusing to replace it: erase keystore slots 132..134 for a new raffle box"),
        None => Err("can't read the seed slots"),
    }
}

/// The stored seed, or a new one stored on first boot.
fn load_or_create(slots: &mut impl Slots) -> Zeroizing<[u8; 32]> {
    if let Some(e) = load(slots) {
        log::info!("seed loaded");
        return e;
    }
    if let Err(e) = may_create_seed(slots) {
        panic!("{e}");
    }
    let entropy = fresh_entropy(SEED_DOMAIN);
    // entropy first, header last: a power cut in between leaves no seed
    if !(slots.write(0, &entropy) && slots.write(1, &header(&entropy))) {
        panic!("can't store the seed");
    }
    match load(slots) {
        Some(e) if *e == *entropy => log::info!("new seed created and stored"),
        _ => panic!("the seed doesn't read back"),
    }
    entropy
}

const DRAW_MAGIC: &[u8; 8] = b"RAFDRAW1";

/// The counter slot holding draw `n`: `DRAW_MAGIC || n (u64 BE) ||` the first
/// 16 bytes of SHA-256 of those 16 bytes, so a damaged slot is detected.
fn counter_slot(n: u64) -> store::Slot {
    let mut s = [0u8; 32];
    s[..8].copy_from_slice(DRAW_MAGIC);
    s[8..16].copy_from_slice(&n.to_be_bytes());
    let check = Sha256::digest(&s[..16]);
    s[16..].copy_from_slice(&check[..16]);
    s
}

/// The last draw number stored in slot `i`: 0 if the slot was never written
/// (all zeros, or all ones), an error if it holds anything else but a valid
/// counter. A damaged counter is never taken for 0: draw numbers must not repeat.
fn read_counter(slots: &mut impl Slots, i: usize) -> Result<u64, &'static str> {
    let s = slots.read(i).ok_or("can't read the draw counter")?;
    if blank(&s) {
        return Ok(0);
    }
    let n = u64::from_be_bytes(s[8..16].try_into().unwrap());
    if counter_slot(n) == s {
        Ok(n)
    } else {
        Err("the draw counter slot is damaged")
    }
}

/// Increment the draw counter in slot `i`, store it and check it reads back;
/// returns the new draw number.
fn next_draw(slots: &mut impl Slots, i: usize) -> Result<u64, &'static str> {
    let n = read_counter(slots, i)?.checked_add(1).ok_or("the draw counter is exhausted")?;
    if !slots.write(i, &counter_slot(n)) {
        return Err("can't store the draw counter");
    }
    if read_counter(slots, i)? != n {
        return Err("the draw counter doesn't read back");
    }
    Ok(n)
}

/// `m/44'/60'/0'/0/0`: the key that signs every draw.
fn draw_path() -> DerivationPath {
    let first = [(44, true), (60, true), (0, true), (0, false), (0, false)];
    DerivationPath {
        components: first
            .iter()
            .map(|&(index, hardened)| signer_core::ChildNumber { index, hardened })
            .collect(),
    }
}

/// EIP-191 `personal_sign` of `text`, through the same signer as the burner's
/// ERC-4527 path: `r || s || v`, `v` = 27 or 28.
fn sign_personal(key: &SigningKey, text: &str) -> Result<[u8; 65], String> {
    let raw = text.as_bytes().to_vec();
    let req = SignRequest {
        request_id: None,
        chain_id: None,
        derivation_path: draw_path(),
        address: None,
        origin: None,
        raw_sign_data: raw.clone(),
        message: MessageKind::Eip191(PersonalMessage::new(raw)),
    };
    let sig = signer_signing::sign_request(&req, key).map_err(|e| e.to_string())?;
    sig.as_slice().try_into().map_err(|_| format!("unexpected signature length {}", sig.len()))
}

fn error(code: ErrorCode, msg: &str) -> Vec<u8> {
    protocol::encode_frame(TYPE_CUSTOM, &protocol::error_response(code, msg))
}

/// The app: the seed, where the draw counter is stored, and the LED thread.
struct RaffleBox<S: Slots> {
    seed: Zeroizing<[u8; 64]>,
    counter: S,
    counter_index: usize,
    leds: mpsc::Sender<leds::Show>,
}

impl<S: Slots> RaffleBox<S> {
    fn node(&self, path: &DerivationPath) -> Result<PublicNode, Vec<u8>> {
        PublicNode::from_seed(&self.seed, path).map_err(|_| error(ErrorCode::InvalidRequest, "invalid path"))
    }

    fn get_address(&self, message: &[u8]) -> Result<Vec<u8>, Vec<u8>> {
        let Ok(Request::GetAddress(path)) = protocol::decode_request(message) else {
            return Err(error(ErrorCode::InvalidRequest, ""));
        };
        let node = self.node(&path)?;
        let address = node.address().to_checksum(None);
        log::info!("get-address {path}: {address}");
        let reply = protocol::address_response(&node.uncompressed(), &address, &node.chain_code());
        Ok(protocol::encode_frame(TYPE_CUSTOM, &reply))
    }

    /// DRAW: validate the request, then take a random value from the TRNG.
    fn draw(&mut self, message: &[u8]) -> Result<Vec<u8>, Vec<u8>> {
        let req = protocol::decode_draw(message).map_err(|e| error(e, "bad draw request"))?;
        let random = fresh_entropy(DRAW_DOMAIN);
        self.draw_with(&req, &random)
    }

    /// The rest of DRAW, given the random value (tests pass their own).
    /// The counter is incremented and stored before anything is signed: a
    /// failure after that leaves a gap in the draw numbers, never a repeat.
    fn draw_with(&mut self, req: &raffle::Draw, random: &[u8; 32]) -> Result<Vec<u8>, Vec<u8>> {
        let internal = |e: &str| {
            log::error!("draw: {e}");
            error(ErrorCode::Internal, e)
        };
        let key =
            signer_signing::key_from_seed(&self.seed, &draw_path()).map_err(|e| internal(&e.to_string()))?;
        let draw = next_draw(&mut self.counter, self.counter_index).map_err(internal)?;
        let pick = raffle::pick(random, req.remaining);
        let text = raffle::message(req, draw, random, pick);
        let signature = sign_personal(&key, &text).map_err(|e| internal(&e))?;
        let address = signer_signing::address_of(&key).to_checksum(None);
        log::info!("draw {draw} ({:?}, {}): pick {pick} of {}", req.raffle, req.mode.as_str(), req.remaining);
        Ok(protocol::encode_frame(TYPE_DRAW, &protocol::draw_response(&text, &signature, &address)))
    }

    /// SHOW: hand the request to the LED thread. Signs nothing.
    fn show(&self, message: &[u8]) -> Result<Vec<u8>, Vec<u8>> {
        let show = protocol::decode_show(message).map_err(|e| error(e, "bad show request"))?;
        log::info!("show {:?} for {} ms", show.color, show.ms);
        self.leds.send(show).map_err(|_| error(ErrorCode::Internal, "the LED thread is gone"))?;
        Ok(protocol::encode_frame(TYPE_SHOW, &protocol::show_response()))
    }
}

impl<S: Slots> transport::Handler for RaffleBox<S> {
    fn request(&mut self, ty: u8, message: &[u8]) -> Vec<u8> {
        let r = match ty {
            TYPE_CUSTOM => self.get_address(message),
            TYPE_DRAW => self.draw(message),
            TYPE_SHOW => self.show(message),
            _ => Err(error(ErrorCode::Unsupported, "")),
        };
        r.unwrap_or_else(|e| e)
    }
}

fn main() -> ! {
    log_server::init_wait().unwrap();
    log::set_max_level(log::LevelFilter::Info);
    log::info!("raffle-box {VERSION}, PID {}", xous::process::id());

    #[cfg(target_os = "xous")]
    let (mut seed_slots, mut counter, counter_index) = {
        let k = store::Keystore::open();
        (k, k, store::Keystore::COUNTER)
    };
    #[cfg(not(target_os = "xous"))]
    let (mut seed_slots, mut counter, counter_index) =
        (store::HostFile::seed(), store::HostFile::counter(), 0);

    let entropy = load_or_create(&mut seed_slots);
    let seed = Zeroizing::new(signer_signing::seed_from_entropy(&entropy[..], "").expect("seed"));
    drop(entropy);
    match read_counter(&mut counter, counter_index) {
        Ok(n) => log::info!("draws so far: {n}"),
        Err(e) => log::error!("{e}: draws will be refused"),
    }
    let (leds, requests) = mpsc::channel();
    std::thread::spawn(move || leds::run(requests, leds::pins()));
    let app = RaffleBox { seed, counter, counter_index, leds };
    if let Ok(node) = app.node(&draw_path()) {
        log::info!("raffle box address m/44'/60'/0'/0/0: {}", node.address().to_checksum(None));
    }
    transport::serve(app)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ciborium::value::Value;
    use k256::ecdsa::{RecoveryId, Signature, VerifyingKey};
    use signer_core::alloy_primitives::{eip191_hash_message, Address};
    use transport::Handler;

    #[derive(Default)]
    struct Mem([store::Slot; 3]);

    impl Slots for Mem {
        fn read(&mut self, i: usize) -> Option<store::Slot> {
            Some(self.0[i])
        }

        fn write(&mut self, i: usize, data: &store::Slot) -> bool {
            self.0[i] = *data;
            true
        }
    }

    #[test]
    fn a_seed_is_only_used_once_its_header_is_stored() {
        let mut m = Mem::default();
        assert!(load(&mut m).is_none());
        m.0[0] = [7; 32];
        assert!(load(&mut m).is_none(), "entropy without header");
        m.0[1] = header(&[7; 32]);
        assert_eq!(*load(&mut m).unwrap(), [7; 32]);
        m.0[0][5] ^= 1;
        assert!(load(&mut m).is_none(), "header of another seed");
    }

    #[test]
    fn a_seed_is_never_created_over_another_key() {
        let mut m = Mem::default();
        assert_eq!(may_create_seed(&mut m), Ok(()), "blank");
        m.0[0] = [7; 32];
        assert_eq!(may_create_seed(&mut m), Ok(()), "creation cut short before the header");
        m.0[1] = [0xff; 32];
        assert_eq!(may_create_seed(&mut m), Ok(()), "erased");
        let mut burner = [0u8; 32];
        burner[..8].copy_from_slice(b"ETHBURN1");
        m.0[1] = burner;
        assert!(may_create_seed(&mut m).is_err(), "an eth-burner seed");
        m.0[1] = header(&[7; 32]);
        m.0[1][20] ^= 1;
        assert!(may_create_seed(&mut m).is_err(), "a damaged header");
    }

    #[test]
    fn the_draw_counter_counts_and_never_resets() {
        let mut m = Mem::default();
        assert_eq!(read_counter(&mut m, 2), Ok(0));
        assert_eq!(next_draw(&mut m, 2), Ok(1));
        assert_eq!(next_draw(&mut m, 2), Ok(2));
        assert_eq!(m.0[2], counter_slot(2));
        assert_eq!(m.0[..2], [[0; 32]; 2], "seed slots untouched");
        m.0[2] = [0xff; 32];
        assert_eq!(read_counter(&mut m, 2), Ok(0), "erased slot");
        m.0[2] = counter_slot(5);
        m.0[2][9] ^= 1;
        assert!(next_draw(&mut m, 2).is_err(), "damaged slot");
        m.0[2] = counter_slot(u64::MAX);
        assert!(next_draw(&mut m, 2).is_err(), "exhausted");
    }

    fn raffle_box() -> RaffleBox<Mem> {
        let seed = signer_signing::seed_from_entropy(&[7; 32], "").unwrap();
        let leds = mpsc::channel().0; // no LED thread
        RaffleBox { seed: Zeroizing::new(seed), counter: Mem::default(), counter_index: 2, leds }
    }

    fn sample() -> raffle::Draw {
        raffle::Draw {
            mode: raffle::Mode::Winners,
            raffle: "TBC Sponsor Night".into(),
            list_sha256: [0xab; 32],
            total: 42,
            remaining: 41,
            prev: None,
        }
    }

    fn reply_fields(frame: &[u8]) -> (String, Vec<u8>, String) {
        assert_eq!(frame[4], TYPE_DRAW);
        let Value::Map(m) = ciborium::from_reader(&frame[5..]).unwrap() else { panic!() };
        let get = |k: &str| m.iter().find(|(key, _)| key.as_text() == Some(k)).unwrap().1.clone();
        (
            get("message").into_text().unwrap(),
            get("signature").into_bytes().unwrap(),
            get("address").into_text().unwrap(),
        )
    }

    #[test]
    fn a_draw_is_signed_by_the_device_key() {
        let mut app = raffle_box();
        let random = [0x11; 32];
        let (text, signature, address) = reply_fields(&app.draw_with(&sample(), &random).unwrap());
        assert_eq!(text, raffle::message(&sample(), 1, &random, raffle::pick(&random, 41)));
        assert_eq!(signature.len(), 65);
        assert!(matches!(signature[64], 27 | 28));
        let expected = app.node(&draw_path()).unwrap().address().to_checksum(None);
        assert_eq!(address, expected);
        // EIP-191 recovery, independent of the signer crate
        let sig = Signature::from_slice(&signature[..64]).unwrap();
        let recid = RecoveryId::from_byte(signature[64] - 27).unwrap();
        let hash = eip191_hash_message(text.as_bytes());
        let public = VerifyingKey::recover_from_prehash(hash.as_slice(), &sig, recid).unwrap();
        let signer = Address::from_raw_public_key(&public.to_encoded_point(false).as_bytes()[1..]);
        assert_eq!(signer.to_checksum(None), expected);

        let (text, ..) = reply_fields(&app.draw_with(&sample(), &random).unwrap());
        assert!(text.contains("\ndraw: 2\n"));
    }

    #[test]
    fn show_only_drives_the_leds() {
        let (leds, shown) = mpsc::channel();
        let mut app = RaffleBox { leds, ..raffle_box() };
        let request = b"\xa2\x65color\x65green\x62ms\x19\x0b\xb8"; // {"color": "green", "ms": 3000}
        let reply = transport::handle(&[&[TYPE_SHOW], &request[..]].concat(), &mut app);
        assert_eq!(reply, protocol::encode_frame(TYPE_SHOW, &[0xa0]), "an empty map: nothing signed");
        assert_eq!(shown.try_recv(), Ok(leds::Show { color: leds::Color::Green, ms: 3000 }));
        assert_eq!(app.counter.0, [[0; 32]; 3], "no draw number used");

        let reply = app.request(TYPE_SHOW, &[0xa0]);
        assert_eq!(reply[4], TYPE_CUSTOM, "an error");
        assert!(shown.try_recv().is_err());
    }

    #[test]
    fn bad_requests_burn_no_draw_number_and_signing_is_gone() {
        let mut app = raffle_box();
        let reply = app.request(TYPE_DRAW, &[0xa0]); // empty CBOR map
        assert_eq!(reply[4], TYPE_CUSTOM);
        assert_eq!(read_counter(&mut app.counter, 2), Ok(0));
        // 0x01 was ERC-4527 signing
        let reply = transport::handle(&[0x01, 0xa0], &mut app);
        let Value::Map(m) = ciborium::from_reader(&reply[5..]).unwrap() else { panic!() };
        assert_eq!(m[0].1, Value::Integer((ErrorCode::Unsupported as u64).into()));
    }
}
