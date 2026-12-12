//! Wire protocol: `length (u32 BE) || type (u8) || message`, the custom
//! CBOR messages (type 0x02), the raffle draw (type 0x03) and the LEDs (type
//! 0x04) described in `protocol.cddl`.
use crate::leds::{Color, Show};
use crate::raffle::{self, Draw, Mode};
use ciborium::value::{Integer, Value};
use signer_core::DerivationPath;

/// Custom CBOR commands (`protocol.cddl`).
pub const TYPE_CUSTOM: u8 = 0x02;
/// Raffle draw: text-keyed CBOR request and reply (`protocol.cddl`).
pub const TYPE_DRAW: u8 = 0x03;
/// Result LEDs: text-keyed CBOR request, empty reply (`protocol.cddl`).
pub const TYPE_SHOW: u8 = 0x04;
/// Largest `type || message` accepted.
pub const MAX_LEN: usize = 65536;
/// Deepest derivation path accepted.
pub const MAX_PATH_DEPTH: usize = 10;

const KEY_COMMAND: u64 = 1;
const KEY_PATH: u64 = 2;
const KEY_STATUS: u64 = 1;
const KEY_PUBLIC_KEY: u64 = 2;
const KEY_ADDRESS: u64 = 3;
const KEY_CHAIN_CODE: u64 = 4;
const KEY_VERSION: u64 = 5;
const KEY_MESSAGE: u64 = 6;

const CMD_GET_ADDRESS: u64 = 1;
const CMD_GET_VERSION: u64 = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorCode {
    UserRejected = 1,
    InvalidRequest = 2,
    Unsupported = 3,
    Busy = 4,
    Internal = 5,
    /// The device is not set up, or was reset after too many wrong PINs.
    NotReady = 6,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Request {
    GetAddress(DerivationPath),
    GetVersion,
}

/// `length || type || message`.
pub fn encode_frame(ty: u8, message: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + message.len());
    out.extend_from_slice(&(message.len() as u32 + 1).to_be_bytes());
    out.push(ty);
    out.extend_from_slice(message);
    out
}

/// Value of the length prefix: the number of bytes (`type || message`) that
/// follow it. Errors if it is 0 or above [`MAX_LEN`].
pub fn frame_len(prefix: [u8; 4]) -> Result<usize, ErrorCode> {
    match u32::from_be_bytes(prefix) as usize {
        0 => Err(ErrorCode::InvalidRequest),
        n if n > MAX_LEN => Err(ErrorCode::InvalidRequest),
        n => Ok(n),
    }
}

/// Split `type || message`.
pub fn split_body(body: &[u8]) -> Result<(u8, &[u8]), ErrorCode> {
    match body.split_first() {
        Some((&ty, msg)) => Ok((ty, msg)),
        None => Err(ErrorCode::InvalidRequest),
    }
}

fn int(n: u64) -> Value {
    Value::Integer(Integer::from(n))
}

fn as_u64(v: &Value) -> Option<u64> {
    match v {
        Value::Integer(i) => u64::try_from(*i).ok(),
        Value::Tag(_, inner) => as_u64(inner),
        _ => None,
    }
}

fn get(map: &[(Value, Value)], key: u64) -> Option<&Value> {
    map.iter().find(|(k, _)| as_u64(k) == Some(key)).map(|(_, v)| v)
}

/// Decode a custom-CBOR request.
pub fn decode_request(message: &[u8]) -> Result<Request, ErrorCode> {
    let value: Value = ciborium::from_reader(message).map_err(|_| ErrorCode::InvalidRequest)?;
    let Value::Map(map) = value else { return Err(ErrorCode::InvalidRequest) };
    match get(&map, KEY_COMMAND).and_then(as_u64) {
        Some(CMD_GET_ADDRESS) => {
            let path = get(&map, KEY_PATH).ok_or(ErrorCode::InvalidRequest)?;
            let path = signer_decoding::decode_keypath(path).map_err(|_| ErrorCode::InvalidRequest)?;
            if path.components.len() > MAX_PATH_DEPTH {
                return Err(ErrorCode::InvalidRequest);
            }
            Ok(Request::GetAddress(path))
        }
        Some(CMD_GET_VERSION) => Ok(Request::GetVersion),
        Some(_) => Err(ErrorCode::Unsupported),
        None => Err(ErrorCode::InvalidRequest),
    }
}

