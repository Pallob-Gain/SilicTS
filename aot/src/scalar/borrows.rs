// SilicTS borrowed list elements. Project license not selected.
//! A loop over a list of records reads each element once and then its fields.
//! The list already owns the element. Native code therefore reads the slot of
//! the list in place and leaves the frame slot of its register empty. A local
//! has the address of the element for as long as the loan lasts.
//!
//! A loan ends before each operation that is not known to leave every element
//! of the list where it is, and before each change of the register that owns
//! the list. If the value is still needed, the frame slot then gets its own
//! reference (a hold). The same happens before an operation that reads the
//! register from the frame. A loan never leaves the function: a call, a store,
//! a closure, an AWAIT and a return all read the frame.
//!
//! Two locals describe a register: the address of a borrowed element or null,
//! and whether its frame slot is known to own nothing. Only one of the
//! two places has the value, so an operation that these rules forget finds an
//! empty slot and stops the program. It never reads a stale value.
//!
//! A text is charged to its register, so nothing can lend it. The slot of the
//! list still gives it to the register without a look for the element. Most
//! elements have no proven type, so a tag selects between the two.
use super::refs::Staged;
use super::seq::{load_index, Loan, Loops, Owners};
use super::{string_writes, strings, views, Analysis, Function, Kind, NativeUses, Operation, Program};
use crate::values::{reads, successors, writes};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt::Write;
use uvm_runtime::aot::RECORD_VIEW_ROOTS;
use uvm_runtime::kernel::layout::Layout10;

/// One share of the code that a function can get for this.
const MAX_SITES: usize = 8;
const MAX_WINDOWS: usize = 4;
/// The masks below have one bit for each site of the function.
type Mask = u32;

/// The elements of one list.
struct Window {
    owner: usize,
    /// PC that names its locals.
    name: usize,
    closing: BTreeSet<usize>,
}

struct Site {
    loan: Loan,
    window: usize,
    form: Form,
}

/// What the read of an element does with the value in the list.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Form {
    Lend,
    /// The register holds nothing but texts.
    Copy,
    /// A text is copied, and any other value is borrowed.
    Both,
}

/// What happens at the start of a group, before anything of it runs.
#[derive(Default)]
struct Start {
    windows: Vec<usize>,
    holds: Vec<usize>,
    /// Loans whose value is dead.
    drops: Vec<usize>,
}

/// What happens before the checked form of an operation.
#[derive(Default)]
struct Before {
    holds: Vec<usize>,
    /// Registers whose frame slot receives the result.
    owns: Vec<usize>,
    /// A missed store in a compact list can change any other list.
    closes: bool,
}

#[derive(Default)]
pub(super) struct Borrows {
    windows: Vec<Window>,
    sites: BTreeMap<usize, Site>,
    registers: Vec<usize>,
    starts: BTreeMap<usize, Start>,
    before: BTreeMap<usize, Before>,
    /// Staged loads that can replace the owner of a window.
    replaced: BTreeMap<usize, Start>,
    /// Operations that can read a loan in place, with its register.
    aware: BTreeMap<usize, usize>,
    /// The frame can hold older values when this body starts.
    resumes: bool,
    layout: Option<Layout10>,
}

/// Facts owned by the emitter.
pub(super) struct Context<'a> {
    pub function_loans: &'a super::function_loans::Loans,
    pub program: &'a Program,
    pub function: &'a Function,
    pub analysis: &'a Analysis,
    pub staged: &'a Staged,
    pub windows: &'a Loops,
    pub views: &'a views::Views,
    pub layout: Layout10,
    /// The native text operations are linked.
    pub texts: bool,
    /// Registers that hold a class ID for native comparisons only.
    pub ids: &'a dyn Fn(usize) -> bool,
}

/// The loans in the tracked registers before one instruction.
#[derive(Clone, PartialEq, Eq)]
struct State(Vec<Mask>);

impl State {
    fn join(&mut self, other: &Self) -> bool {
        let mut changed = false;
        for (own, more) in self.0.iter_mut().zip(&other.0) {
            changed |= *more & !*own != 0;
            *own |= more;
        }
        changed
    }
}

/// The effect of one instruction on the loans.
struct Step {
    start: Start,
    before: Before,
    /// Only when a staged load does not find its value in place.
    replaced: Start,
    /// After a success, and on the edge to a handler.
    next: State,
    caught: State,
}

struct Plan<'a> {
    context: &'a Context<'a>,
    live: NativeUses,
    stores: BTreeSet<usize>,
    windows: Vec<Window>,
    sites: BTreeMap<usize, Site>,
    registers: Vec<usize>,
}

