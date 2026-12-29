// SilicTS native scalar writeback analysis. Project license not selected.
// Only proven native locals with no managed definitions enter this pass.
// The default plan already handles all other registers, including the old
// value of a managed destination when a helper throws before assigning it.
use super::{Analysis, Function, Kind, Operation, MAX_BRIDGE_SLOTS};
use crate::values::{reads, successors};
use std::collections::{BTreeMap, VecDeque};
use std::fmt::Write;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Slots([u64; 4]);

impl Slots {
    fn add(&mut self, r: usize) {
        self.0[r / 64] |= 1 << (r % 64);
    }
    fn remove(&mut self, r: usize) {
        self.0[r / 64] &= !(1 << (r % 64));
    }
    fn has(self, r: usize) -> bool {
        self.0[r / 64] & (1 << (r % 64)) != 0
    }
    fn merge(&mut self, other: Self) -> bool {
        let before = *self;
        for (out, bits) in self.0.iter_mut().zip(other.0) {
            *out |= bits;
        }
        *self != before
    }
}

// Use the verifier's selector domains and the shared operand roles. A new
// opcode, a generator or unclassified selector keeps the original plan.
// SEQ_GET/SET/AT use individual operands, SEQ_OP a one-based source, unlike
// the packed windows used by VALUE_OP, BUFFER_OP, captures and calls.
fn classified(op: Operation, machine: bool) -> bool {
    match op {
        Operation::Value { opcode, b, c, .. } => match opcode {
            54 if machine => uvm_runtime::aot::valid_machine_buffer(b, c >> 16),
            54 => uvm_runtime::valid_buffer_operation(b, c >> 16),
            55 => uvm_runtime::valid_value_operation(b, c >> 16),
            59 => uvm_runtime::valid_promise_operation(b, c >> 16),
            84 => c == 0 || c >> 16 <= 1 && c & 0xffff != 0,
            0..=13
            | 17..=26
            | 28..=32
            | 34..=53
            | 56..=58
            | 60
            | 61
            | 64
            | 67
            | 68
            | 70
            | 72..=74
            | 81..=83
            | 85
            | 86 => true,
            _ => false,
        },
        _ => true,
    }
}

