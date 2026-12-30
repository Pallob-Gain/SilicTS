// SilicTS checked record views. Project license not selected.
//! One layout check gives native code the body of a sealed scalar record.
//! Further fields of that record load and store at compile-time offsets.
//!
//! The receiver's own frame slot owns a reference. A sealed body never
//! moves and its layout never changes. An address is therefore valid until
//! that slot is replaced, released or handed to another owner, and field
//! values are always read from memory again. The expected layout is only a
//! hint. A null view sends every access through its checked helper, with the
//! original PC, trap and charge.
//!
//! An ordinary object can keep its fields in the same packed form. A write of
//! an undeclared property through any alias replaces that body. A receiver
//! whose layout is also built with a prototype therefore uses an open view,
//! which ends at every operation that is not known to leave all objects in
//! their present form.
//!
//! The references of such an object follow its scalar words. A text field is
//! copied from there to its register without a look for the field.
use super::{borrows::{objects, Borrows}, field_kind, keeps, refs::Staged, spills, string_writes, verified_kind, Analysis, Constant, Function, Kind, NativeUses, Operation, Program};
use crate::values::{reads, successors, writes};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt::Write;
use uvm_runtime::aot::{FixedLayout, RECORD_VIEW_OPEN, RECORD_VIEW_ROOTS};
use uvm_runtime::kernel::layout::Layout10;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Held {
    /// The local pointer is stale or null. Always ask the runtime.
    No,
    /// Every path asked for this very view after the last replacement.
    Yes,
    /// The pointer is null on the paths which have not asked yet.
    Maybe,
}

#[derive(Clone, Copy, Debug)]
struct Access {
    receiver: usize,
    /// The local that holds the pointer. See `Split`.
    view: usize,
    value: usize,
    kind: u8,
    store: bool,
    offset: u16,
    /// Layout constant, then the number of leading fields to compare.
    layout: usize,
    held: Held,
    /// A managed consumer can still read this result from the frame.
    publish: bool,
    /// A later checked store may have to box this native-only result.
    dirty: bool,
}

#[derive(Default)]
pub(super) struct Views {
    sites: BTreeMap<usize, Access>,
    split: Split,
    /// Each split view has its own layout and therefore its own text base.
    texts: BTreeSet<usize>,
    resets: BTreeMap<usize, Vec<usize>>,
    /// The layout to ask for at an element read.
    opens: BTreeMap<usize, usize>,
}

/// Facts owned by the emitter.
pub(super) struct Context<'a> {
    /// Loop leases and constructor forwarding keep their own accesses.
    pub taken: &'a dyn Fn(usize) -> bool,
    /// The frame copy is loaded again after a suspension.
    pub restored: &'a dyn Fn(usize) -> bool,
    /// Another lowering can step over the labels which clear a pointer.
    pub fused: bool,
    pub layout: Option<Layout10>,
    /// The native text operations are linked.
    pub texts: bool,
    /// Reads of a list or variable which can return the view of the record
    /// they store, and the register that receives it.
    pub opens: BTreeMap<usize, usize>,
    /// Loads which leave their register alone while it has the same record.
    pub staged: &'a Staged,
}

/// The kind of a field that holds a reference.
const REFERENCE: usize = 13;

fn access(f: &Function, a: &Analysis, pc: usize) -> Option<(usize, usize, usize, bool)> {
    let Operation::Value { opcode: opcode @ (73 | 74), a: value, b: receiver, c } = f.blocks.get(pc)?.operation else {
        return None;
    };
    if !(1..=12).contains(&((c >> 16) as u8)) || value == receiver { return None; }
    let (kind, field) = (a.kinds[value], field_kind(c));
    let same = kind == field || opcode == 74 && kind == Kind::UInt32 && field == Kind::Number;
    same.then_some((value, receiver, c, opcode == 74))
}

/// The read of a field that can hold a text. The type of most fields is not
/// proven, so the tag of the value decides.
fn text_access(f: &Function, objects: &BTreeSet<usize>, pc: usize) -> Option<Site> {
    let Operation::Value { opcode: 73, a: value, b: receiver, c } = f.blocks[pc].operation else { return None };
    (c >> 16 & 255 == REFERENCE && value != receiver && matches!(f.verified_tags[value], None | Some(3))
        && !objects.contains(&value)).then_some((value, receiver, c, false))
}

