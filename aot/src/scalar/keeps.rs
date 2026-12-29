// SilicTS effects of direct calls on lists, records and variables. Project license not selected.
//! A window on a list, the address of a record and a skipped load outlive an
//! operation only if that cannot change what they stand for. A direct call can
//! do only what its function and the functions that it calls directly do. Any
//! other call can run unknown code, so it keeps nothing. Neither does an
//! operation that these rules do not know.
use crate::ir::{Operation, Program};
use uvm_runtime::aot::Constant;

/// The effects of one function and of everything that it calls. The default is
/// that of an unknown function.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Keeps {
    /// Neither resizes nor replaces any list.
    pub lists: bool,
    /// Neither adds, removes nor redefines a property of an existing object.
    pub bodies: bool,
    /// Stores no reference in a captured variable.
    pub variables: bool,
    /// The keys of its direct field stores, as a set of hashes.
    stored: u64,
}

fn hash(p: &Program, key: usize) -> u64 {
    match p.constants.get(key) {
        Some(Constant::String(text)) =>
            1 << (text.bytes().fold(0u32, |sum, byte| sum.wrapping_mul(31).wrapping_add(byte.into())) % 64),
        _ => u64::MAX,
    }
}

impl Keeps {
    /// No direct store reaches a field with the key in this constant.
    pub fn field(self, p: &Program, key: usize) -> bool {
        self.bodies && self.stored & hash(p, key) == 0
    }

    fn join(self, other: Self) -> Self {
        Self {
            lists: self.lists && other.lists,
            bodies: self.bodies && other.bodies,
            variables: self.variables && other.variables,
            stored: self.stored | other.stored,
        }
    }
}

/// What a call of a function with these effects leaves alone.
pub(super) fn call(p: &Program, operation: Operation) -> Keeps {
    match operation {
        Operation::Call { target, .. } => p.functions.get(target).map_or(Keeps::default(), |f| f.bindings.keeps),
        _ => Keeps::default(),
    }
}

/// A store in a captured variable whose values are all scalars, which is never
/// the variable of a reference.
pub(super) fn scalar_variable(tags: &[Option<u8>], cell: usize) -> bool {
    matches!(tags.get(cell), Some(Some(1 | 2 | 6..=14)))
}

pub(crate) fn plan(p: &mut Program) {
    let mut calls = Vec::new();
    let mut result: Vec<_> = p.functions.iter().enumerate().map(|(id, f)| {
        let mut own = Keeps { lists: true, bodies: true, variables: true, stored: 0 };
        // Such a function waits, or runs again later.
        if f.is_async || f.is_generator { return Keeps::default(); }
        for block in &f.blocks {
            let operation = block.operation;
            if let Operation::Call { target, .. } = operation {
                calls.push((id, target));
                continue;
            }
            let (lists, bodies) = (super::seq::keeps_lists(p, operation), super::views::keeps_bodies(p, operation));
            own = own.join(Keeps {
                lists, bodies,
                variables: match operation {
                    Operation::Value { opcode: 39, a, .. } => scalar_variable(&f.bindings.cell_tags, a),
                    _ => lists || bodies,
                },
                stored: match operation {
                    Operation::Value { opcode: 74, c, .. } => hash(p, c & 0xffff),
                    _ => 0,
                },
            });
        }
        own
    }).collect();
    // The effects only grow, so the callers of a changed function are enough.
    let mut callers = vec![Vec::new(); result.len()];
    for (caller, target) in calls { callers[target].push(caller); }
    let mut work: Vec<_> = (0..result.len()).collect();
    while let Some(target) = work.pop() {
        for &caller in &callers[target] {
            let joined = result[caller].join(result[target]);
            if joined != result[caller] {
                result[caller] = joined;
                work.push(caller);
            }
        }
    }
    for (f, keeps) in p.functions.iter_mut().zip(result) { f.bindings.keeps = keeps; }
}

#[cfg(test)]
#[path = "tests/keeps.rs"]
mod tests;
