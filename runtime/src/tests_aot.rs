// uVM native ABI tests. Project license has not yet been selected.
// These hand-written native functions exercise the ABI independently of LLVM.
use super::aot::*;
use super::tests::{encode, fixture, function, instruction};
use super::tests_v3::serial_package;
use super::*;

macro_rules! checked {
    ($expression:expr) => {
        if $expression != OK {
            return TRAP;
        }
    };
}

pub(super) unsafe extern "C" fn counter_binding(ctx: *mut Context) -> i32 {
    checked!(uvm_aot_tick(ctx, 0, 0));
    checked!(uvm_aot_load_state(ctx, 0, 0, 0));
    checked!(uvm_aot_tick(ctx, 0, 1));
    checked!(uvm_aot_const(ctx, 1, 6, 0));
    checked!(uvm_aot_tick(ctx, 0, 2));
    checked!(uvm_aot_add(ctx, 2, 1, 0));
    checked!(uvm_aot_tick(ctx, 0, 3));
    uvm_aot_return(ctx, 2)
}

pub(super) unsafe extern "C" fn counter_click(ctx: *mut Context) -> i32 {
    checked!(uvm_aot_tick(ctx, 1, 0));
    checked!(uvm_aot_load_state(ctx, 0, 0, 0));
    checked!(uvm_aot_tick(ctx, 1, 1));
    checked!(uvm_aot_const(ctx, 1, 5, 0));
    checked!(uvm_aot_tick(ctx, 1, 2));
    checked!(uvm_aot_add(ctx, 0, 0, 1));
    checked!(uvm_aot_tick(ctx, 1, 3));
    checked!(uvm_aot_store_state(ctx, 0, 0, 0));
    checked!(uvm_aot_tick(ctx, 1, 4));
    uvm_aot_return(ctx, 0)
}

/// The startup function `encode` appends to a fixture without one.
pub(super) unsafe extern "C" fn counter_startup(ctx: *mut Context) -> i32 {
    checked!(uvm_aot_tick(ctx, 2, 0));
    checked!(uvm_aot_const(ctx, 0, 0, 0));
    checked!(uvm_aot_tick(ctx, 2, 1));
    uvm_aot_return(ctx, 0)
}

fn pair(bytes: &[u8], budget: u64, functions: Vec<NativeFunction>) -> (Runtime, Runtime) {
    let native_package = Package::from_bytes(bytes).unwrap();
    let fingerprint = native_package.aot_ir().fingerprint;
    // SAFETY: the functions in each fixture explicitly implement its verified IR.
    let compiled = unsafe { CompiledProgram::new(fingerprint, functions) };
    (
        Runtime::new(Package::from_bytes(bytes).unwrap(), budget).unwrap(),
        Runtime::new_aot(native_package, budget, compiled).unwrap(),
    )
}

#[test]
fn native_counter_preserves_reactivity_budgets_and_disposal_reset() {
    let bytes = encode(&fixture());
    for budget in 1..=12 {
        let (mut interpreter, mut native) = pair(
            &bytes,
            budget,
            vec![
                counter_binding as NativeFunction,
                counter_click,
                counter_startup,
            ],
        );
        assert_eq!(
            interpreter.snapshot_json().unwrap(),
            native.snapshot_json().unwrap()
        );
        for command in ["click 2", "click 2", "reset", "dispose", "click 2", "reset"] {
            assert_eq!(interpreter.command(command), native.command(command));
        }
    }
}

pub(super) fn exception_package() -> Package {
    let mut package = serial_package();
    package.constants.extend([
        Value::String("problem".into()),
        Value::String("cleanup".into()),
    ]);
    package.functions = vec![
        function(
            vec![
                instruction(0, 0, 8, 0),
                instruction(23, 0, 0, 0),
                instruction(33, 0, 1, 1 << 16),
                instruction(16, 0, 0, 0),
                instruction(18, 0, 0, 0),
                instruction(0, 1, 9, 0),
                instruction(18, 1, 0, 0),
                instruction(16, 0, 0, 0),
            ],
            2,
        ),
        function(vec![instruction(27, 0, 0, 0)], 1),
    ];
    package.functions[0].handlers.push(super::Handler {
        start: 2,
        end: 3,
        catch_pc: 4,
        register: 0,
    });
    package.callables = Some(vec![None, Some(1)]);
    package
}

