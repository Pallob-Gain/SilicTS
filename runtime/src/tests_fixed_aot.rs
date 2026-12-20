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
    policy_package_with_resource(available, None)
}

fn policy_package_with_resource(available: bool, resource: Option<&[u8]>) -> Vec<u8> {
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
    match resource {
        None => bytes.extend_from_slice(&[0; 2]), // resources
        Some(data) => {
            bytes.extend_from_slice(&1u16.to_le_bytes());
            for text in ["/payload.bin", "application/octet-stream"] {
                bytes.extend_from_slice(&(text.len() as u32).to_le_bytes());
                bytes.extend_from_slice(text.as_bytes());
            }
            bytes.extend_from_slice(&(data.len() as u32).to_le_bytes());
            bytes.extend_from_slice(&crc32(data).to_le_bytes());
            bytes.push(0); // embedded
            bytes.extend_from_slice(data);
        }
    }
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
    assert!(package.assets.package_source.is_none());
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

// Build descriptors from the checked public IR, independently of the generator.
// Tests leak immutable fixture data to model a linked firmware's static lifetime.
fn descriptor(bytes: &[u8]) -> Result<&'static aot::FixedExecution> {
    let checked = Package::from_bytes(bytes)?;
    let ir = checked.aot_ir();
    let functions: Vec<aot::FixedFunction> = ir
        .functions
        .iter()
        .enumerate()
        .map(|(id, function)| {
            let mut catches: Vec<aot::FixedCatch> = Vec::new();
            for (pc, handler) in function.handler_at.iter().enumerate() {
                let Some(handler) = *handler else { continue };
                if let Some(last) = catches
                    .last_mut()
                    .filter(|last| last.end as usize == pc && last.handler as usize == handler)
                {
                    last.end += 1;
                } else {
                    catches.push(aot::FixedCatch {
                        start: pc as u32,
                        end: pc as u32 + 1,
                        handler: handler as u16,
                    });
                }
            }
            aot::FixedFunction {
                instructions: function.code.len() as u32,
                handlers: Box::leak(function.handlers.clone().into_boxed_slice()),
                suspensions: Box::leak(checked.aot_suspensions(id).into()),
                catches: Box::leak(catches.into_boxed_slice()),
            }
        })
        .collect();
    Ok(Box::leak(Box::new(aot::FixedExecution {
        fingerprint: ir.fingerprint,
        strings: aot::FixedString::leak_for_probe(image(bytes))?,
        layouts: aot::FixedLayout::leak_for_probe(&ir.constants)?,
        patterns: aot::FixedRegExp::leak_for_probe(&ir.constants)?,
        functions: Box::leak(functions.into_boxed_slice()),
    })))
}

/// The stripped image the builder derives from a fully checked package.
fn image(bytes: &[u8]) -> &'static [u8] {
    freeze(
        Package::from_bytes_with_fixed_image(bytes.to_vec(), &[], &[])
            .unwrap()
            .1,
    )
}

fn load_image(image: &'static [u8], metadata: &'static aot::FixedExecution) -> Result<Package> {
    // SAFETY: callers pass an image derived by the checked builder path and a
    // descriptor built from the same package's unchanged inspection IR, or
    // deliberately malformed headers that must fail during bounded parsing.
    unsafe { Package::from_fixed_aot_execution_with_registries(image, metadata, &[], &[]) }
}

pub(super) fn compact(bytes: &[u8]) -> Result<Package> {
    load_image(image(bytes), descriptor(bytes)?)
}

/// Checked inspection IR without instruction bytes, which fixed images omit.
fn without_code(mut program: aot::Program) -> aot::Program {
    for function in &mut program.functions {
        function.code.clear();
    }
    program
}

#[test]
fn compact_fixed_image_omits_code_and_exception_records() {
    for bytes in [
        encode(&tests::fixture()),
        encode(&tests_v3::serial_package()),
        encode(&tests_aot::exception_package()),
        policy_package(true),
        encode(&tests_v5::images()),
    ] {
        let checked = Package::from_bytes(&bytes).unwrap();
        let stripped = image(&bytes);
        let package = load_image(stripped, descriptor(&bytes).unwrap()).unwrap();
        // Keep all operational wiring. The capability table and source
        // fingerprint of the board are only available to the checked loader.
        let mut checked = checked;
        let policy_bytes = if checked.hardware.as_mut().and_then(|h| h.board_policy.take()).is_some() {
            assert!(package.hardware().unwrap().board_policy.is_none());
            assert!(!stripped.windows(64).any(|bytes| bytes == [b'a'; 64]));
            98 // Exact encoding of the one-pin fixture above.
        } else { 0 };
        assert_eq!(package.description_json(), checked.description_json());
        assert_eq!(
            format!("{:?}", package.aot_ir()),
            format!("{:?}", without_code(checked.aot_ir()))
        );
        assert_eq!(package.aot_ir().fingerprint, checked.aot_ir().fingerprint);
        // Header: own magic, source version, image version, body length and
        // the source CRC32 (for tools only). The body drops 8 bytes per
        // instruction and, from UVM4, the exception table.
        assert_eq!(&stripped[..4], b"SFXI");
        assert_eq!(&stripped[4..6], &bytes[4..6]);
        assert_eq!(
            u16::from_le_bytes([stripped[6], stripped[7]]) as u32,
            aot::FIXED_EXECUTION_VERSION
        );
        assert_eq!(
            u32::from_le_bytes(stripped[8..12].try_into().unwrap()) as usize,
            stripped.len() - 16
        );
        assert_eq!(&stripped[12..16], &crc32(&bytes).to_le_bytes());
        let instructions: usize = checked.functions.iter().map(|f| f.code.len()).sum();
        let handlers: usize = checked.functions.iter().map(|f| f.handlers.len()).sum();
        let version = u16::from_le_bytes([bytes[4], bytes[5]]);
        let exceptions = if version >= 4 { 2 + 16 * handlers } else { 0 };
        assert_eq!(stripped.len(), bytes.len() + literal_growth(&bytes) - 8 * instructions - exceptions - policy_bytes);
        for (function, checked_function) in package.functions.iter().zip(&checked.functions) {
            assert!(function.code.is_empty());
            assert!(function.handlers.is_empty());
            assert!(function.handler_at.is_empty());
            assert_eq!(function.instruction_count, checked_function.code.len());
            let metadata = function.fixed.unwrap();
            if checked_function.handlers.is_empty() {
                assert!(metadata.catches.is_empty());
            }
            // Thread clones share the same static descriptor.
            let cloned = function.clone();
            assert!(std::ptr::eq(cloned.fixed.unwrap(), metadata));
        }
        assert!(Runtime::new(package, 100)
            .err()
            .unwrap()
            .contains("requires matching native"));
    }
}

#[test]
fn fixed_image_is_rejected_by_every_package_loader_and_accepts_nothing_else() {
    let bytes = policy_package(true);
    let stripped = image(&bytes);
    let metadata = descriptor(&bytes).unwrap();
    assert!(Package::from_bytes(stripped).unwrap_err().contains("magic"));
    assert!(Package::from_reader(std::io::Cursor::new(stripped))
        .unwrap_err()
        .contains("magic"));
    assert!(
        Package::from_bytes_with_fixed_image(stripped.to_vec(), &[], &[])
            .unwrap_err()
            .contains("magic")
    );
    // SAFETY: the old fixed loader must reject the image before trusting it.
    assert!(unsafe {
        Package::from_fixed_aot_bytes_with_registries(
            stripped,
            stripped.len(),
            crc32(stripped),
            &[],
            &[],
        )
    }
    .unwrap_err()
    .contains("magic"));
    assert!(
        Package::from_source::<false>(&mut std::io::Cursor::new(stripped), true, &[], &[])
            .unwrap_err()
            .contains("magic")
    );
    // The fixed loader accepts the image and refuses an ordinary package.
    load_image(stripped, metadata).unwrap();
    assert!(load_image(freeze(bytes.clone()), metadata)
        .unwrap_err()
        .contains("fixed AOT image magic"));
}

