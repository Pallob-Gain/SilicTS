// SilicTS fixed-package native string writes. Project license not selected.
use super::{cells, fast_status, strings, Function, Operation, Program};
use crate::values::{successors, writes};
use std::collections::BTreeMap;
use std::fmt::Write;
use uvm_runtime::aot::{Constant, TYPED_ABI_VERSION};
use uvm_runtime::kernel::layout::Layout10;

#[derive(Default)]
pub(super) struct Writes(BTreeMap<usize, Store>);

struct Store {
    dst: usize,
    source: Source,
    fresh: bool,
}

#[derive(Clone, Copy)]
enum Source {
    Constant { index: usize, len: usize },
    Slot(usize),
    /// A captured variable that is a string on every path.
    Variable(usize),
}

impl Writes {
    pub(super) fn plan(program: &Program, f: &Function, enabled: bool) -> Self {
        let mut plan = Self::default();
        if !enabled || program.abi_version != TYPED_ABI_VERSION || f.verified_tags.is_empty() {
            return plan;
        }
        let string = |r| f.verified_tags[r] == Some(3);

        // Reaching the first lexical write is a proof of an empty slot only
        // if no backward edge can reach that PC again. Catch bindings write
        // their register before the first instruction of the handler. Never
        // carry this proof into a generator. An AWAIT keeps an empty slot empty.
        let mut end = vec![0; f.blocks.len()];
        let mut used: Vec<_> = (0..f.registers).map(|r| r < f.arity).collect();
        let single_entry = !f.is_generator;
        for block in &f.blocks {
            let mut edge = |target| {
                if target <= block.pc {
                    end[target] = (block.pc + 1).max(end[target]);
                }
            };
            successors(f, block.pc, &mut edge);
            if let Some(catch) = block.catch {
                used[catch.register] = true;
                edge(catch.block);
            }
        }
        let mut loop_end = 0;
        for block in &f.blocks {
            let pc = block.pc;
            loop_end = loop_end.max(end[pc]);
            if let Operation::Value { opcode, a, b, c } = block.operation {
                // Source and destination proofs are independent. In
                // particular a String MOVE can overwrite a dynamic root.
                // Retain the checked helper for that case, for lent caller
                // arguments and for transfers with special charge semantics.
                if matches!(opcode, 0 | 3 | 38) && a >= f.arity {
                    let fresh = single_entry && pc >= loop_end && !used[a];
                    if fresh || string(a) {
                        let source = match opcode {
                            0 => match program.constants.get(b) {
                                Some(Constant::String(s)) if s.len() <= uvm_runtime::MAX_STRING_BYTES =>
                                    Some(Source::Constant { index: b, len: s.len() }),
                                _ => None,
                            },
                            3 if c == 0 && a != b && string(b) => Some(Source::Slot(b)),
                            38 if cells::string(f, b) => Some(Source::Variable(b)),
                            _ => None,
                        };
                        if let Some(source) = source {
                            plan.0.insert(pc, Store { dst: a, source, fresh });
                        }
                    }
                }
            }
            for reg in writes(block.operation).into_iter().flatten() {
                used[reg] = true;
            }
        }
        plan
    }

    pub(super) fn emit(&self, out: &mut String, pc: usize, target: Layout10, next: &str) -> bool {
        let Some(store) = self.0.get(&pc) else { return false };
        store.emit(out, &format!("str_store_{pc}"), target, next);
        true
    }
}

