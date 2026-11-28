// uVM native serial data events. Project license not yet selected.
use super::tests::{encode, function, instruction};
use super::tests_v3::serial_package;
use super::*;

fn data_package() -> Package {
    let mut package = serial_package();
    package.on_data = Some(vec![Some(1)]);
    package.functions.push(function(
        vec![
            instruction(29, 0, 0, 0),
            instruction(22, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    ));
    package
}

fn mount(package: &Package) -> Runtime {
    Runtime::new(
        Package::from_bytes(&encode(package)).unwrap(),
        // Some callback fixtures deliberately loop forever to exercise cleanup.
        100_000,
    )
    .unwrap()
}

fn repair(bytes: &mut [u8]) {
    let length = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&length.to_le_bytes());
    let checksum = crc32(&bytes[16..]);
    bytes[12..16].copy_from_slice(&checksum.to_le_bytes());
}

#[test]
fn on_data_echo_preserves_every_byte_without_a_fifo_copy() {
    let package = Package::from_bytes(&encode(&data_package())).unwrap();
    assert!(package
        .description_json()
        .contains("\"onReadable\":null,\"onData\":1"));
    let mut runtime = Runtime::new(package, DEFAULT_BUDGET).unwrap();
    let hex: String = (0..=255).map(|byte| format!("{byte:02x}")).collect();
    let reply = runtime.command(&format!("serial 1 {hex}")).unwrap();
    assert!(!runtime.is_faulted(), "{reply}");
    assert!(reply.contains(&format!("\"data\":\"{hex}\"")));
    assert!(runtime.native.serial[0].rx.is_empty());
    assert!(runtime.native.serial_data.is_none());
    runtime.command("serial 1 ff00").unwrap();
    assert_eq!(runtime.native.serial[0].tx, [255, 0]);
    runtime.command("snapshot").unwrap();
    assert!(runtime.native.serial[0].tx.is_empty());
    runtime.command("reset").unwrap();
    assert!(runtime.native.serial[0].rx.is_empty());
    assert!(runtime.native.serial_data.is_none());
    runtime.command("dispose").unwrap();
    assert!(runtime.native.serial.is_empty());
    assert!(runtime.native.serial_data.is_none());
}

#[test]
fn buffer_length_index_text_identity_and_catch_preserve_binary_values() {
    let mut package = data_package();
    package.functions[1] = function(
        vec![
            instruction(29, 0, 0, 0),
            instruction(30, 1, 0, 0),
            instruction(18, 1, 0, 0),
            instruction(0, 2, 3, 0),
            instruction(31, 1, 0, 2),
            instruction(18, 1, 0, 0),
            instruction(32, 1, 0, 1),
            instruction(18, 1, 0, 0),
            instruction(32, 1, 0, 0),
            instruction(18, 1, 0, 0),
            instruction(3, 3, 0, 0),
            instruction(9, 1, 0, 3),
            instruction(18, 1, 0, 0),
            instruction(21, 1, 0, 0),
            instruction(18, 1, 0, 0),
            instruction(27, 0, 0, 0),
            instruction(9, 1, 0, 4),
            instruction(18, 1, 0, 0),
            instruction(18, 4, 0, 0),
            instruction(22, 4, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        5,
    );
    package.functions[1].handlers.push(Handler {
        start: 15,
        end: 16,
        catch_pc: 16,
        register: 4,
    });
    let mut runtime = mount(&package);
    runtime.command("serial 1 4100ffc3").unwrap();
    assert!(!runtime.is_faulted());
    assert_eq!(
        runtime.native.logs,
        [
            "4",
            "65",
            "4100ffc3",
            "A\0\u{fffd}\u{fffd}",
            "true",
            "null",
            "true",
            "<Buffer 41 00 ff c3>"
        ]
    );
    assert_eq!(runtime.native.serial[0].tx, [0x41, 0, 0xff, 0xc3]);
    assert!(runtime.native.serial_data.is_none());
    let left = Value::Buffer(Rc::from([1_u8, 2]));
    let alias = left.clone();
    let other = Value::Buffer(Rc::from([1_u8, 2]));
    assert_eq!(left, alias);
    assert_ne!(left, other);
}

#[test]
fn data_and_legacy_uart_modes_are_independent_and_invalid_input_is_atomic() {
    let mut package = data_package();
    let mut other = package.hardware.as_ref().unwrap().uarts[0].clone();
    other.port = 2;
    other.tx = 4;
    other.rx = 5;
    package.hardware.as_mut().unwrap().uarts.push(other);
    package.on_data.as_mut().unwrap().push(None);
    let mut runtime = mount(&package);
    for _ in 0..16 {
        runtime
            .command(&format!("serial 2 {}", "f0".repeat(256)))
            .unwrap();
    }
    assert_eq!(runtime.native.serial[1].rx.len(), MAX_SERIAL_RX_BYTES);
    for text in [
        "serial 1",
        "serial 1 0",
        "serial 1 gg",
        "serial 1 00ffgg",
        "serial 0 00",
    ] {
        assert!(runtime
            .command(text)
            .unwrap()
            .contains("\"type\":\"error\""));
        assert_eq!(runtime.metrics.instructions, 0);
        assert!(runtime.native.serial[0].rx.is_empty());
        assert!(runtime.native.serial_data.is_none());
    }
    assert!(runtime
        .command(&format!("serial 1 {}", "00".repeat(257)))
        .unwrap()
        .contains("\"type\":\"error\""));
    assert!(runtime.command("serial 2 ff").unwrap().contains("RX FIFO"));
    assert_eq!(runtime.native.serial[1].rx.len(), MAX_SERIAL_RX_BYTES);
    runtime.command("serial 1 00ff").unwrap();
    assert_eq!(runtime.native.serial[0].tx, [0, 255]);
    assert_eq!(runtime.native.serial[1].rx.len(), MAX_SERIAL_RX_BYTES);
    assert!(runtime.native.serial_data.is_none());
}

#[test]
fn buffer_index_traps_are_fatal_and_release_event_context() {
    for index in [-1.0, 0.5, 2.0, 1000000.0] {
        let mut package = data_package();
        package.constants.push(Value::Number(index));
        package.functions[1] = function(
            vec![
                instruction(29, 0, 0, 0),
                instruction(22, 0, 0, 0),
                instruction(0, 1, 8, 0),
                instruction(31, 2, 0, 1),
                instruction(16, 0, 0, 0),
                instruction(18, 3, 0, 0),
                instruction(16, 3, 0, 0),
            ],
            4,
        );
        package.functions[1].handlers.push(Handler {
            start: 1,
            end: 4,
            catch_pc: 5,
            register: 3,
        });
        let mut runtime = mount(&package);
        runtime.command("serial 1 00ff").unwrap();
        assert!(runtime.is_faulted());
        assert!(runtime
            .failure
            .as_ref()
            .unwrap()
            .message
            .contains("index must"));
        assert_eq!(runtime.failure.as_ref().unwrap().kind, "runtime");
        assert!(runtime.native.serial.is_empty());
        assert!(runtime.native.serial_data.is_none());
        assert!(
            runtime.native.logs.is_empty(),
            "Fatal index trap was caught"
        );
        runtime.command("reset").unwrap();
        assert!(!runtime.is_faulted());
        assert!(runtime.native.serial_data.is_none());
    }
    // Nonfinite indices cannot be encoded as constants, but can be calculated.
    for numerator in [3, 5] {
        let mut package = data_package();
        package.functions[1] = function(
            vec![
                instruction(29, 0, 0, 0),
                instruction(0, 1, numerator, 0),
                instruction(0, 2, 3, 0),
                instruction(7, 1, 1, 2),
                instruction(31, 3, 0, 1),
                instruction(16, 0, 0, 0),
            ],
            4,
        );
        let mut runtime = mount(&package);
        runtime.command("serial 1 00").unwrap();
        assert!(runtime
            .failure
            .as_ref()
            .unwrap()
            .message
            .contains("index must"));
        assert!(runtime.native.serial_data.is_none());
    }
}

#[test]
fn on_data_failures_clear_context_tx_and_resources_with_diagnostics() {
    for callback in [
        vec![
            instruction(29, 0, 0, 0),
            instruction(22, 0, 0, 0),
            instruction(27, 0, 0, 0),
        ],
        vec![
            instruction(29, 0, 0, 0),
            instruction(22, 0, 0, 0),
            instruction(14, 0, 0, 2),
        ],
        vec![
            instruction(29, 0, 0, 0),
            instruction(22, 0, 0, 0),
            instruction(14, 0, 0, 1),
        ],
    ] {
        let mut package = data_package();
        package.functions[1] = function(callback, 1);
        let mut runtime = mount(&package);
        runtime
            .command(&format!("serial 1 {}", "ff".repeat(256)))
            .unwrap();
        assert!(runtime.is_faulted());
        assert!(runtime.native.serial.is_empty());
        assert!(runtime.native.serial_data.is_none());
        assert_eq!(runtime.native.serial_tx_bytes, 0);
        let failure = runtime.failure.as_ref().unwrap();
        assert_eq!(failure.phase, "serial");
        assert!(
            failure.message.starts_with("<Buffer")
                || failure.message.contains("budget")
                || failure.message.contains("TX limit")
        );
        runtime.command("reset").unwrap();
        assert!(!runtime.is_faulted());
    }
}

#[test]
fn buffers_are_not_state_values_and_wrong_operand_types_trap() {
    let mut package = data_package();
    package.states.push(State {
        name: "count".into(),
        initial: Value::Number(0.0),
    });
    package.functions[1] = function(
        vec![
            instruction(29, 0, 0, 0),
            instruction(2, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = mount(&package);
    runtime.command("serial 1 ff").unwrap();
    assert!(runtime
        .failure
        .as_ref()
        .unwrap()
        .message
        .contains("cannot be stored in state"));
    for opcode in [30, 31, 32] {
        let mut package = data_package();
        package.functions[1] = function(
            vec![
                instruction(0, 0, 3, 0),
                instruction(opcode, 1, 0, 0),
                instruction(16, 1, 0, 0),
            ],
            2,
        );
        let mut runtime = mount(&package);
        runtime.command("serial 1 ff").unwrap();
        assert!(runtime
            .failure
            .as_ref()
            .unwrap()
            .message
            .contains("requires a serial buffer"));
        assert!(runtime.native.serial_data.is_none());
    }
}

#[test]
fn on_data_metadata_rejects_duplicates_mixed_callbacks_and_invalid_references() {
    let valid = encode(&data_package());
    for (resource, function) in [(1, 1), (0, 2), (0, 65535)] {
        let mut bytes = valid.clone();
        let len = bytes.len();
        bytes[len - 4..len - 2].copy_from_slice(&(resource as u16).to_le_bytes());
        bytes[len - 2..].copy_from_slice(&(function as u16).to_le_bytes());
        repair(&mut bytes);
        assert!(Package::from_bytes(&bytes).is_err());
    }
    let mut duplicate = valid.clone();
    let len = duplicate.len();
    duplicate[len - 6..len - 4].copy_from_slice(&2_u16.to_le_bytes());
    duplicate.extend_from_slice(&[0, 0, 1, 0]);
    repair(&mut duplicate);
    assert!(Package::from_bytes(&duplicate)
        .unwrap_err()
        .contains("duplicate"));
    let mut mixed = data_package();
    mixed.hardware.as_mut().unwrap().uarts[0].on_readable = Some(1);
    assert!(Package::from_bytes(&encode(&mixed))
        .unwrap_err()
        .contains("mixed"));
    let mut excessive = valid;
    let len = excessive.len();
    excessive[len - 6..len - 4].copy_from_slice(&4_u16.to_le_bytes());
    repair(&mut excessive);
    assert!(Package::from_bytes(&excessive)
        .unwrap_err()
        .contains("too many"));
}

#[test]
fn event_data_cannot_be_loaded_or_shared_in_unrelated_functions() {
    let mut package = data_package();
    package.startup = Some(1);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("cannot be shared"));
    let mut package = data_package();
    package.functions[0] = function(vec![instruction(29, 0, 0, 0), instruction(16, 0, 0, 0)], 1);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("only valid"));
    let mut package = data_package();
    let mut other = package.hardware.as_ref().unwrap().uarts[0].clone();
    other.port = 2;
    other.tx = 4;
    other.rx = 5;
    other.on_readable = Some(1);
    package.hardware.as_mut().unwrap().uarts.push(other);
    package.on_data.as_mut().unwrap().push(None);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("cannot be shared"));
    assert!(verify_binding(&function(
        vec![instruction(29, 0, 0, 0), instruction(16, 0, 0, 0)],
        1
    ))
    .is_err());
}

#[test]
fn new_opcodes_validate_versions_operands_and_definite_initialization() {
    let hardware = serial_package().hardware;
    for opcode in [29, 30, 31, 32] {
        let code = function(
            vec![
                instruction(0, 0, 3, 0),
                instruction(opcode, 0, 0, 0),
                instruction(16, 0, 0, 0),
            ],
            1,
        );
        for version in 1..7 {
            assert!(
                verify_function_with_hardware(&code, 8, 0, hardware.as_ref(), version).is_err()
            );
        }
        assert!(verify_function_with_hardware(&code, 8, 0, hardware.as_ref(), 7).is_ok());
    }
    for invalid in [
        instruction(29, 1, 0, 0),
        instruction(29, 0, 1, 0),
        instruction(29, 0, 0, 1),
        instruction(30, 0, 1, 0),
        instruction(30, 0, 0, 1),
        instruction(31, 0, 0, 1),
        instruction(32, 0, 0, 2),
        instruction(32, 0, 1, 0),
    ] {
        let code = function(
            vec![instruction(0, 0, 3, 0), instruction(16, 0, 0, 0), invalid],
            1,
        );
        assert!(
            verify_function_with_hardware(&code, 8, 0, hardware.as_ref(), 7).is_err(),
            "{invalid:?}"
        );
    }
    for opcode in [30, 31, 32] {
        let code = function(
            vec![instruction(opcode, 0, 0, 0), instruction(16, 0, 0, 0)],
            1,
        );
        assert!(
            verify_function_with_hardware(&code, 8, 0, hardware.as_ref(), 7)
                .unwrap_err()
                .contains("uninitialized")
        );
    }
}

#[test]
fn v7_truncation_mutation_and_version_downgrades_never_panic() {
    let valid = encode(&data_package());
    for end in 0..valid.len() {
        assert!(Package::from_bytes(&valid[..end]).is_err());
        if end >= 16 {
            let mut bytes = valid[..end].to_vec();
            repair(&mut bytes);
            assert!(Package::from_bytes(&bytes).is_err());
        }
    }
    for index in 16..valid.len() {
        let mut bytes = valid.clone();
        bytes[index] ^= 0xff;
        repair(&mut bytes);
        assert!(std::panic::catch_unwind(|| Package::from_bytes(&bytes)).is_ok());
    }
    let mut downgraded = valid[..valid.len() - 6].to_vec();
    downgraded[..8].copy_from_slice(b"UVM6\x06\0\x06\0");
    repair(&mut downgraded);
    assert!(Package::from_bytes(&downgraded).is_err());
    assert!(!Package::from_bytes(&encode(&serial_package()))
        .unwrap()
        .description_json()
        .contains("onData"));
    let mut no_handler = serial_package();
    no_handler.on_data = Some(vec![None]);
    assert!(Package::from_bytes(&encode(&no_handler))
        .unwrap()
        .description_json()
        .contains("\"onData\":null"));
}
