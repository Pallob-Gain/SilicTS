// SilicTS fixed AOT record initialization. Project license not selected.
//! Bind the layout to the allocation site. The MCU reserves the object and
//! charges its quota, but never walks the field descriptors to construct it.
use super::{arithmetic, variable_records::{self, Loans}, Analysis, Constant, Function, Kind, Operation, Program};
use crate::values::{reads, successors, writes};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;
use uvm_runtime::aot::{FixedLayout, TRAP};

mod forwards;
mod runs;

#[derive(Clone, Copy)]
struct Store {
    offset: u16,
    register: usize,
    kind: Kind,
    temporary: bool,
}

#[derive(Default)]
pub(super) struct Constructors {
    sites: BTreeMap<usize, Vec<Store>>,
    markers: BTreeSet<usize>,
    // The next operation stores the new record in an array.
    array_sites: BTreeSet<usize>,
    // A superset, including pushes. It only asks for a body on a page.
    paged: BTreeSet<usize>,
    // SEQ_SET -> (private i32 subscript, consumed scalar owner).
    indexed_stores: BTreeMap<usize, (usize, usize)>,
    retired: BTreeMap<usize, usize>,
    // SEQ_SET PC -> target array register.
    emplaced: BTreeMap<usize, usize>,
    // CELL_SET or FIELD_SET that takes the new record of the previous PC.
    placed: BTreeMap<usize, Place>,
    // STRUCT_NEW PCs of placed records whose scalar fields a helper reads from the frame.
    framed: BTreeSet<usize>,
    // Those of them whose fields are all in native locals, and the records of
    // `sites` whose address a loop keeps.
    leaves: BTreeMap<usize, Leaf>,
    runs: BTreeMap<usize, runs::Run>,
    forwarded: BTreeMap<usize, forwards::Read>,
}

/// A record that native code writes in the memory of the one that it replaces.
/// `%leaf_N` holds the address after a successful request.
struct Leaf {
    stores: Vec<Store>,
    // The register of the prototype. A record of `sites` has none.
    prototype: Option<usize>,
    layout: usize,
    // The first and last PC of a loop that keeps the address. See keep().
    kept: Option<(usize, usize)>,
}

/// The captured variable or managed field that a new record goes to.
struct Place {
    // The temporary that holds the record between both instructions.
    record: usize,
    owner: usize,
    // The operand of the FIELD_SET, or None for a captured variable.
    field: Option<usize>,
    // No other path leads to the instruction behind the store.
    retires: bool,
}

/// Whether a value is dead before this instruction.
fn is_released(f: &Function, pc: usize, register: usize) -> bool {
    f.releases_at(pc).any(|row| {
        register.checked_sub(row.first as usize).is_some_and(|bit| bit < 32 && row.dead & (1 << bit) != 0)
    })
}

/// Where the next instruction puts the record of this STRUCT_NEW, if it is the
/// only use of the record.
fn place_of(f: &Function, join: &[bool], pc: usize, dst: usize) -> Option<Place> {
    let (record, owner, field) = match f.blocks.get(pc + 1)?.operation {
        Operation::Value { opcode: 39, a: owner, b: record, .. } => (record, owner, None),
        Operation::Value { opcode: 74, a: record, b: owner, c } if (c >> 16) as u8 == 13 => (record, owner, Some(c)),
        _ => return None,
    };
    let is_only = record == dst && owner != dst && !join[pc + 1] && is_released(f, pc + 2, dst);
    is_only.then(|| Place { record, owner, field, retires: join.get(pc + 2) == Some(&false) })
}

// Whether a new record goes into an array later in the same straight run of
// code, by an indexed store or a push. This selects only where the body is
// stored. It never changes a check, a charge or the order of effects.
fn joins_list(f: &Function, join: &[bool], site: usize, dst: usize) -> bool {
    use Operation::Value as V;
    const PUSH: usize = 6;
    let mut names = BTreeSet::from([dst]);
    for b in f.blocks.iter().skip(site + 1).take(12) {
        if join[b.pc] { return false; }
        match b.operation {
            V { opcode: 82, c, .. } if names.contains(&c) => return true,
            V { opcode: 55, b: PUSH, c, .. } => {
                let first = c & 0xffff;
                if (first + 1..first + (c >> 16)).any(|r| names.contains(&r)) { return true; }
            }
            V { .. } => {}
            _ => return false,
        }
        let copy = matches!(b.operation, V { opcode: 3, b, .. } if names.contains(&b));
        for r in writes(b.operation).into_iter().flatten() {
            if copy { names.insert(r); } else { names.remove(&r); }
        }
    }
    false
}