impl Plan<'_> {
    fn bit(&self, pc: usize) -> Mask {
        1 << self.sites.keys().position(|&site| site == pc).expect("a planned site")
    }

    /// The value is still needed before `pc`. A window on the element can
    /// outlive its register, for as long as a copy names it.
    fn live(&self, pc: usize, register: usize) -> bool {
        pc < self.context.function.blocks.len() && self.live.needs(pc, register)
            || self.sites.values().any(|site| site.loan.opens && site.loan.destination == register)
    }

    /// The register that the operation at `pc` can read in place. Its checked
    /// form asks for a hold itself.
    fn aware(&self, pc: usize) -> Option<usize> {
        use Operation::Value as V;
        let Context { function, analysis, views, staged, .. } = self.context;
        if analysis.pure[pc] || self.skipped(pc) { return None; }
        if let Some(receiver) = views.receiver(pc) { return Some(receiver); }
        match function.blocks[pc].operation {
            // The copy gets a reference of its own from the list.
            V { opcode: 3, a, b, c: 0 } if a != b && !analysis.kinds[a].native() && !staged.follows(pc) => Some(b),
            V { opcode: 70, a, b, .. } if a != b => Some(b),
            V { opcode: 55, a, b: 218, c } if c >> 16 == 1 && (self.context.ids)(a) => Some(c & 0xffff),
            operation if analysis.native_strings => match strings::read(function, operation)? {
                strings::Read::Kind { input, .. } | strings::Read::Truthy { input, .. } => Some(input),
                _ => None,
            },
            _ => None,
        }
    }

    /// The operation gains from a loan, and does not just accept it.
    fn gains(&self, pc: usize) -> bool {
        let function = self.context.function;
        match function.blocks[pc].operation {
            Operation::Value { opcode: 3, .. } => false,
            Operation::Value { opcode: 70, a, .. } => matches!(function.verified_tags[a], Some(1 | 2 | 6..=15)),
            _ => true,
        }
    }

    /// Another lowering skips the operation at `pc` altogether.
    fn skipped(&self, pc: usize) -> bool {
        self.context.staged.redundant(pc) || self.context.windows.copies(pc)
    }

    /// The registers that any form of the operation at `pc` reads from the
    /// frame. A new record can go to its owner before the store runs.
    fn inputs(&self, pc: usize, mut visit: impl FnMut(usize)) {
        let function = self.context.function;
        function.frame_reads(pc, &mut visit);
        self.context.windows.source(pc).into_iter().for_each(&mut visit);
        if matches!(function.blocks[pc].operation, Operation::Value { opcode: 72, .. }) {
            if let Some(next) = function.blocks.get(pc + 1) { reads(next.operation, &mut visit); }
        }
    }

    fn step(&self, pc: usize, mut state: State) -> Step {
        let Context { function, analysis, windows, staged, .. } = self.context;
        let index = |register: usize| self.registers.binary_search(&register).ok();
        let (mut start, mut before, mut replaced) = (Start::default(), Before::default(), Start::default());
        let from = |state: &State, at: usize, ends: &dyn Fn(&Window) -> bool| self.sites.values().enumerate()
            .any(|(bit, site)| state.0[at] & 1 << bit != 0 && ends(&self.windows[site.window]));
        for row in function.releases_at(pc) {
            for bit in (0..32).filter(|bit| row.dead & 1 << bit != 0) {
                let register = usize::from(row.first) + bit;
                if let Some(at) = index(register).filter(|&at| state.0[at] != 0) {
                    start.drops.push(register);
                    state.0[at] = 0;
                }
            }
        }
        for (at, &register) in self.registers.iter().enumerate() {
            if !from(&state, at, &|window| window.closing.contains(&pc)) { continue; }
            if self.live(pc, register) { start.holds.push(register); } else { start.drops.push(register); }
            state.0[at] = 0;
        }
        if self.skipped(pc) { return Step { start, before, replaced, caught: state.clone(), next: state }; }
        if let Some(owner) = staged.load(pc) {
            for (at, &register) in self.registers.iter().enumerate() {
                if !from(&state, at, &|window| window.owner == owner) { continue; }
                if self.live(pc, register) { replaced.holds.push(register); } else { replaced.drops.push(register); }
            }
        }
        let operation = function.blocks[pc].operation;
        let aware = self.aware(pc);
        // The hit of such an access runs instead of the checked form.
        let bypass = windows.pins(pc) || windows.casts(pc) || staged.load(pc).is_some() || self.sites.contains_key(&pc);
        let mut held = Vec::new();
        self.inputs(pc, |register| if index(register).is_some_and(|at| state.0[at] != 0)
            && aware != Some(register) && !held.contains(&register) { held.push(register); });
        // The old value outlives a failure, and the handler can read it.
        let catch = function.blocks[pc].catch;
        for register in writes(operation).into_iter().flatten() {
            if index(register).is_some_and(|at| state.0[at] != 0) && !held.contains(&register)
                && catch.is_some_and(|catch| self.live(catch.block, register))
            { held.push(register); }
        }
        if self.stores.contains(&pc) {
            before.closes = true;
            for (at, &register) in self.registers.iter().enumerate() {
                if state.0[at] != 0 && !held.contains(&register) && (self.live(pc + 1, register)
                    || catch.is_some_and(|catch| self.live(catch.block, register))) { held.push(register); }
            }
        }
        if analysis.pure[pc] {
            // The whole group runs without a checked form.
            for &register in &held { state.0[index(register).unwrap()] = 0; }
            start.holds.append(&mut held);
        }
        let mut caught = state.clone();
        for &register in &held {
            let at = index(register).unwrap();
            caught.0[at] = 0;
            if !bypass { state.0[at] = 0; }
        }
        before.holds = held;
        for register in writes(operation).into_iter().flatten() {
            let Some(at) = index(register) else { continue };
            state.0[at] = 0;
            match self.sites.get(&pc) {
                Some(site) if site.loan.destination == register && site.form != Form::Copy => state.0[at] = self.bit(pc),
                _ => {}
            }
            before.owns.push(register);
        }
        Step { start, before, replaced, next: state, caught }
    }

    /// The loans before each reachable instruction.
    fn flow(&self) -> Option<Vec<Option<State>>> {
        let Context { function, analysis, .. } = self.context;
        let n = function.blocks.len();
        let mut incoming: Vec<Option<State>> = vec![None; n];
        let mut work = VecDeque::new();
        let mut queued = vec![false; n];
        for &pc in std::iter::once(&0).chain(&analysis.resumes) {
            incoming[pc] = Some(State(vec![0; self.registers.len()]));
            if !std::mem::replace(&mut queued[pc], true) { work.push_back(pc); }
        }
        // The masks only grow. The bound guards against a mistake here.
        let mut budget = 64 * n + 1024;
        while let Some(pc) = work.pop_front() {
            queued[pc] = false;
            budget = budget.checked_sub(1)?;
            let step = self.step(pc, incoming[pc].clone().unwrap());
            let mut join = |next: usize, state: &State| {
                let changed = match &mut incoming[next] {
                    Some(old) => old.join(state),
                    empty => { *empty = Some(state.clone()); true }
                };
                if changed && !std::mem::replace(&mut queued[next], true) { work.push_back(next); }
            };
            successors(function, pc, |next| join(next, &step.next));
            if let Some(catch) = function.blocks[pc].catch { join(catch.block, &step.caught); }
        }
        Some(incoming)
    }
}

