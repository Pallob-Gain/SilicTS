// SilicTS UVM13 contract validation, independent of the TypeScript encoder.
// Project license not selected.
use super::tests::{encode, function, instruction};
use super::tests_v3::serial_package;
use super::*;

fn window(base: usize, count: usize) -> usize {
    base | (count << 16)
}
fn repair(bytes: &mut [u8]) {
    let length = (bytes.len() - 16) as u32;
    bytes[8..12].copy_from_slice(&length.to_le_bytes());
    let checksum = crc32(&bytes[16..]);
    bytes[12..16].copy_from_slice(&checksum.to_le_bytes());
}
fn encoded(package: &Package) -> Vec<u8> {
    let mut bytes = encode(package);
    bytes[..4].copy_from_slice(b"UVMD");
    bytes[4..6].copy_from_slice(&13u16.to_le_bytes());
    bytes[6..8].copy_from_slice(&13u16.to_le_bytes());
    bytes.extend_from_slice(&(package.functions.len() as u16).to_le_bytes());
    for f in &package.functions {
        bytes.push(f.captures as u8);
        bytes.push(u8::from(f.is_async));
    }
    bytes.extend_from_slice(&[0, 0, 0, 0]); // Empty UVM12 peripheral/interrupt tables.
    bytes.extend_from_slice(&(package.functions.len() as u16).to_le_bytes());
    for f in &package.functions {
        bytes.push(u8::from(f.receives_this));
        bytes.push(f.rest_index.unwrap_or(255) as u8);
    }
    repair(&mut bytes);
    bytes
}
fn fixture() -> Package {
    let mut p = serial_package();
    p.constants.push(Value::Undefined); //8
    p.constants.push(Value::String("length".into())); //9
    p.functions = vec![function(
        vec![
            instruction(0, 0, 8, 0),
            instruction(18, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    )];
    p.functions[0].modern_values = true;
    p.callables = Some(vec![None]);
    p
}
#[test]
fn undefined_metadata_and_old_version_rejection() {
    let p = fixture();
    let bytes = encoded(&p);
    let parsed = Package::from_bytes(&bytes).unwrap();
    assert!(matches!(parsed.constants[8], Value::Undefined));
    let runtime = Runtime::new(parsed, 1000).unwrap();
    assert_eq!(runtime.native.logs, vec!["undefined"]);
    assert!(Package::from_bytes(&encode(&p))
        .unwrap_err()
        .contains("constant tag"));
    let mut invalid = bytes.clone();
    let end = invalid.len();
    invalid[end - 2] = 2;
    repair(&mut invalid);
    assert!(Package::from_bytes(&invalid).unwrap_err().contains("flags"));
    let mut invalid = bytes.clone();
    invalid[end - 1] = 0;
    repair(&mut invalid);
    assert!(Package::from_bytes(&invalid)
        .unwrap_err()
        .contains("rest parameter"));
    for end in 0..bytes.len() {
        assert!(
            std::panic::catch_unwind(|| Package::from_bytes(&bytes[..end]))
                .is_ok_and(|v| v.is_err())
        );
    }
}
#[test]
fn method_receiver_and_rest_arrays_are_normalized_before_execution() {
    let mut p = fixture();
    p.functions = vec![
        function(
            vec![
                instruction(36, 0, 1, 0),
                instruction(0, 1, 5, 0),
                instruction(0, 2, 5, 0),
                instruction(0, 3, 5, 0),
                instruction(57, 4, 0, window(1, 3)),
                instruction(18, 4, 0, 0),
                instruction(16, 4, 0, 0),
            ],
            5,
        ),
        function(
            vec![
                instruction(0, 3, 9, 0),
                instruction(3, 4, 2, 0),
                instruction(3, 5, 3, 0),
                instruction(55, 6, 1, window(4, 2)),
                instruction(4, 7, 0, 1),
                instruction(4, 7, 7, 6),
                instruction(16, 7, 0, 0),
            ],
            8,
        ),
    ];
    p.functions[1].receives_this = true;
    p.functions[1].rest_index = Some(2);
    p.callables = Some(vec![None, Some(3)]);
    let parsed = Package::from_bytes(&encoded(&p)).unwrap();
    assert_eq!(parsed.functions[1].rest_index, Some(2));
    let runtime = Runtime::new(parsed, 1000).unwrap();
    assert!(!runtime.faulted);
    assert_eq!(runtime.native.logs, vec!["3"]);
}
#[test]
fn value_operations_validate_arity_windows_versions_and_purity() {
    let mut p = fixture();
    p.functions[0] = function(
        vec![
            instruction(0, 0, 5, 0),
            instruction(55, 1, 40, window(0, 1)),
            instruction(18, 1, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        2,
    );
    assert!(Package::from_bytes(&encoded(&p)).is_ok());
    for (operation, args) in [
        (999, window(0, 1)),
        (40, window(0, 2)),
        (40, window(2, 1)),
        (5, window(0, 33)),
    ] {
        let mut p = fixture();
        p.functions[0] = function(
            vec![
                instruction(0, 0, 5, 0),
                instruction(55, 1, operation, args),
                instruction(16, 1, 0, 0),
            ],
            2,
        );
        assert!(Package::from_bytes(&encoded(&p))
            .unwrap_err()
            .contains("instruction"));
    }
    let pure = function(
        vec![
            instruction(0, 0, 5, 0),
            instruction(55, 1, 40, window(0, 1)),
            instruction(16, 1, 0, 0),
        ],
        2,
    );
    assert!(verify_binding(&pure).is_ok());
    let impure = function(vec![instruction(55, 0, 5, 0), instruction(16, 0, 0, 0)], 1);
    assert!(verify_binding(&impure).is_err());
}
#[test]
fn invocation_exception_edges_never_initialize_the_destination() {
    let mut p = fixture();
    p.functions[0] = function(
        vec![
            instruction(0, 0, 8, 0),
            instruction(57, 1, 0, window(0, 1)),
            instruction(16, 1, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        3,
    );
    p.functions[0].handlers.push(Handler {
        start: 1,
        end: 2,
        catch_pc: 3,
        register: 2,
    });
    assert!(Package::from_bytes(&encoded(&p))
        .unwrap_err()
        .contains("uninitialized"));
    p.functions[0].code[3].a = 2;
    assert!(Package::from_bytes(&encoded(&p)).is_ok());
}

#[test]
fn promise_operations_validate_suboperations_arity_and_initialized_arguments() {
    let mut p = fixture();
    p.functions[0] = function(
        vec![
            instruction(55, 0, 5, window(0, 0)),
            instruction(59, 1, 2, window(0, 1)),
            instruction(16, 1, 0, 0),
        ],
        2,
    );
    assert!(Package::from_bytes(&encoded(&p)).is_ok());
    assert!(verify_binding(&p.functions[0]).is_err());
    for (kind, args) in [
        (0, window(0, 1)),
        (1, window(0, 1)),
        (6, window(0, 1)),
        (2, window(1, 1)),
    ] {
        p.functions[0].code[1].b = kind;
        p.functions[0].code[1].c = args;
        assert!(Package::from_bytes(&encoded(&p)).is_err());
    }
}
