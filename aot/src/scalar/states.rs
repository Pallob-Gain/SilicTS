// SilicTS direct access to closed scalar states. Project license not selected.
//! A state keeps the type of its initial value, so a verified scalar state is
//! one cell with a constant tag and nothing to release. Its access needs no
//! frame, no position and no failure edge. A read enters the state into the
//! mask of a binding. A write keeps an equal value (SameValue) and otherwise
//! enters the state into the change mask, exactly like the helpers.
use super::{rep_kind, verified_kind, Function, Kind, Operation};
use std::fmt::Write;
use uvm_runtime::{kernel::layout::Layout10, StateMask};

/// The kind of a state that native code may access in this function.
fn closed(function: &Function, state: usize) -> Option<Kind> {
    if function.bindings.state_access?.worker { return None; }
    let kind = rep_kind(usize::from((*function.bindings.state_tags.get(state)?)?));
    matches!(kind, Kind::Number | Kind::Bool | Kind::Primitive(1..=9)).then_some(kind)
}

/// What LOAD_STATE leaves in its verified destination.
pub(super) fn result(function: &Function, destination: usize, state: usize) -> Option<Kind> {
    closed(function, state).filter(|&kind| verified_kind(function, destination) == Some(kind))
}

/// Can this access run on native locals alone?
pub(super) fn direct(function: &Function, operation: Operation, kinds: &[Kind]) -> bool {
    match operation {
        Operation::Value { opcode: 1, a, b, .. } => result(function, a, b) == Some(kinds[a]),
        // The helper rejects every other source kind.
        Operation::Value { opcode: 2, a, b, .. } => closed(function, b)
            .is_some_and(|kind| kinds[a] == kind || kinds[a] == Kind::UInt32 && kind == Kind::Number),
        _ => false,
    }
}

/// Is any access of this function worth another analysis?
pub(super) fn present(function: &Function) -> bool {
    function.blocks.iter().any(|block| match block.operation {
        Operation::Value { opcode: 1 | 2, b, .. } => closed(function, b).is_some(),
        _ => false,
    })
}