pub(super) unsafe extern "C" fn throws(ctx: *mut Context) -> i32 {
    checked!(uvm_aot_tick(ctx, 1, 0));
    uvm_aot_throw(ctx, 0)
}

pub(super) unsafe extern "C" fn catches(ctx: *mut Context) -> i32 {
    checked!(uvm_aot_tick(ctx, 0, 0));
    checked!(uvm_aot_const(ctx, 0, 8, 0));
    checked!(uvm_aot_tick(ctx, 0, 1));
    checked!(uvm_aot_new_error(ctx, 0, 0, 0));
    checked!(uvm_aot_tick(ctx, 0, 2));
    checked!(uvm_aot_prepare_call(ctx, 1, 0, 1 << 16));
    let status = throws(ctx);
    match uvm_aot_finish_call(ctx, status) {
        OK => {
            checked!(uvm_aot_tick(ctx, 0, 3));
            uvm_aot_return(ctx, 0)
        }
        THROWN => {
            checked!(uvm_aot_catch(ctx, 0));
            checked!(uvm_aot_tick(ctx, 0, 4));
            checked!(uvm_aot_log(ctx, 0, 0, 0));
            checked!(uvm_aot_tick(ctx, 0, 5));
            checked!(uvm_aot_const(ctx, 1, 9, 0));
            checked!(uvm_aot_tick(ctx, 0, 6));
            checked!(uvm_aot_log(ctx, 1, 0, 0));
            checked!(uvm_aot_tick(ctx, 0, 7));
            uvm_aot_return(ctx, 0)
        }
        _ => TRAP,
    }
}

#[test]
fn native_calls_preserve_throw_identity_and_traps_bypass_catches() {
    let bytes = encode(&exception_package());
    for budget in 1..=12 {
        let (mut interpreter, mut native) =
            pair(&bytes, budget, vec![catches as NativeFunction, throws]);
        assert_eq!(
            interpreter.snapshot_json().unwrap(),
            native.snapshot_json().unwrap()
        );
        assert_eq!(interpreter.command("reset"), native.command("reset"));
        assert_eq!(interpreter.command("dispose"), native.command("dispose"));
    }
}

#[test]
fn compiled_code_identity_and_owned_ir_are_checked_before_execution() {
    let bytes = encode(&fixture());
    let package = Package::from_bytes(&bytes).unwrap();
    let mut exported = package.aot_ir();
    let fingerprint = exported.fingerprint;
    exported.functions[0].code.clear();
    assert_eq!(package.aot_ir().functions[0].code.len(), 4);
    assert_eq!(package.aot_ir().fingerprint, fingerprint);
    let wrong_code = unsafe {
        CompiledProgram::new(
            fingerprint ^ 1,
            vec![counter_binding, counter_click, counter_startup],
        )
    };
    assert!(Runtime::new_aot(package, 100, wrong_code).is_err());
    let package = Package::from_bytes(&bytes).unwrap();
    let wrong_count = unsafe { CompiledProgram::new(fingerprint, vec![counter_binding]) };
    assert!(Runtime::new_aot(package, 100, wrong_count).is_err());
}

#[test]
fn benchmarking_runs_the_same_work_without_serializing_snapshots() {
    let bytes = encode(&fixture());
    let (mut regular, mut benchmark) = pair(
        &bytes,
        100,
        vec![counter_binding, counter_click, counter_startup],
    );
    for command in ["reset", "click 2", "click 2", "reset"] {
        regular.command(command).unwrap();
        benchmark.benchmark_command(command).unwrap();
        assert_eq!(regular.instruction_count(), benchmark.instruction_count());
        assert_eq!(
            regular.snapshot_json().unwrap(),
            benchmark.snapshot_json().unwrap()
        );
    }
    for invalid in ["serial 1 aa", "click -1", "click 2 extra", "dispose", ""] {
        assert!(benchmark.benchmark_command(invalid).is_err());
    }
}
