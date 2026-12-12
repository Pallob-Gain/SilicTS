// uVM prototype. Project license has not yet been selected.
// Binary fixtures are generated independently of the TypeScript compiler.
use super::hardware::{Bus, Connection, Display, Gpio, Hardware, Uart};
use super::tests::{encode, fixture, function, instruction};
use super::*;

fn uart() -> Uart {
    Uart {
        port: 1,
        tx: 17,
        rx: 18,
        baud_rate: 115200,
        data_bits: 8,
        parity: 0,
        stop_bits: 1,
        on_readable: None,
    }
}

pub(super) fn serial_package() -> Package {
    let mut package = fixture();
    package.constants.push(Value::Null); // 7
    package.states.clear();
    package.widgets.clear();
    package.bindings.clear();
    package.events.clear();
    package.functions = vec![function(
        vec![instruction(0, 0, 7, 0), instruction(16, 0, 0, 0)],
        1,
    )];
    package.startup = Some(0);
    package.hardware = Some(Hardware {
        drives: Vec::new(),
        audio: None,
        board_policy: None,
        touch: None,
        touch_explicit: false,
        peripherals: Vec::new(),
        interrupts: Vec::new(),
        target: "desktop".into(),
        chip: "desktop".into(),
        revision: "1".into(),
        buses: Vec::new(),
        gpios: Vec::new(),
        display: None,
        uarts: vec![uart()],
    });
    package
}

fn echo_package() -> Package {
    let mut package = serial_package();
    package.functions.push(function(
        vec![
            instruction(0, 1, 7, 0),
            instruction(21, 0, 0, 0),
            instruction(9, 2, 0, 1),
            instruction(15, 2, 0, 5),
            instruction(16, 1, 0, 0),
            instruction(22, 0, 0, 0),
            instruction(14, 0, 0, 1),
        ],
        3,
    ));
    package.hardware.as_mut().unwrap().uarts[0].on_readable = Some(1);
    package
}

fn mounted(package: &Package) -> Runtime {
    Runtime::new(
        Package::from_bytes(&encode(package)).unwrap(),
        DEFAULT_BUDGET,
    )
    .unwrap()
}

fn success(runtime: &mut Runtime, command: &str) -> String {
    let reply = runtime.command(command).unwrap();
    assert!(reply.starts_with("{\"type\":\"snapshot\""), "{reply}");
    reply
}

fn error(runtime: &mut Runtime, command: &str) -> String {
    let reply = runtime.command(command).unwrap();
    assert!(reply.starts_with("{\"type\":\"error\""), "{reply}");
    reply
}

fn panic_snapshot(runtime: &mut Runtime, command: &str) -> String {
    let reply = success(runtime, command);
    assert!(reply.contains("\"faulted\":true"), "{reply}");
    reply
}

#[test]
fn uart_metadata_roundtrips_and_inspection_does_not_mount() {
    let mut package = echo_package();
    package.functions[0] = function(vec![instruction(14, 0, 0, 0)], 1);
    let bytes = encode(&package);
    assert_eq!(&bytes[..8], b"UVM3\x03\x00\x03\x00");
    let parsed = Package::from_bytes(&bytes).unwrap();
    assert!(parsed.description_json().contains("\"uarts\":[{\"port\":1,\"pins\":{\"tx\":17,\"rx\":18},\"baudRate\":115200,\"dataBits\":8,\"parity\":\"none\",\"stopBits\":1,\"onReadable\":1}]"));
    assert!(Runtime::new(parsed, 10)
        .unwrap()
        .failure
        .unwrap()
        .message
        .contains("budget"));
    package = serial_package();
    let descriptor = &mut package.hardware.as_mut().unwrap().uarts[0];
    descriptor.baud_rate = 5_000_000;
    descriptor.data_bits = 5;
    descriptor.parity = 2;
    descriptor.stop_bits = 2;
    let description = Package::from_bytes(&encode(&package))
        .unwrap()
        .description_json();
    assert!(description.contains("\"parity\":\"even\",\"stopBits\":2,\"onReadable\":null"));
    let descriptor = &mut package.hardware.as_mut().unwrap().uarts[0];
    descriptor.baud_rate = 1;
    descriptor.parity = 1;
    assert!(Package::from_bytes(&encode(&package)).is_ok());
}

