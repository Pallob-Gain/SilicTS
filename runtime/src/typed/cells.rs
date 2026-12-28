// SilicTS representations of captured variables. Project license not selected.
//! The cell of a captured variable usually never leaves the registers that
//! create, copy, pass, read and write it. Registers that can hold the same
//! cell form one class. A class is closed if none of its registers has another
//! use or another producer. Its cells are then reached only through the
//! registers of that class, so all their writes are known and every read has
//! the type that these writes share. The compiler makes the same proof in
//! `compiler/cells.mjs`. No claim of the package takes part in it.
use super::Rep;
use crate::{arguments, instruction_reads, writes, Function, Result};

const EMPTY: u8 = 1;
const ASSIGNED: u8 = 2;

pub(crate) struct Cells {
    of: Vec<Vec<Option<usize>>>,
    count: usize,
}

/// The types of the captured variables that one function reads.
#[derive(Clone, Copy)]
pub(super) struct View<'a> {
    of: &'a [Option<usize>],
    kinds: &'a [Option<Rep>],
    /// Turn missing evidence into Dyn, the last step of a proof.
    pub last: bool,
}

impl View<'_> {
    pub const OPAQUE: Self = Self { of: &[], kinds: &[], last: true };

    /// What CELL_GET leaves in its destination, if there is any evidence.
    pub fn result(&self, cell: usize) -> Option<Rep> {
        match self.of.get(cell).copied().flatten() {
            Some(class) => self.kinds[class],
            None => Some(Rep::Dyn),
        }
    }
}

fn root(parent: &mut [usize], mut slot: usize) -> usize {
    while parent[slot] != slot {
        parent[slot] = parent[parent[slot]];
        slot = parent[slot];
    }
    slot
}

fn join(parent: &mut [usize], left: usize, right: usize) {
    let (left, right) = (root(parent, left), root(parent, right));
    parent[left] = right;
}

/// A nullish variable stays opaque, like a state.
fn stored(rep: Rep) -> Rep {
    if matches!(rep, Rep::Null | Rep::Undefined) { Rep::Dyn } else { rep }
}

impl Cells {
    /// `external` lists the functions that the host can start.
    pub(crate) fn new(functions: &[Function], external: &[usize]) -> Self {
        let mut none = Self { of: Vec::new(), count: 0 };
        if !functions.iter().flat_map(|f| &f.code).any(|op| op.opcode == 37) { return none; }
        let mut total = 0;
        let base: Vec<_> = functions.iter().map(|f| {
            total += f.registers;
            total - f.registers
        }).collect();
        let mut parent: Vec<_> = (0..total).collect();
        let (mut created, mut open) = (vec![false; total], vec![false; total]);
        for (id, f) in functions.iter().enumerate() {
            let at = base[id];
            for handler in &f.handlers { open[at + handler.register] = true; }
            // Only the captures of a closure come from a visible window.
            let supplied = if external.contains(&id) { 0 } else if f.rest_index.is_some() { f.captures } else { f.arity };
            for slot in supplied..f.arity { open[at + slot] = true; }
            for op in &f.code {
                match op.opcode {
                    37 => {
                        created[at + op.a] = true;
                        if op.b != 65535 { open[at + op.b] = true; }
                    }
                    38 => open[at + op.a] = true,
                    39 => open[at + op.b] = true,
                    3 => join(&mut parent, at + op.a, at + op.b),
                    33 | 36 | 41 | 61 => {
                        open[at + op.a] = true;
                        let args = arguments(op.window_operand(), f.registers).unwrap_or(0..0);
                        for slot in args.len()..functions[op.b].arity { open[base[op.b] + slot] = true; }
                        for (slot, arg) in args.enumerate() { join(&mut parent, at + arg, base[op.b] + slot); }
                    }
                    // The captured cell is one that some CLOSURE of the
                    // function passed to the same parameter.
                    86 => {
                        join(&mut parent, at + op.a, base[op.c & 0xffff] + (op.c >> 16));
                        open[at + op.b] = true;
                    }
                    _ => {
                        for slot in instruction_reads(op, f.registers).chain(writes(op)) { open[at + slot] = true; }
                        // A resumed generator also receives its status.
                        if op.opcode == 63 { open[at + (op.c & 65535)] = true; }
                    }
                }
            }
        }
        let mut seen = vec![(false, false); total];
        for slot in 0..total {
            let seen = &mut seen[root(&mut parent, slot)];
            *seen = (seen.0 | created[slot], seen.1 | open[slot]);
        }
        let mut classes = vec![None; total];
        none.of = functions.iter().zip(base).map(|(f, at)| (at..at + f.registers).map(|slot| {
            let root = root(&mut parent, slot);
            if seen[root] != (true, false) { return None; }
            Some(*classes[root].get_or_insert_with(|| {
                none.count += 1;
                none.count - 1
            }))
        }).collect()).collect();
        none
    }

