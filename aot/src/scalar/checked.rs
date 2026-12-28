//! SilicTS checked number operations in place. Project license not selected.
//!
//! A division traps for a zero divisor, and a conversion for a value that its
//! type cannot hold. Fixed code tests the operand and computes the result
//! itself. The runtime only reports the trap, or takes a value that the test
//! declines too early.
//!
//! Windows of shared values (`seq/shared.rs`) use the same form without the
//! position, the write-backs and the frame copy of the result where they can
//! prove that nothing else needs them.
use super::{machine, primitive, spills, Analysis, Function, Kind, NativeUses};
use crate::ir::Operation;
use crate::values::writes;
use std::fmt::Write;
use uvm_runtime::kernel::layout::Layout10;

/// A PRIMITIVE_OP with an integer result that traps for some operands.
#[derive(Clone, Copy)]
pub(super) struct Checked {
    pub(super) from: usize,
    pub(super) to: usize,
    result: u8,
    test: Test,
}

#[derive(Clone, Copy)]
enum Test {
    /// Operation 0 or 17 from a type with values that the result cannot hold.
    Fits { source: u8, truncates: bool },
    /// Operation 4 or 5 with a divisor that can be zero.
    Divides { by: usize, operation: u8 },
}

impl Checked {
    pub(super) fn of(a: &Analysis, pc: usize, operation: Operation) -> Option<Self> {
        let Operation::Value { opcode: 60, a: to, b: from, c } = operation else { return None };
        let kinds = &a.kinds;
        let (result, test) = match primitive::decode(c) {
            (result @ 1..=8, mode @ (0 | 17), 0) => {
                let source = match kinds[from] {
                    Kind::Number => 0,
                    Kind::Primitive(kind @ 1..=9) => kind,
                    _ => return None,
                };
                (result, Test::Fits { source, truncates: mode == 17 })
            }
            (result @ 1..=8, operation @ (4 | 5), by)
                if kinds[from] == Kind::Primitive(result) && kinds[by] == Kind::Primitive(result) =>
                (result, Test::Divides { by, operation }),
            _ => return None,
        };
        (!a.pure[pc] && kinds[to] == Kind::Primitive(result)).then_some(Self { from, to, result, test })
    }

    pub(super) fn operands(self) -> impl Iterator<Item = usize> {
        let by = match self.test { Test::Divides { by, .. } => Some(by), Test::Fits { .. } => None };
        std::iter::once(self.from).chain(by)
    }