/// Replace the text of a captured variable. Storage bounds cover the old
/// text, so only a longer one needs the runtime. The caller emits its call.
pub(super) fn assign(out: &mut String, f: &Function, pc: usize, cell: usize, value: usize, target: Layout10, next: &str) {
    if !cells::string(f, cell) || f.verified_tags.get(value) != Some(&Some(3)) { return; }
    let xtensa = target.pointer_bytes == 4;
    let p = format!("str_assign_{pc}");
    let base = cells::handle(out, &p, cell, target);
    let source = strings::slot(out, &format!("{p}_src"), value, xtensa);
    let source = strings::sref(out, &format!("{p}_src"), &source, xtensa);
    writeln!(out, "  %{p}_done = call i32 @uvm_str_assign(ptr {base}, ptr {source})
  %{p}_kept = icmp ne i32 %{p}_done, 0
  br i1 %{p}_kept, label %{next}, label %{p}_longer
{p}_longer:").unwrap();
}

impl Source {
    fn reference(self, out: &mut String, label: &str, target: Layout10) -> String {
        let xtensa = target.pointer_bytes == 4;
        let slot = match self {
            Self::Constant { index, .. } => {
                writeln!(out, "  %{label}_pool = getelementptr %uvm_invocation, ptr %position, i32 0, i32 6
  %{label}_constants = load ptr, ptr %{label}_pool
  %{label}_literal = getelementptr %uvm_slot, ptr %{label}_constants, i32 {index}").unwrap();
                format!("%{label}_literal")
            }
            Self::Slot(index) => strings::slot(out, label, index, xtensa),
            Self::Variable(index) => cells::handle(out, label, index, target),
        };
        strings::sref(out, label, &slot, xtensa)
    }
}

/// Copy the text in the slot `from`, which something other than the register
/// keeps alive. The caller has made the charge and stored the position. A
/// `mixed` register can own another value, which goes first.
pub(super) fn copy(out: &mut String, p: &str, from: &str, (register, mixed): (usize, bool), target: Layout10, next: &str) {
    let xtensa = target.pointer_bytes == 4;
    let dst = strings::slot(out, &format!("{p}_dst"), register, xtensa);
    if mixed {
        // Only the scalar tags through Primitive and a previous string
        // can be overwritten by str_store. A register can also hold an
        // owner beyond the public layout tags (Map, Promise, callable).
        writeln!(out, "  %{p}_old = load i8, ptr {dst}, align 4
  %{p}_owns = icmp ugt i8 %{p}_old, {last_scalar}
  br i1 %{p}_owns, label %{p}_drop, label %{p}_copy
{p}_drop:
  call void @uvm_aot_release(ptr %ctx, i32 {register}, i32 1)
  br label %{p}_copy
{p}_copy:", last_scalar = target.tag_primitive).unwrap();
    }
    let src = strings::sref(out, &format!("{p}_src"), from, xtensa);
    writeln!(out, "  %{p}_charge = getelementptr %uvm_invocation, ptr %position, i32 0, i32 5
  %{p}_status = call i32 @uvm_str_store(ptr %ctx, ptr %{p}_charge, ptr {dst}, ptr {src}, i32 -1, i32 0)").unwrap();
    fast_status(out, &format!("{p}_status"), p, next);
}

impl Store {
    fn emit(&self, out: &mut String, p: &str, target: Layout10, next: &str) {
        let src = self.source.reference(out, &format!("{p}_src"), target);
        let dst = strings::slot(out, &format!("{p}_dst"), self.dst, target.pointer_bytes == 4);
        let length = match self.source {
            Source::Constant { len, .. } => len.to_string(),
            Source::Slot(_) | Source::Variable(_) => "-1".to_string(),
        };
        // CONST and MOVE have no collection point. Keep the original stage
        // check, PC and charge, and propagate an exact quota trap once.
        writeln!(out, "  %{p}_charge = getelementptr %uvm_invocation, ptr %position, i32 0, i32 5
  %{p}_status = call i32 @uvm_str_store(ptr %ctx, ptr %{p}_charge, ptr {dst}, ptr {src}, i32 {length}, i32 {})",
            u8::from(self.fresh)).unwrap();
        fast_status(out, &format!("{p}_status"), p, next);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::guard_program;
    use uvm_runtime::aot::{MOVE_LAST_STRING, MOVE_OWNED};
    use uvm_runtime::kernel::layout::abi10;

    fn op(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
        Operation::Value { opcode, a, b, c }
    }

    fn fixture(blocks: Vec<Operation>, tags: Vec<Option<u8>>) -> Program {
        let mut p = guard_program(blocks, tags.len(), 1);
        p.abi_version = TYPED_ABI_VERSION;
        p.functions[0].verified_tags = tags;
        p
    }

    #[test]
    fn string_writes_emit_verified_owners_and_keep_opaque_overwrites_checked() {
        let p = fixture(vec![
            op(0, 1, 3, 0), op(3, 2, 0, 0), op(3, 1, 0, 0),
            op(0, 2, 3, 0), Operation::Return { register: 1 },
        ], vec![Some(3), Some(3), None]);
        let plan = Writes::plan(&p, &p.functions[0], true);
        assert!(plan.0[&0].fresh);
        assert!(plan.0[&1].fresh);
        assert!(!plan.0[&2].fresh);
        assert!(!plan.0.contains_key(&3));
        assert!(Writes::plan(&p, &p.functions[0], false).0.is_empty());
        for (triple, layout) in [
            ("xtensa-esp-elf", abi10(4, 0)), ("x86_64-pc-windows-msvc", abi10(8, 1)),
        ] {
            let ir = crate::emit_linked_llvm(&p, triple, true, true, false, layout).unwrap().0;
            assert!(ir.contains("ptr %str_store_0_src_sref, i32 1, i32 1)"));
            assert!(ir.contains("ptr %str_store_1_src_sref, i32 -1, i32 1)"));
            assert!(ir.contains("ptr %str_store_2_src_sref, i32 -1, i32 0)"));
            assert!(ir.contains("call i32 @uvm_aot_const(ptr %ctx, i32 2,"));
            assert!(ir.contains("store i32 %str_store_2_status, ptr %exit_status"));
            assert!(!crate::emit_fixed_llvm(&p, triple).unwrap().contains("call i32 @uvm_str_store("));
        }
    }

    #[test]
    fn string_writes_reject_backedge_catch_and_generator_freshness() {
        let mut p = fixture(vec![
            op(0, 1, 3, 0), op(0, 2, 3, 0),
            Operation::Branch { register: 0, when_false: 0 },
            Operation::Return { register: 1 },
        ], vec![Some(2), None, Some(3)]);
        let plan = Writes::plan(&p, &p.functions[0], true);
        assert!(!plan.0.contains_key(&0));
        assert!(!plan.0[&1].fresh);
        p.functions[0].blocks[2].operation = Operation::Return { register: 2 };
        p.functions[0].blocks[0].catch = Some(crate::ir::CatchTarget { block: 1, register: 1 });
        assert!(!Writes::plan(&p, &p.functions[0], true).0.contains_key(&0));
        p.functions[0].blocks[0].catch = None;
        p.functions[0].is_async = true;
        let plan = Writes::plan(&p, &p.functions[0], true);
        assert!(plan.0.contains_key(&0));
        p.functions[0].suspensions.push(uvm_runtime::aot::SuspendMask { pc: 0, first: 0, dead: 0 });
        let plan = Writes::plan(&p, &p.functions[0], true);
        assert!(plan.0.contains_key(&0));
        p.functions[0].is_generator = true;
        let plan = Writes::plan(&p, &p.functions[0], true);
        assert!(!plan.0.contains_key(&0));
        assert!(!plan.0[&1].fresh);
    }

    #[test]
    fn string_writes_leave_transfers_aliases_and_unknown_sources_to_the_helper() {
        let p = fixture(vec![
            op(0, 0, 3, 0), op(3, 1, 0, MOVE_LAST_STRING),
            op(3, 1, 1, 0), op(3, 2, 3, MOVE_OWNED),
            op(3, 4, 2, 0), Operation::Return { register: 1 },
        ], vec![Some(3), Some(3), None, None, None]);
        assert!(Writes::plan(&p, &p.functions[0], true).0.is_empty());
    }
}
