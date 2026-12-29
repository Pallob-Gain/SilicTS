// SilicTS owner-local callback storage. Project license not selected.
use super::*;
use crate::tests::{fixture, function, instruction};

#[test]
fn synchronous_callbacks_and_bindings_share_empty_storage_until_reset() {
    let mut r = Runtime::new(fixture(), 0).unwrap();
    let slots = r.entry_scratch.0.as_ref().unwrap().slots.as_ptr();
    for count in 1..=4 {
        r.event(1, "click");
        assert!(!r.is_faulted());
        assert_eq!(r.widgets[1].text, format!("Count: {count}"));
        let spare = r.entry_scratch.0.as_ref().unwrap();
        assert!(spare.slots.is_empty() && spare.callers.is_empty());
        assert_eq!(spare.slots.as_ptr(), slots);
    }
    r.release();
    assert!(r.entry_scratch.0.is_none());
    r.reset();
    assert_eq!(r.widgets[1].text, "Count: 0");
    // The initial binding has run, but the first event faults on arity.
    r.event_arguments(1, "click", &[], &[Value::Null]);
    assert!(r.is_faulted());
    assert!(r.entry_scratch.0.is_none());
    assert!(r.change_mask.is_empty());
}

#[test]
fn nested_calls_reuse_both_vectors_without_pinning_a_capture_or_failed_frame() {
    let mut p = fixture();
    p.bindings.clear();
    p.startup = Some(0);
    p.functions[1] = function(vec![instruction(33, 1, 2, 1 << 16), instruction(16, 1, 0, 0)], 2);
    p.functions[1].captures = 1;
    p.functions[1].arity = 1;
    let mut child = function(vec![instruction(16, 0, 0, 0)], 3);
    child.arity = 1;
    p.functions.push(child);
    let mut r = Runtime::new(p, 0).unwrap();
    assert!(r.entry_scratch.0.is_none()); // a one-shot startup never keeps its registers
    let mut addresses = None;
    let root = crate::variable::CellRef::new(Value::Null);
    for _ in 0..3 {
        r.event_arguments(1, "input", &[Value::Cell(root.clone())], &[]);
        assert!(!r.is_faulted());
        let spare = r.entry_scratch.0.as_ref().unwrap();
        assert!(spare.slots.is_empty() && spare.callers.is_empty());
        assert!(spare.slots.capacity() >= 5 && spare.callers.capacity() >= 1);
        let buffers = (spare.slots.as_ptr(), spare.callers.as_ptr());
        assert_eq!(*addresses.get_or_insert(buffers), buffers);
        assert_eq!(crate::variable::CellRef::strong_count(&root), 1);
    }
    r.budget = r.metrics.instructions + 1; // trap in the child with a live root in the caller
    r.event_arguments(1, "input", &[Value::Cell(root.clone())], &[]);
    assert!(r.is_faulted());
    assert!(r.entry_scratch.0.is_none());
    assert_eq!(crate::variable::CellRef::strong_count(&root), 1);
    r.budget = 0;
    r.reset();
    assert!(!r.is_faulted());
    assert!(r.entry_scratch.0.is_none());
}

#[test]
fn suspended_entry_keeps_its_own_storage_across_an_unrelated_event() {
    let mut p = fixture();
    let mut f = function(vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)], 2);
    f.is_async = true;
    f.arity = 2;
    p.functions.push(f);
    let mut r = Runtime::new(p, 0).unwrap();
    let slots = r.entry_scratch.0.as_ref().unwrap().slots.as_ptr();
    r.event_arguments(2, "input", &[], &[Value::Number(42.), Value::String("saved".into())]);
    let task = &r.native.asynchronous.tasks[0];
    assert_eq!(task.registers.direct_bytes(), 5);
    let completion = task.completion.clone();
    r.event(1, "click");
    assert_eq!(r.entry_scratch.0.as_ref().unwrap().slots.as_ptr(), slots);
    assert!(r.poll_events());
    assert!(!r.is_faulted());
    assert!(matches!(async_state::settlement(&completion),
        async_state::Settlement::Fulfilled(Value::Number(n)) if n == 42.));
}

#[test]
fn compiled_entry_seeds_only_the_zero_charge_prefix_and_releases_inputs() {
    let root = crate::variable::CellRef::new(Value::Null);
    let captures = [Value::Cell(root.clone())];
    let args = [Value::Number(-0.), Value::String("é".into()), Value::Bool(true)];
    let mut spare = EntryBuffers::default();
    let (slots, _, bound) = spare.take_frame(5, true, &captures, &args);
    assert_eq!(bound, 2);
    assert_eq!(crate::variable::CellRef::strong_count(&root), 3);
    assert!(matches!(slots[1], Some(Value::Number(n)) if n.is_sign_negative()));
    assert!(slots[2..].iter().all(Option::is_none));
    let address = slots.as_ptr();
    spare.slots = slots.into_empty();
    assert_eq!(crate::variable::CellRef::strong_count(&root), 2);
    // The interpreter still validates every incoming register.
    let (slots, _, bound) = spare.take_frame(5, false, &captures, &args);
    assert_eq!(bound, 0);
    assert_eq!(slots.as_ptr(), address);
    assert!(slots.iter().all(Option::is_none));
    spare.slots = slots.into_empty();
    let (slots, _, bound) = spare.take_frame(2, true, &captures, &args[..1]);
    assert_eq!(bound, 2);
    assert_eq!(slots.len(), 2);
    drop(slots);
    assert_eq!(crate::variable::CellRef::strong_count(&root), 2);
}