/// The value of text key `key`; `None` if absent.
fn field<'a>(map: &'a [(Value, Value)], key: &str) -> Option<&'a Value> {
    map.iter().find(|(k, _)| matches!(k, Value::Text(t) if t == key)).map(|(_, v)| v)
}

fn bytes32(v: &Value) -> Option<[u8; 32]> {
    match v {
        Value::Bytes(b) => b.as_slice().try_into().ok(),
        _ => None,
    }
}

const DRAW_KEYS: [&str; 6] = ["mode", "raffle", "list_sha256", "total", "remaining", "prev"];

/// Decode and validate a DRAW request: exactly the six text keys, each once.
pub fn decode_draw(message: &[u8]) -> Result<Draw, ErrorCode> {
    let bad = ErrorCode::InvalidRequest;
    let value: Value = ciborium::from_reader(message).map_err(|_| bad)?;
    let Value::Map(map) = value else { return Err(bad) };
    // six entries, and every one of the six keys found below: no extra or repeated key
    if map.len() != DRAW_KEYS.len() {
        return Err(bad);
    }
    let get = |key| field(&map, key).ok_or(bad);

    let mode = match get("mode")? {
        Value::Text(t) => Mode::parse(t).ok_or(bad)?,
        _ => return Err(bad),
    };
    let raffle = match get("raffle")? {
        Value::Text(t) if raffle::valid_raffle_name(t) => t.clone(),
        _ => return Err(bad),
    };
    let list_sha256 = bytes32(get("list_sha256")?).ok_or(bad)?;
    let total = get("total").map(as_u64)?.ok_or(bad)?;
    let remaining = get("remaining").map(as_u64)?.ok_or(bad)?;
    if !(1..=u64::from(raffle::MAX_TOTAL)).contains(&total) || !(1..=total).contains(&remaining) {
        return Err(bad);
    }
    let prev = match get("prev")? {
        Value::Null => None,
        v => Some(bytes32(v).ok_or(bad)?),
    };
    // both <= MAX_TOTAL, checked above
    Ok(Draw { mode, raffle, list_sha256, total: total as u32, remaining: remaining as u32, prev })
}

/// Decode and validate a SHOW request: exactly `color` and `ms`, each once.
pub fn decode_show(message: &[u8]) -> Result<Show, ErrorCode> {
    let bad = ErrorCode::InvalidRequest;
    let value: Value = ciborium::from_reader(message).map_err(|_| bad)?;
    let Value::Map(map) = value else { return Err(bad) };
    if map.len() != 2 {
        return Err(bad);
    }
    let color = match field(&map, "color") {
        Some(Value::Text(t)) => Color::parse(t).ok_or(bad)?,
        _ => return Err(bad),
    };
    let ms = field(&map, "ms").and_then(as_u64).and_then(|ms| u32::try_from(ms).ok()).ok_or(bad)?;
    Ok(Show { color, ms })
}

fn encode(entries: Vec<(Value, Value)>) -> Vec<u8> {
    let mut out = Vec::new();
    ciborium::into_writer(&Value::Map(entries), &mut out).expect("CBOR into a Vec cannot fail");
    out
}

pub fn address_response(public_key: &[u8; 65], address: &str, chain_code: &[u8; 32]) -> Vec<u8> {
    encode(vec![
        (int(KEY_STATUS), int(0)),
        (int(KEY_PUBLIC_KEY), Value::Bytes(public_key.to_vec())),
        (int(KEY_ADDRESS), Value::Text(address.into())),
        (int(KEY_CHAIN_CODE), Value::Bytes(chain_code.to_vec())),
    ])
}

pub fn version_response(version: &str) -> Vec<u8> {
    encode(vec![(int(KEY_STATUS), int(0)), (int(KEY_VERSION), Value::Text(version.into()))])
}

/// DRAW reply: the signed text, `r || s || v` and the signer's address.
pub fn draw_response(message: &str, signature: &[u8; 65], address: &str) -> Vec<u8> {
    encode(vec![
        (Value::Text("message".into()), Value::Text(message.into())),
        (Value::Text("signature".into()), Value::Bytes(signature.to_vec())),
        (Value::Text("address".into()), Value::Text(address.into())),
    ])
}