#[cfg(not(target_os = "espidf"))]
fn typed_package() -> Vec<u8> {
    // One headless function, CONST null -> r0 and RETURN r0.
    let mut bytes = policy_package(true);
    bytes[..4].copy_from_slice(b"UVMc");
    bytes[4..6].copy_from_slice(&38u16.to_le_bytes());
    bytes[6..8].copy_from_slice(&38u16.to_le_bytes());
    bytes.extend_from_slice(&[0, 0, 0]); // no fonts, no audio
    bytes.extend_from_slice(&[1, 1, 0, 0, 1, 0, 1, 0, 4, 0]); // TYPED + CONTRACTS, 1 fn, 1 reg, Null
    bytes.extend_from_slice(&[0, 4, 0, 0]); // startup: no arguments, may fail, opaque result
    repair(&mut bytes);
    bytes
}

#[test]
#[cfg(not(target_os = "espidf"))]
fn typed_aot_registration_binds_features_proofs_and_source_version() {
    check_typed_registration(typed_package(), false);
}

#[test]
#[cfg(not(target_os = "espidf"))]
fn machine_registration_handles_checked_fixed_and_linked_packages() {
    let mut bytes = typed_package();
    let prior = Package::from_bytes(&bytes).unwrap().aot_typed_fingerprint();
    bytes[..8].copy_from_slice(b"UVMe\x28\0\x28\0");
    repair(&mut bytes);
    assert_ne!(Package::from_bytes(&bytes).unwrap().aot_typed_fingerprint(), prior);
    check_typed_registration(bytes, true);
}

#[cfg(not(target_os = "espidf"))]
fn check_typed_registration(bytes: Vec<u8>, machine: bool) {
    unsafe extern "C" fn startup(ctx: *mut aot::Context) -> i32 {
        if aot::uvm_aot_tick(ctx, 0, 0) != aot::OK
            || aot::uvm_aot_const(ctx, 0, 7, 0) != aot::OK
            || aot::uvm_aot_tick(ctx, 0, 1) != aot::OK
        {
            return aot::TRAP;
        }
        aot::uvm_aot_return(ctx, 0)
    }
    let mut checked = Package::from_bytes(&bytes).unwrap();
    assert_eq!(checked.aot_machine_numbers(), machine);
    let legacy = checked.aot_ir().fingerprint;
    let typed = checked.aot_typed_fingerprint().unwrap();
    assert_ne!(legacy, typed);
    // SAFETY: startup implements this fixture's two instructions. Negative
    // cases only check metadata, never invoking a mismatched registration.
    let registration = |fingerprint| unsafe {
        aot::CompiledProgram::new(fingerprint, vec![startup])
    };
    registration(legacy).validate(&checked).unwrap();
    assert!(registration(typed).validate(&checked).is_err());
    for features in [0, 1, 2, 3, 4, 6, aot::FEATURE_TYPED | aot::FEATURE_STRINGS | 8] {
        assert!(registration(typed).with_typed_features(features).is_err());
    }
    // The package has no typed heap instructions, so changing only the
    // registration mask must fail even with the original typed identity.
    assert!(registration(typed).with_typed_features(aot::FEATURE_TYPED | aot::FEATURE_STRINGS | aot::FEATURE_HEAP)
        .unwrap().validate(&checked).is_err());
    let tagged = registration(typed).with_typed_features(aot::FEATURE_TYPED | aot::FEATURE_STRINGS).unwrap();
    tagged.validate(&checked).unwrap();
    let metadata = Box::leak(Box::new(aot::FixedExecution {
        fingerprint: typed,
        layouts: &[],
        patterns: &[],
        strings: descriptor(&bytes).unwrap().strings,
        functions: descriptor(&bytes).unwrap().functions,
    }));
    let stripped = load_image(image(&bytes), metadata).unwrap();
    assert_eq!(stripped.aot_machine_numbers(), machine);
    assert!(stripped.aot_typed_fingerprint().is_none());
    tagged.validate(&stripped).unwrap();

    let wire = image(&bytes);
    let pool = Box::leak(Box::new(aot::FixedConstants::<8>::from_image(wire, metadata.strings)));
    // SAFETY: this pool and the fixed descriptor above belong to the
    // verified fixture and startup implements its two instructions.
    let flashed = unsafe {
        Package::from_fixed_aot_with_constants(wire, metadata, &[], &[], pool)
    }.unwrap();
    assert_eq!(flashed.aot_machine_numbers(), machine);
    assert_eq!(flashed.constants.capacity(), 0);
    assert!(std::ptr::eq(flashed.constants(), pool.linked().values));
    assert_eq!(flashed.constants(), checked.constants());
    assert_eq!(flashed.aot_ir().constants, checked.aot_ir().constants);
    let linked = unsafe {
        aot::CompiledProgram::new_with_fixed_kernels(typed, &[startup], &[], &[])
    }.with_typed_features(aot::FEATURE_TYPED | aot::FEATURE_STRINGS).unwrap();
    linked.validate(&flashed).unwrap();
    assert!(linked.is_fast_only());
    assert!(std::ptr::eq(linked.functions.as_ptr(), linked.clone().functions.as_ptr()));
    // A changed proof has a different typed fingerprint even with the
    // identical old raw identity. The checked loader would reject the edit.
    checked.functions[0].register_reps.as_mut().unwrap()[0] = typed::Rep::Number;
    assert_eq!(checked.aot_ir().fingerprint, legacy);
    assert!(tagged.validate(&checked).is_err());
    let older = Package::from_bytes(&policy_package(true)).unwrap();
    assert!(older.aot_typed_fingerprint().is_none());
    assert!(registration(older.aot_ir().fingerprint)
        .with_typed_features(aot::FEATURE_TYPED | aot::FEATURE_STRINGS).unwrap().validate(&older).is_err());
}

#[test]
fn linked_prefix_skips_state_and_function_rows_in_one_seek() {
    struct Source(std::io::Cursor<&'static [u8]>, u64, usize);
    impl std::io::Read for Source {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let at = self.0.position();
            assert!(at + buf.len() as u64 <= 16 || at >= self.1, "reread linked rows");
            self.0.read(buf)
        }
    }
    impl std::io::Seek for Source {
        fn seek(&mut self, to: std::io::SeekFrom) -> std::io::Result<u64> {
            // The header reader first positions the body at 16. Count
            // only the forward seek over the linked prefix.
            if self.0.position() == 16 && to != std::io::SeekFrom::Start(16) {
                self.2 += 1;
                assert_eq!(to, std::io::SeekFrom::Current(self.1 as i64 - 16));
            }
            self.0.seek(to)
        }
    }

    let mut bytes = typed_package();
    let at = typed_constant_end(&bytes);
    bytes.splice(at..at + 2, [1, 0, 2, 0, 3, 0]); // state "count" initialized to 0
    repair(&mut bytes);
    let wire = image(&bytes);
    let metadata = descriptor(&bytes).unwrap();
    let pool = Box::leak(Box::new(aot::FixedConstants::<8>::from_image(wire, metadata.strings)));
    let checked = Package::from_bytes(&bytes).unwrap();
    let end = typed_constant_end(&bytes) + literal_growth(&bytes) + 4 + 4 * checked.states.len() + 8 * checked.functions.len();
    let mut source = Source(std::io::Cursor::new(wire), end as u64, 0);
    let fixed = Package::from_execution_source::<false, false, true, false>(
        &mut source, true, &[], &[], Some((metadata, wire)), Some(pool.linked()), &[], None,
    ).unwrap();
    assert_eq!(source.2, 1);
    assert_eq!(fixed.states[0].name, "count");
    assert_eq!(fixed.states[0].initial, Value::Number(0.0));
    assert_eq!(fixed.functions[0].name, checked.functions[0].name);
    assert_eq!(fixed.functions[0].registers, checked.functions[0].registers);
    assert_eq!(fixed.functions[0].instruction_count, checked.functions[0].instruction_count);
}

