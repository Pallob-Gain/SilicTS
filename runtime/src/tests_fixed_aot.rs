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

// Build descriptors from the checked public IR, independently of the generator.
// Tests leak immutable fixture data to model a linked firmware's static lifetime.
pub(super) fn compact(bytes: &[u8]) -> Result<Package> {
    let checked = Package::from_bytes(bytes)?;
    let ir = checked.aot_ir();
    let functions: Vec<aot::FixedFunction> = ir
        .functions
        .iter()
        .map(|function| {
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
                catches: Box::leak(catches.into_boxed_slice()),
            }
        })
        .collect();
    let metadata = Box::leak(Box::new(aot::FixedExecution {
        version: aot::FIXED_EXECUTION_VERSION,
        abi_version: aot::ABI_VERSION,
        fingerprint: ir.fingerprint,
        functions: Box::leak(functions.into_boxed_slice()),
    }));
    let bytes = freeze(bytes.to_vec());
    // SAFETY: the ordinary loader above accepted this exact immutable fixture;
    // all descriptor entries are derived from its unchanged inspection IR.
    unsafe {
        Package::from_fixed_aot_execution_with_registries(
            bytes,
            bytes.len(),
            crc32(bytes),
            metadata,
            &[],
            &[],
        )
    }
}

#[test]
fn compact_fixed_execution_borrows_code_and_exception_tables() {
    for bytes in [
        encode(&tests::fixture()),
        encode(&tests_v3::serial_package()),
        encode(&tests_aot::exception_package()),
        policy_package(true),
        encode(&tests_v5::images()),
    ] {
        let checked = Package::from_bytes(&bytes).unwrap();
        let package = compact(&bytes).unwrap();
        assert_eq!(package.description_json(), checked.description_json());
        assert_eq!(
            format!("{:?}", package.aot_ir()),
            format!("{:?}", checked.aot_ir())
        );
        for (function, checked_function) in package.functions.iter().zip(&checked.functions) {
            assert!(function.code.is_empty());
            assert!(function.handlers.is_empty());
            assert!(function.handler_at.is_empty());
            assert_eq!(function.instruction_count, checked_function.code.len());
            assert_eq!(function.fixed_code.len(), function.instruction_count * 8);
            let metadata = function.fixed.unwrap();
            if checked_function.handlers.is_empty() {
                assert!(metadata.catches.is_empty());
            }
            let cloned = function.clone();
            assert!(std::ptr::eq(cloned.fixed.unwrap(), metadata));
            assert!(std::ptr::eq(cloned.fixed_code, function.fixed_code));
        }
        assert!(Runtime::new(package, 100)
            .err()
            .unwrap()
            .contains("requires matching native"));
    }
}

#[test]
fn compact_fixed_assets_remain_lazy_and_immutable() {
    let package = compact(&encode(&tests_v5::images())).unwrap();
    assert!(package.assets.items[0].data.is_empty());
    assert_eq!(package.read_asset(0).unwrap(), vec![0, 255, 128, 64]);
    assert!(package.assets.items[0].data.is_empty());
    assert!(package.assets.static_package_bytes.is_some());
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
fn compact_fixed_rejects_changed_identity_and_wrong_registration() {
    let bytes = freeze(encode(&tests::fixture()));
    let valid = compact(bytes).unwrap();
    let functions = Box::leak(
        valid
            .functions
            .iter()
            .map(|f| aot::FixedFunction {
                instructions: f.instruction_count as u32,
                handlers: f.fixed.unwrap().handlers,
                catches: f.fixed.unwrap().catches,
            })
            .collect::<Vec<_>>()
            .into_boxed_slice(),
    );
    let metadata = Box::leak(Box::new(aot::FixedExecution {
        version: aot::FIXED_EXECUTION_VERSION,
        abi_version: aot::ABI_VERSION,
        fingerprint: valid.identity.get(&valid),
        functions,
    }));
    // SAFETY: the immutable fixture and descriptor were verified above. An
    // intentionally wrong external identity must fail before trusted decoding.
    for (length, checksum) in [
        (bytes.len() + 1, crc32(bytes)),
        (bytes.len(), crc32(bytes) ^ 1),
    ] {
        let error = unsafe {
            Package::from_fixed_aot_execution_with_registries(
                bytes,
                length,
                checksum,
                metadata,
                &[],
                &[],
            )
        }
        .unwrap_err();
        assert!(error.contains("identity mismatch"));
    }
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
fn compact_scalar_registration_reads_borrowed_return_and_keeps_descriptor_checks() {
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
    assert!(package.functions[0].code.is_empty());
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