#[test]
fn echo_preserves_every_byte_and_tx_is_per_command() {
    let mut runtime = mounted(&echo_package());
    let hex: String = (0u8..=255).map(|byte| format!("{byte:02X}")).collect();
    let reply = success(&mut runtime, &format!("serial 1 {hex}"));
    assert_eq!(runtime.native.serial[0].tx, (0u8..=255).collect::<Vec<_>>());
    assert!(runtime.native.serial[0].rx.is_empty());
    assert!(reply.contains(&format!(
        "\"serialTx\":[{{\"port\":1,\"data\":\"{}\"}}]",
        hex.to_lowercase()
    )));
    assert!(reply.contains("\"serial\":[{\"id\":0,\"port\":1,\"rxPending\":0}]"));
    assert_eq!(runtime.metrics.instructions, 5 * 256 + 5);
    let reply = success(&mut runtime, "snapshot");
    assert!(reply.contains("\"serialTx\":[]"));
    assert_eq!(runtime.native.serial_tx_bytes, 0);
    assert_eq!(runtime.metrics.instructions, 0);
}

#[test]
fn utf8_string_and_byte_writes_coalesce_and_startup_reads_null() {
    let mut package = serial_package();
    package.constants.extend([
        Value::String("hé\0🙂".into()), // 8
        Value::Number(255.0),           // 9
    ]);
    package.functions[0] = function(
        vec![
            instruction(21, 0, 0, 0),
            instruction(18, 0, 0, 0),
            instruction(0, 0, 8, 0),
            instruction(22, 0, 0, 0),
            instruction(0, 0, 9, 0),
            instruction(22, 0, 0, 0),
            instruction(0, 0, 0, 0), // Empty string is a valid no-op write.
            instruction(22, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = mounted(&package);
    let mut expected = "hé\0🙂".as_bytes().to_vec();
    expected.push(255);
    assert_eq!(runtime.native.serial[0].tx, expected);
    assert_eq!(runtime.native.logs, ["null"]);
    assert_eq!(runtime.native.serial_tx_bytes, expected.len());
    success(&mut runtime, "serial 1 1234");
    assert_eq!(runtime.native.serial[0].rx.len(), 2);
    assert!(runtime.native.serial[0].tx.is_empty());
    success(&mut runtime, "reset");
    assert!(runtime.native.serial[0].rx.is_empty());
    assert_eq!(runtime.native.serial[0].tx, expected);
    let reply = success(&mut runtime, "dispose");
    assert!(reply.contains("\"serial\":[],\"serialTx\":[]"));
    assert!(runtime.native.serial.is_empty());
    assert!(error(&mut runtime, "serial 1 ff").contains("disposed"));
    success(&mut runtime, "reset");
    assert_eq!(runtime.native.serial[0].tx, expected);
}

#[test]
fn uart_fifos_are_independent_and_input_uses_controller_not_resource_id() {
    let mut package = echo_package();
    package.hardware.as_mut().unwrap().uarts[0].port = 2;
    let mut other = uart();
    other.port = 0;
    other.tx = 4;
    other.rx = 5;
    package.hardware.as_mut().unwrap().uarts.push(other);
    let mut runtime = mounted(&package);
    success(&mut runtime, "serial 0 010203");
    assert_eq!(runtime.native.serial[1].rx, [1, 2, 3]);
    assert_eq!(runtime.metrics.instructions, 0);
    success(&mut runtime, "serial 2 fefe");
    assert_eq!(runtime.native.serial[0].tx, [254, 254]);
    assert_eq!(runtime.native.serial[1].rx, [1, 2, 3]);
    assert!(error(&mut runtime, "serial 1 00").contains("declared UART"));
}

#[test]
fn fifo_overflow_and_malformed_inputs_are_atomic_and_do_not_fault() {
    let mut runtime = mounted(&serial_package());
    let chunk = format!("serial 1 {}", "a5".repeat(256));
    for _ in 0..16 {
        success(&mut runtime, &chunk);
    }
    let full = runtime.native.serial[0].rx.clone();
    assert_eq!(full.len(), MAX_SERIAL_RX_BYTES);
    assert!(error(&mut runtime, "serial 1 00").contains("FIFO"));
    let oversized = format!("serial 1 {}", "00".repeat(257));
    for command in [
        "serial 1",
        "serial 1 0",
        "serial 1 0g",
        "serial 1 é",
        "serial 1 0x00",
        "serial -1 00",
        "serial +1 00",
        "serial 1 00 extra",
        "serial 2 00",
        "serial 184467440737095516160 00",
        oversized.as_str(),
    ] {
        error(&mut runtime, command);
        assert_eq!(runtime.native.serial[0].rx, full, "{command}");
        assert!(!runtime.faulted);
        assert_eq!(runtime.metrics.instructions, 0);
    }
    success(&mut runtime, "snapshot");
    success(&mut runtime, "reset");
    assert!(runtime.native.serial[0].rx.is_empty());
}

#[test]
fn one_callback_per_chunk_and_binding_flush_share_the_budget() {
    let mut package = fixture();
    package.functions.push(function(
        vec![instruction(0, 0, 3, 0), instruction(16, 0, 0, 0)],
        1,
    ));
    package.startup = Some(2);
    let mut hardware = serial_package().hardware.unwrap();
    hardware.display = Some(Display {
        orientation: None,
        driver: "virtual".into(),
        width: 320,
        height: 240,
        connection: Connection::Virtual,
    });
    hardware.uarts[0].on_readable = Some(1); // Increment existing state once, without reading RX.
    package.hardware = Some(hardware);
    let mut runtime = Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 9).unwrap();
    success(&mut runtime, "serial 1 000102");
    assert_eq!(runtime.states[0], Value::Number(1.0));
    assert_eq!(runtime.widgets[1].text, "Count: 1");
    assert_eq!(runtime.metrics.instructions, 9);
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
    assert_eq!(runtime.native.serial[0].rx.len(), 3);
    success(&mut runtime, "snapshot");
    assert_eq!(runtime.states[0], Value::Number(1.0));
    success(&mut runtime, "serial 1 03");
    assert_eq!(runtime.states[0], Value::Number(2.0));
    let mut runtime = Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 8).unwrap();
    assert!(panic_snapshot(&mut runtime, "serial 1 00").contains("budget exhausted"));
    assert!(runtime.native.serial.is_empty());
    assert!(runtime.faulted);
}

#[test]
fn serial_write_rejects_non_byte_scalars_and_nonfinite_results() {
    for value in [
        Value::Null,
        Value::Bool(true),
        Value::Number(-1.0),
        Value::Number(256.0),
        Value::Number(0.5),
    ] {
        let mut package = serial_package();
        package.constants.push(value);
        package.functions[0] = function(
            vec![
                instruction(0, 0, 8, 0),
                instruction(22, 0, 0, 0),
                instruction(16, 0, 0, 0),
            ],
            1,
        );
        assert!(
            Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 100)
                .unwrap()
                .failure
                .unwrap()
                .message
                .contains("integer byte")
        );
    }
    for numerator in [3, 5] {
        // 0/0 and 1/0.
        let mut package = serial_package();
        package.functions[0] = function(
            vec![
                instruction(0, 0, numerator, 0),
                instruction(0, 1, 3, 0),
                instruction(7, 0, 0, 1),
                instruction(22, 0, 0, 0),
                instruction(16, 0, 0, 0),
            ],
            2,
        );
        assert!(
            Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 100)
                .unwrap()
                .failure
                .unwrap()
                .message
                .contains("integer byte")
        );
    }
}

