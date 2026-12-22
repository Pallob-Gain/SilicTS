// uVM prototype. Project license has not yet been selected.
use super::*;

// Synthetic payloads for the individual parser tests below. Never built
// into the simulator, the AOT toolchain or firmware.
pub(super) fn fixture_version(magic: &[u8], header: &mut Reader<'_>) -> Result<usize> {
    let digits = b"123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabc";
    let version = magic.strip_prefix(b"UVM")
        .and_then(|suffix| digits.iter().position(|&c| suffix == [c]))
        .ok_or("invalid package magic")? + 1;
    if header.u16()? != version || header.u16()? != version {
        return Err("unsupported package version or native ABI".into());
    }
    Ok(version)
}

pub(super) fn instruction(opcode: u8, a: usize, b: usize, c: usize) -> Instruction {
    Instruction { opcode, a, b, c }
}

pub(super) fn function(code: Vec<Instruction>, registers: usize) -> Function {
    Function {
        arity: 0,
        captures: 0,
        is_async: false,
        is_generator: false,
        receives_this: false,
        rest_index: None,
        modern_values: false,
        machine_numbers: false,
        name: "test".into(),
        registers,
        #[cfg(not(target_os = "espidf"))]
        register_reps: None,
        #[cfg(not(target_os = "espidf"))]
        final_moves: Box::default(),
        suspension_masks: Box::default(),
        releases: Box::default(),
        handler_at: vec![None; code.len()],
        handlers: Vec::new(),
        instruction_count: code.len(),
        fixed: None,
        code,
    }
}

pub(crate) fn root() -> Widget {
    Widget {
        visible: None,
        progress: None,
        enabled: true,
        control: None,
        kind: 0,
        parent: None,
        text: Default::default(),
        style: "{}".into(),
        style_revision: 0,
    }
}

pub(super) fn fixture() -> Package {
    Package {
        identity: aot::Identity::Checked(aot::fingerprint, false),
        fixed_constants: None,
        #[cfg(not(target_os = "espidf"))]
        filesystem_source: None,
        startup: None,
        hardware: None,
        assets: Assets::default(),
        on_data: None,
        callables: None,
        native_imports: Vec::new(),
        constants: vec![
            Value::String("".into()),
            Value::String("{}".into()),
            Value::String("count".into()),
            Value::Number(0.0),
            Value::String("test".into()),
            Value::Number(1.0),
            Value::String("Count: ".into()),
        ],
        states: vec![State {
            name: "count".into(),
            initial: Value::Number(0.0),
        }],
        functions: vec![
            function(
                vec![
                    instruction(1, 0, 0, 0),
                    instruction(0, 1, 6, 0),
                    instruction(4, 2, 1, 0),
                    instruction(16, 2, 0, 0),
                ],
                3,
            ),
            function(
                vec![
                    instruction(1, 0, 0, 0),
                    instruction(0, 1, 5, 0),
                    instruction(4, 0, 0, 1),
                    instruction(2, 0, 0, 0),
                    instruction(16, 0, 0, 0),
                ],
                2,
            ),
        ],
        widgets: vec![
            root(),
            Widget {
                visible: None,
                progress: None,
                enabled: true,
                control: None,
                kind: 1,
                parent: Some(0),
                text: Default::default(),
                style: "{}".into(),
                style_revision: 0,
            },
            Widget {
                visible: None,
                progress: None,
                enabled: true,
                control: None,
                kind: 2,
                parent: Some(0),
                text: Default::default(),
                style: "{}".into(),
                style_revision: 0,
            },
        ],
        bindings: vec![Binding {
            property: Property::Text,
            widget: 1,
            function: 0,
        }],
        events: vec![None, None, Some(1)],
    }
}

