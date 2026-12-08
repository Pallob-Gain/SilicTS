// uVM external assets and streaming package tests. No project license selected.
use super::assets::{Asset, Location};
use super::tests::{encode, function, instruction};
use super::tests_v3::serial_package;
use super::tests_v5::images;
use super::*;
use std::cell::{Cell, RefCell};
use std::io::{self, Cursor};

fn path() -> String {
    format!("assets/{}.rgba8", "a".repeat(64))
}

fn external() -> Package {
    let mut package = images();
    package.assets.locations = vec![Some(Location::External {
        path: path(),
        checksum: crc32(&package.assets.items[0].data),
    })];
    package.assets.items[0].data.clear();
    package
}

struct Source {
    bytes: Rc<RefCell<Vec<u8>>>,
    opens: Rc<Cell<usize>>,
}

impl ExternalAssetSource for Source {
    fn open(&self, requested: &str) -> Result<Box<dyn Read>> {
        assert_eq!(requested, path());
        self.opens.set(self.opens.get() + 1);
        Ok(Box::new(Cursor::new(self.bytes.borrow().clone())))
    }
}

fn source(package: &mut Package, bytes: &[u8]) -> (Rc<Cell<usize>>, Rc<RefCell<Vec<u8>>>) {
    let opens = Rc::new(Cell::new(0));
    let bytes = Rc::new(RefCell::new(bytes.to_vec()));
    package.set_asset_source(Box::new(Source {
        bytes: bytes.clone(),
        opens: opens.clone(),
    }));
    (opens, bytes)
}

struct Tracked {
    bytes: Rc<RefCell<Vec<u8>>>,
    position: usize,
    largest_read: Rc<Cell<usize>>,
    mutate_before_parse: Option<usize>,
}

impl Read for Tracked {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        self.largest_read
            .set(self.largest_read.get().max(output.len()));
        let bytes = self.bytes.borrow();
        let count = output.len().min(bytes.len().saturating_sub(self.position));
        output[..count].copy_from_slice(&bytes[self.position..self.position + count]);
        self.position += count;
        Ok(count)
    }
}

impl Seek for Tracked {
    fn seek(&mut self, offset: SeekFrom) -> io::Result<u64> {
        let position = match offset {
            SeekFrom::Start(position) => position as i64,
            SeekFrom::End(offset) => self.bytes.borrow().len() as i64 + offset,
            SeekFrom::Current(offset) => self.position as i64 + offset,
        };
        self.position = usize::try_from(position).map_err(|_| io::ErrorKind::InvalidInput)?;
        if offset == SeekFrom::Start(16) {
            if let Some(index) = self.mutate_before_parse.take() {
                self.bytes.borrow_mut()[index] ^= 1;
            }
        }
        Ok(self.position as u64)
    }
}

#[test]
fn streamed_embedded_pixels_are_not_retained_and_reads_detect_changed_source() {
    let mut fixture = images();
    fixture.assets.items[0] = Asset {
        width: 1024,
        height: 1024,
        format: super::assets::PixelFormat::Rgba8,
        data: vec![42; MAX_ASSET_BYTES],
    };
    let bytes = Rc::new(RefCell::new(encode(&fixture)));
    let largest_read = Rc::new(Cell::new(0));
    let package = Package::from_reader(Tracked {
        bytes: bytes.clone(),
        position: 0,
        largest_read: largest_read.clone(),
        mutate_before_parse: None,
    })
    .unwrap();
    assert!(largest_read.get() <= 8192);
    assert!(package.assets.items[0].data.is_empty());
    assert_eq!(package.asset_descriptors()[0].byte_length, MAX_ASSET_BYTES);
    assert_eq!(package.read_asset(0).unwrap(), fixture.assets.items[0].data);
    let offset = match package.assets.locations[0] {
        Some(Location::Embedded { offset, .. }) => offset as usize,
        _ => unreachable!(),
    };
    bytes.borrow_mut()[offset] ^= 1;
    assert!(package.read_asset(0).unwrap_err().contains("checksum"));
    assert!(package.assets.items[0].data.is_empty());
    assert!(package.read_asset(1).unwrap_err().contains("asset ID"));
}