#[test]
fn tx_limit_is_aggregate_across_ports_and_fault_discards_pending_output() {
    let mut package = serial_package();
    package
        .constants
        .push(Value::String("x".repeat(MAX_SERIAL_TX_BYTES).into()));
    let mut other = uart();
    other.port = 2;
    other.tx = 4;
    other.rx = 5;
    package.hardware.as_mut().unwrap().uarts.push(other);
    package.functions[0] = function(
        vec![
            instruction(0, 0, 8, 0),
            instruction(22, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = mounted(&package);
    assert_eq!(runtime.native.serial_tx_bytes, MAX_SERIAL_TX_BYTES);
    assert_eq!(runtime.native.serial[0].tx.len(), MAX_SERIAL_TX_BYTES);
    success(&mut runtime, "snapshot");
    assert_eq!(runtime.native.serial_tx_bytes, 0);
    package.functions.push(function(
        vec![
            instruction(0, 0, 8, 0),
            instruction(22, 0, 0, 0),
            instruction(0, 0, 3, 0),
            instruction(22, 0, 1, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    ));
    package.hardware.as_mut().unwrap().uarts[0].on_readable = Some(1);
    let mut runtime = mounted(&package);
    assert!(panic_snapshot(&mut runtime, "serial 1 00").contains("TX limit"));
    assert!(runtime.faulted && runtime.disposed);
    assert!(runtime.native.serial.is_empty());
    assert_eq!(runtime.native.serial_tx_bytes, 0);
    assert!(panic_snapshot(&mut runtime, "snapshot").contains("TX limit"));
    assert!(error(&mut runtime, "serial 1 00").contains("faulted"));
    success(&mut runtime, "reset");
    assert_eq!(runtime.native.serial_tx_bytes, MAX_SERIAL_TX_BYTES);
}

#[test]
fn cyclic_readable_handler_faults_without_exposing_earlier_writes() {
    let mut package = echo_package();
    package.functions[1] = function(
        vec![
            instruction(0, 0, 5, 0),
            instruction(22, 0, 0, 0),
            instruction(14, 0, 0, 2),
        ],
        1,
    );
    let mut runtime = Runtime::new(Package::from_bytes(&encode(&package)).unwrap(), 10).unwrap();
    let reply = panic_snapshot(&mut runtime, "serial 1 00");
    assert!(reply.contains("budget exhausted"));
    assert!(reply.contains("\"serialTx\":[]"));
    assert!(runtime.native.serial.is_empty());
    let disposed = success(&mut runtime, "dispose");
    assert!(disposed.contains("\"serialTx\":[]"));
    success(&mut runtime, "reset");
    assert!(!runtime.faulted);
}

#[test]
fn uart_configuration_and_all_resource_pin_claims_are_validated() {
    let mutations: &[fn(&mut Uart)] = &[
        |uart| uart.port = 3,
        |uart| uart.baud_rate = 0,
        |uart| uart.baud_rate = 5_000_001,
        |uart| uart.data_bits = 4,
        |uart| uart.data_bits = 9,
        |uart| uart.parity = 3,
        |uart| uart.stop_bits = 0,
        |uart| uart.stop_bits = 3,
        |uart| uart.tx = 65535,
        |uart| uart.rx = 64,
        |uart| uart.rx = uart.tx,
        |uart| uart.on_readable = Some(1),
    ];
    for mutate in mutations {
        let mut package = serial_package();
        mutate(&mut package.hardware.as_mut().unwrap().uarts[0]);
        assert!(Package::from_bytes(&encode(&package)).is_err());
    }
    let mut package = serial_package();
    let mut duplicate = uart();
    duplicate.tx = 4;
    duplicate.rx = 5;
    package.hardware.as_mut().unwrap().uarts.push(duplicate);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("duplicate UART"));
    package.hardware.as_mut().unwrap().uarts = vec![uart(); 4];
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("too many UART"));
    for reserved in [0, 3, 19, 20, 35, 45, 46] {
        let mut package = serial_package();
        let hardware = package.hardware.as_mut().unwrap();
        hardware.target = "uvm-esp32s3-reference".into();
        hardware.chip = "esp32s3".into();
        hardware.uarts[0].tx = reserved;
        assert!(Package::from_bytes(&encode(&package))
            .unwrap_err()
            .contains("reserved"));
    }
    let mut package = serial_package();
    package.hardware.as_mut().unwrap().gpios.push(Gpio {
        pin: 17,
        direction: 0,
        initial: false,
        pull: 0,
    });
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("multiple"));
    let mut package = serial_package();
    package.hardware.as_mut().unwrap().buses.push(Bus {
        kind: 1,
        port: 0,
        pin_a: 18,
        pin_b: 5,
        pin_c: None,
        frequency: 100000,
    });
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("multiple"));
    // UART pins also conflict with display control pins, not only bus signals.
    let mut package = fixture();
    let mut hardware = serial_package().hardware.unwrap();
    hardware.buses.push(Bus {
        kind: 1,
        port: 0,
        pin_a: 4,
        pin_b: 5,
        pin_c: None,
        frequency: 100000,
    });
    hardware.display = Some(Display {
        orientation: None,
        driver: "ssd1306".into(),
        width: 128,
        height: 64,
        connection: Connection::I2c {
            bus: 0,
            address: 60,
            reset: Some(17),
        },
    });
    package.hardware = Some(hardware);
    package.startup = Some(1);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("multiple"));
}