fn u16_bytes(bytes: &mut Vec<u8>, number: usize) {
    bytes.extend_from_slice(&(number as u16).to_le_bytes());
}
#[test]
fn fixed_registration_keeps_all_escaping_entries_even_with_direct_callers() {
    let mut package = fixture();
    // Binding 0, event 1, startup 2, UART data 3, and the three
    // function-valued instructions all take precedence over CALL.
    package.startup = Some(2);
    package.on_data = Some(vec![Some(3)]);
    for _ in 2..9 {
        package.functions.push(function(vec![instruction(16, 0, 0, 0)], 1));
    }
    let code = &mut package.functions[2].code;
    code.extend((0..8).map(|id| instruction(33, 0, id, 0)));
    code.extend([instruction(36, 0, 4, 0), instruction(41, 0, 5, 0), instruction(61, 0, 6, 0)]);
    assert!(!package.aot_direct_only().contains(&true));
    package.identity = aot::Identity::Checked(aot::fingerprint, true);
    assert_eq!(package.aot_direct_only(), [false, false, false, false, false, false, false, true, false]);
    assert!(package.description_json().contains("\"directCallsOnly\":[7]"));
}

fn u32_bytes(bytes: &mut Vec<u8>, number: usize) {
    bytes.extend_from_slice(&(number as u32).to_le_bytes());
}

fn wrapped(payload: &[u8]) -> Vec<u8> {
    let mut bytes = b"UVM1".to_vec();
    u16_bytes(&mut bytes, 1);
    u16_bytes(&mut bytes, 1);
    u32_bytes(&mut bytes, payload.len());
    bytes.extend_from_slice(&crc32(payload).to_le_bytes());
    bytes.extend_from_slice(payload);
    bytes
}

