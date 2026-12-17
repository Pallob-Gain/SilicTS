// uVM prototype. Project license has not yet been selected.
// These independently encoded packages test immutable image assets and bounds.
use super::assets::{Asset, ImageRef};
use super::hardware::{Connection, Display};
use super::tests::{encode, fixture, function, instruction};
use super::tests_v3::serial_package;
use super::*;

pub(super) fn images() -> Package {
    let mut package = fixture();
    package.functions.push(function(
        vec![instruction(0, 0, 3, 0), instruction(16, 0, 0, 0)],
        1,
    ));
    package.startup = Some(2);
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
    package.widgets.push(Widget {
        visible: None,
        progress: None,
        enabled: true,
        control: None,
        kind: 3,
        parent: Some(0),
        text: "".into(),
        style: "{}".into(),
        style_revision: 0,
    });
    package.events.push(None);
    package.assets.items.push(Asset {
        width: 1,
        height: 1,
        format: super::assets::PixelFormat::Rgba8,
        data: vec![0, 255, 128, 64],
    });
    package.assets.images = vec![None, None, None, Some(ImageRef { asset: 0, fit: 0 })];
    package
}

fn mounted(package: &Package) -> Runtime {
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

fn asset_offset(bytes: &[u8], package: &Package) -> usize {
    bytes.len()
        - 2
        - package
            .assets
            .items
            .iter()
            .map(|asset| 9 + asset.data.len())
            .sum::<usize>()
        - 2
        - package.assets.images.iter().flatten().count() * 5
}

#[test]
fn image_metadata_and_pixels_roundtrip_without_snapshot_pixel_payloads() {
    let package = images();
    let bytes = encode(&package);
    assert_eq!(&bytes[..8], b"UVM5\x05\x00\x05\x00");
    let parsed = Package::from_bytes(&bytes).unwrap();
    let metadata =
        "\"assets\":[{\"id\":0,\"kind\":\"rgba8\",\"width\":1,\"height\":1,\"byteLength\":4}]";
    assert!(parsed.description_json().contains(metadata));
    assert!(!parsed.description_json().contains("data"));
    let mut runtime = Runtime::new(parsed, 100).unwrap();
    let snapshot = runtime.snapshot_json().unwrap();
    assert!(snapshot.contains(metadata));
    assert!(snapshot.contains("\"kind\":\"Image\""));
    assert!(snapshot.contains("\"asset\":0,\"fit\":\"contain\""));
    assert!(!snapshot.contains("\"data\":"));
    assert_eq!(runtime.command("assets").unwrap(), "{\"type\":\"assets\",\"assets\":[{\"id\":0,\"kind\":\"rgba8\",\"width\":1,\"height\":1,\"byteLength\":4,\"data\":\"AP+AQA==\"}]}");
    let update = runtime.command("click 2").unwrap();
    assert!(update.contains("Count: 1"));
    assert!(update.contains(metadata));
    assert!(!update.contains("\"data\":"));
}

#[test]
fn reused_assets_and_all_fits_reference_one_immutable_pixel_buffer() {
    let mut package = images();
    for fit in 1..=2 {
        package.widgets.push(Widget {
            visible: None,
            progress: None,
            enabled: true,
            control: None,
            kind: 3,
            parent: Some(0),
            text: "".into(),
            style: "{}".into(),
            style_revision: 0,
        });
        package.events.push(None);
        package.assets.images.push(Some(ImageRef { asset: 0, fit }));
    }
    let mut runtime = mounted(&package);
    let original = runtime.package.assets.items[0].data.as_ptr();
    let snapshot = runtime.snapshot_json().unwrap();
    for fit in ["contain", "cover", "stretch"] {
        assert!(snapshot.contains(&format!("\"fit\":\"{fit}\"")));
    }
    assert_eq!(runtime.package.assets.items.len(), 1);
    for command in ["click 2", "reset", "dispose", "assets", "reset"] {
        runtime.command(command);
        assert_eq!(runtime.package.assets.items[0].data.as_ptr(), original);
    }
}

#[test]
fn asset_query_preserves_startup_outputs_metrics_and_fault_information() {
    let mut package = images();
    package.hardware.as_mut().unwrap().uarts = serial_package().hardware.unwrap().uarts;
    package.functions[2] = function(
        vec![
            instruction(0, 0, 6, 0),
            instruction(28, 0, 0, 0),
            instruction(22, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    let mut runtime = mounted(&package);
    let before = runtime.snapshot_json().unwrap();
    for _ in 0..3 {
        assert!(runtime
            .command(" assets\n")
            .unwrap()
            .starts_with("{\"type\":\"assets\""));
    }
    assert_eq!(runtime.snapshot_json().unwrap(), before);
    assert_eq!(runtime.native.logs, ["Count: "]);
    assert_eq!(runtime.native.log_levels, ["error"]);
    assert_eq!(runtime.native.serial[0].tx, b"Count: ");
    package.functions[1] = function(vec![instruction(0, 0, 6, 0), instruction(27, 0, 0, 0)], 1);
    let mut runtime = mounted(&package);
    let failure = runtime.command("click 2").unwrap();
    assert!(runtime.is_faulted());
    let pixels = runtime.command("assets").unwrap();
    assert!(pixels.contains("AP+AQA=="));
    assert_eq!(runtime.snapshot_json().unwrap(), failure);
    let disposed = runtime.command("dispose").unwrap();
    assert!(disposed.contains("\"assets\":[{"));
    assert_eq!(runtime.command("assets").unwrap(), pixels);
    assert_eq!(runtime.snapshot_json().unwrap(), disposed);
}

#[test]
fn assets_validate_format_dimensions_exact_length_and_reference_shape() {
    for (width, height, length) in [
        (0, 1, 4),
        (1, 0, 4),
        (1025, 1, 4100),
        (1, 1025, 4100),
        (1, 1, 0),
        (1, 1, 3),
        (1, 1, 5),
        (65535, 65535, 4),
    ] {
        let mut package = images();
        package.assets.items[0] = Asset {
            width,
            height,
            format: super::assets::PixelFormat::Rgba8,
            data: vec![0; length],
        };
        assert!(Package::from_bytes(&encode(&package)).is_err());
    }
    let package = images();
    let mut bytes = encode(&package);
    let offset = asset_offset(&bytes, &package);
    bytes[offset + 2] = 1;
    repair_header(&mut bytes);
    assert!(Package::from_bytes(&bytes)
        .unwrap_err()
        .contains("asset kind"));
    for image in [
        ImageRef { asset: 1, fit: 0 },
        ImageRef {
            asset: 65535,
            fit: 0,
        },
        ImageRef { asset: 0, fit: 3 },
    ] {
        let mut package = images();
        package.assets.images[3] = Some(image);
        assert!(Package::from_bytes(&encode(&package))
            .unwrap_err()
            .contains("image reference"));
    }
    let mut package = images();
    package.assets.images[3] = None;
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("exactly one"));
    let mut package = images();
    package.assets.images[2] = Some(ImageRef { asset: 0, fit: 0 });
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("image reference"));
    let package = images();
    let mut duplicate = encode(&package);
    let record = duplicate[duplicate.len() - 5..].to_vec();
    let count = duplicate.len() - 7;
    duplicate[count..count + 2].copy_from_slice(&2u16.to_le_bytes());
    duplicate.extend_from_slice(&record);
    repair_header(&mut duplicate);
    assert!(Package::from_bytes(&duplicate)
        .unwrap_err()
        .contains("duplicate image"));
    let mut invalid_widget = encode(&package);
    let len = invalid_widget.len();
    invalid_widget[len - 5..len - 3].copy_from_slice(&65535u16.to_le_bytes());
    repair_header(&mut invalid_widget);
    assert!(Package::from_bytes(&invalid_widget).is_err());
}

#[test]
fn images_cannot_have_text_bindings_click_handlers_or_children() {
    let mut package = images();
    package.widgets[3].text = "Count: ".into();
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("cannot contain text"));
    let mut package = images();
    package.bindings.push(Binding {
        property: Property::Text,
        widget: 3,
        function: 0,
    });
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("text binding"));
    let mut package = images();
    package.events[3] = Some(1);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("click event"));
    let mut package = images();
    package.widgets.push(Widget {
        visible: None,
        progress: None,
        enabled: true,
        control: None,
        kind: 1,
        parent: Some(3),
        text: "".into(),
        style: "{}".into(),
        style_revision: 0,
    });
    package.events.push(None);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("earlier View"));
}