#[test]
fn serial_instructions_validate_registers_resources_unused_operands_and_purity() {
    for bad in [
        instruction(21, 1, 0, 0),
        instruction(22, 1, 0, 0),
        instruction(21, 0, 1, 0),
        instruction(22, 0, 1, 0),
        instruction(21, 0, 0, 1),
        instruction(22, 0, 0, 1),
    ] {
        let mut package = serial_package();
        package.functions[0].code.push(bad); // Unreachable instructions are still verified.
        assert!(Package::from_bytes(&encode(&package))
            .unwrap_err()
            .contains("invalid instruction"));
    }
    let mut package = serial_package();
    package.functions[0].code[0] = instruction(22, 0, 0, 0);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("uninitialized"));
    for opcode in [21, 22] {
        let mut package = fixture();
        let mut hardware = serial_package().hardware.unwrap();
        hardware.display = Some(Display {
            orientation: None,
            driver: "virtual".into(),
            width: 240,
            height: 240,
            connection: Connection::Virtual,
        });
        package.hardware = Some(hardware);
        package.startup = Some(1);
        package.functions[0]
            .code
            .insert(1, instruction(opcode, 0, 0, 0));
        assert!(Package::from_bytes(&encode(&package))
            .unwrap_err()
            .contains("binding"));
        let mut package = fixture();
        package.functions[1]
            .code
            .insert(1, instruction(opcode, 0, 0, 0));
        assert!(Package::from_bytes(&encode(&package)).is_err());
        let mut package = serial_package();
        package.hardware.as_mut().unwrap().uarts.clear(); // Encode v2.
        package.functions[0]
            .code
            .insert(1, instruction(opcode, 0, 0, 0));
        assert!(Package::from_bytes(&encode(&package)).is_err());
    }
}