pub(super) fn encode(package: &Package) -> Vec<u8> {
    let mut payload = Vec::new();
    u16_bytes(&mut payload, package.constants.len());
    for value in &package.constants {
        match value {
            Value::Null => payload.push(0),
            Value::Undefined => payload.push(4),
            Value::Number(value) => {
                payload.push(1);
                payload.extend_from_slice(&value.to_le_bytes());
            }
            Value::Bool(value) => {
                payload.push(2);
                payload.push(u8::from(*value));
            }
            Value::String(value) => {
                payload.push(3);
                u32_bytes(&mut payload, value.len());
                payload.extend_from_slice(value.as_bytes());
            }
            _ => {
                panic!("Object values cannot appear in the constant pool")
            }
        }
    }
    let constant = |value: &Value| {
        package
            .constants
            .iter()
            .position(|item| item == value)
            .unwrap()
    };
    u16_bytes(&mut payload, package.states.len());
    for state in &package.states {
        u16_bytes(&mut payload, constant(&Value::String(state.name.as_ref().into())));
        u16_bytes(&mut payload, constant(&state.initial));
    }
    u16_bytes(&mut payload, package.functions.len());
    for function in &package.functions {
        u16_bytes(
            &mut payload,
            constant(&Value::String(function.name.as_ref().into())),
        );
        u16_bytes(&mut payload, function.registers);
        u32_bytes(&mut payload, function.code.len());
        for instruction in &function.code {
            payload.push(instruction.opcode);
            payload.push(instruction.a as u8);
            u16_bytes(&mut payload, instruction.b);
            u32_bytes(&mut payload, instruction.c);
        }
    }
    u16_bytes(&mut payload, package.widgets.len());
    for widget in &package.widgets {
        payload.push(widget.kind);
        u16_bytes(&mut payload, widget.parent.unwrap_or(65535));
        u16_bytes(&mut payload, constant(&Value::String(widget.text.as_ref().into())));
        u16_bytes(&mut payload, constant(&Value::String(widget.style.json().into())));
    }
    u16_bytes(
        &mut payload,
        package
            .bindings
            .iter()
            .filter(|binding| binding.property == Property::Text)
            .count(),
    );
    for binding in package
        .bindings
        .iter()
        .filter(|binding| binding.property == Property::Text)
    {
        u16_bytes(&mut payload, binding.widget);
        u16_bytes(&mut payload, binding.function);
    }
    u16_bytes(&mut payload, package.events.iter().flatten().count());
    for (widget, function) in package.events.iter().enumerate() {
        if let Some(function) = function {
            u16_bytes(&mut payload, widget);
            u16_bytes(&mut payload, *function);
        }
    }
    if let Some(hardware) = &package.hardware {
        use crate::hardware::Connection;
        fn string(bytes: &mut Vec<u8>, value: &str) {
            u32_bytes(bytes, value.len());
            bytes.extend_from_slice(value.as_bytes());
        }
        u16_bytes(&mut payload, package.startup.unwrap_or(65535));
        string(&mut payload, &hardware.target);
        string(&mut payload, &hardware.chip);
        string(&mut payload, &hardware.revision);
        u16_bytes(&mut payload, hardware.buses.len());
        for bus in &hardware.buses {
            payload.push(bus.kind);
            payload.push(bus.port);
            u16_bytes(&mut payload, bus.pin_a);
            u16_bytes(&mut payload, bus.pin_b);
            u16_bytes(&mut payload, bus.pin_c.unwrap_or(65535));
            u32_bytes(&mut payload, bus.frequency);
        }
        u16_bytes(&mut payload, hardware.gpios.len());
        for gpio in &hardware.gpios {
            u16_bytes(&mut payload, gpio.pin);
            payload.push(gpio.direction);
            payload.push(u8::from(gpio.initial));
            payload.push(gpio.pull);
        }
        payload.push(u8::from(hardware.display.is_some()));
        if let Some(display) = &hardware.display {
            string(&mut payload, &display.driver);
            u16_bytes(&mut payload, display.width);
            u16_bytes(&mut payload, display.height);
            match &display.connection {
                Connection::Virtual => payload.push(0),
                Connection::Spi {
                    bus,
                    cs,
                    dc,
                    reset,
                    frequency,
                    mode,
                } => {
                    payload.push(1);
                    u16_bytes(&mut payload, *bus);
                    u16_bytes(&mut payload, cs.unwrap_or(65535));
                    u16_bytes(&mut payload, *dc);
                    u16_bytes(&mut payload, reset.unwrap_or(65535));
                    u32_bytes(&mut payload, *frequency);
                    payload.push(*mode);
                }
                Connection::I2c {
                    bus,
                    address,
                    reset,
                } => {
                    payload.push(2);
                    u16_bytes(&mut payload, *bus);
                    payload.push(*address);
                    u16_bytes(&mut payload, reset.unwrap_or(65535));
                }
            }
        }
        let version: u16 = if package.callables.is_some() || !package.native_imports.is_empty() {
            9
        } else if package
            .assets
            .locations
            .iter()
            .any(|location| matches!(location, Some(assets::Location::External { .. })))
        {
            8
        } else if package.on_data.is_some() {
            7
        } else if package.widgets.iter().any(|widget| widget.kind == 4)
            || package
                .bindings
                .iter()
                .any(|binding| binding.property != Property::Text)
        {
            6
        } else if !package.assets.items.is_empty()
            || package.widgets.iter().any(|widget| widget.kind == 3)
        {
            5
        } else if package.functions.iter().any(|function| {
            !function.handlers.is_empty()
                || function
                    .code
                    .iter()
                    .any(|instruction| instruction.opcode >= 23)
        }) {
            4
        } else if hardware.uarts.is_empty() {
            2
        } else {
            3
        };
        if version >= 3 {
            u16_bytes(&mut payload, hardware.uarts.len());
            for uart in &hardware.uarts {
                payload.push(uart.port);
                u16_bytes(&mut payload, uart.tx);
                u16_bytes(&mut payload, uart.rx);
                u32_bytes(&mut payload, uart.baud_rate);
                payload.push(uart.data_bits);
                payload.push(uart.parity);
                payload.push(uart.stop_bits);
                u16_bytes(&mut payload, uart.on_readable.unwrap_or(65535));
            }
        }
        if version >= 4 {
            u16_bytes(
                &mut payload,
                package
                    .functions
                    .iter()
                    .map(|function| function.handlers.len())
                    .sum(),
            );
            for (id, function) in package.functions.iter().enumerate() {
                for handler in &function.handlers {
                    u16_bytes(&mut payload, id);
                    u32_bytes(&mut payload, handler.start);
                    u32_bytes(&mut payload, handler.end);
                    u32_bytes(&mut payload, handler.catch_pc);
                    u16_bytes(&mut payload, handler.register);
                }
            }
        }
        if version >= 5 {
            u16_bytes(&mut payload, package.assets.items.len());
            for (id, asset) in package.assets.items.iter().enumerate() {
                let location = package.assets.locations.get(id).and_then(Option::as_ref);
                let external = matches!(location, Some(assets::Location::External { .. }));
                payload.push(u8::from(external));
                u16_bytes(&mut payload, asset.width);
                u16_bytes(&mut payload, asset.height);
                u32_bytes(
                    &mut payload,
                    if external {
                        asset.width * asset.height * 4
                    } else {
                        asset.data.len()
                    },
                );
                if let Some(assets::Location::External { path, checksum }) = location {
                    string(&mut payload, path);
                    u32_bytes(&mut payload, *checksum as usize);
                } else {
                    payload.extend_from_slice(&asset.data);
                }
            }
            u16_bytes(&mut payload, package.assets.images.iter().flatten().count());
            for (widget, image) in package.assets.images.iter().enumerate() {
                if let Some(image) = image {
                    u16_bytes(&mut payload, widget);
                    u16_bytes(&mut payload, image.asset);
                    payload.push(image.fit);
                }
            }
        }
        if version >= 6 {
            u16_bytes(
                &mut payload,
                package
                    .bindings
                    .iter()
                    .filter(|binding| binding.property != Property::Text)
                    .count(),
            );
            for binding in package
                .bindings
                .iter()
                .filter(|binding| binding.property != Property::Text)
            {
                u16_bytes(&mut payload, binding.widget);
                payload.push(match binding.property {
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
                    Property::Text => unreachable!(),
                });
                u16_bytes(&mut payload, binding.function);
            }
            u16_bytes(
                &mut payload,
                package
                    .widgets
                    .iter()
                    .filter(|widget| widget.progress.is_some())
                    .count(),
            );
            for (id, widget) in package.widgets.iter().enumerate() {
                if let Some(progress) = &widget.progress {
                    u16_bytes(&mut payload, id);
                    payload.push(progress.variant);
                }
            }
        }
        if version >= 7 {
            let callbacks = package.on_data.as_deref().unwrap_or(&[]);
            u16_bytes(&mut payload, callbacks.iter().flatten().count());
            for (uart, function) in callbacks.iter().enumerate() {
                if let Some(function) = function {
                    u16_bytes(&mut payload, uart);
                    u16_bytes(&mut payload, *function);
                }
            }
        }
        if version >= 9 {
            let callables = package.callables.as_deref().unwrap_or(&[]);
            u16_bytes(&mut payload, callables.iter().flatten().count());
            for (id, arity) in callables.iter().enumerate() {
                if let Some(arity) = arity {
                    u16_bytes(&mut payload, id);
                    payload.push(*arity as u8);
                }
            }
            u16_bytes(&mut payload, package.native_imports.len());
            for import in &package.native_imports {
                string(&mut payload, import.name());
                u16_bytes(&mut payload, 1);
            }
        }
        let mut bytes = wrapped(&payload);
        bytes[..4].copy_from_slice(match version {
            9 => b"UVM9",
            8 => b"UVM8",
            7 => b"UVM7",
            6 => b"UVM6",
            5 => b"UVM5",
            4 => b"UVM4",
            3 => b"UVM3",
            _ => b"UVM2",
        });
        bytes[4..6].copy_from_slice(&version.to_le_bytes());
        bytes[6..8].copy_from_slice(&version.to_le_bytes());
        bytes
    } else {
        wrapped(&payload)
    }
}

