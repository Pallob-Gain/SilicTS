// uVM prototype. Project license has not yet been selected.
//! Bounded hardware declarations for the desktop simulation host.

use super::{add_string_storage, json_string, Reader, Result};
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
}

#[derive(Clone, Debug)]
pub struct Hardware {
    pub target: String,
    pub chip: String,
    pub revision: String,
    pub buses: Vec<Bus>,
    pub gpios: Vec<Gpio>,
    pub display: Option<Display>,
    pub uarts: Vec<Uart>,
    pub peripherals: Vec<super::peripherals::Peripheral>,
    pub interrupts: Vec<super::peripherals::GpioInterrupt>,
}

fn optional_pin(value: usize) -> Option<usize> {
    (value != 65535).then_some(value)
}

impl Hardware {
    pub(super) fn read(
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
        let hardware = Self {
            target,
            chip,
            revision,
            buses,
            gpios,
            display,
            uarts,
            peripherals: Vec::new(),
            interrupts: Vec::new(),
        };
        hardware.validate(widgets, functions)?;
        Ok(hardware)
    }

    pub(super) fn validate(&self, widgets: usize, functions: usize) -> Result<()> {
        let desktop = match (
            self.target.as_str(),
            self.chip.as_str(),
            self.revision.as_str(),
        ) {
            ("desktop", "desktop", "1") => true,
            ("uvm-esp32s3-reference", "esp32s3", "1") => false,
            _ => return Err("unsupported target, chip, or board revision".into()),
        };
        let mut used_pins = BTreeSet::new();
        let mut claim_pin = |pin: usize| -> Result<()> {
            let available = if desktop {
                pin <= 63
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
        }
        super::peripherals::validate(self, functions)?;
        if self.display.is_some() != (widgets != 0) {
            return Err("display must be present exactly when widgets are present".into());
        }
        if let Some(display) = &self.display {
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
                } if display.driver == "st7789" => {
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
        Ok(())
    }

    pub fn json(&self, output: &mut String, on_data: Option<&[Option<usize>]>) {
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
