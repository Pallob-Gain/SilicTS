// SilicTS native numeric collection keys. Project license not selected.
use super::{verified_kind, writes, Analysis, BTreeMap, Function, Kind, Operation};
use std::fmt::Write;

/// Only suppress a spill for an isolated argument temporary. A numeric
/// variable with other consumers can still require its frame copy on a
/// later edge, including the exceptional edge of this very lookup.
pub(super) fn plan(
    function: &Function,
    analysis: &Analysis,
    fixed: bool,
    produces_index: impl Fn(usize, u8, usize, usize) -> bool,
) -> BTreeMap<usize, usize> {
    let mut keys = BTreeMap::new();
    if !fixed || function.is_async || function.is_generator || analysis.suspends
        || function.verified_tags.is_empty()
    {
        return keys;
    }
    for block in function.blocks.iter().skip(1) {
        let pc = block.pc;
        let Operation::Value { opcode: 55, a, b: selector @ (161 | 163 | 169), c } = block.operation
        else { continue };
        let key = (c & 0xffff) + 1;
        if c >> 16 == 2 && produces_index(pc, 55, a, selector) && key >= function.arity
            && verified_kind(function, key) == Some(Kind::Number) && analysis.kinds[key].numeric()
            && analysis.pure[pc - 1] && writes(function.blocks[pc - 1].operation)[0] == Some(key)
            && analysis.dirty_at[pc].contains(&key)
        {
            keys.insert(pc, key);
        }
    }
    if keys.is_empty() {
        return keys;
    }
    let mut uses = vec![0u8; function.registers];
    let mut defs = vec![0u8; function.registers];
    for block in &function.blocks {
        match block.operation {
            Operation::Branch { when_false: target, .. } | Operation::Jump { target } => {
                keys.remove(&target);
            }
            _ => {}
        }
        if let Some(catch) = block.catch {
            keys.remove(&catch.block);
            defs[catch.register] = u8::MAX;
        }
        for reg in writes(block.operation).into_iter().flatten() {
            defs[reg] = defs[reg].saturating_add(1);
        }
        crate::values::reads(block.operation, |reg| uses[reg] = uses[reg].saturating_add(1));
    }
    keys.retain(|_, key| uses[*key] == 1 && defs[*key] == 1);
    keys
}

pub(super) fn emit(
    out: &mut String, pc: usize, dst: usize, selector: usize, key: usize, kind: Kind, tag: u32,
) {
    let name = crate::direct_value_name(selector).unwrap();
    let receiver = key - 1;
    if kind == Kind::UInt32 {
        writeln!(out, "  %lookup_u32_{pc} = load i32, ptr %r{key}\n  %lookup_key_{pc} = uitofp i32 %lookup_u32_{pc} to double").unwrap();
    } else {
        writeln!(out, "  %lookup_key_{pc} = load double, ptr %r{key}").unwrap();
    }
    writeln!(out, "  %producer_{pc} = call i32 @uvm_aot_{name}_number(ptr %ctx, i32 {dst}, i32 {receiver}, double %lookup_key_{pc}, i32 {tag}, ptr %produced_bits)").unwrap();
}
