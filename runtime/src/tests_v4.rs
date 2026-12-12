// uVM prototype. Project license has not yet been selected.
// Independently encoded fixtures exercise exception verification and execution.
use super::hardware::{Connection, Display, Gpio};
use super::tests::{encode, fixture, function, instruction};
use super::tests_v3::serial_package;
use super::*;

fn handler(start: usize, end: usize, catch_pc: usize, register: usize) -> Handler {
    Handler {
        start,
        end,
        catch_pc,
        register,
    }
}

fn package(code: Vec<Instruction>, registers: usize, handlers: Vec<Handler>) -> Package {
    let mut package = serial_package();
    package.hardware.as_mut().unwrap().uarts.clear();
    package.constants.push(Value::String("boom".into())); // 8
    let mut startup = function(code, registers);
    startup.handlers = handlers;
    package.functions = vec![startup];
    package
}

fn mount(package: &Package) -> Runtime {
    Runtime::new(
        Package::from_bytes(&encode(package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap()
}

fn repair_header(bytes: &mut [u8]) {
    let length = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&length.to_le_bytes());
    let checksum = crc32(&bytes[16..]);
    bytes[12..16].copy_from_slice(&checksum.to_le_bytes());
}

#[test]
fn nested_catches_preserve_values_and_rethrow_to_outer_handler() {
    let package = package(
        vec![
            instruction(0, 0, 8, 0),
            instruction(27, 0, 0, 0),
            instruction(14, 0, 0, 9),
            instruction(28, 1, 0, 0),
            instruction(27, 1, 0, 0),
            instruction(0, 0, 7, 0),
            instruction(14, 0, 0, 9),
            instruction(18, 2, 0, 0),
            instruction(16, 2, 0, 0),
            instruction(0, 0, 7, 0),
            instruction(16, 0, 0, 0),
        ],
        3,
        vec![handler(0, 6, 7, 2), handler(0, 2, 3, 1)],
    );
    let runtime = mount(&package);
    assert!(!runtime.is_faulted());
    assert_eq!(runtime.native.logs, ["boom", "boom"]);
    assert_eq!(runtime.native.log_levels, ["error", "log"]);
    assert!(runtime
        .snapshot_json()
        .unwrap()
        .contains("\"faulted\":false,\"failure\":null"));
}

#[test]
fn every_scalar_throw_is_caught_without_coercion() {
    for value in [
        Value::Null,
        Value::Number(42.0),
        Value::Bool(false),
        Value::String("raw\0text".into()),
    ] {
        let mut package = package(
            vec![
                instruction(0, 0, 8, 0),
                instruction(27, 0, 0, 0),
                instruction(9, 2, 0, 1),
                instruction(18, 2, 0, 0),
                instruction(18, 1, 0, 0),
                instruction(16, 1, 0, 0),
            ],
            3,
            vec![handler(0, 2, 2, 1)],
        );
        package.constants[8] = value.clone();
        let runtime = mount(&package);
        assert!(!runtime.is_faulted());
        assert_eq!(runtime.native.logs, ["true".to_string(), value.display()]);
    }
}

#[test]
fn errors_have_identity_readonly_properties_and_survive_throw() {
    let package = package(
        vec![
            instruction(0, 0, 8, 0),
            instruction(23, 1, 0, 0),
            instruction(23, 2, 0, 0),
            instruction(9, 3, 1, 2),
            instruction(18, 3, 0, 0),
            instruction(3, 4, 1, 0),
            instruction(9, 3, 1, 4),
            instruction(18, 3, 0, 0),
            instruction(26, 3, 1, 0),
            instruction(18, 3, 0, 0),
            instruction(24, 5, 1, 0),
            instruction(18, 5, 0, 0),
            instruction(25, 5, 1, 0),
            instruction(18, 5, 0, 0),
            instruction(26, 3, 0, 0),
            instruction(18, 3, 0, 0),
            instruction(27, 1, 0, 0),
            instruction(16, 0, 0, 0),
            instruction(9, 3, 1, 6),
            instruction(18, 3, 0, 0),
            instruction(28, 6, 0, 0),
            instruction(16, 6, 0, 0),
        ],
        7,
        vec![handler(16, 17, 18, 6)],
    );
    let runtime = mount(&package);
    assert!(!runtime.is_faulted());
    assert_eq!(
        runtime.native.logs,
        [
            "false",
            "true",
            "true",
            "boom",
            "Error",
            "false",
            "true",
            "Error: boom"
        ]
    );
    assert_eq!(runtime.native.log_levels.last(), Some(&"error"));
    let empty = package_with_empty_error();
    assert_eq!(mount(&empty).native.logs, ["Error"]);
}

fn package_with_empty_error() -> Package {
    package(
        vec![
            instruction(0, 0, 0, 0),
            instruction(23, 1, 0, 0),
            instruction(18, 1, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        2,
        Vec::new(),
    )
}

#[test]
fn exception_edges_initialize_only_the_catch_register() {
    let bad = package(
        vec![
            instruction(0, 0, 7, 0),
            instruction(27, 0, 0, 0),
            instruction(0, 1, 8, 0),
            instruction(16, 1, 0, 0),
            instruction(18, 1, 0, 0),
            instruction(16, 2, 0, 0),
        ],
        3,
        vec![handler(1, 2, 4, 2)],
    );
    assert!(Package::from_bytes(&encode(&bad))
        .unwrap_err()
        .contains("uninitialized"));
    let good = package(
        vec![
            instruction(0, 0, 8, 0),
            instruction(27, 0, 0, 0),
            instruction(18, 1, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        2,
        vec![handler(0, 2, 2, 1)],
    );
    assert_eq!(mount(&good).native.logs, ["boom"]);
    // A normal jump into catch does not magically initialize its exception variable.
    let bad = package(
        vec![
            instruction(0, 0, 7, 0),
            instruction(14, 0, 0, 3),
            instruction(27, 0, 0, 0),
            instruction(18, 1, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        2,
        vec![handler(2, 3, 3, 1)],
    );
    assert!(Package::from_bytes(&encode(&bad))
        .unwrap_err()
        .contains("uninitialized"));
    // THROW reads its source before initializing a catch register with the same ID.
    let bad = package(
        vec![instruction(27, 0, 0, 0), instruction(16, 0, 0, 0)],
        1,
        vec![handler(0, 1, 1, 0)],
    );
    assert!(Package::from_bytes(&encode(&bad))
        .unwrap_err()
        .contains("uninitialized"));
}

#[test]
fn uncaught_throw_is_a_terminal_cfg_edge() {
    let package = package(
        vec![instruction(0, 0, 8, 0), instruction(27, 0, 0, 0)],
        1,
        Vec::new(),
    );
    let runtime = mount(&package);
    let failure = runtime.failure.as_ref().unwrap();
    assert_eq!(
        (
            failure.kind,
            failure.name,
            failure.message.as_str(),
            failure.pc,
            failure.phase
        ),
        ("exception", "ThrownValue", "boom", 1, "startup")
    );
    assert!(runtime.is_faulted());
}

fn panic_resources() -> Package {
    let mut package = serial_package();
    package
        .constants
        .extend([Value::String("boom".into()), Value::Bool(true)]);
    package.hardware.as_mut().unwrap().gpios.push(Gpio {
        pin: 2,
        direction: 1,
        initial: false,
        pull: 0,
    });
    package.functions[0] = function(
        vec![
            instruction(0, 0, 8, 0),
            instruction(28, 0, 0, 0),
            instruction(22, 0, 0, 0),
            instruction(0, 1, 9, 0),
            instruction(19, 1, 0, 0),
            instruction(23, 2, 0, 0),
            instruction(27, 2, 0, 0),
        ],
        3,
    );
    package
}

// Injects simulated GPIO input.
#[cfg(feature = "simulation")]
#[test]
fn startup_panic_keeps_diagnostics_and_metadata_but_releases_resources() {
    let mut runtime = mount(&panic_resources());
    assert!(runtime.is_faulted() && runtime.disposed);
    assert!(runtime.native.gpio_values.is_empty() && runtime.native.serial.is_empty());
    assert!(
        runtime.states.is_empty() && runtime.widgets.is_empty() && runtime.dependencies.is_empty()
    );
    assert_eq!(runtime.native.serial_tx_bytes, 0);
    assert_eq!(runtime.native.logs, ["boom"]);
    assert_eq!(runtime.native.log_levels, ["error"]);
    let initial = runtime.snapshot_json().unwrap();
    assert!(initial.contains("\"serialTx\":[]"));
    assert!(initial.contains("\"name\":\"Error\",\"message\":\"boom\",\"function\":\"test\",\"pc\":6,\"phase\":\"startup\""));
    assert!(initial.contains("\"uarts\":["));
    let snapshot = runtime.command("snapshot").unwrap();
    assert!(snapshot.contains("\"logs\":[],\"logLevels\":[]"));
    assert!(snapshot.contains("\"faulted\":true"));
    for command in ["click 0", "gpio 2 1", "serial 1 00"] {
        let reply = runtime.command(command).unwrap();
        assert!(reply.starts_with("{\"type\":\"error\""));
        assert!(reply.contains("reset required"));
    }
    let reset = runtime.command("reset").unwrap();
    assert!(reset.contains("\"faulted\":true"));
    assert_eq!(runtime.native.logs, ["boom"]);
    let disposed = runtime.command("dispose").unwrap();
    assert!(disposed.contains("\"faulted\":false,\"failure\":null"));
    assert!(runtime.failure.is_none());
    assert!(runtime
        .command("reset")
        .unwrap()
        .contains("\"faulted\":true"));
}

#[test]
fn click_and_serial_panics_release_outputs_and_reset_can_recover() {
    for is_serial in [false, true] {
        let mut package = panic_resources();
        let panic = package.functions.remove(0);
        package.functions = vec![
            function(vec![instruction(0, 0, 7, 0), instruction(16, 0, 0, 0)], 1),
            panic,
        ];
        if is_serial {
            package.hardware.as_mut().unwrap().uarts[0].on_readable = Some(1);
        } else {
            package.widgets = vec![
                Widget {
                    visible: None,
                    progress: None,
                    enabled: true,
                    control: None,
                    kind: 0,
                    parent: None,
                    text: "".into(),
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
                    text: "".into(),
                    style: "{}".into(),
                    style_revision: 0,
                },
            ];
            package.events = vec![None, Some(1)];
            package.hardware.as_mut().unwrap().display = Some(Display {
                orientation: None,
                driver: "virtual".into(),
                width: 240,
                height: 240,
                connection: Connection::Virtual,
            });
        }
        let mut runtime = mount(&package);
        assert!(!runtime.is_faulted());
        let reply = runtime
            .command(if is_serial { "serial 1 ff" } else { "click 1" })
            .unwrap();
        assert!(reply.contains("\"faulted\":true"));
        assert_eq!(
            runtime.failure.as_ref().unwrap().phase,
            if is_serial { "serial" } else { "click" }
        );
        assert_eq!(runtime.native.logs, ["boom"]);
        assert!(runtime.native.serial.is_empty() && runtime.native.gpio_values.is_empty());
        let reset = runtime.command("reset").unwrap();
        assert!(reset.contains("\"faulted\":false,\"failure\":null"));
        assert_eq!(runtime.native.gpio_values, [false]);
        assert_eq!(runtime.native.serial.len(), 1);
        assert!(runtime.native.logs.is_empty());
    }
}

#[test]
fn console_error_is_nonfatal_and_full_log_quota_does_not_hide_panic() {
    let package = package(
        vec![
            instruction(0, 0, 8, 0),
            instruction(28, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
        Vec::new(),
    );
    let runtime = mount(&package);
    assert!(!runtime.is_faulted());
    assert_eq!(runtime.native.logs, ["boom"]);
    assert_eq!(runtime.native.log_levels, ["error"]);
    let mut package = package;
    let mut code = vec![instruction(0, 0, 8, 0)];
    code.extend((0..256).map(|_| instruction(18, 0, 0, 0)));
    code.push(instruction(27, 0, 0, 0));
    package.functions[0] = function(code, 1);
    let runtime = mount(&package);
    assert_eq!(runtime.native.logs.len(), 256);
    assert_eq!(runtime.native.log_levels, vec!["log"; 256]);
    assert_eq!(runtime.failure.as_ref().unwrap().message, "boom");
    assert_eq!(runtime.failure.as_ref().unwrap().kind, "exception");
}

#[test]
fn traps_inside_try_are_uncatchable_and_keep_diagnostics() {
    for operation in [
        instruction(23, 1, 0, 0),
        instruction(24, 1, 0, 0),
        instruction(25, 1, 0, 0),
    ] {
        let package = package(
            vec![
                instruction(0, 0, 3, 0),
                operation,
                instruction(16, 0, 0, 0),
                instruction(0, 0, 8, 0),
                instruction(18, 0, 0, 0),
                instruction(16, 0, 0, 0),
            ],
            2,
            vec![handler(0, 2, 3, 1)],
        );
        let runtime = mount(&package);
        assert_eq!(runtime.failure.as_ref().unwrap().kind, "runtime");
        assert!(runtime.native.logs.is_empty());
    }
    let cyclic = package(
        vec![
            instruction(14, 0, 0, 0),
            instruction(18, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
        vec![handler(0, 1, 1, 0)],
    );
    let runtime = Runtime::new(Package::from_bytes(&encode(&cyclic)).unwrap(), 5).unwrap();
    assert!(runtime.failure.as_ref().unwrap().message.contains("budget"));
    assert!(runtime.native.logs.is_empty());
    let mut quota = package(
        vec![
            instruction(0, 0, 8, 0),
            instruction(18, 0, 0, 0),
            instruction(14, 0, 0, 1),
            instruction(28, 1, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        2,
        vec![handler(0, 3, 3, 1)],
    );
    quota.constants[8] = Value::String("x".repeat(65536).into());
    let runtime = mount(&quota);
    assert!(runtime
        .failure
        .as_ref()
        .unwrap()
        .message
        .contains("log limit"));
    assert_eq!(runtime.native.logs.len(), 1);
    assert_eq!(runtime.native.logs[0].len(), 65536);
    assert_eq!(runtime.native.log_levels, ["log"]);
}

#[test]
fn error_strings_and_live_allocations_remain_bounded() {
    let mut large = package(
        vec![
            instruction(0, 0, 8, 0),
            instruction(23, 1, 0, 0),
            instruction(27, 1, 0, 0),
        ],
        2,
        Vec::new(),
    );
    large.constants[8] = Value::String("é".repeat(32768).into());
    let runtime = mount(&large);
    assert_eq!(runtime.failure.as_ref().unwrap().message.len(), 65536);
    assert_eq!(runtime.failure.as_ref().unwrap().name, "Error");
    // Formatting the Error prefix must not evade the individual string bound.
    large.functions[0] = function(
        vec![
            instruction(0, 0, 8, 0),
            instruction(23, 1, 0, 0),
            instruction(17, 0, 1, 0),
            instruction(16, 0, 0, 0),
        ],
        2,
    );
    assert!(mount(&large)
        .failure
        .as_ref()
        .unwrap()
        .message
        .contains("produced string"));
    let mut code = vec![instruction(0, 0, 8, 0), instruction(23, 1, 0, 0)];
    code.extend((2..70).map(|register| instruction(3, register, 1, 0)));
    code.push(instruction(16, 0, 0, 0));
    large.functions[0] = function(code, 70);
    assert!(mount(&large)
        .failure
        .as_ref()
        .unwrap()
        .message
        .contains("live string storage"));
}

#[test]
fn handler_tables_reject_invalid_ranges_refs_and_excessive_nesting() {
    let code = || {
        let mut code = vec![instruction(0, 0, 7, 0); 6];
        code.push(instruction(16, 0, 0, 0));
        code
    };
    for handlers in [
        vec![handler(0, 0, 6, 0)],
        vec![handler(0, 8, 6, 0)],
        vec![handler(0, 1, 7, 0)],
        vec![handler(0, 1, 0, 0)],
        vec![handler(0, 1, 6, 1)],
        vec![handler(0, 3, 6, 0), handler(2, 5, 6, 0)],
        vec![handler(0, 3, 6, 0), handler(0, 3, 6, 0)],
    ] {
        assert!(Package::from_bytes(&encode(&package(code(), 1, handlers))).is_err());
    }
    assert!(Package::from_bytes(&encode(&package(
        code(),
        1,
        vec![handler(0, 2, 6, 0), handler(2, 4, 6, 0)]
    )))
    .is_ok());
    let mut code = vec![instruction(0, 0, 7, 0); 67];
    code.push(instruction(16, 0, 0, 0));
    let mut nested = package(
        code,
        1,
        (0..32).map(|i| handler(i, 66 - i, 67, 0)).collect(),
    );
    assert!(Package::from_bytes(&encode(&nested)).is_ok());
    nested.functions[0].handlers.push(handler(32, 34, 67, 0));
    assert!(Package::from_bytes(&encode(&nested))
        .unwrap_err()
        .contains("nesting"));
    nested.functions[0].handlers = (0..4097).map(|_| handler(0, 1, 67, 0)).collect();
    assert!(Package::from_bytes(&encode(&nested))
        .unwrap_err()
        .contains("too many exception"));
    let mut bytes = encode(&package_with_empty_error());
    // A declared handler must reference an existing function, even before ranges are decoded.
    let table = bytes.len() - 2;
    bytes[table..].copy_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&[0; 14]);
    repair_header(&mut bytes);
    assert!(Package::from_bytes(&bytes)
        .unwrap_err()
        .contains("handler function"));
}

#[test]
fn opcodes_check_version_unused_operands_and_unreachable_references() {
    for opcode in 23..=28 {
        let mut package = package_with_empty_error();
        for bad in [
            instruction(opcode, 2, 0, 0),
            instruction(opcode, 0, 2, 0),
            instruction(opcode, 0, 0, 1),
        ] {
            package.functions[0].code.push(bad);
            assert!(Package::from_bytes(&encode(&package))
                .unwrap_err()
                .contains("invalid instruction"));
            package.functions[0].code.pop();
        }
        let mut package = package_with_empty_error();
        package.functions[0] = function(
            vec![
                instruction(0, 0, 0, 0),
                instruction(opcode, 0, 0, 0),
                instruction(16, 0, 0, 0),
            ],
            1,
        );
        let bytes = encode(&package);
        for version in [2u8, 3] {
            let mut older = bytes.clone();
            older.truncate(older.len() - if version == 2 { 4 } else { 2 });
            older[3] = b'0' + version;
            older[4] = version;
            older[6] = version;
            repair_header(&mut older);
            assert!(Package::from_bytes(&older)
                .unwrap_err()
                .contains("invalid instruction"));
        }
    }
}

#[test]
fn binding_purity_rejects_effects_but_accepts_error_tests_and_properties() {
    for opcode in 23..=28 {
        let mut package = fixture();
        let mut hardware = serial_package().hardware.unwrap();
        hardware.uarts.clear();
        hardware.display = Some(Display {
            orientation: None,
            driver: "virtual".into(),
            width: 240,
            height: 240,
            connection: Connection::Virtual,
        });
        package.hardware = Some(hardware);
        package.functions.push(function(
            vec![instruction(0, 0, 3, 0), instruction(16, 0, 0, 0)],
            1,
        ));
        package.startup = Some(2);
        package.functions[0] = function(
            vec![
                instruction(0, 0, 6, 0),
                instruction(opcode, 0, 0, 0),
                instruction(16, 0, 0, 0),
            ],
            1,
        );
        let parsed = Package::from_bytes(&encode(&package));
        if [23, 27, 28].contains(&opcode) {
            assert!(parsed.unwrap_err().contains("binding"));
        } else {
            assert!(parsed.is_ok());
        }
    }
}

#[test]
fn v4_truncation_and_rechecksummed_mutations_do_not_panic() {
    let package = package(
        vec![
            instruction(0, 0, 8, 0),
            instruction(27, 0, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        2,
        vec![handler(0, 2, 2, 1)],
    );
    let bytes = encode(&package);
    assert_eq!(&bytes[..8], b"UVM4\x04\x00\x04\x00");
    for length in 0..bytes.len() {
        assert!(Package::from_bytes(&bytes[..length]).is_err());
    }
    for position in 16..bytes.len() {
        let mut mutated = bytes.clone();
        mutated[position] ^= 255;
        repair_header(&mut mutated);
        let _ = Package::from_bytes(&mutated);
    }
    // Executable exception fixtures may cycle; explicitly opt into a test budget.
    assert!(Runtime::new(Package::from_bytes(&bytes).unwrap(), 1000).is_ok());
}

#[test]
fn binding_result_limit_reports_actual_early_return_location() {
    let mut package = fixture();
    package.states.clear();
    package.constants.push(Value::String("x".repeat(65536).into()));
    package.functions = vec![
        function(
            vec![
                instruction(0, 0, 7, 0),
                instruction(16, 0, 0, 0),
                instruction(0, 0, 3, 0),
                instruction(16, 0, 0, 0),
            ],
            1,
        ),
        function(vec![instruction(0, 0, 3, 0), instruction(16, 0, 0, 0)], 1),
    ];
    package.startup = Some(1);
    package.widgets.truncate(1);
    package.bindings.clear();
    for id in 1..=33 {
        package.widgets.push(Widget {
            visible: None,
            progress: None,
            enabled: true,
            control: None,
            kind: 1,
            parent: Some(0),
            text: "".into(),
            style: "{}".into(),
            style_revision: 0,
        });
        package.bindings.push(Binding {
            property: Property::Text,
            widget: id,
            function: 0,
        });
    }
    package.events = vec![None; package.widgets.len()];
    let mut hardware = serial_package().hardware.unwrap();
    hardware.uarts.clear();
    hardware.display = Some(Display {
        orientation: None,
        driver: "virtual".into(),
        width: 240,
        height: 240,
        connection: Connection::Virtual,
    });
    package.hardware = Some(hardware);
    let runtime = mount(&package);
    let failure = runtime.failure.unwrap();
    assert_eq!(failure.phase, "binding");
    assert_eq!(failure.pc, 1);
    assert!(failure.message.contains("live string storage"));
}
