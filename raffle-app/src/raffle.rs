//! The raffle draw: the request, the pick and the text that gets signed.
//!
//! Everything here is pure (no I/O, no randomness), so it is unit tested.

/// Largest `total` accepted.
pub const MAX_TOTAL: u32 = 100_000;
/// Longest `raffle` name accepted, in characters (an emoji or `ü` counts as one).
pub const MAX_RAFFLE_LEN: usize = 64;
/// First line of every signed draw.
pub const HEADER: &str = "Dabao Raffle Box v1";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Winners,
    PrizeBag,
}

impl Mode {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "winners" => Some(Mode::Winners),
            "prize-bag" => Some(Mode::PrizeBag),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Winners => "winners",
            Mode::PrizeBag => "prize-bag",
        }
    }
}

/// A validated DRAW request (`protocol.cddl`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Draw {
    pub mode: Mode,
    pub raffle: String,
    pub list_sha256: [u8; 32],
    pub total: u32,
    pub remaining: u32,
    pub prev: Option<[u8; 32]>,
}

/// A raffle name (any name or alias) must be readable on its one line of the
/// signed text:
/// * 1 to [`MAX_RAFFLE_LEN`] characters, not just spaces;
/// * no space at the start or end, which nobody would see in the signed text;
/// * no control or line-separator characters, so a host can't smuggle in a
///   fake `pick:` line.
pub fn valid_raffle_name(s: &str) -> bool {
    let chars = s.chars().count();
    (1..=MAX_RAFFLE_LEN).contains(&chars)
        && s.trim() == s
        && !s.chars().any(|c| c.is_control() || c == '\u{2028}' || c == '\u{2029}')
}

/// `(random as a big-endian 256-bit integer mod remaining) + 1`, in 1..=remaining.
///
/// Long division one byte at a time: `r` stays below `remaining`, so
/// `r * 256 + 255` always fits in a u64 and no big-integer type is needed.
pub fn pick(random: &[u8; 32], remaining: u32) -> u32 {
    assert!(remaining > 0, "remaining must be at least 1");
    let m = u64::from(remaining);
    let r = random.iter().fold(0u64, |r, &b| (r * 256 + u64::from(b)) % m);
    r as u32 + 1 // r < remaining <= u32::MAX, so this neither truncates nor overflows
}

/// Lowercase hex, no `0x`.
pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    bytes
        .iter()
        .flat_map(|&b| [DIGITS[usize::from(b >> 4)] as char, DIGITS[usize::from(b & 15)] as char])
        .collect()
}