// Skipping a load must not keep an older value alive in the register.
fn holds_only_undefined(program: &Program, f: &Function, r: usize) -> bool {
    r >= f.arity && f.blocks.iter().all(|b| {
        b.catch.is_none_or(|c| c.register != r)
            && (!writes(b.operation).contains(&Some(r))
                || matches!(b.operation, Operation::Value { opcode: 0, b, .. }
                    if matches!(program.constants.get(b), Some(Constant::Undefined))))
    })
}

// Whether any path from the load reads its value, except at `skip`.
fn read_after(f: &Function, load: usize, r: usize, skip: usize) -> bool {
    let mut seen = vec![false; f.blocks.len()];
    let mut work = Vec::new();
    successors(f, load, |next| work.push(next));
    while let Some(pc) = work.pop() {
        if std::mem::replace(&mut seen[pc], true) { continue; }
        let b = &f.blocks[pc];
        let mut read = false;
        reads(b.operation, |used| read |= used == r && pc != skip);
        if read { return true; }
        if let Some(c) = b.catch { work.push(c.block); }
        if !writes(b.operation).contains(&Some(r)) { successors(f, pc, |next| work.push(next)); }
    }
    false
}

impl Constructors {
    pub(super) fn analyze(program: &Program, f: &Function, analysis: &Analysis) -> Self {
        use Operation::Value as V;
        let mut result = Self::default();
        if f.is_generator
            || f.verified_tags.is_empty()
            || !f
                .blocks
                .iter()
                .any(|b| matches!(b.operation, V { opcode: 72, .. }))
        {
            return result;
        }
        // At a join, a lexical last writer is not necessarily the reaching
        // writer. Forget all origins there. Reuse across a join would also
        // require proving the same lifetime on *every* exceptional edge.
        let mut join = vec![false; f.blocks.len()];
        // Locals of temporaries do not survive a suspension.
        for &pc in analysis.resumes.iter().filter(|&&pc| pc != 0) { join[pc] = true; }
        let mut uses = vec![0u32; f.registers];
        let mut defs = vec![0u32; f.registers];
        for b in &f.blocks {
            match b.operation {
                Operation::Branch { when_false: t, .. } | Operation::Jump { target: t } => {
                    join[t] = true
                }
                _ => {}
            }
            if let Some(c) = b.catch {
                join[c.block] = true;
                defs[c.register] += 1;
            }
            reads(b.operation, |r| uses[r] += 1);
            for r in writes(b.operation).into_iter().flatten() {
                defs[r] += 1;
            }
        }
        let private = |r: usize| r >= f.arity && defs[r] == 1 && uses[r] == 1;
        // After a read of an unproven kind, strict code can build the record
        // from the frame. It needs every register of the window.
        let mixed = |pc: usize| (analysis.property_reads[pc] || analysis.buffer_reads[pc])
            && !analysis.read_checks.contains_key(&(pc + 1)) && !analysis.optional_reads.contains_key(&pc);
        let mut last = vec![None; f.registers];
        // A conversion can force the argument packer to copy the prototype
        // marker. Track only a literal undefined within this basic block.
        let mut undefined = vec![false; f.registers];
        let mut start = 0;
        for b in &f.blocks {
            let pc = b.pc;
            if join[pc] {
                start = pc;
            }
            if let V {
                opcode: 72,
                a: dst,
                b: layout,
                c,
                ..
            } = b.operation
            {
                let base = c & 0xffff;
                let place = place_of(f, &join, pc, dst);
                let build = |sealed: bool| {
                    let Constant::RecordLayout(fields, _) = program.constants.get(layout)? else {
                        return None;
                    };
                    let marker: usize = last[base]?;
                    if marker < start || fields.len() + 1 != c >> 16 {
                        return None;
                    }
                    // Null and class prototypes have observable identity.
                    if undefined[base] != sealed {
                        return None;
                    }
                    let offsets = FixedLayout::offsets(fields).ok()?;
                    let mut stores = Vec::with_capacity(fields.len());
                    for (i, ((_, tag), offset)) in fields.iter().zip(offsets).enumerate() {
                        let r = base + i + 1;
                        let def = last[r]?;
                        let kind = analysis.kinds[r];
                        if def < start
                            || !analysis.pure[def]
                            || analysis.omitted[def].is_some()
                            || !kind.native()
                            || match kind {
                                Kind::UInt32 => *tag != 11,
                                _ => kind.tag() != u32::from(*tag),
                            }
                        {
                            return None;
                        }
                        stores.push(Store {
                            offset,
                            register: r,
                            kind,
                            temporary: private(r),
                        });
                    }
                    Some((marker, stores))
                };
                if let Some((marker, stores)) = build(true) {
                    // The inline construction never reads the marker. A copy
                    // can have a shared source, which must stay live.
                    if private(base) && !(marker..pc).any(mixed) {
                        match f.blocks[marker].operation {
                            V { opcode: 0, .. } => { result.markers.insert(marker); }
                            // The copy itself has no other reader. Its source
                            // disappears too if only this copy reads the value.
                            V { opcode: 3, b: source, c: 0, .. } => {
                                result.markers.insert(marker);
                                if let Some(at) = last[source].filter(|&at| at >= start
                                    && matches!(f.blocks[at].operation, V { opcode: 0, .. })
                                    && !(at..marker).any(mixed)
                                    && holds_only_undefined(program, f, source) && !read_after(f, at, source, marker))
                                {
                                    result.markers.insert(at);
                                }
                            }
                            _ => {}
                        }
                    }
                    if join.get(pc + 1) == Some(&false) && matches!(f.blocks.get(pc + 1).map(|b| b.operation),
                        Some(V { opcode: 82, c, .. }) if c == dst) {
                        result.array_sites.insert(pc);
                        if let V { a: array, b: index, .. } = f.blocks[pc + 1].operation {
                            // The check and store stay at SEQ_SET.
                            if array != dst && index != dst && array != index
                                && private(index)
                                && analysis.kinds[index] == Kind::Primitive(6)
                                && super::verified_kind(f, index) == Some(Kind::Primitive(6))
                                && last[index].is_some_and(|at| at >= start && analysis.pure[at]
                                    && analysis.omitted[at].is_none())
                                && result.store_source(f, pc + 1, dst) != dst
                            {
                                result.indexed_stores.insert(pc + 1, (index, dst));
                                // At a join another path can still own the slot.
                                if join.get(pc + 2) == Some(&false) {
                                    result.retired.insert(pc + 2, dst);
                                }
                            }
                        }
                    }
                    if joins_list(f, &join, pc, dst) {
                        result.paged.insert(pc);
                    }
                    if let Some(place) = place { result.placed.insert(pc + 1, place); }
                    result.sites.insert(pc, stores);
                } else if let Some(place) = place.filter(|_| {
                    // The helper compares the prototypes.
                    !(base..base + (c >> 16)).contains(&dst)
                        && matches!(program.constants.get(layout), Some(Constant::RecordLayout(fields, _))
                            if fields.iter().all(|(_, tag)| *tag != 13))
                }) {
                    result.framed.insert(pc);
                    result.placed.insert(pc + 1, place);
                    if let Some((_, stores)) = build(false) {
                        result.leaves.insert(pc, Leaf { stores, prototype: Some(base), layout, kept: None });
                    }
                }
            }
            // Read the old fact before updating any destination. A target
            // of a branch or catch may have a different incoming prototype.
            let marker = match b.operation {
                V { opcode: 0, b, .. } => matches!(program.constants.get(b), Some(Constant::Undefined)),
                V { opcode: 3, b, .. } => undefined[b] && last[b].is_some_and(|at| at >= start),
                _ => false,
            };
            for r in writes(b.operation).into_iter().flatten() {
                undefined[r] = marker;
                last[r] = Some(pc);
            }
        }
        result.plan_forwards(program, f, analysis, &join);
        result
    }