#[test]
fn external_assets_load_one_at_a_time_and_validate_exact_bytes_on_every_read() {
    let encoded = encode(&external());
    assert_eq!(&encoded[..8], b"UVM8\x08\0\x08\0");
    for streamed in [false, true] {
        let mut package = if streamed {
            Package::from_reader(Cursor::new(encoded.clone())).unwrap()
        } else {
            Package::from_bytes(&encoded).unwrap()
        };
        assert!(package.assets.items[0].data.is_empty());
        assert!(package
            .read_asset(0)
            .unwrap_err()
            .contains("source is not configured"));
        let (opens, bytes) = source(&mut package, &[0, 255, 128, 64]);
        assert_eq!(opens.get(), 0);
        let descriptor = &package.asset_descriptors()[0];
        assert_eq!(
            descriptor.storage,
            AssetStorage::External {
                path: path(),
                checksum: crc32(&[0, 255, 128, 64])
            }
        );
        assert!(package
            .description_json()
            .contains("\"storage\":\"external\""));
        assert_eq!(opens.get(), 0);
        assert_eq!(package.load_asset(0).unwrap(), [0, 255, 128, 64]);
        assert_eq!(opens.get(), 1);
        *bytes.borrow_mut() = vec![0, 255, 128];
        assert!(package
            .read_asset(0)
            .unwrap_err()
            .contains("cannot read external asset"));
        *bytes.borrow_mut() = vec![0, 255, 128, 64, 1];
        assert!(package
            .read_asset(0)
            .unwrap_err()
            .contains("length mismatch"));
        *bytes.borrow_mut() = vec![0, 255, 128, 65];
        assert!(package.read_asset(0).unwrap_err().contains("checksum"));
        *bytes.borrow_mut() = vec![0, 255, 128, 64];
        assert_eq!(package.read_asset(0).unwrap(), [0, 255, 128, 64]);
        assert!(package.assets.items[0].data.is_empty());
    }
}

#[test]
fn unsafe_external_paths_unsupported_versions_and_malformed_tables_are_rejected() {
    for invalid in [
        "../private".into(),
        "/assets/file".into(),
        "assets/../secret".into(),
        format!("assets/{}.rgba8", "A".repeat(64)),
        format!("assets\\{}.rgba8", "a".repeat(64)),
        format!("assets/{}.rgba8", "g".repeat(64)),
        format!("assets/{}.rgba8", "a".repeat(63)),
        format!("assets/{}.rgba8", "a".repeat(65)),
        format!("assets/{}.rgba8", "\0".repeat(64)),
        // The extension must name the asset's own pixel format.
        format!("assets/{}.rgb565", "a".repeat(64)),
        format!("assets/{}.rgb565a8", "a".repeat(64)),
        format!("assets/{}.rgb888", "a".repeat(64)),
    ] {
        let mut package = external();
        if let Some(Location::External { path, .. }) = &mut package.assets.locations[0] {
            *path = invalid;
        }
        assert!(Package::from_bytes(&encode(&package))
            .unwrap_err()
            .contains("external asset path"));
    }
    let original = encode(&external());
    let mut downgraded = original.clone();
    downgraded[..8].copy_from_slice(b"UVM7\x07\0\x07\0");
    assert!(Package::from_bytes(&downgraded)
        .unwrap_err()
        .contains("unsupported asset kind"));
    for length in 0..original.len() {
        assert!(Package::from_bytes(&original[..length]).is_err());
    }
    for index in 16..original.len() {
        let mut mutated = original.clone();
        mutated[index] ^= 0xff;
        let checksum = crc32(&mutated[16..]);
        mutated[12..16].copy_from_slice(&checksum.to_le_bytes());
        let _ = Package::from_reader(Cursor::new(mutated));
    }
}

