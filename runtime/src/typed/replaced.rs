// SilicTS releases of replaced records, build host only. Project license not selected.
use super::error_paths::entry;
use super::liveness::{definitions, difference, union, Proof, EMPTY};
use crate::{set_bit, successors, Function, Registers, Value};
use std::collections::HashMap;

/// What a new record replaces.
#[derive(Clone, Copy, Eq, Hash, PartialEq)]
enum Place {
    Register(usize),
    Variable(usize),
    /// A field of this name, in any object.
    Field(usize),
}

/// A loop whose only entry is the instruction before its head.
struct Loop {
    head: usize,
    back: usize,
    written: Registers,
}

/// The loops from the innermost to the outermost one.
fn loops(f: &Function, edges: &[Vec<usize>]) -> Vec<Loop> {
    let pairs = || edges.iter().enumerate().flat_map(|(pc, next)| next.iter().map(move |&next| (pc, next)));
    let mut ends = HashMap::new();
    for (pc, next) in pairs().filter(|(pc, next)| next <= pc) {
        let back = ends.entry(next).or_insert(pc);
        *back = pc.max(*back);
    }
    let mut found: Vec<_> = ends
        .into_iter()
        .filter(|&(head, back)| {
            let inside = head..=back;
            head > 0
                && f.code[head - 1].opcode != 42
                && successors(f, head - 1) == [Some(head), None]
                && pairs().all(|(pc, next)| {
                    !inside.contains(&next) || inside.contains(&pc) || (pc, next) == (head - 1, head)
                })
        })
        .map(|(head, back)| {
            // An error edge without a handler has no definitions to ask for.
            let written = (head..=back)
                .flat_map(|pc| {
                    let edges = successors(f, pc).into_iter().enumerate();
                    edges
                        .filter(|(_, next)| next.is_some())
                        .map(move |(edge, _)| definitions(f, pc, edge))
                })
                .fold(EMPTY, union);
            Loop { head, back, written }
        })
        .collect();
    found.sort_by_key(|l| l.back - l.head);
    found
}

/// The place for these releases before a new record at `pc`. A loop that never
/// fills one of the registers again needs the release only once, before it
/// starts. In the loop it would run in every pass, and the native code could
/// not store several new records at once.
fn places(
    f: &Function,
    proof: &Proof,
    edges: &[Vec<usize>],
    loops: &[Loop],
    pc: usize,
    dead: Registers,
) -> Vec<(usize, Registers)> {
    let mut left = dead;
    let mut found = Vec::new();
    let mut at = pc;
    for l in loops.iter().filter(|l| (l.head..=l.back).contains(&pc)) {
        let before = l.head - 1;
        let kept = union(l.written, union(proof.before[before], definitions(f, before, 0)));
        let (before, free) = entry(f, proof, edges, before, difference(left, kept)).unwrap_or((at, EMPTY));
        let stay = difference(left, free);
        if stay != EMPTY {
            found.push((at, stay));
        }
        left = free;
        at = before;
    }
    if left != EMPTY {
        found.push((at, left));
    }
    found
}

impl Function {
    /// `this.at = this.at.plus(v)` first reads the old record into a register.
    /// Nothing reads that register when the new record is made, but it still
    /// owns the old one, so no code could use that memory again. Release it
    /// before. The interpreter and native code both follow this plan. They
    /// have the same objects at each limit.
    pub(crate) fn release_replaced(&mut self, constants: &[Value]) {
        let f = &*self;
        if f.register_reps.is_none() {
            return;
        }
        let mut sites = Vec::new();
        let mut known = HashMap::new();
        for (pc, op) in f.code.iter().enumerate().filter(|(_, op)| op.opcode == 72) {
            let is_scalar =
                matches!(constants.get(op.b), Some(Value::RecordLayout(layout)) if !layout.mixed());
            if !is_scalar {
                continue;
            }
            let place = match f.code.get(pc + 1) {
                Some(store) if store.opcode == 39 && store.b == op.a => Place::Variable(store.a),
                Some(store) if store.opcode == 74 && store.a == op.a => Place::Field(store.c),
                _ => Place::Register(op.a),
            };
            sites.push((
                pc,
                op.a,
                *known.entry(place).or_insert_with(|| self.holders(place)),
            ));
        }
        sites.retain(|(.., holders)| *holders != EMPTY);
        if sites.is_empty() {
            return;
        }
        let proof = Proof::compute(f);
        let mut masks = vec![EMPTY; f.code.len()];
        for row in &f.releases {
            let shift = row.first as usize % 64;
            masks[row.pc as usize][row.first as usize / 64] |= u64::from(row.dead) << shift;
        }
        let mut is_changed = false;
        let edges: Vec<Vec<usize>> = (0..f.code.len())
            .map(|pc| if proof.reachable[pc] { successors(f, pc).into_iter().flatten().collect() } else { Vec::new() })
            .collect();
        let loops = loops(f, &edges);
        for (pc, dst, holders) in sites {
            // The construction itself replaces its destination.
            let mut kept = proof.before[pc];
            set_bit(&mut kept, dst);
            let dead = std::array::from_fn(|i| holders[i] & proof.references[i] & !kept[i]);
            if !proof.reachable[pc] || dead == EMPTY {
                continue;
            }
            for (at, dead) in places(f, &proof, &edges, &loops, pc, dead) {
                is_changed |= difference(dead, masks[at]) != EMPTY;
                masks[at] = union(masks[at], dead);
            }
        }
        if is_changed {
            let references = proof.references;
            self.set_releases(&masks, &references);
        }
    }

