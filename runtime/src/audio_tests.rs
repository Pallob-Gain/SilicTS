// SilicTS frozen audio package regressions. Project license not selected.
use super::*;
use crate::{native, Package};
fn text(bytes: &mut Vec<u8>, value: &str) {
    bytes.extend_from_slice(&(value.len() as u32).to_le_bytes());
    bytes.extend_from_slice(value.as_bytes());
}
fn repair(bytes: &mut [u8]) {
    let length = (bytes.len() - 16) as u32;
    let checksum = crate::crc32(&bytes[16..]);
    bytes[8..12].copy_from_slice(&length.to_le_bytes());
    bytes[12..16].copy_from_slice(&checksum.to_le_bytes());
}
fn encoded() -> (Vec<u8>, usize) {
    use crate::tests::{encode, function, instruction};
    let mut package = crate::tests_v3::serial_package();
    package.widgets.clear();
    package.bindings.clear();
    package.events.clear();
    package.functions = vec![function(
        vec![instruction(0, 0, 0, 0), instruction(16, 0, 0, 0)],
        1,
    )];
    package.startup = Some(0);
    package.callables = Some(vec![None]);
    package.native_imports = vec![native::Import::Async(&BINDINGS[0])];
    let hardware = package.hardware.as_mut().unwrap();
    hardware.target = "external-maker/audio-board".into();
    hardware.chip = "esp32s3".into();
    hardware.uarts.clear();
    hardware.gpios.clear();
    let mut bytes = encode(&package);
    bytes.extend_from_slice(&[1, 0, 0, 0]); // captures/async
    bytes.extend_from_slice(&[0; 4]); // peripherals/interrupts
    bytes.extend_from_slice(&[1, 0, 0, 255]); // receiver/rest
    bytes.extend_from_slice(&[0; 2]); // resources
    bytes.extend_from_slice(&[0, 0]); // touch/display orientation
    bytes.extend_from_slice(&[0; 2]); // widgets
    bytes.push(0); // touch calibration
    bytes.extend_from_slice(&[0; 2]); // storage
    bytes.push(2); // policy version
    text(&mut bytes, &"a".repeat(64));
    let pins = [1, 4, 5, 6, 7, 8, 15, 16];
    bytes.extend_from_slice(&(pins.len() as u16).to_le_bytes());
    for pin in pins {
        bytes.push(pin);
        bytes.extend_from_slice(&131u16.to_le_bytes());
        bytes.push(1);
    }
    bytes.extend_from_slice(&[0, 1, 0, 0]); // SPI:none, I2C:0, UART:none
    bytes.push(1);
    bytes.extend_from_slice(&240u16.to_le_bytes());
    bytes.extend_from_slice(&[16, 0]); // flash / console
    bytes.extend_from_slice(&65535u16.to_le_bytes()); // backlight
    bytes.extend_from_slice(&[0, 4, 4, 2, 4, 1]); // ADC, capacities, one driver
    text(&mut bytes, "external-maker/audio");
    text(&mut bytes, "1.0.0");
    text(&mut bytes, &"b".repeat(64));
    bytes.extend_from_slice(&[2, 4, 0]); // audio I2S, no geometry
    bytes.extend_from_slice(&24u16.to_le_bytes());
    bytes.extend_from_slice(&400000u32.to_le_bytes());
    bytes.extend_from_slice(&[1, 0]); // one I2S port
    bytes.extend_from_slice(&[0; 2]); // absent fonts
    let audio_offset = bytes.len();
    bytes.push(1);
    text(&mut bytes, "external-maker/audio");
    bytes.extend_from_slice(&[0, 16, 15, 24]);
    bytes.extend_from_slice(&400000u32.to_le_bytes());
    bytes.push(0);
    bytes.extend_from_slice(&4u16.to_le_bytes());
    bytes.extend_from_slice(&[5, 7]);
    for value in [8u16, 6, 1] {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    bytes.extend_from_slice(&[0, 1, 1]);
    bytes[..4].copy_from_slice(b"UVMS");
    bytes[4..6].copy_from_slice(&28u16.to_le_bytes());
    bytes[6..8].copy_from_slice(&28u16.to_le_bytes());
    repair(&mut bytes);
    (bytes, audio_offset)
}
#[test]
fn audio_package_is_identical_in_checked_indexed_and_fixed_native_loaders() {
    let (bytes, _) = encoded();
    let checked = Package::from_bytes(&bytes).unwrap();
    assert_eq!(
        checked.hardware().unwrap().audio.as_ref().unwrap(),
        &test_config()
    );
    assert!(checked.font_descriptors().is_empty());
    let indexed = Package::from_reader(std::io::Cursor::new(bytes.clone())).unwrap();
    assert_eq!(checked.description_json(), indexed.description_json());
    let bytes: &'static [u8] = Box::leak(bytes.into_boxed_slice());
    // SAFETY: these immutable bytes have just passed the full checked parser.
    let fixed = unsafe {
        Package::from_fixed_aot_bytes_with_registries(
            bytes,
            bytes.len(),
            crate::crc32(bytes),
            &[],
            &[],
        )
    }
    .unwrap();
    assert_eq!(checked.description_json(), fixed.description_json());
    assert_eq!(checked.aot_ir().fingerprint, fixed.aot_ir().fingerprint);
}
#[test]
fn audio_package_rejects_truncation_forged_wiring_and_missing_selected_metadata() {
    let (bytes, offset) = encoded();
    for length in offset..bytes.len() {
        let mut truncated = bytes[..length].to_vec();
        repair(&mut truncated);
        assert!(
            Package::from_bytes(&truncated).is_err(),
            "accepted audio truncation {length}"
        );
    }
    let mut invalid = bytes.clone();
    invalid[offset] = 2;
    repair(&mut invalid);
    assert!(Package::from_bytes(&invalid)
        .unwrap_err()
        .contains("presence"));
    let mut absent = bytes[..offset].to_vec();
    absent.push(0);
    repair(&mut absent);
    assert!(Package::from_bytes(&absent)
        .unwrap_err()
        .contains("metadata"));
    let mut unsupported = bytes[..offset - 2].to_vec();
    unsupported[..4].copy_from_slice(b"UVMQ");
    unsupported[4..6].copy_from_slice(&26u16.to_le_bytes());
    unsupported[6..8].copy_from_slice(&26u16.to_le_bytes());
    repair(&mut unsupported);
    assert!(Package::from_bytes(&unsupported).is_err());
    let mut overlap = bytes.clone();
    let data_out = overlap.len() - 9;
    overlap[data_out..data_out + 2].copy_from_slice(&7u16.to_le_bytes());
    repair(&mut overlap);
    assert!(Package::from_bytes(&overlap)
        .unwrap_err()
        .contains("multiple resources"));
}
