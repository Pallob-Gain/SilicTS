// SilicTS desktop typed lowering with explicit instruction budgets.
// Project license not selected.
use super::{
    continuations, emit_scalar, flush, load_scalar, nonzero_constants, pure, verified_kind,
    Function, Kind, NativeUses, Operation, Program, MAX_BRIDGE_SLOTS,
};
use crate::values::{reads, writes};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

/// Short straight-line regions of nontrapping, verified scalar operations.
/// The caller still emits a tick and checks its status *before each PC*.
/// There are no deferred charges, call kernels or speculative restarts.
pub(crate) struct Islands<'a> {
    program: &'a Program,
    function: &'a Function,
    kinds: Vec<Kind>,
    arithmetic: Vec<super::arithmetic::Plan>,
    resumes: Vec<usize>,
    native: Vec<bool>,
    inputs: BTreeMap<usize, Vec<usize>>,
    outputs: BTreeMap<usize, Vec<usize>>,
}

impl<'a> Islands<'a> {
    pub(crate) fn new(program: &'a Program, function: &'a Function) -> Self {
        let mut plan = Self {
            program,
            function,
            arithmetic: super::arithmetic::plan(program, function),
            kinds: (0..function.registers)
                .map(|r| verified_kind(function, r).unwrap_or(Kind::Dynamic))
                .collect(),
            resumes: continuations(function).0,
            native: vec![false; function.blocks.len()],
            inputs: BTreeMap::new(),
            outputs: BTreeMap::new(),
        };
        let Some(live) = NativeUses::all(function) else { return plan };
        let nonzero = nonzero_constants(program, function);
        let mut leader = vec![false; function.blocks.len()];
        for &pc in &plan.resumes {
            leader[pc] = true;
        }
        for block in &function.blocks {
            if let Operation::Jump { target } | Operation::Branch { when_false: target, .. } = block.operation {
                leader[target] = true;
            }
            if let Some(catch) = block.catch {
                leader[catch.block] = true;
            }
        }

        let mut first = 0;
        let mut budget = MAX_BRIDGE_SLOTS;
        while first < function.blocks.len() {
            let mut end = first;
            let mut primitive = false;
            let mut defined = BTreeSet::new();
            let mut inputs = BTreeMap::new();
            while let Some(block) = function.blocks.get(end) {
                let operation = block.operation;
                if (end != first && leader[end])
                    || !matches!(operation, Operation::Value { .. } | Operation::KnownTagTest { .. })
                    || !pure(operation, &plan.kinds, program, &nonzero)
                {
                    break;
                }
                // A register can be both operand and destination. Load its
                // old value exactly once, at the first use after that tick.
                reads(operation, |reg| {
                    if !defined.contains(&reg) {
                        inputs.entry(reg).or_insert(end);
                    }
                });
                primitive |= matches!(operation, Operation::Value { opcode: 60, .. });
                defined.insert(writes(operation)[0].expect("scalar operation writes a register"));
                end += 1;
            }

            // Classify only exact scalar registers. No skipped write can
            // prolong the lifetime of a managed object in a reused slot.
            let outputs: Vec<_> = defined.into_iter().filter(|&r| live.needs(end, r)).collect();
            let cost = inputs.len() + outputs.len();
            // When each move and the primitive itself would otherwise need
            // one helper, a tie still removes the generic operation without
            // adding frame calls. Keep ticks and the bridge cap unchanged.
            let tie = primitive && function.bindings.machine_numbers && cost == end - first;
            if end - first >= 2 && (cost < end - first || tie) && cost <= budget {
                plan.native[first..end].fill(true);
                budget -= cost;
                for (reg, pc) in inputs {
                    plan.inputs.entry(pc).or_default().push(reg);
                }
                if !outputs.is_empty() {
                    plan.outputs.insert(end - 1, outputs);
                }
            }
            first = end.max(first + 1);
        }
        plan
    }

    /// Only fresh calls and actual suspension edges enter this body. All
    /// branch and exception destinations also start with a materialized frame.
    pub(crate) fn can_resume(&self, pc: usize) -> bool {
        self.resumes.binary_search(&pc).is_ok()
    }

    pub(crate) fn entry(&self, out: &mut String) {
        let mut written = BTreeSet::new();
        for (pc, block) in self.function.blocks.iter().enumerate() {
            if self.native[pc] {
                written.extend(writes(block.operation).into_iter().flatten());
            }
        }
        let loaded: BTreeSet<_> = self.inputs.values().flatten().copied().collect();
        for &reg in written.union(&loaded) {
            let kind = self.kinds[reg];
            writeln!(out, "  %r{reg} = alloca {}", kind.llvm()).unwrap();
            if written.contains(&reg) {
                writeln!(out, "  %dirty_{reg} = alloca i1").unwrap();
            }
            if loaded.contains(&reg) {
                let storage = match kind {
                    Kind::Number => "double",
                    Kind::Bool => "i32",
                    Kind::Primitive(_) => "i64",
                    _ => unreachable!(),
                };
                writeln!(out, "  %guard_temp_{reg} = alloca {storage}").unwrap();
            }
        }
        if !self.outputs.is_empty() {
            // Shared flush code has a status exit. All charges are already
            // settled by the per-PC ticks, so simply return that status.
            out.push_str("  %exit_status = alloca i32\n  br label %budget_start\nexit:\n  %exit_code = load i32, ptr %exit_status\n  ret i32 %exit_code\nbudget_start:\n");
        }
    }