/// Registers whose value is a record, a list or a function wherever some
/// operation uses it like one.
pub(super) fn objects(function: &Function) -> BTreeSet<usize> {
    function.blocks.iter().filter_map(|block| match block.operation {
        Operation::Value { opcode: 73 | 74 | 81 | 83, b, .. } => Some(b),
        Operation::Value { opcode: 82, a, .. } => Some(a),
        Operation::Value { opcode: 84, b, c, .. } if c != 0 => Some(b),
        Operation::Value { opcode: 55, b: 218, c, .. } => Some(c & 0xffff),
        _ => None,
    }).collect()
}

impl Borrows {
    pub(super) fn plan(context: &Context<'_>) -> Self {
        let Context { program, function, analysis, staged, windows, .. } = context;
        let mut loans = windows.loans();
        // Callback dispatch already owns these element reads and their cleanup.
        for pc in context.function_loans.consumers() { loans.remove(&pc); }
        let bound: BTreeSet<_> = function.blocks.iter().filter_map(|block| block.catch.map(|catch| catch.register)).collect();
        loans.retain(|&pc, loan| loan.destination >= function.arity && !analysis.optional_reads.contains_key(&pc)
            && !analysis.read_checks.contains_key(&(pc + 1)) && loan.destination != loan.receiver
            && !bound.contains(&loan.destination) && staged.load(pc).is_none() && function.blocks[pc].catch.is_none());
        if cfg!(feature = "ownership-elision") || loans.is_empty() || function.is_generator
            || function.verified_tags.is_empty() || function.registers > 256 { return Self::default(); }
        let Some(live) = NativeUses::all(function) else { return Self::default() };
        let owners = Owners::new(program, function, analysis, staged);
        let stores = windows.list_stores();
        let mut plan = Plan { context, live, stores, windows: Vec::new(), sites: BTreeMap::new(), registers: Vec::new() };
        let objects = objects(function);
        for (pc, loan) in loans {
            let form = match function.verified_tags[loan.destination] {
                Some(3) if context.texts => Form::Copy,
                Some(3) => continue,
                None if context.texts && !loan.opens && context.views.opens(pc).is_none() && !objects.contains(&loan.destination) => Form::Both,
                _ => Form::Lend,
            };
            if plan.sites.len() == function.share(MAX_SITES).min(Mask::BITS as usize) { break; }
            let owner = owners.of(pc, loan.receiver);
            if owner == loan.destination { continue; }
            let window = match plan.windows.iter().position(|window| window.owner == owner) {
                Some(window) => window,
                None if plan.windows.len() == function.share(MAX_WINDOWS) => continue,
                None => {
                    let closing = owners.closing(owner, &plan.stores);
                    plan.windows.push(Window { owner, name: pc, closing });
                    plan.windows.len() - 1
                }
            };
            // Only a list that stays as it is for a while repays its window.
            if owners.repeats(pc, &plan.windows[window].closing) { plan.sites.insert(pc, Site { loan, window, form }); }
        }
        let incoming = loop {
            if plan.sites.is_empty() { return Self::default(); }
            plan.registers = plan.sites.values().map(|site| site.loan.destination).collect();
            plan.registers.sort_unstable();
            plan.registers.dedup();
            let Some(incoming) = plan.flow() else { return Self::default() };
            // Keep the loans that some operation can use in place.
            let mut used: Mask = 0;
            for (pc, state) in incoming.iter().enumerate().filter(|&(pc, _)| plan.gains(pc)) {
                let Some((register, state)) = plan.aware(pc).zip(state.as_ref()) else { continue };
                if let Ok(at) = plan.registers.binary_search(&register) { used |= state.0[at]; }
            }
            let mut unused: Vec<_> = plan.sites.iter().filter(|(&pc, site)| site.form == Form::Lend && !site.loan.opens && used & plan.bit(pc) == 0)
                .map(|(&pc, _)| pc).collect();
            // A window relies on the reference in the slot of its owner.
            if unused.is_empty() {
                let owners: BTreeSet<_> = plan.sites.values().map(|site| plan.windows[site.window].owner).collect();
                unused.extend(plan.sites.iter().filter(|(_, site)| owners.contains(&site.loan.destination)).map(|(&pc, _)| pc));
            }
            if unused.is_empty() { break incoming; }
            for pc in unused { plan.sites.remove(&pc); }
        };
        let mut result = Self { resumes: analysis.suspends, layout: Some(context.layout), ..Self::default() };
        for (index, window) in plan.windows.iter().enumerate() {
            let sites = plan.sites.iter().filter(|(_, site)| site.window == index).map(|(&pc, _)| pc);
            for pc in owners.needed(&window.closing, sites) {
                let group = analysis.groups[analysis.groups.partition_point(|&(start, _)| start <= pc) - 1].0;
                let row = result.starts.entry(group).or_default();
                if !row.windows.contains(&index) { row.windows.push(index); }
            }
        }
        for &(start, end) in &analysis.groups {
            for (pc, state) in (start..end).filter_map(|pc| Some((pc, incoming[pc].clone()?))) {
                let step = plan.step(pc, state);
                if !step.start.holds.is_empty() || !step.start.drops.is_empty() {
                    let row = result.starts.entry(start).or_default();
                    row.holds.extend(step.start.holds);
                    row.drops.extend(step.start.drops);
                }
                if let Some(owner) = staged.load(pc) {
                    let mut row = step.replaced;
                    row.windows = (0..plan.windows.len()).filter(|&window| plan.windows[window].owner == owner).collect();
                    if !row.windows.is_empty() { result.replaced.insert(pc, row); }
                }
                let Before { holds, owns, closes } = &step.before;
                if !holds.is_empty() || !owns.is_empty() || *closes { result.before.insert(pc, step.before); }
                if let Some(register) = plan.aware(pc).filter(|&register| !plan.skipped(pc) && plan.registers.binary_search(&register)
                    .is_ok_and(|at| incoming[pc].as_ref().is_some_and(|state| state.0[at] != 0)))
                { result.aware.insert(pc, register); }
            }
        }
        // A switch over a table jumps past the groups of its comparisons.
        if function.bindings.tables.iter().map(|table| table.start + 1..table.end).any(|range|
            result.starts.range(range.clone()).next().is_some() || result.before.range(range.clone()).next().is_some()
                || result.replaced.range(range).next().is_some()) { return Self::default(); }
        result.windows = plan.windows;
        result.sites = plan.sites;
        result.registers = plan.registers;
        result
    }