#[test]
fn crc_matches_standard_check_vector() {
    assert_eq!(crc32(b"123456789"), 0xcbf43926);
}

#[test]
fn valid_counter_roundtrips_and_reacts() {
    let package = Package::from_bytes(&encode(&fixture())).unwrap();
    let mut runtime = Runtime::new(package, DEFAULT_BUDGET).unwrap();
    assert_eq!(runtime.widgets[1].text, "Count: 0");
    assert_eq!(runtime.metrics.instructions, 4);
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
    assert!(runtime.command("click 2").unwrap().contains("Count: 1"));
    assert_eq!(runtime.states[0], Value::Number(1.0));
    assert_eq!(runtime.metrics.instructions, 9);
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
    assert_eq!(
        runtime.updates,
        vec![(1, Property::Text, Value::String("Count: 1".into()))]
    );
    assert!(runtime
        .command("snapshot")
        .unwrap()
        .contains("\"updates\":[]"));
    assert_eq!(runtime.metrics.instructions, 0);
}

#[test]
fn empty_application_valid_and_disposal_reset_clean() {
    let mut package = fixture();
    package.states.clear();
    package.functions.clear();
    package.widgets = vec![root()];
    package.bindings.clear();
    package.events = vec![None];
    let mut runtime = Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 100).unwrap();
    assert!(runtime
        .command("dispose")
        .unwrap()
        .contains("\"widgets\":[]"));
    assert!(runtime
        .command("snapshot")
        .unwrap()
        .contains("\"disposed\":true"));
    assert!(runtime
        .command("click 0")
        .unwrap()
        .contains("\"type\":\"error\""));
    assert!(runtime
        .command("reset")
        .unwrap()
        .contains("\"widgetCount\":1"));
}

