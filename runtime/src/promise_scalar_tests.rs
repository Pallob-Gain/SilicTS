// SilicTS typed Promise reaction tests. No project license selected.
use super::*;
use crate::aot::{RawScalar, ScalarFunction, ScalarKernel};
use crate::async_state::{Callable, PromiseState, Reaction, ReactionAction, Settlement};
use crate::tests::{function, instruction};
use std::cell::{Cell, RefCell};

#[test]
fn interrupted_combinators_release_all_links_and_observe_late_rejections() {
    let f = function(vec![instruction(16, 0, 0, 0)], 1);
    aot_scalar_tests::with_function_machine(&[f], vec![None], 0, None, |m| {
        for kind in 2..=5 {
            let pending = m.native.asynchronous.promise().unwrap();
            let later = m.native.asynchronous.settled_promise(Value::Null, true).unwrap();
            m.registers[0] = Some(m.native.values.new_array(vec![
                Some(Value::Promise(pending.clone())), Some(Value::Bool(true)),
                Some(Value::Promise(later)),
            ], 0).unwrap());
            m.native.asynchronous.fail_input = true;
            let Value::Promise(output) = m.promise_operation(kind, 1 << 16).unwrap() else { panic!() };
            output.borrow_mut().mark_handled();
            assert!(matches!(async_state::settlement(&output),
                Settlement::Rejected(Value::Error(e)) if e.name == "OutOfMemoryError"));
            assert_eq!(m.native.asynchronous.reaction_count(), 0);
            assert_eq!(pending.borrow().order, 0);
            async_state::settle(&pending, Value::Bool(true), true);
            assert!(m.native.asynchronous.rejected().is_none());
        }
    });
}

#[test]
fn failed_reaction_reservation_rejects_without_running_the_callback() {
    let f = function(vec![instruction(16, 0, 0, 0)], 3);
    aot_scalar_tests::with_function_machine(&[f], vec![None; 3], 0, None, |m| {
        let source = m.native.asynchronous.settled_promise(Value::Bool(true), false).unwrap();
        m.registers[0] = Some(Value::Promise(source));
        m.registers[1] = Some(Value::Undefined);
        m.registers[2] = Some(Value::Undefined);
        for kind in [0, 1] {
            m.native.asynchronous.fail_reaction = true;
            let Value::Promise(output) = m.promise_operation(kind, (3 - kind) << 16).unwrap() else { panic!() };
            assert!(matches!(async_state::settlement(&output),
                Settlement::Rejected(Value::Error(e)) if e.name == "OutOfMemoryError"));
            assert_eq!(m.native.asynchronous.reaction_count(), 0);
            assert!(m.native.asynchronous.rejected().is_some());
            assert!(m.native.asynchronous.rejected().is_none());
        }
    });
}

#[test]
fn early_completion_releases_the_result_even_if_an_input_never_settles() {
    let f = function(vec![instruction(16, 0, 0, 0)], 1);
    aot_scalar_tests::with_function_machine(&[f], vec![None], 0, None, |m| {
        let pending = m.native.asynchronous.promise().unwrap();
        let mut spare = Vec::new();
        for i in 0..600 {
            let kind = [2, 3, 5][i % 3];
            let rejected = kind == 2;
            let winner = m.native.asynchronous.settled_promise(Value::String("winner".into()), rejected).unwrap();
            m.registers[0] = Some(m.native.values.new_array(vec![
                Some(Value::Promise(pending.clone())), Some(Value::Promise(winner)),
                Some(Value::Promise(pending.clone())),
            ], 0).unwrap());
            let Value::Promise(output) = m.promise_operation(kind, 1 << 16).unwrap() else { panic!() };
            output.borrow_mut().mark_handled();
            m.registers[0] = None;
            let s = &mut m.native.asynchronous;
            let (job, _) = s.reaction_job().unwrap();
            let reaction = s.reactions.remove(job).unwrap();
            m.run_reaction(reaction, &mut spare).unwrap();
            assert!(output.borrow().ready());
            let weak = Rc::downgrade(&output);
            drop(output);
            let s = &mut m.native.asynchronous;
            s.release_settled_promises();
            assert!(weak.upgrade().is_none(), "winner kept at pass {i}");
            assert_eq!(s.reaction_count(), 0);
            assert_eq!(pending.borrow().order, 0);
        }
        async_state::settle(&pending, Value::String("late rejection".into()), true);
        assert_eq!(m.native.asynchronous.rejected(), None);
    });
}

