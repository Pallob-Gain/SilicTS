// SilicTS frozen build-time board and driver policy. Project license not selected.
// UVM26 stores this bounded binary metadata, never a JSON parser or runtime registry.
// Policy validation runs at package load; hardware operations retain their native paths.
#[cfg(not(target_os = "espidf"))]
use crate::json_string;
use crate::{
    add_string_storage,
    hardware::{Connection, Hardware, TouchConnection},
    Reader, Result,
};
use std::collections::BTreeSet;
#[cfg(not(target_os = "espidf"))]
use std::fmt::Write;

pub const INPUT: u16 = 1;
pub const OUTPUT: u16 = 2;
pub const PULL_UP: u16 = 4;
pub const PULL_DOWN: u16 = 8;
pub const INTERRUPT: u16 = 32;
pub const SPI: u16 = 64;
pub const I2C: u16 = 128;
pub const UART: u16 = 256;
pub const ADC: u16 = 512;
const ALL_CAPABILITIES: u16 = 1023;
const MAX_POLICY_BYTES: usize = 65536;

#[derive(Clone, Debug)]
pub struct PinPolicy {
    pub number: usize,
    pub capabilities: u16,
    pub available: bool,
}
#[derive(Clone, Debug)]
pub struct ConsoleUart {
    pub port: u8,
    pub tx: usize,
    pub rx: usize,
    pub baud_rate: usize,
}
#[derive(Clone, Debug)]
pub struct Geometry {
    pub native_width: usize,
    pub native_height: usize,
    pub exact: bool,
    pub rotations: u8,
    /// Optional accepted native-orientation dimensions; empty means any bounded size.
    pub sizes: Vec<(usize, usize)>,
}
#[derive(Clone, Debug)]
pub struct DriverPolicy {
    pub id: String,
    pub version: String,
    pub sha256: String,
    /// Display = 0, touch = 1.
    pub kind: u8,
    /// Virtual = 0, SPI = 1, I2C = 2, none = 3.
    pub transport: u8,
    pub geometry: Option<Geometry>,
    pub address: Option<u8>,
    pub max_frequency_hz: usize,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PsramPolicy {
    pub size_mib: u8,
    /// Quad = 1, octal = 2. Zero is reserved for absent PSRAM on the wire.
    pub interface: u8,
}
impl PsramPolicy {
    fn valid(&self) -> bool {
        match self.interface {
            1 => matches!(self.size_mib, 2 | 4 | 8),
            2 => matches!(self.size_mib, 4 | 8 | 16 | 32 | 64),
            _ => false,
        }
    }
}
#[derive(Clone, Debug)]
pub struct BoardPolicy {
    pub version: u8,
    pub i2s_ports: Vec<u8>,
    pub sha256: String,
    pub pins: Vec<PinPolicy>,
    pub spi_ports: Vec<u8>,
    pub i2c_ports: Vec<u8>,
    pub uart_ports: Vec<u8>,
    pub cpu_frequencies_mhz: Vec<usize>,
    pub flash_size_mib: u8,
    pub psram: Option<PsramPolicy>,
    pub console_uart: Option<ConsoleUart>,
    /// Only the selected onboard display reserves this pin.
    pub backlight_pin: Option<usize>,
    pub adc_pins: Vec<u8>,
    pub ledc_channels: u8,
    pub pcnt_units: u8,
    pub mcpwm_groups: u8,
    pub rmt_tx_channels: u8,
    pub drivers: Vec<DriverPolicy>,
}
fn boolean(reader: &mut Reader<'_>) -> Result<bool> {
    match reader.u8()? {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err("invalid board policy Boolean".into()),
    }
}
fn short_text(reader: &mut Reader<'_>, strings: &mut usize, max: usize) -> Result<String> {
    // Bound before allocation; Reader::string's general limit is larger.
    let len = reader.u32()?;
    if len == 0 || len > max {
        return Err("invalid board policy string length".into());
    }
    add_string_storage(strings, len)?;
    String::from_utf8(reader.bytes(len)?).map_err(|_| "invalid board policy UTF-8".into())
}
fn bytes(reader: &mut Reader<'_>, max: usize) -> Result<Vec<u8>> {
    let count = reader.u8()? as usize;
    if count > max {
        return Err("too many board policy entries".into());
    }
    reader.bytes(count)
}
fn optional_pin(reader: &mut Reader<'_>) -> Result<Option<usize>> {
    Ok(Some(reader.u16()?).filter(|pin| *pin != 65535))
}
fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn identifier(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_./@+".contains(&c))
}
// These decoded lists contain at most 64 entries. Avoid allocating/sorting a
// BTreeSet merely to reject duplicates, which links several sort implementations.
fn unique<T: PartialEq>(values: &[T]) -> bool {
    values
        .iter()
        .enumerate()
        .all(|(index, value)| !values[..index].contains(value))
}
impl BoardPolicy {
    pub(crate) fn read(reader: &mut Reader<'_>, strings: &mut usize) -> Result<Self> {
        let start = reader.position;
        let version = reader.u8()?;
        if !matches!(version, 1 | 2 | 3) {
            return Err("unsupported board policy version".into());
        }
        let sha256 = short_text(reader, strings, 64)?;
        let mut pins = Vec::new();
        for _ in 0..reader.count(64, "board policy pins")? {
            pins.push(PinPolicy {
                number: reader.u8()? as usize,
                capabilities: reader.u16()? as u16,
                available: boolean(reader)?,
            });
        }
        let spi_ports = bytes(reader, 4)?;
        let i2c_ports = bytes(reader, 4)?;
        let uart_ports = bytes(reader, 4)?;
        let count = reader.u8()? as usize;
        if count > 16 {
            return Err("too many CPU frequencies".into());
        }
        let mut cpu_frequencies_mhz = Vec::new();
        for _ in 0..count {
            cpu_frequencies_mhz.push(reader.u16()?);
        }
        let flash_size_mib = reader.u8()?;
        let console_uart = if boolean(reader)? {
            Some(ConsoleUart {
                port: reader.u8()?,
                tx: reader.u8()? as usize,
                rx: reader.u8()? as usize,
                baud_rate: reader.u32()?,
            })
        } else {
            None
        };
        let backlight_pin = optional_pin(reader)?;
        let adc_pins = bytes(reader, 64)?;
        let ledc_channels = reader.u8()?;
        let pcnt_units = reader.u8()?;
        let mcpwm_groups = reader.u8()?;
        let rmt_tx_channels = reader.u8()?;
        let count = reader.u8()? as usize;
        if count > if version >= 2 { 3 } else { 2 } {
            return Err("too many selected driver policies".into());
        }
        let mut drivers = Vec::new();
        for _ in 0..count {
            drivers.push(DriverPolicy {
                id: short_text(reader, strings, 128)?,
                version: short_text(reader, strings, 32)?,
                sha256: short_text(reader, strings, 64)?,
                kind: reader.u8()?,
                transport: reader.u8()?,
                geometry: if boolean(reader)? {
                    Some(Geometry {
                        native_width: reader.u16()?,
                        native_height: reader.u16()?,
                        exact: boolean(reader)?,
                        rotations: reader.u8()?,
                        sizes: {
                            let count = reader.u8()? as usize;
                            if count > 16 {
                                return Err("too many selected driver geometry sizes".into());
                            }
                            let mut sizes = Vec::with_capacity(count);
                            for _ in 0..count {
                                sizes.push((reader.u16()?, reader.u16()?));
                            }
                            sizes
                        },
                    })
                } else {
                    None
                },
                address: match optional_pin(reader)? {
                    None => None,
                    Some(value) if value <= 255 => Some(value as u8),
                    _ => return Err("invalid driver policy address".into()),
                },
                max_frequency_hz: reader.u32()?,
            });
        }
        let i2s_ports = if version >= 2 {
            bytes(reader, 16)?
        } else {
            Vec::new()
        };
        let psram = if version >= 3 {
            let interface = reader.u8()?;
            let size_mib = reader.u8()?;
            match (interface, size_mib) {
                (0, 0) => None,
                _ => {
                    let policy = PsramPolicy {
                        interface,
                        size_mib,
                    };
                    if !policy.valid() {
                        return Err("invalid board PSRAM policy".into());
                    }
                    Some(policy)
                }
            }
        } else {
            None
        };
        if reader.position - start > MAX_POLICY_BYTES {
            return Err("board policy exceeds 64 KiB".into());
        }
        Ok(Self {
            version,
            i2s_ports,
            sha256,
            pins,
            spi_ports,
            i2c_ports,
            uart_ports,
            cpu_frequencies_mhz,
            flash_size_mib,
            psram,
            console_uart,
            backlight_pin,
            adc_pins,
            ledc_channels,
            pcnt_units,
            mcpwm_groups,
            rmt_tx_channels,
            drivers,
        })
    }
    fn pin(&self, pin: usize, capability: u16) -> Result<()> {
        if self
            .pins
            .iter()
            .any(|p| p.number == pin && p.available && p.capabilities & capability == capability)
        {
            Ok(())
        } else {
            Err(format!(
                "GPIO {pin} is unavailable, reserved, or lacks the required board capability"
            ))
        }
    }
    pub fn driver(&self, kind: u8) -> Option<&DriverPolicy> {
        self.drivers.iter().find(|driver| driver.kind == kind)
    }
    fn validate_policy(&self, hardware: &Hardware) -> Result<bool> {
        // These are platform backend limits, not board/controller name lists.
        // A new platform needs its native backend and matching validation here.
        let chip = hardware.chip.as_str();
        let desktop = chip == "desktop";
        let (gpio_mask, input_only, frequencies, flash): (u64, u64, &[usize], &[u8]) = match chip {
            "desktop" => (u64::MAX, 0, &[80, 160, 240], &[0]),
            "esp32s3" => ((1_u64 << 49) - 1 - (15 << 22), 0, &[80, 160, 240], &[4, 8, 16]),
            // Additional cores use fixed AOT. Their verifier runs on the host.
            #[cfg(not(target_os = "espidf"))]
            "esp32" => (0xff0effffff, 0xfc00000000, &[80, 160, 240], &[2, 4, 8, 16]),
            #[cfg(not(target_os = "espidf"))]
            "esp32s2" => ((1_u64 << 47) - 1 - (15 << 22), 1 << 46, &[80, 160, 240], &[4, 8, 16]),
            #[cfg(not(target_os = "espidf"))]
            "esp32p4" => ((1 << 55) - 1, 0, &[360], &[4, 8, 16]),
            #[cfg(not(target_os = "espidf"))]
            "imxrt1062" => ((1 << 42) - 1, 0, &[600], &[8]),
            // The basic C/H series share one peripheral controller profile.
            #[cfg(not(target_os = "espidf"))]
            _ => compact_esp_limits(chip)?,
            #[cfg(target_os = "espidf")]
            _ => return Err("unsupported native platform for board policy".into()),
        };
        let basic = !desktop && chip != "esp32s3";
        if basic && (self.psram.is_some() || self.ledc_channels != 0
            || self.pcnt_units != 0 || self.mcpwm_groups != 0 || self.rmt_tx_channels != 0) {
            return Err("board policy exceeds core capabilities".into());
        }
        if !matches!(self.version, 1 | 2 | 3)
            || (self.version == 1 && !self.i2s_ports.is_empty())
            || (self.version < 3 && self.psram.is_some())
        {
            return Err("unsupported board policy version or I2S controller set".into());
        }
        if !identifier(&hardware.target, 128)
            || !identifier(&hardware.revision, 32)
            || !digest(&self.sha256)
        {
            return Err("invalid board identity or policy digest".into());
        }
        let mut pins = BTreeSet::new();
        for pin in &self.pins {
            let mask = 1u64.checked_shl(pin.number as u32).unwrap_or(0);
            if gpio_mask & mask == 0
                || (input_only & mask != 0 && pin.capabilities & (OUTPUT | PULL_UP | PULL_DOWN | 16) != 0)
                || (basic && pin.capabilities & ADC != 0 && crate::peripherals::adc1_channel(chip, pin.number).is_none())
                || !pins.insert(pin.number)
                || pin.capabilities & !ALL_CAPABILITIES != 0
                || (chip == "esp32s3" && pin.capabilities & ADC != 0 && !(1..=20).contains(&pin.number))
            {
                return Err("board policy exceeds platform pin capabilities".into());
            }
        }
        if self.pins.len() > 64 {
            return Err("too many board policy pins".into());
        }
        fn ports(values: &[u8], allowed: &[u8]) -> bool {
            values.len() <= allowed.len()
                && values.iter().all(|p| allowed.contains(p))
                && unique(values)
        }
        let compact = cfg!(not(target_os = "espidf")) && matches!(chip, "esp32c2" | "esp32c3" | "esp32c5" | "esp32c6" | "esp32h2");
        if (chip == "imxrt1062" && (!self.spi_ports.is_empty() || !self.i2c_ports.is_empty()
            || !self.uart_ports.is_empty())) || (basic && !self.i2s_ports.is_empty())
            || !ports(&self.spi_ports, if compact { &[2] } else { &[2, 3] })
            || !ports(&self.i2c_ports, if compact { &[0] } else { &[0, 1] })
            || !ports(&self.uart_ports, if compact || chip == "esp32s2" { &[0, 1] } else { &[0, 1, 2] })
            || self.i2s_ports.len() > 16
            || self.i2s_ports.iter().any(|port| *port > 15)
            || !unique(&self.i2s_ports)
        {
            return Err("board policy exceeds platform controller capabilities".into());
        }
        if self.cpu_frequencies_mhz.len() > 16
            || self
                .cpu_frequencies_mhz
                .iter()
                .any(|v| !frequencies.contains(v))
            || !unique(&self.cpu_frequencies_mhz)
        {
            return Err("invalid platform CPU frequencies".into());
        }
        if !flash.contains(&self.flash_size_mib) {
            return Err("unsupported platform flash size".into());
        }
        if let Some(psram) = &self.psram {
            if desktop || !psram.valid() {
                return Err("invalid platform PSRAM policy".into());
            }
        }
        if self.adc_pins.len() > 64
            || self.adc_pins.iter().any(|p| {
                crate::peripherals::adc1_channel(chip, *p as usize).is_none()
                    || self
                        .pins
                        .iter()
                        .all(|pin| pin.number != *p as usize || pin.capabilities & ADC == 0)
            })
            || !unique(&self.adc_pins)
            || self.ledc_channels > 4
            || self.pcnt_units > 4
            || self.mcpwm_groups > 2
            || self.rmt_tx_channels > 4
        {
            return Err("board policy exceeds platform peripheral capabilities".into());
        }
        if let Some(console) = &self.console_uart {
            if desktop
                || !self.uart_ports.contains(&console.port)
                || console.tx == console.rx
                || !(1..=5_000_000).contains(&console.baud_rate)
            {
                return Err("invalid board console UART".into());
            }
            self.pin(console.tx, UART | OUTPUT)?;
            self.pin(console.rx, UART | INPUT)?;
        }
        let mut kinds = BTreeSet::new();
        if self.drivers.len() > if self.version >= 2 { 3 } else { 2 } {
            return Err("too many selected drivers".into());
        }
        for driver in &self.drivers {
            if driver.kind > if self.version >= 2 { 2 } else { 1 }
                || driver.transport > if self.version >= 2 { 4 } else { 3 }
                || !kinds.insert(driver.kind)
                || !identifier(&driver.id, 128)
                || !identifier(&driver.version, 32)
                || !digest(&driver.sha256)
            {
                return Err("invalid selected driver policy".into());
            }
            if (driver.kind == 0 && !matches!(driver.transport, 0 | 1 | 2))
                || (driver.kind == 1 && !matches!(driver.transport, 0 | 2 | 3))
                || (driver.kind == 2 && (driver.transport != 4 || driver.geometry.is_some()))
                || (driver.transport == 0 && !desktop)
            {
                return Err("unsupported driver transport for platform".into());
            }
            if let Some(g) = &driver.geometry {
                if g.native_width == 0
                    || g.native_height == 0
                    || g.native_width > 4096
                    || g.native_height > 4096
                    || g.rotations == 0
                    || g.rotations & !15 != 0
                    || g.sizes.len() > 16
                    || g.sizes.iter().any(|&(w, h)| {
                        w == 0
                            || h == 0
                            || w > g.native_width
                            || h > g.native_height
                            || (g.exact && (w, h) != (g.native_width, g.native_height))
                    })
                    || !unique(&g.sizes)
                {
                    return Err("invalid selected driver geometry".into());
                }
            }
            if let Some(address) = driver.address {
                if !matches!(driver.transport, 2 | 4) || !(0x08..=0x77).contains(&address) {
                    return Err("invalid selected driver address".into());
                }
            }
            let ceiling = match driver.transport {
                1 => 80_000_000,
                2 | 4 => 1_000_000,
                _ => 0,
            };
            if driver.max_frequency_hz > ceiling || (ceiling > 0 && driver.max_frequency_hz == 0) {
                return Err("invalid selected driver frequency limit".into());
            }
        }
        Ok(desktop)
    }
    pub(crate) fn validate(
        &self,
        hardware: &Hardware,
        widgets: usize,
        functions: usize,
    ) -> Result<()> {
        let desktop = self.validate_policy(hardware)?;
        let mut used_pins = BTreeSet::new();
        let mut claim = |pin: usize, capability: u16| -> Result<()> {
            self.pin(pin, capability)?;
            if !used_pins.insert(pin) {
                return Err(format!("GPIO {pin} is assigned to multiple resources"));
            }
            Ok(())
        };
        let mut ports = BTreeSet::new();
        for bus in &hardware.buses {
            if !ports.insert((bus.kind, bus.port)) {
                return Err("duplicate peripheral bus controller".into());
            }
            let capability = match bus.kind {
                0 if self.spi_ports.contains(&bus.port) && bus.frequency == 0 => SPI,
                1 if self.i2c_ports.contains(&bus.port)
                    && bus.pin_c.is_none()
                    && (1..=1_000_000).contains(&bus.frequency) =>
                {
                    I2C
                }
                _ => return Err("invalid SPI/I2C controller or bus configuration".into()),
            };
            claim(bus.pin_a, capability | OUTPUT)?;
            claim(bus.pin_b, capability | OUTPUT)?;
            if let Some(pin) = bus.pin_c {
                claim(pin, capability | INPUT)?;
            }
        }
        for gpio in &hardware.gpios {
            if gpio.direction > 1
                || gpio.pull > 2
                || (gpio.direction == 0 && gpio.initial != (gpio.pull == 1))
                || (gpio.direction == 1 && gpio.pull != 0)
            {
                return Err("invalid GPIO direction, pull, or initial value".into());
            }
            claim(
                gpio.pin,
                if gpio.direction == 0 {
                    INPUT
                        | match gpio.pull {
                            1 => PULL_UP,
                            2 => PULL_DOWN,
                            _ => 0,
                        }
                } else {
                    OUTPUT
                },
            )?;
        }
        for uart in &hardware.uarts {
            if !self.uart_ports.contains(&uart.port)
                || !(1..=5_000_000).contains(&uart.baud_rate)
                || !(5..=8).contains(&uart.data_bits)
                || uart.parity > 2
                || !matches!(uart.stop_bits, 1 | 2)
                || uart.on_readable.is_some_and(|f| f >= functions)
            {
                return Err("invalid UART controller or serial configuration".into());
            }
            if !ports.insert((2, uart.port)) {
                return Err("duplicate UART controller".into());
            }
            claim(uart.tx, UART | OUTPUT)?;
            claim(uart.rx, UART | INPUT)?;
        }
        for peripheral in &hardware.peripherals {
            let (limit, capability) = match peripheral.kind {
                0 => {
                    if !self.adc_pins.contains(&(peripheral.pin as u8)) {
                        return Err("ADC pin unavailable on board".into());
                    }
                    (u8::MAX, ADC | INPUT)
                }
                1 => (self.ledc_channels, OUTPUT),
                2 | 5 => (self.pcnt_units, INPUT),
                3 => (self.mcpwm_groups, OUTPUT),
                4 | 6 => (self.rmt_tx_channels, OUTPUT),
                _ => return Err("unknown peripheral resource".into()),
            };
            if peripheral.channel >= limit
                || (peripheral.kind == 6
                    && peripheral.channel.checked_add(1).is_none_or(|v| v >= limit))
            {
                return Err("peripheral exceeds board controller limits".into());
            }
            claim(peripheral.pin, capability)?;
            if let Some(pin) = peripheral.pin_b {
                claim(pin, capability)?;
            }
        }
        crate::peripherals::validate(hardware, functions)?;
        for interrupt in &hardware.interrupts {
            self.pin(hardware.gpios[interrupt.gpio].pin, INPUT | INTERRUPT)?;
        }
        if hardware.display.is_some() != (widgets != 0) {
            return Err("display must be present exactly when widgets are present".into());
        }
        if hardware.display.is_some() != self.driver(0).is_some()
            || hardware.touch.is_some() != self.driver(1).is_some()
            || hardware.audio.is_some() != self.driver(2).is_some()
        {
            return Err("selected driver policy does not match application resources".into());
        }
        if let Some(display) = &hardware.display {
            let driver = self.driver(0).unwrap();
            if display.driver != driver.id {
                return Err("display identity does not match selected driver".into());
            }
            let orientation = display.orientation;
            if !matches!(orientation.rotation, 0 | 90 | 180 | 270) || orientation.color_order > 1 {
                return Err("invalid display orientation".into());
            }
            driver.validate_geometry(display.width, display.height, orientation.rotation)?;
            match &display.connection {
                Connection::Virtual if driver.transport == 0 && desktop => {}
                Connection::Spi {
                    bus,
                    cs,
                    dc,
                    reset,
                    frequency,
                    mode,
                } if driver.transport == 1 => {
                    if hardware.buses.get(*bus).is_none_or(|b| b.kind != 0)
                        || *frequency == 0
                        || *frequency > driver.max_frequency_hz
                        || *mode > 3
                    {
                        return Err("invalid display SPI connection".into());
                    }
                    if let Some(pin) = cs {
                        claim(*pin, OUTPUT)?;
                    }
                    claim(*dc, OUTPUT)?;
                    if let Some(pin) = reset {
                        claim(*pin, OUTPUT)?;
                    }
                }
                Connection::I2c {
                    bus,
                    address,
                    reset,
                } if driver.transport == 2 => {
                    if hardware
                        .buses
                        .get(*bus)
                        .is_none_or(|b| b.kind != 1 || b.frequency > driver.max_frequency_hz)
                        || !(0x08..=0x77).contains(address)
                        || driver.address.is_some_and(|v| v != *address)
                    {
                        return Err("invalid display I2C connection".into());
                    }
                    if let Some(pin) = reset {
                        claim(*pin, OUTPUT)?;
                    }
                }
                _ => return Err("display driver and connection are incompatible".into()),
            }
            if let Some(pin) = self.backlight_pin {
                if driver.transport == 0 {
                    return Err("virtual display cannot reserve physical backlight".into());
                }
                claim(pin, OUTPUT)?;
            }
        } else if self.backlight_pin.is_some() {
            return Err("backlight requires selected display".into());
        }
        if let Some(touch) = &hardware.touch {
            let display = hardware
                .display
                .as_ref()
                .ok_or("touch requires a display")?;
            let driver = self.driver(1).unwrap();
            if touch.driver != driver.id {
                return Err("touch identity does not match selected driver".into());
            }
            driver.validate_geometry(
                display.width,
                display.height,
                display.orientation.rotation,
            )?;
            match &touch.connection {
                TouchConnection::Virtual
                    if driver.transport == 0 && desktop && touch.orientation.is_none() => {}
                TouchConnection::I2c {
                    bus,
                    address,
                    reset,
                    interrupt,
                } if driver.transport == 2 => {
                    if hardware
                        .buses
                        .get(*bus)
                        .is_none_or(|b| b.kind != 1 || b.frequency > driver.max_frequency_hz)
                        || !(0x08..=0x77).contains(address)
                        || driver.address.is_some_and(|v| v != *address)
                    {
                        return Err("invalid touch I2C connection".into());
                    }
                    if let Some(pin) = reset {
                        claim(*pin, OUTPUT)?;
                    }
                    if let Some(pin) = interrupt {
                        claim(*pin, INPUT | INTERRUPT)?;
                    }
                }
                _ => return Err("touch driver and connection are incompatible".into()),
            }
        }
        if let Some(audio) = &hardware.audio {
            let driver = self
                .driver(2)
                .ok_or("audio requires selected driver policy")?;
            if self.version < 2
                || audio.driver != driver.id
                || driver.transport != 4
                || !self.i2s_ports.contains(&audio.i2s_port)
                || !self.i2c_ports.contains(&audio.control_port)
                || !(0x08..=0x77).contains(&audio.address)
                || driver
                    .address
                    .is_some_and(|address| address != audio.address)
                || audio.control_hz == 0
                || audio.control_hz > driver.max_frequency_hz
                || audio.amplifier_active_level > 1
                || (audio.amplifier_pin.is_none() && audio.amplifier_active_level != 0)
                || audio.speaker_channels > 1
                || audio.mic_channels > 1
                || (audio.speaker_channels == 0 && audio.mic_channels == 0)
                || audio.data_out.is_some() != (audio.speaker_channels != 0)
                || audio.data_in.is_some() != (audio.mic_channels != 0)
                || (audio.amplifier_pin.is_some() && audio.speaker_channels == 0)
            {
                return Err(
                    "invalid audio driver, controller, format, or control configuration".into(),
                );
            }
            if let Some((index, bus)) = hardware
                .buses
                .iter()
                .enumerate()
                .find(|(_, bus)| bus.kind == 1 && bus.port == audio.control_port)
            {
                if (bus.pin_a, bus.pin_b) != (audio.sda, audio.scl) {
                    return Err("audio and I2C controller wiring do not match".into());
                }
                let display_conflict = hardware.display.as_ref().is_some_and(|d| matches!(
                    d.connection, Connection::I2c { bus, address, .. } if bus == index && address == audio.address));
                let touch_conflict = hardware.touch.as_ref().is_some_and(|t| matches!(
                    t.connection, TouchConnection::I2c { bus, address, .. } if bus == index && address == audio.address));
                if display_conflict || touch_conflict {
                    return Err("audio I2C address is assigned to another resource".into());
                }
            } else {
                if !ports.insert((1, audio.control_port)) {
                    return Err("duplicate audio control bus".into());
                }
                claim(audio.sda, I2C | OUTPUT)?;
                claim(audio.scl, I2C | OUTPUT)?;
            }
            if !ports.insert((3, audio.i2s_port)) {
                return Err("duplicate I2S controller".into());
            }
            if let Some(pin) = audio.mclk {
                claim(pin, OUTPUT)?;
            }
            claim(audio.bclk, OUTPUT)?;
            claim(audio.ws, OUTPUT)?;
            if let Some(pin) = audio.data_out {
                claim(pin, OUTPUT)?;
            }
            if let Some(pin) = audio.data_in {
                claim(pin, INPUT)?;
            }
            if let Some(pin) = audio.amplifier_pin {
                claim(pin, OUTPUT)?;
            }
        }
        for drive in &hardware.drives {
            if let Some(connection) = &drive.connection {
                if connection.kind == "spi" {
                    if !self.spi_ports.contains(&connection.port) {
                        return Err("storage SPI port unavailable on board".into());
                    }
                    // CS is an ordinary GPIO; SCK/MOSI/MISO must support SPI.
                    for pin in connection.pins.iter().take(3) {
                        self.pin(*pin as usize, SPI)?;
                    }
                }
            }
        }
        crate::storage_config::validate(
            &hardware.drives,
            desktop,
            self.flash_size_mib,
            &mut ports,
            |pin| claim(pin, INPUT | OUTPUT),
        )?;
        Ok(())
    }
    #[cfg(not(target_os = "espidf"))]
    pub(crate) fn json(&self, out: &mut String) {
        let _ = write!(out, "{{\"version\":{},\"sha256\":", self.version);
        json_string(out, &self.sha256);
        out.push_str(",\"pins\":[");
        for (i, p) in self.pins.iter().enumerate() {
            if i != 0 {
                out.push(',');
            }
            let _ = write!(
                out,
                "{{\"number\":{},\"capabilities\":{},\"available\":{}}}",
                p.number, p.capabilities, p.available
            );
        }
        out.push(']');
        fn vector<T: std::fmt::Display>(out: &mut String, name: &str, values: &[T]) {
            let _ = write!(out, ",\"{name}\":[");
            for (i, v) in values.iter().enumerate() {
                if i != 0 {
                    out.push(',');
                }
                let _ = write!(out, "{v}");
            }
            out.push(']');
        }
        vector(out, "spiPorts", &self.spi_ports);
        vector(out, "i2cPorts", &self.i2c_ports);
        vector(out, "uartPorts", &self.uart_ports);
        vector(out, "cpuFrequenciesMHz", &self.cpu_frequencies_mhz);
        let _ = write!(
            out,
            ",\"flashSizeMiB\":{},\"consoleUart\":",
            self.flash_size_mib
        );
        if let Some(c) = &self.console_uart {
            let _ = write!(
                out,
                "{{\"port\":{},\"tx\":{},\"rx\":{},\"baudRate\":{}}}",
                c.port, c.tx, c.rx, c.baud_rate
            );
        } else {
            out.push_str("null");
        }
        out.push_str(",\"backlightPin\":");
        if let Some(pin) = self.backlight_pin {
            let _ = write!(out, "{pin}");
        } else {
            out.push_str("null");
        }
        out.push_str(",\"peripherals\":{");
        out.push_str("\"adcPins\":[");
        for (i, p) in self.adc_pins.iter().enumerate() {
            if i != 0 {
                out.push(',');
            }
            let _ = write!(out, "{p}");
        }
        let _=write!(out,"],\"ledcChannels\":{},\"pcntUnits\":{},\"mcpwmGroups\":{},\"rmtTxChannels\":{}}},\"drivers\":[",self.ledc_channels,self.pcnt_units,self.mcpwm_groups,self.rmt_tx_channels);
        for (i, d) in self.drivers.iter().enumerate() {
            if i != 0 {
                out.push(',');
            }
            out.push_str("{\"id\":");
            json_string(out, &d.id);
            out.push_str(",\"version\":");
            json_string(out, &d.version);
            out.push_str(",\"sha256\":");
            json_string(out, &d.sha256);
            let _ = write!(
                out,
                ",\"kind\":\"{}\",\"transport\":\"{}\",\"geometry\":",
                ["display", "touch", "audio"][d.kind as usize],
                ["virtual", "spi", "i2c", "none", "i2s"][d.transport as usize]
            );
            if let Some(g) = &d.geometry {
                let _ = write!(
                    out,
                    "{{\"nativeWidth\":{},\"nativeHeight\":{},\"exact\":{},\"rotations\":[",
                    g.native_width, g.native_height, g.exact
                );
                let mut sep = false;
                for i in 0..4 {
                    if g.rotations & (1 << i) != 0 {
                        if sep {
                            out.push(',');
                        }
                        let _ = write!(out, "{}", i * 90);
                        sep = true;
                    }
                }
                out.push_str("],\"sizes\":[");
                for (index, (width, height)) in g.sizes.iter().enumerate() {
                    if index != 0 {
                        out.push(',');
                    }
                    let _ = write!(out, "[{width},{height}]");
                }
                out.push_str("]}");
            } else {
                out.push_str("null");
            }
            out.push_str(",\"address\":");
            if let Some(address) = d.address {
                let _ = write!(out, "{address}");
            } else {
                out.push_str("null");
            }
            let _ = write!(out, ",\"maxFrequencyHz\":{}}}", d.max_frequency_hz);
        }
        out.push(']');
        if self.version >= 2 {
            vector(out, "i2sPorts", &self.i2s_ports);
        }
        if self.version >= 3 {
            out.push_str(",\"psram\":");
            if let Some(ram) = &self.psram {
                let interface = if ram.interface == 1 { "quad" } else { "octal" };
                let _ = write!(
                    out,
                    "{{\"sizeMiB\":{},\"interface\":\"{interface}\"}}",
                    ram.size_mib
                );
            } else {
                out.push_str("null");
            }
        }
        out.push('}');
    }
}
impl DriverPolicy {
    fn validate_geometry(&self, width: usize, height: usize, rotation: u16) -> Result<()> {
        if width == 0 || height == 0 || width > 4096 || height > 4096 {
            return Err("invalid display dimensions".into());
        }
        if let Some(g) = &self.geometry {
            if !matches!(rotation, 0 | 90 | 180 | 270) || g.rotations & (1 << (rotation / 90)) == 0
            {
                return Err("driver does not support display rotation".into());
            }
            let (w, h) = if matches!(rotation, 90 | 270) {
                (g.native_height, g.native_width)
            } else {
                (g.native_width, g.native_height)
            };
            if if g.exact {
                (width, height) != (w, h)
            } else {
                width > w || height > h
            } {
                return Err("display dimensions exceed selected driver geometry".into());
            }
            let native_size = if matches!(rotation, 90 | 270) {
                (height, width)
            } else {
                (width, height)
            };
            if !g.sizes.is_empty() && !g.sizes.contains(&native_size) {
                return Err("display dimensions are not a selected driver geometry size".into());
            }
        }
        Ok(())
    }
}

// The portable driver exposes SPI2, I2C0 and both HP UARTs on these parts.
// Pin ranges and normal (non-FPGA) clocks follow each target's ESP-IDF
// soc_caps.h and Kconfig.cpu. Never accept an unknown chip by default.
#[cfg(not(target_os = "espidf"))]
fn compact_esp_limits(chip: &str) -> Result<(u64, u64, &'static [usize], &'static [u8])> {
    let (pins, clocks, flash): (u32, &[usize], &[u8]) = match chip {
        "esp32c2" => (21, &[80, 120], &[2, 4, 8, 16]),
        "esp32c3" => (22, &[80, 160], &[4, 8, 16]),
        "esp32c5" => (29, &[80, 160, 240], &[2, 4, 8, 16]),
        "esp32c6" => (31, &[80, 120, 160], &[4, 8, 16]),
        "esp32h2" => (28, &[48, 64, 96], &[2, 4, 8, 16]),
        _ => return Err("unsupported native platform for board policy".into()),
    };
    Ok(((1u64 << pins) - 1, 0, clocks, flash))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hardware::{Bus, Display, DisplayOrientation, Gpio, Touch, TouchOrientation};

    fn policy() -> BoardPolicy {
        BoardPolicy {
            version: 1,
            i2s_ports: vec![],
            sha256: "a".repeat(64),
            pins: (0..=21)
                .chain(26..=48)
                .map(|number| PinPolicy {
                    number,
                    capabilities: ALL_CAPABILITIES
                        & if (1..=20).contains(&number) {
                            u16::MAX
                        } else {
                            !ADC
                        },
                    available: ![0, 19, 20].contains(&number),
                })
                .collect(),
            spi_ports: vec![2, 3],
            i2c_ports: vec![0, 1],
            uart_ports: vec![0, 1, 2],
            cpu_frequencies_mhz: vec![80, 160, 240],
            flash_size_mib: 16,
            psram: None,
            console_uart: Some(ConsoleUart {
                port: 0,
                tx: 43,
                rx: 44,
                baud_rate: 115200,
            }),
            backlight_pin: None,
            adc_pins: (1..=10).collect(),
            ledc_channels: 4,
            pcnt_units: 4,
            mcpwm_groups: 2,
            rmt_tx_channels: 4,
            drivers: vec![],
        }
    }
    pub(super) fn hardware() -> Hardware {
        Hardware {
            target: "external-maker/new-board".into(),
            chip: "esp32s3".into(),
            revision: "new-rev".into(),
            buses: vec![],
            gpios: vec![],
            uarts: vec![],
            display: None,
            touch: None,
            peripherals: vec![],
            interrupts: vec![],
            drives: vec![],
            audio: None,
            board_policy: Some(Box::new(policy())),
        }
    }
    fn screen() -> Hardware {
        let mut hardware = hardware();
        hardware.buses = vec![
            Bus {
                kind: 0,
                port: 2,
                pin_a: 12,
                pin_b: 11,
                pin_c: Some(13),
                frequency: 0,
            },
            Bus {
                kind: 1,
                port: 0,
                pin_a: 16,
                pin_b: 15,
                pin_c: None,
                frequency: 400000,
            },
        ];
        hardware.display = Some(Display {
            driver: "external-maker/new-screen".into(),
            width: 320,
            height: 240,
            connection: Connection::Spi {
                bus: 0,
                cs: Some(10),
                dc: 46,
                reset: None,
                frequency: 20000000,
                mode: 0,
            },
            orientation: DisplayOrientation {
                rotation: 90,
                mirror_x: true,
                mirror_y: false,
                color_order: 0,
                invert_color: true,
            },
        });
        hardware.touch = Some(Touch {
            fixed_connection: false,
            driver: "external-maker/new-touch".into(),
            connection: TouchConnection::I2c {
                bus: 1,
                address: 0x38,
                reset: Some(18),
                interrupt: Some(17),
            },
            orientation: Some(TouchOrientation {
                mirror_x: true,
                mirror_y: false,
                swap_xy: true,
            }),
        });
        let policy = hardware.board_policy.as_mut().unwrap();
        policy.backlight_pin = Some(45);
        policy.drivers = vec![
            DriverPolicy {
                id: "external-maker/new-screen".into(),
                version: "1.0.0".into(),
                sha256: "b".repeat(64),
                kind: 0,
                transport: 1,
                geometry: Some(Geometry {
                    native_width: 240,
                    native_height: 320,
                    exact: true,
                    rotations: 15,
                    sizes: vec![],
                }),
                address: None,
                max_frequency_hz: 40000000,
            },
            DriverPolicy {
                id: "external-maker/new-touch".into(),
                version: "1.0.0".into(),
                sha256: "c".repeat(64),
                kind: 1,
                transport: 2,
                geometry: Some(Geometry {
                    native_width: 240,
                    native_height: 320,
                    exact: true,
                    rotations: 15,
                    sizes: vec![],
                }),
                address: Some(0x38),
                max_frequency_hz: 400000,
            },
        ];
        hardware
    }
    #[test]
    fn external_board_and_driver_identities_need_no_core_registration() {
        let mut hardware = hardware();
        hardware.gpios.push(Gpio {
            pin: 7,
            direction: 1,
            initial: false,
            pull: 0,
        });
        hardware.validate(0, 0).unwrap();
        let mut screen = screen();
        screen.validate(1, 0).unwrap();
        let resolved = screen.resolved_touch().unwrap().unwrap();
        assert_eq!(resolved.driver, "external-maker/new-touch");
        screen.board_policy = None;
        assert!(screen.resolved_touch().is_err());
        screen.touch.as_mut().unwrap().fixed_connection = true;
        let linked = screen.resolved_touch().unwrap().unwrap();
        assert_eq!(linked.driver, resolved.driver);
        assert_eq!(linked.address, resolved.address);
        assert_eq!(linked.orientation, resolved.orientation);
        screen.buses.clear();
        assert!(screen.resolved_touch().is_err());
    }
    #[test]
    fn generic_policy_rejects_reserved_pins_capability_escalation_and_conflicts() {
        let mut h = hardware();
        h.gpios.push(Gpio {
            pin: 19,
            direction: 1,
            initial: false,
            pull: 0,
        });
        assert!(h.validate(0, 0).unwrap_err().contains("reserved"));
        h.gpios[0].pin = 7;
        h.board_policy
            .as_mut()
            .unwrap()
            .pins
            .iter_mut()
            .find(|p| p.number == 7)
            .unwrap()
            .capabilities = INPUT;
        assert!(h.validate(0, 0).is_err());
        let mut h = hardware();
        h.board_policy.as_mut().unwrap().pins.push(PinPolicy {
            number: 22,
            capabilities: OUTPUT,
            available: true,
        });
        assert!(h.validate(0, 0).unwrap_err().contains("platform pin"));
        let mut h = screen();
        h.gpios.push(Gpio {
            pin: 45,
            direction: 1,
            initial: false,
            pull: 0,
        });
        assert!(h.validate(1, 0).unwrap_err().contains("multiple resources"));
    }
    #[test]
    fn generic_policy_checks_driver_identity_geometry_and_physical_transport_limits() {
        let mut h = screen();
        h.display.as_mut().unwrap().driver = "not-the-selected-driver".into();
        assert!(h.validate(1, 0).unwrap_err().contains("identity"));
        let mut h = screen();
        h.display.as_mut().unwrap().width = 240;
        assert!(h.validate(1, 0).unwrap_err().contains("geometry"));
        let mut h = screen();
        if let TouchConnection::I2c { address, .. } = &mut h.touch.as_mut().unwrap().connection {
            *address = 0x39;
        }
        assert!(h.validate(1, 0).unwrap_err().contains("I2C"));
        let mut h = screen();
        h.board_policy.as_mut().unwrap().drivers[0].max_frequency_hz = 80_000_001;
        assert!(h.validate(1, 0).unwrap_err().contains("frequency limit"));
        let mut h = screen();
        h.board_policy.as_mut().unwrap().drivers[0].transport = 0;
        assert!(h.validate(1, 0).unwrap_err().contains("transport"));
    }
    #[test]
    fn flash_size_comes_from_policy_instead_of_board_name() {
        use crate::storage_config::{DriveConfig, FlashPartition};
        let mut h = hardware();
        h.drives.push(DriveConfig {
            name: "data".into(),
            kind: "flash".into(),
            filesystem: "fatfs".into(),
            partition: Some(FlashPartition {
                label: "data".into(),
                offset: 0x800000,
                size: 0x10000,
            }),
            connection: None,
        });
        h.validate(0, 0).unwrap();
        h.board_policy.as_mut().unwrap().flash_size_mib = 8;
        assert!(h.validate(0, 0).unwrap_err().contains("partition"));
    }
    #[test]
    fn bounded_policy_lists_reject_duplicate_and_oversized_declarations() {
        let h = hardware();
        for field in 0..5 {
            let mut invalid = h.clone();
            let p = invalid.board_policy.as_mut().unwrap();
            match field {
                0 => p.spi_ports = vec![2, 2],
                1 => p.i2c_ports = vec![0, 0],
                2 => p.uart_ports = vec![1, 1],
                3 => p.cpu_frequencies_mhz = vec![240, 240],
                _ => p.adc_pins = vec![1, 1],
            }
            assert!(invalid.validate(0, 0).is_err(), "duplicate field {field}");
        }
        let mut invalid = screen();
        invalid.board_policy.as_mut().unwrap().drivers[0]
            .geometry
            .as_mut()
            .unwrap()
            .sizes = vec![(240, 320), (240, 320)];
        assert!(invalid.validate(1, 0).unwrap_err().contains("geometry"));
        invalid.board_policy.as_mut().unwrap().drivers[0]
            .geometry
            .as_mut()
            .unwrap()
            .sizes = vec![(240, 320); 17];
        assert!(invalid.validate(1, 0).unwrap_err().contains("geometry"));
        let mut invalid = h;
        invalid.board_policy.as_mut().unwrap().adc_pins = vec![1; 65];
        assert!(invalid.validate(0, 0).is_err());
    }

    #[test]
    fn spi_storage_rejects_unavailable_signal_capabilities_and_controller() {
        use crate::storage_config::{DriveConfig, DriveConnection};
        let mut h = hardware();
        h.drives.push(DriveConfig {
            name: "sd".into(),
            kind: "sdcard".into(),
            filesystem: "fatfs".into(),
            partition: None,
            connection: Some(DriveConnection {
                kind: "spi".into(),
                port: 2,
                width: 0,
                frequency_hz: 20_000_000,
                pins: vec![12, 11, 13, 10],
            }),
        });
        h.validate(0, 0).unwrap();
        for signal in [12, 11, 13] {
            let mut invalid = h.clone();
            invalid
                .board_policy
                .as_mut()
                .unwrap()
                .pins
                .iter_mut()
                .find(|p| p.number == signal)
                .unwrap()
                .capabilities &= !SPI;
            assert!(invalid.validate(0, 0).unwrap_err().contains("capability"));
        }
        h.board_policy
            .as_mut()
            .unwrap()
            .pins
            .iter_mut()
            .find(|p| p.number == 10)
            .unwrap()
            .capabilities &= !SPI;
        h.validate(0, 0).unwrap(); // CS does not require the bus signal capability.
        h.board_policy.as_mut().unwrap().spi_ports.clear();
        assert!(h.validate(0, 0).unwrap_err().contains("storage SPI port"));
    }

    pub(super) fn encoded_policy() -> Vec<u8> {
        fn text(bytes: &mut Vec<u8>, s: &str) {
            bytes.extend_from_slice(&(s.len() as u32).to_le_bytes());
            bytes.extend_from_slice(s.as_bytes());
        }
        let mut b = vec![1];
        text(&mut b, &"a".repeat(64));
        b.extend_from_slice(&1u16.to_le_bytes()); // one GPIO
        b.push(7);
        b.extend_from_slice(&(INPUT | OUTPUT).to_le_bytes());
        b.push(1);
        b.extend_from_slice(&[2, 2, 3, 2, 0, 1, 3, 0, 1, 2]); // SPI/I2C/UART sets
        b.push(1);
        b.extend_from_slice(&240u16.to_le_bytes());
        b.push(16);
        b.push(0);
        b.extend_from_slice(&65535u16.to_le_bytes());
        b.extend_from_slice(&[0, 4, 4, 2, 4, 0]); // ADC, limits, driver count
        b
    }
    fn read(bytes: &[u8]) -> Result<BoardPolicy> {
        let mut source = std::io::Cursor::new(bytes);
        let mut reader = Reader {
            source: &mut source,
            position: 0,
            limit: bytes.len(),
            boundary_error: "truncated board policy",
            indexed_pixels: false,
            fixed_image: false,
            checksum: u32::MAX,
        };
        let policy = BoardPolicy::read(&mut reader, &mut 0)?;
        if reader.position != bytes.len() {
            return Err("trailing board policy bytes".into());
        }
        Ok(policy)
    }
    #[test]
    fn binary_policy_decode_is_bounded_and_requires_complete_fields() {
        let bytes = encoded_policy();
        let p = read(&bytes).unwrap();
        assert_eq!(p.flash_size_mib, 16);
        assert_eq!(p.pins[0].number, 7);
        for length in 0..bytes.len() {
            assert!(
                read(&bytes[..length]).is_err(),
                "accepted truncation at {length}"
            );
        }
        let mut oversized = bytes.clone();
        oversized[1..5].copy_from_slice(&65536u32.to_le_bytes());
        assert!(read(&oversized).unwrap_err().contains("length"));
        let mut unknown = bytes.clone();
        unknown[0] = 4;
        assert!(read(&unknown).unwrap_err().contains("version"));
        let mut count = bytes.clone();
        *count.last_mut().unwrap() = 3;
        assert!(read(&count).unwrap_err().contains("driver"));
        let mut invalid = bytes.clone();
        invalid[74] = 2; // availability Boolean
        assert!(read(&invalid).is_err());
    }
    #[test]
    fn driver_discrete_sizes_are_native_oriented_bounded_and_preserved() {
        let mut h = screen();
        let driver = &mut h.board_policy.as_mut().unwrap().drivers[0];
        let geometry = driver.geometry.as_mut().unwrap();
        geometry.native_width = 128;
        geometry.native_height = 64;
        geometry.exact = false;
        geometry.sizes = vec![(128, 32), (128, 64)];
        let driver = &h.board_policy.as_ref().unwrap().drivers[0];
        driver.validate_geometry(128, 32, 0).unwrap();
        driver.validate_geometry(64, 128, 90).unwrap();
        assert!(driver
            .validate_geometry(128, 48, 0)
            .unwrap_err()
            .contains("geometry size"));
        assert!(driver.validate_geometry(32, 128, 0).is_err());
        assert!(h.board_policy.as_ref().unwrap().validate_policy(&h).is_ok());
        let mut output = String::new();
        h.board_policy.as_ref().unwrap().json(&mut output);
        assert!(output.contains("\"sizes\":[[128,32],[128,64]]"));
        h.board_policy.as_mut().unwrap().drivers[0]
            .geometry
            .as_mut()
            .unwrap()
            .sizes
            .push((129, 64));
        assert!(h
            .board_policy
            .as_ref()
            .unwrap()
            .validate_policy(&h)
            .unwrap_err()
            .contains("geometry"));
    }

    #[test]
    fn binary_policy_geometry_size_list_is_bounded_and_not_confused_with_address() {
        fn text(bytes: &mut Vec<u8>, value: &str) {
            bytes.extend_from_slice(&(value.len() as u32).to_le_bytes());
            bytes.extend_from_slice(value.as_bytes());
        }
        let mut bytes = encoded_policy();
        *bytes.last_mut().unwrap() = 1;
        text(&mut bytes, "new-oled");
        text(&mut bytes, "1.0.0");
        text(&mut bytes, &"b".repeat(64));
        bytes.extend([0, 2, 1]); // display, I2C, geometry present
        bytes.extend_from_slice(&128u16.to_le_bytes());
        bytes.extend_from_slice(&64u16.to_le_bytes());
        bytes.extend([0, 15]); // not exact, all rotations
        let size_count_offset = bytes.len();
        bytes.push(2);
        for value in [128u16, 32, 128, 64] {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        bytes.extend_from_slice(&0x3cu16.to_le_bytes());
        bytes.extend_from_slice(&1_000_000u32.to_le_bytes());
        let policy = read(&bytes).unwrap();
        assert_eq!(
            policy.drivers[0].geometry.as_ref().unwrap().sizes,
            vec![(128, 32), (128, 64)]
        );
        assert_eq!(policy.drivers[0].address, Some(0x3c));
        bytes[size_count_offset] = 17;
        assert!(read(&bytes).unwrap_err().contains("geometry sizes"));
    }

    fn with_audio(mut hardware: Hardware) -> Hardware {
        let policy = hardware.board_policy.as_mut().unwrap();
        policy.version = 2;
        policy.i2s_ports = vec![0, 1];
        policy.drivers.push(DriverPolicy {
            id: "external-maker/audio".into(),
            version: "1.0.0".into(),
            sha256: "d".repeat(64),
            kind: 2,
            transport: 4,
            geometry: None,
            address: Some(0x18),
            max_frequency_hz: 400_000,
        });
        hardware.audio = Some(crate::audio::test_config());
        hardware
    }
    #[test]
    fn audio_policy_shares_the_control_bus_but_rejects_address_and_pin_collisions() {
        let audio_only = with_audio(hardware());
        audio_only.validate(0, 0).unwrap();
        let mut h = with_audio(screen());
        h.validate(1, 0).unwrap();
        h.audio.as_mut().unwrap().sda = 14;
        assert!(h.validate(1, 0).unwrap_err().contains("wiring"));
        let mut h = with_audio(screen());
        h.audio.as_mut().unwrap().address = 0x38;
        h.board_policy.as_mut().unwrap().drivers[2].address = Some(0x38);
        assert!(h.validate(1, 0).unwrap_err().contains("address"));
        let mut h = with_audio(screen());
        h.audio.as_mut().unwrap().bclk = 16;
        assert!(h.validate(1, 0).unwrap_err().contains("multiple resources"));
        let mut h = with_audio(hardware());
        h.gpios.push(Gpio {
            pin: 7,
            direction: 1,
            initial: false,
            pull: 0,
        });
        assert!(h.validate(0, 0).unwrap_err().contains("multiple resources"));
    }
    #[test]
    fn audio_policy_checks_controller_limits_formats_and_selected_driver_metadata() {
        for corrupt in 0..10 {
            let mut h = with_audio(hardware());
            match corrupt {
                0 => h.audio.as_mut().unwrap().i2s_port = 2,
                1 => h.audio.as_mut().unwrap().control_hz = 400_001,
                2 => h.audio.as_mut().unwrap().data_in = None,
                3 => h.audio.as_mut().unwrap().mic_channels = 2,
                4 => h.audio.as_mut().unwrap().amplifier_active_level = 2,
                5 => h.audio.as_mut().unwrap().driver = "forged".into(),
                6 => h.board_policy.as_mut().unwrap().version = 1,
                7 => h.board_policy.as_mut().unwrap().drivers[0].transport = 2,
                8 => h.board_policy.as_mut().unwrap().drivers[0].address = Some(7),
                _ => h.audio.as_mut().unwrap().data_in = Some(19),
            }
            assert!(
                h.validate(0, 0).is_err(),
                "accepted invalid audio case {corrupt}"
            );
        }
        let mut variable_address = with_audio(hardware());
        variable_address.board_policy.as_mut().unwrap().drivers[0].address = None;
        variable_address.audio.as_mut().unwrap().address = 0x19;
        variable_address.validate(0, 0).unwrap();
        let mut h = with_audio(hardware());
        h.audio = None;
        assert!(h.validate(0, 0).unwrap_err().contains("selected driver"));
        let mut out = String::new();
        with_audio(hardware()).json_with_policy(&mut out, None, true);
        assert!(out.contains("\"version\":2"));
        assert!(out.contains("\"i2sPorts\":[0,1]"));
        assert!(out.contains("\"kind\":\"audio\",\"transport\":\"i2s\""));
    }
    #[test]
    fn binary_v2_policy_keeps_v1_encoding_and_appends_bounded_i2s_ports() {
        let v1 = encoded_policy();
        assert_eq!(read(&v1).unwrap().version, 1);
        let mut v2 = v1;
        v2[0] = 2;
        v2.extend_from_slice(&[2, 0, 1]);
        assert_eq!(read(&v2).unwrap().i2s_ports, vec![0, 1]);
        for length in v2.len() - 3..v2.len() {
            assert!(read(&v2[..length]).is_err());
        }
        let count = v2.len() - 3;
        v2[count] = 17;
        assert!(read(&v2).is_err());
        let mut generic = encoded_policy();
        generic[0] = 2;
        generic.push(16);
        generic.extend(0..16);
        let decoded = read(&generic).unwrap();
        assert_eq!(decoded.i2s_ports, (0..16).collect::<Vec<_>>());
        let mut h = with_audio(hardware());
        h.board_policy.as_mut().unwrap().i2s_ports = decoded.i2s_ports;
        h.audio.as_mut().unwrap().i2s_port = 15;
        // The package format is platform-neutral. The firmware builder and
        // native driver enforce the selected platform's physical controllers.
        h.validate(0, 0).unwrap();
        h.board_policy.as_mut().unwrap().i2s_ports.push(16);
        assert!(h.validate(0, 0).is_err());
    }
    #[test]
    fn binary_v3_policy_preserves_legacy_layout_and_bounds_memory_metadata() {
        for (interface, sizes) in [(1, vec![2, 4, 8]), (2, vec![4, 8, 16, 32, 64])] {
            for size_mib in sizes {
                let mut bytes = encoded_policy();
                bytes[0] = 3;
                bytes.extend_from_slice(&[2, 0, 1, interface, size_mib]);
                let decoded = read(&bytes).unwrap();
                assert_eq!(decoded.i2s_ports, vec![0, 1]);
                assert_eq!(
                    decoded.psram,
                    Some(PsramPolicy {
                        interface,
                        size_mib
                    })
                );
                assert!(decoded.validate_policy(&hardware()).is_ok());
                let mut json = String::new();
                decoded.json(&mut json);
                assert!(json.contains("\"psram\":{"));
                for length in 0..bytes.len() {
                    assert!(
                        read(&bytes[..length]).is_err(),
                        "accepted truncation at {length}"
                    );
                }
            }
        }
        for (interface, size) in [(0, 2), (1, 0), (1, 16), (2, 2), (3, 8), (255, 8)] {
            let mut bytes = encoded_policy();
            bytes[0] = 3;
            bytes.extend_from_slice(&[0, interface, size]);
            assert!(read(&bytes).unwrap_err().contains("PSRAM"));
        }
        let mut bytes = encoded_policy();
        bytes[0] = 3;
        bytes.extend_from_slice(&[0, 0, 0]);
        let decoded = read(&bytes).unwrap();
        assert_eq!(decoded.psram, None);
        let mut json = String::new();
        decoded.json(&mut json);
        assert!(json.contains("\"psram\":null"));
    }

    #[test]
    fn memory_metadata_cannot_be_smuggled_into_legacy_or_desktop_policies() {
        for version in [1, 2] {
            let mut p = policy();
            p.version = version;
            p.psram = Some(PsramPolicy {
                interface: 1,
                size_mib: 2,
            });
            assert!(p.validate_policy(&hardware()).is_err());
        }
        let mut h = hardware();
        h.chip = "desktop".into();
        let mut p = policy();
        p.version = 3;
        p.flash_size_mib = 0;
        p.psram = Some(PsramPolicy {
            interface: 1,
            size_mib: 2,
        });
        assert!(p.validate_policy(&h).unwrap_err().contains("PSRAM"));
    }

    #[test]
    fn rendering_snapshots_omit_build_policy_but_inspection_includes_it() {
        let h = screen();
        let mut snapshot = String::new();
        h.json(&mut snapshot, None);
        assert!(!snapshot.contains("boardPolicy"));
        let mut inspected = String::new();
        h.json_with_policy(&mut inspected, None, true);
        assert!(inspected.contains("boardPolicy"));
        assert!(inspected.len() > snapshot.len() + 1000);
    }

    #[test]
    fn policy_json_describes_frozen_fields_without_reloading_board_sources() {
        let p = screen().board_policy.unwrap();
        let mut json = String::new();
        p.json(&mut json);
        assert!(json.contains("\"flashSizeMiB\":16"));
        assert!(json.contains("\"kind\":\"display\",\"transport\":\"spi\""));
        assert!(json.contains("\"rotations\":[0,90,180,270]"));
        assert!(!json.contains("nativeWidth\":0"));
    }
}

#[cfg(test)]
mod package_tests {
    #[test]
    fn policy_is_required_and_shared_by_memory_and_indexed_loaders() {
        let mut package = crate::tests::fixture();
        package.widgets.clear();
        package.bindings.clear();
        package.events.clear();
        let mut hardware = super::tests::hardware();
        hardware.board_policy = None;
        package.hardware = Some(hardware);
        let wire = || {
            let mut wire = crate::tests_package::sections(&package);
            *wire.section("policy") = super::tests::encoded_policy();
            wire
        };
        let bytes = wire().bytes();
        let memory = crate::Package::from_bytes(&bytes).unwrap();
        let indexed = crate::Package::from_reader(std::io::Cursor::new(bytes.clone())).unwrap();
        assert_eq!(memory.description_json(), indexed.description_json());
        assert!(memory.description_json().contains("\"boardPolicy\":"));
        assert_eq!(
            memory.hardware().unwrap().target,
            "external-maker/new-board"
        );
        // No peripheral and one interrupt whose function does not exist.
        let mut bad_irq = wire();
        *bad_irq.section("peripherals") = vec![0, 0, 1, 0, 0, 0, 255, 255, 1, 0, 0];
        assert!(crate::Package::from_bytes(&bad_irq.bytes())
            .unwrap_err()
            .contains("interrupt function"));
        let mut missing = wire();
        missing.section("policy").clear();
        assert!(crate::Package::from_bytes(&missing.bytes()).is_err());
        let mut surplus = bytes;
        surplus.push(0);
        crate::tests_package::repair(&mut surplus);
        assert!(crate::Package::from_bytes(&surplus)
            .unwrap_err()
            .contains("trailing"));
    }
}
