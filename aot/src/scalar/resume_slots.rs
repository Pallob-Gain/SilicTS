// Direct loads for a single verified async continuation. Project license not selected.
use super::{strings, verified_kind, Analysis, Function, Kind, NativeUses, Operation, ResumeLoad};
use std::fmt::Write;
use uvm_runtime::kernel::layout::Layout10;

pub(super) struct Plan {
    layout: Layout10,
    resume: usize,
}

impl Plan {
    // Managed captures may exist, but no fresh input may use the scalar buffer.
    // A raw load needs BOTH an exact physical tag and a guaranteed initialized
    // slot on this edge. Sparse adapter zero-fill is not such a guarantee.
    pub(super) fn prove(
        layout: Option<Layout10>, function: &Function, analysis: &Analysis,
        uses: Option<&NativeUses>, restore: Option<&[ResumeLoad]>,
        slots: impl Iterator<Item = usize>,
    ) -> Option<Self> {
        let layout = layout?;
        let [0, resume] = analysis.resumes.as_slice() else { return None };
        if !function.is_async || function.is_generator
            || analysis.kinds[..function.arity].iter().any(|kind| kind.native())
            || function.rest_index.is_some() || !function.handlers.is_empty()
            || function.blocks.iter().any(|b| b.catch.is_some())
            || function.verified_tags.len() != function.registers
        { return None; }
        let pc = resume.checked_sub(1)?;
        let Operation::Value { opcode: 42, a, .. } = function.blocks.get(pc)?.operation else { return None };
        let uses = uses?;
        let restore = restore?;
        let mut count = 0;
        for reg in slots {
            count += 1;
            let kind = analysis.kinds[reg];
            if count > 8 || reg == a || restore[reg] != ResumeLoad::Always
                || !matches!(kind, Kind::Bool | Kind::Number | Kind::Primitive(1..=10))
                || verified_kind(function, reg) != Some(kind)
                || function.suspensions.iter().any(|mask| mask.pc as usize == pc
                    && reg.checked_sub(mask.first as usize).is_some_and(|offset|
                        offset < 32 && mask.dead & (1 << offset) != 0))
            { return None; }
            // Require a reaching write on every entry path, including loops.
            // Reject opaque moves and values delivered by AWAIT itself.
            let defs = uses.resume_definitions(function, &analysis.resumes, reg, |source|
                verified_kind(function, source) == Some(kind))?;
            if defs.is_empty() || defs.contains(&pc) { return None; }
        }
        (count != 0).then_some(Self { layout, resume: *resume })
    }

