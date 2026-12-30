// SilicTS records behind captured variables. Project license not selected.
//! A captured variable owns the record that it holds. Code that only reads or
//! writes scalar fields of that record right after the CELL_GET needs no owner
//! of its own. The register of the record then stays empty, and its accesses
//! use the address that the variable gives.
//!
//! The address ends before anything can change the variable or the form of the
//! record. `ends` lists all that may stand between the CELL_GET and the last
//! access. Every use of the register has to lie on that straight way. If the
//! runtime gives no address, the CELL_GET runs as usual and the register owns
//! the record. `%lent_N` tells the releases which of both happened.
use super::{construct::Constructors, refs::Staged, views::{self, Views}, Analysis, Function, Operation};
use crate::values::{reads, successors, writes};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

#[derive(Default)]
pub(super) struct Loans {
    /// CELL_GET -> the register of the record and that of the variable.
    sites: BTreeMap<usize, (usize, usize)>,
    /// Registers that can still own an earlier record at one of these CELL_GETs.
    carried: BTreeSet<usize>,
}

fn releases(f: &Function, pc: usize) -> impl Iterator<Item = usize> + '_ {
    f.releases_at(pc).flat_map(|row| (0..32).filter(move |bit| row.dead & (1 << bit) != 0).map(move |bit| row.first as usize + bit))
}

/// Whether the instruction can store in a variable that holds references,
/// run application code or change the form of a record.
fn ends(a: &Analysis, operation: Operation, pc: usize) -> bool {
    !(a.pure[pc] || match operation {
        Operation::Value { opcode: 0 | 38, .. } | Operation::Value { opcode: 3, c: 0, .. } | Operation::Branch { .. } => true,
        Operation::Value { opcode: 73 | 74, c, .. } => is_scalar(c),
        _ => false,
    })
}

/// Whether the operand of a field access names a scalar kind.
pub(super) fn is_scalar(operand: usize) -> bool { (1..=12).contains(&((operand >> 16) as u8)) }

/// How many reads of the record lie on the straight way behind its CELL_GET.
/// Each of them has to be the receiver of a scalar access.
fn covered(f: &Function, a: &Analysis, join: &[bool], site: usize, record: usize, cell: usize) -> usize {
    let mut count = 0;
    for next in &f.blocks[site + 1..] {
        if join[next.pc] || a.resumes.contains(&next.pc) || releases(f, next.pc).any(|r| r == cell) { break; }
        let mut own = 0;
        reads(next.operation, |r| own += usize::from(r == record));
        if own > 1 || own == 1 && views::receiver(f, a, next.pc) != Some(record) { break; }
        count += own;
        let written = writes(next.operation);
        if ends(a, next.operation, next.pc) || written.contains(&Some(cell)) || written.contains(&Some(record)) { break; }
    }
    count
}

/// Whether a way leads from one of the sites to one of them without a release
/// of the register.
fn carries(f: &Function, record: usize, sites: &[(usize, usize)]) -> bool {
    let mut seen = vec![false; f.blocks.len()];
    let mut work: Vec<_> = sites.iter().map(|&(pc, _)| pc + 1).collect();
    while let Some(pc) = work.pop() {
        if pc >= f.blocks.len() || std::mem::replace(&mut seen[pc], true) || releases(f, pc).any(|r| r == record) { continue; }
        if sites.iter().any(|&(site, _)| site == pc) { return true; }
        if let Some(catch) = &f.blocks[pc].catch { work.push(catch.block); }
        successors(f, pc, |next| work.push(next));
    }
    false
}

impl Loans {
    /// Each CELL_GET whose record only the accesses behind it use. All values
    /// of a register have to be such records, or none of them is lent.
    pub(super) fn candidates(f: &Function, a: &Analysis, staged: &Staged) -> Self {
        if cfg!(feature = "ownership-elision") || f.verified_tags.is_empty() { return Self::default(); }
        let mut uses = vec![0usize; f.registers];
        let mut others = vec![false; f.registers];
        let mut found: BTreeMap<usize, Vec<(usize, usize)>> = BTreeMap::new();
        for block in &f.blocks {
            reads(block.operation, |r| uses[r] += 1);
            if let Some(catch) = &block.catch { others[catch.register] = true; }
            match block.operation {
                Operation::Value { opcode: 38, a: record, b: cell, .. } if !a.pure[block.pc] && record != cell
                    && staged.load(block.pc).is_none() => found.entry(record).or_default().push((block.pc, cell)),
                operation => for r in writes(operation).into_iter().flatten() { others[r] = true; }
            }
        }
        let join = crate::bindings::jump_targets(f);
        found.retain(|&record, sites| record >= f.arity && !others[record] && uses[record] > 0
            && !a.kinds[record].native() && f.verified_tags[record] != Some(3)
            && sites.iter().map(|&(pc, cell)| covered(f, a, &join, pc, record, cell)).sum::<usize>() == uses[record]);
        Self {
            carried: found.iter().filter(|(&record, sites)| carries(f, record, sites)).map(|(&record, _)| record).collect(),
            sites: found.into_iter().flat_map(|(record, sites)| sites.into_iter().map(move |(pc, cell)| (pc, (record, cell)))).collect(),
        }
    }

