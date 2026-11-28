// uVM finally lowering verification. Project license not yet selected.
// Independent bytecode fixtures prove the existing handler/CFG contract can
// preserve completion values without adding opcodes or intercepting fatal traps.
use super::tests::{encode, function, instruction};
use super::tests_v3::serial_package;
use super::*;

fn completion_package(mode_constant: usize, cleanup: Vec<Instruction>) -> Package {
    let mut package = serial_package();
    package.hardware.as_mut().unwrap().uarts.clear();
    package.constants.extend([
        Value::Number(42.0),             // 8: original completion value
        Value::Number(2.0),              // 9: throwing completion tag
        Value::String("finally".into()), // 10: visible cleanup action
        Value::String("normal".into()),  // 11: normal continuation result
        Value::Number(99.0),             // 12: replacement completion
    ]);
    let mut code = vec![
        instruction(0, 0, 3, 0), // normal completion tag, initialized on all paths
        instruction(0, 1, 7, 0), // saved value must also be initialized on all paths
        instruction(0, 2, 8, 0), // original source value
        instruction(0, 3, mode_constant, 0),
        instruction(0, 4, 9, 0),
        instruction(9, 4, 3, 4),
        instruction(15, 4, 0, 8),
        instruction(27, 2, 0, 0), // explicit throw enters synthetic handler
        instruction(0, 4, 5, 0),
        instruction(9, 4, 3, 4),
        instruction(15, 4, 0, 14),
        instruction(3, 1, 2, 0), // capture return value before cleanup mutates r2
        instruction(0, 0, 5, 0), // returning completion
        instruction(14, 0, 0, 17),
        instruction(14, 0, 0, 17), // normal path
        instruction(0, 0, 9, 0),   // synthetic handler: r1 already contains throw
        instruction(14, 0, 0, 17),
    ];
    code.extend(cleanup);
    let dispatch = code.len();
    code.extend([
        instruction(0, 4, 5, 0),
        instruction(9, 4, 0, 4),
        instruction(15, 4, 0, dispatch + 4),
        instruction(16, 1, 0, 0),
        instruction(0, 4, 9, 0),
        instruction(9, 4, 0, 4),
        instruction(15, 4, 0, dispatch + 8),
        instruction(27, 1, 0, 0), // rethrow outside synthetic protected range
        instruction(0, 4, 11, 0),
        instruction(16, 4, 0, 0),
    ]);
    let mut function = function(code, 5);
    function.handlers.push(Handler {
        start: 2,
        end: 15,
        catch_pc: 15,
        register: 1,
    });
    package.functions = vec![function];
    package
}

fn cleanup() -> Vec<Instruction> {
    vec![
        instruction(0, 2, 5, 0), // change original local, preserving saved value
        instruction(0, 3, 10, 0),
        instruction(18, 3, 0, 0),
    ]
}

fn run(
    package: &Package,
    budget: u64,
) -> (
    std::result::Result<(Value, Vec<u64>, usize), ExecutionFailure>,
    NativeState,
    Metrics,
) {
    let package = Package::from_bytes(&encode(package)).unwrap();
    let mut native = NativeState::default();
    let mut metrics = Metrics::default();
    let result = execute(
        &package.functions[0],
        &package.constants,
        &mut [],
        &mut [],
        budget,
        &mut metrics,
        &mut 0,
        &mut native,
    );
    (result, native, metrics)
}

#[test]
fn lowered_finally_preserves_normal_return_and_rethrow_completions() {
    for mode in [3, 5, 9] {
        let package = completion_package(mode, cleanup());
        assert_eq!(&encode(&package)[..8], b"UVM4\x04\0\x04\0");
        let (result, native, _) = run(&package, DEFAULT_BUDGET);
        assert_eq!(native.logs, ["finally"]);
        match mode {
            3 => assert_eq!(result.unwrap().0, Value::String("normal".into())),
            5 => assert_eq!(result.unwrap().0, Value::Number(42.0)),
            _ => assert!(matches!(
                result.unwrap_err().error,
                ExecutionError::Thrown(Value::Number(42.0))
            )),
        }
    }
}