    // Only combine immediately consecutive operations with no independent
    // entry, checkpoint, intervening release or scalar writeback. The array
    // and signed index are already evaluated. Keep both original PCs.
    pub(super) fn plan_emplacement(
        &mut self, f: &Function, a: &Analysis, checks: &[Option<usize>], dirty: &[Vec<usize>],
    ) {
        let mut placed = BTreeSet::new();
        for (group, &(pc, end)) in a.groups.iter().enumerate() {
            let index = self.indexed_stores.get(&end).map(|&(index, _)| index);
            if index.is_none() && !self.placed.contains_key(&end) { continue; }
            let is_site = self.sites.contains_key(&pc) || self.framed.contains(&pc);
            if end != pc + 1 || !is_site || checks.get(group+1) != Some(&None)
                || f.releases_at(end).next().is_some() || dirty[end].iter().any(|&r| Some(r) != index)
                || a.read_checks.contains_key(&end)
            {
                continue;
            }
            match f.blocks[end].operation {
                Operation::Value { opcode: 82, a: array, .. } => { self.emplaced.insert(end, array); }
                _ => { placed.insert(end); }
            }
        }
        self.placed.retain(|end, place| {
            let is_placed = placed.contains(end);
            // The store itself then releases the temporary, on the path that has one.
            if is_placed && place.retires { self.retired.insert(end + 1, place.record); }
            is_placed
        });
        self.leaves.retain(|pc, _| placed.contains(&(pc + 1)));
    }

