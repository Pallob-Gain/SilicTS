// SilicTS native string switch lowering. Project license not selected.
// Only fixed, host-verified functions can read slot payloads directly. An
// input without a proven type tests its tag first. Keep the selector helper
// for untrusted table contents.
use super::{strings, Function, Operation, Program};
use crate::values::{Definition, Values};
use std::collections::BTreeMap;
use std::fmt::Write;
use uvm_runtime::aot::{Constant, TYPED_ABI_VERSION};

#[derive(Default)]
pub(super) struct Switches(BTreeMap<usize, Plan>);

struct Plan {
    input: usize,
    /// The input can be another value, which no case has.
    open: bool,
    table: usize,
    mode: u8,
    mask: u8,
    probe: u8,
    weight: u8,
    candidates: Vec<(usize, u32)>,
}

impl Switches {
    pub(super) fn plan(program: &Program, function: &Function, enabled: bool) -> Self {
        let mut result = Self::default();
        if !enabled || program.abi_version != TYPED_ABI_VERSION
            || !function.blocks.iter().any(|block| matches!(block.operation,
                Operation::Value { opcode: 55, b: 211, .. }))
        {
            return result;
        }
        // Allocation can reuse a register for unrelated table IDs. A read
        // must trace to one constant across *all* reaching control-flow paths.
        let values = Values::new(function);
        let mut definitions = vec![None; values.len()];
        for (definition, value) in values.definitions(function) {
            let Some(entry) = definitions.get_mut(value) else { continue };
            *entry = Some(match (entry.is_none(), definition) {
                (true, Definition::Instruction(pc, 0)) => Some(pc),
                _ => None,
            });
        }
        let id = |mut pc, mut reg| -> Option<usize> {
            // A contiguous argument window normally needs no MOVE. Bound
            // the walk even for a cyclic or deliberately oversized package.
            for _ in 0..8 {
                pc = definitions[values.read(pc, reg)?]??;
                match function.blocks[pc].operation {
                    Operation::Value { opcode: 3, b, .. } => reg = b,
                    Operation::Value { opcode: 0, b, .. } => {
                        let Constant::Primitive { kind: 3, bits } = program.constants.get(b)? else {
                            return None;
                        };
                        return u16::try_from(*bits).ok().map(usize::from);
                    }
                    _ => return None,
                }
            }
            None
        };
        let tag = |reg: usize| function.verified_tags.get(reg).copied().flatten();
        for (pc, block) in function.blocks.iter().enumerate() {
            let Operation::Value { opcode: 55, a, b: 211, c } = block.operation else { continue };
            let input = c & 0xffff;
            if c >> 16 != 2 || !matches!(tag(input), Some(3) | None) || tag(input + 1) != Some(8) || tag(a) != Some(6) {
                continue;
            }
            let Some(table) = id(pc, input + 1) else { continue };
            let Some(Constant::String(text)) = program.constants.get(table) else { continue };
            if let Some(plan) = Plan::decode(input, table, text.as_bytes()) {
                result.0.insert(pc, Plan { open: tag(input).is_none(), ..plan });
            }
        }
        result
    }

    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn contains(&self, pc: usize) -> bool {
        self.0.contains_key(&pc)
    }

    /// The one-character cases of this switch and their ordinals.
    pub(super) fn characters(&self, program: &Program, pc: usize) -> Vec<(u8, u8)> {
        let plan = &self.0[&pc];
        let Some(Constant::String(table)) = program.constants.get(plan.table) else { unreachable!("a planned table is a text") };
        plan.characters(table.as_bytes())
    }