    // Fetch the arena only after the usual entry checkpoint and PC check.
    pub(super) fn frame(&self, out: &mut String) -> String {
        writeln!(out, "  %exact_resume = icmp eq i32 %resume_pc, {}
  br i1 %exact_resume, label %resume_slots, label %invalid_resume
resume_slots:", self.resume).unwrap();
        strings::slot(out, "resume_frame", 0, self.layout.pointer_bytes == 4)
    }

    pub(super) fn load(&self, out: &mut String, frame: &str, reg: usize, kind: Kind) {
        let (offset, ty, align) = match kind {
            Kind::Primitive(_) => (self.layout.primitive_bits, "i64", 4),
            Kind::Number => (self.layout.number_offset, "i64", 4),
            Kind::Bool => (self.layout.bool_offset, "i8", 1),
            _ => unreachable!(),
        };
        let prefix = format!("restore_{reg}");
        writeln!(out, "  %{prefix}_slot = getelementptr %uvm_slot, ptr {frame}, i32 {reg}
  %{prefix}_payload = getelementptr i8, ptr %{prefix}_slot, i32 {offset}
  %{prefix}_bits = load {ty}, ptr %{prefix}_payload, align {align}").unwrap();
        if kind == Kind::Bool {
            writeln!(out, "  %{prefix}_bool = trunc i8 %{prefix}_bits to i1
  store i1 %{prefix}_bool, ptr %r{reg}").unwrap();
        } else {
            super::store_bits(out, reg, kind, &format!("%{prefix}_bits"), &prefix);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::guard_program;
    use crate::ir::CatchTarget;
    use uvm_runtime::aot::SuspendMask;
    use uvm_runtime::kernel::layout::abi10;

    #[test]
    fn single_resume_uses_verified_locals_only_after_the_entry_check() {
        let op = |opcode, a, b, c| Operation::Value { opcode, a, b, c };
        let mut program = guard_program(vec![
            op(49, 32, 0, 0), op(49, 33, 0, 0), op(42, 34, 0, 0),
            op(6, 35, 32, 33), Operation::Return { register: 35 },
        ], 36, 1);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_async = true;
        f.verified_tags = vec![None; 36];
        for r in [32, 33, 35] { f.verified_tags[r] = Some(1); }
        f.suspensions.push(SuspendMask { pc: 2, first: 32, dead: 12 });
        for (triple, layout) in [
            ("xtensa-esp-elf", abi10(4, 0)),
            ("xtensa-esp-elf", abi10(4, 1)),
            ("x86_64-pc-windows-msvc", abi10(8, 1)),
        ] {
            let linked = |fixed| crate::emit_linked_llvm(&program, triple, true, fixed, false, layout).unwrap().0;
            let ir = linked(true);
            let checkpoint = ir.find("call ptr @uvm_aot_enter(ptr %ctx, i32 0, i32 %resume_pc)").unwrap();
            let guard = ir.find("br i1 %exact_resume, label %resume_slots, label %invalid_resume").unwrap();
            let first_load = ir.find("load ptr, ptr %resume_frame_slots_ptr").unwrap();
            assert!(checkpoint < guard && guard < first_load);
            assert!(ir.contains("%exact_resume = icmp eq i32 %resume_pc, 3"));
            assert!(ir.contains("%restore_32_number = bitcast i64 %restore_32_bits to double"));
            assert!(ir.contains("%restore_33_number = bitcast i64 %restore_33_bits to double"));
            assert!(!ir.contains("%input_bits = alloca"));
            assert!(!linked(false).contains("%resume_frame_slots_ptr"));
            assert!(!crate::emit_fixed_llvm(&program, triple).unwrap().contains("%resume_frame_slots_ptr"));
        }
        let emits = |p: &crate::ir::Program| crate::emit_linked_llvm(p, "xtensa-esp-elf", true, true, false,
            abi10(4, 0)).unwrap().0.contains("%resume_frame_slots_ptr");
        program.functions[0].verified_tags[33] = None;
        assert!(!emits(&program));
        program.functions[0].verified_tags[33] = Some(1);
        program.functions[0].blocks[2].catch = Some(CatchTarget { block: 4, register: 35 });
        assert!(!emits(&program));
    }

    #[test]
    fn a_missing_definition_or_a_dead_slot_cannot_supply_a_payload() {
        let op = |opcode, a, b| Operation::Value { opcode, a, b, c: 0 };
        let mut p = guard_program(vec![
            op(0, 0, 5), Operation::Poll, op(49, 1, 0), op(42, 2, 0), Operation::Return { register: 1 },
        ], 3, 0);
        let f = &mut p.functions[0];
        f.is_async = true;
        f.verified_tags = vec![Some(2), Some(1), None];
        let proves = |f: &Function| {
            let mut analysis = Analysis::plain(f);
            analysis.kinds[1] = Kind::Number;
            let uses = NativeUses::all(f).unwrap();
            let loads = uses.resume_loads(f, &analysis.resumes).unwrap();
            Plan::prove(Some(abi10(4, 0)), f, &analysis, Some(&uses), Some(&loads),
                std::iter::once(1)).is_some()
        };
        assert!(proves(f));
        f.suspensions.push(SuspendMask { pc: 3, first: 1, dead: 1 });
        assert!(!proves(f));
        f.suspensions.clear();
        f.blocks[1].operation = Operation::Branch { register: 0, when_false: 3 };
        assert!(!proves(f));
    }

    #[test]
    fn native_restore_keeps_float_bits_bool_width_and_full_i64() {
        let plan = Plan { layout: abi10(4, 0), resume: 3 };
        let mut ir = String::new();
        for (reg, kind) in [Kind::Bool, Kind::Primitive(9), Kind::Primitive(8)].into_iter().enumerate() {
            plan.load(&mut ir, "%frame", reg, kind);
        }
        assert!(ir.contains("load i8, ptr %restore_0_payload, align 1"));
        assert!(ir.contains("trunc i8 %restore_0_bits to i1"));
        assert!(ir.contains("bitcast i32 %restore_1_raw to float"));
        assert!(ir.contains("store i64 %restore_2_bits, ptr %r2"));
    }
}