    /// The operands are in their locals. Leaves for `byte_checked_{pc}`
    /// unless the operation succeeds.
    pub(super) fn hit(self, out: &mut String, pc: usize, dirty: bool) {
        let Self { from, to, result, test } = self;
        let kind = |source: u8| if source == 0 { Kind::Number } else { Kind::Primitive(source) }.llvm();
        let ty = kind(result);
        let passes = match test {
            Test::Fits { source, truncates } => {
                writeln!(out, "  %left_{pc} = load {}, ptr %r{from}", kind(source)).unwrap();
                machine::checked_fits(out, source, result, truncates, pc)
            }
            Test::Divides { by, .. } => {
                writeln!(out, "  %left_{pc} = load {ty}, ptr %r{from}
  %right_{pc} = load {ty}, ptr %r{by}
  %divides_{pc} = icmp ne {ty} %right_{pc}, 0").unwrap();
                format!("%divides_{pc}")
            }
        };
        writeln!(out, "  br i1 {passes}, label %byte_load_{pc}, label %byte_checked_{pc}, !prof !{{!\"branch_weights\", i32 64, i32 1}}
byte_load_{pc}:").unwrap();
        let value = match test {
            Test::Fits { source, .. } => machine::checked_value(out, source, result, pc),
            Test::Divides { operation, .. } => primitive::emit(
                out, result, operation, &format!("%left_{pc}"), &format!("%right_{pc}"), pc, primitive::Proof::None),
        };
        writeln!(out, "  store {ty} {value}, ptr %r{to}\n  store i1 {dirty}, ptr %dirty_{to}").unwrap();
    }
}

/// What the general form needs to know about a function with such operations.
pub(super) struct Plan {
    layout: Layout10,
    /// Every operation that reads its registers from the frame.
    frame: Option<NativeUses>,
    /// Registers with a current local after every write-back. A body that
    /// resumes reloads the operands of these operations.
    local: Vec<bool>,
}

impl Plan {
    pub(super) fn new(f: &Function, a: &Analysis, layout: Layout10) -> Option<Self> {
        if !f.blocks.iter().any(|block| Checked::of(a, block.pc, block.operation).is_some()) { return None; }
        let mut local: Vec<_> = a.kinds.iter().enumerate()
            .map(|(r, kind)| (r >= f.arity || a.arrivals.contains(&r)) && kind.native()).collect();
        for block in &f.blocks {
            if a.pure[block.pc] && a.omitted[block.pc].is_none() { continue; }
            for r in writes(block.operation).into_iter().flatten() { local[r] = false; }
            if let Some(catch) = block.catch { local[catch.register] = false; }
        }
        Some(Self { layout, frame: super::unboxed::frame_uses(f, a), local })
    }

    /// The operands of the operation at `pc` are in the frame. Continues at
    /// `next` with the result, or at the call that follows here.
    pub(super) fn emit(&self, out: &mut String, f: &Function, a: &Analysis, pc: usize, restored: bool, next: &str) {
        let Some(checked) = Checked::of(a, pc, f.blocks[pc].operation) else { return };
        let needed = restored || self.frame.as_ref().is_none_or(|uses| uses.needs(pc + 1, checked.to));
        if needed && !spills::permanent(f, &a.kinds, &a.arrivals, checked.to) { return; }
        for (side, r) in checked.operands().enumerate().filter(|&(_, r)| !self.local[r]) {
            spills::load_result(out, a.kinds[r], r, format_args!("{pc}_{side}"), self.layout);
        }
        checked.hit(out, pc, needed);
        if needed {
            let written = spills::write_frame(out, f, &a.kinds, &a.arrivals, &[checked.to], format_args!("checked_{pc}"), self.layout);
            debug_assert!(written);
        }
        writeln!(out, "  br label %{next}\nbyte_checked_{pc}:").unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::guard_program;
    use crate::ir::{Operation, Program};
    use uvm_runtime::kernel::layout::{abi10, BIGINT};
    use Operation::Value as V;

    const I32: Option<u8> = Some(11);

    /// Registers 0 and 1 are untyped arguments, 2 and 3 checked copies of
    /// them. The variable takes the result from its slot, so a window plan
    /// leaves the operation alone.
    fn program(operation: usize) -> Program {
        let mut p = guard_program(vec![
            V { opcode: 70, a: 2, b: 0, c: 11 }, V { opcode: 70, a: 3, b: 1, c: 11 },
            V { opcode: 60, a: 4, b: 2, c: operation }, V { opcode: 39, a: 1, b: 4, c: 0 }, Operation::Return { register: 4 },
        ], 5, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.verified_tags = vec![None, None, I32, I32, I32];
        f.bindings.cell_tags = vec![None; 5];
        p
    }

    fn emitted(p: &Program, width: u32) -> String {
        let target = if width == 4 { "xtensa-esp-elf" } else { "x86_64-pc-windows-msvc" };
        let llvm = crate::emit_linked_llvm(p, target, true, true, false, abi10(width, if width == 8 { BIGINT } else { 0 })).unwrap().0;
        llvm.rsplit_once("i32 @uvm_aot_fn_0(ptr %ctx) {").unwrap().1.split("\n}").next().unwrap().to_owned()
    }

    const DIVIDE: usize = 3 << 16 | 4 << 8 | 6;

    #[test]
    fn the_runtime_only_sees_an_operand_that_fails_the_test() {
        for width in [4, 8] {
            for (operation, native) in [(DIVIDE, "= sdiv i32"), (3 << 16 | 5 << 8 | 6, "= srem i32")] {
                let ir = emitted(&program(operation), width);
                let (hit, call) = ir.split_once("byte_checked_2:").expect(&ir);
                assert!(hit.contains(native) && hit.contains("store i32 2, ptr %position_pc"), "{ir}");
                assert!(!hit.contains("@uvm_aot_primitive_"), "{ir}");
                assert_eq!(call.matches("call i32 @uvm_aot_primitive_").count(), 1, "{ir}");
            }
        }
    }

    #[test]
    fn a_frame_reader_finds_the_result_and_an_owner_keeps_the_call() {
        let ir = emitted(&program(DIVIDE), 4);
        assert!(ir.split_once("byte_checked_2:").expect(&ir).0.contains("%spill_checked_2_4_payload"), "{ir}");
        // Register 4 can also hold an untyped value, so its slot can own storage.
        let mut p = program(DIVIDE);
        p.functions[0].verified_tags[4] = None;
        assert!(!emitted(&p, 4).contains("%spill_checked_2_4_payload"));
    }
}