    /// Where a successful checked read continues.
    pub(super) fn after(&self, pc: usize) -> String {
        if self.sites.contains_key(&pc) { format!("borrow_pin_{pc}") } else { format!("pc_{}", pc + 1) }
    }

    /// The operation at `pc` can find this register borrowed.
    pub(super) fn lends(&self, pc: usize, register: usize) -> bool {
        self.aware.get(&pc) == Some(&register)
    }

    /// A strip cannot hold a loan or close a window. It does repeat what else
    /// `start` does.
    pub(super) fn acts(&self, start: usize) -> bool {
        self.starts.get(&start).is_some_and(|row| !row.holds.is_empty() || !row.windows.is_empty())
    }

    /// The bound of the element read at `pc`, its index and the flag that
    /// must be set before a strip can run it.
    pub(super) fn bound(&self, pc: usize) -> Option<(String, Option<usize>, String)> {
        let site = self.sites.get(&pc).filter(|site| !site.loan.opens)?;
        let index = Some(site.loan.index).filter(|_| matches!(site.loan.kind, Kind::Primitive(5 | 6)));
        Some((format!("borrow_len_{}", self.windows[site.window].name), index, format!("bare_{}", site.loan.destination)))
    }

    /// This register can have a copy of a text, and nothing says that it holds
    /// an object.
    pub(super) fn copies(&self, register: usize) -> bool {
        self.sites.values().any(|site| site.form == Form::Both && site.loan.destination == register)
    }

