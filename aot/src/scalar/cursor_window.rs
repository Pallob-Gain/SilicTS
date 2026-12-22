// SilicTS counted public Map / Set cursor projections. Project license not selected.
use super::{writes, Analysis, BTreeMap, Constant, Function, Kind, Operation, Program};
use std::fmt::Write;

#[derive(Default)]
pub(super) struct Windows {
    // PC of next().value -> (loop exit, induction variable, bound).
    sites: BTreeMap<usize, (usize, usize, usize)>,
    aliases: BTreeMap<usize, usize>,
}

impl Windows {
    pub(super) fn any(&self) -> bool { !self.sites.is_empty() }

    pub(super) fn plan(p: &Program, f: &Function, a: &Analysis, fixed: bool) -> Self {
        let mut result = Self::default();
        if !fixed || !f.bindings.machine_numbers || f.verified_tags.is_empty()
            || f.is_async || f.is_generator || a.suspends || !f.handlers.is_empty()
            || a.optional_reads.is_empty() || f.blocks.iter().any(|b| b.catch.is_some())
        { return result; }
        for (&pc, read) in a.optional_reads.iter().filter(|(_, r)| r.tag == 11 && r.staged).take(8) {
            if let Some(site) = prove(p, f, a, pc, read.source) {
                result.sites.insert(pc, site);
                // The old slot of a copied iterator is often its only
                // other owner. This is a search hint, never a proof.
                if let Operation::Value { c, .. } = f.blocks[pc].operation {
                    let src = c & 65535;
                    if let Some(other) = f.blocks[..pc].iter().rev().take(64)
                        .find_map(|b| match b.operation {
                            Operation::Value { opcode: 3, a, b, c: 0 } if a == src => Some(b),
                            _ => None,
                        })
                    {
                        result.aliases.insert(pc, other);
                    }
                }
            }
        }
        result
    }

    pub(super) fn contains(&self, pc: usize) -> bool {
        self.sites.contains_key(&pc)
    }