/// The record of a scalar field access that a view can serve.
pub(super) fn receiver(f: &Function, a: &Analysis, pc: usize) -> Option<usize> { access(f, a, pc).map(|(_, receiver, ..)| receiver) }

/// Stores which may consume the native local. Its producers must keep one.
/// `Views::plan` decides which of them really do.
pub(super) fn store_sites(f: &Function, a: &Analysis) -> Vec<bool> {
    (0..f.blocks.len()).map(|pc| access(f, a, pc).is_some_and(|(.., store)| store)).collect()
}

type Slots = [u64; 4];
fn has(slots: &Slots, r: usize) -> bool { slots[r / 64] & (1 << (r % 64)) != 0 }
fn add(slots: &mut Slots, r: usize) { slots[r / 64] |= 1 << (r % 64); }
fn remove(slots: &mut Slots, r: usize) { slots[r / 64] &= !(1 << (r % 64)); }

/// `any` holds on some path to this PC, `all` on every path.
#[derive(Clone, Copy, PartialEq, Eq, Default)]
struct State {
    any: Slots,
    all: Slots,
}

impl State {
    fn kill(&mut self, r: usize) {
        remove(&mut self.any, r);
        remove(&mut self.all, r);
    }
    fn held(&self, r: usize) -> Held {
        match (has(&self.any, r), has(&self.all, r)) {
            (false, _) => Held::No,
            (true, true) => Held::Yes,
            (true, false) => Held::Maybe,
        }
    }
}

/// Operations which neither run application code nor add, remove or redefine
/// a property of an object that already exists.
pub(super) fn keeps_bodies(p: &Program, operation: Operation) -> bool {
    match operation {
        Operation::Value { opcode: 55, b: selector, .. } => matches!(selector,
            1 | 3 | 5..=7 | 12..=14 | 32..=44 | 64..=79 | 96..=115 | 160..=172 | 211 | 218 | 225 | 236 | 237),
        Operation::Value { opcode, .. } => matches!(opcode,
            0..=13 | 17 | 30..=32 | 37..=39 | 54 | 60 | 67..=70 | 72..=74 | 81..=86),
        Operation::Call { .. } => keeps::call(p, operation).bodies,
        _ => true,
    }
}

/// Registers whose slot can stop owning its record at this instruction.
/// Field accesses, plain copies and tests only borrow the slot. A staged load clears
/// the pointer itself, if it does replace the record.
fn kills(p: &Program, f: &Function, a: &Analysis, staged: &Staged, open: &BTreeMap<usize, Form>, pc: usize, mut visit: impl FnMut(usize)) {
    for row in f.releases_at(pc) {
        let mut bits = row.dead;
        while bits != 0 {
            visit(usize::from(row.first) + bits.trailing_zeros() as usize);
            bits &= bits - 1;
        }
    }
    let operation = f.blocks[pc].operation;
    let borrows = a.pure[pc] || matches!(operation,
        Operation::Value { opcode: 73 | 74, .. } | Operation::Value { opcode: 3, c: 0, .. }
        | Operation::Value { opcode: 9..=12 | 68 | 85, .. } | Operation::Value { opcode: 55, b: 32 | 218, .. });
    if !borrows { reads(operation, &mut visit); }
    if staged.load(pc).is_none() {
        for r in writes(operation).into_iter().flatten() { visit(r); }
    }
    if let Some(catch) = f.blocks[pc].catch { visit(catch.register); }
    if !open.is_empty() && !a.pure[pc] && !keeps_bodies(p, operation) { open.keys().copied().for_each(visit); }
}

/// The pointers of one register. Code that reads a field of every class and
/// then, behind a test, those of one class expects different layouts of one
/// record. Each expectation then has a pointer of its own. The first one has
/// the number of the register, and the others follow the registers. All of
/// them end together, because one slot owns the record.
#[derive(Default)]
struct Split {
    registers: usize,
    /// The register of each further pointer.
    owners: Vec<usize>,
    /// The pointer of an access, if that is not the first one.
    views: BTreeMap<usize, usize>,
    used: Vec<usize>,
}