    pub(crate) fn emit(&self, out: &mut String, pc: usize, next: &str) -> bool {
        if !self.native[pc] {
            return false;
        }
        if let Some(inputs) = self.inputs.get(&pc) {
            for &reg in inputs {
                // A different tag here violates the verified frame contract.
                // Never retry a completed effect or charge another instruction.
                load_scalar(out, reg, self.kinds[reg], &format!("budget_{pc}"), "invalid_resume");
            }
        }
        let operation = self.function.blocks[pc].operation;
        emit_scalar(out, operation, &self.kinds, self.program, pc, None, &[], self.arithmetic[pc]);
        if let Some(outputs) = self.outputs.get(&pc) {
            flush(out, &self.kinds, outputs, pc);
        }
        writeln!(out, "  br label %{next}").unwrap();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::Block;
    use uvm_runtime::aot::{Constant, TYPED_ABI_VERSION};

    fn value(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
        Operation::Value { opcode, a, b, c }
    }

    fn fixture(operations: Vec<Operation>) -> Program {
        Program {
            abi_version: TYPED_ABI_VERSION,
            fingerprint: 0,
            constants: vec![Constant::Number(3.0)],
            functions: vec![Function {
                name: "budgeted".into(),
                registers: 4,
                arity: 2,
                verified_tags: vec![Some(1), Some(2), Some(1), None],
                suspensions: Vec::new(),
                releases: Vec::new(),
                bindings: Default::default(),
                captures: 0,
                is_async: operations.iter().any(|op| matches!(op, Operation::Value { opcode: 42, .. })),
                is_generator: false,
                receives_this: false,
                rest_index: None,
                modern_values: true,
                handlers: Vec::new(),
                blocks: operations.into_iter().enumerate()
                    .map(|(pc, operation)| Block { pc, operation, catch: None }).collect(),
            }],
        }
    }

    #[test]
    fn budgeted_arithmetic_ticks_before_each_pc_and_stores_only_live_results() {
        let program = fixture(vec![
            value(0, 2, 0, 0),
            value(4, 0, 0, 2),
            value(6, 0, 0, 0),
            Operation::Return { register: 0 },
        ]);
        let mut ir = String::new();
        crate::emit_strict(&mut ir, &program.functions[0], 0, "i32 @test", &[], usize::MAX, Some(&program)).unwrap();
        assert_eq!(ir.matches("call i32 @uvm_aot_tick(").count(), 4);
        assert_eq!(ir.matches("call i32 @uvm_aot_try_get_number(").count(), 1);
        assert_eq!(ir.matches("call i32 @uvm_aot_set_number(").count(), 1);
        let mut tail = ir.as_str();
        for marker in ["%tick_0 =", "%tick_1 =", "fadd double", "%tick_2 =", "fmul double", "%tick_3 ="] {
            tail = tail.split_once(marker).unwrap().1;
        }
        assert!(!ir.contains("uvm_aot_checkpoint"));
    }

    #[test]
    fn budgeted_machine_primitive_break_even_regions_keep_per_pc_ticks() {
        let mut program = fixture(vec![
            value(3, 2, 0, 0),
            value(3, 3, 1, 0),
            value(60, 4, 2, 6 | (13 << 8) | (3 << 16)),
            Operation::Return { register: 4 },
        ]);
        let f = &mut program.functions[0];
        f.bindings.machine_numbers = true;
        f.registers = 5;
        f.verified_tags = vec![Some(11), Some(11), Some(11), Some(11), Some(2)];
        let mut ir = String::new();
        crate::emit_strict(&mut ir, &program.functions[0], 0, "i32 @test", &[], usize::MAX, Some(&program)).unwrap();
        assert_eq!(ir.matches("call i32 @uvm_aot_tick(").count(), 4);
        assert!(!ir.contains("@uvm_aot_primitive_op"));
        assert!(ir.split_once("%tick_2 =").unwrap().1.split_once("%tick_3 =").unwrap().0.contains("icmp slt i32"));
        // Unproven source kinds still require the checked operation.
        program.functions[0].verified_tags[1] = None;
        assert!(!Islands::new(&program, &program.functions[0]).native[2]);
    }

    #[test]
    fn budgeted_join_splits_a_run_and_resume_reloads_the_frame() {
        let mut program = fixture(vec![
            Operation::Branch { register: 1, when_false: 3 },
            value(0, 2, 0, 0),
            value(4, 0, 0, 2),
            value(4, 0, 0, 0),
            value(42, 3, 0, 0),
            value(0, 2, 0, 0),
            value(4, 0, 0, 2),
            value(6, 0, 0, 0),
            Operation::Return { register: 0 },
        ]);
        let plan = Islands::new(&program, &program.functions[0]);
        assert_eq!(plan.resumes, [0, 5]);
        assert!(!plan.native[1..=3].iter().any(|&native| native));
        assert!(plan.native[5..=7].iter().all(|&native| native));
        assert_eq!(plan.inputs[&6], [0]);
        program.functions[0].verified_tags[0] = None;
        let plan = Islands::new(&program, &program.functions[0]);
        assert!(!plan.native.iter().any(|&native| native));
    }
}