    /// Find the loops in which the address of a replaced record stays valid.
    /// Each instruction of such a loop works on scalars, on fields of records
    /// that exist, or is one of these replacements. None of them makes another
    /// owner, uses more storage, changes a prototype or asks for a collection.
    /// So the runtime would give the same answer in each round.
    pub(super) fn keep(&mut self, program: &Program, f: &Function, a: &Analysis, loans: &Loans) {
        // The other form of a scalar record has no prototype. It takes this
        // way only in a loop that keeps the address.
        let sealed: Vec<_> = self.sites.iter().filter(|&(&pc, _)| self.placed.contains_key(&(pc + 1)) && !self.forwards_from(pc))
            .filter_map(|(&pc, stores)| match f.blocks[pc].operation {
                Operation::Value { b: layout, .. } => Some((pc, Leaf { stores: stores.clone(), prototype: None, layout, kept: None })),
                _ => None,
            }).collect();
        self.leaves.extend(sealed);
        if self.leaves.is_empty() { return; }
        let nothing = |r: usize| matches!(f.verified_tags[r], Some(4 | 5));
        let is_quiet = |pc: usize| {
            let retired = self.retired.get(&pc).copied();
            loans.covers(f, pc, retired) && (a.pure[pc] || loans.contains(pc) || self.leaves.contains_key(&pc)
                || pc > 0 && self.leaves.contains_key(&(pc - 1))
                || match f.blocks[pc].operation {
                    Operation::Branch { .. } | Operation::Jump { .. } | Operation::Poll => true,
                    Operation::Value { opcode: 0, a, .. } => nothing(a),
                    Operation::Value { opcode: 3, a, b, c: 0 } => nothing(a) && nothing(b),
                    Operation::Value { opcode: 73 | 74, c, .. } => variable_records::is_scalar(c),
                    _ => false,
                })
        };
        let loops: Vec<_> = f.blocks.iter().filter_map(|block| match block.operation {
            Operation::Jump { target } | Operation::Branch { when_false: target, .. } if target <= block.pc => Some((target, block.pc)),
            _ => None,
        }).filter(|&(start, end)| (start..=end).all(is_quiet)).collect();
        let is_literal = |leaf: &Leaf| leaf.prototype.is_none_or(|register| f.verified_tags[register] == Some(4));
        for (pc, leaf) in self.leaves.iter_mut().filter(|(_, leaf)| is_literal(leaf)) {
            debug_assert!(matches!(program.constants.get(leaf.layout), Some(Constant::RecordLayout(..))));
            leaf.kept = loops.iter().copied().filter(|&(start, end)| (start..=end).contains(pc)).max_by_key(|&(start, end)| end - start);
        }
        self.leaves.retain(|_, leaf| leaf.prototype.is_some() || leaf.kept.is_some());
    }

    pub(super) fn entry(&self, out: &mut String) {
        for pc in self.leaves.keys() { writeln!(out, "  %leaf_{pc} = alloca ptr\n  store ptr null, ptr %leaf_{pc}").unwrap(); }
    }