/// SHOW reply: an empty map.
pub fn show_response() -> Vec<u8> {
    encode(vec![])
}

pub fn error_response(code: ErrorCode, message: &str) -> Vec<u8> {
    let mut entries = vec![(int(KEY_STATUS), int(code as u64))];
    if !message.is_empty() {
        entries.push((int(KEY_MESSAGE), Value::Text(message.into())));
    }
    encode(entries)
}

#[cfg_attr(not(target_os = "xous"), allow(dead_code))] // HID: device builds
/// Cut a frame into 64-byte HID reports, zero-padding the last one.
pub fn to_reports(frame: &[u8]) -> Vec<[u8; 64]> {
    frame
        .chunks(64)
        .map(|c| {
            let mut r = [0u8; 64];
            r[..c.len()].copy_from_slice(c);
            r
        })
        .collect()
}

#[cfg_attr(not(target_os = "xous"), allow(dead_code))] // HID: device builds
/// Reassembles a frame from 64-byte HID reports.
#[derive(Default)]
pub struct Reassembler {
    buf: Vec<u8>,
    need: Option<usize>,
}

#[cfg_attr(not(target_os = "xous"), allow(dead_code))] // HID: device builds
pub enum Assembled {
    /// More reports are needed.
    Pending,
    /// A whole `type || message` body.
    Body(Vec<u8>),
    /// The length prefix was invalid; the rest of the transfer can't be
    /// delimited, so the reassembler starts over with the next report.
    Invalid,
}

