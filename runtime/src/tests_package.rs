// SilicTS UVM40 package writer for unit fixtures. Project license not selected.
//! Fixtures describe an application as a `Package` value and may patch single
//! sections of its wire form. The production compiler is not involved. A
//! description leaves out what every package has: a startup function, a board
//! with its policy, a font table and the typed proofs are filled in here.
use super::*;
use crate::board_policy::{BoardPolicy, DriverPolicy, Geometry, PinPolicy};
use crate::hardware::{Connection, Display, TouchConnection};

/// Body sections in wire order.
const SECTIONS: [&str; 28] = [
    "constants",
    "states",
    "functions",
    "widgets",
    "texts",
    "events",
    "startup",
    "hardware",
    "handlers",
    "assets",
    "properties",
    "progress",
    "data",
    "callables",
    "imports",
    "async",
    "peripherals",
    "library",
    "resources",
    "touch",
    "display",
    "controls",
    "calibration",
    "drives",
    "policy",
    "fonts",
    "audio",
    "types",
];

pub(crate) struct Sections([Vec<u8>; SECTIONS.len()]);

impl Sections {
    fn index(name: &str) -> usize {
        SECTIONS
            .iter()
            .position(|section| *section == name)
            .unwrap_or_else(|| panic!("unknown package section {name}"))
    }
    pub(crate) fn section(&mut self, name: &str) -> &mut Vec<u8> {
        &mut self.0[Self::index(name)]
    }
    /// Offset of a section's first byte in the complete package.
    pub(crate) fn offset(&self, name: &str) -> usize {
        16 + self.0[..Self::index(name)]
            .iter()
            .map(Vec::len)
            .sum::<usize>()
    }
    /// Append one encoded constant. Existing constant indexes stay valid.
    pub(crate) fn push_constant(&mut self, wire: &[u8]) {
        let constants = self.section("constants");
        let count = u16::from_le_bytes([constants[0], constants[1]]) + 1;
        constants[..2].copy_from_slice(&count.to_le_bytes());
        constants.extend_from_slice(wire);
    }
    pub(crate) fn bytes(&self) -> Vec<u8> {
        wrap(&self.0.concat())
    }
}

pub(crate) fn encode(package: &Package) -> Vec<u8> {
    sections(package).bytes()
}

pub(crate) fn wrap(body: &[u8]) -> Vec<u8> {
    let mut bytes = PACKAGE_MAGIC.to_vec();
    for _ in 0..2 {
        bytes.extend_from_slice(&(LATEST_PACKAGE_VERSION as u16).to_le_bytes());
    }
    bytes.extend_from_slice(&[0; 8]);
    bytes.extend_from_slice(body);
    repair(&mut bytes);
    bytes
}

/// Restore the length and checksum after a deliberate change to the body.
pub(crate) fn repair(bytes: &mut [u8]) {
    let length = (bytes.len() - 16) as u32;
    let checksum = crc32(&bytes[16..]);
    bytes[8..12].copy_from_slice(&length.to_le_bytes());
    bytes[12..16].copy_from_slice(&checksum.to_le_bytes());
}

fn word(bytes: &mut Vec<u8>, value: usize) {
    bytes.extend_from_slice(&(value as u16).to_le_bytes());
}
fn long(bytes: &mut Vec<u8>, value: usize) {
    bytes.extend_from_slice(&(value as u32).to_le_bytes());
}
fn text(bytes: &mut Vec<u8>, value: &str) {
    long(bytes, value.len());
    bytes.extend_from_slice(value.as_bytes());
}
fn pin(bytes: &mut Vec<u8>, value: Option<usize>) {
    word(bytes, value.unwrap_or(65535));
}

pub(crate) fn constant(value: &Value) -> Vec<u8> {
    let mut out = Vec::new();
    match value {
        Value::Null => out.push(0),
        Value::Number(value) => {
            out.push(1);
            out.extend_from_slice(&value.to_le_bytes());
        }
        Value::Bool(value) => out.extend_from_slice(&[2, u8::from(*value)]),
        Value::String(value) => {
            out.push(3);
            text(&mut out, value);
        }
        Value::Undefined => out.push(4),
        Value::Primitive(kind, bits) => {
            out.extend_from_slice(&[5, *kind]);
            out.extend_from_slice(&bits.0.to_le_bytes());
        }
        _ => panic!("unsupported fixture constant"),
    }
    out
}

