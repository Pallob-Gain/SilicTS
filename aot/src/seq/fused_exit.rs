// SilicTS machine list loop guards. Project license not selected.
use super::{writes, Analysis, Function, Kind, Loops, Mode, Operation, Program, Read};
use crate::scalar::refs::Staged;
use std::fmt::Write;

#[derive(Clone, Copy)]
pub(super) struct Exit {
    test: usize,
    index: usize,
    limit: u32,
}

impl Read {
    // Only called after machine_read/machine_store proved the owner stable,
    // all entries/edges, the pin lifetime, and the absence of releases.
    pub(super) fn with_exit(mut self, p: &Program, f: &Function, a: &Analysis) -> Self {
        self.fused = Exit::prove(self, p, f, a);
        self
    }
}

impl Exit {
    // Recognize "i < constant" followed by up to three operand copies and a
    // single access with exactly that i. No assumption about stride or wrap.
    fn prove(r: Read, p: &Program, f: &Function, a: &Analysis) -> Option<Self> {
        use Operation::{Branch, Value as V};
        if r.bounded || r.pair.is_some() || r.length.is_some()
            || !a.checked_defaults.is_empty() || !a.optional_reads.is_empty()
            || !matches!(r.mode, Mode::MachineList(_) | Mode::ListStore(_, 0))
            || a.kinds[r.index] != Kind::Primitive(6)
        { return None; }
        let op = |pc: usize| f.blocks[pc].operation;
        let test = (r.pc.saturating_sub(4)..r.pc).rev().find(|&i| matches!(op(i), Branch { .. }))?;
        let Branch { register, .. } = op(test) else { return None };
        let V { opcode: 60, a: flag, b: lhs, c } = op(test.checked_sub(1)?) else { return None };
        let (6, 13, rhs) = crate::primitive::decode(c) else { return None };
        let V { opcode: 0, a: right, b: constant, c: 0 } = op(test.checked_sub(2)?) else { return None };
        let V { opcode: 3, a: left, b: index, c: 0 } = op(test.checked_sub(3)?) else { return None };
        let uvm_runtime::aot::Constant::Primitive { kind: 6, bits } = *p.constants.get(constant)? else { return None };
        if register != flag || lhs != left || rhs != right || left == right
            || bits == 0 || bits > i32::MAX as u64
            || [index, left, right].iter().any(|&i| a.kinds[i] != Kind::Primitive(6))
            || !a.pure[test - 3..=test].iter().all(|&pure| pure)
            || a.omitted[test - 3..r.pc].iter().any(Option::is_some)
        { return None; }

        let mut copied = false;
        for pc in test + 1..r.pc {
            let V { opcode: 3, a: dst, b: src, c: 0 } = op(pc) else { return None };
            if dst == r.index {
                if src != index || copied { return None; }
                copied = true;
            }
            if a.pure[pc] {
                if !a.kinds[src].native() || a.kinds[src] != a.kinds[dst] { return None; }
            } else if r.copy != Some(pc) || dst != r.receiver {
                return None;
            }
        }
        if !copied || (test - 2..r.pc).any(|pc| writes(op(pc)).contains(&Some(index))) {
            return None;
        }
        Some(Self { test, index, limit: bits as u32 })
    }