#[test]
fn winning_any_preserves_reused_waiters_and_ready_siblings() {
    let f = function(vec![instruction(16, 0, 0, 0)], 1);
    aot_scalar_tests::with_function_machine(&[f], vec![None], 0, None, |m| {
        let first = m.native.asynchronous.promise().unwrap();
        let shared = m.native.asynchronous.promise().unwrap();
        let winner = m.native.asynchronous.promise().unwrap();
        let late = m.native.asynchronous.promise().unwrap();
        let mut spare = Vec::new();
        let group = |m: &mut Machine<'_>, inputs: &[&Rc<RefCell<async_state::Promise>>]| {
            let items = inputs.iter().map(|p| Some(Value::Promise((*p).clone()))).collect();
            m.registers[0] = Some(m.native.values.new_array(items, 0).unwrap());
            let Value::Promise(output) = m.promise_operation(5, 1 << 16).unwrap() else { panic!() };
            output
        };
        let run = |m: &mut Machine<'_>, spare: &mut Vec<Option<Value>>| {
            let Some(crate::waiters::Waiter::Reaction(job)) = m.native.asynchronous.take_aside() else { panic!() };
            m.run_reaction(job, spare).unwrap();
        };
        let before = group(m, &[&shared]);
        let output = group(m, &[&first, &shared, &winner, &late]);
        async_state::settle(&first, Value::String("first".into()), true);
        run(m, &mut spare);
        // This group reuses the first slot. The blocked sibling of the winner
        // now sits between two unrelated waiters of the same pending input.
        let after = group(m, &[&shared]);
        async_state::settle(&winner, Value::Number(1.0), false);
        async_state::settle(&late, Value::Null, false);
        run(m, &mut spare);
        assert_eq!(m.native.asynchronous.reaction_count(), 3);
        run(m, &mut spare);
        assert!(matches!(async_state::settlement(&output), Settlement::Fulfilled(Value::Number(1.0))));
        async_state::settle(&shared, Value::Number(2.0), false);
        run(m, &mut spare);
        assert!(before.borrow().ready() && !after.borrow().ready());
        run(m, &mut spare);
        assert!(after.borrow().ready());
        assert_eq!(m.native.asynchronous.reaction_count(), 0);
        assert_eq!(m.native.asynchronous.rejected(), None);
    });
}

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
    m.return_value(m.functions[0].arity - 1)
}