    /// The registers that can hold the record of this place, except the place itself.
    fn holders(&self, place: Place) -> Registers {
        let mut held = EMPTY;
        if let Place::Register(register) = place {
            set_bit(&mut held, register);
        }
        loop {
            let before = held;
            for op in &self.code {
                let is_read = match op.opcode {
                    3 | 69 => held[op.b / 64] & 1 << (op.b % 64) != 0,
                    38 => place == Place::Variable(op.b),
                    73 => place == Place::Field(op.c),
                    _ => false,
                };
                if is_read {
                    set_bit(&mut held, op.a);
                }
            }
            if held == before {
                break;
            }
        }
        if let Place::Register(register) = place {
            held[register / 64] &= !(1 << (register % 64));
        }
        held
    }
}

#[cfg(test)]
mod tests {
    use crate::record_layout::{Layout, LayoutRef};
    use crate::tests::{function, instruction as op};
    use crate::typed::Rep;
    use crate::{Instruction, Value};

    const AT: usize = 1 | 13 << 16;
    const X: usize = 2 | 9 << 16;
    // The prototype and the number.
    const INPUTS: usize = 5 | 2 << 16;

    fn rows(code: Vec<Instruction>) -> Vec<(u16, u32)> {
        let mut f = function(code, 7);
        f.arity = 1;
        // Register 6 is a number, every other one can hold a reference.
        f.register_reps = Some(
            (0..7)
                .map(|r| if r == 6 { Rep::Number } else { Rep::Dyn })
                .collect(),
        );
        let layout = |kind| {
            Value::RecordLayout(LayoutRef::new(
                Layout::new(vec![("x".into(), kind)]).unwrap(),
            ))
        };
        f.release_replaced(&[layout(9), layout(13)]);
        f.releases.iter().map(|row| (row.pc, row.dead)).collect()
    }

    // r0.at = { x: r0.at.x }
    fn step(layout: usize, field: usize, result: usize) -> Vec<(u16, u32)> {
        rows(vec![
            op(73, 1, 0, AT),
            op(73, 6, 1, X),
            op(72, 2, layout, INPUTS),
            op(74, 2, 0, field),
            op(16, result, 0, 0),
        ])
    }

    #[test]
    fn the_old_record_of_a_field_leaves_its_register_first() {
        assert_eq!(step(0, AT, 6), [(2, 1 << 1)]);
        // Still read, another field, or a record which nothing can reuse.
        assert_eq!(step(0, AT, 1), []);
        assert_eq!(step(0, 3 | 13 << 16, 6), []);
        assert_eq!(step(1, AT, 6), []);
    }

    #[test]
    fn copies_of_a_variable_and_of_a_register_go_as_well() {
        let variable = |cell| {
            rows(vec![
                op(38, 1, 3, 0),
                op(3, 4, 1, 0),
                op(73, 6, 4, X),
                op(72, 2, 0, INPUTS),
                op(39, cell, 2, 0),
                op(16, 6, 0, 0),
            ])
        };
        assert_eq!(variable(3), [(3, 1 << 1 | 1 << 4)]);
        assert_eq!(variable(0), []);
        let local = rows(vec![
            op(3, 1, 0, 0),
            op(73, 6, 1, X),
            op(72, 0, 0, INPUTS),
            op(16, 0, 0, 0),
        ]);
        assert_eq!(local, [(2, 1 << 1)]);
    }

    #[test]
    fn a_copy_from_before_a_loop_goes_once_before_it() {
        // A loop with a new record in each pass, entered from instruction 2.
        let looped = |inside: Instruction| {
            rows(vec![
                op(3, 1, 0, 0),
                op(73, 6, 1, X),
                op(0, 6, 0, 0),
                op(65, 0, 0, 0),
                op(15, 6, 0, 9),
                inside,
                op(72, 0, 0, INPUTS),
                op(0, 6, 0, 0),
                op(14, 0, 0, 3),
                op(16, 0, 0, 0),
            ])
        };
        assert_eq!(looped(op(0, 6, 0, 0)), [(2, 1 << 1)]);
        // Each pass fills the register again.
        assert_eq!(looped(op(3, 1, 0, 0)), [(6, 1 << 1)]);
        // An operation that can throw, without a handler.
        assert_eq!(looped(op(33, 6, 0, 0)), [(2, 1 << 1)]);
    }
}