impl Split {
    fn view(&self, pc: usize, receiver: usize) -> usize { self.views.get(&pc).copied().unwrap_or(receiver) }

    fn each(&self, register: usize, mut visit: impl FnMut(usize)) {
        if register < self.registers { visit(register); }
        for (i, _) in self.owners.iter().enumerate().filter(|(_, &owner)| owner == register) { visit(self.registers + i); }
    }

    /// Another pointer for the record in `register`, while the set of all
    /// pointers has room.
    fn add(&mut self, register: usize) -> Option<usize> {
        let view = self.registers + self.owners.len();
        (view < 256).then(|| { self.owners.push(register); view })
    }
}

/// Which records the views of a register admit. The choice is only a hint for
/// the accesses. The runtime checks each record.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Form {
    /// Ordinary objects. The proof can name their layout.
    Open(Option<usize>),
    /// Code behind a class test. Its accesses choose the layout, so the arms
    /// of one test can expect records of different forms.
    Either,
}

/// Registers whose record can be an ordinary object. Each view of them ends
/// where an object can change its form.
fn open_receivers(p: &Program, f: &Function, sites: &BTreeMap<usize, Site>) -> BTreeMap<usize, Form> {
    let open = &f.bindings.open_layouts;
    if open.is_empty() { return BTreeMap::new(); }
    let mut accesses: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for (&pc, &(_, receiver, ..)) in sites { accesses.entry(receiver).or_default().push(pc); }
    accesses.into_iter().filter_map(|(receiver, members)| {
        if let Some(&Some(layout)) = f.bindings.record_layouts.get(receiver) {
            return open.contains(&layout).then_some((receiver, Form::Open(Some(layout))));
        }
        // An unknown record, such as the result of an await, keeps the longer
        // view if a sealed one can match. An open view admits both forms.
        if witness(p, sites, &members, 0, |id, fields| scalar_only(fields) && !open.contains(&id)).is_some() { return None; }
        let ordinary = |members: &[usize]| witness(p, sites, members, 0, |id, _| open.contains(&id)).is_some();
        if ordinary(&members) { return Some((receiver, Form::Open(None))); }
        members.iter().any(|&pc| ordinary(&[pc])).then_some((receiver, Form::Either))
    }).collect()
}

fn text(site: &Site) -> bool {
    site.2 >> 16 & 255 == REFERENCE
}

fn scalar_only(fields: &[(String, u8)]) -> bool {
    fields.iter().all(|(_, kind)| (1..=12).contains(kind))
}

impl Views {
    pub(super) fn plan(p: &Program, f: &Function, a: &Analysis, context: Context<'_>) -> Self {
        // A D7 loan does not own its record. Its audit must also observe
        // each checked read in the runtime.
        if cfg!(feature = "ownership-elision") || f.registers > 256 || f.verified_tags.is_empty() {
            return Self::default();
        }
        // A store without a view (for example into a record which also has a
        // string) reads its value from the frame, like any other helper. Its
        // producers must publish. Every round removes a store or ends.
        let mut stores = store_sites(f, a);
        loop {
            let Some(result) = Self::attempt(p, f, a, &context, &stores) else { return Self::default() };
            let mut settled = true;
            for (pc, store) in stores.iter_mut().enumerate() {
                if *store && !result.sites.contains_key(&pc) && !(context.taken)(pc) {
                    *store = false;
                    settled = false;
                }
            }
            if settled { return result; }
        }
    }