/// Compiled native-control records. The formats are in the UVM37 contract.
pub(crate) mod control {
    fn join(parts: &[&[u8]]) -> Vec<u8> {
        parts.concat()
    }
    /// A label, a tab title or one list item.
    pub(crate) fn text(value: &str) -> Vec<u8> {
        join(&[&(value.len() as u16).to_le_bytes(), value.as_bytes()])
    }
    /// Bit 0 of `flags` hides the text, bit 1 opens the keyboard.
    pub(crate) fn input(placeholder: &str, max_length: u16, flags: u8) -> Vec<u8> {
        join(&[&text(placeholder), &max_length.to_le_bytes(), &[flags]])
    }
    pub(crate) fn dropdown(options: &[&str]) -> Vec<u8> {
        let mut out = vec![options.len() as u8];
        out.extend(options.iter().flat_map(|option| text(option)));
        out
    }
    /// The year range of a date, or the pixel size of a video surface.
    pub(crate) fn pair(first: u16, second: u16) -> Vec<u8> {
        join(&[&first.to_le_bytes(), &second.to_le_bytes()])
    }
    pub(crate) fn line_chart(low: f64, high: f64, name: &str, points: &[f64]) -> Vec<u8> {
        let mut out = join(&[
            &[0],
            &low.to_le_bytes(),
            &high.to_le_bytes(),
            &[1],
            &text(name),
        ]);
        out.extend_from_slice(&[0xff, 0, 0]);
        out.extend_from_slice(&(points.len() as u16).to_le_bytes());
        out.extend(points.iter().flat_map(|point| point.to_le_bytes()));
        out
    }
    pub(crate) fn gauge(low: f64, high: f64, label: &str) -> Vec<u8> {
        join(&[&low.to_le_bytes(), &high.to_le_bytes(), &text(label)])
    }
    pub(crate) fn canvas(capacity: u16) -> Vec<u8> {
        join(&[&[0], &capacity.to_le_bytes()])
    }
    pub(crate) fn canvas2d(capacity: u16, width: u16, height: u16) -> Vec<u8> {
        join(&[&[1], &capacity.to_le_bytes(), &pair(width, height)])
    }
}