    pub(super) fn is_empty(&self) -> bool { self.sites.is_empty() }

    /// The registers that get the view of their record from the CELL_GET.
    pub(super) fn opens(&self) -> impl Iterator<Item = (usize, usize)> + '_ { self.sites.iter().map(|(&pc, &(record, _))| (pc, record)) }

    /// Keep the loans whose accesses all use that one view. False if some do not.
    pub(super) fn settle(&mut self, f: &Function, views: &Views) -> bool {
        let count = self.sites.len();
        let mut failed: Vec<_> = self.sites.iter().filter(|(&pc, _)| views.opens(pc).is_none()).map(|(_, &(record, _))| record).collect();
        for block in &f.blocks { reads(block.operation, |r| if self.lends(r) && !views.supplied(block.pc, r) { failed.push(r); }); }
        self.sites.retain(|_, (record, _)| !failed.contains(record));
        self.sites.len() == count
    }

    pub(super) fn contains(&self, pc: usize) -> bool { self.sites.contains_key(&pc) }

    fn lends(&self, register: usize) -> bool { self.sites.values().any(|&(record, _)| record == register) }

    /// Whether the instruction releases nothing but such registers and `other`.
    pub(super) fn covers(&self, f: &Function, pc: usize, other: Option<usize>) -> bool {
        releases(f, pc).all(|r| self.lends(r) || Some(r) == other)
    }

    pub(super) fn entry(&self, out: &mut String) {
        for record in self.sites.values().map(|&(record, _)| record).collect::<BTreeSet<_>>() {
            writeln!(out, "  %lent_{record} = alloca i1\n  store i1 false, ptr %lent_{record}").unwrap();
            if self.carried.contains(&record) { writeln!(out, "  %owned_{record} = alloca i1\n  store i1 false, ptr %owned_{record}").unwrap(); }
        }
    }

    /// Ask the variable for the fields. The builder ends in the general form.
    pub(super) fn emit(&self, out: &mut String, pc: usize, views: &Views, constructors: &Constructors, next: &str) {
        let (Some(&(record, cell)), Some(layout)) = (self.sites.get(&pc), views.opens(pc)) else { return };
        // The register gives up the record of the CELL_GET before.
        if self.carried.contains(&record) {
            writeln!(out, "  %cell_held_{pc} = load i1, ptr %owned_{record}
  br i1 %cell_held_{pc}, label %cell_drop_{pc}, label %cell_free_{pc}
cell_drop_{pc}:
  call void @uvm_aot_release(ptr %ctx, i32 {record}, i32 1)
  store i1 false, ptr %owned_{record}
  br label %cell_free_{pc}
cell_free_{pc}:").unwrap();
        }
        // The place of a new record can already have the address.
        if let Some(place) = constructors.kept(cell, layout) {
            writeln!(out, "  %cell_kept_{pc} = load ptr, ptr %{place}
  store ptr %cell_kept_{pc}, ptr %view_{record}
  store i1 true, ptr %lent_{record}
  %cell_known_{pc} = icmp ne ptr %cell_kept_{pc}, null
  br i1 %cell_known_{pc}, label %{next}, label %cell_ask_{pc}
cell_ask_{pc}:").unwrap();
        }
        writeln!(out, "  %cell_view_{pc} = call ptr @uvm_aot_cell_view(ptr %ctx, i32 {cell}, i32 {layout})
  store ptr %cell_view_{pc}, ptr %view_{record}
  %cell_lent_{pc} = icmp ne ptr %cell_view_{pc}, null
  store i1 %cell_lent_{pc}, ptr %lent_{record}
  br i1 %cell_lent_{pc}, label %{next}, label %cell_own_{pc}, !prof !3
cell_own_{pc}:").unwrap();
        if self.carried.contains(&record) { writeln!(out, "  store i1 true, ptr %owned_{record}").unwrap(); }
        constructors.forget(out);
    }

    /// The releases at `pc` of the registers in `mask`, which starts at `first`.
    pub(super) fn release(&self, out: &mut String, pc: usize, first: usize, mask: u32) {
        let lent = (0..32).filter(|bit| mask & (1 << bit) != 0 && self.lends(first + bit)).fold(0, |lent, bit| lent | 1 << bit);
        if mask & !lent != 0 { writeln!(out, "  call void @uvm_aot_release(ptr %ctx, i32 {first}, i32 {})", mask & !lent).unwrap(); }
        for register in (0..32).filter(|bit| lent & (1 << bit) != 0).map(|bit| first + bit) {
            writeln!(out, "  %released_{pc}_{register} = load i1, ptr %lent_{register}
  br i1 %released_{pc}_{register}, label %kept_{pc}_{register}, label %own_{pc}_{register}, !prof !3
own_{pc}_{register}:
  call void @uvm_aot_release(ptr %ctx, i32 {register}, i32 1)
  br label %kept_{pc}_{register}
kept_{pc}_{register}:").unwrap();
        }
    }
}