#[cfg_attr(not(target_os = "xous"), allow(dead_code))] // HID: device builds
impl Reassembler {
    pub fn push(&mut self, report: &[u8; 64]) -> Assembled {
        self.buf.extend_from_slice(report);
        if self.need.is_none() {
            let prefix = [self.buf[0], self.buf[1], self.buf[2], self.buf[3]];
            match frame_len(prefix) {
                Ok(n) => self.need = Some(n),
                Err(_) => {
                    self.buf.clear();
                    return Assembled::Invalid;
                }
            }
        }
        let n = self.need.unwrap();
        if self.buf.len() < 4 + n {
            return Assembled::Pending;
        }
        // padding after the frame is discarded
        let body = self.buf[4..4 + n].to_vec();
        self.buf.clear();
        self.need = None;
        Assembled::Body(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keypath(components: &[(u64, bool)], tagged: bool) -> Value {
        let comps = components.iter().flat_map(|&(i, h)| [int(i), Value::Bool(h)]).collect();
        let map = Value::Map(vec![(int(1), Value::Array(comps))]);
        if tagged {
            Value::Tag(304, Box::new(map))
        } else {
            map
        }
    }

    fn request(entries: Vec<(Value, Value)>) -> Vec<u8> {
        encode(entries)
    }

    #[test]
    fn frames_round_trip() {
        let f = encode_frame(TYPE_CUSTOM, &[0xA1, 0x01, 0x02]);
        assert_eq!(f, [0, 0, 0, 4, 2, 0xA1, 0x01, 0x02]);
        assert_eq!(frame_len([0, 0, 0, 4]), Ok(4));
        assert_eq!(split_body(&f[4..]), Ok((TYPE_CUSTOM, &[0xA1, 0x01, 0x02][..])));
        assert!(frame_len([0, 0, 0, 0]).is_err());
        assert!(frame_len((MAX_LEN as u32 + 1).to_be_bytes()).is_err());
        assert!(split_body(&[]).is_err());
    }

    #[test]
    fn decodes_requests() {
        let path = [(44, true), (60, true), (0, true), (0, false), (0, false)];
        for tagged in [true, false] {
            let r = request(vec![(int(1), int(1)), (int(2), keypath(&path, tagged))]);
            match decode_request(&r).unwrap() {
                Request::GetAddress(p) => assert_eq!(p.to_string(), "m/44'/60'/0'/0/0"),
                other => panic!("{other:?}"),
            }
        }
        assert_eq!(decode_request(&request(vec![(int(1), int(2))])), Ok(Request::GetVersion));
        assert_eq!(decode_request(&request(vec![(int(1), int(9))])), Err(ErrorCode::Unsupported));
        assert_eq!(decode_request(&request(vec![(int(1), int(1))])), Err(ErrorCode::InvalidRequest));
        assert_eq!(decode_request(&[0xff, 0x00]), Err(ErrorCode::InvalidRequest));
        let deep: Vec<(u64, bool)> = (0..11).map(|i| (i, false)).collect();
        let r = request(vec![(int(1), int(1)), (int(2), keypath(&deep, true))]);
        assert_eq!(decode_request(&r), Err(ErrorCode::InvalidRequest));
    }

    #[test]
    fn encodes_responses() {
        let r: Value = ciborium::from_reader(&version_response("0.1.0")[..]).unwrap();
        assert_eq!(r, Value::Map(vec![(int(1), int(0)), (int(5), Value::Text("0.1.0".into()))]));
        let r: Value = ciborium::from_reader(&error_response(ErrorCode::UserRejected, "")[..]).unwrap();
        assert_eq!(r, Value::Map(vec![(int(1), int(1))]));
        let a = address_response(&[4u8; 65], "0xAb", &[7u8; 32]);
        let Value::Map(m) = ciborium::from_reader(&a[..]).unwrap() else { panic!() };
        assert_eq!(get(&m, 2), Some(&Value::Bytes(vec![4u8; 65])));
        assert_eq!(get(&m, 3), Some(&Value::Text("0xAb".into())));
        assert_eq!(get(&m, 4), Some(&Value::Bytes(vec![7u8; 32])));
    }

    fn draw_request(overrides: &[(&str, Value)], drop: &[&str]) -> Vec<u8> {
        let mut entries = vec![
            ("mode", Value::Text("winners".into())),
            ("raffle", Value::Text("TBC Sponsor Night".into())),
            ("list_sha256", Value::Bytes(vec![0xab; 32])),
            ("total", int(42)),
            ("remaining", int(41)),
            ("prev", Value::Null),
        ];
        for (k, v) in overrides {
            match entries.iter_mut().find(|(key, _)| key == k) {
                Some(e) => e.1 = v.clone(),
                None => entries.push((k, v.clone())),
            }
        }
        entries.retain(|(k, _)| !drop.contains(k));
        encode(entries.into_iter().map(|(k, v)| (Value::Text(k.into()), v)).collect())
    }

    #[test]
    fn decodes_draws() {
        let d = decode_draw(&draw_request(&[], &[])).unwrap();
        assert_eq!(
            d,
            Draw {
                mode: Mode::Winners,
                raffle: "TBC Sponsor Night".into(),
                list_sha256: [0xab; 32],
                total: 42,
                remaining: 41,
                prev: None,
            }
        );
        let d = decode_draw(&draw_request(
            &[("mode", Value::Text("prize-bag".into())), ("prev", Value::Bytes(vec![1; 32]))],
            &[],
        ))
        .unwrap();
        assert_eq!((d.mode, d.prev), (Mode::PrizeBag, Some([1; 32])));
        // limits that are still valid
        for (total, remaining) in [(1, 1), (100_000, 100_000), (100_000, 1)] {
            assert!(decode_draw(&draw_request(&[("total", int(total)), ("remaining", int(remaining))], &[]))
                .is_ok());
        }
        assert!(decode_draw(&draw_request(&[("raffle", Value::Text("x".repeat(64)))], &[])).is_ok());
        assert!(decode_draw(&draw_request(&[("raffle", Value::Text("Bob".into()))], &[])).is_ok());
    }

    #[test]
    fn rejects_bad_draws() {
        let bad: Vec<Vec<u8>> = vec![
            draw_request(&[("mode", Value::Text("loser".into()))], &[]),
            draw_request(&[("mode", int(1))], &[]),
            draw_request(&[("raffle", Value::Text("x".repeat(65)))], &[]),
            draw_request(&[("raffle", Value::Text("".into()))], &[]),
            draw_request(&[("raffle", Value::Text(" ".into()))], &[]),
            draw_request(&[("raffle", Value::Text("a\npick: 1".into()))], &[]),
            draw_request(&[("list_sha256", Value::Bytes(vec![0; 31]))], &[]),
            draw_request(&[("list_sha256", Value::Text("ab".repeat(32)))], &[]),
            draw_request(&[("total", int(0)), ("remaining", int(0))], &[]),
            draw_request(&[("total", int(100_001))], &[]),
            draw_request(&[("remaining", int(0))], &[]),
            draw_request(&[("remaining", int(43))], &[]),
            draw_request(&[("total", Value::Integer((-1).into()))], &[]),
            draw_request(&[("prev", Value::Bytes(vec![0; 33]))], &[]),
            draw_request(&[("prev", Value::Text("none".into()))], &[]),
            draw_request(&[], &["prev"]),
            draw_request(&[("extra", int(1))], &[]),
            // a repeated key in place of a missing one
            encode(vec![
                (Value::Text("mode".into()), Value::Text("winners".into())),
                (Value::Text("mode".into()), Value::Text("winners".into())),
                (Value::Text("list_sha256".into()), Value::Bytes(vec![0; 32])),
                (Value::Text("total".into()), int(2)),
                (Value::Text("remaining".into()), int(2)),
                (Value::Text("prev".into()), Value::Null),
            ]),
            vec![0xff, 0x00],
            encode(vec![(int(1), int(3))]),
        ];
        for (i, r) in bad.iter().enumerate() {
            assert_eq!(decode_draw(r), Err(ErrorCode::InvalidRequest), "case {i}");
        }
    }

    #[test]
    fn decodes_shows() {
        let show = |entries: &[(&str, Value)]| {
            decode_show(&encode(entries.iter().map(|(k, v)| (Value::Text((*k).into()), v.clone())).collect()))
        };
        let text = |t: &str| Value::Text(t.into());
        for (name, color) in [("green", Color::Green), ("red", Color::Red), ("off", Color::Off)] {
            assert_eq!(show(&[("color", text(name)), ("ms", int(3000))]), Ok(Show { color, ms: 3000 }));
        }
        let bad = [
            show(&[]),
            show(&[("color", text("green"))]),
            show(&[("ms", int(1))]),
            show(&[("color", text("blue")), ("ms", int(1))]),
            show(&[("color", int(1)), ("ms", int(1))]),
            show(&[("color", text("red")), ("ms", Value::Integer((-1).into()))]),
            show(&[("color", text("red")), ("ms", int(1 << 32))]),
            show(&[("color", text("red")), ("ms", text("1"))]),
            show(&[("color", text("red")), ("ms", int(1)), ("extra", int(1))]),
            show(&[("color", text("red")), ("color", text("red"))]),
            decode_show(&[0xff]),
        ];
        for (i, r) in bad.iter().enumerate() {
            assert_eq!(*r, Err(ErrorCode::InvalidRequest), "case {i}");
        }
    }

    #[test]
    fn encodes_draw_responses() {
        let r: Value = ciborium::from_reader(&draw_response("hi", &[9u8; 65], "0xAb")[..]).unwrap();
        let Value::Map(m) = r else { panic!() };
        assert_eq!(field(&m, "message"), Some(&Value::Text("hi".into())));
        assert_eq!(field(&m, "signature"), Some(&Value::Bytes(vec![9u8; 65])));
        assert_eq!(field(&m, "address"), Some(&Value::Text("0xAb".into())));
        assert_eq!(m.len(), 3);
    }

    #[test]
    fn hid_reports_round_trip() {
        for len in [1usize, 59, 60, 61, 200] {
            let msg: Vec<u8> = (0..len).map(|i| i as u8).collect();
            let frame = encode_frame(TYPE_CUSTOM, &msg);
            let reports = to_reports(&frame);
            assert_eq!(reports.len(), frame.len().div_ceil(64));
            let mut r = Reassembler::default();
            let mut out = None;
            for (i, rep) in reports.iter().enumerate() {
                match r.push(rep) {
                    Assembled::Pending => assert!(i + 1 < reports.len()),
                    Assembled::Body(b) => out = Some(b),
                    Assembled::Invalid => panic!(),
                }
            }
            let body = out.unwrap();
            assert_eq!(split_body(&body).unwrap(), (TYPE_CUSTOM, &msg[..]));
        }
        let mut r = Reassembler::default();
        assert!(matches!(r.push(&[0xffu8; 64]), Assembled::Invalid));
    }
}
