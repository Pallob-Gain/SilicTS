// SilicTS by-value checked index reads. Project license not selected.
use super::{primitive, Analysis, BTreeMap, Constant, Function, Kind, Operation, Program};
use std::fmt::Write;
use uvm_runtime::aot;

#[derive(Clone, Copy)]
pub(super) struct Read {
    receiver: usize,
    index: usize,
    repr: Kind,
    operation: &'static str,
    numeric: Option<(u8, bool)>,
}

// Only scalar argument temporaries with a single writer and one use can
// omit their spill. A result may have several users, all must be native
// operations with no fallible transfer to a managed frame. The immediately
// following checked UNBOX retains its diagnostic through the mismatch path.
pub(super) fn plan(
    p: &Program,
    f: &Function,
    a: &Analysis,
    enabled: bool,
    produces: impl Fn(usize, u8, usize, usize) -> bool,
) -> BTreeMap<usize, Read> {
    let mut result = BTreeMap::new();
    if !enabled || f.verified_tags.is_empty() || f.is_generator
        || !f.handlers.is_empty() || f.registers > 256
    {
        return result;
    }
    let mut definitions = vec![0u8; f.registers];
    let mut uses = vec![0u8; f.registers];
    let mut private = vec![true; f.registers];
    let mut writer = vec![0; f.registers];
    // Package verification intersects initialized slots on every incoming
    // edge. Together with one nonparameter writer this proves dominance.
    // Also reject entries into a temporary's setup locally, so structural
    // inspection IR cannot skip its writer and read an uninitialized slot.
    let mut entry = vec![0usize; f.blocks.len()];
    for block in &f.blocks {
        if block.catch.is_some() {
            return result;
        }
        let pc = block.pc;
        crate::values::successors(f, pc, |next| {
            // The body also resumes after an AWAIT.
            if next != pc + 1 || matches!(block.operation, Operation::Value { opcode: 42, .. }) { entry[next] = next; }
        });
        for reg in crate::values::writes(block.operation).into_iter().flatten() {
            definitions[reg] = definitions[reg].saturating_add(1);
            writer[reg] = pc;
        }
        f.frame_reads(pc, |reg| {
            uses[reg] = uses[reg].saturating_add(1);
            private[reg] &= a.pure[pc] && matches!(block.operation,
                Operation::Value { opcode: 0..=13 | 60 | 68 | 70, .. }
                | Operation::ProvenUnwrap | Operation::Branch { .. });
        });
    }
    let isolated = |reg: usize| reg >= f.arity && definitions[reg] == 1;
    for pc in 1..entry.len() {
        entry[pc] = entry[pc].max(entry[pc - 1]);
    }
    let local = |reg: usize, pc: usize| isolated(reg) && a.pure[writer[reg]]
        && (entry[pc]..pc).contains(&writer[reg]);
    let argument = |reg: usize, pc: usize| uses[reg] == 1 && local(reg, pc);
    // Follow unique literal definitions and their immutable MOVE copies.
    // Never infer a DataView interpretation from a variable's current value.
    let literal = |mut reg: usize, mut pc: usize| {
        for _ in 0..8 {
            if !local(reg, pc) {
                break;
            }
            pc = writer[reg];
            match f.blocks[pc].operation {
                Operation::Value { opcode: 0, b, .. } => return p.constants.get(b),
                Operation::Value { opcode: 3, b, .. } => reg = b,
                _ => break,
            }
        }
        None
    };
    for block in &f.blocks {
        let pc = block.pc;
        let Operation::Value { opcode, a: dst, b, c } = block.operation else { continue };
        if !isolated(dst) || !private[dst] || a.pure[pc] {
            continue;
        }
        let base = c & 0xffff;
        let (operation, receiver, index, numeric) = match (opcode, b) {
            (54, 26) if c >> 16 == 4 && a.kinds[dst] == Kind::Number => {
                if !argument(base + 1, pc) || !argument(base + 3, pc) { continue; }
                let Some(Constant::Number(kind)) = literal(base + 1, pc) else { continue };
                let Some(Constant::Bool(little)) = literal(base + 3, pc) else { continue };
                if *kind != (*kind as u8) as f64 || *kind > 8.0 || *kind == 2.0 { continue; }
                ("dataview_get", base, base + 2, Some((*kind as u8, *little)))
            }
            (54, 36 | 38..=46) if c >> 16 == 2 && produces(pc, opcode, dst, b)
                && a.read_checks.contains_key(&(pc + 1)) => ("view_read", base, base + 1, None),
            // Relative .at() semantics are carried by SCALAR_OPTIONAL.
            (81, _) if produces(pc, opcode, dst, b) && a.read_checks.contains_key(&(pc + 1))
                => ("sequence_read", b, c, None),
            (83, _) if produces(pc, opcode, dst, b) && a.optional_reads.contains_key(&pc)
                => ("sequence_read", b, c, None),
            _ => continue,
        };
        if !argument(index, pc) || receiver == index { continue; }
        let repr = a.kinds[index];
        if !matches!(repr, Kind::Number | Kind::UInt32 | Kind::Primitive(1..=8)) { continue; }
        result.insert(pc, Read { receiver, index, operation, repr, numeric });
    }
    result
}

impl Read {
    pub(super) fn argument(self, r: usize) -> bool {
        r == self.index || self.numeric.is_some() && (r == self.receiver + 1 || r == self.receiver + 3)
    }

    pub(super) fn emit(self, out: &mut String, pc: usize, dst: usize, tag: u32, hint: usize, status: &str) {
        let (kind, little) = self.numeric.unwrap_or_default();
        let index_kind = match self.repr {
            Kind::Primitive(k @ (7 | 8)) => k,
            _ => 0,
        };
        let flags = aot::index_flags(dst, tag, kind, little, index_kind);
        let ty = self.repr.llvm();
        let receiver = if self.operation == "sequence_read" { self.receiver } else { self.receiver | hint };
        writeln!(out, "  %index_arg_{pc} = load {ty}, ptr %r{}", self.index).unwrap();
        let (suffix, operand) = if self.repr == Kind::Number {
            // An integer loop version replaces this load and its corresponding
            // call as a pair when the argument has a proven integer shadow.
            ("_number", format!("double %index_arg_{pc}"))
        } else if ty == "i64" {
            // For u64 the callee keeps all bits and the unsigned source tag.
            // Never interpret a high-bit value as a negative relative index.
            ("", format!("i64 %index_arg_{pc}"))
        } else {
            let ext = match self.repr {
                Kind::Primitive(k) if primitive::signed(k) => "sext",
                _ => "zext",
            };
            writeln!(out, "  %index_int_{pc} = {ext} {ty} %index_arg_{pc} to i64").unwrap();
            ("", format!("i64 %index_int_{pc}"))
        };
        writeln!(out, "  %{status} = call i32 @uvm_aot_{}{suffix}(ptr %ctx, i32 {receiver}, {operand}, i32 {flags}, ptr %produced_bits)", self.operation).unwrap();
    }
}
