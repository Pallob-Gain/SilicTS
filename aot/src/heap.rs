// SilicTS typed field loops. Project license not selected.
//! A loop can reuse invariant reads or write one scalar field directly.
//! The first executed access checks each field at its own PC. Cache lifetime
//! is limited to one invocation. Managed calls, suspension and errors are barriers.
//! A writable slot lease excludes every other heap operation in the loop.
use crate::ir::{Function, Operation};
use crate::values::{reads, writes};
use std::collections::BTreeMap;
use std::fmt::Write;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Access {
    ReuseRead,
    ReloadAfterStore(usize),
    ScalarStore,
    SharedStore(usize),
}

#[derive(Default)]
pub(crate) struct Loops(BTreeMap<usize, Access>);

impl Loops {
    pub(crate) fn analyze(
        function: &Function,
        pure: &[bool],
        native_call: impl Fn(usize) -> bool,
        native_field: impl Fn(usize, usize, usize, bool) -> bool,
    ) -> Self {
        let mut result = Self::default();
        // Every way to revisit the access crosses a backward edge. Prove
        // the union of overlapping ranges, including an enclosing loop
        // that may replace a receiver between two inner invocations.
        let mut edges = Vec::new();
        let mut store_sources = vec![false; function.registers];
        let mut managed_reads = vec![false; function.registers];
        let mut definitions = vec![0u8; function.registers];
        let mut native_sources = vec![true; function.registers];
        native_sources[..function.arity].fill(false);
        for block in &function.blocks {
            let target = match block.operation {
                Operation::Jump { target } => target,
                Operation::Branch { when_false, .. } => when_false,
                _ => usize::MAX,
            };
            if target <= block.pc {
                edges.push((target, block.pc));
            }
            // A handler before its protected range also closes a loop.
            if let Some(catch) = block.catch.filter(|catch| catch.block <= block.pc) {
                edges.push((catch.block, block.pc));
            }
            for reg in writes(block.operation).into_iter().flatten()
                .chain(block.catch.map(|catch| catch.register))
            {
                definitions[reg] = definitions[reg].saturating_add(1);
            }
            // A scalar kernel may still need managed arguments at its
            // depth guard, even if that call is *after* the loop.
            if !pure[block.pc] || matches!(block.operation, Operation::Call { target, .. } if !native_call(target)) {
                reads(block.operation, |reg| managed_reads[reg] = true);
                for reg in writes(block.operation).into_iter().flatten() {
                    native_sources[reg] = false;
                }
                // The value of a direct store can stay out of the managed
                // frame only if no other effect ever consumes that register.
                if let Operation::Value {
                    opcode: 74, a, b, ..
                } = block.operation
                {
                    native_sources[b] = false;
                    if store_sources[a] {
                        native_sources[a] = false;
                    }
                    store_sources[a] = true;
                } else {
                    reads(block.operation, |reg| native_sources[reg] = false);
                }
            }
        }
        edges.sort_unstable();
        let mut edges = edges.into_iter().peekable();
        while let Some((start, mut end)) = edges.next() {
            while let Some((_, next)) = edges.next_if(|&(lo, _)| lo <= end) {
                end = end.max(next);
            }
            let region = &function.blocks[start..=end];
            // An error can enter its handler with a cached address.
            if region.iter().any(|block| block.catch.is_some()) { continue; }
            // The cache is allocated by the native entry. A resumed call
            // starts with empty slots. A suspend point outside this merged
            // backedge region cannot revisit it without an enclosing edge,
            // which would itself be part of the region. Never retain even
            // a scalar read across an await, delegation or generator yield.
            if (function.is_async || function.is_generator) && region.iter().any(|block| {
                matches!(block.operation, Operation::Value { opcode: 42 | 62..=64, .. })
            }) {
                continue;
            }
            // Only a proven scalar kernel that cannot enter a managed
            // frame, including on its deepest path, can cross a lease.
            if region.iter().any(|block| match block.operation {
                Operation::Call { target, .. } => !pure[block.pc] || !native_call(target),
                _ => false,
            }) {
                continue;
            }
            let mut effects = region.iter().filter(|block| !pure[block.pc]);
            let Some(first) = effects.next() else {
                continue;
            };
            // One stable scalar location may be read and updated along
            // several branches. Whichever write actually executes first
            // acquires the address. Until then every read remains checked
            // at its own PC, even when the loop never executes a write.
            let accesses = std::iter::once(first).chain(effects.clone());
            if let Some(store) = accesses.clone().find(|block| {
                matches!(block.operation, Operation::Value { opcode: 74, .. })
            }) {
                let Operation::Value { b, c, .. } = store.operation else { unreachable!() };
                if !(1..=12).contains(&((c >> 16) & 255))
                    || region.iter().any(|block| {
                        writes(block.operation).contains(&Some(b))
                            || function.releases_at(block.pc).any(|row| {
                                row.first as usize / 32 == b / 32 && row.dead & (1 << (b % 32)) != 0
                            })
                    })
                {
                    continue;
                }
                // Check the entire region before publishing any site. A
                // fallback at even one store could invalidate the address.
                let valid = accesses.clone().all(|block| {
                    let Operation::Value { opcode, a, b: receiver, c: field } = block.operation else {
                        return false;
                    };
                    receiver == b && field == c && match opcode {
                        73 => a >= function.arity && definitions[a] == 1
                            && !managed_reads[a] && native_field(block.pc, a, c, false),
                        74 => a != b && native_sources[a] && native_field(block.pc, a, c, true),
                        _ => false,
                    }
                });
                if valid {
                    for block in accesses {
                        let access = match block.operation {
                            Operation::Value { opcode: 73, .. } => Access::ReloadAfterStore(store.pc),
                            _ if block.pc == store.pc => Access::ScalarStore,
                            _ => Access::SharedStore(store.pc),
                        };
                        result.0.insert(block.pc, access);
                    }
                }
                continue;
            }
            // Checked own-field reads cannot invoke accessors or mutate the
            // object. They can alias one another and execute conditionally.
            // Cache each site only if no definition can replace its receiver
            // or its result, including other reads sharing the same register.
            let reads = std::iter::once(first).chain(effects);
            if !reads
                .clone()
                .all(|block| matches!(block.operation, Operation::Value { opcode: 73, c, .. }
                    if (1..=12).contains(&((c >> 16) & 255))))
            {
                continue;
            }
            let mut definitions = vec![0u8; function.registers];
            for block in region {
                for mask in function.releases_at(block.pc) {
                    let mut bits = mask.dead;
                    while bits != 0 {
                        let reg = mask.first as usize + bits.trailing_zeros() as usize;
                        if reg < definitions.len() { definitions[reg] = 2; }
                        bits &= bits - 1;
                    }
                }
                for reg in writes(block.operation).into_iter().flatten() {
                    definitions[reg] = definitions[reg].saturating_add(1);
                }
            }
            for block in reads {
                let Operation::Value { a, b, .. } = block.operation else {
                    unreachable!()
                };
                if definitions[b] == 0 && definitions[a] == 1 {
                    result.0.insert(block.pc, Access::ReuseRead);
                }
            }
        }
        result
    }