fn with_callback(
    parameters: &'static [u32],
    asynchronous: bool,
    invoke: ScalarFunction,
    test: impl FnOnce(&mut Machine<'_>),
) {
    with_signature(parameters, parameters.len() - 1, asynchronous, invoke, test);
}

fn with_signature(
    parameters: &'static [u32],
    captures: usize,
    asynchronous: bool,
    invoke: ScalarFunction,
    test: impl FnOnce(&mut Machine<'_>),
) {
    let returned = parameters.len() - 1;
    let mut f = function(
        vec![
            instruction(14, 0, 0, 2),
            instruction(3, 0, 0, 0),
            instruction(16, returned, 0, 0),
        ],
        parameters.len(),
    );
    f.arity = parameters.len();
    f.captures = captures;
    f.is_async = asynchronous;
    let kernel = ScalarKernel {
        version: aot::SCALAR_COUNTED_KERNEL_VERSION
            | if asynchronous { aot::SCALAR_ASYNC } else { 0 },
        parameters,
        result: parameters[returned],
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
    with_captures(m, input, rejected, &captures)
}

fn with_captures(
    m: &mut Machine<'_>,
    input: Value,
    rejected: bool,
    captures: &[Option<Value>],
) -> (Reaction, Rc<RefCell<async_state::Promise>>) {
    let s = &mut m.native.asynchronous;
    let waiting = s.settled_promise(input, rejected).unwrap();
    let completion = s.promise().unwrap();
    completion.borrow_mut().mark_handled();
    let fulfilled = s.callable(Callable::closure(0, captures)).unwrap();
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
fn escaping_scalar_calls_and_jobs_keep_distinct_promises_and_original_bits() {
    with_callback(&[6, 12, 11], true, echo::<2>, |m| {
        let captures = [Some(Value::from(-1_i32)), Some(Value::Bool(true))];
        let callback = m.native.asynchronous.callable(Callable::closure(0, &captures)).unwrap();
        let bits = 0x7ff8_0000_0000_0425;
        let arg = Value::Number(f64::from_bits(bits));
        let Value::Promise(first) = m.invoke_values(callback.clone(), vec![arg.clone()]).unwrap()
            else { panic!() };
        let mut spare = Vec::new();
        let Value::Promise(second) = m.invoke_job(callback, &mut [arg], &mut spare).unwrap()
            else { panic!() };
        assert!(!Rc::ptr_eq(&first, &second));
        assert!(first.borrow().order < second.borrow().order);
        for promise in [first, second] {
            assert!(matches!(promise.borrow().state,
                PromiseState::Number { value, handled: false } if value.to_bits() == bits));
        }
        assert_eq!(INVOCATIONS.get(), 2);
        assert_eq!(m.metrics.instructions, 4);
        assert_eq!(spare.capacity(), 0);
    });
}

#[test]
fn private_scalar_call_passes_the_full_word_to_its_waiter() {
    with_callback(&[7], true, echo::<0>, |m| {
        m.turn_jobs = 1;
        m.completion = Some(m.native.asynchronous.promise().unwrap());
        let input = Value::from(u64::MAX - 11);
        let args = CallbackArgs::Owned(vec![input.clone()]);
        let value = m.call_inputs(0, &[], None, args, false, aot::PRIVATE_ASYNC_CALL).unwrap();
        assert!(matches!(value, Value::Undefined));
        assert!(m.native.asynchronous.joining_private());
        assert_eq!(m.native.asynchronous.consume_immediate(), Some(input));
        assert!(!m.completion.as_ref().unwrap().borrow().ready());
        assert_eq!(INVOCATIONS.get(), 1);
        assert_eq!(m.metrics.instructions, 2);
    });
}

#[test]
fn missing_handler_propagates_a_promise_reason_without_adopting_it() {
    with_callback(&[11], false, echo::<0>, |m| {
        let s = &mut m.native.asynchronous;
        let reason = s.promise().unwrap();
        let waiting = s.settled_promise(Value::Promise(reason.clone()), true).unwrap();
        let completion = s.promise().unwrap();
        s.reaction(waiting.clone(), ReactionAction::Then {
            fulfilled: Value::Undefined,
            rejected: Value::Undefined,
            completion: completion.clone(),
        }).unwrap();
        let reaction = s.reactions.pop_front().unwrap();
        assert!(!completion.borrow().ready());
        assert!(m.try_scalar_then(&reaction, &mut Vec::new()).unwrap());
        assert!(matches!(waiting.borrow().state, PromiseState::Rejected { handled: true, .. }));
        assert!(matches!(&completion.borrow().state,
            PromiseState::Rejected { value: Value::Promise(p), handled: false } if Rc::ptr_eq(p, &reason)));
        assert!(completion.borrow().order > reaction.registered_order);
        assert!(m.native.asynchronous.adoption_job().is_none());
        assert_eq!(m.metrics.instructions, 0);
    });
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
                assert!(s.adoption_job().is_some());
                s.run_adoption().unwrap();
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

#[test]
fn borrowed_environments_keep_all_scalar_widths_and_accommodate_the_full_arity() {
    fn exercise(parameters: &'static [u32], captures: &[Option<Value>], invoke: ScalarFunction) {
        with_callback(parameters, false, invoke, |m| {
            let input = Value::from(u64::MAX - 17);
            let (reaction, completion) = with_captures(m, input.clone(), false, captures);
            let mut spare = Vec::new();
            assert!(m.try_scalar_then(&reaction, &mut spare).unwrap());
            assert_eq!(INVOCATIONS.get(), 1);
            assert_eq!(m.metrics.instructions, 2);
            assert_eq!(spare.capacity(), 0);
            assert!(matches!(async_state::settlement(&completion),
                Settlement::Fulfilled(value) if value == input));
        });
    }
    // A pair of full-width values cannot use the inline capture encoding.
    exercise(
        &[7, 11, 7],
        &[Some(Value::from(u64::MAX)), Some(Value::Number(-0.))],
        echo_wide::<2>,
    );
    let captures: Vec<_> = (0..31).map(|i| Some(Value::from(u64::MAX - i))).collect();
    exercise(&[7; 32], &captures, echo_wide::<31>);
}

unsafe extern "C" fn echo_wide<const N: usize>(args: *const RawScalar, out: *mut RawScalar) -> i32 {
    INVOCATIONS.set(INVOCATIONS.get() + 1);
    let args = std::slice::from_raw_parts(args, N + 1);
    for (index, arg) in args[..N].iter().enumerate() {
        let expected = if N == 2 && index == 1 {
            (11, (-0_f64).to_bits())
        } else {
            (7, u64::MAX - index as u64)
        };
        if arg.reserved != 0 || (arg.tag, arg.bits) != expected { return TRAP; }
    }
    *out = args[N];
    (*out).reserved = 2;
    OK
}

#[test]
fn rejected_scalar_selects_the_recovery_adapter_and_fulfills_the_next_promise() {
    with_callback(&[11], false, echo::<0>, |m| {
        let reason = f64::from_bits(0x7ff8_0000_0000_0234);
        let (mut reaction, completion) = then(m, Value::Number(reason), true);
        let ReactionAction::Then { fulfilled, rejected, .. } = &mut reaction.action else { panic!() };
        std::mem::swap(fulfilled, rejected);
        let mut spare = Vec::new();
        assert!(m.try_scalar_then(&reaction, &mut spare).unwrap());
        assert_eq!(INVOCATIONS.get(), 1);
        assert_eq!(spare.capacity(), 0);
        assert!(matches!(async_state::settlement(&completion),
            Settlement::Fulfilled(Value::Number(n)) if n.to_bits() == reason.to_bits()));
    });
}

#[test]
fn ignored_payload_never_displaces_a_capture_even_on_async_adapter_decline() {
    for invoke in [echo::<0> as ScalarFunction, decline] {
        with_signature(&[7], 1, true, invoke, |m| {
            let (reaction, outer) = then(m, Value::String("unused".into()), false);
            let before = m.native.asynchronous.allocations;
            assert!(m.try_scalar_then(&reaction, &mut Vec::new()).unwrap());
            assert_eq!(INVOCATIONS.get(), 1);
            assert_eq!(m.native.asynchronous.allocations, before + 1);
            let outer = outer.borrow();
            let PromiseState::Adopt { next, .. } = &outer.state else { panic!() };
            assert!(matches!(async_state::settlement(next),
                Settlement::Fulfilled(value) if value == Value::from(u64::MAX)));
        });
    }
}

#[test]
fn borrowed_capture_mismatch_falls_back_once_and_ignored_inputs_still_count_toward_the_cap() {
    with_callback(&[7; 4], true, echo_wide::<3>, |m| {
        let captures = [Some(Value::from(1_u64)), Some(Value::Bool(true)), Some(Value::from(3_u64))];
        let (reaction, outer) = with_captures(m, Value::from(42_u64), false, &captures);
        let before = m.native.asynchronous.allocations;
        m.run_reaction(reaction, &mut Vec::new()).unwrap();
        assert_eq!(INVOCATIONS.get(), 0);
        assert_eq!(m.metrics.instructions, 2);
        assert_eq!(m.native.asynchronous.allocations, before + 1);
        let outer = outer.borrow();
        let PromiseState::Adopt { next, .. } = &outer.state else { panic!() };
        assert!(matches!(async_state::settlement(next),
            Settlement::Fulfilled(value) if value == Value::from(42_u64)));
    });
    with_signature(&[7; 32], 32, true, echo_wide::<31>, |m| {
        let captures: Vec<_> = (0..32).map(|i| Some(Value::from(u64::MAX - i))).collect();
        let (reaction, outer) = with_captures(m, Value::from(0_u64), false, &captures);
        let before = m.native.asynchronous.allocations;
        assert!(matches!(m.run_reaction(reaction, &mut Vec::new()),
            Err(ExecutionError::Trap(e)) if e.contains("call arguments and captures exceed 32")));
        assert_eq!(INVOCATIONS.get(), 0);
        assert_eq!(m.metrics.instructions, 0);
        assert_eq!(m.native.asynchronous.allocations, before);
        assert!(!outer.borrow().ready());
    });
}

#[test]
fn scalar_finally_keeps_the_peer_preserve_and_adoption_turns_for_both_outcomes() {
    for asynchronous in [false, true] {
        for rejected in [false, true] {
            for invoke in [echo::<0> as ScalarFunction, decline] {
                with_signature(&[7], 1, asynchronous, invoke, |m| {
                    let s = &mut m.native.asynchronous;
                    let source = s.settled_promise(Value::String("original".into()), rejected).unwrap();
                    let callback = s.callable(Callable::closure(0, &[Some(Value::from(77_u64))])).unwrap();
                    let outer = s.promise().unwrap();
                    let peer = s.promise().unwrap();
                    s.reaction(source.clone(), ReactionAction::Finally {
                        callback,
                        completion: outer.clone(),
                    }).unwrap();
                    s.reaction(source, ReactionAction::Then {
                        fulfilled: Value::Undefined,
                        rejected: Value::Undefined,
                        completion: peer.clone(),
                    }).unwrap();
                    let before = s.allocations;
                    let mut spare = Vec::new();
                    let job = s.reactions.pop_front().unwrap();
                    m.run_reaction(job, &mut spare).unwrap();
                    assert_eq!(INVOCATIONS.get(), 1);
                    assert_eq!(m.metrics.instructions, 2);
                    let s = &mut m.native.asynchronous;
                    assert_eq!(s.allocations, before + 2);
                    assert_eq!(s.reactions.len(), 2);
                    assert_eq!(s.reaction_job().unwrap().0, 0);
                    let job = s.reactions.pop_front().unwrap();
                    m.run_reaction(job, &mut spare).unwrap();
                    assert!(peer.borrow().ready());
                    assert!(!outer.borrow().ready());
                    let preserve = m.native.asynchronous.reactions.pop_front().unwrap();
                    assert!(matches!(async_state::settlement(&preserve.waiting),
                        Settlement::Fulfilled(v) if v == Value::from(77_u64)));
                    m.run_reaction(preserve, &mut spare).unwrap();
                    let s = &mut m.native.asynchronous;
                    for ready in [false, true] {
                        assert!(s.adoption_job().is_some());
                        s.run_adoption().unwrap();
                        assert_eq!(outer.borrow().ready(), ready);
                    }
                    let original = match async_state::settlement(&outer) {
                        Settlement::Rejected(value) if rejected => value,
                        Settlement::Fulfilled(value) if !rejected => value,
                        _ => panic!("finally changed the original outcome"),
                    };
                    assert_eq!(original, Value::String("original".into()));
                });
            }
        }
    }
}

#[test]
fn scalar_finally_reserves_the_async_promise_before_call_and_the_sync_wrapper_after_call() {
    for asynchronous in [false, true] {
        with_signature(&[7], 1, asynchronous, echo::<0>, |m| {
            let s = &mut m.native.asynchronous;
            let source = s.settled_promise(Value::Number(1.), false).unwrap();
            let callback = s.callable(Callable::closure(0, &[Some(Value::from(77_u64))])).unwrap();
            let outer = s.promise().unwrap();
            s.reaction(source, ReactionAction::Finally {
                callback,
                completion: outer.clone(),
            }).unwrap();
            let _roots: Vec<_> = (2..async_state::MAX_ASYNC).map(|_| s.promise().unwrap()).collect();
            let job = s.reactions.pop_front().unwrap();
            assert!(matches!(m.run_reaction(job, &mut Vec::new()),
                Err(ExecutionError::Trap(e)) if e.contains("live promise limit")));
            assert_eq!(INVOCATIONS.get(), u32::from(!asynchronous));
            assert_eq!(m.metrics.instructions, if asynchronous { 0 } else { 2 });
            assert!(!outer.borrow().ready());
        });
    }
}