/// The signed text: one field per line, `\n` line endings, no trailing newline.
pub fn message(d: &Draw, draw: u64, random: &[u8; 32], pick: u32) -> String {
    let prev = d.prev.as_ref().map_or_else(|| "none".to_string(), |p| hex(p));
    [
        HEADER.to_string(),
        format!("mode: {}", d.mode.as_str()),
        format!("raffle: {}", d.raffle),
        format!("list-sha256: {}", hex(&d.list_sha256)),
        format!("total: {}", d.total),
        format!("remaining: {}", d.remaining),
        format!("prev: {prev}"),
        format!("draw: {draw}"),
        format!("random: {}", hex(random)),
        format!("pick: {pick}"),
    ]
    .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes(prefix: &[u8]) -> [u8; 32] {
        let mut b = [0u8; 32];
        b[32 - prefix.len()..].copy_from_slice(prefix);
        b
    }

    #[test]
    fn pick_is_random_mod_remaining_plus_one() {
        assert_eq!(pick(&[0; 32], 42), 1);
        assert_eq!(pick(&bytes(&[41]), 42), 42);
        assert_eq!(pick(&bytes(&[42]), 42), 1);
        assert_eq!(pick(&bytes(&[1, 0]), 42), 256 % 42 + 1);
        // remaining = 1: always 1
        assert_eq!(pick(&[0xff; 32], 1), 1);
        // 2^256 - 1 = 1 (mod 7), so pick 2
        assert_eq!(pick(&[0xff; 32], 7), 2);
        // all 0xff and a counting pattern, checked with Python's int:
        // (2**256 - 1) % 100000 + 1 and int(bytes(range(32)).hex(), 16) % 99991 + 1
        assert_eq!(pick(&[0xff; 32], 100_000), 39936);
        let counting: [u8; 32] = core::array::from_fn(|i| i as u8);
        assert_eq!(pick(&counting, 99_991), 53589);
    }

    #[test]
    fn pick_stays_in_range() {
        for remaining in [1, 2, 3, 41, 255, 256, 257, 65_537, MAX_TOTAL] {
            for seed in 0u8..=255 {
                let random: [u8; 32] =
                    core::array::from_fn(|i| seed.wrapping_mul(31).wrapping_add(i as u8 * 7));
                assert!((1..=remaining).contains(&pick(&random, remaining)));
            }
        }
    }

    #[test]
    #[should_panic]
    fn pick_from_nothing_panics() {
        pick(&[0; 32], 0);
    }

    fn sample(prev: Option<[u8; 32]>) -> Draw {
        Draw {
            mode: Mode::Winners,
            raffle: "TBC Sponsor Night".into(),
            list_sha256: [0xab; 32],
            total: 42,
            remaining: 41,
            prev,
        }
    }

    #[test]
    fn message_has_the_exact_format() {
        let random = bytes(&[0x01, 0x10]);
        let text = message(&sample(Some([0x5c; 32])), 7, &random, 17);
        let expected = format!(
            "Dabao Raffle Box v1\n\
             mode: winners\n\
             raffle: TBC Sponsor Night\n\
             list-sha256: {ab}\n\
             total: 42\n\
             remaining: 41\n\
             prev: {p}\n\
             draw: 7\n\
             random: {zeros}0110\n\
             pick: 17",
            ab = "ab".repeat(32),
            p = "5c".repeat(32),
            zeros = "00".repeat(30),
        );
        assert_eq!(text, expected);
        assert!(!text.ends_with('\n') && !text.contains('\r'));
        assert_eq!(text.lines().count(), 10);
    }

    #[test]
    fn message_without_prev_says_none() {
        let d = Draw { mode: Mode::PrizeBag, ..sample(None) };
        let text = message(&d, 1, &[0; 32], 1);
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines[1], "mode: prize-bag");
        assert_eq!(lines[6], "prev: none");
        assert_eq!(lines[7], "draw: 1");
    }

    #[test]
    fn modes_and_names() {
        assert_eq!(Mode::parse("winners"), Some(Mode::Winners));
        assert_eq!(Mode::parse("prize-bag"), Some(Mode::PrizeBag));
        assert_eq!(Mode::parse("Winners"), None);
        assert!(valid_raffle_name("TBC Sponsor Night"));
        assert!(valid_raffle_name("Grüße 🎟"));
        assert!(valid_raffle_name("x"), "a one-letter alias is fine");
        assert!(valid_raffle_name(&"x".repeat(64)));
        assert!(valid_raffle_name(&"ü".repeat(64)), "64 characters, 128 bytes");
        assert!(!valid_raffle_name(&"x".repeat(65)));
        assert!(!valid_raffle_name(&"ü".repeat(65)));
        assert!(!valid_raffle_name(""), "empty");
        assert!(!valid_raffle_name("   "), "only spaces");
        assert!(!valid_raffle_name(" TBC"), "leading space");
        assert!(!valid_raffle_name("TBC "), "trailing space");
        assert!(!valid_raffle_name("night\npick: 1"));
        assert!(!valid_raffle_name("a\rb"));
        assert!(!valid_raffle_name("a\u{2028}b"));
    }

    #[test]
    fn hex_is_lowercase() {
        assert_eq!(hex(&[0x00, 0x0f, 0xa0, 0xff]), "000fa0ff");
    }
}