#[test]
#[cfg(not(target_os = "espidf"))]
fn typed_loader_rejects_malformed_or_unproven_tables_before_fixed_image_generation() {
    let bytes = typed_package();
    let start = bytes.len() - 14;
    let mut base = bytes[..start].to_vec();
    base[..4].copy_from_slice(b"UVMb");
    base[4..6].copy_from_slice(&37u16.to_le_bytes());
    base[6..8].copy_from_slice(&37u16.to_le_bytes());
    repair(&mut base);
    // Only the fixed header's version and source identity differ.
    assert_eq!(&image(&bytes)[16..], &image(&base)[16..]);
    assert!(compact(&bytes).unwrap().functions[0]
        .register_reps
        .is_none());
    let reject = |mut copy: Vec<u8>| {
        repair(&mut copy);
        assert!(Package::from_bytes(&copy).is_err());
        assert!(Package::from_reader(std::io::Cursor::new(copy.clone())).is_err());
        assert!(Package::from_bytes_with_fixed_image(copy, &[], &[]).is_err());
    };
    for end in start..bytes.len() {
        reject(bytes[..end].to_vec());
    }
    for (index, value) in [
        (0, 0),
        (0, 3),
        (1, 0), // obsolete TYPED-only package
        (3, 1), // unknown feature bits
        (4, 0),
        (4, 2),
        (6, 0),
        (6, 2), // count mismatches
        (8, 16),
        (9, 1), // invalid representation
        (8, 0),
        (8, 1),
        (8, 5), // weaker or incompatible claims
        (10, 1), // arity mismatch
        (11, 0), // missing may-fail
        (11, 5),
        (11, 6),
        (11, 12), // wrong or unknown flags
        (12, 4), // externally entered functions have opaque contracts
        (12, 16),
        (13, 1), // unknown result tag
    ] {
        let mut copy = bytes.clone();
        copy[start + index] = value;
        reject(copy);
    }
    let mut extra = bytes;
    extra.push(0);
    reject(extra);
}

#[test]
#[cfg(not(target_os = "espidf"))]
fn typed_checked_interpreter_detects_post_verification_corruption() {
    let bytes = typed_package();
    let mut checked = Package::from_bytes(&bytes).unwrap();
    checked.functions[0].register_reps.as_mut().unwrap()[0] = typed::Rep::Number;
    let runtime = Runtime::new(checked, 100).unwrap();
    let error = runtime.failure.expect("corrupt claim must trap on startup");
    assert_eq!(error.pc, 0);
    assert!(
        error.message.contains("typed register violation"),
        "{error:?}"
    );
    let mut profiling = Package::from_bytes(&bytes).unwrap();
    assert!(profiling.aot_typed_fingerprint().is_some());
    profiling.disable_register_checks_for_profiling();
    assert!(profiling.aot_typed_fingerprint().is_none());
    assert!(profiling.functions[0].register_reps.is_none());
    assert!(Runtime::new(profiling, 100).unwrap().failure.is_none());
}

#[test]
fn fixed_image_source_version_matches_the_current_compiler() {
    let compiler = include_str!("../../compiler/opcodes.mjs");
    let magic = std::str::from_utf8(&PACKAGE_MAGIC).unwrap();
    assert!(compiler.contains(&format!("CURRENT_PACKAGE_MAGIC = '{magic}'")));
    assert!(compiler.contains(&format!("CURRENT_PACKAGE_VERSION = {LATEST_PACKAGE_VERSION};")));
    assert!(!aot::FIXED_IMAGE_MAGIC.starts_with(b"UVM"));
}

#[test]
fn fixed_image_parsing_stays_bounded_without_checksum_passes() {
    let bytes = policy_package(true);
    let stripped = image(&bytes);
    let metadata = descriptor(&bytes).unwrap();
    let changed = |change: &dyn Fn(&mut Vec<u8>)| {
        let mut copy = stripped.to_vec();
        change(&mut copy);
        load_image(freeze(copy), metadata)
    };
    // Version, length and structure checks remain.
    let cases: [(&dyn Fn(&mut Vec<u8>), &str); 6] = [
        (&|b| b[6] ^= 1, "image version"),
        (
            &|b| b[4..6].copy_from_slice(&0u16.to_le_bytes()),
            "image version",
        ),
        (
            &|b| b[4..6].copy_from_slice(&((LATEST_PACKAGE_VERSION + 1) as u16).to_le_bytes()),
            "image version",
        ),
        (&|b| b.push(0), "trailing package bytes"),
        (
            &|b| {
                b.pop();
            },
            "truncated",
        ),
        (
            &|b| {
                let length = b.len() - 16 - 1;
                b.truncate(length + 16);
                b[8..12].copy_from_slice(&(length as u32).to_le_bytes());
            },
            "truncated",
        ),
    ];
    for (change, message) in cases {
        let error = changed(change).unwrap_err();
        assert!(error.contains(message), "{error}");
    }
    // The device never computes a checksum: a different source CRC, as with any
    // byte, is the bootloader image hash's and the builder's responsibility.
    changed(&|b: &mut Vec<u8>| b[12] ^= 1).unwrap();
    // Descriptor shape mismatches are still rejected while parsing.
    let mut checked = Package::from_bytes(&bytes).unwrap().aot_ir();
    checked.functions.push(checked.functions[0].clone());
    let extra = Box::leak(Box::new(aot::FixedExecution {
        patterns: metadata.patterns,
        strings: metadata.strings,
        layouts: metadata.layouts,
        fingerprint: metadata.fingerprint,
        functions: Box::leak(
            checked
                .functions
                .iter()
                .map(|function| aot::FixedFunction {
                    instructions: function.code.len() as u32,
                    handlers: &[],
                    suspensions: &[],
                    catches: &[],
                })
                .collect::<Vec<_>>()
                .into_boxed_slice(),
        ),
    }));
    assert!(load_image(stripped, extra)
        .unwrap_err()
        .contains("count mismatch"));
    let wrong_count = Box::leak(Box::new(aot::FixedExecution {
        patterns: metadata.patterns,
        strings: metadata.strings,
        layouts: metadata.layouts,
        fingerprint: metadata.fingerprint,
        functions: Box::leak(
            metadata
                .functions
                .iter()
                .map(|function| aot::FixedFunction {
                    instructions: function.instructions + 1,
                    handlers: function.handlers,
                    suspensions: function.suspensions,
                    catches: function.catches,
                })
                .collect::<Vec<_>>()
                .into_boxed_slice(),
        ),
    }));
    assert!(load_image(stripped, wrong_count)
        .unwrap_err()
        .contains("metadata mismatch"));
}

#[test]
fn linked_tables_follow_aligned_literals_in_the_final_image() {
    let bytes = policy_package_with_resource(true, Some(b"linked resource"));
    assert!(literal_growth(&bytes) > 0);
    let (package, image) = Package::from_bytes_with_fixed_image(bytes, &[], &[]).unwrap();
    let (starts, imports, resources) = package.aot_metadata().unwrap();
    assert_eq!((imports, resources), (0, 1));
    // The firmware evaluates this same constructor at link time.
    let _ = fixed_metadata::FixedMetadata::<0, 1>::new(freeze(image), starts, &[], &[]);
}