    /// `stores` read the native local. Every other effect reads the frame.
    fn attempt(p: &Program, f: &Function, a: &Analysis, context: &Context<'_>, stores: &[bool]) -> Option<Self> {
        let mut result = Self::default();
        let n = f.blocks.len();
        let managed: Vec<_> = (0..n).map(|pc| !stores[pc] && (!a.pure[pc] || matches!(f.blocks[pc].operation,
            Operation::Call { .. } | Operation::Value { opcode: 70, .. }))).collect();
        let mut sites = BTreeMap::new();
        let objects = objects(f);
        for pc in 0..n {
            let site = access(f, a, pc).or_else(|| text_access(f, &objects, pc).filter(|_| context.texts && context.layout.is_some()));
            if let Some(site) = site.filter(|_| !(context.taken)(pc)) { sites.insert(pc, site); }
        }
        if sites.is_empty() { return None; }
        let (managed, boxed) = (NativeUses::new(f, &managed)?, NativeUses::new(f, stores)?);
        let publish = |pc: usize, value: usize| managed.needs(pc + 1, value) || a.suspends && (context.restored)(value);
        sites.retain(|&pc, site| {
            let &mut (value, _, _, store) = site;
            store || value >= f.arity && (text(site) || verified_kind(f, value) == Some(a.kinds[value])
                && (!publish(pc, value) || context.layout.is_some()))
        });

        let open = open_receivers(p, f, &sites);
        let stride = context.layout.map_or(0, |layout| layout.stride as u16);
        // One layout for all accesses which can share a pointer.
        let find = |sites: &BTreeMap<usize, Site>, members: &[usize]| {
            let accesses: Vec<_> = members.iter().copied().filter(|pc| sites.contains_key(pc)).collect();
            let receiver = sites[accesses.first()?].1;
            let sealed = || witness(p, sites, &accesses, stride, |_, fields| scalar_only(fields));
            let known = match open.get(&receiver) {
                None => return sealed(),
                Some(&Form::Open(known)) => known,
                Some(Form::Either) => None,
            };
            witness(p, sites, &accesses, stride, |id, _| known.map_or(f.bindings.open_layouts.contains(&id), |own| own == id))
                .map(|(layout, offsets)| (layout | RECORD_VIEW_OPEN as usize, offsets))
                .or_else(|| sealed().filter(|_| open[&receiver] == Form::Either))
        };
        // An element read serves all accesses it reaches, or none.
        let mut opens = context.opens.clone();
        opens.retain(|pc, _| !sites.contains_key(pc));
        let mut split = Split { registers: f.registers, ..Split::default() };
        let runs = straight_runs(f);
        let (incoming, webs) = loop {
            let incoming = flow(p, f, a, context.staged, &open, &sites, &opens, &split)?;
            let webs = webs(f, context.staged, &sites, &opens, &incoming, &split)?;
            let failed: Vec<_> = webs.values().filter(|members| find(&sites, members).is_none()).collect();
            if failed.is_empty() { break (incoming, webs); }
            for members in failed {
                let groups = divide(members, &sites, &runs, &find);
                let supplied = groups.iter().position(|group| members.iter().all(|pc| !opens.contains_key(pc)
                    || group.iter().any(|site| site > pc && runs[*site] == runs[*pc])));
                if supplied.is_none() || groups.is_empty() { opens.retain(|pc, _| !members.contains(pc)); }
                let first = supplied.unwrap_or(0);
                for &pc in members {
                    let Some(&(_, receiver, ..)) = sites.get(&pc) else { continue };
                    if !groups.iter().any(|group| group.contains(&pc)) { sites.remove(&pc); }
                    else if groups[first].contains(&pc) { split.views.insert(pc, receiver); }
                }
                for group in groups.iter().enumerate().filter(|&(i, _)| i != first).map(|(_, group)| group) {
                    let view = split.add(sites[&group[0]].1);
                    for &pc in group {
                        match view { Some(view) => { split.views.insert(pc, view); } None => { sites.remove(&pc); } }
                    }
                }
            }
        };
        for (leader, members) in webs {
            let Some((layout, offsets)) = find(&sites, &members) else { continue };
            debug_assert!(members.contains(&leader));
            for &pc in members.iter().filter(|pc| opens.contains_key(pc)) { result.opens.insert(pc, layout); }
            for (pc, offset) in offsets {
                let (value, receiver, c, store) = sites[&pc];
                let view = split.view(pc, receiver);
                if text(&sites[&pc]) { result.texts.insert(view); }
                let held = match incoming[pc].unwrap_or_default().held(view) {
                    Held::Maybe if context.fused => Held::No,
                    held => held,
                };
                result.sites.insert(pc, Access {
                    receiver, view, value, kind: (c >> 16) as u8, store, offset, layout, held,
                    publish: publish(pc, value),
                    dirty: !store && boxed.needs(pc + 1, value),
                });
            }
        }
        split.used = result.sites.values().map(|site| site.view).collect();
        split.used.sort_unstable();
        split.used.dedup();
        // Only a conditional view reads a pointer it may not have set. Clear
        // the pointer at a kill and wherever no path holds a view.
        let mut conditional: Vec<_> = result.sites.values().filter(|site| site.held == Held::Maybe)
            .map(|site| site.view).collect();
        conditional.sort_unstable();
        conditional.dedup();
        for &(start, end) in &a.groups {
            let mut killed = Slots::default();
            for pc in start..end { kills(p, f, a, context.staged, &open, pc, |r| split.each(r, |view| add(&mut killed, view))); }
            let state = incoming[start].unwrap_or_default();
            let row: Vec<_> = conditional.iter().copied()
                .filter(|&r| has(&killed, r) || state.held(r) == Held::No).collect();
            if !row.is_empty() { result.resets.insert(start, row); }
        }
        result.split = split;
        Some(result)
    }

