// SilicTS closed counted insertions. Project license not selected.
use super::{writes, Analysis, BTreeMap, Constant, Function, Kind, Operation, Program};

pub(super) struct Run {
    pub exit: usize,
    pub bound: usize,
    pub owners: u32,
    pub stride: u32,
}

// A short run can cost more in setup than it saves in table writes.
// Keep the upper limit inside the runtime's bounded private reservation.
pub(super) const MIN_ROWS: usize = 32;
pub(super) const MAX_ROWS: usize = 256;

// The capacity pass proves the zero initializer, single entry, step,
// immutable count and unit keys. Additionally require a non-trapping
// straight-line body and an exact affine i32 progression modulo 2^32.
// No iteration can inspect the receiver until the counted exit.
pub(super) fn prove(
    p: &Program, f: &Function, a: &Analysis, pc: usize,
) -> Option<Run> {
    use Operation::{Branch, Jump, Value as V};
    let hint = crate::table_capacity::hint(p, f, pc)?;
    if hint.limit.is_none() && !(MIN_ROWS..=MAX_ROWS).contains(&hint.general) { return None; }
    let op = |i: usize| f.blocks[i].operation;
    let V { opcode: 55, a: dst, b: selector @ (162 | 168), c } = op(pc) else { return None };
    let src = c & 65535;
    let end = f.blocks.iter().skip(pc + 1).take(48)
        .find(|b| matches!(b.operation, Jump { target } if target <= pc))?.pc;
    let Jump { target: head } = op(end) else { return None };
    let exit = end + 1;
    if end != pc + 5 || head + 5 >= pc || a.groups.binary_search_by_key(&exit, |g| g.0).is_err()
        || f.releases.iter().any(|r| (head..=end).contains(&(r.pc as usize)))
    { return None; }
    let V { opcode: 3, a: counter, .. } = op(head - 1) else { return None };
    let V { opcode: 3, a: lhs, b: index, c: 0 } = op(head + 1) else { return None };
    let V { opcode: 3, a: bound, c: 0, .. } = op(head + 2) else { return None };
    let V { opcode: 60, b: left, c: cmp, .. } = op(head + 3) else { return None };
    // Repeated plain copies are also harmless: after the first
    // insertion all three slots must already own the identical table.
    // Do not admit last-use transfers or unrelated register assignments.
    let receiver_copy = |i| matches!(op(i), V { opcode: 3, a: r, c: 0, .. }
        if (head + 5..pc).contains(&i) && [src, dst].contains(&r));
    if index != counter || lhs != left || crate::primitive::decode(cmp) != (6, 13, bound)
        || !matches!(op(head + 4), Branch { when_false, .. } if when_false == exit)
        || [counter, bound].iter().any(|&r| a.kinds[r] != Kind::Primitive(6))
        || (head..=end).any(|i| i != pc && !a.pure[i] && !receiver_copy(i))
    { return None; }
    let mut root = None;
    let mut copies = Vec::new();
    let mut terms = BTreeMap::from([(counter, (1u32, 0u32))]);
    for i in head + 5..pc {
        if writes(op(i)).contains(&Some(bound)) { return None; }
        let (to, term) = match op(i) {
            V { opcode: 3, a, b, c: 0 } if receiver_copy(i) => {
                if copies.contains(&a) { return None; }
                if !copies.contains(&b) && *root.get_or_insert(b) != b { return None; }
                copies.push(a);
                continue;
            }
            V { opcode: 3, a, b, c: 0 } => (a, *terms.get(&b)?),
            V { opcode: 0, a, b, .. } => {
                let Constant::Primitive { kind: 6, bits } = p.constants.get(b)? else { return None };
                (a, (0, *bits as u32))
            }
            V { opcode: 60, a, b, c } => {
                let (6, operator, rhs) = crate::primitive::decode(c) else { return None };
                let &(x, y) = terms.get(&b)?;
                let &(z, w) = terms.get(&rhs)?;
                (a, match operator {
                    1 => (x.wrapping_add(z), y.wrapping_add(w)),
                    2 => (x.wrapping_sub(z), y.wrapping_sub(w)),
                    3 if z == 0 => (x.wrapping_mul(w), y.wrapping_mul(w)),
                    3 if x == 0 => (z.wrapping_mul(y), w.wrapping_mul(y)),
                    _ => return None,
                })
            }
            _ => return None,
        };
        if a.kinds[to] != Kind::Primitive(6) || [src, dst].contains(&to) { return None; }
        terms.insert(to, term);
    }
    let root = root?;
    if !copies.contains(&src) || src.max(dst).max(root) >= 1024
        || [src, dst, root].iter().any(|&r| a.kinds[r].native())
        || terms.get(&(src + 1)) != Some(&(1, 0)) { return None; }
    let set = selector == 168;
    let stride = if set { 0 } else { terms.get(&(src + 2))?.0 };
    let owners = (src | dst << 10 | root << 20) as u32 | u32::from(set) << 30;
    Some(Run { exit, bound, owners, stride })
}