#[test]
fn fixed_image_resolves_shifted_embedded_assets_and_resources() {
    let payload: Vec<u8> = (0..5000u32).map(|value| (value % 251) as u8).collect();
    for bytes in [
        encode(&tests_v5::images()),
        policy_package_with_resource(true, Some(&payload)),
    ] {
        let checked = Package::from_reader(std::io::Cursor::new(bytes.clone())).unwrap();
        let stripped = image(&bytes);
        assert!(stripped.len() < bytes.len() + literal_growth(&bytes));
        let package = load_image(stripped, descriptor(&bytes).unwrap()).unwrap();
        assert!(package.assets.fixed_image && package.assets.fixed_aot);
        assert!(package.assets.package_source.is_none());
        assert!(checked.assets.package_source.is_some());
        for id in 0..checked.asset_descriptors().len() {
            assert_eq!(
                package.read_asset(id).unwrap(),
                checked.read_asset(id).unwrap()
            );
            assert!(package.assets.items[id].data.is_empty());
        }
        for id in 0..checked.assets.resources.len() {
            for (offset, length) in [(0, 4096), (4096, 4096), (4990, 100)] {
                assert_eq!(
                    package.assets.read_resource(id, offset, length).unwrap(),
                    checked.assets.read_resource(id, offset, length).unwrap()
                );
            }
        }
    }
    // An embedded payload inside the image is trusted as linked: the fixed
    // loader neither checksums it at parse time nor when it is read.
    let bytes = encode(&tests_v5::images());
    let stripped = image(&bytes);
    let pixels = Package::from_bytes(&bytes).unwrap().read_asset(0).unwrap();
    let at = match load_image(stripped, descriptor(&bytes).unwrap())
        .unwrap()
        .assets
        .locations[0]
    {
        Some(assets::Location::Embedded { offset, checksum }) => {
            assert_eq!(checksum, None);
            offset as usize
        }
        _ => unreachable!(),
    };
    assert_eq!(&stripped[at..at + pixels.len()], &pixels[..]);
    let mut corrupt = stripped.to_vec();
    corrupt[at] ^= 1;
    let package = load_image(freeze(corrupt), descriptor(&bytes).unwrap()).unwrap();
    assert_eq!(package.read_asset(0).unwrap()[0], pixels[0] ^ 1);
}

#[test]
fn compact_fixed_assets_remain_lazy_and_immutable() {
    let package = compact(&encode(&tests_v5::images())).unwrap();
    assert!(package.assets.package_source.is_none());
    assert!(package.assets.items[0].data.is_empty());
    let mut copy = package.read_asset(0).unwrap();
    copy[0] ^= 1;
    assert_eq!(package.read_asset(0).unwrap(), vec![0, 255, 128, 64]);
    assert!(package.assets.items[0].data.is_empty());
    assert!(package.assets.static_package_bytes.is_some());
}

#[test]
fn fixed_ranges_are_bounded_and_full_packages_keep_asset_checksums() {
    let bytes = freeze(encode(&tests_v5::images()));
    let mut package = fixed(bytes).unwrap();
    let offset = match package.assets.locations[0] {
        Some(assets::Location::Embedded { offset, checksum: Some(_) }) => offset as usize,
        _ => panic!("full package should retain the per-image checksum"),
    };
    // Simulate mismatched backing after validation. Unlike a stripped,
    // boot-verified image, the full package still checks each payload.
    let mut other = bytes.to_vec();
    other[offset] ^= 1;
    package.assets.static_package_bytes = Some(freeze(other));
    assert_eq!(package.read_asset(0).unwrap_err(), "asset checksum mismatch");
    package.assets.static_package_bytes = Some(&bytes[..offset + 3]);
    assert_eq!(package.read_asset(0).unwrap_err(), "invalid embedded payload range");
    assert!(package.assets.embedded_range(u64::MAX, 2, true).is_err());
}

#[test]
fn compact_fixed_preserves_native_budgets_exceptions_and_reset() {
    for budget in [0, 1, 2, 3, 4, 5, 8, 12, 100] {
        for (bytes, callbacks) in [
            (
                encode(&tests::fixture()),
                vec![
                    tests_aot::counter_binding as aot::NativeFunction,
                    tests_aot::counter_click,
                ],
            ),
            (
                encode(&tests_aot::exception_package()),
                vec![tests_aot::catches as aot::NativeFunction, tests_aot::throws],
            ),
        ] {
            let package = compact(&bytes).unwrap();
            let identity = package.aot_ir().fingerprint;
            // SAFETY: these independent ABI test functions implement the exact fixture.
            let compiled = unsafe { aot::CompiledProgram::new(identity, callbacks) };
            let mut fixed = Runtime::new_aot(package, budget, compiled).unwrap();
            let mut checked = Runtime::new(Package::from_bytes(&bytes).unwrap(), budget).unwrap();
            for command in ["snapshot", "click 2", "reset", "dispose", "reset"] {
                assert_eq!(
                    fixed.command(command),
                    checked.command(command),
                    "budget {budget}"
                );
            }
        }
    }
}

#[test]
fn fast_only_registrations_reject_explicit_budgets_before_mounting() {
    let bytes = encode(&tests::fixture());
    let registration = |package: &Package| {
        // SAFETY: these independent ABI test functions implement the exact fixture.
        unsafe {
            aot::CompiledProgram::new(
                package.aot_ir().fingerprint,
                vec![tests_aot::counter_binding, tests_aot::counter_click],
            )
        }
        .fast_only()
    };
    for budget in [1, 100] {
        let package = compact(&bytes).unwrap();
        let compiled = registration(&package);
        assert!(compiled.is_fast_only());
        let error = match Runtime::new_aot(package, budget, compiled) {
            Ok(_) => panic!("budget {budget} mounted fast-only code"),
            Err(error) => error,
        };
        assert!(
            error.contains("requires an unlimited instruction budget"),
            "{error}"
        );
    }
    let package = compact(&bytes).unwrap();
    let compiled = registration(&package);
    let mut fixed = Runtime::new_aot(package, 0, compiled).unwrap();
    let mut checked = Runtime::new(Package::from_bytes(&bytes).unwrap(), 0).unwrap();
    for command in ["snapshot", "click 2", "reset", "dispose", "reset"] {
        assert_eq!(fixed.command(command), checked.command(command));
    }
}

#[test]
fn fixed_exception_segments_preserve_nested_boundaries_and_unprotected_gaps() {
    // Deliberately ordered by source emission, not nesting or address order.
    static HANDLERS: [aot::Handler; 3] = [
        aot::Handler {
            start: 4,
            end: 7,
            catch_pc: 9,
            register: 1,
        },
        aot::Handler {
            start: 2,
            end: 10,
            catch_pc: 12,
            register: 0,
        },
        aot::Handler {
            start: 14,
            end: 18,
            catch_pc: 19,
            register: 2,
        },
    ];
    static CATCHES: [aot::FixedCatch; 4] = [
        aot::FixedCatch {
            start: 2,
            end: 4,
            handler: 1,
        },
        aot::FixedCatch {
            start: 4,
            end: 7,
            handler: 0,
        },
        aot::FixedCatch {
            start: 7,
            end: 10,
            handler: 1,
        },
        aot::FixedCatch {
            start: 14,
            end: 18,
            handler: 2,
        },
    ];
    let fixed = aot::FixedFunction {
        instructions: 20,
        handlers: &HANDLERS,
        suspensions: &[],
        catches: &CATCHES,
    };
    fixed.validate(20, 3).unwrap();
    let mut ordinary = tests::function(vec![tests::instruction(16, 0, 0, 0); 20], 3);
    ordinary.handlers = HANDLERS
        .iter()
        .map(|h| Handler {
            start: h.start,
            end: h.end,
            catch_pc: h.catch_pc,
            register: h.register,
        })
        .collect();
    prepare_handlers(&mut ordinary).unwrap();
    for pc in 0..20 {
        assert_eq!(fixed.handler_at(pc), ordinary.handler_at[pc], "pc {pc}");
    }
    assert_eq!(fixed.handler_at(usize::MAX), None);
    assert!(fixed.validate(19, 3).is_err());
    assert!(fixed.validate(20, 2).is_err());
}

