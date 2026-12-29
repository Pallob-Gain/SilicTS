// SilicTS releases of replaced records, build host only. Project license not selected.
use super::liveness::{difference, union, Proof, EMPTY};
use crate::{set_bit, Function, Registers, Value};
use std::collections::HashMap;

/// What a new record replaces.
#[derive(Clone, Copy, Eq, Hash, PartialEq)]
enum Place {
    Register(usize),
    Variable(usize),
    /// A field of this name, in any object.
    Field(usize),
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
        let mut places = Vec::new();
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
            places.push((
                pc,
                op.a,
                *known.entry(place).or_insert_with(|| self.holders(place)),
            ));
        }
        places.retain(|(.., holders)| *holders != EMPTY);
        if places.is_empty() {
            return;
        }
        let proof = Proof::compute(f);
        let mut masks = vec![EMPTY; f.code.len()];
        for row in &f.releases {
            let shift = row.first as usize % 64;
            masks[row.pc as usize][row.first as usize / 64] |= u64::from(row.dead) << shift;
        }
        let mut is_changed = false;
        for (pc, dst, holders) in places {
            // The construction itself replaces its destination.
            let mut kept = proof.before[pc];
            set_bit(&mut kept, dst);
            let dead = std::array::from_fn(|i| holders[i] & proof.references[i] & !kept[i]);
            if proof.reachable[pc] && difference(dead, masks[pc]) != EMPTY {
                masks[pc] = union(masks[pc], dead);
                is_changed = true;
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
}