#[test]
fn cleanup_completion_replaces_pending_return_or_throw_and_reaches_outer_catch() {
    for mode in [3, 5, 9] {
        let mut returning = cleanup();
        returning.extend([instruction(0, 4, 12, 0), instruction(16, 4, 0, 0)]);
        let (result, native, _) = run(&completion_package(mode, returning), DEFAULT_BUDGET);
        assert_eq!(result.unwrap().0, Value::Number(99.0));
        assert_eq!(native.logs, ["finally"]);

        let mut throwing = cleanup();
        throwing.extend([instruction(0, 4, 12, 0), instruction(27, 4, 0, 0)]);
        let mut package = completion_package(mode, throwing);
        let code_end = package.functions[0].code.len();
        package.functions[0].handlers.push(Handler {
            start: 0,
            end: code_end,
            catch_pc: code_end,
            register: 4,
        });
        package.functions[0]
            .code
            .extend([instruction(18, 4, 0, 0), instruction(16, 4, 0, 0)]);
        let (result, native, _) = run(&package, DEFAULT_BUDGET);
        assert_eq!(result.unwrap().0, Value::Number(99.0));
        assert_eq!(native.logs, ["finally", "99"]);
    }
}

#[test]
fn finally_completion_cfg_requires_initialized_payload_and_valid_handler_ranges() {
    let mut uninitialized = completion_package(3, cleanup());
    uninitialized.functions[0].code[1] = instruction(0, 4, 3, 0);
    assert!(Package::from_bytes(&encode(&uninitialized))
        .unwrap_err()
        .contains("uninitialized register"));
    let mut bypass = completion_package(5, cleanup());
    bypass.functions[0].code[0] = instruction(14, 0, 0, 17);
    assert!(Package::from_bytes(&encode(&bypass))
        .unwrap_err()
        .contains("uninitialized register"));
    let mut own_handler = completion_package(9, cleanup());
    own_handler.functions[0].handlers[0].end = 17;
    assert!(Package::from_bytes(&encode(&own_handler))
        .unwrap_err()
        .contains("handler range"));
    let mut crossing = completion_package(9, cleanup());
    crossing.functions[0].handlers.push(Handler {
        start: 0,
        end: 10,
        catch_pc: 17,
        register: 4,
    });
    assert!(Package::from_bytes(&encode(&crossing))
        .unwrap_err()
        .contains("properly nested"));
    let mut bad_jump = completion_package(5, cleanup());
    bad_jump.functions[0].code[13].c = bad_jump.functions[0].code.len();
    assert!(Package::from_bytes(&encode(&bad_jump))
        .unwrap_err()
        .contains("invalid instruction"));
}

#[test]
fn fatal_traps_bypass_finally_and_cleanup_uses_the_existing_instruction_budget() {
    let mut trap = completion_package(5, cleanup());
    trap.functions[0].code[3] = instruction(24, 3, 2, 0); // number is not Error
    let (result, native, _) = run(&trap, DEFAULT_BUDGET);
    assert!(matches!(result.unwrap_err().error, ExecutionError::Trap(_)));
    assert!(native.logs.is_empty());

    // The returning body uses 13 instructions before entering its finalizer.
    // Cleanup receives no fresh budget and no special execution allowance.
    for budget in [13, 14, 15, 16] {
        let (result, native, metrics) = run(&completion_package(5, cleanup()), budget);
        assert!(matches!(result.unwrap_err().error,
            ExecutionError::Trap(message) if message.contains("budget")));
        assert_eq!(metrics.instructions, budget);
        assert_eq!(native.logs.len(), usize::from(budget == 16));
    }
    for mode in [5, 9] {
        let package = completion_package(mode, vec![instruction(14, 0, 0, 17)]);
        let (result, native, metrics) = run(&package, 100);
        assert!(matches!(result.unwrap_err().error,
            ExecutionError::Trap(message) if message.contains("budget")));
        assert_eq!(metrics.instructions, 100);
        assert!(native.logs.is_empty());
    }
}