#[test]
fn compact_fixed_rejects_wrong_registration() {
    let bytes = freeze(encode(&tests::fixture()));
    let valid = compact(bytes).unwrap();
    let metadata = descriptor(bytes).unwrap();
    assert_eq!(metadata.fingerprint, valid.identity.get(&valid));
    let wrong = unsafe {
        aot::CompiledProgram::new(
            metadata.fingerprint ^ 1,
            vec![tests_aot::counter_binding, tests_aot::counter_click],
        )
    };
    assert!(Runtime::new_aot(valid, 100, wrong)
        .err()
        .unwrap()
        .contains("does not match"));
    let package = compact(bytes).unwrap();
    let wrong = unsafe {
        aot::CompiledProgram::new(metadata.fingerprint, vec![tests_aot::counter_binding])
    };
    assert!(Runtime::new_aot(package, 100, wrong)
        .err()
        .unwrap()
        .contains("does not match"));
}

fn async_nested_package() -> Vec<u8> {
    use tests::{function, instruction};
    let mut package = tests_v3::serial_package();
    package.hardware.as_mut().unwrap().uarts.clear();
    package.constants.extend([
        Value::String("rejected".into()),
        Value::String("finally".into()),
    ]);
    package.functions = vec![function(
        vec![
            instruction(0, 0, 8, 0),
            instruction(45, 1, 0, 0),
            instruction(42, 2, 1, 0),
            instruction(16, 2, 0, 0),
            instruction(18, 2, 0, 0),
            instruction(0, 3, 9, 0),
            instruction(18, 3, 0, 0),
            instruction(27, 2, 0, 0),
            instruction(18, 3, 0, 0),
            instruction(16, 3, 0, 0),
        ],
        4,
    )];
    package.functions[0].handlers = vec![
        Handler {
            start: 0,
            end: 8,
            catch_pc: 8,
            register: 3,
        },
        Handler {
            start: 0,
            end: 3,
            catch_pc: 4,
            register: 2,
        },
    ];
    package.callables = Some(vec![None]);
    let mut bytes = encode(&package);
    bytes.extend_from_slice(&1u16.to_le_bytes()); // one async function descriptor
    bytes.extend_from_slice(&[0, 1]); // no captures, async
    bytes[..4].copy_from_slice(b"UVMA");
    bytes[4..6].copy_from_slice(&10u16.to_le_bytes());
    bytes[6..8].copy_from_slice(&10u16.to_le_bytes());
    repair(&mut bytes);
    bytes
}

unsafe extern "C" fn async_nested(ctx: *mut aot::Context) -> i32 {
    use aot::*;
    macro_rules! checked {
        ($call:expr) => {
            let status = $call;
            if status != OK {
                return status;
            }
        };
    }
    let mut pc = uvm_aot_resume_pc(ctx);
    loop {
        checked!(uvm_aot_tick(ctx, 0, pc));
        let status = match pc {
            0 => uvm_aot_const(ctx, 0, 8, 0),
            1 => uvm_aot_promise_reject(ctx, 1, 0, 0),
            2 => return uvm_aot_await(ctx, 2, 1, 0),
            3 => return uvm_aot_return(ctx, 2),
            4 => uvm_aot_log(ctx, 2, 0, 0),
            5 => uvm_aot_const(ctx, 3, 9, 0),
            6 => uvm_aot_log(ctx, 3, 0, 0),
            7 => {
                let status = uvm_aot_throw(ctx, 2);
                if status != THROWN {
                    return status;
                }
                checked!(uvm_aot_catch(ctx, 3));
                OK
            }
            8 => uvm_aot_log(ctx, 3, 0, 0),
            9 => return uvm_aot_return(ctx, 3),
            _ => return TRAP,
        };
        if status != OK {
            return status;
        }
        pc += 1;
    }
}

#[test]
fn compact_fixed_async_rejection_resumes_innermost_catch_and_preserves_finally() {
    let bytes = async_nested_package();
    for budget in [0, 1, 2, 3, 4, 5, 6, 9, 20] {
        let package = compact(&bytes).unwrap();
        assert_eq!(package.functions[0].fixed.unwrap().catches.len(), 2);
        let compiled = unsafe {
            aot::CompiledProgram::new(package.identity.get(&package), vec![async_nested])
        };
        let mut native = Runtime::new_aot(package, budget, compiled).unwrap();
        let mut interpreted = Runtime::new(Package::from_bytes(&bytes).unwrap(), budget).unwrap();
        for _ in 0..2 {
            assert_eq!(
                native.snapshot_json(),
                interpreted.snapshot_json(),
                "initial budget {budget}"
            );
            for _ in 0..3 {
                assert_eq!(
                    native.poll_events(),
                    interpreted.poll_events(),
                    "poll budget {budget}"
                );
                assert_eq!(
                    native.snapshot_json(),
                    interpreted.snapshot_json(),
                    "resume budget {budget}"
                );
            }
            if budget == 0 {
                assert_eq!(native.native.logs, ["rejected", "finally", "rejected"]);
            }
            assert_eq!(native.command("reset"), interpreted.command("reset"));
        }
    }
}

#[test]
fn compact_fixed_native_observes_cancellation_and_matching_checkpoint_bounds() {
    let bytes = encode(&tests::fixture());
    let control = ExecutionControl::default();
    control.cancel();
    let package = compact(&bytes).unwrap();
    let compiled = unsafe {
        aot::CompiledProgram::new(
            package.identity.get(&package),
            vec![tests_aot::counter_binding, tests_aot::counter_click],
        )
    };
    let native = Runtime::new_aot_controlled(package, 0, compiled, control.clone()).unwrap();
    let interpreted =
        Runtime::new_controlled(Package::from_bytes(&bytes).unwrap(), 0, control).unwrap();
    assert!(native.is_faulted());
    assert_eq!(native.snapshot_json(), interpreted.snapshot_json());
}

#[test]
fn fixed_exception_metadata_rejects_overlaps_bad_indices_and_bounds() {
    static HANDLERS: [aot::Handler; 1] = [aot::Handler {
        start: 1,
        end: 8,
        catch_pc: 9,
        register: 0,
    }];
    for catches in [
        vec![aot::FixedCatch {
            start: 1,
            end: 4,
            handler: 1,
        }],
        vec![aot::FixedCatch {
            start: 0,
            end: 4,
            handler: 0,
        }],
        vec![aot::FixedCatch {
            start: 1,
            end: 9,
            handler: 0,
        }],
        vec![aot::FixedCatch {
            start: 1,
            end: 1,
            handler: 0,
        }],
        vec![
            aot::FixedCatch {
                start: 1,
                end: 5,
                handler: 0,
            },
            aot::FixedCatch {
                start: 4,
                end: 7,
                handler: 0,
            },
        ],
        vec![
            aot::FixedCatch {
                start: 5,
                end: 7,
                handler: 0,
            },
            aot::FixedCatch {
                start: 1,
                end: 3,
                handler: 0,
            },
        ],
    ] {
        let metadata = aot::FixedFunction {
            instructions: 10,
            handlers: &HANDLERS,
            suspensions: &[],
            catches: Box::leak(catches.into_boxed_slice()),
        };
        assert!(metadata.validate(10, 1).is_err());
    }
}

#[cfg(all(feature = "fixed-aot", not(target_os = "espidf")))]
#[test]
fn fixed_aot_feature_does_not_disable_host_interpreter() {
    let bytes = encode(&tests::fixture());
    let mut runtime = Runtime::new(Package::from_bytes(&bytes).unwrap(), 100).unwrap();
    assert!(!runtime.is_faulted());
    assert!(runtime.command("click 2").unwrap().contains("Count: 1"));
    runtime.command("reset").unwrap();
    assert!(runtime.snapshot_json().unwrap().contains("Count: 0"));
}

unsafe extern "C" fn scalar_constant(ctx: *mut aot::Context) -> i32 {
    use aot::*;
    let status = uvm_aot_tick(ctx, 0, 0);
    if status != OK {
        return status;
    }
    let status = uvm_aot_const(ctx, 0, 3, 0);
    if status != OK {
        return status;
    }
    let status = uvm_aot_tick(ctx, 0, 1);
    if status != OK {
        return status;
    }
    uvm_aot_return(ctx, 0)
}
unsafe extern "C" fn scalar_constant_adapter(
    _: *const aot::RawScalar,
    result: *mut aot::RawScalar,
) -> i32 {
    *result = aot::RawScalar {
        bits: 0.0f64.to_bits(),
        tag: 11,
        reserved: 0,
    };
    aot::OK
}

