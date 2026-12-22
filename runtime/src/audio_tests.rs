// SilicTS frozen audio package regressions. Project license not selected.
use super::*;
use crate::tests_package::{repair, sections, Sections};
use crate::{native, Package};
fn application() -> Package {
    use crate::tests::{function, instruction};
    let mut package = crate::tests_v3::serial_package();
    package.functions = vec![function(
        vec![instruction(0, 0, 0, 0), instruction(16, 0, 0, 0)],
        1,
    )];
    package.callables = Some(vec![None]);
    package.native_imports = vec![native::Import::Async(&BINDINGS[0])];
    let hardware = package.hardware.as_mut().unwrap();
    hardware.target = "external-maker/audio-board".into();
    hardware.chip = "esp32s3".into();
    hardware.uarts.clear();
    hardware.audio = Some(test_config());
    let mut policy = crate::tests_package::board_policy(hardware);
    policy
        .pins
        .retain(|pin| [1, 4, 5, 6, 7, 8, 15, 16].contains(&pin.number));
    for pin in &mut policy.pins {
        pin.capabilities = 131;
        pin.available = true;
    }
    policy.spi_ports.clear();
    policy.i2c_ports = vec![0];
    policy.uart_ports.clear();
    policy.adc_pins.clear();
    policy.i2s_ports = vec![0];
    hardware.board_policy = Some(Box::new(policy));
    package
}
fn encoded() -> Sections {
    sections(&application())
}
#[test]
fn audio_package_is_identical_in_checked_indexed_and_fixed_native_loaders() {
    let bytes = encoded().bytes();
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
    let bytes = encoded().bytes();
    for length in encoded().offset("audio")..bytes.len() {
        let mut truncated = bytes[..length].to_vec();
        repair(&mut truncated);
        assert!(
            Package::from_bytes(&truncated).is_err(),
            "accepted audio truncation {length}"
        );
    }
    let mut invalid = encoded();
    invalid.section("audio")[0] = 2;
    assert!(Package::from_bytes(&invalid.bytes())
        .unwrap_err()
        .contains("presence"));
    let mut absent = encoded();
    *absent.section("audio") = vec![0];
    assert!(Package::from_bytes(&absent.bytes())
        .unwrap_err()
        .contains("metadata"));
    let mut overlap = application();
    overlap
        .hardware
        .as_mut()
        .unwrap()
        .audio
        .as_mut()
        .unwrap()
        .data_out = Some(7);
    assert!(Package::from_bytes(&crate::tests::encode(&overlap))
        .unwrap_err()
        .contains("multiple resources"));
}