    /// `native` keeps the result out of its slot.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn emit(
        &self, out: &mut String, pc: usize, dst: usize, gc_hint: usize, xtensa: bool,
        copy: bool, native: bool, next: &str,
    ) -> bool {
        let Some(plan) = self.0.get(&pc) else { return false };
        if gc_hint == 0 {
            writeln!(out, "  call void @uvm_aot_collect_if_due(ptr %ctx)").unwrap();
        }
        let p = format!("sw_{pc}");
        let input = strings::slot(out, &format!("{p}_src"), plan.input, xtensa);
        if plan.open {
            writeln!(out, "  %{p}_tag = load i8, ptr {input}, align 1\n  %{p}_text = icmp eq i8 %{p}_tag, 3
  br i1 %{p}_text, label %{p}_is, label %{p}_miss, !prof !3\n{p}_is:").unwrap();
        }
        let source = strings::sref(out, &p, &input, xtensa);
        plan.select(out, &p, &source, xtensa);
        if native {
            writeln!(out, "  store i8 %{p}_result8, ptr %r{dst}\n  store i1 true, ptr %dirty_{dst}\n  br label %{next}").unwrap();
        } else {
            plan.publish(out, &p, dst, xtensa, copy, next);
        }
        true
    }

    /// Leave the ordinal of the text at `source` in `%{p}_result8`.
    pub(super) fn select(&self, out: &mut String, pc: usize, p: &str, source: &str, xtensa: bool) {
        self.0[&pc].select(out, p, source, xtensa);
    }
}

impl Plan {
    // Mirror runtime/src/string_switch.rs. Validate *every* possible slot
    // before lowering. On any malformed record retain the helper so errors
    // still occur only when that specific record is selected at runtime.
    fn decode(input: usize, table: usize, bytes: &[u8]) -> Option<Self> {
        let &[mode @ (1 | 2), slots @ (4 | 8 | 16 | 32 | 64), probe, weight, count @ 4..=32, ..] = bytes else {
            return None;
        };
        if count > slots || (mode == 1 && (probe > 126 || weight >= slots))
            || (mode == 2 && (!(1..32).contains(&probe) || weight >= 32))
        {
            return None;
        }
        let start = 5 + usize::from(slots) * 4;
        let keys = bytes.get(start..)?;
        if keys.len() > usize::from(count) * 127 {
            return None;
        }
        let mut candidates = Vec::new();
        for (slot, record) in bytes[5..start].chunks_exact(4).enumerate() {
            let &[id, lo, hi, len] = record else { unreachable!() };
            if id == 0 && lo | hi | len == 0 {
                continue;
            }
            if id == 0 || id > count || lo | hi | len > 127 {
                return None;
            }
            let offset = usize::from(lo) | (usize::from(hi) << 7);
            keys.get(offset..offset + usize::from(len))?;
            // One compact PHI lets LLVM use a single lookup table. The low
            // half is a checked byte offset from the string header (v10);
            // the high bytes hold length and zero-based ordinal.
            let address = u16::try_from(20 + start + offset).ok()?;
            let packed = u32::from(address) | (u32::from(len) << 16) | (u32::from(id - 1) << 24);
            candidates.push((slot, packed));
        }
        (!candidates.is_empty()).then_some(Self {
            input, open: false, table, mode, mask: slots - 1, probe, weight, candidates,
        })
    }

    /// Each text of one ASCII character has one possible slot.
    fn characters(&self, table: &[u8]) -> Vec<(u8, u8)> {
        self.candidates.iter().filter_map(|&(slot, packed)| {
            if packed >> 16 & 255 != 1 { return None; }
            let byte = table[(packed & 0xffff) as usize - 20];
            let projected = if self.mode == 1 {
                u32::from(if self.probe == 0 { byte } else { 0 }) + u32::from(self.weight)
            } else {
                let hash = (2_166_136_261 ^ u32::from(byte)).wrapping_mul(16_777_619);
                (hash ^ hash >> self.probe) >> self.weight
            };
            ((projected & u32::from(self.mask)) as usize == slot).then_some((byte, (packed >> 24) as u8))
        }).collect()
    }

