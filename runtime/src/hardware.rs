// uVM prototype. Project license has not yet been selected.
//! Bounded hardware declarations for the desktop simulation host.

use super::{add_string_storage, json_string, Reader, Result};
pub use crate::storage_config::{DriveConfig, DriveConnection, FlashPartition};
use std::collections::BTreeSet;
use std::fmt::Write;

#[derive(Clone, Debug)]
pub struct Bus {
    pub kind: u8,
    pub port: u8,
    pub pin_a: usize,
    pub pin_b: usize,
    pub pin_c: Option<usize>,
    pub frequency: usize,
}

#[derive(Clone, Debug)]
pub struct Gpio {
    pub pin: usize,
    pub direction: u8,
    pub initial: bool,
    pub pull: u8,
}

#[derive(Clone, Debug)]
pub struct Uart {
    pub port: u8,
    pub tx: usize,
    pub rx: usize,
    pub baud_rate: usize,
    pub data_bits: u8,
    pub parity: u8,
    pub stop_bits: u8,
    pub on_readable: Option<usize>,
}

#[derive(Clone, Debug)]
pub enum Connection {
    Virtual,
    Spi {
        bus: usize,
        cs: Option<usize>,
        dc: usize,
        reset: Option<usize>,
        frequency: usize,
        mode: u8,
    },
    I2c {
        bus: usize,
        address: u8,
        reset: Option<usize>,
    },
}