/// One raw resource table with embedded payloads.
pub(crate) fn resources(items: &[(&str, &str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    word(&mut out, items.len());
    for (route, mime, data) in items {
        text(&mut out, route);
        text(&mut out, mime);
        long(&mut out, data.len());
        long(&mut out, crc32(data) as usize);
        out.push(0);
        out.extend_from_slice(data);
    }
    out
}

pub(crate) fn policy(policy: &BoardPolicy) -> Vec<u8> {
    fn set(out: &mut Vec<u8>, values: &[u8]) {
        out.push(values.len() as u8);
        out.extend_from_slice(values);
    }
    let mut out = vec![policy.version];
    text(&mut out, &policy.sha256);
    word(&mut out, policy.pins.len());
    for pin in &policy.pins {
        out.push(pin.number as u8);
        word(&mut out, pin.capabilities.into());
        out.push(u8::from(pin.available));
    }
    set(&mut out, &policy.spi_ports);
    set(&mut out, &policy.i2c_ports);
    set(&mut out, &policy.uart_ports);
    out.push(policy.cpu_frequencies_mhz.len() as u8);
    for frequency in &policy.cpu_frequencies_mhz {
        word(&mut out, *frequency);
    }
    out.push(policy.flash_size_mib);
    out.push(u8::from(policy.console_uart.is_some()));
    if let Some(console) = &policy.console_uart {
        out.extend_from_slice(&[console.port, console.tx as u8, console.rx as u8]);
        long(&mut out, console.baud_rate);
    }
    pin(&mut out, policy.backlight_pin);
    set(&mut out, &policy.adc_pins);
    out.extend_from_slice(&[
        policy.ledc_channels,
        policy.pcnt_units,
        policy.mcpwm_groups,
        policy.rmt_tx_channels,
        policy.drivers.len() as u8,
    ]);
    for driver in &policy.drivers {
        text(&mut out, &driver.id);
        text(&mut out, &driver.version);
        text(&mut out, &driver.sha256);
        out.extend_from_slice(&[
            driver.kind,
            driver.transport,
            u8::from(driver.geometry.is_some()),
        ]);
        if let Some(geometry) = &driver.geometry {
            word(&mut out, geometry.native_width);
            word(&mut out, geometry.native_height);
            out.extend_from_slice(&[
                u8::from(geometry.exact),
                geometry.rotations,
                geometry.sizes.len() as u8,
            ]);
            for (width, height) in &geometry.sizes {
                word(&mut out, *width);
                word(&mut out, *height);
            }
        }
        pin(&mut out, driver.address.map(usize::from));
        long(&mut out, driver.max_frequency_hz);
    }
    if policy.version >= 2 {
        set(&mut out, &policy.i2s_ports);
    }
    if policy.version >= 3 {
        out.extend_from_slice(
            &policy
                .psram
                .as_ref()
                .map_or([0, 0], |ram| [ram.interface, ram.size_mib]),
        );
    }
    out
}

/// The policy the build tools freeze for the boards the fixtures name, with
/// the drivers this application selects.
pub(crate) fn board_policy(hardware: &Hardware) -> BoardPolicy {
    let desktop = hardware.chip == "desktop";
    let hosyond = hardware.target == "hosyond-esp32s3-2.8cap";
    let available = |number: usize| {
        if desktop {
            true
        } else if hosyond {
            matches!(number, 1..=3 | 9..=18 | 21 | 38..=48)
        } else {
            matches!(number, 1..=2 | 4..=18 | 21 | 38..=44 | 47..=48)
        }
    };
    let physical = |number: &usize| desktop || *number <= 21 || (26..=48).contains(number);
    let mut drivers = Vec::new();
    let mut driver = |id: &str, kind, transport, geometry, address, max_frequency_hz| {
        drivers.push(DriverPolicy {
            id: id.into(),
            version: "1.0.0".into(),
            sha256: "b".repeat(64),
            kind,
            transport,
            geometry,
            address,
            max_frequency_hz,
        })
    };
    let geometry = |native_width, native_height, exact, rotations, sizes: &[(usize, usize)]| {
        Some(Geometry {
            native_width,
            native_height,
            exact,
            rotations,
            sizes: sizes.to_vec(),
        })
    };
    let mut backlight_pin = None;
    if let Some(display) = &hardware.display {
        let (transport, frequency) = match display.driver.as_str() {
            "virtual" => (0, 0),
            "ssd1306" => (2, 1_000_000),
            _ => (1, 80_000_000),
        };
        let size = match display.driver.as_str() {
            "st7789" => geometry(240, 320, false, 15, &[]),
            "ili9341" => geometry(240, 320, true, 15, &[]),
            "ssd1306" => geometry(128, 64, false, 5, &[(128, 32), (128, 64)]),
            _ => None,
        };
        driver(&display.driver, 0, transport, size, None, frequency);
        if hosyond && transport != 0 {
            backlight_pin = Some(45);
        }
    }
    if let Some(touch) = &hardware.touch {
        match touch.connection {
            TouchConnection::Virtual => driver(&touch.driver, 1, 0, None, None, 0),
            _ => {
                let size = geometry(240, 320, true, 15, &[]);
                driver(&touch.driver, 1, 2, size, Some(0x38), 400_000);
            }
        }
    }
    if let Some(audio) = &hardware.audio {
        driver(&audio.driver, 2, 4, None, Some(audio.address), 400_000);
    }
    BoardPolicy {
        version: if hardware.audio.is_some() { 2 } else { 1 },
        i2s_ports: if hardware.audio.is_some() {
            vec![0, 1]
        } else {
            vec![]
        },
        sha256: "a".repeat(64),
        pins: (0..64)
            .filter(physical)
            .map(|number| PinPolicy {
                number,
                capabilities: if desktop || (1..=20).contains(&number) {
                    1023
                } else {
                    1023 & !board_policy::ADC
                },
                available: available(number),
            })
            .collect(),
        spi_ports: vec![2, 3],
        i2c_ports: vec![0, 1],
        uart_ports: vec![0, 1, 2],
        cpu_frequencies_mhz: vec![80, 160, 240],
        flash_size_mib: if desktop { 0 } else { 16 },
        psram: None,
        console_uart: None,
        backlight_pin,
        adc_pins: (1..=10).collect(),
        ledc_channels: 4,
        pcnt_units: 4,
        mcpwm_groups: 2,
        rmt_tx_channels: 4,
        drivers,
    }
}

fn desktop(gui: bool) -> Hardware {
    Hardware {
        target: "desktop".into(),
        chip: "desktop".into(),
        revision: "1".into(),
        buses: Vec::new(),
        gpios: Vec::new(),
        display: gui.then(|| Display {
            driver: "virtual".into(),
            width: 320,
            height: 240,
            connection: Connection::Virtual,
            orientation: None,
        }),
        touch: None,
        touch_explicit: true,
        uarts: Vec::new(),
        peripherals: Vec::new(),
        interrupts: Vec::new(),
        drives: Vec::new(),
        audio: None,
        board_policy: None,
    }
}

fn hardware_section(hardware: &Hardware) -> Vec<u8> {
    let mut out = Vec::new();
    text(&mut out, &hardware.target);
    text(&mut out, &hardware.chip);
    text(&mut out, &hardware.revision);
    word(&mut out, hardware.buses.len());
    for bus in &hardware.buses {
        out.extend_from_slice(&[bus.kind, bus.port]);
        word(&mut out, bus.pin_a);
        word(&mut out, bus.pin_b);
        pin(&mut out, bus.pin_c);
        long(&mut out, bus.frequency);
    }
    word(&mut out, hardware.gpios.len());
    for gpio in &hardware.gpios {
        word(&mut out, gpio.pin);
        out.extend_from_slice(&[gpio.direction, u8::from(gpio.initial), gpio.pull]);
    }
    out.push(u8::from(hardware.display.is_some()));
    if let Some(display) = &hardware.display {
        text(&mut out, &display.driver);
        word(&mut out, display.width);
        word(&mut out, display.height);
        match &display.connection {
            Connection::Virtual => out.push(0),
            Connection::Spi {
                bus,
                cs,
                dc,
                reset,
                frequency,
                mode,
            } => {
                out.push(1);
                word(&mut out, *bus);
                pin(&mut out, *cs);
                word(&mut out, *dc);
                pin(&mut out, *reset);
                long(&mut out, *frequency);
                out.push(*mode);
            }
            Connection::I2c {
                bus,
                address,
                reset,
            } => {
                out.push(2);
                word(&mut out, *bus);
                out.push(*address);
                pin(&mut out, *reset);
            }
        }
    }
    word(&mut out, hardware.uarts.len());
    for uart in &hardware.uarts {
        out.push(uart.port);
        word(&mut out, uart.tx);
        word(&mut out, uart.rx);
        long(&mut out, uart.baud_rate);
        out.extend_from_slice(&[uart.data_bits, uart.parity, uart.stop_bits]);
        pin(&mut out, uart.on_readable);
    }
    out
}

fn peripherals_section(hardware: &Hardware) -> Vec<u8> {
    let mut out = Vec::new();
    word(&mut out, hardware.peripherals.len());
    for item in &hardware.peripherals {
        out.push(item.kind);
        word(&mut out, item.pin);
        out.push(item.channel);
        long(&mut out, item.frequency);
        out.push(item.resolution);
        out.extend_from_slice(&item.initial_duty.to_le_bytes());
        long(&mut out, item.filter_ns);
        out.push(item.attenuation);
        pin(&mut out, item.pin_b);
    }
    word(&mut out, hardware.interrupts.len());
    for item in &hardware.interrupts {
        word(&mut out, item.gpio);
        word(&mut out, item.function);
        out.push(item.edge);
        word(&mut out, item.debounce_ms);
    }
    out
}

fn touch_section(hardware: &Hardware) -> Vec<u8> {
    let Some(touch) = &hardware.touch else {
        return vec![0];
    };
    let mut out = vec![1];
    text(&mut out, &touch.driver);
    match &touch.connection {
        TouchConnection::I2c {
            bus,
            address,
            reset,
            interrupt,
        } => {
            out.push(1);
            word(&mut out, *bus);
            out.push(*address);
            pin(&mut out, *reset);
            pin(&mut out, *interrupt);
        }
        _ => out.push(0),
    }
    out
}

fn drives_section(hardware: &Hardware) -> Vec<u8> {
    let mut out = Vec::new();
    word(&mut out, hardware.drives.len());
    for drive in &hardware.drives {
        text(&mut out, &drive.name);
        text(&mut out, &drive.kind);
        text(&mut out, &drive.filesystem);
        out.push(u8::from(drive.partition.is_some()));
        if let Some(partition) = &drive.partition {
            text(&mut out, &partition.label);
            long(&mut out, partition.offset as usize);
            long(&mut out, partition.size as usize);
        }
        out.push(u8::from(drive.connection.is_some()));
        if let Some(connection) = &drive.connection {
            text(&mut out, &connection.kind);
            out.extend_from_slice(&[connection.port, connection.width]);
            long(&mut out, connection.frequency_hz as usize);
            out.push(connection.pins.len() as u8);
            out.extend_from_slice(&connection.pins);
        }
    }
    out
}

fn audio_section(hardware: &Hardware) -> Vec<u8> {
    let Some(audio) = &hardware.audio else {
        return vec![0];
    };
    let mut out = vec![1];
    text(&mut out, &audio.driver);
    out.extend_from_slice(&[
        audio.control_port,
        audio.sda as u8,
        audio.scl as u8,
        audio.address,
    ]);
    long(&mut out, audio.control_hz);
    out.push(audio.i2s_port);
    pin(&mut out, audio.mclk);
    out.extend_from_slice(&[audio.bclk as u8, audio.ws as u8]);
    for value in [audio.data_out, audio.data_in, audio.amplifier_pin] {
        pin(&mut out, value);
    }
    out.extend_from_slice(&[
        audio.amplifier_active_level,
        audio.speaker_channels,
        audio.mic_channels,
    ]);
    out
}

fn assets_section(assets: &Assets) -> Vec<u8> {
    let mut out = Vec::new();
    word(&mut out, assets.items.len());
    for (id, asset) in assets.items.iter().enumerate() {
        let external = match assets.locations.get(id).and_then(Option::as_ref) {
            Some(assets::Location::External { path, checksum }) => Some((path, checksum)),
            _ => None,
        };
        let format = match asset.format {
            assets::PixelFormat::Rgba8 => 0,
            assets::PixelFormat::Rgb565 => 1,
            assets::PixelFormat::Rgb565A8 => 2,
        };
        out.push(format << 1 | u8::from(external.is_some()));
        word(&mut out, asset.width);
        word(&mut out, asset.height);
        if let Some((path, checksum)) = external {
            long(
                &mut out,
                asset.width * asset.height * asset.format.bytes_per_pixel(),
            );
            text(&mut out, path);
            long(&mut out, *checksum as usize);
        } else {
            long(&mut out, asset.data.len());
            out.extend_from_slice(&asset.data);
        }
    }
    word(&mut out, assets.images.iter().flatten().count());
    for (widget, image) in assets.images.iter().enumerate() {
        if let Some(image) = image {
            word(&mut out, widget);
            word(&mut out, image.asset);
            out.push(image.fit);
        }
    }
    out
}

pub(crate) fn property_code(property: Property) -> u8 {
    match property {
        Property::Visible => 0,
        Property::Value => 1,
        Property::Enabled => 2,
        Property::Checked => 3,
        Property::Selected => 4,
        Property::InputText => 5,
        Property::Date => 6,
        Property::ChartData => 7,
        Property::GaugeValue => 8,
        Property::Style(id) => 16 + id,
        Property::Text => unreachable!("text bindings have their own table"),
    }
}

pub(crate) fn sections(package: &Package) -> Sections {
    let mut wire = Sections(Default::default());
    let gui = !package.widgets.is_empty();
    let board = package.hardware.clone().unwrap_or_else(|| desktop(gui));

    // Metadata from the parallel tables belongs to the functions themselves.
    let callables = package.callables.as_deref().unwrap_or(&[]);
    let mut functions = package.functions.clone();
    for (id, function) in functions.iter_mut().enumerate() {
        function.arity = callables.get(id).copied().flatten().unwrap_or(0);
        for op in &mut function.code {
            if matches!(op.opcode, 73 | 74) {
                op.c =
                    loaded_field_kind(LATEST_PACKAGE_VERSION, op.c >> 16) << 16 | (op.c & 0xffff);
            }
        }
    }
    let startup = package.startup.unwrap_or_else(|| {
        functions.push(tests::function(
            vec![
                tests::instruction(0, 0, 0, 0),
                tests::instruction(16, 0, 0, 0),
            ],
            1,
        ));
        functions.len() - 1
    });

    let mut constants = package.constants.clone();
    let mut intern = |value: Value| {
        // Equality is numeric; a constant also needs its exact kind.
        let wire = constant(&value);
        constants
            .iter()
            .position(|item| constant(item) == wire)
            .unwrap_or_else(|| {
                constants.push(value);
                constants.len() - 1
            })
    };
    let out = wire.section("states");
    word(out, package.states.len());
    for state in &package.states {
        word(out, intern(Value::String(state.name.as_ref().into())));
        word(out, intern(state.initial.clone()));
    }
    let out = wire.section("functions");
    word(out, functions.len());
    for function in &functions {
        word(out, intern(Value::String(function.name.as_ref().into())));
        word(out, function.registers);
        long(out, function.code.len());
        for op in &function.code {
            out.extend_from_slice(&[op.opcode, op.a as u8]);
            word(out, op.b);
            long(out, op.c);
        }
    }
    let out = wire.section("widgets");
    word(out, package.widgets.len());
    for widget in &package.widgets {
        out.push(widget.kind);
        pin(out, widget.parent);
        word(out, intern(Value::String(widget.text.as_ref().into())));
        out.extend_from_slice(widget.style.bytes());
    }
    let out = wire.section("constants");
    word(out, constants.len());
    for value in &constants {
        out.extend(constant(value));
    }

    let (texts, properties): (Vec<&Binding>, Vec<&Binding>) = package
        .bindings
        .iter()
        .partition(|binding| binding.property == Property::Text);
    let out = wire.section("texts");
    word(out, texts.len());
    for binding in texts {
        word(out, binding.widget);
        word(out, binding.function);
    }
    let pairs = |out: &mut Vec<u8>, table: &[Option<usize>]| {
        word(out, table.iter().flatten().count());
        for (id, function) in table.iter().enumerate() {
            if let Some(function) = function {
                word(out, id);
                word(out, *function);
            }
        }
    };
    pairs(wire.section("events"), &package.events);
    word(wire.section("startup"), startup);
    *wire.section("hardware") = hardware_section(&board);
    let out = wire.section("handlers");
    word(
        out,
        functions
            .iter()
            .map(|function| function.handlers.len())
            .sum(),
    );
    for (id, function) in functions.iter().enumerate() {
        for handler in &function.handlers {
            word(out, id);
            long(out, handler.start);
            long(out, handler.end);
            long(out, handler.catch_pc);
            word(out, handler.register);
        }
    }
    *wire.section("assets") = assets_section(&package.assets);
    let out = wire.section("properties");
    word(out, properties.len());
    for binding in properties {
        word(out, binding.widget);
        out.push(property_code(binding.property));
        word(out, binding.function);
    }
    let out = wire.section("progress");
    word(
        out,
        package
            .widgets
            .iter()
            .filter(|widget| widget.progress.is_some())
            .count(),
    );
    for (id, widget) in package.widgets.iter().enumerate() {
        if let Some(progress) = &widget.progress {
            word(out, id);
            out.push(progress.variant);
        }
    }
    pairs(
        wire.section("data"),
        package.on_data.as_deref().unwrap_or(&[]),
    );
    let out = wire.section("callables");
    word(out, callables.iter().flatten().count());
    for (id, arity) in callables.iter().enumerate() {
        if let Some(arity) = arity {
            word(out, id);
            out.push(*arity as u8);
        }
    }
    let out = wire.section("imports");
    word(out, package.native_imports.len());
    for import in package.native_imports.iter() {
        text(out, import.name());
        word(out, import.version().into());
    }
    let out = wire.section("async");
    word(out, functions.len());
    for function in &functions {
        let flags = u8::from(function.is_async) | u8::from(function.is_generator) << 1;
        out.extend_from_slice(&[function.captures as u8, flags]);
    }
    *wire.section("peripherals") = peripherals_section(&board);
    let out = wire.section("library");
    word(out, functions.len());
    for function in &functions {
        let rest = function.rest_index.unwrap_or(255) as u8;
        out.extend_from_slice(&[u8::from(function.receives_this), rest]);
    }
    *wire.section("resources") = resources(&[]);
    *wire.section("touch") = touch_section(&board);
    let out = wire.section("display");
    out.push(u8::from(board.display.is_some()));
    if let Some(display) = &board.display {
        let turned = display.orientation.unwrap_or(hardware::DisplayOrientation {
            rotation: 0,
            mirror_x: false,
            mirror_y: false,
            color_order: 0,
            invert_color: false,
        });
        word(out, turned.rotation.into());
        out.extend_from_slice(&[
            u8::from(turned.mirror_x),
            u8::from(turned.mirror_y),
            turned.color_order,
            u8::from(turned.invert_color),
        ]);
    }
    let out = wire.section("controls");
    word(
        out,
        package
            .widgets
            .iter()
            .filter(|widget| widget.control.is_some())
            .count(),
    );
    for (id, widget) in package.widgets.iter().enumerate() {
        if let Some(control) = &widget.control {
            word(out, id);
            word(out, control.config.len());
            out.extend_from_slice(&control.config);
        }
    }
    let turned = board.touch.as_ref().and_then(|touch| touch.orientation);
    wire.section("calibration").push(turned.map_or(0, |turned| {
        u8::from(turned.mirror_x) | u8::from(turned.mirror_y) << 1 | u8::from(turned.swap_xy) << 2
    }));
    *wire.section("drives") = drives_section(&board);
    *wire.section("policy") = match &board.board_policy {
        Some(frozen) => policy(frozen),
        None => policy(&board_policy(&board)),
    };
    // Loading never parses a face. Twelve bytes are the shortest one allowed.
    let out = wire.section("fonts");
    word(out, usize::from(gui));
    if gui {
        let face = [0u8; 12];
        out.push(0);
        long(out, face.len());
        long(out, crc32(&face) as usize);
        out.push(0);
        out.extend_from_slice(&face);
        for value in [1, 0, 0, 0, 0] {
            word(out, value); // one family of face 0, the default, no reference
        }
    }
    *wire.section("audio") = audio_section(&board);

    // Malformed code has no proof. Its loader rejects it before the claims.
    let checked = functions.iter_mut().try_for_each(|function| {
        function.handler_at = vec![None; function.code.len()];
        prepare_handlers(function)?;
        verify_function_full(
            function,
            constants.len(),
            package.states.len(),
            Some(&board),
            LATEST_PACKAGE_VERSION,
            function.arity,
            callables,
            &package.native_imports,
        )
    });
    let external = external_entries(
        Some(startup),
        &package.events,
        &package.bindings,
        package.on_data.as_deref(),
        Some(&board),
    );
    *wire.section("types") = typed::contracts(&functions, &constants, external, checked.is_ok());
    wire
}