    // Only a successful checked access can reach the pin. An append can
    // relocate storage, so always recompute the cap, including a declined
    // acquisition (zero). Keep it out of the address-taken length slot.
    pub(super) fn pin(self, out: &mut String, pc: usize) {
        let limit = self.limit;
        writeln!(out, "  %list_len_{pc} = load i32, ptr %byte_len_{pc}
  %list_short_{pc} = icmp ult i32 %list_len_{pc}, {limit}
  %list_cap_{pc} = select i1 %list_short_{pc}, i32 %list_len_{pc}, i32 {limit}
  store i32 %list_cap_{pc}, ptr %list_stop_{pc}").unwrap();
    }
}

impl Loops {
    pub(in crate::scalar) fn fused_exit(
        &self, out: &mut String, f: &Function, a: &Analysis, group: usize,
        sites: &[Option<usize>], staged: &Staged,
    ) -> bool {
        let (start, end) = a.groups[group];
        let Some((r, exit)) = self.indexed.iter().find_map(|r| {
            r.fused.filter(|e| e.test + 1 == end).map(|e| (r, e))
        }) else { return false };
        let pc = r.pc;
        // Require the full comparison in this group (no alternate entry),
        // no skipped checkpoint, and only proven-redundant managed copies.
        if start + 4 > end || (end..pc).any(|i| !a.pure[i] && !staged.redundant(i))
            || a.groups[group + 1..].iter().zip(&sites[group + 1..])
                .take_while(|&(&(first, _), _)| first <= pc)
                .any(|(_, site)| site.is_some())
        { return false; }

        let Operation::Branch { register, when_false } = f.blocks[end - 1].operation else {
            return false;
        };
        // A single unsigned check proves both original comparisons. Signed
        // negatives miss and keep the original signed branch and diagnostics.
        writeln!(out, "  %walk_i_{pc} = load i32, ptr %r{}
  %walk_stop_{pc} = load i32, ptr %list_stop_{pc}
  %walk_in_{pc} = icmp ult i32 %walk_i_{pc}, %walk_stop_{pc}
  br i1 %walk_in_{pc}, label %walk_fast_{pc}, label %walk_test_{pc}
walk_fast_{pc}:", exit.index).unwrap();
        staged.invalidate(out, end, pc + 1);
        for at in end..pc {
            let Operation::Value { a: dst, b: src, .. } = f.blocks[at].operation else { unreachable!() };
            if a.pure[at] {
                let ty = a.kinds[src].llvm();
                writeln!(out, "  ; silicts-pc {at}
  %walk_copy_{at} = load {ty}, ptr %r{src}
  store {ty} %walk_copy_{at}, ptr %r{dst}
  store i1 true, ptr %dirty_{dst}").unwrap();
            } else {
                writeln!(out, "  ; silicts-internal\n  store i32 {at}, ptr %position_pc, !alias.scope !2").unwrap();
            }
        }
        // Original copies each cost one instruction. The shared access
        // block performs its own charge and updates both dirty masks.
        writeln!(out, "  ; silicts-internal
  %walk_old_{pc} = load i32, ptr %pending
  %walk_count_{pc} = add i32 %walk_old_{pc}, {}
  store i32 %walk_count_{pc}, ptr %pending", pc - end).unwrap();
        if !r.direct_load() {
            writeln!(out, "  store i32 {pc}, ptr %position_pc, !alias.scope !2").unwrap();
        }
        writeln!(out, "  br label %byte_load_{pc}
walk_test_{pc}:
  ; silicts-pc {}
  %branch_{start} = load i1, ptr %r{register}
  br i1 %branch_{start}, label %pc_{end}, label %pc_{when_false}", end - 1).unwrap();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scalar::tests::guard_program;
    use uvm_runtime::aot::{Constant, SuspendMask, TYPED_ABI_VERSION};

    fn op(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
        Operation::Value { opcode, a, b, c }
    }

    fn walk(store: bool) -> Program {
        let mut operations = vec![
            op(3, 1, 0, 0), op(0, 2, 0, 0), op(0, 3, 1, 0), op(0, 4, 0, 0),
            Operation::Poll, op(3, 5, 2, 0), op(0, 6, 2, 0),
            op(60, 7, 5, 6 | 13 << 8 | 6 << 16),
            Operation::Branch { register: 7, when_false: if store { 14 } else { 16 } },
        ];
        if store {
            operations.extend([op(3, 8, 2, 0), op(3, 9, 3, 0), op(82, 1, 8, 9)]);
        } else {
            operations.extend([op(3, 1, 0, 0), op(3, 9, 2, 0), op(81, 10, 1, 9),
                op(70, 10, 10, 11), op(60, 4, 4, 6 | 1 << 8 | 10 << 16)]);
        }
        operations.extend([op(60, 2, 2, 6 | 1 << 8 | 3 << 16),
            Operation::Jump { target: 4 }, Operation::Return { register: 4 }]);
        let mut p = guard_program(operations, 11, 1);
        p.constants = [0, 1, 37].map(|bits| Constant::Primitive { kind: 6, bits }).to_vec();
        p.abi_version = TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.bindings.primitive_lists = true;
        f.verified_tags = vec![Some(11); 11];
        for i in [0, 1] { f.verified_tags[i] = None; }
        f.verified_tags[7] = Some(2);
        p
    }

    #[test]
    fn fused_list_exit_checks_signed_misses_and_recomputes_cap_after_slow_access() {
        for store in [false, true] {
            let p = walk(store);
            let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
            let dual = crate::emit_llvm(&p, "x86_64-pc-windows-msvc").unwrap();
            let budgeted = dual.split("define internal i32 @uvm_aot_fn_0_budgeted(").nth(1).unwrap().split("\n}").next().unwrap();
            assert!(!budgeted.contains("walk_fast_"));
            assert!(ir.contains("store i32 0, ptr %list_stop_11"), "{store}");
            assert!(ir.contains("%list_short_11 = icmp ult i32 %list_len_11, 37"));
            assert!(ir.contains("%walk_in_11 = icmp ult i32 %walk_i_11, %walk_stop_11"));
            let hot = ir.split("walk_fast_11:").nth(1).unwrap().split("walk_test_11:").next().unwrap();
            assert!(hot.contains("br label %byte_load_11"));
            assert!(!hot.contains("call ") && !hot.contains("br i1"));
            assert!(hot.contains("i32 %walk_old_11, 2"));
            assert_eq!(hot.contains("store i32 11, ptr %position_pc"), store);
            assert!(ir.contains("br i1 %branch_4, label %pc_9, label %pc_"));
            assert!(ir.contains(if store { "call i32 @uvm_aot_seq_set(" } else { "call i32 @uvm_aot_sequence_read(" }));
        }
    }

    #[test]
    fn fused_list_exit_rejects_wrong_index_and_unsafe_edges() {
        for store in [false, true] {
            let mut p = walk(store);
            let f = &p.functions[0];
            let mut a = if store {
                Analysis::with_kernels(&p, f, &[]).unwrap()
            } else {
                let (fast, a) = Analysis::fused_checks(&p, f, &[], &[]).unwrap();
                p.functions[0] = fast;
                a
            };
            a.keep_native_locals(&p.functions[0]);
            let proof = |p: &Program| Loops::analyze(p, &p.functions[0], &a).read(11).and_then(|r| r.fused);
            assert!(proof(&p).is_some());
            let f = &p.functions[0];
            let loops = Loops::analyze(&p, f, &a);
            let staged = Staged::plan(&p, f, &a);
            let group = a.groups.iter().position(|&(_, end)| end == 9).unwrap();
            let mut sites = vec![None; a.groups.len()];
            assert!(loops.fused_exit(&mut String::new(), f, &a, group, &sites, &staged));
            sites[group + 1] = Some(0);
            assert!(!loops.fused_exit(&mut String::new(), f, &a, group, &sites, &staged));
            for (pc, change) in [
                (5, op(3, 5, 3, 0)), // compare another register
                (6, op(3, 6, 2, 0)), // dynamic bound
                (7, op(60, 7, 5, 6 | 14 << 8 | 6 << 16)), // <=
                (if store { 9 } else { 10 }, op(3, if store { 8 } else { 9 }, 3, 0)),
                (9, op(3, 2, 4, 0)), // mutate i
                (3, Operation::Jump { target: 10 }), // bypass the header
            ] {
                let mut q = p.clone();
                q.functions[0].blocks[pc].operation = change;
                assert!(proof(&q).is_none(), "pc {pc} {store}");
            }
            let mut q = p.clone();
            q.constants[2] = Constant::Primitive { kind: 6, bits: u32::MAX.into() };
            assert!(proof(&q).is_none());
            let mut q = p.clone();
            q.functions[0].releases.push(SuspendMask { pc: 9, first: 0, dead: 2 });
            assert!(proof(&q).is_none());
        }
    }
}