    pub(super) fn entry(&self, out: &mut String) {
        for r in &self.split.used {
            writeln!(out, "  %view_{r} = alloca ptr\n  store ptr null, ptr %view_{r}").unwrap();
        }
        for r in &self.texts { writeln!(out, "  %texts_{r} = alloca ptr").unwrap(); }
    }

    /// The access at `pc` copies a text. A strip has no place for that.
    pub(super) fn text(&self, pc: usize) -> bool {
        self.sites.get(&pc).is_some_and(|site| usize::from(site.kind) == REFERENCE)
    }

    /// The layout which the element read at `pc` looks for.
    pub(super) fn opens(&self, pc: usize) -> Option<usize> {
        self.opens.get(&pc).copied()
    }

    /// The record of the direct access at `pc`.
    pub(super) fn receiver(&self, pc: usize) -> Option<usize> {
        self.sites.get(&pc).map(|site| site.receiver)
    }

    /// Whether the access at `pc` uses the pointer that such a read stored in
    /// the local of `register`, on every path.
    pub(super) fn supplied(&self, pc: usize, register: usize) -> bool {
        self.sites.get(&pc).is_some_and(|site| site.receiver == register && site.view == register && site.held == Held::Yes)
    }

    pub(super) fn reset(&self, out: &mut String, start: usize) {
        for r in self.resets.get(&start).into_iter().flatten() {
            writeln!(out, "  store ptr null, ptr %view_{r}").unwrap();
        }
    }

    /// The staged load of register `r` really runs.
    pub(super) fn replace(&self, out: &mut String, r: usize) {
        self.split.each(r, |view| if self.split.used.binary_search(&view).is_ok() {
            writeln!(out, "  store ptr null, ptr %view_{view}").unwrap();
        });
    }

    /// The fast path of a store reads the native local. If no managed
    /// consumer follows, only the checked fallback has to box the value.
    pub(super) fn input(&self, pc: usize) -> Option<usize> {
        self.sites.get(&pc).filter(|site| site.store && !site.publish).map(|site| site.value)
    }