    pub(crate) fn at(&self, pc: usize) -> Option<Access> {
        self.0.get(&pc).copied()
    }

    pub(crate) fn entry(&self, out: &mut String) {
        for (&pc, access) in &self.0 {
            match access {
                Access::ReuseRead => {
                    writeln!(out,
                    "  %field_loaded_{pc} = alloca i1\n  store i1 false, ptr %field_loaded_{pc}")
                }
                Access::ReloadAfterStore(_) | Access::SharedStore(_) => continue,
                Access::ScalarStore => writeln!(
                    out,
                    "  %field_ptr_{pc} = alloca ptr\n  store ptr null, ptr %field_ptr_{pc}"
                ),
            }
            .unwrap();
        }
    }
}

pub(crate) fn reuse_read(out: &mut String, pc: usize) {
    // A failed first access terminates this invocation. There is no
    // continuation which can observe the flag on that edge.
    writeln!(
        out,
        "  %seen_field_{pc} = load i1, ptr %field_loaded_{pc}
  br i1 %seen_field_{pc}, label %pc_{next}, label %first_field_{pc}
first_field_{pc}:
  store i1 true, ptr %field_loaded_{pc}",
        next = pc + 1
    )
    .unwrap();
}

pub(crate) fn storage(kind: u8) -> (&'static str, u32) {
    match kind {
        1..=10 => (
            crate::primitive::llvm(kind),
            (crate::primitive::width(kind) / 8).min(4),
        ),
        11 => ("double", 4),
        12 => ("i8", 1),
        _ => unreachable!("verified field kind"),
    }
}

