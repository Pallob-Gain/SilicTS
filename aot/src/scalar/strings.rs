// SilicTS fixed-package v10 string reads. Project license not selected.
use super::{borrows::Borrows, fast_status, spills, Function, Kind, Operation};
use std::fmt::Write;
use uvm_runtime::kernel::layout::Layout10;

// The invocation lives for the entire function. Its registers may be rebound
// or reallocated at a helper boundary. Load both fields on the use side of
// every such boundary, including the GC poll. LLVM can merge adjacent loads.
// %uvm_slot is the target's selected stride (including optional BigInt).
pub(super) fn slot(out: &mut String, prefix: &str, register: usize, xtensa: bool) -> String {
    let align = if xtensa { 4 } else { 8 };
    writeln!(out, "  %{prefix}_slots_ptr = getelementptr %uvm_invocation, ptr %position, i32 0, i32 2
  %{prefix}_base_ptr = getelementptr %uvm_invocation, ptr %position, i32 0, i32 3
  %{prefix}_slots = load ptr, ptr %{prefix}_slots_ptr, align {align}
  %{prefix}_base = load i32, ptr %{prefix}_base_ptr, align 4
  %{prefix}_index = add i32 %{prefix}_base, {register}
  %{prefix}_slot = getelementptr %uvm_slot, ptr %{prefix}_slots, i32 %{prefix}_index").unwrap();
    format!("%{prefix}_slot")
}

/// Only after a verifier proof or a successful slot-tag guard. v10 specifies
/// one pointer-width of tag/padding, then the complete uvm_sref payload.
pub(super) fn sref(out: &mut String, prefix: &str, slot: &str, xtensa: bool) -> String {
    let offset = if xtensa { 4 } else { 8 };
    writeln!(out, "  %{prefix}_sref = getelementptr i8, ptr {slot}, i32 {offset}").unwrap();
    format!("%{prefix}_sref")
}

/// The operands of an equality whose slot tag is still unknown.
#[derive(Clone, Copy)]
pub(super) enum Guard { None, Left, Right, Both }

#[derive(Clone, Copy)]
pub(super) enum Read {
    Equal { left: usize, right: usize, guard: Guard },
    /// UTF-16 units, or UTF-8 bytes for the text cursor.
    Length { input: usize, poll: bool, machine: bool, bytes: bool },
    /// Test the live tag of a slot. Bit n of the mask accepts representation
    /// n, and bit 0 every value without a scalar representation.
    Kind { input: usize, mask: usize },
    /// Test whether a value counts as true. An object, null and undefined
    /// show it in their tag. The helper decides for any other value.
    Truthy { input: usize, c: usize },
    /// Test whether a slot holds a closure of one function. An earlier test
    /// of the same value can already know the function that it holds.
    Function { input: usize, function: usize, known: Option<usize> },
    /// The helper decides. Its verified scalar is read back from the slot.
    Checked { name: &'static str, b: usize, c: usize },
    /// The UTF-16 unit of a string at an i32 index.
    Unit { text: usize, index: usize, c: usize },
}

/// The verified result of a predicate, a search or a character read.
fn scalar_result(selector: usize) -> bool {
    matches!(selector, 3 | 12 | 13 | 28 | 29 | 33 | 47 | 48 | 66 | 69..=72 | 164 | 170 | 175..=177 | 225)
}

// Inputs are checked for definite assignment and recomputed concrete
// representations by the package verifier. A dynamic argument may be e.g.
// an array, so SEQ_OP cannot use this rule solely on its numeric result.
pub(super) fn read(function: &Function, op: Operation) -> Option<Read> {
    let tag = |r: usize| function.verified_tags.get(r).copied().flatten();
    let machine = function.bindings.machine_numbers;
    match op {
        Operation::Value { opcode: 9, a, b, c } => {
            let guard = match (tag(b), tag(c)) {
                (Some(3), Some(3)) => Guard::None,
                (Some(3), None) => Guard::Right,
                (None, Some(3)) => Guard::Left,
                // Values read from arrays, fields and closures arrive
                // without a proof. Two tag loads select the same comparison.
                (None, None) if machine && tag(a) == Some(2) => Guard::Both,
                // null and undefined each equal only themselves.
                (None, Some(id @ (4 | 5))) if machine && tag(a) == Some(2) =>
                    return Some(Read::Kind { input: b, mask: 1 << id }),
                (Some(id @ (4 | 5)), None) if machine && tag(a) == Some(2) =>
                    return Some(Read::Kind { input: c, mask: 1 << id }),
                (None, Some(_)) | (Some(_), None) if machine && tag(a) == Some(2) =>
                    return Some(Read::Checked { name: "eq", b, c }),
                _ => return None,
            };
            Some(Read::Equal { left: b, right: c, guard })
        }
        // An ordered comparison or NOT traps on any other input.
        Operation::Value { opcode: opcode @ (10 | 11), a, b, c } if machine && tag(a) == Some(2)
            && (tag(b).is_none() || tag(c).is_none()) =>
            Some(Read::Checked { name: if opcode == 10 { "lt" } else { "le" }, b, c }),
        Operation::Value { opcode: 12, a, b, c } if machine && tag(a) == Some(2) && tag(b).is_none() =>
            Some(Read::Checked { name: "not", b, c }),
        // TRUTHY of an exact numeric or Boolean input has a native form.
        Operation::Value { opcode: 55, a, b: 32, c } if machine && c >> 16 == 1
            && tag(a) == Some(2) && matches!(tag(c & 0xffff), None | Some(3..=5)) =>
            Some(if tag(c & 0xffff).is_none() { Read::Truthy { input: c & 0xffff, c } }
                else { Read::Checked { name: "value_op", b: 32, c } }),
        Operation::Value { opcode: 68, a, b, c } if machine && tag(a) == Some(2) && tag(b).is_none() =>
            Some(Read::Kind { input: b, mask: c }),
        Operation::Value { opcode: 85, a, b, c } if machine && tag(a) == Some(2) =>
            Some(Read::Function { input: b, function: c, known: None }),
        Operation::Value { opcode: 86, a, b, c } if machine && matches!(tag(a), Some(1 | 2 | 6..=15)) =>
            Some(Read::Checked { name: "closure_capture", b, c }),
        Operation::Value { opcode: 55, a, b: 66, c } if machine && c >> 16 == 2 && tag(a) == Some(8)
            && tag(c & 0xffff) == Some(3) && tag((c & 0xffff) + 1) == Some(11) =>
            Some(Read::Unit { text: c & 0xffff, index: (c & 0xffff) + 1, c }),
        Operation::Value { opcode: 55, a, b, c } if machine && scalar_result(b)
            && matches!(tag(a), Some(1 | 2 | 6..=15)) => {
            let (name, b, c) = crate::direct_value_call(b, c).unwrap_or(("value_op", b, c));
            Some(Read::Checked { name, b, c })
        }
        Operation::Value { opcode: 55, b: 64, c, .. }
            if c >> 16 == 1 && tag(c & 0xffff) == Some(3) =>
            Some(Read::Length { input: c & 0xffff, poll: true, machine, bytes: false }),
        Operation::Value { opcode: 55, b: 236, c, .. } if machine && c >> 16 == 1 && tag(c & 0xffff) == Some(3) =>
            Some(Read::Length { input: c & 0xffff, poll: true, machine, bytes: true }),
        Operation::Value { opcode: 84, b, c: 0, .. } if tag(b) == Some(3) =>
            Some(Read::Length { input: b, poll: false, machine, bytes: false }),
        _ => None,
    }
}

/// The first of several tests which compare one value with one function after
/// the other. A failed test is the only way to the next one, and nothing runs
/// between them. The register therefore still holds the value of the first.
fn first_test(function: &Function, pc: usize) -> Option<usize> {
    let test = |pc: usize| match function.blocks[pc].operation {
        Operation::Value { opcode: 85, a, b, .. } if a != b && matches!(read(function, function.blocks[pc].operation), Some(Read::Function { .. })) => Some((a, b)),
        _ => None,
    };
    let (_, input) = test(pc)?;
    let mut entries = vec![0usize; function.blocks.len()];
    let mut from = vec![0; function.blocks.len()];
    for block in &function.blocks {
        if let Operation::Jump { target } | Operation::Branch { when_false: target, .. } = block.operation {
            entries[target] += 1;
            from[target] = block.pc;
        }
        if let Some(catch) = block.catch { entries[catch.block] += 2; }
    }
    let mut first = pc;
    loop {
        let falls = first == 0 || !matches!(function.blocks[first - 1].operation, Operation::Jump { .. } | Operation::Return { .. });
        let branch = from[first];
        if falls || entries[first] != 1 || branch == 0 || branch > first || entries[branch] != 0 { break; }
        let Operation::Branch { register, .. } = function.blocks[branch].operation else { break };
        if test(branch - 1) != Some((register, input)) { break; }
        first = branch - 1;
    }
    (first != pc).then_some(first)
}

/// The end of a helper with the status `%checked_{pc}`.
pub(super) fn checked(out: &mut String, pc: usize, dst: usize, kind: Kind, xtensa: bool, next: &str) {
    let status = format!("checked_{pc}");
    if !kind.native() { return fast_status(out, &status, &status, next); }
    let done = format!("checked_reload_{pc}");
    fast_status(out, &status, &status, &done);
    writeln!(out, "{done}:").unwrap();
    reload(out, dst, kind, &done, xtensa, next);
}

/// A successful helper left a verified scalar in the destination slot.
pub(super) fn reload(out: &mut String, dst: usize, kind: Kind, prefix: &str, xtensa: bool, next: &str) {
    let dest = slot(out, prefix, dst, xtensa);
    let (offset, ty, align) = match kind {
        Kind::Bool => (1, "i8", 1),
        Kind::Number => (8, "i64", 8),
        _ => (4, "i64", 4),
    };
    writeln!(out, "  %{prefix}_ptr = getelementptr i8, ptr {dest}, i32 {offset}
  %{prefix}_word = load {ty}, ptr %{prefix}_ptr, align {align}").unwrap();
    if kind == Kind::Bool {
        writeln!(out, "  %{prefix}_bool = trunc i8 %{prefix}_word to i1
  store i1 %{prefix}_bool, ptr %r{dst}").unwrap();
    } else {
        super::store_bits(out, dst, kind, &format!("%{prefix}_word"), prefix);
    }
    writeln!(out, "  store i1 false, ptr %dirty_{dst}\n  br label %{next}").unwrap();
}

/// Store the UTF-16 unit of an all-ASCII string directly. Any other string
/// and an index outside of the text take the checked helper. `native` is an
/// index whose only consumer is this read, so it has not reached the frame.
#[allow(clippy::too_many_arguments)]
pub(super) fn unit(
    out: &mut String, pc: usize, dst: usize, kinds: &[Kind], (text, index, c): (usize, usize, usize),
    native: bool, gc_hint: usize, xtensa: bool, next: &str,
) {
    let kind = kinds[dst];
    if gc_hint == 0 {
        out.push_str("  call void @uvm_aot_collect_if_due(ptr %ctx)\n");
    }
    let label = format!("unit_{pc}");
    let register = slot(out, &label, text, xtensa);
    let payload = sref(out, &label, &register, xtensa);
    if kinds[index].native() {
        writeln!(out, "  %unit_at_{pc} = load i32, ptr %r{index}").unwrap();
    } else {
        let source = slot(out, &format!("unit_index_{pc}"), index, xtensa);
        writeln!(out, "  %unit_at_ptr_{pc} = getelementptr i8, ptr {source}, i32 4
  %unit_at_{pc} = load i32, ptr %unit_at_ptr_{pc}, align 4").unwrap();
    }
    // Equal byte and UTF-16 counts mean one byte per unit. An inline value
    // keeps both counts in its first byte, a record in two words.
    writeln!(out, "  %unit_first_{pc} = load i8, ptr {payload}, align 1
  %unit_short_{pc} = trunc i8 %unit_first_{pc} to i1
  br i1 %unit_short_{pc}, label %unit_inline_{pc}, label %unit_record_{pc}
unit_inline_{pc}:
  %unit_lead_{pc} = zext i8 %unit_first_{pc} to i32
  %unit_half_{pc} = lshr i32 %unit_lead_{pc}, 1
  %unit_small_{pc} = and i32 %unit_half_{pc}, 7
  %unit_few_{pc} = lshr i32 %unit_lead_{pc}, 4
  %unit_near_{pc} = getelementptr i8, ptr {payload}, i32 1
  br label %unit_check_{pc}
unit_record_{pc}:
  %unit_header_{pc} = load ptr, ptr {payload}, align 4
  %unit_bytes_ptr_{pc} = getelementptr %uvm_str, ptr %unit_header_{pc}, i32 0, i32 1
  %unit_long_{pc} = load i32, ptr %unit_bytes_ptr_{pc}, align 4
  %unit_units_ptr_{pc} = getelementptr %uvm_str, ptr %unit_header_{pc}, i32 0, i32 2
  %unit_many_{pc} = load i32, ptr %unit_units_ptr_{pc}, align 4
  %unit_far_{pc} = getelementptr %uvm_str, ptr %unit_header_{pc}, i32 0, i32 4
  br label %unit_check_{pc}
unit_check_{pc}:
  %unit_length_{pc} = phi i32 [ %unit_small_{pc}, %unit_inline_{pc} ], [ %unit_long_{pc}, %unit_record_{pc} ]
  %unit_count_{pc} = phi i32 [ %unit_few_{pc}, %unit_inline_{pc} ], [ %unit_many_{pc}, %unit_record_{pc} ]
  %unit_data_{pc} = phi ptr [ %unit_near_{pc}, %unit_inline_{pc} ], [ %unit_far_{pc}, %unit_record_{pc} ]
  %unit_ascii_{pc} = icmp eq i32 %unit_length_{pc}, %unit_count_{pc}
  %unit_inside_{pc} = icmp ult i32 %unit_at_{pc}, %unit_length_{pc}
  %unit_direct_{pc} = and i1 %unit_ascii_{pc}, %unit_inside_{pc}
  br i1 %unit_direct_{pc}, label %unit_read_{pc}, label %unit_slow_{pc}, !prof !3
unit_slow_{pc}:").unwrap();
    if native {
        super::flush(out, kinds, &[index], format_args!("unit_{pc}"));
    }
    let status = format!("unit_status_{pc}");
    writeln!(out, "  %{status} = call i32 @uvm_aot_value_op(ptr %ctx, i32 {dst}, i32 66, i32 {c})").unwrap();
    if kind.native() {
        let done = format!("unit_reload_{pc}");
        fast_status(out, &status, &status, &done);
        writeln!(out, "{done}:").unwrap();
        reload(out, dst, kind, &done, xtensa, next);
    } else {
        fast_status(out, &status, &status, next);
    }
    writeln!(out, "unit_read_{pc}:
  %unit_place_{pc} = getelementptr i8, ptr %unit_data_{pc}, i32 %unit_at_{pc}
  %unit_byte_{pc} = load i8, ptr %unit_place_{pc}, align 1
  %unit_bits_{pc} = zext i8 %unit_byte_{pc} to i64").unwrap();
    if kind.native() {
        super::store_bits(out, dst, kind, &format!("%unit_bits_{pc}"), &format!("unit_value_{pc}"));
        writeln!(out, "  store i1 true, ptr %dirty_{dst}\n  br label %{next}").unwrap();
    } else {
        // A mixed destination can still own a managed value.
        let status = format!("unit_result_{pc}");
        writeln!(out, "  %{status} = call i32 @uvm_aot_set_primitive(ptr %ctx, i32 {dst}, i32 3, i64 %unit_bits_{pc})").unwrap();
        fast_status(out, &status, &status, next);
    }
}

/// Test the tag of an object, null or undefined at `truthy_read`. Leaves the
/// builder in the code for any other value.
fn truthy(out: &mut String, pc: usize, input: usize, xtensa: bool, borrows: &Borrows) {
    let slot = borrows.slot(out, pc, &format!("truthy_{pc}"), input, xtensa);
    // 4 and 5 are null and undefined, 7 to 14 are objects.
    writeln!(out, "  %truthy_tag_{pc} = load i8, ptr {slot}, align 1
  %truthy_from_{pc} = sub i8 %truthy_tag_{pc}, 4
  %truthy_near_{pc} = icmp ult i8 %truthy_from_{pc}, 11
  %truthy_scalar_{pc} = icmp eq i8 %truthy_tag_{pc}, 6
  %truthy_other_{pc} = xor i1 %truthy_scalar_{pc}, true
  %truthy_plain_{pc} = and i1 %truthy_near_{pc}, %truthy_other_{pc}
  br i1 %truthy_plain_{pc}, label %truthy_read_{pc}, label %truthy_call_{pc}, !prof !3
truthy_call_{pc}:").unwrap();
}

/// The length of a list element, most often a text. Leaves the builder in the
/// checked form for any other value. That form writes the frame, so this one
/// does too.
pub(super) fn element_length(
    out: &mut String, function: &Function, (kinds, arrivals): (&[Kind], &[usize]), pc: usize, (dst, input): (usize, usize),
    layout: Layout10, next: &str, borrows: &Borrows,
) {
    if !spills::permanent(function, kinds, arrivals, dst) { return; }
    let xtensa = layout.pointer_bytes == 4;
    let slot = slot(out, &format!("length_{pc}"), input, xtensa);
    writeln!(out, "  %length_tag_{pc} = load i8, ptr {slot}, align 1
  %length_text_{pc} = icmp eq i8 %length_tag_{pc}, 3
  br i1 %length_text_{pc}, label %length_fast_{pc}, label %length_other_{pc}
length_fast_{pc}:").unwrap();
    let read = Read::Length { input, poll: false, machine: function.bindings.machine_numbers, bytes: false };
    read.emit(out, pc, dst, kinds[dst], 0, xtensa, &format!("length_done_{pc}"), borrows);
    writeln!(out, "length_done_{pc}:").unwrap();
    let written = spills::write_frame(out, function, kinds, arrivals, &[dst], format_args!("length_{pc}"), layout);
    debug_assert!(written);
    writeln!(out, "  store i1 false, ptr %dirty_{dst}\n  br label %{next}\nlength_other_{pc}:").unwrap();
}

impl Read {
    /// A test that needs no helper in the ordinary case.
    pub(super) fn repeats(self) -> bool {
        matches!(self, Self::Kind { .. } | Self::Truthy { .. })
    }

    /// The same test in a strip. A value that needs the helper continues at `miss`.
    pub(super) fn strip(self, out: &mut String, pc: usize, dst: usize, xtensa: bool, borrows: &Borrows, miss: &str, next: &str) {
        let Self::Truthy { input, .. } = self else { return self.emit(out, pc, dst, Kind::Bool, 1, xtensa, next, borrows) };
        truthy(out, pc, input, xtensa, borrows);
        writeln!(out, "  br label %{miss}
truthy_read_{pc}:
  %truthy_test_{pc} = icmp uge i8 %truthy_tag_{pc}, 7
  store i1 %truthy_test_{pc}, ptr %r{dst}
  store i1 true, ptr %dirty_{dst}
  br label %{next}").unwrap();
    }

    /// The read at `pc`, with what an earlier one has found.
    pub(super) fn at(self, f: &Function, pc: usize) -> Self {
        match self {
            Self::Function { input, function, .. } => Self::Function { input, function, known: first_test(f, pc) },
            read => read,
        }
    }

    /// The native result still has to reach the frame before a managed reader.
    pub(super) fn defers(self) -> bool {
        !matches!(self, Self::Checked { .. })
    }

    // The caller has already stored the fault PC, flushed any dirty inputs,
    // and charged this instruction. Nothing can suspend between the slot
    // reads and the prelude, which only borrows these immutable references.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn emit(
        self, out: &mut String, pc: usize, dst: usize, kind: Kind, gc_hint: usize,
        xtensa: bool, next: &str, borrows: &Borrows,
    ) {
        match self {
            Self::Equal { left, right, guard } => {
                let x = format!("eq_l_{pc}");
                let y = format!("eq_r_{pc}");
                let a = slot(out, &x, left, xtensa);
                let b = slot(out, &y, right, xtensa);
                let dynamic = match guard {
                    Guard::None => None,
                    Guard::Left => Some(&a),
                    Guard::Right | Guard::Both => Some(&b),
                };
                if let Some(dynamic) = dynamic {
                    if matches!(guard, Guard::Both) {
                        writeln!(out, "  %eq_first_{pc} = load i8, ptr {a}, align 1
  %eq_text_{pc} = icmp eq i8 %eq_first_{pc}, 3
  br i1 %eq_text_{pc}, label %eq_second_{pc}, label %eq_other_{pc}
eq_second_{pc}:").unwrap();
                    }
                    writeln!(out, "  %eq_tag_{pc} = load i8, ptr {dynamic}, align 1
  %eq_string_{pc} = icmp eq i8 %eq_tag_{pc}, 3
  br i1 %eq_string_{pc}, label %eq_fast_{pc}, label %eq_other_{pc}
eq_other_{pc}:
  %eq_slow_{pc} = call i32 @uvm_aot_eq(ptr %ctx, i32 {dst}, i32 {left}, i32 {right})").unwrap();
                    let status = format!("eq_slow_{pc}");
                    if kind == Kind::Bool {
                        let done = format!("eq_reload_{pc}");
                        fast_status(out, &status, &status, &done);
                        // A successful EQ has materialized a Bool, independent
                        // of either operand's actual type. Never replay it.
                        writeln!(out, "{done}:").unwrap();
                        reload(out, dst, kind, &done, xtensa, next);
                    } else {
                        fast_status(out, &status, &status, next);
                    }
                    writeln!(out, "eq_fast_{pc}:").unwrap();
                }
                let first = sref(out, &x, &a, xtensa);
                let second = sref(out, &y, &b, xtensa);
                writeln!(out, "  %str_equal_{pc} = call i32 @uvm_str_eq(ptr {first}, ptr {second})").unwrap();
                if kind == Kind::Bool {
                    writeln!(out, "  %str_bool_{pc} = icmp ne i32 %str_equal_{pc}, 0
  store i1 %str_bool_{pc}, ptr %r{dst}").unwrap();
                } else {
                    // A mixed destination can own another value, even one
                    // of the strings just compared. Replace it only now.
                    debug_assert!(!kind.native());
                    let status = format!("eq_result_{pc}");
                    writeln!(out, "  %{status} = call i32 @uvm_aot_set_bool(ptr %ctx, i32 {dst}, i32 %str_equal_{pc})").unwrap();
                    fast_status(out, &status, &status, next);
                    return;
                }
            }
            Self::Kind { input, mask } => {
                let input = borrows.slot(out, pc, &format!("kind_{pc}"), input, xtensa);
                writeln!(out, "  %kind_tag_{pc} = load i8, ptr {input}, align 1").unwrap();
                if mask.is_power_of_two() && (1..=5).contains(&mask.trailing_zeros()) {
                    writeln!(out, "  %kind_test_{pc} = icmp eq i8 %kind_tag_{pc}, {}", mask.trailing_zeros()).unwrap();
                } else {
                    // v10 keeps one tag for all machine values and their kind
                    // in the next byte. Representation 5 + kind names them.
                    writeln!(out, "  %kind_wide_{pc} = zext i8 %kind_tag_{pc} to i32
  %kind_plain_{pc} = icmp ult i8 %kind_tag_{pc}, 6
  %kind_named_{pc} = select i1 %kind_plain_{pc}, i32 %kind_wide_{pc}, i32 0
  %kind_machine_{pc} = icmp eq i8 %kind_tag_{pc}, 6
  %kind_width_ptr_{pc} = getelementptr i8, ptr {input}, i32 1
  %kind_width_{pc} = load i8, ptr %kind_width_ptr_{pc}, align 1
  %kind_code_{pc} = zext i8 %kind_width_{pc} to i32
  %kind_exact_{pc} = add i32 %kind_code_{pc}, 5
  %kind_id_{pc} = select i1 %kind_machine_{pc}, i32 %kind_exact_{pc}, i32 %kind_named_{pc}
  %kind_bit_{pc} = and i32 %kind_id_{pc}, 31
  %kind_mask_{pc} = lshr i32 {mask}, %kind_bit_{pc}
  %kind_test_{pc} = trunc i32 %kind_mask_{pc} to i1").unwrap();
                }
                if kind != Kind::Bool {
                    debug_assert!(!kind.native());
                    let status = format!("kind_result_{pc}");
                    writeln!(out, "  %kind_value_{pc} = zext i1 %kind_test_{pc} to i32
  %{status} = call i32 @uvm_aot_set_bool(ptr %ctx, i32 {dst}, i32 %kind_value_{pc})").unwrap();
                    fast_status(out, &status, &status, next);
                    return;
                }
                writeln!(out, "  store i1 %kind_test_{pc}, ptr %r{dst}").unwrap();
            }
            Self::Truthy { input, c } => {
                truthy(out, pc, input, xtensa, borrows);
                borrows.settle(out, pc);
                let status = format!("truthy_slow_{pc}");
                writeln!(out, "  %{status} = call i32 @uvm_aot_value_op(ptr %ctx, i32 {dst}, i32 32, i32 {c})").unwrap();
                if kind.native() {
                    let done = format!("truthy_reload_{pc}");
                    fast_status(out, &status, &status, &done);
                    writeln!(out, "{done}:").unwrap();
                    reload(out, dst, kind, &done, xtensa, next);
                } else {
                    fast_status(out, &status, &status, next);
                }
                writeln!(out, "truthy_read_{pc}:\n  %truthy_test_{pc} = icmp uge i8 %truthy_tag_{pc}, 7").unwrap();
                if kind != Kind::Bool {
                    debug_assert!(!kind.native());
                    let status = format!("truthy_result_{pc}");
                    writeln!(out, "  %truthy_value_{pc} = zext i1 %truthy_test_{pc} to i32
  %{status} = call i32 @uvm_aot_set_bool(ptr %ctx, i32 {dst}, i32 %truthy_value_{pc})").unwrap();
                    fast_status(out, &status, &status, next);
                    return;
                }
                writeln!(out, "  store i1 %truthy_test_{pc}, ptr %r{dst}").unwrap();
            }
            Self::Function { input, function, known } => {
                if known.is_none() {
                    writeln!(out, "  %closure_{pc} = call i32 @uvm_aot_closure_function(ptr %ctx, i32 {input})").unwrap();
                }
                writeln!(out, "  %closure_test_{pc} = icmp eq i32 %closure_{}, {function}", known.unwrap_or(pc)).unwrap();
                if kind != Kind::Bool {
                    debug_assert!(!kind.native());
                    let status = format!("closure_result_{pc}");
                    writeln!(out, "  %closure_flag_{pc} = zext i1 %closure_test_{pc} to i32
  %{status} = call i32 @uvm_aot_set_bool(ptr %ctx, i32 {dst}, i32 %closure_flag_{pc})").unwrap();
                    fast_status(out, &status, &status, next);
                    return;
                }
                writeln!(out, "  store i1 %closure_test_{pc}, ptr %r{dst}").unwrap();
            }
            Self::Checked { name, b, c } => {
                writeln!(out, "  %checked_{pc} = call i32 @uvm_aot_{name}(ptr %ctx, i32 {dst}, i32 {b}, i32 {c})").unwrap();
                checked(out, pc, dst, kind, xtensa, next);
                return;
            }
            // `unit` emits this read. It also needs the kind of the index.
            Self::Unit { .. } => unreachable!(),
            Self::Length { input, poll, machine, bytes } => {
                if poll && gc_hint == 0 {
                    out.push_str("  call void @uvm_aot_collect_if_due(ptr %ctx)\n");
                }
                let label = format!("strlen_{pc}");
                let register = slot(out, &label, input, xtensa);
                let payload = sref(out, &label, &register, xtensa);
                // v10 inline values store UTF-16 units in the high nibble
                // of byte zero and the byte length in bits 1 to 3. An inline
                // word is never a record address.
                let small = if bytes {
                    format!("  %str_shift_{pc} = lshr i8 %str_first_{pc}, 1\n  %str_nibble_{pc} = and i8 %str_shift_{pc}, 7")
                } else {
                    format!("  %str_nibble_{pc} = lshr i8 %str_first_{pc}, 4")
                };
                let field = if bytes { 1 } else { 2 };
                writeln!(out, "  %str_first_{pc} = load i8, ptr {payload}, align 1
  %str_tag_{pc} = and i8 %str_first_{pc}, 1
  %str_short_{pc} = icmp ne i8 %str_tag_{pc}, 0
  br i1 %str_short_{pc}, label %str_inline_{pc}, label %str_record_{pc}
str_inline_{pc}:
{small}
  %str_small_{pc} = zext i8 %str_nibble_{pc} to i32
  br label %str_count_{pc}
str_record_{pc}:
  %str_header_{pc} = load ptr, ptr {payload}, align 4
  %str_units_ptr_{pc} = getelementptr %uvm_str, ptr %str_header_{pc}, i32 0, i32 {field}
  %str_long_{pc} = load i32, ptr %str_units_ptr_{pc}, align 4
  br label %str_count_{pc}
str_count_{pc}:
  %str_units_{pc} = phi i32 [ %str_small_{pc}, %str_inline_{pc} ], [ %str_long_{pc}, %str_record_{pc} ]").unwrap();
                if kind == Kind::Primitive(6) || kind == Kind::UInt32 {
                    writeln!(out, "  store i32 %str_units_{pc}, ptr %r{dst}").unwrap();
                } else if machine {
                    // A mixed destination can still own a managed value.
                    // Preserve the i32 tag even when no local slot is safe.
                    debug_assert!(!kind.native());
                    let status = format!("str_result_{pc}");
                    writeln!(out, "  %str_bits_{pc} = zext i32 %str_units_{pc} to i64
  %{status} = call i32 @uvm_aot_set_primitive(ptr %ctx, i32 {dst}, i32 6, i64 %str_bits_{pc})").unwrap();
                    fast_status(out, &status, &status, next);
                    return;
                } else {
                    writeln!(out, "  %str_len_{pc} = uitofp i32 %str_units_{pc} to double").unwrap();
                    if kind != Kind::Number {
                        debug_assert!(!kind.native());
                        let status = format!("str_result_{pc}");
                        writeln!(out, "  %{status} = call i32 @uvm_aot_set_number(ptr %ctx, i32 {dst}, double %str_len_{pc})").unwrap();
                        fast_status(out, &status, &status, next);
                        return;
                    }
                    writeln!(out, "  store double %str_len_{pc}, ptr %r{dst}").unwrap();
                }
            }
        }
        writeln!(out, "  store i1 true, ptr %dirty_{dst}\n  br label %{next}").unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::guard_program;
    use crate::ir::Program;
    use uvm_runtime::kernel::layout::{abi10, BIGINT};

    fn fixture(ops: Vec<Operation>, tags: &[Option<u8>], arity: usize) -> Program {
        let mut p = guard_program(ops, tags.len(), arity);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = tags.to_vec();
        p
    }

    fn machine(ops: Vec<Operation>, tags: &[Option<u8>], arity: usize) -> Program {
        let mut p = fixture(ops, tags, arity);
        p.functions[0].bindings.machine_numbers = true;
        p
    }

    fn linked(p: &Program, width: u32, features: u32, fast_only: bool) -> String {
        let target = if width == 4 { "xtensa-esp-elf" } else { "x86_64-pc-windows-msvc" };
        let llvm = crate::emit_linked_llvm(p, target, true, fast_only, false, abi10(width, features)).unwrap().0;
        let name = if fast_only { "@uvm_aot_fn_0(ptr %ctx)" } else { "@uvm_aot_fn_0_fast(ptr %ctx)" };
        llvm.rsplit_once(&format!("i32 {name} {{")).unwrap().1.split("\n}").next().unwrap().to_owned()
    }

    #[test]
    fn direct_reads_require_checked_layout_and_keep_utf16_lengths_and_boolean_native() {
        use Operation::*;
        let p = fixture(vec![
            Value { opcode: 0, a: 1, b: 3, c: 0 },
            Value { opcode: 9, a: 2, b: 0, c: 1 },
            Branch { register: 2, when_false: 5 },
            Value { opcode: 55, a: 3, b: 64, c: 1 << 16 },
            Return { register: 3 },
            Value { opcode: 84, a: 4, b: 0, c: 0 },
            Return { register: 4 },
        ], &[Some(3), Some(3), Some(2), Some(1), Some(1)], 1);
        for (width, features) in [(4, 0), (4, BIGINT), (8, BIGINT)] {
            for fast_only in [false, true] {
                let ir = linked(&p, width, features, fast_only);
                assert_eq!(ir.matches("call i32 @uvm_str_eq(").count(), 1);
                assert_eq!(ir.matches("call void @uvm_aot_collect_if_due(").count(), 1);
                assert!(ir.find("@uvm_aot_collect_if_due(") < ir.find("%strlen_3_slots = load ptr"));
                assert!(ir.contains(&format!("getelementptr i8, ptr %eq_l_1_slot, i32 {width}")));
                assert_eq!(ir.matches("lshr i8 %str_first_").count(), 2);
                assert_eq!(ir.matches("getelementptr %uvm_str, ptr %str_header_").count(), 2);
                assert!(ir.contains("store i1 %str_bool_1, ptr %r2"));
                assert!(ir.contains("store double %str_len_3, ptr %r3"));
                assert!(ir.contains("store double %str_len_5, ptr %r4"));
                assert_eq!(ir.matches("call i32 @uvm_aot_return_scalar_counted(ptr %ctx, i32 11, i64 %result_").count(), 2);
                for helper in ["condition", "value_op", "seq_op", "eq", "set_bool", "set_number", "return_counted"] {
                    assert!(!ir.contains(&format!("call i32 @uvm_aot_{helper}(")), "{ir}");
                }
            }
        }
        let raw = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert!(raw.contains("call i32 @uvm_aot_eq("));
        assert!(!raw.contains("@uvm_str_eq("));
        assert!(!raw.contains("%uvm_invocation"));
    }

    #[test]
    fn machine_string_lengths_stay_i32_in_native_and_mixed_destinations() {
        use Operation::*;
        let mut p = fixture(vec![
            Value { opcode: 55, a: 1, b: 64, c: 1 << 16 },
            Value { opcode: 84, a: 2, b: 0, c: 0 },
            Value { opcode: 60, a: 3, b: 1, c: 6 | 13 << 8 | 2 << 16 },
            Value { opcode: 3, a: 4, b: 0, c: 0 },
            Value { opcode: 84, a: 4, b: 0, c: 0 },
            Return { register: 3 },
        ], &[Some(3), Some(11), Some(11), Some(2), None], 1);
        p.functions[0].bindings.machine_numbers = true;
        for (width, features) in [(4, 0), (8, BIGINT)] {
            for fast_only in [false, true] {
                let ir = linked(&p, width, features, fast_only);
                assert!(ir.contains("store i32 %str_units_0, ptr %r1"));
                assert!(ir.contains("store i32 %str_units_1, ptr %r2"));
                assert!(ir.contains("icmp slt i32"));
                assert!(ir.contains("call i32 @uvm_aot_set_primitive(ptr %ctx, i32 4, i32 6, i64 %str_bits_4)"));
                assert!(!ir.contains("uitofp i32 %str_units_"));
                assert!(!ir.contains("call i32 @uvm_aot_primitive_op("));
            }
        }
    }

    #[test]
    fn mixed_eq_checks_tag_before_payload_and_reloads_success_without_replay() {
        use Operation::*;
        for (b, c, operand) in [(0, 1, "r"), (1, 0, "l")] {
            let p = fixture(vec![
                Value { opcode: 9, a: 2, b, c },
                Value { opcode: 12, a: 3, b: 2, c: 0 },
                Return { register: 3 },
            ], &[Some(3), None, Some(2), Some(2)], 2);
            let ir = linked(&p, 4, 0, true);
            let tag = format!("load i8, ptr %eq_{operand}_0_slot");
            assert!(ir.find(&tag).unwrap() < ir.find("br i1 %eq_string_0").unwrap());
            assert!(ir.find("eq_fast_0:").unwrap() < ir.find("%eq_l_0_sref =").unwrap());
            assert!(ir.find("@uvm_aot_eq(").unwrap() < ir.find("%eq_reload_0_slots = load ptr").unwrap());
            assert_eq!(ir.matches("call i32 @uvm_aot_eq(").count(), 1);
            assert_eq!(ir.matches("call i32 @uvm_str_eq(").count(), 1);
            assert_eq!(ir.matches("store i32 0, ptr %position_pc").count(), 1);
            assert!(!ir.contains("guard_fallback"));
            assert!(ir.contains("store i1 %eq_reload_0_bool, ptr %r2"));
        }
    }

    #[test]
    fn two_unproven_operands_compare_directly_only_when_both_are_strings() {
        use Operation::*;
        let build = |tags: &[Option<u8>], machine: bool| {
            let mut p = fixture(vec![
                Value { opcode: 9, a: 2, b: 0, c: 1 },
                Branch { register: 2, when_false: 3 },
                Return { register: 0 },
                Return { register: 1 },
            ], tags, 2);
            p.functions[0].bindings.machine_numbers = machine;
            p
        };
        for (width, features) in [(4, 0), (8, BIGINT)] {
            for fast_only in [false, true] {
                let ir = linked(&build(&[None, None, Some(2)], true), width, features, fast_only);
                // Neither payload is addressed before both tags have matched.
                let first = ir.find("load i8, ptr %eq_l_0_slot").unwrap();
                let second = ir.find("load i8, ptr %eq_r_0_slot").unwrap();
                assert!(first < second && second < ir.find("%eq_l_0_sref =").unwrap());
                assert_eq!(ir.matches("label %eq_other_0").count(), 2);
                assert_eq!(ir.matches("call i32 @uvm_aot_eq(").count(), 1);
                assert_eq!(ir.matches("call i32 @uvm_str_eq(").count(), 1);
                assert!(ir.contains("store i1 %eq_reload_0_bool, ptr %r2"));
                assert!(!ir.contains("@uvm_aot_condition("));
            }
        }
        for (tags, machine) in [
            ([None, None, None], true),         // shared destination
            ([None, None, Some(2)], false),     // older numeric model
            ([None, Some(8), Some(2)], true),   // comparison with a machine value
            ([Some(0), None, Some(2)], true),   // no such representation
        ] {
            let ir = linked(&build(&tags, machine), 4, 0, true);
            assert!(!ir.contains("@uvm_str_eq("), "{tags:?}");
            assert!(ir.contains("call i32 @uvm_aot_eq("), "{tags:?}");
        }
    }

    #[test]
    fn unproven_operands_keep_the_boolean_native_through_a_join() {
        use Operation::*;
        // r2 = r0 === null || r0 === r1, with an unproven r0.
        let build = |known: Option<u8>, destination: Option<u8>| machine(vec![
            Value { opcode: 9, a: 2, b: 0, c: 1 },
            Value { opcode: 3, a: 3, b: 2, c: 0 },
            Branch { register: 2, when_false: 4 },
            Jump { target: 6 },
            Value { opcode: 55, a: 4, b: 32, c: 1 << 16 },
            Value { opcode: 3, a: 3, b: 4, c: 0 },
            Branch { register: 3, when_false: 8 },
            Return { register: 0 },
            Return { register: 1 },
        ], &[None, known, destination, Some(2), Some(2)], 2);
        for fast_only in [false, true] {
            for (tag, helper) in [(4, false), (5, false), (8, true)] {
                let ir = linked(&build(Some(tag), Some(2)), 4, 0, fast_only);
                let fast = ir.split("define").find(|body| body.contains("truthy_reload_4:")).unwrap();
                assert_eq!(fast.contains(&format!("%kind_test_0 = icmp eq i8 %kind_tag_0, {tag}")), !helper);
                assert_eq!(fast.contains("%checked_0 = call i32 @uvm_aot_eq("), helper);
                // An object, null and undefined show the answer in their tag.
                assert!(fast.contains("%truthy_test_4 = icmp uge i8 %truthy_tag_4, 7"));
                assert!(fast.contains("%truthy_slow_4 = call i32 @uvm_aot_value_op(ptr %ctx, i32 4, i32 32, i32 65536)"));
                for helper in ["condition(", "move("] {
                    assert!(!fast.contains(&format!("call i32 @uvm_aot_{helper}")), "{helper}");
                }
            }
            // Without a verified Boolean the runtime owns the assignment.
            let ir = linked(&build(Some(4), None), 4, 0, fast_only);
            assert!(!ir.contains("%kind_test_0"));
            assert!(ir.contains("call i32 @uvm_aot_eq("));
        }
    }

    #[test]
    fn type_tests_name_machine_kinds_and_other_values() {
        use Operation::*;
        let test = |mask| linked(&machine(vec![
            Value { opcode: 68, a: 1, b: 0, c: mask },
            Branch { register: 1, when_false: 3 },
            Return { register: 0 },
            Return { register: 0 },
        ], &[None, Some(2)], 1), 4, 0, true);
        let text = test(1 << 3);
        assert!(text.contains("%kind_test_0 = icmp eq i8 %kind_tag_0, 3"));
        for mask in [48, 1 << 11, 1, 0x7fc2] {
            let ir = test(mask);
            assert!(ir.contains("%kind_exact_0 = add i32 %kind_code_0, 5"));
            assert!(ir.contains(&format!("%kind_mask_0 = lshr i32 {mask}, %kind_bit_0")));
            assert!(!ir.contains("call i32 @uvm_aot_tag_test("));
            assert!(!ir.contains("call i32 @uvm_aot_condition("));
        }
    }

    #[test]
    fn negation_and_order_of_unproven_operands_return_to_native_booleans() {
        use Operation::*;
        let ir = linked(&machine(vec![
            Value { opcode: 12, a: 2, b: 0, c: 0 },
            Value { opcode: 10, a: 3, b: 0, c: 1 },
            Branch { register: 2, when_false: 4 },
            Value { opcode: 11, a: 3, b: 1, c: 0 },
            Value { opcode: 3, a: 4, b: 3, c: 0 },
            Branch { register: 4, when_false: 7 },
            Return { register: 0 },
            Return { register: 1 },
        ], &[None, None, Some(2), Some(2), Some(2)], 2), 4, 0, true);
        for (pc, call) in [(0, "not(ptr %ctx, i32 2, i32 0"), (1, "lt(ptr %ctx, i32 3, i32 0, i32 1"), (3, "le(ptr %ctx, i32 3, i32 1, i32 0")] {
            assert!(ir.contains(&format!("%checked_{pc} = call i32 @uvm_aot_{call}")), "{call}");
            assert!(ir.contains(&format!("store i1 %checked_reload_{pc}_bool, ptr %r")));
        }
        for helper in ["condition(", "move("] {
            assert!(!ir.contains(&format!("call i32 @uvm_aot_{helper}")), "{helper}");
        }
    }

    #[test]
    fn a_native_predicate_keeps_the_entry_point_of_its_operation() {
        use Operation::*;
        let call = |b, c| linked(&machine(vec![
            Value { opcode: 55, a: 2, b, c },
            Branch { register: 2, when_false: 3 },
            Return { register: 0 },
            Return { register: 1 },
        ], &[None, None, Some(2)], 2), 4, 0, true);
        assert!(call(164, 2 << 16).contains("%checked_0 = call i32 @uvm_aot_map_delete(ptr %ctx, i32 2, i32 0, i32 1)"));
        assert!(call(175, 1 << 16 | 1).contains("%checked_0 = call i32 @uvm_aot_is_map(ptr %ctx, i32 2, i32 1, i32 0)"));
        assert!(call(28, 1 << 16).contains("%checked_0 = call i32 @uvm_aot_value_op(ptr %ctx, i32 2, i32 28, i32 65536)"));
    }

    #[test]
    fn dynamic_sequence_retains_array_path_and_mixed_destination_releases_old_owner() {
        use Operation::*;
        let p = fixture(vec![
            Value { opcode: 84, a: 2, b: 1, c: 0 },
            Value { opcode: 9, a: 1, b: 0, c: 1 },
            Return { register: 1 },
        ], &[Some(3), None, Some(1)], 2);
        let ir = linked(&p, 8, BIGINT, true);
        assert!(ir.contains("call i32 @uvm_aot_seq_op("));
        assert!(!ir.contains("%str_header_"));
        assert!(ir.find("call i32 @uvm_str_eq(").unwrap() < ir.find("call i32 @uvm_aot_set_bool(").unwrap());
        assert!(!ir.contains("%eq_reload_1"));
    }
}
