//! The two result LEDs, driven by SHOW (`protocol.cddl`): green on PB4, red on
//! PB5, both active high (pin -> resistor -> LED -> GND). Nothing here touches
//! the seed, the draw counter or the signing key.
//!
//! They have a thread of their own, so SHOW is answered at once and the box
//! can go on drawing while an LED is lit.
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Color {
    Green,
    Red,
    Off,
}

impl Color {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "green" => Some(Color::Green),
            "red" => Some(Color::Red),
            "off" => Some(Color::Off),
            _ => None,
        }
    }
}

/// A validated SHOW request: light `color` (the other LED goes off) for `ms`
/// milliseconds. `ms` means nothing for [`Color::Off`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Show {
    pub color: Color,
    pub ms: u32,
}

/// Carry out the SHOW requests from `requests`; a new one replaces the one
/// still showing. Returns once the sender is gone.
pub fn run(requests: Receiver<Show>, mut set: impl FnMut(Color)) {
    let mut next = requests.recv().ok();
    while let Some(show) = next {
        set(show.color);
        next = if show.color == Color::Off {
            requests.recv().ok()
        } else {
            match requests.recv_timeout(Duration::from_millis(show.ms.into())) {
                Ok(newer) => Some(newer),
                Err(RecvTimeoutError::Timeout) => Some(Show { color: Color::Off, ms: 0 }),
                Err(RecvTimeoutError::Disconnected) => None,
            }
        };
    }
}

/// The LED pins, as a function that sets them.
#[cfg(target_os = "xous")]
pub fn pins() -> impl FnMut(Color) {
    use bao1x_api::{IoSetup, IoxDir, IoxDriveStrength, IoxEnable, IoxFunction, IoxHal, IoxPort, IoxValue};
    const GREEN: u8 = 4;
    const RED: u8 = 5;

    // IoxHal::new() panics if the HAL server isn't up yet, so wait for it first
    let xns = xous_names::XousNames::new().unwrap();
    xns.request_connection_blocking(bao1x_api::SERVER_NAME_BAO1X_HAL).expect("bao1x HAL");
    let iox = IoxHal::new();
    for pin in [GREEN, RED] {
        // low before it becomes an output, so the LEDs don't flash at boot
        iox.set_gpio_pin_value(IoxPort::PB, pin, IoxValue::Low);
        iox.setup_pin(
            IoxPort::PB,
            pin,
            Some(IoxDir::Output),
            Some(IoxFunction::Gpio),
            None,
            Some(IoxEnable::Disable),
            None,
            Some(IoxDriveStrength::Drive8mA),
        );
    }
    move |color| {
        let level = |on| if on { IoxValue::High } else { IoxValue::Low };
        iox.set_gpio_pin_value(IoxPort::PB, GREEN, level(color == Color::Green));
        iox.set_gpio_pin_value(IoxPort::PB, RED, level(color == Color::Red));
    }
}

/// Emulator: no LEDs, a log line instead.
#[cfg(not(target_os = "xous"))]
pub fn pins() -> impl FnMut(Color) {
    |color| log::info!("LEDs: {color:?}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::channel;

    #[test]
    fn an_led_goes_off_by_itself_and_a_newer_request_wins() {
        let (tx, rx) = channel();
        let (seen_tx, seen) = channel();
        let leds = std::thread::spawn(move || run(rx, |c| seen_tx.send(c).unwrap()));
        let wait = Duration::from_secs(10);

        tx.send(Show { color: Color::Green, ms: 5 }).unwrap();
        assert_eq!(seen.recv_timeout(wait), Ok(Color::Green));
        assert_eq!(seen.recv_timeout(wait), Ok(Color::Off), "time is up");

        tx.send(Show { color: Color::Green, ms: u32::MAX }).unwrap();
        tx.send(Show { color: Color::Red, ms: u32::MAX }).unwrap();
        tx.send(Show { color: Color::Off, ms: 0 }).unwrap();
        let shown: Vec<Color> = (0..3).map(|_| seen.recv_timeout(wait).unwrap()).collect();
        assert_eq!(shown, [Color::Green, Color::Red, Color::Off]);

        drop(tx);
        leds.join().unwrap();
    }
}