    /// The class of a register and the register of the value, at each write.
    fn stores<'a>(&'a self, id: usize, f: &'a Function) -> impl Iterator<Item = (usize, usize)> + 'a {
        f.code.iter().filter(|op| op.opcode == 39 || op.opcode == 37 && op.b != 65535)
            .filter_map(move |op| Some((self.of[id][op.a]?, op.b)))
    }

    fn loads(&self, id: usize, f: &Function, wanted: &[bool]) -> bool {
        f.code.iter().any(|op| op.opcode == 38 && self.of[id][op.b].is_some_and(|class| wanted[class]))
    }

    /// Derive all registers together with the captured variables they read.
    /// This is a least fixed point: a value computed from a variable is no
    /// evidence against the type of the other values in it.
    pub(super) fn solve(
        &self, functions: &[Function], mut derive: impl FnMut(usize, View<'_>) -> Result<Vec<Option<Rep>>>,
    ) -> Result<Vec<Vec<Rep>>> {
        let mut registers = vec![None; functions.len()];
        let mut kinds: Vec<Option<Rep>> = vec![None; self.count];
        if self.count != 0 {
            for last in [false, true] {
                // A variable without any evidence is opaque.
                if last { for kind in &mut kinds { kind.get_or_insert(Rep::Dyn); } }
                let mut pending: Vec<_> = functions.iter().enumerate()
                    .filter(|&(id, f)| self.stores(id, f).next().is_some() || self.loads(id, f, &vec![true; self.count]))
                    .map(|(id, _)| id).collect();
                while !pending.is_empty() {
                    let mut changed = vec![false; self.count];
                    for id in pending {
                        let reps = derive(id, View { of: &self.of[id], kinds: &kinds, last })?;
                        for (class, value) in self.stores(id, &functions[id]) {
                            let Some(rep) = reps[value].map(stored) else { continue };
                            let next = kinds[class].map_or(rep, |old| if old == rep { rep } else { Rep::Dyn });
                            changed[class] |= kinds[class] != Some(next);
                            kinds[class] = Some(next);
                        }
                        registers[id] = Some(reps);
                    }
                    pending = functions.iter().enumerate()
                        .filter(|&(id, f)| self.loads(id, f, &changed)).map(|(id, _)| id).collect();
                }
            }
        }
        registers.into_iter().enumerate().map(|(id, reps)| {
            let view = if self.count == 0 { View::OPAQUE } else { View { of: &self.of[id], kinds: &kinds, last: true } };
            let reps = match reps {
                Some(reps) => reps,
                None => derive(id, view)?,
            };
            Ok(reps.into_iter().map(|rep| rep.unwrap_or(Rep::Dyn)).collect())
        }).collect()
    }

    /// For each register of each function, the type of the variables whose
    /// cells it can hold. The verified register table supplies the types of
    /// the written values. A variable that some instruction can meet before
    /// its first assignment has none, because that access must trap.
    pub(crate) fn assigned_kinds(&self, functions: &[Function]) -> Vec<Vec<Option<Rep>>> {
        let mut kinds: Vec<Option<Rep>> = vec![None; self.count];
        let mut early = vec![false; self.count];
        if self.count == 0 { return functions.iter().map(|_| Vec::new()).collect(); }
        for (id, f) in functions.iter().enumerate() {
            let reps = f.register_reps.as_deref();
            for (class, value) in self.stores(id, f) {
                let rep = reps.map_or(Rep::Dyn, |reps| stored(reps[value]));
                kinds[class] = Some(kinds[class].map_or(rep, |old| if old == rep { rep } else { Rep::Dyn }));
            }
            let mut empty: Vec<_> = f.code.iter().filter(|op| op.opcode == 37 && op.b == 65535).map(|op| op.a).collect();
            empty.sort_unstable();
            empty.dedup();
            for register in empty {
                if let Some(class) = self.of[id][register] { early[class] |= !assigned_first(f, register); }
            }
        }
        self.of.iter().map(|slots| slots.iter()
            .map(|class| class.filter(|&class| !early[class]).and_then(|class| kinds[class])).collect()).collect()
    }
}

/// Is every cell in this register assigned before it is read, copied or
/// passed? A handler can start before or after each instruction in its range.
fn assigned_first(f: &Function, register: usize) -> bool {
    let mut states = vec![0; f.code.len() + 1];
    if register < f.arity { states[0] = ASSIGNED; }
    let mut changed = true;
    while std::mem::take(&mut changed) {
        let mut flow = |states: &mut [u8], target: usize, state: u8| {
            changed |= states[target] | state != states[target];
            states[target] |= state;
        };
        for (pc, op) in f.code.iter().enumerate() {
            let next = match op.opcode {
                37 if op.a == register => if op.b == 65535 { EMPTY } else { ASSIGNED },
                3 | 39 | 86 if op.a == register => ASSIGNED,
                _ => states[pc],
            };
            if matches!(op.opcode, 14 | 15) { flow(&mut states, op.c, next); }
            if !matches!(op.opcode, 14 | 16 | 27 | 66) { flow(&mut states, pc + 1, next); }
            for handler in f.handlers.iter().filter(|h| (h.start..h.end).contains(&pc)) {
                let either = states[pc] | next;
                flow(&mut states, handler.catch_pc, either);
            }
        }
    }
    f.code.iter().enumerate().all(|(pc, op)| states[pc] & EMPTY == 0
        || op.opcode == 39 && op.b != register
        || instruction_reads(op, f.registers).all(|slot| slot != register))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{function, instruction as op};

    const I32: Rep = Rep::Primitive(6);

    fn callee(code: Vec<crate::Instruction>, arity: usize, registers: usize) -> Function {
        Function { arity, captures: arity, ..function(code, registers) }
    }

    /// One variable in register 0 of the startup function, captured by the
    /// closure 1, which adds to it.
    fn shared() -> Vec<Function> {
        vec![
            function(vec![op(37, 0, 65535, 0), op(0, 1, 0, 0), op(39, 0, 1, 0), op(36, 2, 1, 1 << 16), op(27, 2, 0, 0)], 3),
            callee(vec![op(38, 1, 0, 0), op(60, 2, 1, 1 | 6 << 8 | 1 << 16), op(39, 0, 2, 0), op(27, 2, 0, 0)], 1, 3),
        ]
    }

    /// Constants are i32, arithmetic keeps its operand and a read asks the view.
    fn derive(functions: &[Function], cells: &Cells) -> Vec<Vec<Rep>> {
        cells.solve(functions, |id, view| {
            let f = &functions[id];
            let mut reps = vec![None; f.registers];
            for slot in reps.iter_mut().take(f.arity) { *slot = Some(Rep::Dyn); }
            for op in &f.code {
                let rep = match op.opcode {
                    0 if op.b == 1 => Some(Rep::String),
                    0 if op.b == 2 => Some(Rep::Null),
                    0 => Some(I32),
                    3 | 60 => reps[op.b],
                    38 => view.result(op.b),
                    36 | 37 | 33 | 40 | 86 => Some(Rep::Dyn),
                    _ => continue,
                };
                reps[op.a] = match (reps[op.a], rep) { (Some(old), Some(new)) if old != new => Some(Rep::Dyn), (old, new) => new.or(old) };
            }
            Ok(reps)
        }).unwrap()
    }

    fn kinds(functions: &mut [Function], external: &[usize]) -> (Vec<Vec<Rep>>, Vec<Vec<Option<Rep>>>) {
        let cells = Cells::new(functions, external);
        let reps = derive(functions, &cells);
        for (f, reps) in functions.iter_mut().zip(&reps) { f.register_reps = Some(reps.clone().into()); }
        let assigned = cells.assigned_kinds(functions);
        (reps, assigned)
    }

    #[test]
    fn a_closed_variable_has_the_type_of_all_its_writes() {
        let mut functions = shared();
        let (reps, assigned) = kinds(&mut functions, &[0]);
        assert_eq!(reps[1], [Rep::Dyn, I32, I32]);
        assert_eq!(assigned, [vec![Some(I32), None, None], vec![Some(I32), None, None]]);
        // A write of another type, and one of null, leaves no type.
        for constant in [1, 2] {
            let mut functions = shared();
            functions[1].code[1] = op(0, 2, constant, 0);
            let (reps, assigned) = kinds(&mut functions, &[0]);
            assert_eq!(reps[1][1], Rep::Dyn);
            assert_eq!(assigned[1][0], Some(Rep::Dyn));
        }
    }

    #[test]
    fn a_cell_that_escapes_its_registers_stays_open() {
        let open = |change: &dyn Fn(&mut Vec<Function>)| {
            let mut functions = shared();
            change(&mut functions);
            let (reps, assigned) = kinds(&mut functions, &[0]);
            assert_eq!(reps[1][1], Rep::Dyn);
            assert!(assigned[1].iter().all(|kind| kind.is_none()), "{assigned:?}");
        };
        // The host supplies the argument, and a call supplies too few.
        let mut functions = shared();
        assert_eq!(kinds(&mut functions, &[0, 1]).0[1][1], Rep::Dyn);
        open(&|f| f[0].code[3] = op(36, 2, 1, 0));
        // The cell is returned, called, or stored in another variable.
        open(&|f| f[0].code[4] = op(27, 0, 0, 0));
        open(&|f| f[0].code[4] = op(40, 2, 0, 0));
        open(&|f| f[0].code[2] = op(39, 0, 0, 0));
        // Its register also receives an ordinary value or a caught error.
        open(&|f| f[0].code[1] = op(0, 0, 0, 0));
        open(&|f| f[0].handlers = vec![crate::Handler { start: 0, end: 1, catch_pc: 4, register: 0 }].into());
    }

    #[test]
    fn a_cell_read_back_from_its_closure_keeps_its_class() {
        // The caller takes the variable out of the closure, reads it and
        // calls the function with it.
        let caller = |write: crate::Instruction| function(vec![op(37, 0, 65535, 0), op(0, 1, 0, 0), op(39, 0, 1, 0), op(36, 2, 1, 1 << 16),
            op(85, 5, 2, 1), op(86, 3, 2, 1), write, op(38, 4, 3, 0), op(33, 5, 1, 1 << 16 | 3), op(27, 5, 0, 0)], 7);
        let mut functions = shared();
        functions[0] = caller(op(65, 0, 0, 0));
        let (reps, assigned) = kinds(&mut functions, &[0]);
        assert_eq!((reps[0][4], reps[1][1]), (I32, I32));
        assert_eq!((assigned[0][3], assigned[1][0]), (Some(I32), Some(I32)));
        // A write through the capture is a write of the variable.
        functions[0] = caller(op(39, 3, 6, 0));
        functions[0].code.insert(0, op(0, 6, 1, 0));
        assert_eq!(kinds(&mut functions, &[0]).0[1][1], Rep::Dyn);
    }

    #[test]
    fn a_variable_that_can_be_met_unassigned_has_no_direct_type() {
        let mut functions = shared();
        // The closure exists before the first write.
        functions[0].code.swap(2, 3);
        let (reps, assigned) = kinds(&mut functions, &[0]);
        assert_eq!(reps[1][1], I32);
        assert!(assigned.iter().flatten().all(|kind| kind.is_none()));
        // One path skips the write.
        let mut functions = shared();
        functions[0].code = vec![op(37, 0, 65535, 0), op(0, 1, 0, 0), op(15, 1, 0, 4), op(39, 0, 1, 0), op(36, 2, 1, 1 << 16), op(27, 2, 0, 0)];
        assert_eq!(kinds(&mut functions, &[0]).1[1][0], None);
        // A loop makes a new variable each time and writes it first.
        functions[0].code = vec![op(0, 1, 0, 0), op(37, 0, 65535, 0), op(39, 0, 1, 0), op(36, 2, 1, 1 << 16), op(65, 0, 0, 0), op(15, 1, 0, 1), op(27, 2, 0, 0)];
        assert_eq!(kinds(&mut functions, &[0]).1[1][0], Some(I32));
        // A handler can start before the write has happened.
        functions[0].handlers = vec![crate::Handler { start: 2, end: 3, catch_pc: 3, register: 1 }].into();
        assert_eq!(kinds(&mut functions, &[0]).1[1][0], None);
    }
}