#[test]
fn image_kinds_are_rejected_in_old_versions_and_legacy_metadata_is_empty() {
    let package = images();
    let bytes = encode(&package);
    let offset = asset_offset(&bytes, &package);
    for version in 2u8..=4 {
        let mut older = bytes[..offset].to_vec();
        if version < 4 {
            older.truncate(older.len() - 2);
        } // handlers
        if version < 3 {
            older.truncate(older.len() - 2);
        } // UARTs
        older[3] = b'0' + version;
        older[4] = version;
        older[6] = version;
        repair_header(&mut older);
        assert!(Package::from_bytes(&older)
            .unwrap_err()
            .contains("widget kind"));
    }
    let mut legacy = mounted(&fixture());
    assert!(legacy.snapshot_json().unwrap().contains("\"assets\":[]"));
    assert!(legacy.package.description_json().contains("\"assets\":[]"));
    assert_eq!(
        legacy.command("assets").unwrap(),
        "{\"type\":\"assets\",\"assets\":[]}"
    );
}

#[test]
fn asset_count_and_pixel_budget_are_independent_of_executable_budget() {
    let mut package = images();
    package.assets.items = (0..128)
        .map(|_| Asset {
            width: 1,
            height: 1,
            format: super::assets::PixelFormat::Rgba8,
            data: vec![0; 4],
        })
        .collect();
    assert!(Package::from_bytes(&encode(&package)).is_ok());
    package.assets.items.push(Asset {
        width: 1,
        height: 1,
        format: super::assets::PixelFormat::Rgba8,
        data: vec![0; 4],
    });
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("too many assets"));
    package.assets.items = vec![Asset {
        width: 1024,
        height: 1024,
        format: super::assets::PixelFormat::Rgba8,
        data: vec![123; MAX_ASSET_BYTES],
    }];
    let bytes = encode(&package);
    assert!(bytes.len() > MAX_EXECUTABLE_BYTES && bytes.len() < MAX_PACKAGE_BYTES);
    let mut runtime = Runtime::new(Package::from_bytes(&bytes).unwrap(), DEFAULT_BUDGET).unwrap();
    assert_eq!(runtime.package.assets.items[0].data.len(), MAX_ASSET_BYTES);
    let snapshot = runtime.snapshot_json().unwrap();
    assert!(snapshot.len() < 2000); // Pixels are absent even for a maximum-size image.
    assert!(runtime.command("click 2").unwrap().len() < 2000);
    package.assets.items.push(Asset {
        width: 1,
        height: 1,
        format: super::assets::PixelFormat::Rgba8,
        data: vec![0; 4],
    });
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("assets exceed 4 MiB"));
}