// The first read takes the ordinary checked path at its own PC. Later
// iterations use the slot acquired by the paired store. Only scalar locals
// consume this result, so its managed copy is never read.
pub(crate) fn reload(out: &mut String, pc: usize, store: usize, a: usize, c: usize) {
    writeln!(out, "  %source_{pc} = load ptr, ptr %field_ptr_{store}
  %unleased_{pc} = icmp eq ptr %source_{pc}, null
  br i1 %unleased_{pc}, label %checked_field_{pc}, label %read_field_{pc}
read_field_{pc}:").unwrap();
    load_leased(out, pc, a, c);
    writeln!(out, "  br label %pc_{}
checked_field_{pc}:", pc + 1).unwrap();
}

/// Read through `%source_{pc}`, a leased slot that is not null.
pub(crate) fn load_leased(out: &mut String, pc: usize, a: usize, c: usize) {
    let kind = (c >> 16) as u8;
    let (ty, align) = storage(kind);
    writeln!(out, "  %field_value_{pc} = load {ty}, ptr %source_{pc}, align {align}, !noalias !2").unwrap();
    if kind == 12 {
        writeln!(out, "  %field_flag_{pc} = trunc i8 %field_value_{pc} to i1
  store i1 %field_flag_{pc}, ptr %r{a}").unwrap();
    } else {
        writeln!(out, "  store {ty} %field_value_{pc}, ptr %r{a}").unwrap();
    }
    writeln!(out, "  store i1 false, ptr %dirty_{a}").unwrap();
}

pub(crate) fn scalar_store(
    out: &mut String,
    pc: usize,
    slot: usize,
    a: usize,
    b: usize,
    c: usize,
    unsigned: bool,
) {
    writeln!(
        out,
        "  %slot_{pc} = load ptr, ptr %field_ptr_{slot}
  %first_store_{pc} = icmp eq ptr %slot_{pc}, null
  br i1 %first_store_{pc}, label %resolve_field_{pc}, label %write_field_{pc}
resolve_field_{pc}:
  %address_{pc} = call ptr @uvm_aot_scalar_field_slot(ptr %ctx, i32 {b}, i32 {c})
  %invalid_field_{pc} = icmp eq ptr %address_{pc}, null
  store ptr %address_{pc}, ptr %field_ptr_{slot}
  br i1 %invalid_field_{pc}, label %field_failed_{pc}, label %write_field_{pc}, !prof !4
field_failed_{pc}:
  store i32 2, ptr %exit_status
  br label %exit
write_field_{pc}:
  %destination_{pc} = load ptr, ptr %field_ptr_{slot}"
    )
    .unwrap();
    store_leased(out, pc, a, c, unsigned);
    writeln!(out, "  br label %pc_{}", pc + 1).unwrap();
}

/// Write through `%destination_{pc}`, a leased slot that is not null.
pub(crate) fn store_leased(out: &mut String, pc: usize, a: usize, c: usize, unsigned: bool) {
    let kind = (c >> 16) as u8;
    let (ty, align) = storage(kind);
    if unsigned {
        debug_assert_eq!(kind, 11);
        writeln!(
            out,
            "  %index_{pc} = load i32, ptr %r{a}
  %stored_{pc} = uitofp i32 %index_{pc} to double"
        )
        .unwrap();
    } else if kind == 12 {
        writeln!(
            out,
            "  %flag_{pc} = load i1, ptr %r{a}
  %stored_{pc} = zext i1 %flag_{pc} to i8"
        )
        .unwrap();
    } else {
        writeln!(out, "  %stored_{pc} = load {ty}, ptr %r{a}").unwrap();
    }
    writeln!(
        out,
        "  store {ty} %stored_{pc}, ptr %destination_{pc}, align {align}, !noalias !2"
    )
    .unwrap();
}

#[cfg(test)]
#[path = "heap_tests.rs"]
mod tests;