// The interpreter and checked/strict continuations retain full frame
// semantics. A synchronous native body, once entered, owns its allocas
// throughout a caught exception. Dirty flags at run time distinguish paths
// at joins. The bitset here is the union of possibly dirty inputs.
//
// An AWAIT that suspends writes back every register that a continuation
// needs, and the resumed body starts with clean locals. One that is ready
// goes on without a write. Its locals therefore stay possibly dirty.
//
// A native body receives the parameters in `arrivals` as native arguments,
// so they start like a value that has just been computed. The call at the PC
// of a row in `passed` takes those arguments from their locals. They reach
// the frame only if the general form of the call needs them (`Analysis::late`).
//
// Returns whether the new plan is in place.
pub(super) fn refine(
    f: &Function, a: &mut Analysis, eligible: &[bool], arrivals: Vec<usize>, passed: &BTreeMap<usize, Vec<usize>>,
) -> bool {
    if f.registers > 256
        || f.blocks.is_empty()
        || !eligible.contains(&true)
        || f.blocks.iter().any(|block| !classified(block.operation, f.bindings.machine_numbers))
    {
        return false;
    }
    let n = f.blocks.len();
    let mut incoming = vec![None; n];
    let mut entry = Slots::default();
    for &r in &arrivals { entry.add(r); }
    incoming[0] = Some(entry);
    let mut late = BTreeMap::new();
    let mut queued = vec![false; n];
    let mut queue = VecDeque::from([0]);
    let mut spill = vec![Slots::default(); n];
    while let Some(pc) = queue.pop_front() {
        queued[pc] = false;
        let block = &f.blocks[pc];
        let op = block.operation;
        let mut live = incoming[pc].unwrap();
        if !a.pure[pc] {
            // No new value has been published if a helper fails. Materialize
            // its inputs first, then propagate the remaining bits to catch.
            if matches!(op, Operation::Throw { .. } | Operation::Panic { .. }) {
                spill[pc] = live;
                live = Slots::default();
            } else if matches!(op, Operation::Value { opcode: 42, .. }) {
                f.frame_reads(pc, |r| if live.has(r) { spill[pc].add(r); });
            } else {
                let native = passed.get(&pc);
                reads(op, |r| {
                    if !live.has(r) { return; }
                    if native.is_some_and(|native| native.contains(&r)) {
                        late.entry(pc).or_insert_with(Slots::default).add(r);
                    } else {
                        spill[pc].add(r);
                        live.remove(r);
                    }
                });
            }
        }
        let mut propagate = |next: usize, slots| {
            if next >= n {
                return;
            }
            let changed = match &mut incoming[next] {
                None => {
                    incoming[next] = Some(slots);
                    true
                }
                Some(prior) => prior.merge(slots),
            };
            if changed && !queued[next] {
                queued[next] = true;
                queue.push_back(next);
            }
        };
        if !a.pure[pc] {
            if let Some(catch) = block.catch {
                let mut before_write = live;
                before_write.remove(catch.register);
                propagate(catch.block, before_write);
            }
        }
        for dst in crate::values::writes(op).into_iter().flatten() {
            if eligible[dst] {
                debug_assert!(a.pure[pc]);
                live.add(dst);
            }
        }
        successors(f, pc, |next| propagate(next, live));
    }

    // Reuse the existing bridge budget. No change at all if the additional
    // branch-local sites would exceed it, even in a highly branching CFG.
    // A throw materializes the full live frame, including values the
    // handler reads before any overwrite. Never republish dead temporaries
    // from a prior expression just because this is an exit.
    let Some(used) = super::NativeUses::all(f) else {
        return false;
    };
    let mut total = 0;
    let mut result = Vec::with_capacity(n);
    for (pc, old) in a.dirty_at.iter().enumerate() {
        let mut row: Vec<_> = old.iter().copied().filter(|&r| !eligible[r]).collect();
        if spill[pc] != Slots::default() {
            row.extend((0..f.registers).filter(|&r| spill[pc].has(r) && used.needs(pc, r)));
            row.sort_unstable();
        }
        total += row.len();
        if total > MAX_BRIDGE_SLOTS {
            return false;
        }
        result.push(row);
    }
    let late: BTreeMap<_, Vec<_>> = late.into_iter()
        .map(|(pc, row)| (pc, (0..f.registers).filter(|&r| row.has(r)).collect())).collect();
    if total + late.values().map(Vec::len).sum::<usize>() > MAX_BRIDGE_SLOTS { return false; }
    a.dirty_at = result;
    a.arrivals = arrivals;
    a.late = late;
    true
}

/// Whether every value that the slot of a native local ever holds is a
/// scalar of its own kind. A private native kind alone cannot prove that. Use
/// the verifier's whole-register fact, which includes earlier definitions,
/// implicit writes and alternate entries. Exclude argument windows, except
/// for the parameters that a native body has in a local (`arrivals`).
pub(super) fn permanent(f: &Function, kinds: &[Kind], arrivals: &[usize], r: usize) -> bool {
    let kind = match kinds[r] {
        Kind::UInt32 => Kind::Number,
        kind => kind,
    };
    (r >= f.arity || arrivals.contains(&r)) && kind.native() && super::verified_kind(f, r) == Some(kind)
}

/// The one tag of every value that the frame slot of `r` holds, if the slot
/// can hold only scalars and no native local has a newer value.
pub(super) fn frame_scalar(f: &Function, kinds: &[Kind], r: usize) -> Option<u8> {
    if r < f.arity || kinds[r].native() { return None; }
    f.verified_tags.get(r).copied().flatten().filter(|&tag| tag != 3)
}

/// MOVE between two scalar slots of the frame, as in a function that
/// suspends. Neither slot owns anything, and the source always has a value.
pub(super) fn copy_slot(
    out: &mut String, f: &Function, kinds: &[Kind], (to, from): (usize, usize), pc: usize,
    layout: uvm_runtime::kernel::layout::Layout10,
) -> bool {
    let Some(tag) = frame_scalar(f, kinds, to).filter(|&tag| frame_scalar(f, kinds, from) == Some(tag)) else { return false };
    copy_scalar(out, (to, from), tag, pc, layout);
    true
}