#[derive(Clone, Debug)]
pub struct Display {
    pub driver: String,
    pub width: usize,
    pub height: usize,
    pub connection: Connection,
    /// Absent for UVM1..16; hosts retain their original orientation policy.
    pub orientation: Option<DisplayOrientation>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DisplayOrientation {
    pub rotation: u16,
    /// Native portrait calibration, applied before rotation by the platform.
    pub mirror_x: bool,
    pub mirror_y: bool,
    /// 0 = RGB, 1 = BGR.
    pub color_order: u8,
    pub invert_color: bool,
}

#[derive(Clone, Debug)]
pub enum TouchConnection {
    Virtual,
    I2c {
        bus: usize,
        address: u8,
        reset: Option<usize>,
        interrupt: Option<usize>,
    },
    /// Decode-only compatibility for the implicit controller in UVM1..15.
    LegacyOnboard,
}

#[derive(Clone, Debug)]
pub struct Touch {
    // Set only for an instruction-free image derived from a checked board.
    pub(crate) fixed_connection: bool,
    pub driver: String,
    pub connection: TouchConnection,
    /// Raw-controller calibration, before display rotation. Absent in UVM1..19.
    pub orientation: Option<TouchOrientation>,
}

impl Touch {
    pub fn new(driver: String, connection: TouchConnection) -> Self {
        Self { driver, connection, orientation: None, fixed_connection: false }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TouchOrientation {
    pub mirror_x: bool,
    pub mirror_y: bool,
    pub swap_xy: bool,
}

/// Complete physical configuration for a host, including legacy board defaults.
#[derive(Clone, Debug)]
pub struct ResolvedTouch {
    pub driver: String,
    pub bus: Bus,
    pub address: u8,
    pub reset: Option<usize>,
    pub interrupt: Option<usize>,
    pub orientation: Option<TouchOrientation>,
}

#[derive(Clone, Debug)]
pub struct Hardware {
    pub target: String,
    pub chip: String,
    pub revision: String,
    pub buses: Vec<Bus>,
    pub gpios: Vec<Gpio>,
    pub display: Option<Display>,
    pub touch: Option<Touch>,
    /// UVM16 distinguishes an explicit absence from older board-default input.
    pub touch_explicit: bool,
    pub uarts: Vec<Uart>,
    pub peripherals: Vec<super::peripherals::Peripheral>,
    pub interrupts: Vec<super::peripherals::GpioInterrupt>,
    pub drives: Vec<DriveConfig>,
    pub audio: Option<crate::audio::Config>,
    /// UVM26 frozen board/driver metadata, parsed only during package loading.
    pub board_policy: Option<Box<crate::board_policy::BoardPolicy>>,
}

fn optional_pin(value: usize) -> Option<usize> {
    (value != 65535).then_some(value)
}

impl Hardware {
    pub(super) fn read<const CHECK_HARDWARE: bool>(
        reader: &mut Reader<'_>,
        strings: &mut usize,
        widgets: usize,
        version: usize,
        functions: usize,
    ) -> Result<Self> {
        let target = reader.string()?;
        let chip = reader.string()?;
        let revision = reader.string()?;
        add_string_storage(strings, target.len() + chip.len() + revision.len())?;
        let mut buses = Vec::new();
        for _ in 0..reader.count(16, "buses")? {
            buses.push(Bus {
                kind: reader.u8()?,
                port: reader.u8()?,
                pin_a: reader.u16()?,
                pin_b: reader.u16()?,
                pin_c: optional_pin(reader.u16()?),
                frequency: reader.u32()?,
            });
        }
        let mut gpios = Vec::new();
        for _ in 0..reader.count(64, "GPIO resources")? {
            let pin = reader.u16()?;
            let direction = reader.u8()?;
            let initial = match reader.u8()? {
                0 => false,
                1 => true,
                _ => return Err("GPIO initial value must be 0 or 1".into()),
            };
            let pull = reader.u8()?;
            gpios.push(Gpio {
                pin,
                direction,
                initial,
                pull,
            });
        }
        let display = match reader.u8()? {
            0 => None,
            1 => {
                let driver = reader.string()?;
                add_string_storage(strings, driver.len())?;
                let width = reader.u16()?;
                let height = reader.u16()?;
                let connection = match reader.u8()? {
                    0 => Connection::Virtual,
                    1 => Connection::Spi {
                        bus: reader.u16()?,
                        cs: optional_pin(reader.u16()?),
                        dc: reader.u16()?,
                        reset: optional_pin(reader.u16()?),
                        frequency: reader.u32()?,
                        mode: reader.u8()?,
                    },
                    2 => Connection::I2c {
                        bus: reader.u16()?,
                        address: reader.u8()?,
                        reset: optional_pin(reader.u16()?),
                    },
                    _ => return Err("unknown display connection".into()),
                };
                Some(Display {
                    driver,
                    width,
                    height,
                    connection,
                    orientation: None,
                })
            }
            _ => return Err("display presence must be 0 or 1".into()),
        };
        let mut uarts = Vec::new();
        if version >= 3 {
            for _ in 0..reader.count(3, "UART resources")? {
                uarts.push(Uart {
                    port: reader.u8()?,
                    tx: reader.u16()?,
                    rx: reader.u16()?,
                    baud_rate: reader.u32()?,
                    data_bits: reader.u8()?,
                    parity: reader.u8()?,
                    stop_bits: reader.u8()?,
                    on_readable: match reader.u16()? {
                        65535 => None,
                        function => Some(function),
                    },
                });
            }
        }
        let mut hardware = Self {
            target,
            chip,
            revision,
            buses,
            gpios,
            display,
            touch: None,
            touch_explicit: version >= 16,
            uarts,
            peripherals: Vec::new(),
            interrupts: Vec::new(),
            drives: Vec::new(),
            audio: None,
            board_policy: None,
        };
        if version < 16 && hardware.uses_onboard_display() {
            add_string_storage(strings, "ft6336g".len())?;
            hardware.touch = Some(Touch {
                fixed_connection: false,
                driver: "ft6336g".into(),
                connection: TouchConnection::LegacyOnboard,
                orientation: None,
            });
        }
        if CHECK_HARDWARE && version < 26 {
            hardware.validate(widgets, functions)?;
        }
        Ok(hardware)
    }

    // Out of line so verify-firmware can tell a linked reader from a fixed_sections stub.
    #[cfg_attr(target_os = "espidf", inline(never))]
    pub(super) fn read_touch(
        &mut self,
        reader: &mut Reader<'_>,
        strings: &mut usize,
    ) -> Result<()> {
        self.touch = match reader.u8()? {
            0 => None,
            1 => {
                let driver = reader.string()?;
                add_string_storage(strings, driver.len())?;
                let connection = match reader.u8()? {
                    0 => TouchConnection::Virtual,
                    1 => TouchConnection::I2c {
                        bus: reader.u16()?,
                        address: reader.u8()?,
                        reset: optional_pin(reader.u16()?),
                        interrupt: optional_pin(reader.u16()?),
                    },
                    _ => return Err("unknown touch connection".into()),
                };
                Some(Touch::new(driver, connection))
            }
            _ => return Err("touch presence must be 0 or 1".into()),
        };
        self.touch_explicit = true;
        Ok(())
    }

    // Out of line so verify-firmware can tell a linked reader from a fixed_sections stub.
    #[cfg_attr(target_os = "espidf", inline(never))]
    pub(super) fn read_touch_orientation(
        &mut self,
        reader: &mut Reader<'_>,
        generic: bool,
    ) -> Result<()> {
        let flags = reader.u8()?;
        if flags & !7 != 0 {
            return Err("touch orientation has reserved flags".into());
        }
        if flags != 0 {
            let touch = self
                .touch
                .as_mut()
                .filter(|touch| {
                    (generic || touch.driver == "ft6336g")
                        && matches!(touch.connection, TouchConnection::I2c { .. })
                })
                .ok_or(if generic {
                    "touch orientation requires physical I2C touch"
                } else {
                    "touch orientation requires physical FT6336G touch"
                })?;
            touch.orientation = Some(TouchOrientation {
                mirror_x: flags & 1 != 0,
                mirror_y: flags & 2 != 0,
                swap_xy: flags & 4 != 0,
            });
        }
        Ok(())
    }

    // Out of line so verify-firmware can tell a linked reader from a fixed_sections stub.
    #[cfg_attr(target_os = "espidf", inline(never))]
    pub(super) fn read_display_orientation(&mut self, reader: &mut Reader<'_>) -> Result<()> {
        let present = match reader.u8()? {
            0 => false,
            1 => true,
            _ => return Err("display orientation presence must be 0 or 1".into()),
        };
        if present != self.display.is_some() {
            return Err("display orientation presence must match display presence".into());
        }
        if let Some(display) = &mut self.display {
            fn boolean(reader: &mut Reader<'_>) -> Result<bool> {
                match reader.u8()? {
                    0 => Ok(false),
                    1 => Ok(true),
                    _ => Err("display orientation Boolean must be 0 or 1".into()),
                }
            }
            display.orientation = Some(DisplayOrientation {
                rotation: reader.u16()? as u16,
                mirror_x: boolean(reader)?,
                mirror_y: boolean(reader)?,
                color_order: reader.u8()?,
                invert_color: boolean(reader)?,
            });
        }
        Ok(())
    }

    fn uses_onboard_display(&self) -> bool {
        self.target == "hosyond-esp32s3-2.8cap"
            && self.display.as_ref().is_some_and(|display| {
                display.driver == "ili9341"
                    && matches!(&display.connection, Connection::Spi {bus, cs: Some(10), dc: 46, reset: None, ..}
                        if self.buses.get(*bus).is_some_and(|bus| bus.kind == 0 && bus.port == 2 && bus.pin_a == 12 && bus.pin_b == 11 && bus.pin_c == Some(13)))
            })
    }

    pub fn resolved_touch(&self) -> Result<Option<ResolvedTouch>> {
        let Some(touch) = &self.touch else {
            return Ok(None);
        };
        match &touch.connection {
            TouchConnection::Virtual
                if touch.fixed_connection || touch.driver == "virtual"
                    || self.board_policy.as_ref().is_some_and(|policy| {
                        policy.driver(1).is_some_and(|driver| {
                            driver.transport == 0 && driver.id == touch.driver
                        })
                    }) =>
            {
                Ok(None)
            }
            TouchConnection::I2c {
                bus,
                address,
                reset,
                interrupt,
            } if touch.fixed_connection || touch.driver == "ft6336g" || self.board_policy.is_some() => {
                let bus = self
                    .buses
                    .get(*bus)
                    .filter(|bus| bus.kind == 1)
                    .ok_or("touch references an invalid I2C bus")?
                    .clone();
                Ok(Some(ResolvedTouch {
                    driver: touch.driver.clone(),
                    bus,
                    address: *address,
                    reset: *reset,
                    interrupt: *interrupt,
                    orientation: touch.orientation,
                }))
            }
            TouchConnection::LegacyOnboard
                if !self.touch_explicit
                    && touch.driver == "ft6336g"
                    && self.uses_onboard_display() =>
            {
                Ok(Some(ResolvedTouch {
                    driver: touch.driver.clone(),
                    bus: Bus {
                        kind: 1,
                        port: 0,
                        pin_a: 16,
                        pin_b: 15,
                        pin_c: None,
                        frequency: 400_000,
                    },
                    address: 0x38,
                    reset: Some(18),
                    interrupt: Some(17),
                    orientation: None,
                }))
            }
            _ => Err("touch driver and connection are incompatible".into()),
        }
    }

    pub(super) fn validate(&self, widgets: usize, functions: usize) -> Result<()> {
        if let Some(policy) = &self.board_policy {
            return policy.validate(self, widgets, functions);
        }
        let desktop = match (
            self.target.as_str(),
            self.chip.as_str(),
            self.revision.as_str(),
        ) {
            ("desktop", "desktop", "1") => true,
            ("uvm-esp32s3-reference", "esp32s3", "1") => false,
            ("hosyond-esp32s3-2.8cap", "esp32s3", "1") => false,
            _ => return Err("unsupported target, chip, or board revision".into()),
        };
        let mut used_pins = BTreeSet::new();
        let mut claim_pin = |pin: usize| -> Result<()> {
            let available = if desktop {
                pin <= 63
            } else if self.target == "hosyond-esp32s3-2.8cap" {
                [
                    1, 2, 3, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 21, 38, 39, 40, 41, 42, 43, 44,
                    45, 46, 47, 48,
                ]
                .contains(&pin)
            } else {
                (pin <= 21 || (38..=48).contains(&pin)) && ![0, 3, 19, 20, 45, 46].contains(&pin)
            };
            if !available {
                return Err(format!(
                    "GPIO {pin} is unavailable or reserved on {}",
                    self.target
                ));
            }
            if !used_pins.insert(pin) {
                return Err(format!("GPIO {pin} is assigned to multiple resources"));
            }
            Ok(())
        };
        let mut ports = BTreeSet::new();
        for bus in &self.buses {
            if !ports.insert((bus.kind, bus.port)) {
                return Err("duplicate peripheral bus controller".into());
            }
            match bus.kind {
                0 if matches!(bus.port, 2 | 3) && bus.frequency == 0 => {}
                1 if bus.port <= 1
                    && bus.pin_c.is_none()
                    && (1..=1_000_000).contains(&bus.frequency) => {}
                _ => return Err("invalid SPI/I2C controller or bus configuration".into()),
            }
            claim_pin(bus.pin_a)?;
            claim_pin(bus.pin_b)?;
            if let Some(pin) = bus.pin_c {
                claim_pin(pin)?;
            }
        }
        for gpio in &self.gpios {
            if gpio.direction > 1 || gpio.pull > 2 {
                return Err("invalid GPIO direction or pull".into());
            }
            if gpio.direction == 0 && gpio.initial != (gpio.pull == 1) {
                return Err("input GPIO initial value must match its pull configuration".into());
            }
            if gpio.direction == 1 && gpio.pull != 0 {
                return Err("output GPIO cannot have an input pull configuration".into());
            }
            claim_pin(gpio.pin)?;
        }
        for uart in &self.uarts {
            if uart.port > 2
                || !(1..=5_000_000).contains(&uart.baud_rate)
                || !(5..=8).contains(&uart.data_bits)
                || uart.parity > 2
                || !matches!(uart.stop_bits, 1 | 2)
            {
                return Err("invalid UART controller or serial configuration".into());
            }
            if !ports.insert((2, uart.port)) {
                return Err("duplicate UART controller".into());
            }
            if uart
                .on_readable
                .is_some_and(|function| function >= functions)
            {
                return Err("invalid UART onReadable function".into());
            }
            claim_pin(uart.tx)?;
            claim_pin(uart.rx)?;
        }
        for peripheral in &self.peripherals {
            claim_pin(peripheral.pin)?;
            if let Some(pin) = peripheral.pin_b {
                claim_pin(pin)?;
            }
        }
        super::peripherals::validate(self, functions)?;
        if self.display.is_some() != (widgets != 0) {
            return Err("display must be present exactly when widgets are present".into());
        }
        if let Some(display) = &self.display {
            if let Some(orientation) = display.orientation {
                if !matches!(orientation.rotation, 0 | 90 | 180 | 270) {
                    return Err("display rotation must be 0, 90, 180, or 270 degrees".into());
                }
                if orientation.color_order > 1 {
                    return Err("display color order must be RGB or BGR".into());
                }
                let swapped = matches!(orientation.rotation, 90 | 270);
                let dimensions = match display.driver.as_str() {
                    "st7789" => {
                        let (width, height) = if swapped { (320, 240) } else { (240, 320) };
                        (1..=width).contains(&display.width)
                            && (1..=height).contains(&display.height)
                    }
                    "ili9341" => {
                        (display.width, display.height)
                            == if swapped { (320, 240) } else { (240, 320) }
                    }
                    "ssd1306" => !swapped,
                    _ => true,
                };
                if !dimensions {
                    return Err("display dimensions are unsupported for its rotation".into());
                }
            }
            let dimensions = match display.driver.as_str() {
                "virtual" if desktop => {
                    (1..=4096).contains(&display.width) && (1..=4096).contains(&display.height)
                }
                "st7789" => {
                    display.width > 0
                        && display.height > 0
                        && display.width <= 320
                        && display.height <= 320
                        && (display.width <= 240 || display.height <= 240)
                }
                "ili9341" => matches!((display.width, display.height), (240, 320) | (320, 240)),
                "ssd1306" => display.width == 128 && matches!(display.height, 32 | 64),
                _ => return Err("unsupported display driver for target".into()),
            };
            if !dimensions {
                return Err("display dimensions are unsupported by its driver".into());
            }
            match &display.connection {
                Connection::Virtual if desktop => {}
                Connection::Spi {
                    bus,
                    cs,
                    dc,
                    reset,
                    frequency,
                    mode,
                } if matches!(display.driver.as_str(), "st7789" | "ili9341") => {
                    if self.buses.get(*bus).is_none_or(|bus| bus.kind != 0) {
                        return Err("display references an invalid SPI bus".into());
                    }
                    if !(1..=80_000_000).contains(frequency) || *mode > 3 {
                        return Err("invalid display SPI frequency or mode".into());
                    }
                    if let Some(pin) = cs {
                        claim_pin(*pin)?;
                    }
                    claim_pin(*dc)?;
                    if let Some(pin) = reset {
                        claim_pin(*pin)?;
                    }
                    if self.uses_onboard_display() {
                        claim_pin(45)?;
                    }
                }
                Connection::I2c {
                    bus,
                    address,
                    reset,
                } if display.driver == "ssd1306" => {
                    if self.buses.get(*bus).is_none_or(|bus| bus.kind != 1) {
                        return Err("display references an invalid I2C bus".into());
                    }
                    if !(0x08..=0x77).contains(address) {
                        return Err("invalid I2C device address".into());
                    }
                    if let Some(pin) = reset {
                        claim_pin(*pin)?;
                    }
                }
                _ => return Err("display driver and connection are incompatible".into()),
            }
        }
        if let Some(touch) = &self.touch {
            let display = self.display.as_ref().ok_or("touch requires a display")?;
            if touch.orientation.is_some_and(|orientation| {
                orientation.mirror_x || orientation.mirror_y || orientation.swap_xy
            }) && (touch.driver != "ft6336g"
                || !matches!(touch.connection, TouchConnection::I2c { .. }))
            {
                return Err("touch orientation requires physical FT6336G touch".into());
            }
            if touch.driver == "virtual" {
                if !desktop || !matches!(touch.connection, TouchConnection::Virtual) {
                    return Err("virtual touch requires desktop and no physical connection".into());
                }
            } else {
                let resolved = self.resolved_touch()?.ok_or("unsupported touch driver")?;
                if !matches!((display.width, display.height), (240, 320) | (320, 240)) {
                    return Err("FT6336G touch requires a 240x320 or 320x240 display".into());
                }
                if resolved.address != 0x38 || !(1..=400_000).contains(&resolved.bus.frequency) {
                    return Err(
                        "FT6336G requires I2C address 0x38 and frequency at most 400000 Hz".into(),
                    );
                }
                if matches!(touch.connection, TouchConnection::LegacyOnboard) {
                    claim_pin(resolved.bus.pin_a)?;
                    claim_pin(resolved.bus.pin_b)?;
                    if !ports.insert((1, resolved.bus.port)) {
                        return Err("onboard touch requires dedicated I2C0".into());
                    }
                }
                if let Some(pin) = resolved.reset {
                    claim_pin(pin)?;
                }
                if let Some(pin) = resolved.interrupt {
                    claim_pin(pin)?;
                }
            }
        }
        crate::storage_config::validate(
            &self.drives,
            &self.target,
            desktop,
            None,
            &mut ports,
            claim_pin,
        )?;
        Ok(())
    }

    pub fn json(&self, output: &mut String, on_data: Option<&[Option<usize>]>) {
        self.json_with_policy(output, on_data, false);
    }
    pub(crate) fn json_with_policy(
        &self,
        output: &mut String,
        on_data: Option<&[Option<usize>]>,
        _include_policy: bool,
    ) {
        output.push_str("{\"target\":");
        json_string(output, &self.target);
        output.push_str(",\"chip\":");
        json_string(output, &self.chip);
        output.push_str(",\"revision\":");
        json_string(output, &self.revision);
        output.push_str(",\"buses\":[");
        for (index, bus) in self.buses.iter().enumerate() {
            if index != 0 {
                output.push(',');
            }
            if bus.kind == 0 {
                let _ = write!(
                    output,
                    "{{\"kind\":\"spi\",\"port\":{},\"pins\":{{\"sck\":{},\"mosi\":{},\"miso\":",
                    bus.port, bus.pin_a, bus.pin_b
                );
                pin_json(output, bus.pin_c);
                output.push_str("},\"frequencyHz\":0}");
            } else {
                let _ = write!(output, "{{\"kind\":\"i2c\",\"port\":{},\"pins\":{{\"sda\":{},\"scl\":{}}},\"frequencyHz\":{}}}", bus.port, bus.pin_a, bus.pin_b, bus.frequency);
            }
        }
        output.push_str("],\"gpios\":[");
        for (index, gpio) in self.gpios.iter().enumerate() {
            if index != 0 {
                output.push(',');
            }
            let _ = write!(
                output,
                "{{\"pin\":{},\"direction\":\"{}\",\"initial\":{},\"pull\":\"{}\"}}",
                gpio.pin,
                if gpio.direction == 0 {
                    "input"
                } else {
                    "output"
                },
                gpio.initial,
                ["none", "up", "down"][gpio.pull as usize]
            );
        }
        output.push_str("],\"display\":");
        if let Some(display) = &self.display {
            output.push_str("{\"driver\":");
            json_string(output, &display.driver);
            if let Some(orientation) = display.orientation {
                let _ = write!(output, ",\"rotation\":{},\"mirrorX\":{},\"mirrorY\":{},\"colorOrder\":\"{}\",\"invertColor\":{}",
                    orientation.rotation, orientation.mirror_x, orientation.mirror_y,
                    if orientation.color_order == 0 { "rgb" } else { "bgr" }, orientation.invert_color);
            }
            let _ = write!(
                output,
                ",\"width\":{},\"height\":{},\"connection\":",
                display.width, display.height
            );
            match &display.connection {
                Connection::Virtual => output.push_str("null"),
                Connection::Spi {
                    bus,
                    cs,
                    dc,
                    reset,
                    frequency,
                    mode,
                } => {
                    let _ = write!(output, "{{\"kind\":\"spi\",\"bus\":{bus},\"cs\":");
                    pin_json(output, *cs);
                    let _ = write!(output, ",\"dc\":{dc},\"reset\":");
                    pin_json(output, *reset);
                    let _ = write!(output, ",\"frequencyHz\":{frequency},\"mode\":{mode}}}");
                }
                Connection::I2c {
                    bus,
                    address,
                    reset,
                } => {
                    let _ = write!(
                        output,
                        "{{\"kind\":\"i2c\",\"bus\":{bus},\"address\":{address},\"reset\":"
                    );
                    pin_json(output, *reset);
                    output.push('}');
                }
            }
            output.push('}');
        } else {
            output.push_str("null");
        }
        if self.touch_explicit {
            output.push_str(",\"touch\":");
            if let Some(touch) = &self.touch {
                output.push_str("{\"driver\":");
                json_string(output, &touch.driver);
                output.push_str(",\"connection\":");
                match &touch.connection {
                    TouchConnection::Virtual => output.push_str("null"),
                    TouchConnection::I2c {
                        bus,
                        address,
                        reset,
                        interrupt,
                    } => {
                        let _ = write!(
                            output,
                            "{{\"kind\":\"i2c\",\"bus\":{bus},\"address\":{address},\"reset\":"
                        );
                        pin_json(output, *reset);
                        output.push_str(",\"interrupt\":");
                        pin_json(output, *interrupt);
                        output.push('}');
                    }
                    TouchConnection::LegacyOnboard => {
                        unreachable!("legacy touch cannot be explicit")
                    }
                }
                if let Some(orientation) = touch.orientation {
                    let _ = write!(
                        output,
                        ",\"orientation\":{{\"mirrorX\":{},\"mirrorY\":{},\"swapXY\":{}}}",
                        orientation.mirror_x, orientation.mirror_y, orientation.swap_xy
                    );
                }
                output.push('}');
            } else {
                output.push_str("null");
            }
        }
        if !self.uarts.is_empty() {
            output.push_str(",\"uarts\":[");
            for (id, uart) in self.uarts.iter().enumerate() {
                if id != 0 {
                    output.push(',');
                }
                let _ = write!(output, "{{\"port\":{},\"pins\":{{\"tx\":{},\"rx\":{}}},\"baudRate\":{},\"dataBits\":{},\"parity\":\"{}\",\"stopBits\":{},\"onReadable\":",
                    uart.port, uart.tx, uart.rx, uart.baud_rate, uart.data_bits,
                    ["none", "odd", "even"][uart.parity as usize], uart.stop_bits);
                if let Some(function) = uart.on_readable {
                    let _ = write!(output, "{function}");
                } else {
                    output.push_str("null");
                }
                if let Some(callbacks) = on_data {
                    output.push_str(",\"onData\":");
                    if let Some(function) = callbacks[id] {
                        let _ = write!(output, "{function}");
                    } else {
                        output.push_str("null");
                    }
                }
                output.push('}');
            }
            output.push(']');
        }
        super::peripherals::configuration_json(self, output);
        crate::storage_config::json(&self.drives, output);
        #[cfg(not(target_os = "espidf"))]
        if let Some(audio) = &self.audio {
            audio.json(output);
        }
        // Host build inspection needs this metadata. Do not link its serializer
        // into MCU firmware or include it in ordinary rendering snapshots.
        #[cfg(not(target_os = "espidf"))]
        if _include_policy {
            if let Some(policy) = &self.board_policy {
                output.push_str(",\"boardPolicy\":");
                policy.json(output);
            }
        }
        output.push('}');
    }
}

fn pin_json(output: &mut String, pin: Option<usize>) {
    if let Some(pin) = pin {
        let _ = write!(output, "{pin}");
    } else {
        output.push_str("null");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hosyond() -> Hardware {
        Hardware {
            drives: Vec::new(),
            audio: None,
            board_policy: None,
            touch: Some(Touch::new("ft6336g".into(), TouchConnection::LegacyOnboard)),
            touch_explicit: false,
            target: "hosyond-esp32s3-2.8cap".into(),
            chip: "esp32s3".into(),
            revision: "1".into(),
            buses: vec![Bus {
                kind: 0,
                port: 2,
                pin_a: 12,
                pin_b: 11,
                pin_c: Some(13),
                frequency: 0,
            }],
            display: Some(Display {
                orientation: None,
                driver: "ili9341".into(),
                width: 240,
                height: 320,
                connection: Connection::Spi {
                    bus: 0,
                    cs: Some(10),
                    dc: 46,
                    reset: None,
                    frequency: 20_000_000,
                    mode: 0,
                },
            }),
            gpios: vec![],
            uarts: vec![],
            peripherals: vec![],
            interrupts: vec![],
        }
    }
    #[test]
    fn hosyond_package_validator_protects_implicit_touch_and_backlight() {
        hosyond().validate(1, 0).unwrap();
        for pin in [45, 16, 15, 18, 17] {
            let mut value = hosyond();
            value.gpios.push(Gpio {
                pin,
                direction: 1,
                initial: false,
                pull: 0,
            });
            assert!(value
                .validate(1, 0)
                .unwrap_err()
                .contains("multiple resources"));
        }
        let mut value = hosyond();
        value.buses.push(Bus {
            kind: 1,
            port: 0,
            pin_a: 2,
            pin_b: 14,
            pin_c: None,
            frequency: 400_000,
        });
        assert!(value.validate(1, 0).unwrap_err().contains("dedicated I2C0"));
        let mut value = hosyond();
        value.display.as_mut().unwrap().width = 241;
        assert!(value.validate(1, 0).unwrap_err().contains("dimensions"));
    }
    #[test]
    fn hosyond_and_reference_pin_policies_remain_distinct() {
        let mut value = hosyond();
        value.target = "uvm-esp32s3-reference".into();
        assert!(value.validate(1, 0).unwrap_err().contains("reserved"));
        for pin in [0, 4, 19, 20, 35] {
            let mut value = hosyond();
            value.gpios.push(Gpio {
                pin,
                direction: 1,
                initial: false,
                pull: 0,
            });
            assert!(value.validate(1, 0).unwrap_err().contains("reserved"));
        }
    }

    fn touch_bytes(
        driver: &str,
        connection: Option<(usize, u8, Option<usize>, Option<usize>)>,
    ) -> Vec<u8> {
        let mut bytes = vec![1];
        bytes.extend_from_slice(&(driver.len() as u32).to_le_bytes());
        bytes.extend_from_slice(driver.as_bytes());
        bytes.push(u8::from(connection.is_some()));
        if let Some((bus, address, reset, interrupt)) = connection {
            bytes.extend_from_slice(&(bus as u16).to_le_bytes());
            bytes.push(address);
            bytes.extend_from_slice(&(reset.unwrap_or(65535) as u16).to_le_bytes());
            bytes.extend_from_slice(&(interrupt.unwrap_or(65535) as u16).to_le_bytes());
        }
        bytes
    }

    /// Independent fixture writer: append the successive post-UVM9 sections.
    fn package_bytes(hardware: Hardware, version: u16, touch: &[u8]) -> Vec<u8> {
        use crate::tests::{encode, fixture, function, instruction};
        let mut package = fixture();
        package.startup = Some(package.functions.len());
        package.functions.push(function(
            vec![instruction(0, 0, 0, 0), instruction(16, 0, 0, 0)],
            1,
        ));
        package.callables = Some(vec![None; package.functions.len()]);
        if hardware.display.is_none() {
            package.widgets.clear();
            package.bindings.clear();
            package.events.clear();
        }
        package.hardware = Some(hardware);
        let mut bytes = encode(&package);
        assert_eq!(&bytes[..4], b"UVM9");
        if version >= 10 {
            bytes.extend_from_slice(&(package.functions.len() as u16).to_le_bytes());
            for _ in &package.functions {
                bytes.extend_from_slice(&[0, 0]);
            }
        }
        if version >= 12 {
            bytes.extend_from_slice(&[0; 4]);
        }
        if version >= 13 {
            bytes.extend_from_slice(&(package.functions.len() as u16).to_le_bytes());
            for _ in &package.functions {
                bytes.extend_from_slice(&[0, 255]);
            }
        }
        if version >= 15 {
            bytes.extend_from_slice(&[0; 2]);
        }
        if version >= 16 {
            bytes.extend_from_slice(touch);
        }
        let magic: &[u8] = match version {
            9 => b"UVM9",
            15 => b"UVMF",
            16 => b"UVMG",
            _ => panic!("unsupported test version"),
        };
        bytes[..4].copy_from_slice(magic);
        bytes[4..6].copy_from_slice(&version.to_le_bytes());
        bytes[6..8].copy_from_slice(&version.to_le_bytes());
        let length = bytes.len() - 16;
        let checksum = crate::crc32(&bytes[16..]);
        bytes[8..12].copy_from_slice(&(length as u32).to_le_bytes());
        bytes[12..16].copy_from_slice(&checksum.to_le_bytes());
        bytes
    }

    #[test]
    fn legacy_packages_resolve_implicit_touch_without_changing_bus_metadata() {
        for version in [9, 15] {
            let package =
                crate::Package::from_bytes(&package_bytes(hosyond(), version, &[])).unwrap();
            let hardware = package.hardware().unwrap();
            assert!(!hardware.touch_explicit);
            assert_eq!(hardware.buses.len(), 1);
            let touch = hardware.resolved_touch().unwrap().unwrap();
            assert_eq!(
                (
                    touch.bus.port,
                    touch.bus.pin_a,
                    touch.bus.pin_b,
                    touch.bus.frequency
                ),
                (0, 16, 15, 400_000)
            );
            assert_eq!(
                (touch.address, touch.reset, touch.interrupt),
                (0x38, Some(18), Some(17))
            );
            assert!(!package.description_json().contains("\"touch\":"));
        }
    }

    #[test]
    fn v16_disabled_touch_releases_auxiliaries_but_preserves_backlight_and_injected_clicks() {
        let mut hardware = hosyond();
        hardware.gpios.push(Gpio {
            pin: 18,
            direction: 1,
            initial: false,
            pull: 0,
        });
        hardware.buses.push(Bus {
            kind: 1,
            port: 0,
            pin_a: 16,
            pin_b: 15,
            pin_c: None,
            frequency: 400_000,
        });
        assert!(crate::Package::from_bytes(&package_bytes(hardware.clone(), 15, &[])).is_err());
        let bytes = package_bytes(hardware.clone(), 16, &[0]);
        let package = crate::Package::from_bytes(&bytes).unwrap();
        assert!(package.hardware().unwrap().touch_explicit);
        assert!(package
            .hardware()
            .unwrap()
            .resolved_touch()
            .unwrap()
            .is_none());
        assert!(package.description_json().contains("\"touch\":null"));
        let mut runtime = crate::Runtime::new(package, 100).unwrap();
        runtime.command("click 2").unwrap();
        assert_eq!(runtime.widgets[1].text, "Count: 1");
        hardware.gpios[0].pin = 45;
        assert!(
            crate::Package::from_bytes(&package_bytes(hardware, 16, &[0]))
                .unwrap_err()
                .contains("multiple resources")
        );
    }

    #[test]
    fn v16_touch_descriptor_roundtrips_in_memory_and_indexed_loaders() {
        let mut hardware = hosyond();
        hardware.buses.push(Bus {
            kind: 1,
            port: 1,
            pin_a: 2,
            pin_b: 14,
            pin_c: None,
            frequency: 100_000,
        });
        let bytes = package_bytes(
            hardware,
            16,
            &touch_bytes("ft6336g", Some((1, 0x38, None, Some(17)))),
        );
        let package = crate::Package::from_bytes(&bytes).unwrap();
        let indexed = crate::Package::from_reader(std::io::Cursor::new(bytes)).unwrap();
        assert_eq!(package.description_json(), indexed.description_json());
        let touch = package
            .hardware()
            .unwrap()
            .resolved_touch()
            .unwrap()
            .unwrap();
        assert_eq!(
            (
                touch.bus.port,
                touch.bus.pin_a,
                touch.bus.pin_b,
                touch.bus.frequency
            ),
            (1, 2, 14, 100_000)
        );
        assert_eq!((touch.reset, touch.interrupt), (None, Some(17)));
        assert!(package.description_json().contains("\"touch\":{\"driver\":\"ft6336g\",\"connection\":{\"kind\":\"i2c\",\"bus\":1,\"address\":56,\"reset\":null,\"interrupt\":17}}"));
        let mut desktop = hosyond();
        desktop.target = "desktop".into();
        desktop.chip = "desktop".into();
        let package =
            crate::Package::from_bytes(&package_bytes(desktop, 16, &touch_bytes("virtual", None)))
                .unwrap();
        assert!(package
            .hardware()
            .unwrap()
            .resolved_touch()
            .unwrap()
            .is_none());
        assert!(package
            .description_json()
            .contains("\"touch\":{\"driver\":\"virtual\",\"connection\":null}"));
    }

    #[test]
    fn v16_touch_rejects_malformed_descriptors_and_resource_conflicts() {
        let mut hardware = hosyond();
        hardware.buses.push(Bus {
            kind: 1,
            port: 0,
            pin_a: 16,
            pin_b: 15,
            pin_c: None,
            frequency: 400_000,
        });
        for touch in [
            vec![],
            vec![2],
            vec![0, 0],
            touch_bytes("unknown", None),
            touch_bytes("virtual", None),
            touch_bytes("ft6336g", None),
            touch_bytes("ft6336g", Some((0, 0x38, None, None))),
            touch_bytes("ft6336g", Some((2, 0x38, None, None))),
            touch_bytes("ft6336g", Some((1, 0x39, None, None))),
            touch_bytes("ft6336g", Some((1, 0x38, Some(16), None))),
            touch_bytes("ft6336g", Some((1, 0x38, Some(17), Some(17)))),
            touch_bytes("ft6336g", Some((1, 0x38, None, Some(0)))),
            vec![1, 0, 0, 0, 0, 2],
        ] {
            assert!(
                crate::Package::from_bytes(&package_bytes(hardware.clone(), 16, &touch)).is_err(),
                "accepted malformed touch: {touch:?}"
            );
        }
        let valid = touch_bytes("ft6336g", Some((1, 0x38, None, None)));
        hardware.buses[1].frequency = 400_001;
        assert!(
            crate::Package::from_bytes(&package_bytes(hardware, 16, &valid))
                .unwrap_err()
                .contains("400000")
        );
        let mut small = hosyond();
        small.target = "desktop".into();
        small.chip = "desktop".into();
        small.display = Some(Display {
            orientation: None,
            driver: "virtual".into(),
            width: 128,
            height: 64,
            connection: Connection::Virtual,
        });
        small.buses.push(Bus {
            kind: 1,
            port: 0,
            pin_a: 16,
            pin_b: 15,
            pin_c: None,
            frequency: 400_000,
        });
        assert!(
            crate::Package::from_bytes(&package_bytes(small, 16, &valid))
                .unwrap_err()
                .contains("240x320")
        );
        let mut no_display = hosyond();
        no_display.display = None;
        no_display.touch = Some(Touch::new("virtual".into(), TouchConnection::Virtual));
        assert!(no_display
            .validate(0, 0)
            .unwrap_err()
            .contains("requires a display"));
    }

    fn orientation_bytes(
        rotation: u16,
        mirror_x: u8,
        mirror_y: u8,
        color: u8,
        invert: u8,
    ) -> Vec<u8> {
        let [lo, hi] = rotation.to_le_bytes();
        vec![1, lo, hi, mirror_x, mirror_y, color, invert]
    }

    fn oriented_package_bytes(hardware: Hardware, orientation: &[u8]) -> Vec<u8> {
        let mut bytes = package_bytes(hardware, 16, &[0]);
        bytes.extend_from_slice(orientation);
        bytes[..4].copy_from_slice(b"UVMH");
        bytes[4..6].copy_from_slice(&17_u16.to_le_bytes());
        bytes[6..8].copy_from_slice(&17_u16.to_le_bytes());
        let length = bytes.len() - 16;
        let checksum = crate::crc32(&bytes[16..]);
        bytes[8..12].copy_from_slice(&(length as u32).to_le_bytes());
        bytes[12..16].copy_from_slice(&checksum.to_le_bytes());
        bytes
    }

    fn calibration_hardware() -> Hardware {
        let mut hardware = hosyond();
        hardware.buses.push(Bus {
            kind: 1,
            port: 0,
            pin_a: 16,
            pin_b: 15,
            pin_c: None,
            frequency: 400_000,
        });
        hardware
    }

    /// Independent UVM17..20 suffix writer. Deliberately accepts malformed
    /// calibration bytes so parser tests can keep payload length/CRC valid.
    fn calibrated_package_bytes(
        hardware: Hardware,
        version: u16,
        touch: &[u8],
        calibration: &[u8],
    ) -> Vec<u8> {
        let orientation = hardware.display.as_ref().map(|display| {
            display.orientation.unwrap_or(DisplayOrientation {
                rotation: if display.width > display.height {
                    90
                } else {
                    0
                },
                mirror_x: false,
                mirror_y: false,
                color_order: 0,
                invert_color: false,
            })
        });
        let mut bytes = package_bytes(hardware, 16, touch);
        if let Some(orientation) = orientation {
            bytes.extend_from_slice(&orientation_bytes(
                orientation.rotation,
                u8::from(orientation.mirror_x),
                u8::from(orientation.mirror_y),
                orientation.color_order,
                u8::from(orientation.invert_color),
            ));
        } else {
            bytes.push(0);
        }
        if version >= 19 {
            bytes.extend_from_slice(&[0, 0]); // No native widget descriptors.
        }
        bytes.extend_from_slice(calibration);
        bytes[..4].copy_from_slice(match version {
            17 => b"UVMH",
            18 => b"UVMI",
            19 => b"UVMJ",
            20 => b"UVMK",
            _ => panic!("unsupported calibration test version"),
        });
        bytes[4..6].copy_from_slice(&version.to_le_bytes());
        bytes[6..8].copy_from_slice(&version.to_le_bytes());
        let length = bytes.len() - 16;
        let checksum = crate::crc32(&bytes[16..]);
        bytes[8..12].copy_from_slice(&(length as u32).to_le_bytes());
        bytes[12..16].copy_from_slice(&checksum.to_le_bytes());
        bytes
    }

    #[test]
    fn v20_touch_calibration_roundtrips_all_flags_and_display_rotations() {
        let touch = touch_bytes("ft6336g", Some((1, 0x38, Some(18), Some(17))));
        for rotation in [0, 90, 180, 270] {
            for flags in 0..8_u8 {
                let mut hardware = calibration_hardware();
                let display = hardware.display.as_mut().unwrap();
                if matches!(rotation, 90 | 270) {
                    (display.width, display.height) = (320, 240);
                }
                display.orientation = Some(DisplayOrientation {
                    rotation,
                    mirror_x: true,
                    mirror_y: true,
                    color_order: 1,
                    invert_color: true,
                });
                let bytes = calibrated_package_bytes(hardware, 20, &touch, &[flags]);
                let package = crate::Package::from_bytes(&bytes).unwrap();
                let indexed = crate::Package::from_reader(std::io::Cursor::new(bytes)).unwrap();
                assert_eq!(package.description_json(), indexed.description_json());
                let expected = (flags != 0).then_some(TouchOrientation {
                    mirror_x: flags & 1 != 0,
                    mirror_y: flags & 2 != 0,
                    swap_xy: flags & 4 != 0,
                });
                let hardware = package.hardware().unwrap();
                assert_eq!(hardware.touch.as_ref().unwrap().orientation, expected);
                assert_eq!(
                    hardware.resolved_touch().unwrap().unwrap().orientation,
                    expected
                );
                assert_eq!(
                    hardware
                        .display
                        .as_ref()
                        .unwrap()
                        .orientation
                        .unwrap()
                        .rotation,
                    rotation
                );
                let mut runtime = crate::Runtime::new(package, 100).unwrap();
                let snapshot = runtime.snapshot_json().unwrap();
                let description = indexed.description_json();
                if let Some(orientation) = expected {
                    let json = format!(
                        "\"orientation\":{{\"mirrorX\":{},\"mirrorY\":{},\"swapXY\":{}}}",
                        orientation.mirror_x, orientation.mirror_y, orientation.swap_xy
                    );
                    assert!(description.contains(&json));
                    assert!(snapshot.contains(&json));
                } else {
                    assert!(!description.contains("\"orientation\":"));
                    assert!(!snapshot.contains("\"orientation\":"));
                }
                runtime.command("click 2").unwrap();
                assert_eq!(runtime.widgets[1].text, "Count: 1");
            }
        }
    }

    #[test]
    fn v20_touch_calibration_rejects_bad_headers_reserved_flags_and_tail() {
        let touch = touch_bytes("ft6336g", Some((1, 0x38, None, None)));
        for flags in [8, 16, 32, 64, 128, 255] {
            let bytes = calibrated_package_bytes(calibration_hardware(), 20, &touch, &[flags]);
            assert!(crate::Package::from_bytes(&bytes)
                .unwrap_err()
                .contains("reserved flags"));
            assert!(crate::Package::from_reader(std::io::Cursor::new(bytes)).is_err());
        }
        for (tail, error) in [(&[][..], "truncated"), (&[1, 0][..], "trailing")] {
            let bytes = calibrated_package_bytes(calibration_hardware(), 20, &touch, tail);
            assert!(crate::Package::from_bytes(&bytes)
                .unwrap_err()
                .contains(error));
            assert!(crate::Package::from_reader(std::io::Cursor::new(bytes)).is_err());
        }
        let bytes = calibrated_package_bytes(calibration_hardware(), 20, &touch, &[1]);
        for index in [3, 4, 6] {
            let mut bad = bytes.clone();
            bad[index] = if index == 3 { b'J' } else { 19 };
            assert!(crate::Package::from_bytes(&bad)
                .unwrap_err()
                .contains("version"));
        }
        let mut truncated = bytes.clone();
        truncated.pop();
        assert!(crate::Package::from_bytes(&truncated)
            .unwrap_err()
            .contains("truncated"));
        let mut corrupt = bytes;
        *corrupt.last_mut().unwrap() ^= 1;
        assert!(crate::Package::from_bytes(&corrupt)
            .unwrap_err()
            .contains("checksum"));
    }

    #[test]
    fn v20_touch_calibration_requires_physical_touch_but_zero_preserves_old_metadata() {
        let touch = touch_bytes("ft6336g", Some((1, 0x38, None, None)));
        for version in [17, 18, 19] {
            let old = crate::Package::from_bytes(&calibrated_package_bytes(
                calibration_hardware(),
                version,
                &touch,
                &[],
            ))
            .unwrap();
            let zero = crate::Package::from_bytes(&calibrated_package_bytes(
                calibration_hardware(),
                20,
                &touch,
                &[0],
            ))
            .unwrap();
            assert_eq!(old.description_json(), zero.description_json());
            assert_eq!(
                old.hardware()
                    .unwrap()
                    .resolved_touch()
                    .unwrap()
                    .unwrap()
                    .orientation,
                None
            );
            assert!(crate::Package::from_bytes(&calibrated_package_bytes(
                calibration_hardware(),
                version,
                &touch,
                &[1],
            ))
            .unwrap_err()
            .contains("trailing"));
        }
        let mut desktop = calibration_hardware();
        desktop.target = "desktop".into();
        desktop.chip = "desktop".into();
        let virtual_touch = touch_bytes("virtual", None);
        let mut headless = calibration_hardware();
        headless.display = None;
        for (hardware, touch) in [
            (calibration_hardware(), vec![0]),
            (desktop, virtual_touch),
            (headless, vec![0]),
        ] {
            let zero = crate::Package::from_bytes(&calibrated_package_bytes(
                hardware.clone(),
                20,
                &touch,
                &[0],
            ))
            .unwrap();
            let old = crate::Package::from_bytes(&calibrated_package_bytes(
                hardware.clone(),
                19,
                &touch,
                &[],
            ))
            .unwrap();
            assert_eq!(zero.description_json(), old.description_json());
            assert!(crate::Package::from_bytes(&calibrated_package_bytes(
                hardware,
                20,
                &touch,
                &[1],
            ))
            .unwrap_err()
            .contains("requires physical FT6336G"));
        }
        let mut legacy = hosyond();
        legacy.touch.as_mut().unwrap().orientation = Some(TouchOrientation {
            mirror_x: true,
            mirror_y: false,
            swap_xy: false,
        });
        assert!(legacy
            .validate(3, 3)
            .unwrap_err()
            .contains("requires physical FT6336G"));
    }

    #[test]
    fn v20_touch_calibration_reaches_platform_and_survives_reset_with_cleanup() {
        use crate::platform::PlatformHardware;
        use std::{cell::RefCell, rc::Rc};
        #[derive(Default)]
        struct Observations {
            orientations: Vec<Option<TouchOrientation>>,
            shutdowns: usize,
            fail: bool,
        }
        struct Host(Rc<RefCell<Observations>>);
        impl PlatformHardware for Host {
            fn configure(&mut self, hardware: &Hardware) -> Result<()> {
                let touch = hardware.resolved_touch()?.ok_or("missing touch")?;
                let mut observed = self.0.borrow_mut();
                observed.orientations.push(touch.orientation);
                if observed.fail {
                    Err("touch setup failed".into())
                } else {
                    Ok(())
                }
            }
            fn gpio_read(&mut self, _: u16) -> Result<bool> {
                Ok(false)
            }
            fn gpio_write(&mut self, _: u16, _: bool) -> Result<()> {
                Ok(())
            }
            fn serial_write(&mut self, _: u8, _: &[u8]) -> Result<()> {
                Ok(())
            }
            fn shutdown(&mut self) {
                self.0.borrow_mut().shutdowns += 1;
            }
        }
        let expected = Some(TouchOrientation {
            mirror_x: true,
            mirror_y: true,
            swap_xy: true,
        });
        let touch = touch_bytes("ft6336g", Some((1, 0x38, Some(18), Some(17))));
        let package = crate::Package::from_bytes(&calibrated_package_bytes(
            calibration_hardware(),
            20,
            &touch,
            &[7],
        ))
        .unwrap();
        let observed = Rc::new(RefCell::new(Observations::default()));
        let mut runtime =
            crate::Runtime::new_platform(package, 100, None, Box::new(Host(observed.clone())))
                .unwrap();
        assert_eq!(observed.borrow().orientations, [expected]);
        runtime.command("dispose");
        assert_eq!(observed.borrow().shutdowns, 1);
        assert!(runtime.command("click 2").unwrap().contains("disposed"));
        runtime.command("reset");
        assert_eq!(observed.borrow().orientations, [expected, expected]);
        assert!(!runtime.is_faulted());
        observed.borrow_mut().fail = true;
        runtime.command("reset");
        assert!(runtime.is_faulted());
        assert_eq!(
            observed.borrow().orientations,
            [expected, expected, expected]
        );
        assert_eq!(observed.borrow().shutdowns, 3);
        assert!(runtime.widgets.is_empty());
        observed.borrow_mut().fail = false;
        runtime.command("reset");
        assert!(!runtime.is_faulted());
        assert_eq!(observed.borrow().orientations, [expected; 4]);
        drop(runtime);
        assert_eq!(observed.borrow().shutdowns, 4);
    }

    #[test]
    fn v17_orientation_roundtrips_every_quarter_turn_and_flag_in_both_loaders() {
        for rotation in [0, 90, 180, 270] {
            for flags in 0..16_u8 {
                let mut hardware = hosyond();
                let display = hardware.display.as_mut().unwrap();
                if matches!(rotation, 90 | 270) {
                    display.width = 320;
                    display.height = 240;
                }
                let encoded = orientation_bytes(
                    rotation,
                    flags & 1,
                    (flags >> 1) & 1,
                    (flags >> 2) & 1,
                    (flags >> 3) & 1,
                );
                let bytes = oriented_package_bytes(hardware, &encoded);
                let package = crate::Package::from_bytes(&bytes).unwrap();
                let indexed = crate::Package::from_reader(std::io::Cursor::new(bytes)).unwrap();
                assert_eq!(package.description_json(), indexed.description_json());
                let orientation = package
                    .hardware()
                    .unwrap()
                    .display
                    .as_ref()
                    .unwrap()
                    .orientation
                    .unwrap();
                assert_eq!(
                    orientation,
                    DisplayOrientation {
                        rotation,
                        mirror_x: flags & 1 != 0,
                        mirror_y: flags & 2 != 0,
                        color_order: (flags >> 2) & 1,
                        invert_color: flags & 8 != 0,
                    }
                );
                let json = package.description_json();
                assert!(json.contains(&format!("\"rotation\":{rotation},\"mirrorX\":{},\"mirrorY\":{},\"colorOrder\":\"{}\",\"invertColor\":{}",
                    orientation.mirror_x, orientation.mirror_y, if orientation.color_order == 0 { "rgb" } else { "bgr" }, orientation.invert_color)));
            }
        }
    }

    #[test]
    fn v17_rejects_malformed_orientation_presence_rotation_flags_and_tail() {
        let valid = orientation_bytes(0, 0, 0, 0, 0);
        for length in 0..valid.len() {
            assert!(crate::Package::from_bytes(&oriented_package_bytes(
                hosyond(),
                &valid[..length]
            ))
            .is_err());
        }
        for bytes in [
            vec![0],
            vec![2],
            vec![255],
            orientation_bytes(1, 0, 0, 0, 0),
            orientation_bytes(360, 0, 0, 0, 0),
        ] {
            assert!(
                crate::Package::from_bytes(&oriented_package_bytes(hosyond(), &bytes)).is_err()
            );
        }
        for index in 3..7 {
            for invalid in [2, 255] {
                let mut bytes = valid.clone();
                bytes[index] = invalid;
                assert!(
                    crate::Package::from_bytes(&oriented_package_bytes(hosyond(), &bytes)).is_err()
                );
            }
        }
        let mut extra = valid.clone();
        extra.push(0);
        assert!(
            crate::Package::from_bytes(&oriented_package_bytes(hosyond(), &extra))
                .unwrap_err()
                .contains("trailing")
        );
        let mut headless = hosyond();
        headless.display = None;
        let package =
            crate::Package::from_bytes(&oriented_package_bytes(headless.clone(), &[0])).unwrap();
        assert!(package.hardware().unwrap().display.is_none());
        assert!(
            crate::Package::from_bytes(&oriented_package_bytes(headless, &valid))
                .unwrap_err()
                .contains("presence")
        );
    }

    #[test]
    fn v17_rotation_checks_driver_geometry_while_legacy_orientation_remains_absent() {
        for rotation in [0, 90, 180, 270] {
            let swapped = matches!(rotation, 90 | 270);
            for (width, height) in [(240, 320), (320, 240)] {
                let mut hardware = hosyond();
                hardware.display.as_mut().unwrap().width = width;
                hardware.display.as_mut().unwrap().height = height;
                for version in [9, 15, 16] {
                    let package =
                        crate::Package::from_bytes(&package_bytes(hardware.clone(), version, &[0]))
                            .unwrap();
                    assert!(package
                        .hardware()
                        .unwrap()
                        .display
                        .as_ref()
                        .unwrap()
                        .orientation
                        .is_none());
                    let json = package.description_json();
                    for field in [
                        "rotation",
                        "mirrorX",
                        "mirrorY",
                        "colorOrder",
                        "invertColor",
                    ] {
                        assert!(!json.contains(&format!("\"{field}\":")));
                    }
                }
                let bytes =
                    oriented_package_bytes(hardware, &orientation_bytes(rotation, 0, 0, 0, 0));
                assert_eq!(
                    crate::Package::from_bytes(&bytes).is_ok(),
                    (width > height) == swapped
                );
            }
            for (width, height) in [
                (1, 1),
                (240, 240),
                (240, 320),
                (320, 240),
                (241, 239),
                (239, 241),
            ] {
                let mut hardware = hosyond();
                let display = hardware.display.as_mut().unwrap();
                display.driver = "st7789".into();
                display.width = width;
                display.height = height;
                let expected = if swapped {
                    width <= 320 && height <= 240
                } else {
                    width <= 240 && height <= 320
                };
                assert_eq!(
                    crate::Package::from_bytes(&oriented_package_bytes(
                        hardware,
                        &orientation_bytes(rotation, 0, 0, 0, 0)
                    ))
                    .is_ok(),
                    expected
                );
            }
            let mut oled = hosyond();
            oled.target = "desktop".into();
            oled.chip = "desktop".into();
            oled.buses = vec![Bus {
                kind: 1,
                port: 0,
                pin_a: 4,
                pin_b: 5,
                pin_c: None,
                frequency: 400_000,
            }];
            oled.display = Some(Display {
                driver: "ssd1306".into(),
                width: 128,
                height: 64,
                connection: Connection::I2c {
                    bus: 0,
                    address: 0x3c,
                    reset: None,
                },
                orientation: None,
            });
            assert_eq!(
                crate::Package::from_bytes(&oriented_package_bytes(
                    oled,
                    &orientation_bytes(rotation, 0, 0, 0, 0)
                ))
                .is_ok(),
                !swapped
            );
            let mut virtual_display = hosyond();
            virtual_display.target = "desktop".into();
            virtual_display.chip = "desktop".into();
            virtual_display.buses.clear();
            virtual_display.display = Some(Display {
                driver: "virtual".into(),
                width: 800,
                height: 480,
                connection: Connection::Virtual,
                orientation: None,
            });
            crate::Package::from_bytes(&oriented_package_bytes(
                virtual_display,
                &orientation_bytes(rotation, 1, 1, 1, 1),
            ))
            .unwrap();
        }
    }
}