    fn select(&self, out: &mut String, p: &str, source: &str, xtensa: bool) {
        writeln!(out, "  call void @uvm_sview_of(ptr %switch_view, ptr {source})
  %{p}_data = load ptr, ptr %switch_view
  %{p}_lenptr = getelementptr %uvm_sview, ptr %switch_view, i32 0, i32 1
  %{p}_len = load i32, ptr %{p}_lenptr
  %{p}_short = icmp ule i32 %{p}_len, 127
  br i1 %{p}_short, label %{p}_project, label %{p}_miss
{p}_project:").unwrap();
        let (probe, weight) = (self.probe, self.weight);
        if self.mode == 1 {
            // A short input contributes zero at a missing byte. Never issue
            // the load until the byte is known to exist.
            writeln!(out, "  %{p}_present = icmp ugt i32 %{p}_len, {probe}
  br i1 %{p}_present, label %{p}_read, label %{p}_byte
{p}_read:
  %{p}_ptr = getelementptr i8, ptr %{p}_data, i32 {probe}
  %{p}_raw = load i8, ptr %{p}_ptr
  %{p}_wide = zext i8 %{p}_raw to i32
  br label %{p}_byte
{p}_byte:
  %{p}_value = phi i32 [ 0, %{p}_project ], [ %{p}_wide, %{p}_read ]
  %{p}_scaled = mul i32 %{p}_len, {weight}
  %{p}_projection = add i32 %{p}_value, %{p}_scaled").unwrap();
        } else {
            writeln!(out, "  %{p}_flags_ptr = getelementptr %uvm_sview, ptr %switch_view, i32 0, i32 4
  %{p}_flags = load i16, ptr %{p}_flags_ptr
  %{p}_pending = trunc i16 %{p}_flags to i1
  %{p}_hash_ptr = getelementptr %uvm_sview, ptr %switch_view, i32 0, i32 3
  %{p}_stored = load i32, ptr %{p}_hash_ptr
  br i1 %{p}_pending, label %{p}_compute, label %{p}_fold
{p}_compute:
  %{p}_computed = call i32 @uvm_fnv1a(i32 2166136261, ptr %{p}_data, i32 %{p}_len)
  br label %{p}_fold
{p}_fold:
  %{p}_hash = phi i32 [ %{p}_stored, %{p}_project ], [ %{p}_computed, %{p}_compute ]
  %{p}_shift = lshr i32 %{p}_hash, {probe}
  %{p}_folded = xor i32 %{p}_hash, %{p}_shift
  %{p}_projection = lshr i32 %{p}_folded, {weight}").unwrap();
        }

        writeln!(out, "  %{p}_bucket = and i32 %{p}_projection, {}
  switch i32 %{p}_bucket, label %{p}_miss [", self.mask).unwrap();
        for (slot, _) in &self.candidates {
            writeln!(out, "    i32 {slot}, label %{p}_case_{slot}").unwrap();
        }
        writeln!(out, "  ]").unwrap();
        for (slot, _) in &self.candidates {
            writeln!(out, "{p}_case_{slot}:\n  br label %{p}_compare").unwrap();
        }
        write!(out, "{p}_compare:\n  %{p}_entry = phi i32 ").unwrap();
        for (i, (slot, packed)) in self.candidates.iter().enumerate() {
            if i != 0 { out.push_str(", "); }
            write!(out, "[ {packed}, %{p}_case_{slot} ]").unwrap();
        }
        // The smallest valid table is 21 bytes, so its immutable string
        // constant always uses the pointer form. Reuse its bytes in place.
        writeln!(out, "
  %{p}_offset = and i32 %{p}_entry, 65535
  %{p}_upper = lshr i32 %{p}_entry, 16
  %{p}_size = and i32 %{p}_upper, 255
  %{p}_index = lshr i32 %{p}_entry, 24
  %{p}_ordinal = trunc i32 %{p}_index to i8
  %{p}_pool = getelementptr %uvm_invocation, ptr %position, i32 0, i32 6
  %{p}_base = load ptr, ptr %{p}_pool
  %{p}_table = getelementptr %uvm_slot, ptr %{p}_base, i32 {}", self.table).unwrap();
        let table = strings::sref(out, &format!("{p}_const"), &format!("%{p}_table"), xtensa);
        writeln!(out, "  %{p}_record = load ptr, ptr {table}
  %{p}_key = getelementptr i8, ptr %{p}_record, i32 %{p}_offset
  %{p}_equal = call i32 @uvm_sview_eq_bytes(ptr %switch_view, ptr %{p}_key, i32 %{p}_size)
  %{p}_hit = icmp ne i32 %{p}_equal, 0
  %{p}_candidate = select i1 %{p}_hit, i8 %{p}_ordinal, i8 -1
  br label %{p}_result
{p}_miss:
  br label %{p}_result
{p}_result:
  %{p}_result8 = phi i8 [ -1, %{p}_miss ], [ %{p}_candidate, %{p}_compare ]").unwrap();
    }

    fn publish(&self, out: &mut String, p: &str, dst: usize, xtensa: bool, copy: bool, next: &str) {
        // The result slot is verified u8 (or still empty), never an owner.
        // Publish the complete ABI representation, just like the old helper.
        let result = strings::slot(out, &format!("{p}_dst"), dst, xtensa);
        writeln!(out, "  %{p}_bits = zext i8 %{p}_result8 to i64
  %{p}_payload = getelementptr i8, ptr {result}, i32 4
  store i64 %{p}_bits, ptr %{p}_payload, align 4
  %{p}_kind = getelementptr i8, ptr {result}, i32 1
  store i8 1, ptr %{p}_kind
  store i8 6, ptr {result}").unwrap();
        if copy {
            writeln!(out, "  store i8 %{p}_result8, ptr %r{dst}\n  store i1 false, ptr %dirty_{dst}").unwrap();
        }
        writeln!(out, "  br label %{next}").unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::guard_program;
    use uvm_runtime::kernel::layout::abi10;

    // d,a,b,c by first-byte low bits. e deliberately collides with a.
    const TABLE: &[u8] = &[
        1, 4, 0, 0, 4, 4, 0, 0, 1, 1, 1, 0, 1, 2, 2, 0, 1, 3, 3, 0, 1, b'd', b'a', b'b', b'c',
    ];

    fn program(table: &[u8]) -> Program {
        let mut program = guard_program(vec![
            Operation::Value { opcode: 0, a: 1, b: 6, c: 0 },
            Operation::Value { opcode: 55, a: 2, b: 211, c: 2 << 16 },
            Operation::Value { opcode: 0, a: 3, b: 7, c: 0 },
            Operation::Value { opcode: 60, a: 4, b: 2, c: 1 | (13 << 8) | (3 << 16) },
            Operation::Branch { register: 4, when_false: 6 },
            Operation::Return { register: 3 },
            Operation::Return { register: 2 },
        ], 5, 1);
        program.constants[3] = Constant::String(String::from_utf8(table.to_vec()).unwrap());
        program.constants.extend([
            Constant::Primitive { kind: 3, bits: 3 },
            Constant::Primitive { kind: 1, bits: 2 },
        ]);
        program.abi_version = TYPED_ABI_VERSION;
        program.functions[0].verified_tags = vec![Some(3), Some(8), Some(6), Some(6), Some(2)];
        program
    }

    #[test]
    fn string_switch_lowers_only_proven_literal_tables_and_checks_collisions() {
        for (triple, layout) in [
            ("xtensa-esp-elf", abi10(4, 0)), ("x86_64-pc-windows-msvc", abi10(8, 1)),
        ] {
            let emit = |p: &Program| crate::emit_linked_llvm(p, triple, true, true, false, layout).unwrap().0;
            let mut p = program(TABLE);
            let ir = emit(&p);
            assert_eq!(ir.matches("alloca %uvm_sview").count(), 1);
            assert_eq!(ir.matches("call i32 @uvm_sview_eq_bytes").count(), 1);
            assert!(ir.contains("switch i32 %sw_1_bucket"));
            assert!(ir.contains("icmp ule i32 %sw_1_len, 127"));
            assert!(ir.contains("icmp ugt i32 %sw_1_len, 0"));
            assert!(ir.contains("i8 -1"));
            assert!(ir.contains("icmp ult i8"));
            assert!(!ir.contains("call i32 @uvm_aot_switch_string"));
            assert!(!ir.contains("call i32 @uvm_fnv1a"));
            assert!(!crate::emit_fixed_llvm(&p, triple).unwrap().contains("call void @uvm_sview_of"));
            p.functions[0].verified_tags[0] = None;
            assert!(emit(&p).contains("br i1 %sw_1_text, label %sw_1_is, label %sw_1_miss"));
            p.functions[0].verified_tags[0] = Some(11);
            assert!(emit(&p).contains("call i32 @uvm_aot_switch_string_scalar"));
            p.functions[0].verified_tags[0] = Some(3);
            p.constants[6] = Constant::Primitive { kind: 3, bits: 4 };
            assert!(emit(&p).contains("call i32 @uvm_aot_switch_string_scalar"));
            let mut hashed = TABLE.to_vec();
            hashed[..4].copy_from_slice(&[2, 4, 23, 3]);
            let ir = emit(&program(&hashed));
            assert!(ir.contains("call i32 @uvm_fnv1a"));
            assert!(ir.contains("lshr i32 %sw_1_hash, 23"));
            assert!(ir.contains("lshr i32 %sw_1_folded, 3"));
            assert!(!ir.contains("call i32 @uvm_aot_switch_string"));
        }
    }

    #[test]
    fn a_character_finds_the_case_that_the_table_finds() {
        // Slot order is d,a,b,c. Runtime results are the one-based IDs
        // in the table minus one, independent of their hash slots.
        assert_eq!(Plan::decode(0, 3, TABLE).unwrap().characters(TABLE), [(b'd', 3), (b'a', 0), (b'b', 1), (b'c', 2)]);
        // The probe looks behind each character, so all of them share a slot.
        let mut far = TABLE.to_vec();
        far[2] = 1;
        assert_eq!(Plan::decode(0, 3, &far).unwrap().characters(&far), [(b'd', 3)]);
        far[3] = 2;
        assert_eq!(Plan::decode(0, 3, &far).unwrap().characters(&far), [(b'b', 1)]);
        let mut hashed = TABLE.to_vec();
        hashed[..4].copy_from_slice(&[2, 4, 23, 3]);
        for (byte, ordinal) in Plan::decode(0, 3, &hashed).unwrap().characters(&hashed) {
            let hash = (2_166_136_261 ^ u32::from(byte)).wrapping_mul(16_777_619);
            let at = 5 + 4 * ((hash ^ hash >> 23) >> 3 & 3) as usize;
            assert_eq!(hashed[21 + usize::from(hashed[at + 1])], byte);
            assert_eq!(ordinal, hashed[at] - 1);
        }
    }

    #[test]
    fn string_switch_rejects_opaque_ids_and_malformed_records_before_codegen() {
        let decoded = Plan::decode(0, 3, TABLE).unwrap();
        assert_eq!(decoded.candidates[1], (1, 42 | (1 << 16)));
        for len in 0..TABLE.len() {
            assert!(Plan::decode(0, 3, &TABLE[..len]).is_none());
        }
        for (index, byte) in [
            (0, 2), (0, 3), (1, 3), (2, 127), (3, 4), (4, 33),
            (9, 5), (10, 8), (11, 127), (12, 127),
        ] {
            let mut bad = TABLE.to_vec();
            bad[index] = byte;
            let p = program(&bad);
            assert!(Switches::plan(&p, &p.functions[0], true).is_empty(), "{index}");
        }
        let mut p = program(TABLE);
        let mut f = guard_program(vec![
            Operation::Branch { register: 3, when_false: 2 },
            Operation::Value { opcode: 0, a: 1, b: 6, c: 0 },
            Operation::Value { opcode: 55, a: 2, b: 211, c: 2 << 16 },
            Operation::Return { register: 2 },
        ], 4, 4).functions.remove(0);
        f.verified_tags = vec![Some(3), Some(8), Some(6), Some(2)];
        p.functions[0] = f;
        assert!(Switches::plan(&p, &p.functions[0], true).is_empty());
    }
}