    pub(super) fn entry(&self, out: &mut String) {
        for pc in self.sites.keys() {
            writeln!(out, "  %cursor_pos_{pc} = alloca ptr
  store ptr null, ptr %cursor_pos_{pc}").unwrap();
        }
    }

    pub(super) fn reset(&self, out: &mut String, start: usize) {
        for (&pc, &(exit, _, _)) in &self.sites {
            if start == exit {
                writeln!(out, "  store ptr null, ptr %cursor_pos_{pc}").unwrap();
            }
        }
    }

    pub(super) fn emit(&self, out: &mut String, pc: usize, slot: usize, c: usize, tag: u32) -> bool {
        let Some(&(.., counter, bound)) = self.sites.get(&pc) else { return false };
        let source = c & 0xffff;
        let alias = self.aliases.get(&pc).copied().unwrap_or(source);
        debug_assert_eq!(tag, 6 | uvm_runtime::aot::SCALAR_OPTIONAL);
        // A single checked probe handles the first word and advances the
        // closed span. A refusal must leave the original next() untouched.
        let slots = source | ((slot & !uvm_runtime::aot::GC_FRESH) << 16);
        writeln!(out, "  %cursor_cached_{pc} = load ptr, ptr %cursor_pos_{pc}
  %cursor_slow_{pc} = icmp eq ptr %cursor_cached_{pc}, null
  br i1 %cursor_slow_{pc}, label %cursor_probe_{pc}, label %cursor_direct_{pc}
cursor_probe_{pc}:
  store i32 {pc}, ptr %position_pc, !alias.scope !2
  %cursor_i_{pc} = load i32, ptr %r{counter}
  %cursor_limit_{pc} = load i32, ptr %r{bound}
  %cursor_first_{pc} = icmp eq i32 %cursor_i_{pc}, 0
  %cursor_more_{pc} = icmp sge i32 %cursor_limit_{pc}, 2
  %cursor_begin_{pc} = and i1 %cursor_first_{pc}, %cursor_more_{pc}
  br i1 %cursor_begin_{pc}, label %cursor_open_{pc}, label %cursor_check_{pc}
cursor_open_{pc}:
  %cursor_base_{pc} = call ptr @uvm_aot_cursor_window(ptr %ctx, i32 {slots}, i32 %cursor_limit_{pc}, i32 {alias})
  store ptr %cursor_base_{pc}, ptr %cursor_pos_{pc}
  %cursor_miss_{pc} = icmp eq ptr %cursor_base_{pc}, null
  br i1 %cursor_miss_{pc}, label %cursor_check_{pc}, label %cursor_direct_{pc}
cursor_check_{pc}:
  %cursor_status_{pc} = call i32 @uvm_aot_value_scalar(ptr %ctx, i32 {slot}, i32 214, i32 {c}, i32 {tag}, ptr %produced_bits)
  br label %cursor_join_{pc}
cursor_direct_{pc}:
  %cursor_data_{pc} = load ptr, ptr %cursor_pos_{pc}
  %cursor_word_{pc} = load i32, ptr %cursor_data_{pc}, align 4, !noalias !2
  %cursor_bits_{pc} = zext i32 %cursor_word_{pc} to i64
  store i64 %cursor_bits_{pc}, ptr %produced_bits, align 8
  %cursor_next_{pc} = getelementptr i8, ptr %cursor_data_{pc}, i32 16
  store ptr %cursor_next_{pc}, ptr %cursor_pos_{pc}
  br label %cursor_join_{pc}
cursor_join_{pc}:
  %producer_{pc} = phi i32 [ %cursor_status_{pc}, %cursor_check_{pc} ], [ 0, %cursor_direct_{pc} ]").unwrap();
        true
    }
}

/// Prove exactly one unconditional projection per trip from zero to a
/// stable signed limit. The optional-read proof already verifies the two
/// coalescing arms, UNBOX, and that the managed result has no later use.
/// All other operations must be non-trapping scalar instructions. Polls,
/// instruction counts and the original loop's control flow stay in place.
fn prove(p: &Program, f: &Function, a: &Analysis, pc: usize, dst: usize) -> Option<(usize, usize, usize)> {
    use Operation::{Branch, Jump, Value as V};
    let code = &f.blocks;
    let op = |i: usize| code[i].operation;
    let V { opcode: 55, a: result, b: 214, c } = op(pc) else { return None };
    let source = c & 0xffff;
    if c >> 16 != 1 || result != dst || dst == source || a.kinds[dst] != Kind::Primitive(6) {
        return None;
    }
    let end = code.iter().skip(pc+1).take(48)
        .find(|b| matches!(b.operation, Jump { target } if target <= pc))?.pc;
    let Jump { target: start } = op(end) else { return None };
    let exit = end + 1;
    if start < 2 || start + 5 > pc || end < pc + 12 || end - start > 64
        || !matches!(op(start), Operation::Poll)
        || a.groups.binary_search_by_key(&exit, |g| g.0).is_err()
    { return None; }

    let V { opcode: 0, a: init, b: zero, .. } = op(start - 2) else { return None };
    let V { opcode: 3, a: counter, b: from, c: 0 } = op(start - 1) else { return None };
    let V { opcode: 3, a: left, b, c: 0 } = op(start + 1) else { return None };
    let V { opcode: 3, a: right, b: bound, c: 0 } = op(start + 2) else { return None };
    let V { opcode: 60, a: test, b: i, c: cmp } = op(start + 3) else { return None };
    if from != init || b != counter || i != left || right == left || counter == bound
        || crate::primitive::decode(cmp) != (6, 13, right)
        || op(start + 4) != (Branch { register: test, when_false: exit })
        || [counter, bound].iter().any(|&r| a.kinds[r] != Kind::Primitive(6))
    { return None; }
    let V { opcode: 3, a: tmp, b, c: 0 } = op(end - 4) else { return None };
    let V { opcode: 0, a: step, b: one, .. } = op(end - 3) else { return None };
    let V { opcode: 60, a: next, b: arg, c: add } = op(end - 2) else { return None };
    if b != counter || step == tmp || arg != tmp || crate::primitive::decode(add) != (6, 1, step)
        || op(end - 1) != (V { opcode: 3, a: counter, b: next, c: 0 })
        || p.constants.get(zero) != Some(&Constant::Primitive { kind: 6, bits: 0 })
        || p.constants.get(one) != Some(&Constant::Primitive { kind: 6, bits: 1 })
    { return None; }
    if f.releases.iter().any(|r| (start..=end).contains(&(r.pc as usize))) { return None; }
    for block in code {
        let at = block.pc;
        if !(start..=end).contains(&at) {
            if let Jump { target } | Branch { when_false: target, .. } = block.operation {
                if (start - 1..=end).contains(&target) { return None; }
            }
            continue;
        }
        if at != pc && !a.pure[at] { return None; }
        for reg in writes(block.operation).into_iter().flatten() {
            if reg == source || reg == bound || reg == counter && at != end - 1
                || reg == dst && at != pc { return None; }
        }
        if at > start + 4 && at < end - 4 && !(pc..=pc+7).contains(&at) {
            match block.operation {
                V { opcode: 0, .. } | V { opcode: 3, c: 0, .. } => (),
                V { opcode: 60, c, .. } if matches!(crate::primitive::decode(c), (6, 1..=3, _)) => (),
                _ => return None,
            }
        }
    }
    Some((exit, counter, bound))
}