    /// Forget all kept addresses.
    pub(super) fn forget(&self, out: &mut String) {
        for (pc, _) in self.leaves.iter().filter(|(_, leaf)| leaf.kept.is_some()) {
            writeln!(out, "  store ptr null, ptr %leaf_{pc}").unwrap();
        }
    }

    /// Code outside of a loop forgets the addresses that the loop keeps.
    pub(super) fn leave(&self, out: &mut String, start: usize) {
        for (pc, leaf) in &self.leaves {
            if leaf.kept.is_some_and(|(first, last)| !(first..=last).contains(&start)) {
                writeln!(out, "  store ptr null, ptr %leaf_{pc}").unwrap();
            }
        }
    }

    /// The local with the address of the record in this variable, if a view
    /// with this layout can use it.
    pub(super) fn kept(&self, cell: usize, view: usize) -> Option<String> {
        self.leaves.iter().find(|(pc, leaf)| leaf.kept.is_some() && leaf.layout == view & 0xffff
            && self.placed.get(&(*pc + 1)).is_some_and(|place| place.owner == cell && place.field.is_none()))
            .map(|(pc, _)| format!("leaf_{pc}"))
    }

    /// Write a new record over the one that it replaces, if the runtime allows
    /// it. The builder ends in the general construction. `publish` writes back
    /// the native locals that other code still reads from the frame.
    pub(super) fn place_fields(&self, out: &mut String, pc: usize, publish: impl FnOnce(&mut String, &dyn Fn(usize) -> bool)) {
        let (Some(leaf), Some(place)) = (self.leaves.get(&pc), self.placed.get(&(pc + 1))) else { return };
        if leaf.kept.is_some() {
            writeln!(out, "  %leaf_held_{pc} = load ptr, ptr %leaf_{pc}
  %leaf_known_{pc} = icmp ne ptr %leaf_held_{pc}, null
  br i1 %leaf_known_{pc}, label %renew_{pc}, label %ask_{pc}
ask_{pc}:").unwrap();
        }
        writeln!(out, "  %leaf_new_{pc} = call ptr @uvm_aot_place_fields(ptr %ctx, i32 {}, i32 {}, i32 {}, i32 {}, i32 {})
  store ptr %leaf_new_{pc}, ptr %leaf_{pc}
  %leaf_placed_{pc} = icmp ne ptr %leaf_new_{pc}, null
  br i1 %leaf_placed_{pc}, label %renew_{pc}, label %build_{pc}, !prof !3
renew_{pc}:
  %object_leaf_{pc} = load ptr, ptr %leaf_{pc}", place.record, leaf.layout, operand(leaf.prototype), place.owner,
            operand(place.field)).unwrap();
        init_fields(out, &format!("leaf_{pc}"), &leaf.stores);
        publish(out, &|r| leaf.stores.iter().any(|store| store.register == r && store.temporary));
        writeln!(out, "  %leaf_count_{pc} = load i32, ptr %pending
  %leaf_counted_{pc} = add i32 %leaf_count_{pc}, 1
  store i32 %leaf_counted_{pc}, ptr %pending
  br label %pc_{}
build_{pc}:", pc + 1).unwrap();
        self.forget(out);
    }

    /// Construct a record from the frame in its place, if the helper finds one to replace there.
    pub(super) fn place_record(&self, out: &mut String, pc: usize, inputs: (usize, usize), next: &str) {
        if self.leaves.contains_key(&pc) { return; }
        let Some(Place { record, owner, field, .. }) = self.placed.get(&(pc + 1)).filter(|_| self.framed.contains(&pc)) else {
            return;
        };
        let field = operand(*field);
        let (layout, inputs) = inputs;
        writeln!(out, "  %renewed_{pc} = call i32 @uvm_aot_place_record(ptr %ctx, i32 {record}, i32 {layout}, i32 {inputs}, i32 {owner}, i32 {field})
  %placed_{pc} = icmp ne i32 %renewed_{pc}, 0
  br i1 %placed_{pc}, label %{next}, label %construct_{pc}, !prof !3
construct_{pc}:").unwrap();
    }

    /// The construction replaces the release of its own dead destination.
    fn takes_release(&self, f: &Function, pc: usize) -> Option<usize> {
        if !self.sites.contains_key(&pc) || self.emplaced.contains_key(&(pc + 1)) { return None; }
        let Operation::Value { opcode: 72, a: dst, .. } = f.blocks[pc].operation else { return None };
        is_released(f, pc, dst).then_some(dst)
    }

    /// Skip a store that the construction before it has done. Returns where the store itself continues.
    pub(super) fn skip_placed(&self, out: &mut String, pc: usize, next: String) -> String {
        let Some(place) = self.placed.get(&pc) else { return next };
        let site = pc - 1;
        if self.leaves.contains_key(&site) {
            writeln!(out, "  %leaf_done_{site} = load ptr, ptr %leaf_{site}\n  %placed_{site} = icmp ne ptr %leaf_done_{site}, null").unwrap();
        }
        if !place.retires {
            writeln!(out, "  br i1 %placed_{site}, label %{next}, label %fallback_store_{pc}\nfallback_store_{pc}:").unwrap();
            return next;
        }
        writeln!(out, "  br i1 %placed_{site}, label %{next}, label %fallback_store_{pc}
stored_{pc}:
  ; silicts-internal
  call void @uvm_aot_release(ptr %ctx, i32 {}, i32 1)
  br label %{next}
fallback_store_{pc}:", place.record).unwrap();
        format!("stored_{pc}")
    }

    pub(super) fn emplaced(&self, pc: usize) -> bool {
        self.emplaced.contains_key(&pc)
    }

    pub(super) fn store_source(&self, f: &Function, pc: usize, r: usize) -> usize {
        if pc > 0 && self.array_sites.contains(&(pc - 1)) && f.releases_at(pc + 1).any(|row| {
            r.checked_sub(row.first as usize).is_some_and(|bit| bit < 32 && row.dead & (1 << bit) != 0)
        }) {
            r | uvm_runtime::aot::ARRAY_MOVE_SOURCE as usize
        } else { r }
    }

    pub(super) fn indexed_store(&self, pc: usize) -> Option<(usize, usize)> {
        self.indexed_stores.get(&pc).copied()
    }

    pub(super) fn releases(&self, out: &mut String, f: &Function, pc: usize, loans: &Loans) {
        let owners = [self.retired.get(&pc).copied(), self.takes_release(f, pc)];
        for row in f.releases_at(pc) {
            let moved = owners.into_iter().flatten().filter_map(|owner| owner.checked_sub(row.first as usize))
                .filter_map(|bit| 1u32.checked_shl(bit as u32)).fold(0, |mask, bit| mask | bit);
            loans.release(out, pc, row.first as usize, row.dead & !moved);
        }
    }

    pub(super) fn temporary(&self, pc: usize, register: usize) -> bool {
        self.sites
            .get(&pc)
            .is_some_and(|fields| fields.iter().any(|s| s.register == register && s.temporary))
    }

    pub(super) fn emit(
        &self,
        out: &mut String,
        f: &Function,
        pc: usize,
        dst: usize,
        layout: usize,
        next: &str,
        skip_group: impl Fn(&mut String, usize, usize),
    ) -> bool {
        if self.markers.contains(&pc) {
            // The load or copy still occupies its PC and instruction charge.
            writeln!(out, "  br label %{next}").unwrap();
            return true;
        }
        let Some(fields) = self.sites.get(&pc) else {
            return false;
        };
        // place_fields() has already asked for that address.
        let place = self.placed.get(&(pc + 1)).filter(|_| !self.leaves.contains_key(&pc));
        let is_direct = place.is_some() || self.emplaced.contains_key(&(pc + 1));
        if let Some(Place { owner, field, .. }) = place {
            let field = operand(*field);
            writeln!(out, "  %direct_{pc} = call ptr @uvm_aot_place_scalar(ptr %ctx, i32 {dst}, i32 {layout}, i32 {owner}, i32 {field})
  %placed_{pc} = icmp ne ptr %direct_{pc}, null
  br i1 %placed_{pc}, label %placed_ok_{pc}, label %reserve_{pc}, !prof !3
placed_ok_{pc}:
  br label %init_{pc}
reserve_{pc}:").unwrap();
        }
        if let Some(array) = self.emplaced.get(&(pc + 1)) {
            let (index, _) = self.indexed_stores[&(pc + 1)];
            if let Some(run) = self.runs.get(&pc) {
                run.emit(out, pc, fields, dst, layout, *array, index, skip_group);
            }
            writeln!(out, "  %at_{pc} = load i32, ptr %r{index}
  %direct_{pc} = call ptr @uvm_aot_try_emplace_scalar(ptr %ctx, i32 {dst}, i32 {layout}, i32 {array}, i32 %at_{pc})
  %placed_{pc} = icmp ne ptr %direct_{pc}, null
  br i1 %placed_{pc}, label %placed_ok_{pc}, label %reserve_{pc}
placed_ok_{pc}:
  br label %init_{pc}
reserve_{pc}:").unwrap();
        }
        let allocated = if is_direct { "fallback" } else { "object" };
        let dst = dst
            | if self.paged.contains(&pc) { uvm_runtime::aot::ARRAY_CONSTRUCTION as usize } else { 0 }
            | if self.takes_release(f, pc).is_some() { uvm_runtime::aot::RETIRED_DESTINATION as usize } else { 0 };
        writeln!(
            out,
            "  %{allocated}_{pc} = call ptr @uvm_aot_alloc_scalar(ptr %ctx, i32 {dst}, i32 {layout})
  %allocated_{pc} = icmp ne ptr %{allocated}_{pc}, null
  br i1 %allocated_{pc}, label %init_{pc}, label %alloc_failed_{pc}, !prof !3
alloc_failed_{pc}:
  store i32 {TRAP}, ptr %exit_status
  br label %exit
init_{pc}:"
        )
        .unwrap();
        if is_direct {
            writeln!(out, "  %object_{pc} = phi ptr [ %direct_{pc}, %placed_ok_{pc} ], [ %fallback_{pc}, %reserve_{pc} ]").unwrap();
        }
        init_fields(out, &pc.to_string(), fields);
        writeln!(out, "  br label %{next}").unwrap();
        true
    }
}

/// The register or field operand of a helper that takes `u32::MAX` for none.
fn operand(value: Option<usize>) -> String { value.map_or("-1".into(), |value| value.to_string()) }

/// Write the fields of the record at `%object_{site}`. The address has a single
/// owner until the next boundary. No calls, re-entry or trapping operations
/// are allowed in the stores.
fn init_fields(out: &mut String, site: &str, fields: &[Store]) {
    for &Store {
        offset,
        register: r,
        kind,
        temporary,
    } in fields
    {
        let native = kind.llvm();
        let id = format!("{site}_{r}");
        writeln!(out, "  %init_src_{id} = load {native}, ptr %r{r}").unwrap();
        let (ty, value) = match kind {
            Kind::Bool => {
                writeln!(out, "  %init_bit_{id} = zext i1 %init_src_{id} to i8").unwrap();
                ("i8", format!("%init_bit_{id}"))
            }
            Kind::UInt32 => {
                writeln!(
                    out,
                    "  %init_num_{id} = uitofp i32 %init_src_{id} to double"
                )
                .unwrap();
                ("double", format!("%init_num_{id}"))
            }
            _ => (native, format!("%init_src_{id}")),
        };
        let align = match ty {
            "i8" => 1,
            "i16" => 2,
            _ => 4,
        };
        writeln!(
            out,
            "  %init_ptr_{id} = getelementptr i8, ptr %object_{site}, i32 {offset}
  store {ty} {value}, ptr %init_ptr_{id}, align {align}, !noalias !2"
        )
        .unwrap();
        if temporary {
            writeln!(out, "  store i1 false, ptr %dirty_{r}").unwrap();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::Block;
    use Operation::{Branch, Return, Value};

    #[test]
    fn scalar_constructor_marker_needs_an_unbroken_undefined_copy() {
        let undefined = Value { opcode: 0, a: 2, b: 0, c: 0 };
        let null = Value { opcode: 0, a: 2, b: 1, c: 0 };
        let unknown = Value { opcode: 3, a: 2, b: 1, c: 0 };
        let copy = Value { opcode: 3, a: 3, b: 2, c: 0 };
        let build = |mut ops: Vec<Operation>, tail: &[Operation]| {
            ops.extend([
                Value { opcode: 0, a: 4, b: 2, c: 0 },
                Value { opcode: 72, a: 5, b: 3, c: (2 << 16) | 3 },
            ]);
            ops.extend_from_slice(tail);
            let function = Function {
                name: "marker".into(), registers: 9, arity: 2, captures: 0,
                verified_tags: vec![Some(2), None, None, None, Some(2), None, Some(11), None, None],
                suspensions: vec![], releases: vec![], bindings: Default::default(),
                is_async: false, is_generator: false, receives_this: false,
                rest_index: None, handlers: vec![],
                blocks: ops.into_iter().enumerate()
                    .map(|(pc, operation)| Block { pc, operation, catch: None }).collect(),
            };
            Program {
                abi_version: uvm_runtime::aot::TYPED_ABI_VERSION,
                fingerprint: 0,
                constants: vec![
                    Constant::Undefined, Constant::Null, Constant::Bool(true),
                    Constant::RecordLayout(vec![("flag".into(), 12)], 0),
                    Constant::Primitive { kind: 6, bits: 0 },
                ],
                functions: vec![function],
            }
        };
        let emitted = |ops, tail: &[Operation]| crate::emit_fixed_llvm(&build(ops, tail), "xtensa-esp-elf").unwrap();
        let end = Return { register: 5 };
        let native = |ops| emitted(ops, &[end]).contains("call ptr @uvm_aot_alloc_scalar(");
        assert!(native(vec![undefined, copy]));
        assert!(native(vec![undefined, copy, null])); // the copied value survives
        // Nothing reads the marker. A shared source still needs its load.
        let managed = |ops, tail: &[Operation]| {
            let ir = emitted(ops, tail);
            (ir.matches("call i32 @uvm_aot_const(ptr %ctx, i32 2,").count(), ir.matches("call i32 @uvm_aot_move(ptr %ctx, i32 3,").count())
        };
        let first = || vec![undefined, copy];
        let result = Return { register: 2 };
        let branch = Branch { register: 0, when_false: 6 };
        assert_eq!(managed(first(), &[end]), (0, 0));
        assert_eq!(managed(first(), &[result]), (1, 0));
        // A new undefined in the same register does not need the first one,
        // unless a path avoids it. An older null must not stay there. The
        // return names an undefined that is loaded right before it.
        assert_eq!(managed(first(), &[undefined, result]), (0, 0));
        assert_eq!(managed(first(), &[branch, undefined, result]), (2, 0));
        assert_eq!(managed(vec![null, undefined, copy], &[end]), (2, 0));
        assert_eq!(managed(vec![undefined, copy, null], &[end]), (2, 0));
        // Strict code after an unproven read still needs the window.
        let read = Value { opcode: 81, a: 7, b: 1, c: 6 };
        let skipped = |ops: Vec<Operation>| {
            let at = ops.iter().position(|op| *op == read);
            let program = build(ops, &[end]);
            let f = &program.functions[0];
            let mut analysis = Analysis::with_kernels(&program, f, &[]).unwrap();
            if let Some(at) = at { analysis.buffer_reads[at] = true; }
            let result = Constructors::analyze(&program, f, &analysis);
            assert_eq!(result.sites.len(), 1);
            result.markers.into_iter().collect::<Vec<_>>()
        };
        let direct = Value { opcode: 0, a: 3, b: 0, c: 0 };
        assert_eq!(skipped(vec![undefined, copy]), [0, 1]);
        assert_eq!(skipped(vec![read, undefined, copy]), [1, 2]);
        assert_eq!(skipped(vec![undefined, read, copy]), [2]);
        assert!(skipped(vec![undefined, copy, read]).is_empty());
        assert_eq!(skipped(vec![read, direct]), [1]);
        assert!(skipped(vec![direct, read]).is_empty());
        assert!(!native(vec![null, copy]));
        assert!(!native(vec![undefined, unknown, copy]));
        assert!(!native(vec![undefined, copy, Value { opcode: 3, a: 3, b: 1, c: 0 }]));
        assert!(!native(vec![null, Branch { register: 0, when_false: 3 }, undefined, copy]));
        assert!(!native(vec![null, copy, Branch { register: 0, when_false: 5 }, undefined, copy]));
    }
}
