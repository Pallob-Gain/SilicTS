// uVM calls and native-binding fixtures. Project license not yet selected.
// The encoder is independent of the TypeScript producer.
use super::hardware::Gpio;
use super::native::Import;
use super::tests::{encode, function, instruction};
use super::tests_package::{repair, sections};
use super::tests_v3::serial_package;
use super::tests_v5::images;
use super::*;

fn args(base: usize, count: usize) -> usize {
    base | (count << 16)
}

fn package(
    code: Vec<Instruction>,
    registers: usize,
    helpers: Vec<(Vec<Instruction>, usize, usize)>,
) -> Package {
    let mut package = serial_package();
    package.functions = vec![function(code, registers)];
    let mut callables = vec![None];
    for (code, registers, arity) in helpers {
        package.functions.push(function(code, registers));
        callables.push(Some(arity));
    }
    package.callables = Some(callables);
    package
}

fn mount(package: &Package, budget: u64) -> Runtime {
    Runtime::new(Package::from_bytes(&encode(package)).unwrap(), budget).unwrap()
}

fn identity() -> Package {
    package(
        vec![
            instruction(0, 0, 5, 0),
            instruction(33, 0, 1, args(0, 1)),
            instruction(18, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
        vec![(vec![instruction(16, 0, 0, 0)], 1, 1)],
    )
}

#[test]
fn calls_initialize_parameters_preserve_overlapping_destinations_and_track_helper_reads() {
    let package = identity();
    let bytes = encode(&package);
    let metadata = Package::from_bytes(&bytes).unwrap().description_json();
    assert!(metadata.contains("\"callables\":[{\"function\":1,\"arity\":1}]"));
    assert!(metadata.contains("\"nativeImports\":[]"));
    let runtime = mount(&package, 100);
    assert!(!runtime.is_faulted());
    assert_eq!(runtime.native.logs, ["1"]);
    assert_eq!(runtime.metrics.instructions, 5);

    let mut reactive = images();
    reactive.functions[0] = function(vec![instruction(33, 0, 3, 0), instruction(16, 0, 0, 0)], 1);
    reactive.functions.push(function(
        vec![instruction(33, 0, 4, 0), instruction(16, 0, 0, 0)],
        1,
    ));
    reactive.functions.push(function(
        vec![instruction(1, 0, 0, 0), instruction(16, 0, 0, 0)],
        1,
    ));
    reactive.callables = Some(vec![None, None, None, Some(0), Some(0)]);
    let mut runtime = mount(&reactive, 100);
    assert_eq!(runtime.widgets[1].text, "0");
    assert_eq!(runtime.dependencies[0], [1]);
    runtime.command("click 2").unwrap();
    assert_eq!(runtime.widgets[1].text, "1");
    assert_eq!(runtime.metrics.bindings_evaluated, 1);
}

#[test]
fn explicit_throws_unwind_call_sites_through_finalizers_preserving_error_identity() {
    let mut package = package(
        vec![
            instruction(0, 0, 8, 0),
            instruction(23, 0, 0, 0),
            instruction(0, 1, 9, 0),
            instruction(33, 1, 1, args(0, 1)),
            instruction(16, 1, 0, 0),
            instruction(18, 1, 0, 0),
            instruction(9, 3, 0, 2),
            instruction(18, 3, 0, 0),
            instruction(18, 2, 0, 0),
            instruction(16, 2, 0, 0),
        ],
        4,
        vec![
            (
                vec![
                    instruction(33, 2, 2, args(0, 1)),
                    instruction(16, 2, 0, 0),
                    instruction(0, 2, 10, 0),
                    instruction(18, 2, 0, 0),
                    instruction(27, 1, 0, 0),
                ],
                3,
                1,
            ),
            (vec![instruction(27, 0, 0, 0)], 1, 1),
        ],
    );
    package.constants.extend([
        Value::String("problem".into()),
        Value::String("before".into()),
        Value::String("cleanup".into()),
        Value::String("inner".into()),
    ]);
    package.functions[2].name = "inner".into();
    package.functions[0].handlers.push(Handler {
        start: 3,
        end: 4,
        catch_pc: 5,
        register: 2,
    });
    package.functions[1].handlers.push(Handler {
        start: 0,
        end: 1,
        catch_pc: 2,
        register: 1,
    });
    let runtime = mount(&package, 100);
    assert!(!runtime.is_faulted());
    assert_eq!(
        runtime.native.logs,
        ["cleanup", "before", "true", "Error: problem"]
    );

    // A fatal trap in a nested callee cannot enter either caller cleanup/catch.
    package.functions[2] = function(
        vec![
            instruction(0, 0, 5, 0),
            instruction(24, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    package.functions[2].name = "inner".into();
    let runtime = mount(&package, 100);
    assert!(runtime.is_faulted());
    assert_eq!(runtime.failure.as_ref().unwrap().kind, "runtime");
    assert_eq!(runtime.failure.as_ref().unwrap().function, "inner");
    assert_eq!(runtime.failure.as_ref().unwrap().pc, 1);
    assert!(runtime.native.logs.is_empty());
    assert!(runtime.native.serial.is_empty());
}

#[test]
fn call_exception_edges_do_not_initialize_destinations_and_all_operands_are_verified() {
    for (a, b, c) in [
        (0, 0, args(0, 1)),
        (0, 2, args(0, 1)),
        (1, 1, args(0, 1)),
        (0, 1, 0),
        (0, 1, args(0, 33)),
        (0, 1, args(1, 1)),
    ] {
        let mut package = identity();
        package.functions[0].code[1] = instruction(33, a, b, c);
        assert!(
            Package::from_bytes(&encode(&package)).is_err(),
            "{a}/{b}/{c}"
        );
    }
    let mut uninitialized = identity();
    uninitialized.functions[0] = function(
        vec![
            instruction(0, 0, 5, 0),
            instruction(33, 1, 1, args(0, 1)),
            instruction(16, 1, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        3,
    );
    uninitialized.functions[0].handlers.push(Handler {
        start: 1,
        end: 2,
        catch_pc: 3,
        register: 2,
    });
    assert!(Package::from_bytes(&encode(&uninitialized))
        .unwrap_err()
        .contains("uninitialized register"));
    uninitialized.functions[0].code[3] = instruction(16, 2, 0, 0);
    assert!(Package::from_bytes(&encode(&uninitialized)).is_ok());
    let mut missing_parameter = identity();
    missing_parameter.functions[1] = function(vec![instruction(16, 1, 0, 0)], 2);
    assert!(Package::from_bytes(&encode(&missing_parameter))
        .unwrap_err()
        .contains("uninitialized register"));
    for arity in [2, 33] {
        let mut package = identity();
        package.callables.as_mut().unwrap()[1] = Some(arity);
        assert!(Package::from_bytes(&encode(&package))
            .unwrap_err()
            .contains("callable arity"));
    }
    let mut root = identity();
    root.callables.as_mut().unwrap()[0] = Some(0);
    assert!(Package::from_bytes(&encode(&root))
        .unwrap_err()
        .contains("application callback"));
    let mut no_args = package(
        vec![instruction(33, 0, 1, 1), instruction(16, 0, 0, 0)],
        1,
        vec![(
            vec![instruction(0, 0, 7, 0), instruction(16, 0, 0, 0)],
            1,
            0,
        )],
    );
    assert!(Package::from_bytes(&encode(&no_args)).is_err());
    no_args.functions[0].code[0].c = 0;
    assert!(Package::from_bytes(&encode(&no_args)).is_ok());
}

// A worker enters functions only through a value or a call that names them. The
// stack planner leaves startup out for a worker because no code can name it.
#[test]
fn no_instruction_can_name_startup() {
    // CALL, CLOSURE, ASYNC_CALL and GENERATOR.
    for opcode in [33, 36, 41, 61] {
        for (startup, accepted) in [(0, true), (2, false)] {
            let mut package = package(
                vec![instruction(0, 0, 1, 0), instruction(16, 0, 0, 0)],
                1,
                vec![(
                    vec![instruction(opcode, 0, 2, 0), instruction(16, 0, 0, 0)],
                    1,
                    0,
                )],
            );
            package.functions.push(package.functions[0].clone());
            package.functions[2].is_async = opcode == 41;
            package.functions[2].is_generator = opcode == 61;
            package
                .callables
                .as_mut()
                .unwrap()
                .push(accepted.then_some(0));
            package.startup = Some(startup);
            let loaded = Package::from_bytes(&encode(&package));
            assert_eq!(loaded.is_ok(), accepted, "{opcode} {:?}", loaded.err());
            if let Ok(package) = loaded {
                assert!(package
                    .description_json()
                    .contains(&format!(",\"startup\":{startup},")));
                continue;
            }
            // Declaring it callable does not help.
            package.callables.as_mut().unwrap()[2] = Some(0);
            assert!(Package::from_bytes(&encode(&package))
                .unwrap_err()
                .contains("application callback or startup"));
        }
    }
}

#[test]
fn recursive_frames_and_storage_use_shared_bounds_and_fatal_errors_bypass_handlers() {
    let mut countdown = package(
        vec![
            instruction(0, 0, 8, 0),
            instruction(33, 1, 1, args(0, 1)),
            instruction(16, 1, 0, 0),
            instruction(0, 1, 9, 0),
            instruction(18, 1, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        2,
        vec![(
            vec![
                instruction(0, 1, 3, 0),
                instruction(9, 2, 0, 1),
                instruction(15, 2, 0, 4),
                instruction(16, 0, 0, 0),
                instruction(0, 1, 5, 0),
                instruction(5, 0, 0, 1),
                instruction(33, 0, 1, args(0, 1)),
                instruction(16, 0, 0, 0),
            ],
            3,
            1,
        )],
    );
    countdown
        .constants
        .extend([Value::Number(30.0), Value::String("caught".into())]);
    countdown.functions[0].handlers.push(Handler {
        start: 1,
        end: 2,
        catch_pc: 3,
        register: 1,
    });
    let runtime = mount(&countdown, 1000);
    assert!(!runtime.is_faulted());
    assert_eq!(runtime.metrics.instructions, 217);
    countdown.constants[8] = Value::Number(31.0);
    let runtime = mount(&countdown, 1000);
    assert!(runtime
        .failure
        .as_ref()
        .unwrap()
        .message
        .contains("32 frames"));
    assert!(runtime.native.logs.is_empty());
    countdown.constants[8] = Value::Number(30.0);
    let runtime = mount(&countdown, 20);
    assert_eq!(runtime.metrics.instructions, 20);
    assert!(runtime.failure.as_ref().unwrap().message.contains("budget"));
    assert!(runtime.native.logs.is_empty());

    let mut storage = package(
        vec![
            instruction(0, 0, 8, 0),
            instruction(33, 1, 1, args(0, 1)),
            instruction(16, 1, 0, 0),
        ],
        2,
        vec![(
            vec![
                instruction(3, 1, 0, 0),
                instruction(3, 2, 0, 0),
                instruction(33, 3, 1, args(0, 1)),
                instruction(16, 3, 0, 0),
            ],
            4,
            1,
        )],
    );
    storage
        .constants
        .push(Value::String("x".repeat(MAX_STRING_BYTES).into()));
    let runtime = mount(&storage, 1000);
    assert!(runtime
        .failure
        .as_ref()
        .unwrap()
        .message
        .contains("live string storage"));
    assert!(runtime.metrics.instructions < 100);
    assert!(runtime.native.serial.is_empty());
}

fn gpio_package() -> Package {
    let mut package = package(
        vec![
            instruction(34, 0, 0, 0),
            instruction(34, 1, 0, 0),
            instruction(9, 2, 0, 1),
            instruction(18, 2, 0, 0),
            instruction(0, 1, 8, 0),
            instruction(33, 2, 1, args(0, 2)),
            instruction(9, 2, 0, 2),
            instruction(18, 2, 0, 0),
            instruction(35, 2, 0, args(0, 1)),
            instruction(18, 2, 0, 0),
            instruction(35, 2, 1, args(0, 2)),
            instruction(18, 2, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        3,
        vec![(
            vec![instruction(35, 2, 1, args(0, 2)), instruction(16, 0, 0, 0)],
            3,
            2,
        )],
    );
    package.native_imports = vec![Import::GpioRead, Import::GpioWrite];
    package.constants.push(Value::Bool(true));
    package.hardware.as_mut().unwrap().gpios = vec![
        Gpio {
            pin: 2,
            direction: 1,
            initial: false,
            pull: 0,
        },
        Gpio {
            pin: 3,
            direction: 0,
            initial: true,
            pull: 1,
        },
    ];
    package
}

#[test]
fn native_gpio_imports_use_per_mount_opaque_identities_and_output_permissions() {
    let package = gpio_package();
    let mut runtime = mount(&package, 1000);
    assert!(!runtime.is_faulted());
    assert_eq!(runtime.native.logs, ["true", "true", "true", "null"]);
    assert_eq!(runtime.native.gpio_values, [true, true]);
    let old = Value::Gpio(runtime.native.gpio_handles[0].clone());
    runtime.command("reset").unwrap();
    assert!(
        native::invoke(Import::GpioRead, &[&old], &mut runtime.native,)
            .unwrap_err()
            .contains("stale")
    );
    runtime.command("dispose").unwrap();
    assert!(runtime.native.gpio_handles.is_empty());
    assert!(native::invoke(Import::GpioRead, &[&old], &mut runtime.native,).is_err());
    for (first, value, expected) in [
        (instruction(0, 0, 5, 0), 8, "opaque GPIO handle"),
        (instruction(34, 0, 1, 0), 8, "output handle"),
        (instruction(34, 0, 0, 0), 5, "boolean"),
    ] {
        let mut invalid = gpio_package();
        invalid.functions[0] = function(
            vec![
                first,
                instruction(0, 1, value, 0),
                instruction(35, 2, 1, args(0, 2)),
                instruction(16, 2, 0, 0),
                instruction(18, 2, 0, 0),
                instruction(16, 2, 0, 0),
            ],
            3,
        );
        invalid.functions[0].handlers.push(Handler {
            start: 2,
            end: 3,
            catch_pc: 4,
            register: 2,
        });
        let runtime = mount(&invalid, 100);
        assert!(runtime.failure.as_ref().unwrap().message.contains(expected));
        assert!(runtime.native.logs.is_empty());
        assert!(runtime.native.gpio_handles.is_empty());
    }
    let mut invalid = gpio_package();
    invalid.states.push(State {
        name: "count".into(),
        initial: Value::Null,
    });
    invalid.functions[0] = function(
        vec![
            instruction(34, 0, 0, 0),
            instruction(2, 0, 0, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    );
    assert!(mount(&invalid, 100)
        .failure
        .as_ref()
        .unwrap()
        .message
        .contains("handles cannot be stored"));
}

#[test]
fn native_import_metadata_and_call_opcodes_reject_malformed_packages() {
    let package = gpio_package();
    let mut duplicate = gpio_package();
    duplicate.native_imports.push(Import::GpioRead);
    assert!(Package::from_bytes(&encode(&duplicate))
        .unwrap_err()
        .contains("duplicate native import"));
    // Two imports: a length, the name and a version each.
    let mut wire = sections(&package);
    let table = wire.section("imports").clone();
    let end = table.len();
    wire.section("imports")[end - 2..].copy_from_slice(&2u16.to_le_bytes());
    assert!(Package::from_bytes(&wire.bytes())
        .unwrap_err()
        .contains("unsupported native import"));
    let name = end - 2 - b"uvm.gpio.write".len();
    *wire.section("imports") = table.clone();
    wire.section("imports")[name] = b'x';
    assert!(Package::from_bytes(&wire.bytes())
        .unwrap_err()
        .contains("unsupported native import"));
    *wire.section("imports") = table;
    wire.section("imports")[name - 4..name].copy_from_slice(&129u32.to_le_bytes());
    assert!(Package::from_bytes(&wire.bytes())
        .unwrap_err()
        .contains("128 bytes"));
    for opcode in [33, 34, 35] {
        let mut invalid = gpio_package();
        invalid.functions[0].code[0] = instruction(opcode, 0, 65535, 0);
        assert!(Package::from_bytes(&encode(&invalid)).is_err());
    }
    let mut duplicate = sections(&identity());
    let table = duplicate.section("callables");
    table[..2].copy_from_slice(&2u16.to_le_bytes());
    table.extend_from_within(2..);
    assert!(Package::from_bytes(&duplicate.bytes())
        .unwrap_err()
        .contains("duplicate callable"));
    let valid = encode(&identity());
    for length in 0..valid.len() {
        assert!(Package::from_bytes(&valid[..length]).is_err());
    }
    for offset in 16..valid.len() {
        let mut mutation = valid.clone();
        mutation[offset] ^= 0xff;
        repair(&mut mutation);
        let _ = Package::from_bytes(&mutation);
    }
}

#[test]
fn binding_purity_follows_recursive_call_graphs_including_unreachable_native_effects() {
    let mut package = images();
    package.functions[0] = function(vec![instruction(33, 0, 3, 0), instruction(16, 0, 0, 0)], 1);
    package.functions.push(function(
        vec![instruction(33, 0, 4, 0), instruction(16, 0, 0, 0)],
        1,
    ));
    package.functions.push(function(
        vec![
            instruction(0, 0, 5, 0),
            instruction(18, 0, 0, 0),
            instruction(33, 0, 3, 0),
            instruction(16, 0, 0, 0),
        ],
        1,
    ));
    package.callables = Some(vec![None, None, None, Some(0), Some(0)]);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("binding call graph"));
    package.functions[4] = function(vec![instruction(33, 0, 3, 0), instruction(16, 0, 0, 0)], 1);
    let runtime = mount(&package, 1000);
    assert!(runtime
        .failure
        .as_ref()
        .unwrap()
        .message
        .contains("32 frames"));
    package.functions[4] = function(
        vec![
            instruction(0, 0, 5, 0),
            instruction(16, 0, 0, 0),
            instruction(19, 0, 0, 0),
        ],
        1,
    );
    package.hardware.as_mut().unwrap().gpios = vec![Gpio {
        pin: 2,
        direction: 1,
        initial: false,
        pull: 0,
    }];
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("binding call graph"));
    package.functions[4] = function(vec![instruction(34, 0, 0, 0), instruction(16, 0, 0, 0)], 1);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("binding call graph"));
}

#[test]
fn serial_buffers_pass_through_nested_helpers_and_cross_call_catches_without_fifo_duplication() {
    let mut package = serial_package();
    package.functions.push(function(
        vec![
            instruction(29, 0, 0, 0),
            instruction(33, 1, 2, args(0, 1)),
            instruction(14, 0, 0, 4),
            instruction(3, 1, 2, 0),
            instruction(9, 3, 0, 1),
            instruction(18, 3, 0, 0),
            instruction(22, 1, 0, 0),
            instruction(16, 1, 0, 0),
        ],
        4,
    ));
    package.functions[1].handlers.push(Handler {
        start: 1,
        end: 2,
        catch_pc: 3,
        register: 2,
    });
    package.functions.push(function(
        vec![instruction(33, 1, 3, args(0, 1)), instruction(16, 1, 0, 0)],
        2,
    ));
    package
        .functions
        .push(function(vec![instruction(27, 0, 0, 0)], 1));
    package.on_data = Some(vec![Some(1)]);
    package.callables = Some(vec![None, None, Some(1), Some(1)]);
    let mut runtime = mount(&package, 1000);
    let hex: String = (0..=255).map(|byte| format!("{byte:02x}")).collect();
    runtime.command(&format!("serial 1 {hex}")).unwrap();
    assert!(!runtime.is_faulted());
    assert_eq!(runtime.native.logs, ["true"]);
    assert_eq!(runtime.native.serial[0].tx, (0..=255).collect::<Vec<u8>>());
    assert!(runtime.native.serial[0].rx.is_empty());
    assert!(runtime.native.serial_data.is_none());
    runtime.command("reset").unwrap();
    assert!(runtime.native.serial_data.is_none());
    assert!(runtime.native.serial[0].tx.is_empty());
    package.functions[2].code[0] = instruction(29, 0, 0, 0);
    assert!(Package::from_bytes(&encode(&package))
        .unwrap_err()
        .contains("only valid in a registered onData"));
}