#[test]
fn v3_header_table_lengths_truncations_and_mutations_are_checked() {
    let bytes = encode(&echo_package());
    for length in 0..bytes.len() {
        assert!(Package::from_bytes(&bytes[..length]).is_err());
    }
    for position in 16..bytes.len() {
        let mut mutated = bytes.clone();
        mutated[position] ^= 255;
        let crc = crc32(&mutated[16..]);
        mutated[12..16].copy_from_slice(&crc.to_le_bytes());
        let _ = Package::from_bytes(&mutated); // Must never panic on arbitrary descriptors/code.
    }
    for position in [3, 4, 6] {
        let mut mutated = bytes.clone();
        mutated[position] = if position == 3 { b'2' } else { 2 };
        assert!(Package::from_bytes(&mutated).is_err());
    }
    let mut package = serial_package();
    package.hardware.as_mut().unwrap().uarts.clear();
    let mut empty_v3 = encode(&package);
    assert_eq!(&empty_v3[..4], b"UVM2");
    empty_v3[3] = b'3';
    empty_v3[4] = 3;
    empty_v3[6] = 3;
    empty_v3.extend_from_slice(&[0, 0]);
    let len = (empty_v3.len() - 16) as u32;
    empty_v3[8..12].copy_from_slice(&len.to_le_bytes());
    let crc = crc32(&empty_v3[16..]);
    empty_v3[12..16].copy_from_slice(&crc.to_le_bytes());
    assert!(Package::from_bytes(&empty_v3).is_ok());
}

#[test]
fn legacy_snapshots_include_empty_serial_fields_without_uart_metadata() {
    let mut runtime = mounted(&fixture());
    assert!(success(&mut runtime, "snapshot").contains("\"serial\":[],\"serialTx\":[]"));
    let mut package = serial_package();
    package.hardware.as_mut().unwrap().uarts.clear();
    assert!(!Package::from_bytes(&encode(&package))
        .unwrap()
        .description_json()
        .contains("uarts"));
    let mut runtime = mounted(&package);
    assert!(success(&mut runtime, "snapshot").contains("\"serial\":[],\"serialTx\":[]"));
    assert!(error(&mut runtime, "serial 1 00").contains("declared UART"));
}

#[test]
fn typed_serial_bytes_match_the_hex_command() {
    use crate::host_view::HostInput;
    let mut text = mounted(&serial_package());
    let mut typed = mounted(&serial_package());
    let compare = |text: &mut Runtime, typed: &mut Runtime, command: &str, bytes: &[u8]| {
        let expected = text.command_without_snapshot(command).map(|_| ());
        let actual = typed.host_input(HostInput::Serial { port: 1, bytes });
        assert_eq!(expected, actual, "{command}");
        assert_eq!(text.native.serial[0].rx, typed.native.serial[0].rx, "{command}");
    };
    compare(&mut text, &mut typed, "serial 1 010203", &[1, 2, 3]);
    let chunk = format!("serial 1 {}", "a5".repeat(256));
    for _ in 0..15 {
        compare(&mut text, &mut typed, &chunk, &[0xa5; 256]);
    }
    // The whole chunk is checked against the FIFO before it changes.
    compare(&mut text, &mut typed, &chunk, &[0xa5; 256]);
    assert!(typed
        .host_input(HostInput::Serial { port: 1, bytes: &[0; 257] })
        .unwrap_err()
        .contains("1..256 bytes"));
    assert!(typed
        .host_input(HostInput::Serial { port: 1, bytes: &[] })
        .unwrap_err()
        .contains("1..256 bytes"));
    assert_eq!(
        typed.host_input(HostInput::Serial { port: 2, bytes: &[0] }),
        text.command_without_snapshot("serial 2 00").map(|_| ())
    );
    assert!(!typed.faulted, "rejected input does not fault the application");
}