#[test]
fn typed_callback_prefix_preserves_bits_and_keeps_the_live_cell_owner() {
    let root = crate::variable::CellRef::new(Value::Bool(false));
    let exact = primitives::Primitive::new(1, 0xff).unwrap();
    let captures = [Value::Cell(root.clone()), Value::primitive(exact)];
    let bits = 0x7ff8_0123_4567_89ab;
    let inputs = [Value::Number(f64::from_bits(bits)), Value::Bool(true)];
    let mut buffers = EntryBuffers::default();
    for _ in 0..2 {
        let (slots, _, bound) = buffers.take_frame(6, true, &captures, &inputs);
        assert_eq!(bound, 4);
        assert!(matches!(&slots[0], Some(Value::Cell(c)) if crate::variable::CellRef::ptr_eq(c, &root)));
        assert!(matches!(slots[1], Some(Value::Primitive(k, b)) if b.unpack(k).same_value(exact)));
        assert!(matches!(slots[2], Some(Value::Number(n)) if n.to_bits() == bits));
        assert!(matches!(slots[3], Some(Value::Bool(true))));
        assert!(slots[4..].iter().all(Option::is_none));
        assert_eq!(crate::variable::CellRef::strong_count(&root), 3);
        buffers.slots = slots.into_empty();
        assert_eq!(crate::variable::CellRef::strong_count(&root), 2);
    }
}

#[test]
fn frame_jobs_borrow_existing_event_storage_across_polls_without_retaining_captures() {
    use crate::aot::*;
    thread_local! {
        static SEEN: std::cell::RefCell<Vec<usize>> = const { std::cell::RefCell::new(Vec::new()) };
    }
    let mut p = fixture();
    p.bindings.clear();
    let mut f = function(vec![instruction(16, 2, 0, 0)], 6);
    f.captures = 2;
    f.arity = 3;
    p.functions = vec![f];
    unsafe extern "C" fn event(ctx: *mut Context) -> i32 {
        let m = &mut *ctx.cast::<Machine<'_>>();
        let Some(Value::Cell(root)) = &m.registers[0] else { return TRAP };
        if m.invocation.register_strings != 2 || !matches!(m.registers[2], Some(Value::Number(_)))
            || m.registers[3..].iter().any(Option::is_some)
        {
            return TRAP;
        }
        SEEN.with(|v| v.borrow_mut().push(m.registers.as_ptr() as usize));
        let stop = matches!(*root.borrow(), Value::Bool(true));
        m.registers[5] = Some(Value::Cell(root.clone()));
        if stop { uvm_aot_throw(ctx, 1) } else { uvm_aot_return(ctx, 2) }
    }
    let abi = unsafe { CompiledProgram::new(p.aot_ir().fingerprint, vec![event]) };
    let mut r = Runtime::new_aot(p, 0, abi).unwrap();
    let root = crate::variable::CellRef::new(Value::Bool(false));
    let captures = [Value::Cell(root.clone()), Value::String("ab".into())];
    let frame = |r: &mut Runtime| {
        let scheduler = &mut r.native.asynchronous;
        let callback = scheduler.callable(async_state::Callable::Function {
            function: 0, captures: captures.to_vec(),
        }).unwrap();
        scheduler.timers.add_frame(callback).unwrap();
        assert!(r.animation_frame());
    };
    // A timer-only owner does not acquire a persistent cache.
    frame(&mut r);
    assert!(r.entry_scratch.0.is_none());
    SEEN.with(|v| v.borrow_mut().clear());
    r.event_arguments(0, "input", &captures, &[Value::Number(1.)]);
    let slots = r.entry_scratch.0.as_ref().unwrap().slots.as_ptr() as usize;
    for _ in 0..3 {
        frame(&mut r);
        assert!(!r.is_faulted());
        assert_eq!(crate::variable::CellRef::strong_count(&root), 2);
        let spare = r.entry_scratch.0.as_ref().unwrap();
        assert!(spare.slots.is_empty() && spare.callers.is_empty());
        assert_eq!(spare.slots.as_ptr() as usize, slots);
    }
    assert_eq!(SEEN.with(|v| v.take()), [slots; 4]);
    *root.borrow_mut() = Value::Bool(true);
    frame(&mut r);
    assert!(r.is_faulted());
    assert!(r.entry_scratch.0.is_none());
    assert_eq!(crate::variable::CellRef::strong_count(&root), 2);
}

#[test]
fn oversized_arenas_never_stay_on_the_owner() {
    let mut scratch = EntryScratch::default();
    let large = EntryScratch::LIMIT / std::mem::size_of::<Option<Value>>() + 1;
    assert!(!EntryScratch::eligible(&function(vec![instruction(16, 0, 0, 0)], large)));
    let mut registers = Registers::from(vec![None; 1]);
    let caller = registers.enter(0..0, large, false).unwrap();
    registers.leave(caller);
    scratch.save(registers, Vec::new());
    assert!(scratch.0.is_none());
}