    /// Emit the direct access and leave the builder in the checked fallback.
    pub(super) fn emit(
        &self, out: &mut String, f: &Function, a: &Analysis, pc: usize, native: Option<Layout10>, borrows: &Borrows, next: &str,
    ) {
        let Some(site) = self.sites.get(&pc) else { return };
        let Access { receiver, view, value, layout, .. } = *site;
        let open = |out: &mut String| {
            if borrows.lends(pc, receiver) {
                let slot = borrows.slot(out, pc, &format!("view_{pc}"), receiver, native.is_some_and(|native| native.pointer_bytes == 4));
                writeln!(out, "  %view_new_{pc} = call ptr @uvm_aot_slot_view(ptr %ctx, ptr {slot}, i32 {layout})").unwrap();
            } else {
                writeln!(out, "  %view_new_{pc} = call ptr @uvm_aot_record_view(ptr %ctx, i32 {receiver}, i32 {layout})").unwrap();
            }
            keep(out, &format!("view_{pc}"), view, layout as u32, &format!("%view_new_{pc}"));
        };
        match site.held {
            Held::No => open(out),
            Held::Yes => {}
            Held::Maybe => {
                writeln!(out, "  %view_old_{pc} = load ptr, ptr %view_{view}
  %view_missing_{pc} = icmp eq ptr %view_old_{pc}, null
  br i1 %view_missing_{pc}, label %view_open_{pc}, label %view_ready_{pc}
view_open_{pc}:").unwrap();
                open(out);
                writeln!(out, "  br label %view_ready_{pc}\nview_ready_{pc}:").unwrap();
            }
        }
        let from = if usize::from(site.kind) == REFERENCE { "texts" } else { "view" };
        writeln!(out, "  %view_base_{pc} = load ptr, ptr %{from}_{view}
  %view_ok_{pc} = icmp ne ptr %view_base_{pc}, null
  br i1 %view_ok_{pc}, label %view_fast_{pc}, label %view_checked_{pc}, !prof !3
view_fast_{pc}:
  %view_field_{pc} = getelementptr i8, ptr %view_base_{pc}, i32 {}", site.offset).unwrap();
        if usize::from(site.kind) == REFERENCE {
            let native = native.expect("a layout for the references");
            writeln!(out, "  %view_tag_{pc} = load i8, ptr %view_field_{pc}, align 4
  %view_is_text_{pc} = icmp eq i8 %view_tag_{pc}, {}
  br i1 %view_is_text_{pc}, label %view_copy_{pc}, label %view_checked_{pc}, !prof !3
view_copy_{pc}:", native.tag_string).unwrap();
            let mixed = f.verified_tags[value].is_none();
            let name = format!("view_text_{pc}");
            let dst = string_writes::copy_target(out, &name, (value, mixed), native, &format!("view_checked_{pc}"));
            string_writes::copy(out, &name, &format!("%view_field_{pc}"), &dst, native, next);
            writeln!(out, "view_checked_{pc}:").unwrap();
            return;
        }
        let (ty, align) = crate::heap::storage(site.kind);
        if site.store {
            let stored = match a.kinds[value] {
                Kind::UInt32 => {
                    writeln!(out, "  %view_index_{pc} = load i32, ptr %r{value}
  %view_value_{pc} = uitofp i32 %view_index_{pc} to double").unwrap();
                    "view_value"
                }
                Kind::Bool => {
                    writeln!(out, "  %view_flag_{pc} = load i1, ptr %r{value}
  %view_value_{pc} = zext i1 %view_flag_{pc} to i8").unwrap();
                    "view_value"
                }
                _ => {
                    writeln!(out, "  %view_value_{pc} = load {ty}, ptr %r{value}").unwrap();
                    "view_value"
                }
            };
            writeln!(out, "  store {ty} %{stored}_{pc}, ptr %view_field_{pc}, align {align}, !noalias !2").unwrap();
        } else {
            writeln!(out, "  %view_value_{pc} = load {ty}, ptr %view_field_{pc}, align {align}, !noalias !2").unwrap();
            if site.kind == 12 {
                writeln!(out, "  %view_flag_{pc} = trunc i8 %view_value_{pc} to i1
  store i1 %view_flag_{pc}, ptr %r{value}").unwrap();
            } else {
                writeln!(out, "  store {ty} %view_value_{pc}, ptr %r{value}").unwrap();
            }
            writeln!(out, "  store i1 {}, ptr %dirty_{value}", site.publish || site.dirty).unwrap();
            if site.publish {
                // The slot only ever holds this scalar kind. Replacing it
                // cannot release an owner or change a quota.
                let written = spills::write_frame(out, f, &a.kinds, &a.arrivals, &[value], format_args!("view_{pc}"), native.unwrap());
                debug_assert!(written);
            }
        }
        writeln!(out, "  br label %{next}\nview_checked_{pc}:").unwrap();
    }
}

/// Keep the view of the record in `register` that a helper returned for
/// `want`. Bit 0 says that its texts have another place.
pub(crate) fn keep(out: &mut String, name: &str, register: usize, want: u32, view: &str) {
    let mut words = view.to_owned();
    if want & RECORD_VIEW_ROOTS != 0 {
        words = format!("%{name}_words");
        writeln!(out, "  %{name}_address = ptrtoint ptr {view} to i32
  %{name}_bit = and i32 %{name}_address, 1
  %{name}_back = sub i32 0, %{name}_bit
  {words} = getelementptr i8, ptr {view}, i32 %{name}_back
  %{name}_moved = icmp ne i32 %{name}_bit, 0
  %{name}_texts = select i1 %{name}_moved, ptr null, ptr {view}
  store ptr %{name}_texts, ptr %texts_{register}").unwrap();
    }
    writeln!(out, "  store ptr {words}, ptr %view_{register}").unwrap();
}

type Site = (usize, usize, usize, bool);

/// The number of the straight run of code around each instruction.
fn straight_runs(f: &Function) -> Vec<usize> {
    let entry = crate::bindings::jump_targets(f);
    let mut run = 0;
    f.blocks.iter().map(|block| {
        run += usize::from(entry[block.pc]);
        let here = run;
        run += usize::from(matches!(block.operation, Operation::Jump { .. } | Operation::Branch { .. }));
        here
    }).collect()
}

/// Accesses of one record that no single layout has. Those in one straight
/// run of code belong together. Runs that expect the same view share it. A
/// larger group could ask for a field that only some of the records have.
fn divide(
    members: &[usize], sites: &BTreeMap<usize, Site>, runs: &[usize],
    find: impl Fn(&BTreeMap<usize, Site>, &[usize]) -> Option<(usize, Vec<(usize, u16)>)>,
) -> Vec<Vec<usize>> {
    let mut straight: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for &pc in members.iter().filter(|pc| sites.contains_key(pc)) { straight.entry(runs[pc]).or_default().push(pc); }
    let mut groups: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for mut run in straight.into_values() {
        // Try the complete layout for each arm first. If this arm can only
        // use the scalar words, exclude the other reads before redoing flow.
        let found = find(sites, &run).or_else(|| {
            run.retain(|pc| !text(&sites[pc]));
            find(sites, &run)
        });
        if let Some((layout, _)) = found { groups.entry(layout).or_default().extend(run); }
    }
    let mut groups: Vec<_> = groups.into_values().collect();
    groups.sort_unstable();
    groups
}

fn flow(
    p: &Program, f: &Function, a: &Analysis, staged: &Staged, open: &BTreeMap<usize, Form>, sites: &BTreeMap<usize, Site>,
    opens: &BTreeMap<usize, usize>, split: &Split,
) -> Option<Vec<Option<State>>> {
    let n = f.blocks.len();
    // A skipped load has the view of its last run, unless that ended since.
    let ended: BTreeSet<_> = opens.iter().filter(|&(&pc, &r)| staged.load(pc).is_some() && (0..n).any(|at| {
        let mut killed = false;
        if staged.survives(pc, at) { kills(p, f, a, staged, open, at, |other| killed |= other == r); }
        killed
    })).map(|(&pc, _)| pc).collect();
    let mut incoming: Vec<Option<State>> = vec![None; n];
    let mut queue = VecDeque::new();
    let mut queued = vec![false; n];
    for &pc in std::iter::once(&0).chain(&a.resumes) {
        incoming[pc] = Some(State::default());
        if !std::mem::replace(&mut queued[pc], true) { queue.push_back(pc); }
    }
    // Both sets are monotone. The bound only guards against a mistake here.
    let mut budget = 64 * n + 1024;
    while let Some(pc) = queue.pop_front() {
        queued[pc] = false;
        budget = budget.checked_sub(1)?;
        let mut state = incoming[pc].unwrap();
        kills(p, f, a, staged, open, pc, |r| split.each(r, |view| state.kill(view)));
        // A resumed invocation starts with empty native locals.
        if matches!(f.blocks[pc].operation, Operation::Value { opcode: 42 | 62..=64, .. }) {
            state = State::default();
        }
        let before = state;
        // Only the pointer that the load itself supplies outlives its real run.
        let supplied = opens.get(&pc);
        if let Some(r) = staged.load(pc) { split.each(r, |view| if supplied != Some(&view) { remove(&mut state.all, view); }); }
        if let Some(view) = sites.get(&pc).map(|site| split.view(pc, site.1)).or_else(|| supplied.copied()) {
            add(&mut state.any, view);
            if !ended.contains(&pc) { add(&mut state.all, view); }
        }
        let mut join = |next: usize, state: State| {
            let merged = incoming[next].map_or(state, |old| State {
                any: std::array::from_fn(|i| old.any[i] | state.any[i]),
                all: std::array::from_fn(|i| old.all[i] & state.all[i]),
            });
            if incoming[next] != Some(merged) {
                incoming[next] = Some(merged);
                if !std::mem::replace(&mut queued[next], true) { queue.push_back(next); }
            }
        };
        successors(f, pc, |next| join(next, state));
        if let Some(catch) = f.blocks[pc].catch { join(catch.block, before); }
    }
    Some(incoming)
}

/// Accesses which can share a pointer must agree on one expected layout. So
/// must the element read that supplies it.
fn webs(
    f: &Function, staged: &Staged, sites: &BTreeMap<usize, Site>, opens: &BTreeMap<usize, usize>, incoming: &[Option<State>],
    split: &Split,
) -> Option<BTreeMap<usize, Vec<usize>>> {
    let mut parent: BTreeMap<usize, usize> = sites.keys().chain(opens.keys()).map(|&pc| (pc, pc)).collect();
    fn root(parent: &BTreeMap<usize, usize>, mut pc: usize) -> usize {
        while parent[&pc] != pc { pc = parent[&pc]; }
        pc
    }
    let mut budget = 64 * f.blocks.len() + 1024;
    let mut seen = vec![usize::MAX; f.blocks.len()];
    for (site, view) in sites.iter().map(|(&pc, site)| (pc, split.view(pc, site.1))).chain(opens.iter().map(|(&pc, &r)| (pc, r))) {
        let mut work = vec![site];
        while let Some(pc) = work.pop() {
            budget = budget.checked_sub(1)?;
            let mut visit = |next: usize| {
                if seen[next] == site || !incoming[next].is_some_and(|state| has(&state.any, view)) { return; }
                seen[next] = site;
                // This read replaces the record, unless it is skipped.
                let opened = opens.get(&next) == Some(&view);
                if opened && staged.load(next).is_none() { return; }
                let access = sites.get(&next).is_some_and(|&(_, r, ..)| split.view(next, r) == view);
                if opened || access {
                    let (from, to) = (root(&parent, site), root(&parent, next));
                    parent.insert(from.max(to), from.min(to));
                }
                if !access { work.push(next); }
            };
            successors(f, pc, &mut visit);
            if let Some(catch) = f.blocks[pc].catch { visit(catch.block); }
        }
    }
    let mut result: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for &pc in parent.keys() { result.entry(root(&parent, pc)).or_default().push(pc); }
    Some(result)
}

/// The smallest admitted layout which declares every accessed field. The
/// runtime compares the whole layout first, then just the fields up to the
/// last one used here, so another class with the same prefix also matches.
fn witness(
    p: &Program, sites: &BTreeMap<usize, Site>, accesses: &[usize], stride: u16, admits: impl Fn(usize, &[(String, u8)]) -> bool,
) -> Option<(usize, Vec<(usize, u16)>)> {
    let texts = if accesses.iter().any(|pc| text(&sites[pc])) { RECORD_VIEW_ROOTS as usize } else { 0 };
    let mut best: Option<(usize, usize, Vec<u16>)> = None;
    for (id, constant) in p.constants.iter().enumerate().take(1 << 16) {
        let Constant::RecordLayout(fields, _) = constant else { continue };
        if !admits(id, fields)
            || best.as_ref().is_some_and(|(size, ..)| *size <= fields.len()) { continue; }
        let index = |pc: &usize| {
            let (_, _, c, _) = sites[pc];
            let Some(Constant::String(key)) = p.constants.get(c & 0xffff) else { return None };
            let i = fields.iter().position(|(name, kind)| name == key && *kind == (c >> 16) as u8)?;
            (c >> 24 == 0 || c >> 24 == i + 1).then_some(i)
        };
        let Some(used) = accesses.iter().map(index).collect::<Option<Vec<_>>>() else { continue };
        let Ok(offsets) = FixedLayout::places(fields, stride) else { continue };
        // The view itself only needs the scalar fields.
        let count = accesses.iter().zip(&used).filter(|(pc, _)| !text(&sites[pc])).map(|(_, &i)| i + 1).max().unwrap_or(0);
        best = Some((fields.len(), id | count << 16 | texts, used.iter().map(|&i| offsets[i]).collect()));
    }
    best.map(|(_, layout, offsets)| (layout, accesses.iter().copied().zip(offsets).collect()))
}

#[cfg(test)]
#[path = "view_tests.rs"]
mod tests;