#[test]
fn compact_scalar_registration_needs_no_instruction_bytes_and_keeps_descriptor_checks() {
    let mut fixture = tests_v3::serial_package();
    fixture.hardware.as_mut().unwrap().uarts.clear();
    fixture.functions = vec![tests::function(
        vec![
            tests::instruction(0, 0, 3, 0),
            tests::instruction(16, 0, 0, 0),
        ],
        1,
    )];
    let bytes = encode(&fixture);
    let package = compact(&bytes).unwrap();
    let descriptor = aot::ScalarKernel {
        version: aot::SCALAR_KERNEL_VERSION,
        parameters: &[],
        result: 11,
        instructions: 2,
        return_pc: 1,
        depth: 1,
        invoke: scalar_constant_adapter,
    };
    let fingerprint = package.identity.get(&package);
    let compiled = unsafe {
        aot::CompiledProgram::new_with_scalar_kernels(
            fingerprint,
            vec![scalar_constant],
            vec![Some(descriptor)],
        )
    };
    compiled.validate(&package).unwrap();
    let adapter = Box::leak(Box::new(descriptor));
    let adapters = Box::leak(Box::new([Some(&*adapter)]));
    // SAFETY: identical functions and adapters to the owned registration.
    let borrowed = unsafe {
        aot::CompiledProgram::new_with_fixed_kernels(
            fingerprint, &[scalar_constant], adapters, &[],
        )
    };
    borrowed.validate(&package).unwrap();
    assert!(std::ptr::eq(borrowed.scalar_kernels.get(0).unwrap(), adapter));
    assert!(package.functions[0].code.is_empty());
    // The builder proves that return_pc is RETURN; only checked packages, which
    // still hold their instructions, re-check the opcode at registration.
    let mut not_return = descriptor;
    not_return.return_pc = 0;
    not_return.instructions = 1;
    let register = |kernel| unsafe {
        aot::CompiledProgram::new_with_scalar_kernels(
            fingerprint,
            vec![scalar_constant],
            vec![Some(kernel)],
        )
    };
    register(not_return).validate(&package).unwrap();
    let checked = Package::from_bytes(&bytes).unwrap();
    assert!(register(not_return).validate(&checked).is_err());
    register(descriptor).validate(&checked).unwrap();
    for instructions in [0, 1, 3] {
        let mut bad = descriptor;
        bad.instructions = instructions;
        let compiled = unsafe {
            aot::CompiledProgram::new_with_scalar_kernels(
                fingerprint,
                vec![scalar_constant],
                vec![Some(bad)],
            )
        };
        assert!(compiled.validate(&package).is_err());
    }
    let native = Runtime::new_aot(package, 100, compiled).unwrap();
    let interpreted = Runtime::new(Package::from_bytes(&bytes).unwrap(), 100).unwrap();
    assert_eq!(native.snapshot_json(), interpreted.snapshot_json());
}

#[test]
#[cfg(not(target_os = "espidf"))]
fn machine_f64_field_storage_normalizes_only_in_uvm40() {
    let package = |machine: bool, get_kind: u16, set_kind: u16| {
        let mut bytes = typed_package();
        let end = typed_constant_end(&bytes);
        let rep = if machine { 1 } else { 15 };
        if machine {
            bytes[..8].copy_from_slice(b"UVMe\x28\0\x28\0");
        }
        // Replace the startup proof and body. r0 is the null prototype, r1
        // is f64, r2 is the record and r3 gets the checked field value.
        bytes.truncate(bytes.len() - 14);
        let r2 = if machine { [8, 0x80] } else { [0, 0] };
        bytes.extend_from_slice(&[3, 1, 0, 0, 1, 0, 4, 0, 4, 0, rep, 0, r2[0], r2[1], rep, 0, 0, 4, 0, 0]);
        let mut body = vec![4, 0, 6, 0, 0, 0];
        for (op, a, b, lo, hi) in [
            (0, 0, 7, 0, 0), (0, 1, 9, 0, 0), (72, 2, 8, 0, 2),
            (74, 1, 2, 2, set_kind), (73, 3, 2, 2, get_kind), (16, 3, 0, 0, 0),
        ] {
            body.extend_from_slice(&[op, a, b, 0, lo, 0]);
            body.extend_from_slice(&hi.to_le_bytes());
        }
        // Skip the state and function counts and name, replace two instructions.
        bytes.splice(end + 6..end + 12 + 16, body);
        let mut constants = vec![8, 1, 10, 5, 0, b'c', b'o', b'u', b'n', b't'];
        if machine { constants.push(1); } else { constants.extend_from_slice(&[5, 10]); }
        constants.extend_from_slice(&1.5f64.to_le_bytes());
        bytes.splice(end..end, constants);
        bytes[16..18].copy_from_slice(&10u16.to_le_bytes());
        repair(&mut bytes);
        Package::from_bytes(&bytes)
    };
    for (machine, expected) in [(true, 11), (false, 10)] {
        let checked = package(machine, 10, 10).unwrap();
        let ir = checked.aot_ir();
        assert!(matches!(&ir.constants[8], aot::Constant::RecordLayout(fields, _) if fields[0].1 == expected));
        for op in &checked.functions[0].code[3..=4] {
            assert_eq!(op.c, (usize::from(expected) << 16) | 2);
        }
        assert!(!Runtime::new(checked, 100).unwrap().faulted);
    }
    assert!(package(true, 0x10a, 10).is_err());
    assert!(package(true, 10, 0x10a).is_err());
}

#[test]
fn class_layout_header_rejects_zero_ids_bad_counts_unknown_kinds_and_older_packages() {
    let reject = |tag: &[u8], older: bool, message: &str| {
        let mut bytes = typed_package();
        if older {
            bytes.truncate(bytes.len() - 14);
            bytes[..4].copy_from_slice(b"UVMb");
            bytes[4..6].copy_from_slice(&37u16.to_le_bytes());
            bytes[6..8].copy_from_slice(&37u16.to_le_bytes());
            repair(&mut bytes);
        }
        // Keep all existing constant indexes by appending to the wire pool.
        let old = Package::from_bytes(&bytes).unwrap().aot_ir().constants;
        let end = old.iter().fold(18, |at, literal| at + match literal {
            aot::Constant::Null | aot::Constant::Undefined => 1,
            aot::Constant::Number(_) => 9,
            aot::Constant::Bool(_) => 2,
            aot::Constant::String(s) => 5 + s.len(),
            _ => panic!("unexpected fixture constant"),
        });
        bytes.splice(end..end, tag.iter().copied());
        bytes[16..18].copy_from_slice(&((old.len() + 1) as u16).to_le_bytes());
        repair(&mut bytes);
        assert!(Package::from_bytes(&bytes).unwrap_err().contains(message));
        assert!(Package::from_bytes_with_fixed_image(bytes, &[], &[]).unwrap_err().contains(message));
    };
    reject(&[8, 0x80], false, "field count");
    reject(&[8, 0xc1], false, "field count");
    reject(&[8, 0x81, 0, 0, 1, 1, 0, b'a'], false, "class ID");
    reject(&[8, 0x81, 1, 0, 14, 1, 0, b'a'], false, "invalid packed record field kind");
    reject(&[8, 0x81, 1, 0, 1, 1, 0, b'a'], true, "require UVM38");
}