#[test]
fn all_truncated_prefixes_are_rejected() {
    let bytes = encode(&fixture());
    for length in 0..bytes.len() {
        assert!(
            Package::from_bytes(&bytes[..length]).is_err(),
            "prefix {length}"
        );
    }
}

#[test]
fn header_corruption_and_trailing_bytes_rejected() {
    let bytes = encode(&fixture());
    for position in [0, 4, 6, 8, 12, 17] {
        let mut malformed = bytes.clone();
        malformed[position] ^= 1;
        assert!(Package::from_bytes(&malformed).is_err());
    }
    let mut malformed = bytes;
    malformed.push(0);
    assert!(Package::from_bytes(&malformed).is_err());
}

#[test]
fn payload_corruption_never_panics() {
    let bytes = encode(&fixture());
    for position in 16..bytes.len() {
        for replacement in [0, 1, 255] {
            let mut payload = bytes[16..].to_vec();
            payload[position - 16] = replacement;
            let _ = Package::from_bytes(&wrapped(&payload));
        }
    }
}

#[test]
fn malformed_constants_rejected() {
    for payload in [
        vec![1, 0, 99],
        vec![1, 0, 2, 2],
        vec![1, 0, 3, 1, 0, 0, 0, 255],
    ] {
        assert!(Package::from_bytes(&wrapped(&payload)).is_err());
    }
    let mut package = fixture();
    package.constants.push(Value::Number(f64::INFINITY));
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("non-finite"));
}

#[test]
fn invalid_instructions_are_rejected_even_when_unreachable() {
    for instruction in [
        instruction(0, 0, 65535, 0),
        instruction(3, 0, 256, 0),
        instruction(4, 0, 0, 256),
        instruction(16, 0, 0, 1),
        instruction(14, 0, 0, 99),
        instruction(99, 0, 0, 0),
    ] {
        let code = function(vec![instruction], 1);
        assert!(verify_function(&code, 10, 1).is_err());
    }
    let code = function(
        vec![
            instruction(0, 0, 0, 0),
            instruction(16, 0, 0, 0),
            instruction(99, 0, 0, 0),
        ],
        1,
    );
    assert!(verify_function(&code, 1, 0).is_err());
}

