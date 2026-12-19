// SilicTS typed Promise reaction tests. No project license selected.
use super::*;
use crate::aot::{RawScalar, ScalarFunction, ScalarKernel};
use crate::async_state::{Callable, PromiseState, Reaction, ReactionAction, Settlement};
use crate::tests::{function, instruction};
use std::cell::{Cell, RefCell};

thread_local! {
    static INVOCATIONS: Cell<u32> = const { Cell::new(0) };
}

// Echo the argument after checking the packed prefix. A malformed prefix
// fails through normal kernel result validation, never across the C ABI.
unsafe extern "C" fn echo<const N: usize>(args: *const RawScalar, out: *mut RawScalar) -> i32 {
    INVOCATIONS.set(INVOCATIONS.get() + 1);
    let args = std::slice::from_raw_parts(args, N + 1);
    if args.iter().any(|v| v.reserved != 0)
        || N == 1 && (args[0].tag, args[0].bits) != (7, u64::MAX)
        || N == 2
            && ((args[0].tag, args[0].bits) != (6, u32::MAX as u64)
                || (args[1].tag, args[1].bits) != (12, 1))
    {
        return TRAP;
    }
    *out = args[N];
    (*out).reserved = 2;
    OK
}

unsafe extern "C" fn decline(_: *const RawScalar, _: *mut RawScalar) -> i32 {
    INVOCATIONS.set(INVOCATIONS.get() + 1);
    aot::SCALAR_DECLINED
}

unsafe extern "C" fn body(ctx: *mut Context) -> i32 {
    let m = &mut *ctx.cast::<Machine<'_>>();
    if m.call_depth() != 2
        || m.native.asynchronous.depth != 1
        || m.tick(0, 0) != OK
        || m.tick(0, 2) != OK
    {
        return TRAP;
    }
    m.return_value(m.functions[0].captures)
}