#[test]
fn fixed_layouts_omit_key_bytes_and_borrow_checked_aligned_offsets() {
    use aot::{FixedExecution, FixedField, FixedLayout};
    static FIRST: &[FixedField] = &[
        FixedField::new("a", 1, 0),
        FixedField::new("b", 11, 8),
        FixedField::new("c", 12, 16),
    ];
    static SECOND: &[FixedField] = &[FixedField::new("d", 3, 0), FixedField::new("e", 13, 0)];
    static LAYOUTS: &[FixedLayout] = &[FixedLayout::new(FIRST), FixedLayout::with_class(SECOND, 0x12fe)];
    let mut bytes = typed_package();
    let ir = Package::from_bytes(&bytes).unwrap().aot_ir();
    let mut end = 18;
    for constant in &ir.constants {
        end += match constant {
            aot::Constant::Null | aot::Constant::Undefined => 1,
            aot::Constant::Number(_) => 9,
            aot::Constant::Bool(_) => 2,
            aot::Constant::String(s) => 5 + s.len(),
            _ => panic!("unexpected fixture constant"),
        };
    }
    let layouts = [
        8, 3, 1, 1, 0, b'a', 11, 1, 0, b'b', 12, 1, 0, b'c',
        8, 0x82, 0xfe, 0x12, 3, 1, 0, b'd', 13, 1, 0, b'e',
    ];
    let old_len = image(&bytes).len();
    bytes.splice(end..end, layouts);
    bytes[16..18].copy_from_slice(&((ir.constants.len() + 2) as u16).to_le_bytes());
    repair(&mut bytes);
    let checked = Package::from_bytes(&bytes).unwrap();
    let stripped = image(&bytes);
    assert_eq!(stripped.len(), old_len + 2); // Only the tags remain.
    assert!(matches!(checked.aot_ir().constants.last(), Some(aot::Constant::RecordLayout(_, 0x12fe))));
    let probe = descriptor(&bytes).unwrap();
    assert_eq!(probe.layouts[1].layout.class_id, 0x12fe);
    assert!(probe.layouts[1].layout.mixed());

    // Keep every other byte and instruction identical. Both identities
    // must distinguish even a change in the high byte of a class ID.
    let mut other = bytes.clone();
    other[end + 17] ^= 1;
    repair(&mut other);
    let other = Package::from_bytes(&other).unwrap();
    assert_ne!(checked.aot_ir().fingerprint, other.aot_ir().fingerprint);
    assert_ne!(checked.aot_typed_fingerprint().unwrap(), other.aot_typed_fingerprint().unwrap());
    let registration = |layouts| Box::leak(Box::new(FixedExecution {
        fingerprint: probe.fingerprint,
        functions: probe.functions,
        strings: probe.strings,
        patterns: probe.patterns,
        layouts,
    }));
    let fixed = load_image(stripped, registration(LAYOUTS)).unwrap();
    assert_eq!(fixed.aot_ir().constants, checked.aot_ir().constants);
    for (index, linked) in LAYOUTS.iter().enumerate() {
        let Value::RecordLayout(layout) = &fixed.constants[ir.constants.len() + index] else {
            panic!("missing layout");
        };
        assert!(std::ptr::eq(&**layout, &linked.layout));
        assert_eq!(layout.byte_len(), [24, 8][index]);
    }
    let descriptor = registration(LAYOUTS);
    let constants = Box::leak(Box::new(aot::FixedConstants::<10>::from_tables(
        stripped, descriptor.strings, descriptor.layouts,
    )));
    // SAFETY: stripped and descriptor were both produced from the verified
    // image and ordered layout list above.
    let flashed = unsafe {
        Package::from_fixed_aot_with_constants(stripped, descriptor, &[], &[], constants)
    }.unwrap();
    assert_eq!(flashed.constants.capacity(), 0);
    assert!(std::ptr::eq(flashed.constants(), constants.linked().values));
    assert_eq!(flashed.aot_ir().constants, checked.aot_ir().constants);
    assert!(load_image(stripped, registration(&LAYOUTS[..1])).unwrap_err()
        .contains("layout count mismatch"));
    assert!(load_image(image(&typed_package()), registration(LAYOUTS)).unwrap_err()
        .contains("layout count mismatch"));
    // A malformed key in the package must still fail on the host.
    bytes[end + 9] = b'a';
    repair(&mut bytes);
    assert!(Package::from_bytes_with_fixed_image(bytes, &[], &[]).unwrap_err()
        .contains("duplicate packed record field"));
}

// v5 replaces a four-byte length with a four-aligned twenty-byte header.
fn literal_growth(bytes: &[u8]) -> usize {
    let mut at = 18usize;
    let mut growth = 0;
    for constant in Package::from_bytes(bytes).unwrap().aot_ir().constants {
        at += 1;
        at += match constant {
            aot::Constant::Null | aot::Constant::Undefined => 0,
            aot::Constant::Number(_) => 8,
            aot::Constant::Bool(_) => 1,
            aot::Constant::String(s) => {
                let pad = at.next_multiple_of(4) - at;
                growth += 16 + pad;
                pad + 20 + s.len()
            }
            _ => panic!("unexpected fixture constant"),
        };
    }
    growth
}

fn typed_constant_end(bytes: &[u8]) -> usize {
    let constants = Package::from_bytes(bytes).unwrap().aot_ir().constants;
    assert_eq!(constants.len(), 8);
    let mut end = 18;
    for constant in &constants {
        end += match constant {
            aot::Constant::Null | aot::Constant::Undefined => 1,
            aot::Constant::Number(_) => 9,
            aot::Constant::Bool(_) => 2,
            aot::Constant::String(s) => 5 + s.len(),
            _ => panic!("unexpected fixture constant"),
        };
    }
    end
}

#[test]
fn fixed_regexp_uses_one_immutable_table_with_private_match_state() {
    use aot::{FixedRegExp, FixedRegExpOp as Op};
    static PATTERNS: &[FixedRegExp] = &[FixedRegExp::new(
        "a", 1, 0, 1, &[Op::new(0, 0, 0, 0), Op::new(1, 0, 0, 0)],
        &[std::borrow::Cow::Borrowed(&[(97, 97)])],
    )];
    let mut bytes = typed_package();
    let end = typed_constant_end(&bytes);
    let tag = end + literal_growth(&bytes);
    let wire = PATTERNS[0].0.encode();
    let mut row = vec![7];
    row.extend_from_slice(&(wire.len() as u32).to_le_bytes());
    row.extend_from_slice(&wire);
    bytes.splice(end..end, row);
    bytes[16..18].copy_from_slice(&9u16.to_le_bytes());
    repair(&mut bytes);
    let checked = Package::from_bytes(&bytes).unwrap();
    let stripped = image(&bytes);
    assert_eq!(stripped[tag], 7);
    assert!(!stripped.windows(4).any(|s| s == b"RXP1"));
    let d = descriptor(&bytes).unwrap();
    let registration = |patterns| Box::leak(Box::new(aot::FixedExecution {
        patterns, ..*d
    }));
    assert!(load_image(stripped, registration(&[])).unwrap_err().contains("pattern count"));
    let linked = registration(PATTERNS);
    let pool = Box::leak(Box::new(aot::FixedConstants::<9>::from_descriptors(
        stripped, linked.strings, linked.layouts, linked.patterns,
    )));
    // SAFETY: the fixed tables describe the checked source above.
    let fixed = unsafe {
        Package::from_fixed_aot_with_constants(stripped, linked, &[], &[], pool)
    }.unwrap();
    assert!(fixed.constants.is_empty());
    assert_eq!(checked.aot_ir().constants, fixed.aot_ir().constants);
    let Value::RegExpProgram(program) = &fixed.constants()[8] else { panic!() };
    assert!(std::ptr::eq(&**program, &PATTERNS[0].0));
    assert_eq!(checked.constants()[8].string_bytes(), fixed.constants()[8].string_bytes());
    assert_eq!(pool.linked().prefix.string_bytes, checked.constants().iter().map(Value::string_bytes).sum::<usize>());
    assert_eq!(program.find("xa", 0, false, false, || Ok(())).unwrap().unwrap().start, 1);
    let mut first = regexp::Instance::new(program.clone());
    let second = regexp::Instance::new(program.clone());
    first.last_index = Value::Number(1.0);
    assert_ne!(first.last_index, second.last_index);
}