/// The slot `from` holds a scalar with this tag, and `to` holds only such.
pub(super) fn copy_scalar(
    out: &mut String, (to, from): (usize, usize), tag: u8, pc: usize, layout: uvm_runtime::kernel::layout::Layout10,
) {
    copy_between(out, &format!("copy_{pc}"), (to as isize, from as isize), tag, layout);
}

/// The same between any two slots, counted from the start of this frame.
pub(super) fn copy_between(
    out: &mut String, name: &str, (to, from): (isize, isize), tag: u8, layout: uvm_runtime::kernel::layout::Layout10,
) {
    let frame = super::strings::slot(out, name, 0, layout.pointer_bytes == 4);
    let (tag, fields) = match tag {
        1 => (layout.tag_number, vec![(layout.number_offset, "i64", 4)]),
        2 => (layout.tag_bool, vec![(layout.bool_offset, "i8", 1)]),
        4 => (layout.tag_null, Vec::new()),
        5 => (layout.tag_undefined, Vec::new()),
        _ => (layout.tag_primitive, vec![(layout.primitive_kind, "i8", 1), (layout.primitive_bits, "i64", 4)]),
    };
    writeln!(out, "  %{name}_to = getelementptr %uvm_slot, ptr {frame}, i32 {to}
  %{name}_from = getelementptr %uvm_slot, ptr {frame}, i32 {from}").unwrap();
    for (offset, ty, align) in fields {
        writeln!(out, "  %{name}_from_{offset} = getelementptr i8, ptr %{name}_from, i32 {offset}
  %{name}_value_{offset} = load {ty}, ptr %{name}_from_{offset}, align {align}
  %{name}_to_{offset} = getelementptr i8, ptr %{name}_to, i32 {offset}
  store {ty} %{name}_value_{offset}, ptr %{name}_to_{offset}, align {align}").unwrap();
    }
    writeln!(out, "  store i8 {tag}, ptr %{name}_to, align 4").unwrap();
}

/// The value of a Boolean slot of the frame as an i1.
pub(super) fn load_bool(
    out: &mut String, f: &Function, kinds: &[Kind], r: usize, pc: usize, layout: uvm_runtime::kernel::layout::Layout10,
) -> Option<String> {
    frame_scalar(f, kinds, r).filter(|&tag| tag == 2)?;
    let slot = super::strings::slot(out, &format!("flag_{pc}"), r, layout.pointer_bytes == 4);
    writeln!(out, "  %flag_{pc}_at = getelementptr i8, ptr {slot}, i32 {}
  %flag_{pc}_byte = load i8, ptr %flag_{pc}_at, align 1
  %flag_{pc} = icmp ne i8 %flag_{pc}_byte, 0", layout.bool_offset).unwrap();
    Some(format!("%flag_{pc}"))
}

/// Where the payload of a scalar kind lies in its slot.
fn payload(kind: Kind, layout: uvm_runtime::kernel::layout::Layout10) -> (u32, &'static str, u32) {
    match kind {
        Kind::Number => (layout.number_offset, "i64", 4),
        Kind::Bool => (layout.bool_offset, "i8", 1),
        _ => (layout.primitive_bits, "i64", 4),
    }
}

/// The canonical bits of a register whose slot holds a value of `kind`.
pub(super) fn frame_bits(
    out: &mut String, kind: Kind, r: usize, name: &str, layout: uvm_runtime::kernel::layout::Layout10,
) -> String {
    let (offset, ty, align) = payload(kind, layout);
    let slot = super::strings::slot(out, name, r, layout.pointer_bytes == 4);
    writeln!(out, "  %{name}_at = getelementptr i8, ptr {slot}, i32 {offset}
  %{name}_payload = load {ty}, ptr %{name}_at, align {align}").unwrap();
    if kind != Kind::Bool { return format!("%{name}_payload"); }
    writeln!(out, "  %{name}_wide = zext i8 %{name}_payload to i64").unwrap();
    format!("%{name}_wide")
}

/// Write canonical bits to a slot that only ever holds scalars.
pub(super) fn store_frame_bits(
    out: &mut String, kind: Kind, r: usize, bits: &str, name: &str, layout: uvm_runtime::kernel::layout::Layout10,
) {
    let (offset, ty, align) = payload(kind, layout);
    let slot = super::strings::slot(out, name, r, layout.pointer_bytes == 4);
    let tag = match kind {
        Kind::Primitive(k) => {
            writeln!(out, "  %{name}_kind = getelementptr i8, ptr {slot}, i32 {}
  store i8 {k}, ptr %{name}_kind, align 1", layout.primitive_kind).unwrap();
            layout.tag_primitive
        }
        Kind::Bool => layout.tag_bool,
        _ => layout.tag_number,
    };
    let bits = if kind == Kind::Bool {
        writeln!(out, "  %{name}_flag = trunc i64 {bits} to i8").unwrap();
        format!("%{name}_flag")
    } else { bits.to_owned() };
    writeln!(out, "  %{name}_at = getelementptr i8, ptr {slot}, i32 {offset}
  store {ty} {bits}, ptr %{name}_at, align {align}
  store i8 {tag}, ptr {slot}, align 4").unwrap();
}

/// Copy a scalar that the runtime has just left in the frame to its local.
/// The verifier proves the tag of the result, so nothing is tested again.
pub(super) fn load_result(
    out: &mut String, kind: Kind, r: usize, pc: impl std::fmt::Display, layout: uvm_runtime::kernel::layout::Layout10,
) {
    let (offset, ty, align) = match kind {
        Kind::Number => (layout.number_offset, "i64", 4),
        Kind::Bool => (layout.bool_offset, "i8", 1),
        _ => (layout.primitive_bits, "i64", 4),
    };
    let slot = super::strings::slot(out, &format!("result_{pc}"), r, layout.pointer_bytes == 4);
    writeln!(out, "  %result_{pc}_at = getelementptr i8, ptr {slot}, i32 {offset}
  %result_{pc}_{} = load {ty}, ptr %result_{pc}_at, align {align}", if kind == Kind::Bool { "byte" } else { "raw" }).unwrap();
    if kind == Kind::Bool { writeln!(out, "  %result_{pc}_raw = zext i8 %result_{pc}_byte to i64").unwrap(); }
    super::store_bits(out, r, kind, &format!("%result_{pc}_raw"), &format!("result_{pc}_value"));
}

/// Write the complete dirty set directly to the frame, only when every slot
/// is a permanent scalar.
pub(super) fn write_frame(
    out: &mut String,
    f: &Function,
    kinds: &[Kind],
    arrivals: &[usize],
    registers: &[usize],
    // One instruction can write back on its direct and on its general path.
    // Each of them needs its own names.
    site: impl std::fmt::Display,
    layout: uvm_runtime::kernel::layout::Layout10,
) -> bool {
    if registers.is_empty() || !registers.iter().all(|&r| permanent(f, kinds, arrivals, r)) {
        return false;
    }
    // No calls or collection points during these writes. Fetch the
    // current arena and its logical base once at this boundary.
    // A clean local can be uninitialized on a join. Only load dirty ones.
    out.push_str("  ; silicts-internal\n");
    let frame = super::strings::slot(out, &format!("spill_{site}"), 0, layout.pointer_bytes == 4);
    for &r in registers {
        let kind = kinds[r];
        let p = format!("spill_{site}_{r}");
        writeln!(out, "  %{p}_dirty = load i1, ptr %dirty_{r}
  br i1 %{p}_dirty, label %{p}_write, label %{p}_done
{p}_write:
  %{p}_slot = getelementptr %uvm_slot, ptr {frame}, i32 {r}
  %{p}_value = load {}, ptr %r{r}", kind.llvm()).unwrap();
        let (tag, offset, value, align) = match kind {
            Kind::Primitive(k) => {
                let bits = crate::primitive::to_bits(out, k, &format!("%{p}_value"), &p);
                writeln!(out, "  %{p}_kind = getelementptr i8, ptr %{p}_slot, i32 {}
  store i8 {k}, ptr %{p}_kind, align 1", layout.primitive_kind).unwrap();
                (layout.tag_primitive, layout.primitive_bits, format!("i64 {bits}"), 4)
            }
            Kind::Bool => {
                writeln!(out, "  %{p}_bool = zext i1 %{p}_value to i8").unwrap();
                (layout.tag_bool, layout.bool_offset, format!("i8 %{p}_bool"), 1)
            }
            Kind::Number | Kind::UInt32 => {
                let number = if kind == Kind::UInt32 {
                    writeln!(out, "  %{p}_number = uitofp i32 %{p}_value to double").unwrap();
                    format!("%{p}_number")
                } else {
                    format!("%{p}_value")
                };
                (layout.tag_number, layout.number_offset, format!("double {number}"), 4)
            }
            _ => unreachable!(),
        };
        writeln!(out, "  %{p}_payload = getelementptr i8, ptr %{p}_slot, i32 {offset}
  store {value}, ptr %{p}_payload, align {align}
  store i8 {tag}, ptr %{p}_slot, align 4
  store i1 false, ptr %dirty_{r}
  br label %{p}_done
{p}_done:").unwrap();
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::guard_program;
    use uvm_runtime::kernel::layout::abi10;

    #[test]
    fn an_async_clock_result_is_saved_by_the_await_without_a_setter() {
        let op = |opcode, a, b| Operation::Value { opcode, a, b, c: 0 };
        let mut p = guard_program(vec![
            op(0, 0, 1), op(3, 1, 0), op(49, 2, 0), op(3, 3, 2),
            // Reading the private iterator aliases its original undefined marker.
            op(3, 0, 1), Operation::Poll, op(0, 4, 5), op(42, 5, 4),
            Operation::Branch { register: 4, when_false: 5 },
            Operation::Return { register: 3 },
        ], 6, 0);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.is_async = true;
        f.bindings.machine_numbers = true;
        f.verified_tags = vec![None, None, Some(13), Some(13), Some(2), None];
        f.suspensions.push(uvm_runtime::aot::SuspendMask { pc: 7, first: 0, dead: 0b10_0111 });
        let linked = |p: &crate::ir::Program| {
            crate::emit_linked_llvm(p, "xtensa-esp-elf", true, true, false, abi10(4, 0)).unwrap().0
        };
        let ir = linked(&p);
        let setup = ir.split_once("pc_4:\n").unwrap().1.split_once("pc_5:\n").unwrap().0;
        assert!(setup.contains("store i32 4, ptr %position_pc"));
        // The time stays in its local until the await parks the body.
        assert!(!setup.contains("%spill_"));
        assert!(setup.contains("%counted_4 = add i32 %count_4, 1"));
        assert!(!setup.contains("call "));
        let parked = ir.split_once("spill_7:\n").unwrap().1.split_once("%await_slow_7 = call i32 @uvm_aot_await").unwrap().0;
        assert!(parked.contains("store i64 %spill_7_3_value, ptr %spill_7_3_payload"));
        assert!(parked.contains("store i1 false, ptr %dirty_3"));
        // A copy of an owner does not read it either.
        p.functions[0].blocks[4].operation = op(3, 5, 1);
        let changed = linked(&p);
        let copy = changed.split_once("pc_4:\n").unwrap().1.split_once("pc_5:\n").unwrap().0;
        assert!(copy.contains("call i32 @uvm_aot_move(ptr %ctx, i32 5, i32 1,"));
        assert!(!copy.contains("%spill_") && !copy.contains("%flushed_status_4_3"));
        // No verified physical tag still requires the checked setter.
        p.functions[0].blocks[4].operation = op(3, 0, 1);
        p.functions[0].verified_tags[3] = None;
        assert!(linked(&p).contains("%flushed_status_7_3"));
    }

    #[test]
    fn await_frame_needs_a_linked_fixed_body_and_a_complete_physical_proof() {
        let op = |opcode, a, b| Operation::Value { opcode, a, b, c: 0 };
        let mut p = guard_program(vec![
            op(0, 0, 5), op(0, 1, 0), op(42, 2, 0),
            Operation::Branch { register: 0, when_false: 5 },
            Operation::Jump { target: 1 },
            Operation::Return { register: 1 },
        ], 3, 0);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.is_async = true;
        f.verified_tags = vec![Some(2), Some(1), None];
        f.suspensions.push(uvm_runtime::aot::SuspendMask { pc: 2, first: 0, dead: 4 });
        for (triple, layout) in [
            ("xtensa-esp-elf", abi10(4, 0)),
            ("xtensa-esp-elf", abi10(4, 1)),
            ("x86_64-pc-windows-msvc", abi10(8, 1)),
        ] {
            let linked = |fixed| crate::emit_linked_llvm(&p, triple, true, fixed, false, layout).unwrap().0;
            let ir = linked(true);
            let start = ir.find("spill_2:").unwrap();
            let retry = ir.find("%await_slow_2 = call i32 @uvm_aot_await").unwrap();
            let stores = &ir[start..retry];
            assert!(ir.find("%ready_2 = call i32 @uvm_aot_await").unwrap() < start);
            assert_eq!(stores.matches("load ptr, ptr %spill_2_slots_ptr").count(), 1);
            assert!(stores.contains("store i8 2, ptr %spill_2_0_slot"));
            assert!(stores.contains("store i8 1, ptr %spill_2_1_slot"));
            assert!(stores.contains("store double %spill_2_1_"));
            assert!(!stores.contains("call "));
            assert!(!linked(false).contains("%spill_2_slots_ptr"));
            let raw = crate::emit_fixed_llvm(&p, triple).unwrap();
            assert!(raw.contains("%flushed_status_2_0"));
            assert!(!raw.contains("%spill_2_slots_ptr"));
        }
        // A native shadow alone cannot authorize overwriting an old owner.
        // Preserve both setter calls, including their error and drop order.
        p.functions[0].verified_tags[1] = None;
        let ir = crate::emit_linked_llvm(&p, "xtensa-esp-elf", true, true, false, abi10(4, 0)).unwrap().0;
        assert!(!ir.contains("%spill_2_slots_ptr"));
        assert!(ir.find("%flushed_status_2_0").unwrap() < ir.find("%flushed_status_2_1").unwrap());
    }

    #[test]
    fn a_scalar_copy_in_the_frame_needs_one_exact_tag_for_both_slots() {
        let mut p = guard_program(vec![Operation::Return { register: 0 }], 9, 1);
        let f = &mut p.functions[0];
        f.verified_tags = vec![Some(1), Some(1), Some(1), Some(2), Some(2), Some(13), Some(13), Some(5), Some(5)];
        let mut kinds = [Kind::Dynamic; 9];
        let copy = |f: &Function, kinds: &[Kind], to, from| {
            let mut ir = String::new();
            let copied = copy_slot(&mut ir, f, kinds, (to, from), 7, abi10(4, 0));
            assert_eq!(copied, !ir.is_empty());
            assert!(!ir.contains("call "));
            copied.then_some(ir)
        };
        let number = copy(f, &kinds, 1, 2).unwrap();
        assert!(number.contains("load i64, ptr %copy_7_from_8, align 4") && number.contains("store i8 1, ptr %copy_7_to, align 4"));
        assert!(copy(f, &kinds, 3, 4).unwrap().contains("store i8 %copy_7_value_1, ptr %copy_7_to_1, align 1"));
        let wide = copy(f, &kinds, 5, 6).unwrap();
        // The kind of the integer and all its bits.
        assert!(wide.contains("load i8, ptr %copy_7_from_1") && wide.contains("load i64, ptr %copy_7_from_4, align 4"));
        assert!(wide.contains("store i8 6, ptr %copy_7_to, align 4"));
        let missing = copy(f, &kinds, 7, 8).unwrap();
        assert!(missing.contains("store i8 5, ptr %copy_7_to") && !missing.contains("load i8") && !missing.contains("load i64"));
        // An argument, another kind and a value that lives in a native local.
        for (to, from) in [(1, 0), (0, 1), (1, 3), (7, 1)] { assert!(copy(f, &kinds, to, from).is_none()); }
        kinds[2] = Kind::Number;
        assert!(copy(f, &kinds, 1, 2).is_none() && copy(f, &kinds, 2, 1).is_none());
        // Text and records own storage. Other slots have no exact tag.
        for tag in [Some(3), None] {
            f.verified_tags[3] = tag;
            f.verified_tags[4] = tag;
            assert!(copy(f, &kinds, 3, 4).is_none());
            assert!(load_bool(&mut String::new(), f, &kinds, 3, 7, abi10(4, 0)).is_none());
        }
        f.verified_tags[3] = Some(2);
        let mut ir = String::new();
        assert_eq!(load_bool(&mut ir, f, &kinds, 3, 7, abi10(8, 0)).as_deref(), Some("%flag_7"));
        assert!(ir.contains("getelementptr i8, ptr %flag_7_slot, i32 1") && !ir.contains("call "));
        kinds[3] = Kind::Bool;
        assert!(load_bool(&mut ir, f, &kinds, 3, 7, abi10(4, 0)).is_none());
    }

    #[test]
    fn await_frame_preserves_bits_and_declines_arguments_and_inexact_tags() {
        let mut p = guard_program(vec![Operation::Return { register: 0 }], 6, 1);
        let f = &mut p.functions[0];
        f.verified_tags = vec![Some(2), Some(6), Some(14), Some(13), Some(1), Some(1)];
        let kinds = [
            Kind::Bool, Kind::Primitive(1), Kind::Primitive(9),
            Kind::Primitive(8), Kind::UInt32, Kind::Number,
        ];
        let mut ir = String::new();
        assert!(!write_frame(&mut ir, f, &kinds, &[], &[0, 1], 5, abi10(4, 0)));
        assert!(ir.is_empty());
        assert!(write_frame(&mut ir, f, &kinds, &[], &[1, 2, 3, 4, 5], 5, abi10(4, 0)));
        assert!(ir.contains("zext i8 %spill_5_1_value to i64"));
        assert!(ir.contains("bitcast float %spill_5_2_value to i32"));
        assert!(ir.contains("store i64 %spill_5_3_value, ptr %spill_5_3_payload, align 4"));
        assert!(ir.contains("uitofp i32 %spill_5_4_value to double"));
        assert!(ir.contains("store double %spill_5_5_value, ptr %spill_5_5_payload"));
        ir.clear();
        // The slot of a parameter that arrived in a local is the body's own.
        assert!(write_frame(&mut ir, f, &kinds, &[0], &[0, 1], 5, abi10(4, 0)));
        assert!(ir.contains("%spill_5_0_slot = getelementptr %uvm_slot"));
        ir.clear();
        f.verified_tags[3] = Some(12);
        assert!(!write_frame(&mut ir, f, &kinds, &[], &[1, 2, 3], 5, abi10(4, 0)));
        assert!(ir.is_empty());
    }

    #[test]
    fn spill_selectors_follow_verified_operand_domains() {
        let value = |opcode, b, c| Operation::Value { opcode, a: 0, b, c };
        for selector in 0..=256 {
            for count in 0..=8 {
                let op = |code| classified(value(code, selector, count << 16), false);
                assert_eq!(op(54), uvm_runtime::valid_buffer_operation(selector, count));
                assert_eq!(classified(value(54, selector, count << 16), true),
                    uvm_runtime::aot::valid_machine_buffer(selector, count));
                assert_eq!(op(55), uvm_runtime::valid_value_operation(selector, count));
                assert_eq!(
                    op(59),
                    uvm_runtime::valid_promise_operation(selector, count)
                );
            }
        }
        for opcode in 0..=255 {
            if matches!(opcode, 54 | 55 | 59) {
                continue;
            }
            assert_eq!(
                classified(value(opcode, 0, 0), false),
                crate::operation_name(opcode).is_some() && !matches!(opcode, 62 | 63 | 66),
                "operand role decision for opcode {opcode}"
            );
        }
        assert!(!classified(value(84, 0, 2 << 16 | 1), false));
    }
}