fn with_callback(
    parameters: &'static [u32],
    asynchronous: bool,
    invoke: ScalarFunction,
    test: impl FnOnce(&mut Machine<'_>),
) {
    let captures = parameters.len() - 1;
    let mut f = function(
        vec![
            instruction(14, 0, 0, 2),
            instruction(3, 0, 0, 0),
            instruction(16, captures, 0, 0),
        ],
        parameters.len(),
    );
    f.arity = parameters.len();
    f.captures = captures;
    f.modern_values = true;
    f.is_async = asynchronous;
    let kernel = ScalarKernel {
        version: aot::SCALAR_COUNTED_KERNEL_VERSION
            | if asynchronous { aot::SCALAR_ASYNC } else { 0 },
        parameters,
        result: parameters[captures],
        instructions: 3,
        return_pc: 2,
        depth: 1,
        invoke,
    };
    // SAFETY: each test pairs its exact signature with a two-step identity
    // adapter or an effect-free decline, and the same managed fallback.
    let compiled =
        unsafe { CompiledProgram::new_with_scalar_kernels(0, vec![body], vec![Some(kernel)]) }
            .with_typed_features(aot::FEATURE_TYPED | aot::FEATURE_STRINGS)
            .unwrap();
    INVOCATIONS.set(0);
    aot_scalar_tests::with_function_machine(&[f], Vec::new(), 0, Some(&compiled), test);
}

fn then(
    m: &mut Machine<'_>,
    input: Value,
    rejected: bool,
) -> (Reaction, Rc<RefCell<async_state::Promise>>) {
    let captures = match m.functions[0].captures {
        0 => vec![],
        1 => vec![Some(Value::from(u64::MAX))],
        2 => vec![Some(Value::from(-1_i32)), Some(Value::Bool(true))],
        _ => unreachable!(),
    };
    let s = &mut m.native.asynchronous;
    let waiting = s.settled_promise(input, rejected).unwrap();
    let completion = s.promise().unwrap();
    completion.borrow_mut().mark_handled();
    let fulfilled = s.callable(Callable::closure(0, &captures)).unwrap();
    s.reaction(
        waiting,
        ReactionAction::Then {
            fulfilled,
            rejected: Value::Undefined,
            completion: completion.clone(),
        },
    )
    .unwrap();
    (s.reactions.pop_front().unwrap(), completion)
}

#[test]
fn typed_then_reads_inline_captures_and_exact_scalar_bits_without_a_frame() {
    fn exercise(parameters: &'static [u32], input: Value, invoke: ScalarFunction) {
        with_callback(parameters, false, invoke, |m| {
            let expected = aot::scalar_parts(&input);
            let (reaction, completion) = then(m, input, false);
            let mut spare = Vec::new();
            assert!(m.try_scalar_then(&reaction, &mut spare).unwrap());
            assert_eq!(INVOCATIONS.get(), 1);
            assert_eq!(m.metrics.instructions, 2);
            assert_eq!(spare.capacity(), 0);
            assert!(matches!(
                completion.borrow().state,
                PromiseState::Number { handled: true, .. }
                    | PromiseState::Bool { handled: true, .. }
                    | PromiseState::Primitive { handled: true, .. }
            ));
            let Settlement::Fulfilled(value) = async_state::settlement(&completion) else {
                panic!()
            };
            assert_eq!(aot::scalar_parts(&value), expected);
            assert!(completion.borrow().order > reaction.waiting.borrow().order);
            assert_eq!(m.failure_pc(), 0);
        });
    }
    exercise(&[11], Value::Number(-0.0), echo::<0>);
    exercise(&[7, 12], Value::Bool(false), echo::<1>);
    exercise(&[6, 12, 7], Value::from(u64::MAX - 3), echo::<2>);
    exercise(
        &[6, 12, 11],
        Value::Number(f64::from_bits(0x7ff8_0000_0000_0013)),
        echo::<2>,
    );
}

#[test]
fn async_then_and_decline_reserve_one_inner_identity_and_keep_both_adoption_jobs() {
    for invoke in [echo::<2> as ScalarFunction, decline] {
        with_callback(&[6, 12, 7], true, invoke, |m| {
            let (reaction, outer) = then(m, Value::from(42_u64), false);
            let s = &mut m.native.asynchronous;
            // Leave exactly one slot for the callback's own promise.
            let _roots: Vec<_> = (3..async_state::MAX_ASYNC)
                .map(|_| s.promise().unwrap())
                .collect();
            let before = s.allocations;
            m.run_reaction(reaction, &mut Vec::new()).unwrap();
            assert_eq!(INVOCATIONS.get(), 1);
            assert_eq!(m.metrics.instructions, 2);
            let s = &mut m.native.asynchronous;
            assert_eq!(s.allocations, before + 1);
            let inner = match &outer.borrow().state {
                PromiseState::Adopt {
                    next,
                    forwarding: false,
                    handled: true,
                } => next.clone(),
                state => panic!("unexpected state {state:?}"),
            };
            assert!(!Rc::ptr_eq(&inner, &outer));
            let peer = s.next_order();
            for expected_ready in [false, true] {
                let (index, _) = s.adoption_job().unwrap();
                s.run_adoption(index);
                assert_eq!(outer.borrow().ready(), expected_ready);
            }
            assert!(inner.borrow().order < peer && peer < outer.borrow().order);
            assert!(matches!(async_state::settlement(&outer),
                Settlement::Fulfilled(v) if v == Value::from(42_u64)));
            assert_eq!(s.depth, 0);
            assert!(s.closures.iter().all(|c| c.strong_count() == 0));
        });
    }
}

#[test]
fn checked_budget_tag_mismatch_and_rejection_never_run_the_fulfillment_adapter() {
    with_callback(&[11], false, echo::<0>, |m| {
        let (mismatch, result) = then(m, Value::from(3_u64), false);
        m.run_reaction(mismatch, &mut Vec::new()).unwrap();
        assert!(matches!(async_state::settlement(&result),
            Settlement::Fulfilled(v) if v == Value::from(3_u64)));
        let (rejected, result) = then(m, Value::Number(8.), true);
        m.run_reaction(rejected, &mut Vec::new()).unwrap();
        assert!(matches!(
            async_state::settlement(&result),
            Settlement::Rejected(Value::Number(8.))
        ));
        let (checked, result) = then(m, Value::Number(7.), false);
        m.budget = 3;
        assert!(matches!(
            m.run_reaction(checked, &mut Vec::new()),
            Err(ExecutionError::Trap(_))
        ));
        assert_eq!(m.metrics.instructions, 3);
        assert_eq!(m.failure_pc(), 2);
        assert!(!result.borrow().ready());
        assert_eq!(INVOCATIONS.get(), 0);
    });
}

#[test]
fn full_promise_quota_blocks_async_then_before_the_first_instruction() {
    with_callback(&[7], true, echo::<0>, |m| {
        let (reaction, result) = then(m, Value::from(1_u64), false);
        let s = &mut m.native.asynchronous;
        let _roots: Vec<_> = (2..async_state::MAX_ASYNC)
            .map(|_| s.promise().unwrap())
            .collect();
        assert!(matches!(m.run_reaction(reaction, &mut Vec::new()),
            Err(ExecutionError::Trap(e)) if e.contains("live promise limit")));
        assert!(!result.borrow().ready());
        assert_eq!(INVOCATIONS.get(), 0);
        assert_eq!(m.metrics.instructions, 0);
    });
}