/// A field that keeps its value for the whole native invocation.
fn field(out: &mut String, name: &str, index: usize, layout: Layout10) {
    writeln!(out, "  %{name}_at = getelementptr %uvm_invocation, ptr %position, i32 0, i32 {index}
  %{name} = load ptr, ptr %{name}_at, align {}, !invariant.load !{{}}", layout.pointer_bytes).unwrap();
}

/// Set the bit of one state if `when` holds. All text stays in one block.
fn record(out: &mut String, name: &str, index: usize, mask: StateMask, state: usize, when: Option<&str>, layout: Layout10) {
    if mask == StateMask::Absent { return; }
    field(out, name, index, layout);
    // One 32-bit half of the little-endian word is enough.
    let (offset, bit) = (state / 32 * 4, 1u32 << (state % 32));
    let mut word = format!("%{name}_word");
    writeln!(out, "  {word} = getelementptr i8, ptr %{name}, i32 {offset}").unwrap();
    if mask == StateMask::Unknown {
        writeln!(out, "  %{name}_none = icmp eq ptr %{name}, null
  %{name}_target = select i1 %{name}_none, ptr %state_sink, ptr {word}").unwrap();
        word = format!("%{name}_target");
    }
    let bit = match when {
        Some(when) => {
            writeln!(out, "  %{name}_bit = select i1 {when}, i32 {}, i32 0", bit as i32).unwrap();
            format!("%{name}_bit")
        }
        None => (bit as i32).to_string(),
    };
    writeln!(out, "  %{name}_old = load i32, ptr {word}, align 4
  %{name}_new = or i32 %{name}_old, {bit}
  store i32 %{name}_new, ptr {word}, align 4").unwrap();
}

/// The scratch word that an absent mask selects.
pub(super) fn entry(out: &mut String, function: &Function, pure: &[bool]) {
    let Some(access) = function.bindings.state_access else { return };
    let unknown = |opcode| match opcode {
        1 => access.reads == StateMask::Unknown,
        2 => access.writes == StateMask::Unknown,
        _ => false,
    };
    if function.blocks.iter().any(|block| pure[block.pc]
        && matches!(block.operation, Operation::Value { opcode, .. } if unknown(opcode)))
    {
        out.push_str("  %state_sink = alloca i32\n  store i32 0, ptr %state_sink\n");
    }
}

/// Emit an access that `direct` accepted.
pub(super) fn emit(out: &mut String, function: &Function, operation: Operation, kinds: &[Kind], pc: usize, layout: Layout10) -> bool {
    let Operation::Value { opcode: opcode @ (1 | 2), a, b: state, .. } = operation else { return false };
    let kind = closed(function, state).expect("direct state access");
    let access = function.bindings.state_access.expect("direct state access");
    // The low bytes of a primitive hold its value at every width. The bytes
    // above are zero for its kind and stay so.
    let (offset, ty, align) = match kind {
        Kind::Number => (layout.number_offset, "double", 4),
        Kind::Bool => (layout.bool_offset, "i8", 1),
        _ => (layout.primitive_bits, kind.llvm(), 4),
    };
    writeln!(out, "  ; silicts-pc {pc}").unwrap();
    field(out, &format!("states_{pc}"), 7, layout);
    writeln!(out, "  %state_{pc} = getelementptr i8, ptr %states_{pc}, i32 {}
  %held_{pc} = load {ty}, ptr %state_{pc}, align {align}", state as u32 * layout.stride + offset).unwrap();
    if opcode == 1 {
        record(out, &format!("reads_{pc}"), 8, access.reads, state, None, layout);
        let value = if kind == Kind::Bool {
            writeln!(out, "  %flag_{pc} = trunc i8 %held_{pc} to i1").unwrap();
            format!("%flag_{pc}")
        } else {
            format!("%held_{pc}")
        };
        writeln!(out, "  store {} {value}, ptr %r{a}\n  store i1 true, ptr %dirty_{a}", kind.llvm()).unwrap();
        return true;
    }
    writeln!(out, "  %given_{pc} = load {}, ptr %r{a}", kinds[a].llvm()).unwrap();
    let mut value = format!("%given_{pc}");
    if kind == Kind::Bool {
        writeln!(out, "  %byte_{pc} = zext i1 {value} to i8").unwrap();
        value = format!("%byte_{pc}");
    } else if kinds[a] == Kind::UInt32 {
        writeln!(out, "  %number_{pc} = uitofp i32 {value} to double").unwrap();
        value = format!("%number_{pc}");
    }
    if matches!(kind, Kind::Number | Kind::Primitive(9)) {
        // SameValue tells zeros apart and does not tell NaNs apart. An equal
        // value keeps the bits that are already in the cell.
        let bits = if kind == Kind::Number { "i64" } else { "i32" };
        writeln!(out, "  %held_bits_{pc} = bitcast {ty} %held_{pc} to {bits}
  %given_bits_{pc} = bitcast {ty} {value} to {bits}
  %exact_{pc} = icmp eq {bits} %held_bits_{pc}, %given_bits_{pc}
  %held_nan_{pc} = fcmp uno {ty} %held_{pc}, %held_{pc}
  %given_nan_{pc} = fcmp uno {ty} {value}, {value}
  %nans_{pc} = and i1 %held_nan_{pc}, %given_nan_{pc}
  %same_{pc} = or i1 %exact_{pc}, %nans_{pc}
  %changed_{pc} = xor i1 %same_{pc}, true
  %kept_{pc} = select i1 %same_{pc}, {bits} %held_bits_{pc}, {bits} %given_bits_{pc}
  store {bits} %kept_{pc}, ptr %state_{pc}, align {align}").unwrap();
    } else {
        writeln!(out, "  %changed_{pc} = icmp ne {ty} %held_{pc}, {value}").unwrap();
        writeln!(out, "  store {ty} {value}, ptr %state_{pc}, align {align}").unwrap();
    }
    record(out, &format!("writes_{pc}"), 9, access.writes, state, Some(&format!("%changed_{pc}")), layout);
    true
}

#[cfg(test)]
mod tests {
    use super::super::tests::guard_program;
    use super::*;
    use crate::ir::Program;
    use uvm_runtime::{aot::Constant, kernel::layout::{abi10, BIGINT}, StateAccess};
    use Operation::Value as V;
    use StateMask::{Absent, Present, Unknown};

    const NUMBER: Option<u8> = Some(1);
    const BOOL: Option<u8> = Some(2);
    const I32: Option<u8> = Some(11);
    const U64: Option<u8> = Some(12);
    const I64: Option<u8> = Some(13);
    const F32: Option<u8> = Some(14);

    fn program(operations: Vec<Operation>, tags: &[Option<u8>], states: Vec<Option<u8>>, reads: StateMask, writes: StateMask) -> Program {
        let mut p = guard_program(operations, tags.len(), 0);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.constants.push(Constant::Primitive { kind: 6, bits: 7 });
        p.constants.push(Constant::Primitive { kind: 9, bits: 0x3fc0_0000 });
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.verified_tags = tags.to_vec();
        f.bindings.state_tags = states.into();
        f.bindings.state_access = Some(StateAccess { reads, writes, worker: false });
        p
    }

    fn layout(width: u32) -> Layout10 {
        abi10(width, if width == 8 { BIGINT } else { 0 })
    }

    fn emitted(p: &Program, width: u32, fast_only: bool) -> String {
        let target = if width == 4 { "xtensa-esp-elf" } else { "x86_64-pc-windows-msvc" };
        let llvm = crate::emit_linked_llvm(p, target, true, fast_only, false, layout(width)).unwrap().0;
        let name = if fast_only { "@uvm_aot_fn_0(ptr %ctx)" } else { "@uvm_aot_fn_0_fast(ptr %ctx)" };
        llvm.rsplit_once(&format!("i32 {name} {{")).unwrap().1.split("\n}").next().unwrap().to_owned()
    }

    fn load(state: usize) -> Vec<Operation> {
        vec![V { opcode: 1, a: 0, b: state, c: 0 }, Operation::Return { register: 0 }]
    }

    fn store(constant: usize, state: usize) -> Vec<Operation> {
        vec![V { opcode: 0, a: 0, b: constant, c: 0 }, V { opcode: 2, a: 0, b: state, c: 0 },
            V { opcode: 0, a: 1, b: 1, c: 0 }, Operation::Return { register: 1 }]
    }

    #[test]
    fn a_binding_reads_the_cell_and_records_its_dependency() {
        for (tag, ty, payload) in [(I32, "i32", 4), (BOOL, "i8", 1), (NUMBER, "double", 8), (F32, "float", 4),
            (U64, "i64", 4), (I64, "i64", 4)]
        {
            let p = program(load(40), &[tag], vec![tag; 41], Present, Unknown);
            for (width, fast_only) in [(4, true), (4, false), (8, true)] {
                let layout = layout(width);
                let ir = emitted(&p, width, fast_only);
                let offset = 40 * layout.stride + match tag {
                    NUMBER => layout.number_offset,
                    BOOL => layout.bool_offset,
                    _ => layout.primitive_bits,
                };
                if width == 4 { assert_eq!(offset, 40 * 16 + payload); }
                assert!(ir.contains(&format!("getelementptr i8, ptr %states_0, i32 {offset}\n  %held_0 = load {ty}, ptr %state_0")), "{ir}");
                // State 40 is bit 8 of the second 32-bit half.
                assert!(ir.contains("%reads_0_word = getelementptr i8, ptr %reads_0, i32 4\n"));
                assert!(ir.contains("%reads_0_new = or i32 %reads_0_old, 256\n"));
                assert!(!ir.contains("%state_sink") && !ir.contains("@uvm_aot_load_state("));
                // The value never enters a managed register.
                assert!(ir.contains("call i32 @uvm_aot_return_scalar_counted("));
                assert!(!ir.contains("call i32 @uvm_aot_set_") && !ir.contains("store i32 0, ptr %position_pc"));
            }
        }
    }

    #[test]
    fn an_event_marks_only_a_real_change() {
        let p = program(store(6, 33), &[I32, Some(5)], vec![I32; 34], Absent, Present);
        let ir = emitted(&p, 4, true);
        assert!(ir.contains("%changed_1 = icmp ne i32 %held_1, %given_1\n  store i32 %given_1, ptr %state_1, align 4"));
        assert!(ir.contains("%writes_1_word = getelementptr i8, ptr %writes_1, i32 4\n"));
        assert!(ir.contains("%writes_1_bit = select i1 %changed_1, i32 2, i32 0\n"));
        assert!(!ir.contains("@uvm_aot_store_state(") && !ir.contains("%state_sink"));
        // An event has no result either.
        assert!(!ir.contains("call i32 @uvm_aot_const(") && ir.contains("@uvm_aot_return_scalar_counted(ptr %ctx, i32 13, i64 0,"));

        let p = program(load(33), &[I32], vec![I32; 34], Absent, Present);
        assert!(!emitted(&p, 4, true).contains("%reads_0"));
    }

    #[test]
    fn a_floating_store_uses_same_value() {
        let p = program(store(7, 0), &[F32, Some(5)], vec![F32], Absent, Present);
        let ir = emitted(&p, 4, true);
        assert!(ir.contains("%exact_1 = icmp eq i32 %held_bits_1, %given_bits_1"));
        assert!(ir.contains("%nans_1 = and i1 %held_nan_1, %given_nan_1\n  %same_1 = or i1 %exact_1, %nans_1\n"));
        assert!(ir.contains("%kept_1 = select i1 %same_1, i32 %held_bits_1, i32 %given_bits_1"));
        assert!(!ir.contains("fcmp oeq") && !ir.contains("fcmp une"));
        let p = program(store(4, 0), &[NUMBER, Some(5)], vec![NUMBER], Absent, Present);
        let ir = emitted(&p, 4, true);
        assert!(ir.contains("%exact_1 = icmp eq i64 %held_bits_1, %given_bits_1"));
        assert!(ir.contains("%same_1 = or i1 %exact_1, %nans_1\n"));
        assert!(ir.contains("store i64 %kept_1, ptr %state_1, align 4"));
    }

    #[test]
    fn an_unknown_entry_tests_its_mask() {
        let p = program(load(3), &[I32], vec![I32; 4], Unknown, Unknown);
        let ir = emitted(&p, 4, true);
        assert_eq!(ir.matches("%state_sink = alloca i32").count(), 1);
        assert!(ir.contains("%reads_0_target = select i1 %reads_0_none, ptr %state_sink, ptr %reads_0_word"));
        let p = program(store(6, 3), &[I32, Some(5)], vec![I32; 4], Unknown, Unknown);
        let ir = emitted(&p, 4, true);
        assert_eq!(ir.matches("%state_sink = alloca i32").count(), 1);
        assert!(ir.contains("%writes_1_target = select i1 %writes_1_none, ptr %state_sink, ptr %writes_1_word"));
    }

    #[test]
    fn everything_unproven_keeps_the_helper() {
        let keeps = |p: &Program, helper: &str| {
            let ir = emitted(p, 4, true);
            assert!(ir.contains(&format!("call i32 @uvm_aot_{helper}_state(")) && !ir.contains("%states_"), "{ir}");
        };
        // A string and a nullable state have no closed kind. Kind 10 is storage
        // only: a binary64 state holds a Number.
        for (register, state) in [(Some(3), None), (None, None), (Some(15), Some(15))] {
            keeps(&program(load(0), &[register], vec![state], Present, Present), "load");
        }
        // The verifier must agree with the register.
        keeps(&program(load(0), &[None], vec![I32], Present, Present), "load");
        // Another kind must reach the trap of the helper.
        keeps(&program(store(5, 0), &[BOOL, Some(5)], vec![I32], Absent, Present), "store");
        keeps(&program(store(3, 0), &[Some(3), Some(5)], vec![I32], Absent, Present), "store");
        // A worker has no states at all.
        for operations in [load(0), store(6, 0)] {
            let helper = if operations.len() == 2 { "load" } else { "store" };
            let tags = [I32, Some(5)];
            let mut p = program(operations, &tags[..if helper == "load" { 1 } else { 2 }], vec![I32], Unknown, Unknown);
            p.functions[0].bindings.state_access = Some(StateAccess { reads: Unknown, writes: Unknown, worker: true });
            keeps(&p, helper);
            // Without a verified package nothing is known about the entries.
            p.functions[0].bindings.state_access = None;
            keeps(&p, helper);
        }
    }
}