#[test]
fn external_and_mixed_manifests_enforce_total_and_embedded_limits_without_pixels() {
    let mut package = external();
    package.assets.items.clear();
    package.assets.locations.clear();
    for _ in 0..16 {
        package.assets.items.push(Asset {
            width: 1024,
            height: 1024,
            format: super::assets::PixelFormat::Rgba8,
            data: Vec::new(),
        });
        package.assets.locations.push(Some(Location::External {
            path: path(),
            checksum: 0,
        }));
    }
    let mut parsed = Package::from_reader(Cursor::new(encode(&package))).unwrap();
    let (opens, _) = source(&mut parsed, &[]);
    assert_eq!(parsed.asset_descriptors().len(), 16);
    assert!(parsed.assets_json().contains("bulk assets exceed 4 MiB"));
    assert_eq!(opens.get(), 0);
    assert!(parsed
        .assets
        .items
        .iter()
        .all(|asset| asset.data.is_empty()));
    package.assets.items.push(Asset {
        width: 1,
        height: 1,
        format: super::assets::PixelFormat::Rgba8,
        data: vec![0; 4],
    });
    package.assets.locations.push(None);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("total asset pixels exceed 64 MiB"));
    package.assets.items.truncate(1);
    package.assets.locations.truncate(1);
    for _ in 0..2 {
        package.assets.items.push(Asset {
            width: 1024,
            height: 513,
            format: super::assets::PixelFormat::Rgba8,
            data: vec![0; 1024 * 513 * 4],
        });
        package.assets.locations.push(None);
    }
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("embedded assets exceed 4 MiB"));
}

#[test]
fn individual_asset_commands_preserve_vm_outputs_metrics_fault_and_disposal() {
    let mut fixture = external();
    fixture.hardware.as_mut().unwrap().uarts = serial_package().hardware.unwrap().uarts;
    fixture.functions[2] = function(
        vec![
            instruction(0, 0, 6, 0),
            instruction(28, 0, 0, 0),
            instruction(22, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    fixture.functions[1] = function(vec![instruction(0, 0, 6, 0), instruction(27, 0, 0, 0)], 1);
    let mut package = Package::from_reader(Cursor::new(encode(&fixture))).unwrap();
    let (_, bytes) = source(&mut package, &[0, 255, 128, 64]);
    let mut runtime = Runtime::new(package, DEFAULT_BUDGET).unwrap();
    let initial = runtime.snapshot_json().unwrap();
    assert_eq!(runtime.native.serial[0].tx, b"Count: ");
    for command in [
        "asset 0",
        "asset 1",
        "asset invalid",
        "asset",
        "asset +0",
        "assets",
    ] {
        let reply = runtime.command(command).unwrap();
        if command == "asset 0" {
            assert!(reply.starts_with("{\"type\":\"asset\",\"asset\":{"));
            assert!(reply.contains("AP+AQA=="));
        }
        assert_eq!(runtime.snapshot_json().unwrap(), initial);
    }
    bytes.borrow_mut().clear();
    assert!(runtime
        .command("asset 0")
        .unwrap()
        .contains("\"type\":\"error\""));
    assert_eq!(runtime.snapshot_json().unwrap(), initial);
    *bytes.borrow_mut() = vec![0, 255, 128, 64];
    runtime.command("click 2").unwrap();
    assert!(runtime.is_faulted());
    for command in ["asset 0", "dispose", "asset 0", "reset", "asset 0"] {
        if command == "asset 0" {
            let before = runtime.snapshot_json().unwrap();
            assert!(runtime.command(command).unwrap().contains("AP+AQA=="));
            assert_eq!(runtime.snapshot_json().unwrap(), before);
        } else {
            runtime.command(command).unwrap();
        }
    }
}

#[test]
fn streaming_parser_rechecks_the_exact_bytes_it_decodes_after_initial_crc_scan() {
    let original = encode(&images());
    let pixels = original
        .windows(4)
        .position(|bytes| bytes == [0, 255, 128, 64])
        .unwrap();
    let bytes = Rc::new(RefCell::new(original));
    let failure = Package::from_reader(Tracked {
        bytes,
        position: 0,
        largest_read: Rc::new(Cell::new(0)),
        mutate_before_parse: Some(pixels),
    })
    .unwrap_err();
    assert!(failure.contains("checksum mismatch during parsing"));
}
