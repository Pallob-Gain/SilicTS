// SilicTS fixed-image loader regressions. Project license not yet selected.
use super::tests::encode;
use super::*;

fn freeze(bytes: Vec<u8>) -> &'static [u8] {
    Box::leak(bytes.into_boxed_slice())
}

fn fixed(bytes: &'static [u8]) -> Result<Package> {
    // SAFETY: each positive fixture is checked before this helper is called. The
    // immutable test allocation lives for the process and has no native imports.
    unsafe {
        Package::from_fixed_aot_bytes_with_registries(bytes, bytes.len(), crc32(bytes), &[], &[])
    }
}

fn policy_package(available: bool) -> Vec<u8> {
    let mut package = tests_v3::serial_package();
    package.callables = Some(vec![None; package.functions.len()]);
    let hardware = package.hardware.as_mut().unwrap();
    hardware.target = "fixed-test-board".into();
    hardware.chip = "esp32s3".into();
    hardware.uarts.clear();
    hardware.gpios.push(hardware::Gpio {
        pin: 7,
        direction: 1,
        initial: false,
        pull: 0,
    });
    let mut bytes = encode(&package);
    assert_eq!(&bytes[..4], b"UVM9");
    bytes.extend_from_slice(&(package.functions.len() as u16).to_le_bytes());
    for _ in &package.functions {
        bytes.extend_from_slice(&[0, 0]);
    }
    bytes.extend_from_slice(&[0; 4]); // peripherals and interrupts
    bytes.extend_from_slice(&(package.functions.len() as u16).to_le_bytes());
    for _ in &package.functions {
        bytes.extend_from_slice(&[0, 255]);
    }
    bytes.extend_from_slice(&[0; 2]); // resources
    bytes.extend_from_slice(&[0, 0]); // touch and display orientation
    bytes.extend_from_slice(&[0; 2]); // native widgets
    bytes.push(0); // touch calibration
    bytes.extend_from_slice(&[0; 2]); // drives
    bytes.push(1); // policy schema
    bytes.extend_from_slice(&64u32.to_le_bytes());
    bytes.extend_from_slice("a".repeat(64).as_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes()); // one pin
    bytes.push(7);
    bytes.extend_from_slice(&3u16.to_le_bytes()); // input + output
    bytes.push(u8::from(available));
    bytes.extend_from_slice(&[2, 2, 3, 2, 0, 1, 3, 0, 1, 2]); // controller sets
    bytes.push(1);
    bytes.extend_from_slice(&240u16.to_le_bytes());
    bytes.extend_from_slice(&[16, 0]); // flash MiB and no console UART
    bytes.extend_from_slice(&65535u16.to_le_bytes()); // no backlight
    bytes.extend_from_slice(&[0, 4, 4, 2, 4, 0]); // ADC pins, capacities, drivers
    bytes[..4].copy_from_slice(b"UVMQ");
    bytes[4..6].copy_from_slice(&26u16.to_le_bytes());
    bytes[6..8].copy_from_slice(&26u16.to_le_bytes());
    repair(&mut bytes);
    bytes
}

fn repair(bytes: &mut [u8]) {
    let length = (bytes.len() - 16) as u32;
    let checksum = crc32(&bytes[16..]);
    bytes[8..12].copy_from_slice(&length.to_le_bytes());
    bytes[12..16].copy_from_slice(&checksum.to_le_bytes());
}

#[test]
fn fixed_aot_matches_checked_metadata_for_legacy_and_frozen_policy_packages() {
    for bytes in [
        encode(&tests::fixture()),
        encode(&tests_v3::serial_package()),
        policy_package(true),
    ] {
        let checked = Package::from_bytes(&bytes).unwrap();
        let package = fixed(freeze(bytes)).unwrap();
        assert_eq!(package.description_json(), checked.description_json());
        assert_eq!(package.aot_ir().fingerprint, checked.aot_ir().fingerprint);
    }
}

#[test]
fn fixed_aot_retains_lazy_asset_reads_and_runtime_reset_behavior() {
    let bytes = freeze(encode(&tests_v5::images()));
    Package::from_bytes(bytes).unwrap();
    let package = fixed(bytes).unwrap();
    assert!(package.assets.items[0].data.is_empty());
    assert!(package.assets.package_source.is_some());
    assert_eq!(package.read_asset(0).unwrap(), vec![0, 255, 128, 64]);
    assert!(package.assets.items[0].data.is_empty());
    let mut fixed = Runtime::new(package, 100).unwrap();
    let mut checked = Runtime::new(
        Package::from_reader(std::io::Cursor::new(bytes)).unwrap(),
        100,
    )
    .unwrap();
    for command in ["snapshot", "click 2", "reset", "dispose", "reset"] {
        assert_eq!(fixed.command(command), checked.command(command));
    }
}

#[test]
fn fixed_aot_checks_full_byte_identity_before_parsing() {
    let original = policy_package(true);
    Package::from_bytes(&original).unwrap();
    let length = original.len();
    let checksum = crc32(&original);
    let bytes = freeze(original.clone());
    // SAFETY: immutable checked bytes; deliberately incorrect expected identity
    // must be rejected before the specialized decoder is entered.
    for (length, checksum) in [(length + 1, checksum), (length, checksum ^ 1)] {
        assert!(unsafe {
            Package::from_fixed_aot_bytes_with_registries(bytes, length, checksum, &[], &[])
        }
        .unwrap_err()
        .contains("identity mismatch"));
    }
    // A separately well-formed package with repaired self-checksum is still not
    // the host-validated image selected by the generated registration.
    let mut other = original;
    let at = other
        .windows(16)
        .position(|window| window == b"fixed-test-board")
        .unwrap();
    other[at] = b'm';
    repair(&mut other);
    Package::from_bytes(&other).unwrap();
    assert!(unsafe {
        Package::from_fixed_aot_bytes_with_registries(freeze(other), length, checksum, &[], &[])
    }
    .unwrap_err()
    .contains("identity mismatch"));
}

#[test]
fn fixed_aot_skips_only_hardware_policy_while_safe_loaders_keep_it() {
    for mut bytes in [encode(&tests_v3::serial_package()), policy_package(false)] {
        if &bytes[..4] == b"UVM3" {
            let at = bytes
                .windows(7)
                .position(|window| window == b"desktop")
                .unwrap();
            bytes[at..at + 7].copy_from_slice(b"unknown");
            repair(&mut bytes);
        }
        assert!(Package::from_bytes(&bytes).is_err());
        assert!(Package::from_reader(std::io::Cursor::new(bytes.clone())).is_err());
        // Internal specialization test only: intentionally do not use the unsafe
        // public fixed-image entry point or mount invalid hardware fixtures.
        assert!(
            Package::from_source::<false>(&mut std::io::Cursor::new(bytes), true, &[], &[]).is_ok()
        );
    }
}

#[test]
fn fixed_aot_decoder_preserves_bounds_checksums_and_instruction_verification() {
    let valid = policy_package(true);
    let mut corrupt = valid.clone();
    *corrupt.last_mut().unwrap() ^= 1;
    let mut bad_code = tests_v3::serial_package();
    bad_code.functions[0].code[0].opcode = 255;
    for bytes in [
        valid[..valid.len() - 1].to_vec(),
        corrupt,
        encode(&bad_code),
    ] {
        assert!(
            Package::from_source::<false>(&mut std::io::Cursor::new(bytes), true, &[], &[])
                .is_err()
        );
    }
}