    /// The registers that the release rows at `pc` name, if native code knows
    /// what each of their slots owns.
    fn known(&self, function: &Function, pc: usize) -> Option<Vec<usize>> {
        let named: Vec<_> = function.releases_at(pc).flat_map(|row| (0..32).filter(move |bit| row.dead & 1 << bit != 0)
            .map(move |bit| usize::from(row.first) + bit)).collect();
        (!named.is_empty() && named.iter().all(|register| self.registers.binary_search(register).is_ok())).then_some(named)
    }

    /// Slots that must own nothing if a strip leaves out the releases at `pc`.
    pub(super) fn quiet(&self, function: &Function, pc: usize) -> Option<Vec<String>> {
        Some(self.known(function, pc)?.into_iter().map(|register| format!("bare_{register}")).collect())
    }

    /// The releases before `pc`. Most often the slots own nothing.
    pub(super) fn release(&self, out: &mut String, function: &Function, pc: usize) -> bool {
        let Some(named) = self.known(function, pc) else { return false };
        for register in named {
            let name = format!("{pc}_{register}");
            writeln!(out, "  %free_bare_{name} = load i1, ptr %bare_{register}
  br i1 %free_bare_{name}, label %freed_{name}, label %free_{name}
free_{name}:
  call void @uvm_aot_release(ptr %ctx, i32 {register}, i32 1)
  store i1 true, ptr %bare_{register}
  br label %freed_{name}
freed_{name}:").unwrap();
        }
        true
    }

    pub(super) fn entry(&self, out: &mut String) {
        if self.sites.is_empty() { return; }
        writeln!(out, "  %borrow_length = alloca i32").unwrap();
        for Window { name, .. } in &self.windows {
            writeln!(out, "  %borrow_base_{name} = alloca ptr
  %borrow_len_{name} = alloca i32
  store i32 0, ptr %borrow_len_{name}
  %borrow_seen_{name} = alloca i1
  store i1 false, ptr %borrow_seen_{name}").unwrap();
        }
        for pc in self.sites.keys() {
            writeln!(out, "  %borrow_form_{pc} = alloca ptr\n  store ptr null, ptr %borrow_form_{pc}").unwrap();
        }
        for register in &self.registers {
            writeln!(out, "  %borrowed_{register} = alloca ptr
  store ptr null, ptr %borrowed_{register}
  %bare_{register} = alloca i1
  store i1 {}, ptr %bare_{register}", !self.resumes).unwrap();
        }
    }

    fn close(&self, out: &mut String, window: usize) {
        let name = self.windows[window].name;
        writeln!(out, "  store i32 0, ptr %borrow_len_{name}\n  store i1 false, ptr %borrow_seen_{name}").unwrap();
        // The records that named this form can go now.
        for (pc, _) in self.sites.iter().filter(|(_, site)| site.window == window) {
            writeln!(out, "  store ptr null, ptr %borrow_form_{pc}").unwrap();
        }
    }

    fn run(&self, out: &mut String, name: &str, row: &Start) {
        for register in &row.holds { self.hold(out, name, *register); }
        for register in &row.drops { writeln!(out, "  store ptr null, ptr %borrowed_{register}").unwrap(); }
        for &window in &row.windows { self.close(out, window); }
    }

    /// Before the group at `start` runs or releases anything.
    pub(super) fn start(&self, out: &mut String, start: usize) {
        if let Some(row) = self.starts.get(&start) { self.run(out, &format!("start_{start}"), row); }
    }

    /// The staged load at `pc` is about to replace its register.
    pub(super) fn replace(&self, out: &mut String, pc: usize) {
        if let Some(row) = self.replaced.get(&pc) { self.run(out, &format!("replace_{pc}"), row); }
    }

    /// Give the register its own reference if its value is borrowed.
    fn hold(&self, out: &mut String, name: &str, register: usize) {
        let name = format!("{name}_{register}");
        writeln!(out, "  %hold_from_{name} = load ptr, ptr %borrowed_{register}
  %hold_none_{name} = icmp eq ptr %hold_from_{name}, null
  br i1 %hold_none_{name}, label %held_{name}, label %hold_{name}
hold_{name}:
  call void @uvm_aot_hold(ptr %ctx, i32 {register}, ptr %hold_from_{name})
  store ptr null, ptr %borrowed_{register}
  store i1 false, ptr %bare_{register}
  br label %held_{name}
held_{name}:").unwrap();
    }

    /// Before the checked form of the operation at `pc`.
    pub(super) fn before(&self, out: &mut String, pc: usize) {
        let Some(row) = self.before.get(&pc) else { return };
        for &register in &row.holds { self.hold(out, &format!("before_{pc}"), register); }
        if row.closes { (0..self.windows.len()).for_each(|window| self.close(out, window)); }
        for register in &row.owns {
            writeln!(out, "  store ptr null, ptr %borrowed_{register}\n  store i1 false, ptr %bare_{register}").unwrap();
        }
    }

    /// The operation at `pc` continues in its checked form, which reads the frame.
    pub(super) fn settle(&self, out: &mut String, pc: usize) {
        if let Some(&register) = self.aware.get(&pc) { self.hold(out, &format!("settle_{pc}"), register); }
    }

    /// The operation at `pc` reads a borrowed element in place.
    pub(super) fn tests(&self, pc: usize) -> bool {
        self.aware.contains_key(&pc)
    }

    /// The address of the value in `register`, in its list or in the frame.
    pub(super) fn slot(&self, out: &mut String, pc: usize, prefix: &str, register: usize, xtensa: bool) -> String {
        if !self.lends(pc, register) { return strings::slot(out, prefix, register, xtensa); }
        writeln!(out, "  %{prefix}_borrowed = load ptr, ptr %borrowed_{register}
  %{prefix}_own = icmp eq ptr %{prefix}_borrowed, null
  br i1 %{prefix}_own, label %{prefix}_framed, label %{prefix}_loaned
{prefix}_framed:").unwrap();
        let slot = strings::slot(out, prefix, register, xtensa);
        writeln!(out, "  br label %{prefix}_found
{prefix}_loaned:
  br label %{prefix}_found
{prefix}_found:
  %{prefix}_place = phi ptr [ {slot}, %{prefix}_framed ], [ %{prefix}_borrowed, %{prefix}_loaned ]").unwrap();
        format!("%{prefix}_place")
    }

    /// MOVE of a borrowed value. The charge and position are in place.
    pub(super) fn copy(&self, out: &mut String, pc: usize, (to, from): (usize, usize), next: &str) {
        if !self.lends(pc, from) { return; }
        writeln!(out, "  %copy_from_{pc} = load ptr, ptr %borrowed_{from}
  %copy_owned_{pc} = icmp eq ptr %copy_from_{pc}, null
  br i1 %copy_owned_{pc}, label %copy_frame_{pc}, label %copy_loan_{pc}
copy_loan_{pc}:
  call void @uvm_aot_hold(ptr %ctx, i32 {to}, ptr %copy_from_{pc})
  br label %{next}
copy_frame_{pc}:").unwrap();
    }

    /// The class of a borrowed record at `pc`, for `to`. Another value
    /// continues in the checked form, which reports the trap.
    pub(super) fn class(&self, out: &mut String, pc: usize, (to, from): (usize, usize), next: &str) {
        if !self.lends(pc, from) { return; }
        self.class_or(out, pc, (to, from), &format!("class_frame_{pc}"), next);
        writeln!(out, "class_frame_{pc}:").unwrap();
        self.settle(out, pc);
    }

    /// Like `class`, but any other value continues at `miss`.
    pub(super) fn class_or(&self, out: &mut String, pc: usize, (to, from): (usize, usize), miss: &str, next: &str) {
        writeln!(out, "  %class_from_{pc} = load ptr, ptr %borrowed_{from}
  %class_owned_{pc} = icmp eq ptr %class_from_{pc}, null
  br i1 %class_owned_{pc}, label %{miss}, label %class_loan_{pc}
class_loan_{pc}:
  %class_lent_{pc} = call i32 @uvm_aot_slot_class(ptr %class_from_{pc})
  %class_known_{pc} = icmp ne i32 %class_lent_{pc}, 0
  br i1 %class_known_{pc}, label %class_take_{pc}, label %{miss}, !prof !3
class_take_{pc}:
  store i32 %class_lent_{pc}, ptr %r{to}
  store i1 false, ptr %dirty_{to}
  br label %{next}").unwrap();
    }

    /// The read of a borrowed element at `pc`, without a call in the ordinary
    /// case. Leaves the builder in the checked form.
    pub(super) fn emit(&self, out: &mut String, pc: usize, want: Option<usize>, windows: &Loops) {
        let Some(site) = self.sites.get(&pc) else { return };
        let register = site.loan.destination;
        if site.form == Form::Copy { self.place(out, pc, site, false); } else { self.lend(out, pc, want, None); }
        if site.form == Form::Copy { return self.copy_text(out, pc, register, false); }
        windows.lend(out, pc, &format!("%borrow_place_{pc}"));
        // The old value of the register goes at the same place as ever.
        writeln!(out, "  %borrow_bare_{pc} = load i1, ptr %bare_{register}
  br i1 %borrow_bare_{pc}, label %borrow_done_{pc}, label %borrow_drop_{pc}
borrow_drop_{pc}:
  call void @uvm_aot_release(ptr %ctx, i32 {register}, i32 1)
  store i1 true, ptr %bare_{register}
  br label %borrow_done_{pc}
borrow_done_{pc}:
  %borrow_charge_{pc} = load i32, ptr %pending
  %borrow_count_{pc} = add i32 %borrow_charge_{pc}, 1
  store i32 %borrow_count_{pc}, ptr %pending
  br label %pc_{}", pc + 1).unwrap();
        if site.form == Form::Both { return self.copy_text(out, pc, register, true); }
        writeln!(out, "borrow_checked_{pc}:").unwrap();
    }

    /// The read of a text at `pc`. Leaves the builder in the checked form.
    /// A `mixed` register can still own something else.
    fn copy_text(&self, out: &mut String, pc: usize, register: usize, mixed: bool) {
        let layout = self.layout.expect("a planned site");
        if mixed { writeln!(out, "borrow_other_{pc}:").unwrap(); }
        writeln!(out, "  %borrow_is_text_{pc} = icmp eq i8 %borrow_tag_{pc}, {text}
  br i1 %borrow_is_text_{pc}, label %borrow_text_{pc}, label %borrow_checked_{pc}, !prof !3
borrow_text_{pc}:", text = layout.tag_string).unwrap();
        // A declined copy takes the ordinary read, including its own charge.
        let name = format!("borrow_text_{pc}");
        let dst = string_writes::copy_target(out, &name, (register, mixed), layout, &format!("borrow_checked_{pc}"));
        writeln!(out, "  store i32 {pc}, ptr %position_pc, !alias.scope !2
  %borrow_text_charge_{pc} = load i32, ptr %pending
  %borrow_text_count_{pc} = add i32 %borrow_text_charge_{pc}, 1
  store i32 %borrow_text_count_{pc}, ptr %pending
  store ptr null, ptr %borrowed_{register}
  store i1 false, ptr %bare_{register}").unwrap();
        string_writes::copy(out, &name, &format!("%borrow_place_{pc}"), &dst, layout, &format!("pc_{}", pc + 1));
        writeln!(out, "borrow_checked_{pc}:").unwrap();
    }

    /// Borrow the element at `pc`. An access without this form continues at
    /// `borrow_checked`. A strip can know that the index is inside of the
    /// window. It has no place for the copy of a text.
    pub(super) fn lend(&self, out: &mut String, pc: usize, want: Option<usize>, strip: Option<bool>) {
        let Some(site) = self.sites.get(&pc) else { return };
        let layout = self.layout.expect("a planned site");
        let destination = site.loan.destination;
        self.place(out, pc, site, strip == Some(true));
        let miss = if site.form == Form::Both && strip.is_none() { "other" } else { "checked" };
        self.take(out, pc, want, destination, layout, miss);
        writeln!(out, "  store ptr %borrow_place_{pc}, ptr %borrowed_{destination}").unwrap();
    }

    /// The slot of the element at `pc` and its tag.
    fn place(&self, out: &mut String, pc: usize, site: &Site, proven: bool) {
        let Loan { index, kind, .. } = site.loan;
        let name = self.windows[site.window].name;
        writeln!(out, "  ; silicts-pc {pc}").unwrap();
        load_index(out, "borrow_at", pc, index, kind);
        if !proven {
            writeln!(out, "  %borrow_limit_{pc} = load i32, ptr %borrow_len_{name}
  %borrow_inside_{pc} = icmp ult i32 %borrow_at_{pc}, %borrow_limit_{pc}
  br i1 %borrow_inside_{pc}, label %borrow_slot_{pc}, label %borrow_checked_{pc}, !prof !3
borrow_slot_{pc}:").unwrap();
        }
        writeln!(out, "  %borrow_slots_{pc} = load ptr, ptr %borrow_base_{name}, !nonnull !{{}}
  %borrow_place_{pc} = getelementptr inbounds %uvm_slot, ptr %borrow_slots_{pc}, i32 %borrow_at_{pc}
  %borrow_tag_{pc} = load i8, ptr %borrow_place_{pc}, align 4").unwrap();
    }

    /// Check that native code can borrow the element, and find its fields.
    fn take(&self, out: &mut String, pc: usize, want: Option<usize>, destination: usize, layout: Layout10, miss: &str) {
        // A hole, a text and a value with a charge keep the checked form.
        let lends = [layout.tag_number, layout.tag_bool, layout.tag_null, layout.tag_undefined, layout.tag_primitive]
            .into_iter().chain(layout.tag_array_buffer..=layout.tag_primitive_list).fold(0u32, |mask, tag| mask | 1 << tag);
        let plain = |out: &mut String| writeln!(out, "  %borrow_wide_{pc} = zext i8 %borrow_tag_{pc} to i32
  %borrow_public_{pc} = icmp ult i32 %borrow_wide_{pc}, 32
  %borrow_shift_{pc} = and i32 %borrow_wide_{pc}, 31
  %borrow_bits_{pc} = lshr i32 {lends}, %borrow_shift_{pc}
  %borrow_bit_{pc} = trunc i32 %borrow_bits_{pc} to i1
  %borrow_lends_{pc} = and i1 %borrow_public_{pc}, %borrow_bit_{pc}
  br i1 %borrow_lends_{pc}, label %borrow_take_{pc}, label %borrow_{miss}_{pc}, !prof !3").unwrap();
        if let Some(want) = want {
            let align = layout.pointer_bytes;
            // A sealed record has no texts, so it says like the helper that
            // they have another place.
            let sealed = u32::from(want as u32 & RECORD_VIEW_ROOTS != 0);
            writeln!(out, "  %borrow_sealed_{pc} = icmp eq i8 %borrow_tag_{pc}, {record}
  br i1 %borrow_sealed_{pc}, label %borrow_record_{pc}, label %borrow_other_{pc}
borrow_record_{pc}:
  %borrow_block_ptr_{pc} = getelementptr i8, ptr %borrow_place_{pc}, i32 {block}
  %borrow_block_{pc} = load ptr, ptr %borrow_block_ptr_{pc}, align {align}
  %borrow_name_ptr_{pc} = getelementptr i8, ptr %borrow_block_{pc}, i32 {form}
  %borrow_name_{pc} = load ptr, ptr %borrow_name_ptr_{pc}, align {align}
  %borrow_known_{pc} = load ptr, ptr %borrow_form_{pc}
  %borrow_same_{pc} = icmp eq ptr %borrow_name_{pc}, %borrow_known_{pc}
  br i1 %borrow_same_{pc}, label %borrow_body_{pc}, label %borrow_match_{pc}, !prof !3
borrow_body_{pc}:
  %borrow_body_ptr_{pc} = getelementptr i8, ptr %borrow_place_{pc}, i32 {body}
  %borrow_words_{pc} = load ptr, ptr %borrow_body_ptr_{pc}, align {align}, !nonnull !{{}}
  %borrow_fields_{pc} = getelementptr i8, ptr %borrow_words_{pc}, i32 {sealed}
  br label %borrow_take_{pc}
borrow_match_{pc}:
  %borrow_matched_{pc} = call ptr @uvm_aot_slot_view(ptr %ctx, ptr %borrow_place_{pc}, i32 {want})
  %borrow_fits_{pc} = icmp ne ptr %borrow_matched_{pc}, null
  br i1 %borrow_fits_{pc}, label %borrow_learn_{pc}, label %borrow_take_{pc}
borrow_learn_{pc}:
  store ptr %borrow_name_{pc}, ptr %borrow_form_{pc}
  br label %borrow_take_{pc}
borrow_other_{pc}:
  %borrow_object_{pc} = icmp eq i8 %borrow_tag_{pc}, {object}
  br i1 %borrow_object_{pc}, label %borrow_ask_{pc}, label %borrow_plain_{pc}
borrow_ask_{pc}:
  %borrow_asked_{pc} = call ptr @uvm_aot_slot_view(ptr %ctx, ptr %borrow_place_{pc}, i32 {want})
  br label %borrow_take_{pc}
borrow_plain_{pc}:", record = layout.tag_record, block = layout.record_block, form = layout.block_form,
                body = layout.record_body, object = layout.tag_object).unwrap();
            plain(out);
            writeln!(out, "borrow_take_{pc}:
  %borrow_view_{pc} = phi ptr [ %borrow_fields_{pc}, %borrow_body_{pc} ], [ null, %borrow_match_{pc} ], [ %borrow_matched_{pc}, %borrow_learn_{pc} ], [ %borrow_asked_{pc}, %borrow_ask_{pc} ], [ null, %borrow_plain_{pc} ]").unwrap();
            views::keep(out, &format!("borrow_{pc}"), destination, want as u32, &format!("%borrow_view_{pc}"));
        } else {
            plain(out);
            writeln!(out, "borrow_take_{pc}:").unwrap();
        }
    }

    /// Open the window once after a successful checked read.
    pub(super) fn pin(&self, out: &mut String, pc: usize) {
        let Some(site) = self.sites.get(&pc) else { return };
        let name = self.windows[site.window].name;
        writeln!(out, "borrow_pin_{pc}:
  %borrow_known_list_{pc} = load i1, ptr %borrow_seen_{name}
  br i1 %borrow_known_list_{pc}, label %pc_{next}, label %borrow_open_{pc}
borrow_open_{pc}:
  store i1 true, ptr %borrow_seen_{name}
  %borrow_opened_{pc} = call ptr @uvm_aot_value_window(ptr %ctx, i32 {receiver}, ptr %borrow_length)
  %borrow_opened_length_{pc} = load i32, ptr %borrow_length
  store ptr %borrow_opened_{pc}, ptr %borrow_base_{name}
  store i32 %borrow_opened_length_{pc}, ptr %borrow_len_{name}
  br label %pc_{next}", receiver = site.loan.receiver, next = pc + 1).unwrap();
    }
}

#[cfg(test)]
#[path = "tests/borrows.rs"]
mod tests;