#[test]
fn definite_initialization_checks_both_branch_paths_and_back_edges() {
    let invalid = function(
        vec![
            instruction(0, 0, 0, 0),
            instruction(15, 0, 0, 3),
            instruction(0, 1, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        2,
    );
    assert!(verify_function(&invalid, 1, 0)
        .unwrap_err()
        .contains("uninitialized"));
    let invalid_loop = function(
        vec![
            instruction(3, 0, 1, 0),
            instruction(0, 1, 0, 0),
            instruction(14, 0, 0, 0),
        ],
        2,
    );
    assert!(verify_function(&invalid_loop, 1, 0)
        .unwrap_err()
        .contains("uninitialized"));
    let valid = function(
        vec![
            instruction(0, 0, 0, 0),
            instruction(15, 0, 0, 4),
            instruction(0, 1, 0, 0),
            instruction(14, 0, 0, 5),
            instruction(0, 1, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        2,
    );
    verify_function(&valid, 1, 0).unwrap();
}

#[test]
fn reachable_fallthrough_rejected_but_infinite_loop_valid() {
    assert!(
        verify_function(&function(vec![instruction(0, 0, 0, 0)], 1), 1, 0)
            .unwrap_err()
            .contains("fallthrough")
    );
    verify_function(&function(vec![instruction(14, 0, 0, 0)], 1), 0, 0).unwrap();
}

#[test]
fn impure_bindings_and_invalid_parent_are_rejected() {
    let mut package = fixture();
    package.bindings[0].function = 1;
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("STORE_STATE"));
    let mut package = fixture();
    package.widgets[2].parent = Some(1);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("earlier View"));
    package.widgets[2].parent = Some(99);
    assert!(Package::from_bytes(&encode(&package)).is_err());
}

#[test]
fn budget_is_shared_by_event_and_bindings_and_fault_requires_reset() {
    let mut runtime = Runtime::new(Package::from_bytes(&encode(&fixture())).unwrap(), 8).unwrap();
    assert!(runtime
        .command("click 2")
        .unwrap()
        .contains("budget exhausted"));
    assert!(runtime.states.is_empty());
    assert!(runtime.widgets.is_empty());
    assert!(runtime
        .command("snapshot")
        .unwrap()
        .contains("\"faulted\":true"));
    assert!(runtime
        .command("click 2")
        .unwrap()
        .contains("reset required"));
    assert!(runtime.command("reset").unwrap().contains("Count: 0"));
}

#[test]
fn valid_infinite_event_is_bounded() {
    let mut package = fixture();
    package.functions[1] = function(vec![instruction(14, 0, 0, 0)], 1);
    let mut runtime = Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 25).unwrap();
    assert!(runtime
        .command("click 2")
        .unwrap()
        .contains("budget exhausted"));
    assert_eq!(runtime.metrics.instructions, 25);
}

#[test]
fn static_scalar_types_checked_at_execution() {
    let mut package = fixture();
    package.functions[1] = function(
        vec![
            instruction(0, 0, 6, 0),
            instruction(2, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert!(runtime
        .command("click 2")
        .unwrap()
        .contains("changes its scalar type"));
    let mut package = fixture();
    package.functions[1] = function(
        vec![
            instruction(0, 0, 6, 0),
            instruction(12, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert!(runtime
        .command("click 2")
        .unwrap()
        .contains("expected a boolean"));
}

#[test]
fn invalid_commands_do_not_fault_or_execute() {
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&fixture())).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    for command in [
        "",
        "click",
        "click -1",
        "click 1",
        "click 9000",
        "click 2 extra",
        "reset extra",
        "quit extra",
    ] {
        assert!(runtime
            .command(command)
            .unwrap()
            .contains("\"type\":\"error\""));
        assert!(!runtime.faulted);
        assert_eq!(runtime.states[0], Value::Number(0.0));
        assert_eq!(runtime.metrics.instructions, 0);
    }
    assert!(runtime.command("click 2").unwrap().contains("Count: 1"));
    assert!(runtime.command("quit").is_none());
}

#[test]
fn unchanged_state_skips_bindings_and_unchanged_text_skips_updates() {
    let mut package = fixture();
    package.functions[1] = function(
        vec![
            instruction(0, 0, 3, 0),
            instruction(2, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    runtime.command("click 2");
    assert_eq!(runtime.metrics.bindings_evaluated, 0);
    assert!(runtime.updates.is_empty());
    let mut package = fixture();
    package.functions[0] = function(
        vec![
            instruction(1, 0, 0, 0),
            instruction(0, 0, 6, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    runtime.command("click 2");
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
    assert!(runtime.updates.is_empty());
}

#[test]
fn signed_zero_state_changes_recompute_reciprocal() {
    let mut package = fixture();
    package.functions[0] = function(
        vec![
            instruction(0, 0, 5, 0),
            instruction(1, 1, 0, 0),
            instruction(7, 0, 0, 1),
            instruction(16, 0, 0, 0),
        ],
        2,
    );
    package.functions[1] = function(
        vec![
            instruction(0, 0, 3, 0),
            instruction(13, 0, 0, 0),
            instruction(2, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert_eq!(runtime.widgets[1].text, "Infinity");
    runtime.command("click 2");
    assert_eq!(runtime.widgets[1].text, "-Infinity");
    assert!(runtime.states[0].number().unwrap().is_sign_negative());
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
    runtime.command("click 2");
    assert_eq!(runtime.metrics.bindings_evaluated, 0);
    assert!(runtime.updates.is_empty());
    // EQ's strict equality retains +0 == -0 and NaN != NaN.
    assert_eq!(Value::Number(0.0), Value::Number(-0.0));
    assert_ne!(Value::Number(f64::NAN), Value::Number(f64::NAN));
}

#[test]
fn repeated_nan_state_assignment_does_not_dirty_bindings() {
    let mut package = fixture();
    package.functions[1] = function(
        vec![
            instruction(0, 0, 3, 0),
            instruction(7, 0, 0, 0),
            instruction(2, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    runtime.command("click 2");
    assert_eq!(runtime.widgets[1].text, "Count: NaN");
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
    runtime.command("click 2");
    assert!(runtime.states[0].number().unwrap().is_nan());
    assert_eq!(runtime.metrics.bindings_evaluated, 0);
    assert!(runtime.updates.is_empty());
}

#[test]
fn dependency_tracking_switches_branches_and_releases_old_edges() {
    let mut package = fixture();
    package.constants.push(Value::Bool(true)); // 7
    package.constants.push(Value::String("flag".into())); // 8
    package.constants.push(Value::String("other".into())); // 9
    package.states.push(State {
        name: "flag".into(),
        initial: Value::Bool(true),
    });
    package.states.push(State {
        name: "other".into(),
        initial: Value::Number(0.0),
    });
    package.functions[0] = function(
        vec![
            instruction(1, 0, 1, 0),
            instruction(15, 0, 0, 4),
            instruction(1, 1, 0, 0),
            instruction(14, 0, 0, 5),
            instruction(1, 1, 2, 0),
            instruction(16, 1, 0, 0),
        ],
        2,
    );
    package.functions.push(function(
        vec![
            instruction(1, 0, 1, 0),
            instruction(12, 0, 0, 0),
            instruction(2, 0, 1, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    ));
    package.widgets.push(Widget {
        visible: None,
        progress: None,
        enabled: true,
        control: None,
        kind: 2,
        parent: Some(0),
        text: Default::default(),
        style: "{}".into(),
        style_revision: 0,
    });
    package.events.push(Some(2));
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert_eq!(runtime.dependencies[0], vec![0b011]);
    runtime.command("click 3");
    assert_eq!(runtime.dependencies[0], vec![0b110]);
    runtime.command("click 2");
    assert_eq!(runtime.metrics.bindings_evaluated, 0);
    assert!(runtime.updates.is_empty());
    runtime.command("dispose");
    assert!(runtime.dependencies.is_empty());
    runtime.command("reset");
    assert_eq!(runtime.dependencies[0], vec![0b011]);
}

#[test]
fn string_limits_enforced_on_decoding_and_execution() {
    let mut package = fixture();
    package
        .constants
        .push(Value::String("a".repeat(MAX_STRING_BYTES + 1).into()));
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("65536"));
    package.constants.pop();
    package
        .constants
        .push(Value::String("a".repeat(MAX_STRING_BYTES).into()));
    package.functions[1] = function(
        vec![
            instruction(0, 0, 7, 0),
            instruction(4, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert!(runtime
        .command("click 2")
        .unwrap()
        .contains("produced string"));
}

#[test]
fn aggregate_strings_prevent_references_amplifying_memory_without_limit() {
    let mut package = fixture();
    package
        .constants
        .push(Value::String("a".repeat(MAX_STRING_BYTES).into()));
    for _ in 0..70 {
        package.widgets.push(Widget {
            visible: None,
            progress: None,
            enabled: true,
            control: None,
            kind: 1,
            parent: Some(0),
            text: "a".repeat(MAX_STRING_BYTES).into(),
            style: "{}".into(),
            style_revision: 0,
        });
        package.events.push(None);
    }
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("4 MiB"));
    let mut package = fixture();
    package
        .constants
        .push(Value::String("a".repeat(MAX_STRING_BYTES).into()));
    let mut code: Vec<_> = (0..70)
        .map(|register| instruction(0, register, 7, 0))
        .collect();
    code.push(instruction(16, 0, 0, 0));
    package.functions[1] = function(code, 70);
    let mut runtime = Runtime::new(
        Package::from_bytes(&encode(&package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap();
    assert!(runtime.command("click 2").unwrap().contains("4 MiB"));
}

#[test]
fn json_escapes_controls_quotes_and_preserves_unicode() {
    assert_eq!(
        error_json("雪\n\"\\\0\u{1f}"),
        "{\"type\":\"error\",\"message\":\"雪\\n\\\"\\\\\\u0000\\u001f\"}"
    );
    let mut json = String::new();
    Value::Number(f64::INFINITY).json(&mut json);
    assert_eq!(json, "\"Infinity\"");
    json.clear();
    Value::Number(f64::NAN).json(&mut json);
    assert_eq!(json, "\"NaN\"");
    assert_eq!(Value::Number(-0.0).display(), "0");
}

#[test]
fn compiled_style_records_are_validated_and_legacy_json_converts_once() {
    use widget_records::{legacy, StyleRecord};
    // width 160 (u16), flex 0.5 (f64), color #102030, textAlign right.
    let record = vec![
        4,
        1,
        160,
        0,
        3 | 0x80,
        0,
        0,
        0,
        0,
        0,
        0,
        0xe0,
        0x3f,
        9,
        0x10,
        0x20,
        0x30,
        0xff,
        16,
        2,
    ];
    let style = StyleRecord::new(record).unwrap();
    assert_eq!(
        style.json(),
        r##"{"width":160,"flex":0.5,"color":"#102030","textAlign":"right"}"##
    );
    assert_eq!(legacy::style(&style.json()).unwrap(), style);
    assert_eq!(StyleRecord::default().json(), "{}");
    for bad in [
        vec![],
        vec![17],
        vec![1, 1, 0],
        vec![2, 2, 1, 0, 1, 1, 0],
        vec![1, 1, 0x01, 0x10],
        vec![1, 9 | 0x80, 0, 0, 0, 0],
        vec![1, 12, 2],
        vec![1, 7, 129, 0],
        vec![1, 6 | 0x80, 0, 0, 0, 0, 0, 0, 0xf8, 0x7f],
        vec![1, 17, 0],
        vec![0, 0],
    ] {
        assert!(StyleRecord::new(bad.clone()).is_err(), "{bad:?}");
    }
    for bad in [
        "[]",
        "{x:1}",
        "{\"x\":1}",
        "{\"width\":\"1\"}",
        "{\"color\":\"#12\"}",
        "{\"alignItems\":\"middle\"}",
    ] {
        assert!(legacy::style(bad).is_err(), "{bad}");
    }
}

#[test]
fn native_input_scalars_use_the_typed_console_syntax() {
    assert!(matches!(widgets::input(" true "), Ok(Value::Bool(true))));
    assert!(matches!(widgets::input("false"), Ok(Value::Bool(false))));
    assert!(matches!(widgets::input("-1.5e2"), Ok(Value::Number(n)) if n == -150.0));
    match widgets::input("text a\" b\\ é😀") {
        Ok(Value::String(text)) => assert_eq!(&*text, "a\" b\\ é😀"),
        _ => panic!("text input"),
    }
    match widgets::input("text") {
        Ok(Value::String(text)) => assert_eq!(&*text, ""),
        _ => panic!("empty text input"),
    }
    match widgets::input("hex 610a62") {
        Ok(Value::String(text)) => assert_eq!(&*text, "a\nb"),
        _ => panic!("hex input"),
    }
    for bad in [
        "", "NaN", "inf", "1e999", "null", "[1]", "\"a\"", "0x10", "texts", "hex 6", "hex zz",
        "hex ff",
    ] {
        assert!(widgets::input(bad).is_err(), "{bad}");
    }
}