#[test]
fn current_package_limits_count_the_header_and_bound_the_executable_prefix() {
    // The last constant ends exactly at the prefix limit. The following
    // state table is deliberately missing, so the next read hits EOF.
    let mut bytes = Vec::from(PACKAGE_MAGIC);
    let version = (LATEST_PACKAGE_VERSION as u16).to_le_bytes();
    bytes.extend_from_slice(&version);
    bytes.extend_from_slice(&version);
    bytes.resize(16, 0);
    let count = MAX_EXECUTABLE_BYTES.div_ceil(MAX_STRING_BYTES);
    bytes.extend_from_slice(&(count as u16).to_le_bytes());
    for _ in 1..count {
        bytes.push(3);
        bytes.extend_from_slice(&(MAX_STRING_BYTES as u32).to_le_bytes());
        bytes.resize(bytes.len() + MAX_STRING_BYTES, b'x');
    }
    bytes.push(3);
    let last = bytes.len();
    for (size, expected) in [
        (MAX_EXECUTABLE_BYTES, "truncated package"),
        (MAX_EXECUTABLE_BYTES + 1, "executable prefix exceeds 1 MiB"),
    ] {
        let len = size - last - 4;
        assert!(len <= MAX_STRING_BYTES);
        bytes.truncate(last);
        bytes.extend_from_slice(&(len as u32).to_le_bytes());
        bytes.resize(size, b'x');
        repair_header(&mut bytes);
        assert!(Package::from_bytes(&bytes).unwrap_err().contains(expected));
    }

    bytes.resize(MAX_PACKAGE_BYTES + 1, 0);
    assert!(Package::from_bytes(&bytes).unwrap_err().contains("8 MiB"));
}

#[test]
fn truncated_and_rechecksummed_asset_mutations_never_panic() {
    let bytes = encode(&images());
    for length in 0..bytes.len() {
        assert!(Package::from_bytes(&bytes[..length]).is_err());
    }
    for position in 16..bytes.len() {
        let mut mutated = bytes.clone();
        mutated[position] ^= 255;
        repair_header(&mut mutated);
        let _ = Package::from_bytes(&mutated);
    }
}