#[test]
fn checked_owner_job_selection_scans_nested_bodies_separately_from_await() {
    let mut package = Package::from_bytes(&typed_package()).unwrap();
    assert!(package.description_json().contains("\"ownerJobs\":{\"timers\":false,\"reactions\":false}"));
    for (opcode, timers, reactions) in [(42, false, false), (46, true, false), (47, false, false), (59, false, true)] {
        package.functions.push(crate::tests::function(vec![crate::tests::instruction(opcode, 0, 0, 0)], 1));
        let jobs = format!("\"ownerJobs\":{{\"timers\":{timers},\"reactions\":{reactions}}}");
        assert!(package.description_json().contains(&jobs));
        package.functions.pop();
    }
}

#[test]
fn fixed_schema_wire_points_into_image_and_matches_checked_storage() {
    let mut bytes = typed_package();
    let end = typed_constant_end(&bytes);
    let tag = end + literal_growth(&bytes);
    let wire = [1, 0, 2, 0, 8, 2, 0, b'o', b'k', 6, 1, 0, 1, 0, b'x', 0, 0, 0];
    let mut constant = vec![10];
    constant.extend_from_slice(&(wire.len() as u32).to_le_bytes());
    constant.extend_from_slice(&wire);
    bytes.splice(end..end, constant);
    bytes[16..18].copy_from_slice(&9u16.to_le_bytes());
    repair(&mut bytes);
    let checked = Package::from_bytes(&bytes).unwrap();
    let linked = image(&bytes);
    let fixed = load_image(linked, descriptor(&bytes).unwrap()).unwrap();
    let Some(Value::JsonSchema(borrowed)) = fixed.constants.last() else { panic!() };
    let Some(Value::JsonSchema(owned)) = checked.constants.last() else { panic!() };
    assert!(linked.as_ptr_range().contains(&borrowed.bytes().as_ptr()));
    assert_eq!(borrowed.bytes(), wire);
    assert_eq!(borrowed.storage_bytes(), owned.storage_bytes());
    assert_eq!(fixed.aot_ir().constants, checked.aot_ir().constants);

    use aot::{FixedJsonAction, FixedJsonNode as N, FixedJsonSchema as S};
    let field = S::field("x", 0, 0, 0, FixedJsonAction::Plain);
    let nodes = Box::leak(Box::new([
        N::TextValue("ok"),
        N::Object { fields: Box::leak(Box::new([field])), direct: None, layout: None },
    ]));
    let plan = S::new(linked, tag + 5, wire.len(), 3, nodes);
    let plans = Box::leak(Box::new([plan]));
    let d = descriptor(&bytes).unwrap();
    // SAFETY: these plans reproduce the verified two-node schema above.
    let prepared = unsafe {
        Package::from_fixed_aot_with_schemas(linked, d, &[], &[], plans)
    }.unwrap();
    assert_eq!(prepared.aot_ir().constants, checked.aot_ir().constants);
    let Some(Value::JsonSchema(materialized)) = prepared.constants.last() else { panic!() };
    assert_eq!(materialized.storage_bytes(), owned.storage_bytes());
    assert_eq!(materialized.bytes().as_ptr(), plans[0].wire.as_ptr());

    let pool = Box::leak(Box::new(aot::FixedConstants::<9>::from_plans(
        linked, d.strings, d.layouts, d.patterns, plans,
    )));
    // SAFETY: exact same verified fixture and static registration.
    let owner = unsafe {
        Package::from_fixed_aot_with_constants(linked, d, &[], &[], pool)
    }.unwrap();
    assert_eq!(owner.constants.capacity(), 0);
    assert_eq!(owner.aot_ir().constants, checked.aot_ir().constants);
    assert_eq!(owner.assets.schemas.len(), 1);
    assert!(owner.description_json().contains("json-decode"));
    let slot = owner.constants().last().unwrap();
    assert_eq!(slot.string_bytes(), owned.storage_bytes());
    assert_eq!(pool.linked().prefix.string_bytes, checked.constants().iter().map(Value::string_bytes).sum::<usize>());
    assert!(std::ptr::eq(slot.schema(&owner.assets).unwrap(), &owner.assets.schemas[0]));
    assert!(slot.schema(&Assets::default()).is_none());
    #[cfg(feature = "threading")]
    {
        let shared = owner.assets.worker_pool.unwrap();
        let worker_pool = shared.worker_pool();
        assert!(std::ptr::eq(worker_pool.values, owner.constants()));
        let mut other = Assets::default();
        worker_pool.attach(&mut other);
        assert!(!std::ptr::eq(&owner.assets.schemas[0], &other.schemas[0]));
        assert_eq!(slot.schema(&other).unwrap().bytes(), wire);
        assert!(std::ptr::eq(other.schemas[0].bytes(), plans[0].wire));
        assert!(other.worker_pool.is_some());
    }
    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        aot::FixedConstants::<9>::from_plans(linked, d.strings, d.layouts, d.patterns, &[])
    })).is_err());
    let mut truncated = linked.to_vec();
    truncated[tag + 1..tag + 5].copy_from_slice(&65536u32.to_le_bytes());
    assert!(load_image(freeze(truncated), descriptor(&bytes).unwrap()).is_err());
}

#[test]
fn linked_text_borrows_static_records_and_rejects_inconsistent_tables() {
    let bytes = typed_package();
    let linked = image(&bytes);
    let probe = descriptor(&bytes).unwrap();
    let strings = aot::FixedString::leak_for_probe(linked).unwrap();
    let registration = |strings| Box::leak(Box::new(aot::FixedExecution {
        fingerprint: probe.fingerprint,
        functions: probe.functions,
        layouts: probe.layouts,
        patterns: probe.patterns,
        strings,
    }));
    let fixed = load_image(linked, registration(strings)).unwrap();
    let text = fixed.constants.iter().find_map(|value| match value {
        Value::String(text) if !text.is_empty() => Some(text), _ => None,
    }).unwrap();
    assert!(strings.iter().any(|literal| Str::fixed(literal).as_ptr() == text.as_ptr()));
    assert!(strings.iter().any(|literal| Str::fixed(literal).as_ptr() == fixed.functions[0].name.as_ptr()));
    assert!(load_image(linked, registration(&[])).unwrap_err().contains("string count mismatch"));

    // Tags 7 and 8 have no payload in the linked image. BigInt and schemas
    // use distinct lengths and an astral character requires two UTF-16 units.
    let mut prefix = vec![0; 16];
    prefix.extend_from_slice(&[5, 0, 8, 6, 0, 1, 0, 9, 7, 10, 5, 0, 0, 0, 1, 0, 1, 0, 0, 3, 4, 0, 0, 0]);
    prefix.extend_from_slice("\u{1f680}".as_bytes());
    let linked = freeze(text::align_literals(prefix).unwrap());
    let strings = aot::FixedString::leak_for_probe(linked).unwrap();
    assert_eq!(strings.len(), 1);
    assert_eq!(Str::fixed(&strings[0]).utf16_len(), 2);
    let (payload, _) = aot::FixedString::spans(linked).unwrap()[0];
    let header = payload - 20;
    assert_eq!(header % 4, 0);
    for offset in [0, 3, 4, 6, 8, 12, 16, 19, 20] {
        let mut corrupt = linked.to_vec();
        corrupt[header + offset] ^= 1;
        assert!(aot::FixedString::spans(&corrupt).is_err(), "offset {offset}");
    }
    let mut shifted = vec![0];
    shifted.extend_from_slice(linked);
    let copy = aot::FixedString::leak_for_probe(&freeze(shifted)[1..]).unwrap();
    assert_eq!(Str::fixed(&copy[0]), Str::fixed(&strings[0]));
    for end in 0..linked.len() {
        assert!(aot::FixedString::spans(&linked[..end]).is_err());
    }
}
