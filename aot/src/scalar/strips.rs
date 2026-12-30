// SilicTS strip-mined native loops. Project license not selected.
//! A strip runs a whole chunk of one innermost loop and charges it at once.
//!
//! `emit` writes the ordinary loop unchanged. For each loop accepted here it
//! also leaves a gate behind the loop head's checkpoint. The gate proves, for
//! the next n iterations together, what the ordinary loop checks in each:
//!
//! - every counted exit test stays true;
//! - every pinned access whose index is an induction value stays in bounds;
//! - every pinned Map or Set lookup of an induction value finds its key;
//! - every operand copy or length read cached by a pin is still cached;
//! - no conditional checkpoint in the loop becomes due.
//!
//! The strip then executes those n iterations from the same emitted text and
//! the same `%rN`/`%dirty_N` locals, without those tests, position stores or
//! charges. It returns to the ordinary loop head, or leaves early to the exact
//! ordinary group that must run next, after it has settled the exact charge.
//! Neither edge needs a state transfer. When a guard fails, the ordinary
//! loop resumes at the operation that needs the full checks.
//!
//! A for-of loop over a borrowed table has no ordinary first iteration. Its
//! gate counts the remaining rows instead and is the loop's only other exit.
//!
//! A strip contains no position store, trap or checkpoint. A cached record
//! view or borrowed slot can require a read-only layout probe on a miss.
//! A matching borrowed layout reads the field storage directly.
//! Any operation this module does not recognize keeps the ordinary loop.
use super::borrows::Borrows;
use super::rows::{Rows, Step as RowStep};
use super::views::Views;
use super::{group_cost, group_successors, lookup, refs::Staged, seq, strings, unboxed, Analysis, Kernel, Kind};
use crate::heap::{self, Access};
use crate::ir::{Function, Operation, Program};
use crate::loopemit::{definitions, map_names};
use crate::primitive::decode;
use crate::values::{reads, writes};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;
use uvm_runtime::aot::Constant;
use uvm_runtime::kernel::layout::Layout10;

const MAX_GROUPS: usize = 32;
/// One share of the strip text of a function, in lines of IR. A length in
/// bytes would depend on the digits of its PCs.
const MAX_LINES: usize = 720;
/// A shorter strip does not repay its gate.
const MIN_ITERATIONS: usize = 4;
/// Larger steps gain nothing and would complicate the exact division.
const MAX_STEP: u32 = 1 << 16;
const MAX_TERMS: usize = 4;
/// Registers of other code that the gate of one strip may test.
const MAX_IDLE: usize = 32;
/// Terms from here on name the slot of a length that a window holds. It
/// cannot change while the window stays open, so not within a strip.
const HELD: usize = 1 << 24;
pub(super) const LIKELY: &str = r#", !prof !{!"branch_weights", i32 64, i32 1}"#;

pub(super) struct Context<'a> {
    pub(super) program: &'a Program,
    pub(super) function: &'a Function,
    pub(super) analysis: &'a Analysis,
    pub(super) kernels: &'a [Option<Kernel>],
    pub(super) sites: &'a [Option<usize>],
    pub(super) dirty: &'a [Vec<usize>],
    pub(super) windows: &'a seq::Loops,
    pub(super) staged: &'a Staged,
    pub(super) borrows: &'a Borrows,
    pub(super) views: &'a Views,
    /// UNBOX of a borrowed value, and whether the frame also needs the result.
    pub(super) checked_loans: &'a BTreeMap<usize, bool>,
    pub(super) layout: Option<Layout10>,
    pub(super) fields: &'a heap::Loops,
    pub(super) lookups: &'a lookup::Dense,
    /// Table traversals without an iterator, by the PC of the loop's poll.
    pub(super) rows: &'a BTreeMap<usize, Rows>,
}

/// A wrapping 32-bit sum of the values that registers hold when an
/// iteration starts, each with a constant factor.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Sum {
    terms: Vec<(usize, u32)>,
    add: u32,
}

impl Sum {
    fn constant(add: u32) -> Self {
        Self { terms: Vec::new(), add }
    }

    fn register(register: usize) -> Self {
        Self { terms: vec![(register, 1)], add: 0 }
    }

    fn known(&self) -> Option<u32> {
        self.terms.is_empty().then_some(self.add)
    }

    /// `register + constant`.
    fn offset(&self, register: usize) -> Option<u32> {
        (self.terms == [(register, 1)]).then_some(self.add)
    }

    /// Exact for a power of two, which also divides 2^32.
    fn multiple_of(&self, width: u32) -> bool {
        self.add % width == 0 && self.terms.iter().all(|&(_, by)| by % width == 0)
    }

    fn plus(&self, other: &Self, factor: u32) -> Option<Self> {
        let mut sum = self.clone();
        sum.add = sum.add.wrapping_add(other.add.wrapping_mul(factor));
        for &(register, by) in &other.terms {
            let by = by.wrapping_mul(factor);
            match sum.terms.binary_search_by_key(&register, |&(r, _)| r) {
                Ok(at) => sum.terms[at].1 = sum.terms[at].1.wrapping_add(by),
                Err(at) => sum.terms.insert(at, (register, by)),
            }
        }
        sum.terms.retain(|&(_, by)| by != 0);
        (sum.terms.len() <= MAX_TERMS).then_some(sum)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Test {
    left: Sum,
    right: Sum,
    inclusive: bool,
    signed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Fact {
    Word(Sum),
    /// Result of `left < right` or `left <= right`.
    Test(Test),
    Flag(bool),
    Other,
}

/// Change of a sum from one iteration to the next. The registers in it keep
/// their values in the loop.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Step {
    Fixed,
    Up(Sum),
    Down(u32),
}

impl Step {
    fn of(value: &Sum, latch: &[Fact]) -> Option<Self> {
        let next = |register: usize| term(latch, register);
        let mut step = Sum::default();
        for &(register, by) in &value.terms {
            let change = next(register)?.plus(&Sum::register(register), u32::MAX)?;
            step = step.plus(&change, by)?;
        }
        if !step.terms.iter().all(|&(r, _)| next(r).is_some_and(|sum| sum.offset(r) == Some(0))) {
            return None;
        }
        match step.known().map(|by| by as i32) {
            Some(0) => Some(Self::Fixed),
            Some(by) if by.unsigned_abs() > MAX_STEP => None,
            Some(by @ ..=-1) => Some(Self::Down(by.unsigned_abs())),
            // The gate also requires 1..=MAX_STEP of an unknown step.
            _ => Some(Self::Up(step)),
        }
    }
}

/// How a strip executes one ordinary group.
#[derive(Clone, Debug)]
enum Work {
    /// The recorded text of a native group.
    Native,
    /// A cached operation: only its charge remains.
    Skip,
    Window,
    ReadField(usize),
    StoreField(usize),
    /// A lookup in a pinned dense table. The gate proves that a Map read hits.
    Lookup { key: usize },
    /// A part of the step over a borrowed table.
    Row(RowStep),
    /// The read of an element that stays in its list.
    Loan,
    /// A field of a record at a known address.
    View,
    /// A test of the tag of a borrowed element.
    Test,
    /// The class of a borrowed element.
    Class,
    /// The number in a borrowed element.
    Unbox,
    /// A store of null or undefined in a slot that never owns anything.
    Empty,
    /// Only the ordinary loop has this group.
    Exit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum End {
    /// The iteration is complete.
    Next,
    Group(usize),
    /// Continue in the ordinary group that starts at this PC.
    Leave(usize),
}

/// Outgoing edges of one group. `other` is a branch's false edge.
#[derive(Clone, Copy, Debug)]
struct Edges {
    first: End,
    other: Option<(usize, End)>,
}

#[derive(Debug)]
struct Member {
    group: usize,
    work: Work,
    edges: Edges,
    /// Largest remaining charge of this iteration, this group included.
    left: usize,
    /// Distance of the trip register from its value at the iteration start,
    /// before and after this group.
    trip: [Option<Sum>; 2],
}

/// What must hold in every iteration of a strip.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Limit {
    Test(Test, Step),
    /// Index, its step and the slot of the access bound.
    Index(Sum, Step, String),
}

struct Strip {
    head: usize,
    members: Vec<Member>,
    /// i1 slots that must be true, and i32 slots or pointers that must not be zero.
    flags: BTreeSet<String>,
    nonzero: BTreeSet<String>,
    /// i32 slots that must be greater than zero.
    positive: BTreeSet<String>,
    pointers: BTreeSet<String>,
    /// Registers that no instruction of the loop names, but that an earlier
    /// value can still leave dirty at a group without a writeback here. Once
    /// the ordinary loop has written one back, it stays clean in the loop.
    idle: BTreeSet<usize>,
    limits: Vec<Limit>,
    /// Accesses whose bound the gate has proven.
    proven: BTreeSet<usize>,
    /// Base slot, byte offset if the index is one, and alignment that the
    /// gate proves for the access at each PC.
    aligned: BTreeMap<usize, (String, Sum, u32)>,
    /// The counted register and the limit that moves it. Otherwise a counter
    /// of the strip's own.
    trip: Option<(usize, usize)>,
    /// Largest pending charge that may start an iteration.
    room: usize,
    /// The head's own checkpoint does not establish `room`.
    check_room: bool,
    cost: usize,
    most: usize,
}

#[derive(Default)]
pub(super) struct Strips {
    strips: BTreeMap<usize, Strip>,
    texts: BTreeMap<usize, (usize, usize)>,
    /// Iterator creations that first try to borrow the table, and their loop.
    creations: BTreeMap<usize, usize>,
}

fn meet(into: &mut [Fact], from: &[Fact]) {
    for (a, b) in into.iter_mut().zip(from) {
        if *a != *b {
            *a = Fact::Other;
        }
    }
}

/// The value that a term of a sum has where these facts hold.
fn term(facts: &[Fact], register: usize) -> Option<Sum> {
    if register >= HELD { return Some(Sum::register(register)); }
    match &facts[register] {
        Fact::Word(sum) => Some(sum.clone()),
        _ => None,
    }
}

impl Context<'_> {
    fn operation(&self, pc: usize) -> Operation {
        self.function.blocks[pc].operation
    }

    fn group_at(&self, pc: usize) -> Option<usize> {
        self.analysis.groups.binary_search_by_key(&pc, |&(start, _)| start).ok()
    }

    fn word(&self, register: usize) -> bool {
        matches!(self.analysis.kinds[register], Kind::Primitive(5 | 6))
    }

    /// Facts at the start of an iteration. A word that holds the same constant
    /// on every way into the loop head needs no register.
    fn start(&self, constants: &[Option<u32>]) -> Vec<Fact> {
        (0..self.function.registers).map(|r| if self.word(r) {
            Fact::Word(constants[r].map_or_else(|| Sum::register(r), Sum::constant))
        } else {
            Fact::Other
        }).collect()
    }

    /// Words with one known constant value at the start of each group.
    fn constants(&self) -> Vec<Option<Vec<Option<u32>>>> {
        let groups = &self.analysis.groups;
        let words: Vec<_> = (0..self.function.registers).filter(|&r| self.word(r)).collect();
        let mut at: Vec<Option<Vec<Option<u32>>>> = vec![None; groups.len()];
        let mut work = BTreeSet::from([0]);
        at[0] = Some(vec![None; self.function.registers]);
        for resume in &self.analysis.resumes {
            if let Some(group) = self.group_at(*resume) {
                at[group] = Some(vec![None; self.function.registers]);
                work.insert(group);
            }
        }
        while let Some(group) = work.pop_first() {
            let before = at[group].clone().unwrap();
            let mut facts: Vec<_> = before.iter()
                .map(|value| value.map_or(Fact::Other, |v| Fact::Word(Sum::constant(v)))).collect();
            let (start, end) = groups[group];
            for pc in start..end {
                self.transfer(&mut facts, pc);
            }
            let mut after = vec![None; self.function.registers];
            for &r in &words {
                after[r] = match &facts[r] {
                    Fact::Word(sum) => sum.known(),
                    _ => None,
                };
                // A failed effect leaves its result unwritten.
                if self.function.blocks[end - 1].catch.is_some() && after[r] != before[r] {
                    after[r] = None;
                }
            }
            for pc in group_successors(self.function, self.analysis, end) {
                let Some(next) = self.group_at(pc) else { continue };
                let changed = match &mut at[next] {
                    Some(old) => {
                        let mut changed = false;
                        for &r in &words {
                            if old[r].is_some() && old[r] != after[r] {
                                old[r] = None;
                                changed = true;
                            }
                        }
                        changed
                    }
                    empty => {
                        *empty = Some(after.clone());
                        true
                    }
                };
                if changed { work.insert(next); }
            }
        }
        at
    }

    /// Exact effect of one operation on the native facts.
    fn transfer(&self, facts: &mut [Fact], pc: usize) {
        use Operation::Value as V;
        let op = self.operation(pc);
        let kinds = &self.analysis.kinds;
        let word = |r: usize| match &facts[r] {
            Fact::Word(sum) => Some(sum.clone()),
            _ => None,
        };
        let sum = |sum: Option<Sum>| sum.map_or(Fact::Other, Fact::Word);
        let result = match op {
            // The nullish test of a lookup, which always hits in a strip.
            Operation::KnownTagTest { .. } if pc > 0 && self.lookups.counted_key(pc - 1).is_some() => Fact::Flag(false),
            _ if self.analysis.omitted[pc].is_some() || !self.analysis.pure[pc] => Fact::Other,
            V { opcode: 3, a, b, c: 0 } if kinds[a] == kinds[b] => facts[b].clone(),
            V { opcode: 0, a, b, .. } => match self.program.constants.get(b) {
                Some(&Constant::Primitive { kind: kind @ (5 | 6), bits }) if kinds[a] == Kind::Primitive(kind) =>
                    Fact::Word(Sum::constant(bits as u32)),
                Some(&Constant::Bool(value)) if kinds[a] == Kind::Bool => Fact::Flag(value),
                _ => Fact::Other,
            },
            V { opcode: 60, a, b, c } if matches!(c as u8, 5 | 6) => {
                let (kind, operation, rhs) = decode(c);
                let same = kinds[a] == Kind::Primitive(kind);
                match operation {
                    // Wrapping between the two word kinds keeps the bits.
                    16 if same => sum(word(b)),
                    1 | 2 if same => sum(word(b).zip(word(rhs))
                        .and_then(|(l, r)| l.plus(&r, if operation == 1 { 1 } else { u32::MAX }))),
                    3 if same => sum(word(b).zip(word(rhs)).and_then(|(l, r)| {
                        let (value, by) = if let Some(by) = r.known() { (l, by) } else { (r, l.known()?) };
                        Sum::default().plus(&value, by)
                    })),
                    10 if same => sum(word(b).zip(word(rhs))
                        .and_then(|(l, r)| Sum::default().plus(&l, 1 << (r.known()? & 31)))),
                    13 | 14 if kinds[a] == Kind::Bool => match (word(b), word(rhs)) {
                        (Some(left), Some(right)) =>
                            Fact::Test(Test { left, right, inclusive: operation == 14, signed: kind == 6 }),
                        _ => Fact::Other,
                    },
                    _ => Fact::Other,
                }
            }
            _ => Fact::Other,
        };
        for register in writes(op).into_iter().flatten() {
            facts[register] = result.clone();
        }
    }

    /// A cached operation neither runs nor writes its result.
    fn apply(&self, facts: &mut [Fact], group: usize, work: &Work) {
        if !matches!(work, Work::Skip | Work::Exit) {
            let (start, end) = self.analysis.groups[group];
            for pc in start..end {
                self.transfer(facts, pc);
            }
            if let (Work::Window, Some(slot)) = (work, self.windows.length(start)) {
                for register in writes(self.operation(start)).into_iter().flatten() {
                    facts[register] = Fact::Word(Sum::register(HELD + slot));
                }
            }
            if let (Work::Row(RowStep::More), Operation::Value { a, .. }) = (work, self.operation(start)) {
                facts[a] = Fact::Flag(false);
            }
        }
    }

    /// Does the false edge of a proven exit test really leave the loop? A
    /// short-circuit condition first joins its other operand's result.
    fn leaves(&self, mut pc: usize, facts: &[Fact], test: &Fact, inside: &[bool], head: usize) -> bool {
        let mut facts: Vec<_> = facts.iter()
            .map(|f| if f == test { Fact::Flag(false) } else { f.clone() }).collect();
        for _ in 0..4 {
            let Some(group) = self.group_at(pc) else { return false };
            if group < head || !inside.get(group).copied().unwrap_or(false) {
                return true;
            }
            let (start, end) = self.analysis.groups[group];
            if group == head || !self.analysis.pure[start] {
                return false;
            }
            self.apply(&mut facts, group, &Work::Native);
            pc = match self.operation(end - 1) {
                Operation::Jump { target } => target,
                Operation::Branch { register, when_false } => match facts[register] {
                    Fact::Flag(false) => when_false,
                    Fact::Flag(true) => end,
                    _ => return false,
                },
                _ => end,
            };
        }
        false
    }
}

impl Strip {
    fn plan(ctx: &Context, head: usize, constants: &[Option<u32>]) -> Option<Self> {
        let Context { function, analysis, .. } = *ctx;
        let groups = &analysis.groups;
        let first_pc = groups[head].0;
        let threshold = ctx.sites[head]?;
        let targets = |group: usize| group_successors(function, analysis, groups[group].1);
        // Every path that can come back to the head must be understood. All
        // other paths leave through ordinary code.
        let last = (head..groups.len()).rev().find(|&g| targets(g).contains(&first_pc))?;
        if last - head >= MAX_GROUPS || !analysis.pure[first_pc] {
            return None;
        }
        // Innermost loops only. An inner loop has its own strip.
        if (head..=last).any(|g| targets(g).iter().any(|&pc| pc > first_pc && pc <= groups[g].0)) {
            return None;
        }
        let mut inside = vec![false; last + 1];
        for g in (head..=last).rev() {
            inside[g] = targets(g).into_iter().any(|pc| {
                let to = ctx.group_at(pc).unwrap_or(usize::MAX);
                to == head || to > g && to <= last && inside[to]
            });
        }
        let mut strip = Self {
            head: first_pc,
            members: Vec::new(),
            flags: BTreeSet::new(),
            nonzero: BTreeSet::new(),
            positive: BTreeSet::new(),
            pointers: BTreeSet::new(),
            idle: BTreeSet::new(),
            limits: Vec::new(),
            proven: BTreeSet::new(),
            aligned: BTreeMap::new(),
            trip: None,
            room: threshold,
            check_room: false,
            cost: 0,
            most: 0,
        };
        let mut named = vec![false; function.registers];
        for pc in (head..=last).filter(|&g| inside[g]).flat_map(|g| groups[g].0..groups[g].1) {
            reads(function.blocks[pc].operation, |r| named[r] = true);
            for r in function.blocks[pc].defines() { named[r] = true; }
        }
        let mut works = BTreeMap::new();
        for g in (head..=last).filter(|&g| inside[g]) {
            let idle = strip.idle.clone();
            let work = strip.classify(ctx, groups[g], &named).unwrap_or(Work::Exit);
            if let Work::Exit = work { strip.idle = idle; }
            works.insert(g, work);
        }
        // Only borrowed elements save enough to repay a pass that leaves the
        // strip in the middle.
        if works.values().any(|work| matches!(work, Work::Exit)) && !works.values().any(|work| matches!(work, Work::Loan)) {
            return None;
        }
        if strip.idle.len() > MAX_IDLE { return None; }
        let member = |pc| works.iter().any(|(&g, work)| !matches!(work, Work::Exit) && (groups[g].0..groups[g].1).contains(&pc));
        for (&g, work) in works.iter().filter(|(_, work)| !matches!(work, Work::Exit)) {
            // A copy skipped by its flag must keep that flag in every iteration.
            if ctx.staged.cleared(groups[g].0, groups[g].1).any(member) {
                return None;
            }
            if let Work::Window = work {
                if let Some(seq::Bound::Paired(gate)) = ctx.windows.bound(groups[g].0) {
                    if !member(gate) {
                        return None;
                    }
                }
            }
        }

        // First without any assumption: which registers advance linearly?
        let start = ctx.start(constants);
        let (_, latch) = strip.walk(ctx, head, &inside, &works, &start, None)?;
        // Then with every counted exit test proven for the whole strip.
        let (members, _) = strip.walk(ctx, head, &inside, &works, &start, Some(&latch))?;
        strip.members = members;
        strip.bound_accesses(ctx, &start, &latch);
        strip.settle(ctx, head, threshold)?;
        Some(strip)
    }

    /// The group writes no register back that the loop uses, except this one.
    /// The gate makes sure that it writes no other one back either.
    fn clean(&mut self, ctx: &Context, start: usize, named: &[bool], except: Option<usize>) -> bool {
        let mut dirty = ctx.dirty[start].iter().copied().filter(|&r| Some(r) != except);
        if dirty.clone().any(|r| named[r]) { return false; }
        self.idle.extend(&mut dirty);
        true
    }

    fn classify(&mut self, ctx: &Context, (start, end): (usize, usize), named: &[bool]) -> Option<Work> {
        use Operation::Value as V;
        let rows = ctx.rows.get(&self.head);
        if let Some(step) = rows.and_then(|rows| rows.step(start)) {
            return Some(Work::Row(step));
        }
        let releases = |mut pcs: std::ops::Range<usize>| pcs.any(|pc| ctx.function.releases_at(pc).next().is_some());
        let quiet = ctx.borrows.quiet(ctx.function, start);
        if releases(start + 1..end) || quiet.is_none() && releases(start..start + 1)
            || ctx.windows.closes(start) || ctx.borrows.acts(start)
        {
            return None;
        }
        self.flags.extend(quiet.into_iter().flatten());
        if let Some((limit, _, bare)) = ctx.borrows.bound(start) {
            self.nonzero.insert(limit);
            self.flags.insert(bare);
            return Some(Work::Loan);
        }
        if ctx.analysis.pure[start] {
            // A depth guard needs the exact pending charge at its call.
            return Some(Work::Native);
        }
        if rows.is_some() {
            // No earlier ordinary pass can have staged or pinned anything.
            return ctx.staged.redundant(start).then_some(Work::Skip);
        }
        // The first ordinary pass pins the table and keeps its receiver copy.
        // A negative length means that no table is pinned.
        if let Some(key) = ctx.lookups.counted_key(start) {
            self.positive.insert(format!("dense_len_{start}"));
            return self.clean(ctx, start, named, Some(key)).then_some(Work::Lookup { key });
        }
        if ctx.lookups.receiver_copy(start) {
            return self.clean(ctx, start, named, None).then_some(Work::Skip);
        }
        if let Some(bound) = ctx.windows.bound(start) {
            match bound {
                seq::Bound::Nonzero(slot) => {
                    self.nonzero.insert(slot);
                }
                // A zero bound means that the window is not acquired yet.
                seq::Bound::Index { slot, .. } => {
                    self.nonzero.insert(slot);
                }
                seq::Bound::Paired(_) | seq::Bound::Value => {}
            }
            return Some(Work::Window);
        }
        match ctx.windows.reuse(start) {
            Some(seq::Reuse::Length(slot)) => {
                self.nonzero.insert(slot);
                return Some(Work::Skip);
            }
            Some(seq::Reuse::Flag(slot)) => {
                self.flags.insert(slot);
                return Some(Work::Skip);
            }
            None => {}
        }
        match (ctx.function.blocks[start].operation, ctx.fields.at(start)) {
            (V { opcode: 73, .. }, Some(Access::ReuseRead)) if self.clean(ctx, start, named, None) => {
                self.flags.insert(format!("field_loaded_{start}"));
                return Some(Work::Skip);
            }
            (V { opcode: 73, .. }, Some(Access::ReloadAfterStore(slot))) if self.clean(ctx, start, named, None) => {
                self.pointers.insert(format!("field_ptr_{slot}"));
                return Some(Work::ReadField(slot));
            }
            (V { opcode: 74, a, .. }, Some(Access::ScalarStore)) if self.clean(ctx, start, named, Some(a)) => {
                self.pointers.insert(format!("field_ptr_{start}"));
                return Some(Work::StoreField(start));
            }
            (V { opcode: 74, a, .. }, Some(Access::SharedStore(slot))) if self.clean(ctx, start, named, Some(a)) => {
                self.pointers.insert(format!("field_ptr_{slot}"));
                return Some(Work::StoreField(slot));
            }
            _ => {}
        }
        // A skipped element read does not need its native index in the frame.
        if ctx.staged.load(start).is_some() && self.clean(ctx, start, named, ctx.windows.argument(start)) {
            self.flags.insert(format!("staged_{start}"));
            return Some(Work::Skip);
        }
        if !self.clean(ctx, start, named, ctx.views.input(start)) {
            return None;
        }
        if ctx.views.text(start) { return None; }
        if ctx.views.receiver(start).is_some() { return Some(Work::View); }
        if ctx.checked_loans.contains_key(&start) { return Some(Work::Unbox); }
        if matches!(ctx.operation(start), V { opcode: 55, b: 218, .. }) && ctx.borrows.tests(start) { return Some(Work::Class); }
        if self.empty(ctx, start).is_some() { return Some(Work::Empty); }
        if self.test(ctx, start).is_some() { return Some(Work::Test); }
        if let Some(flag) = ctx.windows.cached(start) {
            self.flags.insert(flag);
            return Some(Work::Skip);
        }
        if ctx.staged.redundant(start) || ctx.windows.copies(start) {
            return Some(Work::Skip);
        }
        if ctx.staged.staged_copy(start) {
            self.flags.insert(format!("staged_{start}"));
            return Some(Work::Skip);
        }
        None
    }

    /// The register and the tag of a constant null or undefined.
    fn empty(&self, ctx: &Context, start: usize) -> Option<(usize, u8)> {
        let Operation::Value { opcode: 0, a, .. } = ctx.operation(start) else { return None };
        let tag = ctx.function.verified_tags.get(a).copied().flatten()?;
        (ctx.analysis.native_strings && ctx.layout.is_some() && matches!(tag, 4 | 5)).then_some((a, tag))
    }

    /// The test of a borrowed element at `start`, with its Boolean.
    fn test(&self, ctx: &Context, start: usize) -> Option<(strings::Read, usize)> {
        let operation = ctx.operation(start);
        let Operation::Value { a, .. } = operation else { return None };
        let read = strings::read(ctx.function, operation).filter(|read| read.repeats())?;
        (ctx.borrows.tests(start) && ctx.analysis.kinds[a] == Kind::Bool).then_some((read, a))
    }

    /// Follow one iteration from `start`. Given the facts at the `latch` of the
    /// unrestricted loop, counted exit tests become limits of the strip.
    fn walk(
        &mut self, ctx: &Context, head: usize, inside: &[bool], works: &BTreeMap<usize, Work>,
        start: &[Fact], proven: Option<&[Fact]>,
    ) -> Option<(Vec<Member>, Vec<Fact>)> {
        let groups = &ctx.analysis.groups;
        let mut incoming: BTreeMap<usize, Vec<Fact>> = BTreeMap::from([(head, start.to_vec())]);
        let mut latch: Option<Vec<Fact>> = None;
        let mut members = Vec::new();
        for (&g, work) in works {
            let Some(mut facts) = incoming.remove(&g) else { continue };
            let (_, end) = groups[g];
            // Joins only keep equal facts, so a sum always names register
            // values from the start of this very iteration.
            let before = facts.clone();
            if let Work::Exit = work {
                let edges = Edges { first: End::Leave(groups[g].0), other: None };
                members.push((g, work.clone(), edges, before, facts));
                continue;
            }
            let read = matches!(ctx.operation(groups[g].0), Operation::Value { opcode: 55, b: 161, .. });
            if let (&Work::Lookup { key }, Some(latch), true) = (work, proven, read) {
                let Fact::Word(value) = &facts[key] else { return None };
                let limit = Limit::Index(value.clone(), Step::of(value, latch)?, format!("dense_len_{}", groups[g].0));
                if !self.limits.contains(&limit) {
                    self.limits.push(limit);
                }
            }
            ctx.apply(&mut facts, g, work);
            let mut follow = |pc: usize, facts: &[Fact]| -> Option<End> {
                let to = ctx.group_at(pc)?;
                Some(if to == head {
                    match &mut latch {
                        Some(state) => meet(state, facts),
                        None => latch = Some(facts.to_vec()),
                    }
                    End::Next
                } else if to < head || to >= inside.len() || !inside[to] {
                    End::Leave(pc)
                } else {
                    incoming.entry(to).and_modify(|state| meet(state, facts))
                        .or_insert_with(|| facts.to_vec());
                    End::Group(to)
                })
            };
            let edges = match ctx.operation(end - 1) {
                Operation::Jump { target } => Edges { first: follow(target, &facts)?, other: None },
                Operation::Branch { register, when_false } => {
                    let fact = &facts[register];
                    let limit = match (fact, proven) {
                        // Borrowed rows cannot fall back to the ordinary loop
                        // when a test fails, so each iteration evaluates it.
                        (Fact::Test(test), Some(latch)) if !ctx.rows.contains_key(&self.head) => Self::counted(test, latch)
                            .filter(|_| ctx.leaves(when_false, &facts, fact, inside, head)),
                        _ => None,
                    };
                    match (fact, limit) {
                        (_, Some(limit)) => {
                            if !self.limits.contains(&limit) {
                                self.limits.push(limit);
                            }
                            Edges { first: follow(end, &facts)?, other: None }
                        }
                        (&Fact::Flag(value), _) if proven.is_some() =>
                            Edges { first: follow(if value { end } else { when_false }, &facts)?, other: None },
                        _ => {
                            let first = follow(end, &facts)?;
                            Edges { first, other: Some((register, follow(when_false, &facts)?)) }
                        }
                    }
                }
                _ => Edges { first: follow(end, &facts)?, other: None },
            };
            // The caller selects the trip register after this walk.
            members.push((g, work.clone(), edges, before, facts));
        }
        let trip = self.limits.iter().enumerate().find_map(|(at, limit)| match limit {
            Limit::Test(test, step) => {
                let value = if matches!(step, Step::Up(_)) { &test.left } else { &test.right };
                let &(register, _) = value.terms.first()?;
                value.offset(register).map(|_| (register, at))
            }
            Limit::Index(..) => None,
        });
        // Every point where the strip can stop must know how many
        // iterations have run. One register tells, if it stays exact.
        let exact = |facts: &[Fact], register: usize| match &facts[register] {
            Fact::Word(sum) => sum.plus(&Sum::register(register), u32::MAX)
                .filter(|moved| moved.terms.iter().all(|&(r, _)| term(facts, r) == Some(Sum::register(r)))),
            _ => None,
        };
        let members: Vec<_> = members.into_iter().map(|(group, work, edges, before, after)| Member {
            group, work, edges, left: 0,
            trip: trip.map_or([None, None], |(register, _)| [exact(&before, register), exact(&after, register)]),
        }).collect();
        self.trip = trip.filter(|_| members.iter().all(|m| m.trip.iter().all(Option::is_some)));
        Some((members, latch?))
    }

    /// `i < bound` while i grows, or `bound < i` while i falls.
    fn counted(test: &Test, latch: &[Fact]) -> Option<Limit> {
        let step = match (Step::of(&test.left, latch)?, Step::of(&test.right, latch)?) {
            (step @ Step::Up(_), Step::Fixed) | (Step::Fixed, step @ Step::Down(_)) => step,
            _ => return None,
        };
        Some(Limit::Test(test.clone(), step))
    }

    fn bound_accesses(&mut self, ctx: &Context, start: &[Fact], latch: &[Fact]) {
        let groups = &ctx.analysis.groups;
        // Recompute the facts at each access along the folded edges.
        let mut incoming: BTreeMap<usize, Vec<Fact>> = BTreeMap::new();
        if let Some(first) = self.members.first() {
            incoming.insert(first.group, start.to_vec());
        }
        for member in &self.members {
            let Some(mut facts) = incoming.remove(&member.group) else { continue };
            let pc = groups[member.group].0;
            let unaligned = ctx.windows.unaligned(pc);
            if let Some((base, width, true)) = unaligned.clone() {
                self.aligned.insert(pc, (base, Sum::default(), width));
            }
            let bound = match (&member.work, ctx.windows.bound(pc)) {
                (Work::Window, Some(seq::Bound::Index { slot, index })) => Some((slot, index)),
                (Work::Loan, _) => ctx.borrows.bound(pc).and_then(|(slot, index, _)| Some((slot, index?))),
                _ => None,
            };
            if let Some((slot, index)) = bound {
                if let Fact::Word(value) = &facts[index] {
                    if let Some(step) = Step::of(value, latch) {
                        let whole = |width: u32| match &step {
                            Step::Fixed => true,
                            Step::Up(by) => by.multiple_of(width),
                            Step::Down(by) => by % width == 0,
                        };
                        if let Some((base, width, false)) = unaligned.filter(|&(_, width, _)| whole(width)) {
                            self.aligned.insert(pc, (base, value.clone(), width));
                        }
                        let limit = Limit::Index(value.clone(), step, slot);
                        if !self.limits.contains(&limit) {
                            self.limits.push(limit);
                        }
                        self.proven.insert(pc);
                    }
                }
            }
            ctx.apply(&mut facts, member.group, &member.work);
            for end in [Some(member.edges.first), member.edges.other.map(|(_, end)| end)].into_iter().flatten() {
                if let End::Group(to) = end {
                    incoming.entry(to).and_modify(|state| meet(state, &facts))
                        .or_insert_with(|| facts.clone());
                }
            }
        }
    }

    fn settle(&mut self, ctx: &Context, head: usize, threshold: usize) -> Option<()> {
        let groups = &ctx.analysis.groups;
        // A counted loop, a proven access or a borrowed table must pay for
        // the gate.
        let rows = ctx.rows.contains_key(&self.head);
        if self.limits.is_empty() && !rows {
            return None;
        }
        let exits: BTreeSet<_> = self.members.iter().filter(|m| matches!(m.work, Work::Exit)).map(|m| m.group).collect();
        let most_of = |g: usize| if exits.contains(&g) { 0 } else { group_cost(ctx.function, ctx.analysis, ctx.kernels, groups[g]) };
        let mut left: BTreeMap<usize, (usize, usize)> = BTreeMap::new();
        for member in self.members.iter_mut().rev() {
            let after = [Some(member.edges.first), member.edges.other.map(|(_, end)| end)].into_iter().flatten()
                .filter_map(|end| match end {
                    End::Group(to) => left.get(&to).copied(),
                    _ => None,
                })
                .fold((0, 0), |(a, b), (c, d)| (a.max(c), b.max(d)));
            let own = if exits.contains(&member.group) { 0 } else { cost(ctx, member.group) };
            member.left = own + after.0;
            left.insert(member.group, (member.left, most_of(member.group) + after.1));
        }
        (self.cost, self.most) = *left.get(&head)?;
        // Leave room for the longest path to each later check site too.
        let mut prefix: BTreeMap<usize, usize> = BTreeMap::from([(head, 0)]);
        let mut room = threshold;
        for member in &self.members {
            let at = *prefix.get(&member.group)?;
            if let Some(site) = ctx.sites[member.group] {
                room = room.min(site.checked_sub(at)?);
            }
            let after = at + most_of(member.group);
            for end in [Some(member.edges.first), member.edges.other.map(|(_, end)| end)].into_iter().flatten() {
                if let End::Group(to) = end {
                    let slot = prefix.entry(to).or_insert(0);
                    *slot = (*slot).max(after);
                }
            }
        }
        self.check_room = room < threshold;
        self.room = room;
        // Borrowed rows must always advance behind the head's checkpoint.
        if rows { !self.check_room } else { room / self.most + 1 >= MIN_ITERATIONS }.then_some(())
    }

    fn gate(&self, out: &mut String, ctx: &Context) {
        let h = self.head;
        let rows = ctx.rows.get(&h);
        writeln!(out, "strip_{h}:\n  ; silicts-internal").unwrap();
        if let Some(rows) = rows {
            // -1 is an ordinary iterator and zero the end of borrowed rows.
            writeln!(out, "  %strip_rows_{h} = load i32, ptr %rows_left_{h}\n  %strip_open_{h} = icmp sgt i32 %strip_rows_{h}, 0\n  br i1 %strip_open_{h}, label %strip_range_{h}, label %strip_shut_{h}{LIKELY}\nstrip_shut_{h}:\n  %strip_last_{h} = icmp eq i32 %strip_rows_{h}, 0\n  br i1 %strip_last_{h}, label %strip_end_{h}, label %plain_{h}{LIKELY}\nstrip_end_{h}:\n  ; silicts-internal").unwrap();
            charge(out, &format!("strip_end_{h}"), &(rows.exit - h).to_string());
            rows.settle(out, ctx, &format!("e{h}"), rows.exit);
            writeln!(out, "  br label %pc_{}", rows.exit).unwrap();
        }
        // Read a counted length only once its cache is known to be valid.
        let mut ready: Vec<String> = Vec::new();
        for (i, slot) in self.flags.iter().enumerate() {
            writeln!(out, "  %strip_flag_{h}_{i} = load i1, ptr %{slot}").unwrap();
            ready.push(format!("%strip_flag_{h}_{i}"));
        }
        for (i, slot) in self.nonzero.iter().enumerate() {
            writeln!(out, "  %strip_len_{h}_{i} = load i32, ptr %{slot}\n  %strip_open_{h}_{i} = icmp ne i32 %strip_len_{h}_{i}, 0").unwrap();
            ready.push(format!("%strip_open_{h}_{i}"));
        }
        for (i, slot) in self.positive.iter().enumerate() {
            writeln!(out, "  %strip_rows_{h}_{i} = load i32, ptr %{slot}\n  %strip_dense_{h}_{i} = icmp sgt i32 %strip_rows_{h}_{i}, 0").unwrap();
            ready.push(format!("%strip_dense_{h}_{i}"));
        }
        for (i, slot) in self.pointers.iter().enumerate() {
            writeln!(out, "  %strip_ptr_{h}_{i} = load ptr, ptr %{slot}\n  %strip_held_{h}_{i} = icmp ne ptr %strip_ptr_{h}_{i}, null").unwrap();
            ready.push(format!("%strip_held_{h}_{i}"));
        }
        for (i, register) in self.idle.iter().enumerate() {
            writeln!(out, "  %strip_dirty_{h}_{i} = load i1, ptr %dirty_{register}\n  %strip_clean_{h}_{i} = xor i1 %strip_dirty_{h}_{i}, true").unwrap();
            ready.push(format!("%strip_clean_{h}_{i}"));
        }
        // One element's alignment holds for the whole strip.
        let mut aligned: Vec<_> = self.aligned.values().collect();
        aligned.sort_by(|a, b| (&a.0, a.2, &a.1.terms, a.1.add).cmp(&(&b.0, b.2, &b.1.terms, b.1.add)));
        aligned.dedup();
        for (i, (base, offset, width)) in aligned.into_iter().enumerate() {
            let at = value(out, &format!("strip_offset_{h}_{i}"), offset);
            writeln!(out, "  %strip_base_{h}_{i} = load ptr, ptr %{base}\n  %strip_low_{h}_{i} = ptrtoint ptr %strip_base_{h}_{i} to i32\n  %strip_first_{h}_{i} = add i32 %strip_low_{h}_{i}, {at}\n  %strip_rem_{h}_{i} = and i32 %strip_first_{h}_{i}, {}\n  %strip_even_{h}_{i} = icmp eq i32 %strip_rem_{h}_{i}, 0", width - 1).unwrap();
            ready.push(format!("%strip_even_{h}_{i}"));
        }
        if rows.is_none() {
            self.all(out, "ready", &ready, "range");
        }
        writeln!(out, "strip_range_{h}:\n  %strip_pending_{h} = load i32, ptr %pending\n  %strip_room_{h} = sub i32 {}, %strip_pending_{h}", self.room).unwrap();
        let mut valid: Vec<String> = Vec::new();
        if self.check_room {
            writeln!(out, "  %strip_fits_{h} = icmp sge i32 %strip_room_{h}, 0").unwrap();
            valid.push(format!("%strip_fits_{h}"));
        }
        // Iterations after the first, limited by each fact on its own.
        writeln!(out, "  %strip_more_{h}_0 = udiv i32 %strip_room_{h}, {}", self.most).unwrap();
        let mut more = format!("%strip_more_{h}_0");
        if rows.is_some() {
            writeln!(out, "  %strip_after_{h} = sub i32 %strip_rows_{h}, 1\n  %strip_few_{h} = icmp ult i32 %strip_after_{h}, {more}\n  %strip_most_{h} = select i1 %strip_few_{h}, i32 %strip_after_{h}, i32 {more}").unwrap();
            more = format!("%strip_most_{h}");
        }
        for (i, limit) in self.limits.iter().enumerate() {
            let k = format!("{h}_{}", i + 1);
            // The distance that the moving value may still cover.
            let (span, step) = match limit {
                Limit::Test(test, step) => {
                    let left = value(out, &format!("strip_left_{k}"), &test.left);
                    let right = value(out, &format!("strip_right_{k}"), &test.right);
                    let code = match (test.signed, test.inclusive) {
                        (true, false) => "slt",
                        (true, true) => "sle",
                        (false, false) => "ult",
                        (false, true) => "ule",
                    };
                    writeln!(out, "  %strip_valid_{k} = icmp {code} i32 {left}, {right}\n  %strip_gap_{k} = sub i32 {right}, {left}").unwrap();
                    if test.inclusive {
                        (format!("%strip_gap_{k}"), step)
                    } else {
                        writeln!(out, "  %strip_span_{k} = sub i32 %strip_gap_{k}, 1").unwrap();
                        (format!("%strip_span_{k}"), step)
                    }
                }
                Limit::Index(index, step, slot) => {
                    let at = value(out, &format!("strip_left_{k}"), index);
                    writeln!(out, "  %strip_right_{k} = load i32, ptr %{slot}\n  %strip_valid_{k} = icmp ult i32 {at}, %strip_right_{k}").unwrap();
                    if matches!(step, Step::Up(_)) {
                        writeln!(out, "  %strip_gap_{k} = sub i32 %strip_right_{k}, {at}\n  %strip_span_{k} = sub i32 %strip_gap_{k}, 1").unwrap();
                        (format!("%strip_span_{k}"), step)
                    } else {
                        (at, step)
                    }
                }
            };
            valid.push(format!("%strip_valid_{k}"));
            if let Step::Up(step) = step {
                let by = value(out, &format!("strip_by_{k}"), step);
                if step.known().is_none() {
                    writeln!(out, "  %strip_back_{k} = sub i32 {by}, 1\n  %strip_moves_{k} = icmp ult i32 %strip_back_{k}, {MAX_STEP}\n  %strip_step_{k} = select i1 %strip_moves_{k}, i32 {by}, i32 1").unwrap();
                    valid.push(format!("%strip_moves_{k}"));
                }
            }
            let Some(by) = self.pace(i) else { continue };
            writeln!(out, "  %strip_count_{k} = udiv i32 {span}, {by}\n  %strip_less_{k} = icmp ult i32 %strip_count_{k}, {more}\n  %strip_more_{k} = select i1 %strip_less_{k}, i32 %strip_count_{k}, i32 {more}").unwrap();
            more = format!("%strip_more_{k}");
        }
        self.all(out, "valid", &valid, "start");
        writeln!(out, "strip_start_{h}:\n  %strip_trips_{h} = add i32 {more}, 1\n  %strip_cost_{h} = mul i32 %strip_trips_{h}, {}", self.cost).unwrap();
        if let Some((register, limit)) = self.trip {
            let code = if self.falls(limit) { "sub" } else { "add" };
            writeln!(out, "  %strip_first_{h} = load i32, ptr %r{register}\n  %strip_move_{h} = mul i32 %strip_trips_{h}, {}\n  %strip_stop_{h} = {code} i32 %strip_first_{h}, %strip_move_{h}", self.pace(limit).unwrap()).unwrap();
        } else {
            writeln!(out, "  store i32 %strip_trips_{h}, ptr %strip_count_{h}").unwrap();
        }
        if rows.is_some() {
            writeln!(out, "  %strip_remain_{h} = sub i32 %strip_rows_{h}, %strip_trips_{h}\n  store i32 %strip_remain_{h}, ptr %rows_left_{h}").unwrap();
        }
        writeln!(out, "  br label %pc_{h}.s").unwrap();
    }

    fn step(&self, limit: usize) -> &Step {
        let (Limit::Test(_, step) | Limit::Index(_, step, _)) = &self.limits[limit];
        step
    }

    fn falls(&self, limit: usize) -> bool {
        matches!(self.step(limit), Step::Down(_))
    }

    /// Distance that a limit's value moves in one iteration.
    fn pace(&self, limit: usize) -> Option<String> {
        match self.step(limit) {
            Step::Fixed => None,
            Step::Down(by) => Some(by.to_string()),
            Step::Up(step) => Some(step.known()
                .map_or_else(|| format!("%strip_step_{}_{}", self.head, limit + 1), |by| by.to_string())),
        }
    }

    fn all(&self, out: &mut String, name: &str, terms: &[String], next: &str) {
        let h = self.head;
        let Some((first, rest)) = terms.split_first() else {
            writeln!(out, "  br label %strip_{next}_{h}").unwrap();
            return;
        };
        let mut result = first.clone();
        for (i, term) in rest.iter().enumerate() {
            writeln!(out, "  %strip_{name}_{h}_and{i} = and i1 {result}, {term}").unwrap();
            result = format!("%strip_{name}_{h}_and{i}");
        }
        writeln!(out, "  br i1 {result}, label %strip_{next}_{h}, label %plain_{h}{LIKELY}").unwrap();
    }

    /// Charge `partial` instructions of the current iteration and every
    /// iteration before it, then continue in the ordinary group at `pc`.
    fn leave(&self, out: &mut String, ctx: &Context, name: &str, trip: Option<&Sum>, partial: usize, pc: usize) {
        let h = self.head;
        writeln!(out, "{name}.s:\n  ; silicts-internal").unwrap();
        if let Some((register, limit)) = self.trip {
            let moved = value(out, &format!("{name}_moved"), trip.expect("exact trip register"));
            writeln!(out, "  %{name}_at = load i32, ptr %r{register}\n  %{name}_base = sub i32 %{name}_at, {moved}").unwrap();
            let (from, to) = (format!("%strip_stop_{h}"), format!("%{name}_base"));
            let (from, to) = if self.falls(limit) { (to, from) } else { (from, to) };
            writeln!(out, "  %{name}_gap = sub i32 {from}, {to}\n  %{name}_rest = udiv exact i32 %{name}_gap, {}", self.pace(limit).unwrap()).unwrap();
        } else {
            writeln!(out, "  %{name}_rest = load i32, ptr %strip_count_{h}").unwrap();
        }
        writeln!(out, "  %{name}_unused = mul i32 %{name}_rest, {}\n  %{name}_used = sub i32 %strip_cost_{h}, %{name}_unused\n  %{name}_due = add i32 %{name}_used, {partial}", self.cost).unwrap();
        charge(out, name, &format!("%{name}_due"));
        if let Some(rows) = ctx.rows.get(&h) {
            rows.settle(out, ctx, name, pc);
        }
        writeln!(out, "  br label %pc_{pc}").unwrap();
    }

    fn emit(&self, out: &mut String, ctx: &Context, source: &str, texts: &BTreeMap<usize, (usize, usize)>) -> Option<()> {
        let h = self.head;
        let groups = &ctx.analysis.groups;
        let mut body = String::new();
        // (block name, exact trip offset, partial charge, continuation)
        let mut exits: Vec<(String, Option<&Sum>, usize, usize)> = Vec::new();
        let left: BTreeMap<_, _> = self.members.iter().map(|m| (m.group, m.left)).collect();
        let loans = self.members.iter().any(|m| matches!(m.work, Work::Loan));
        let xtensa = ctx.layout.is_some_and(|layout| layout.pointer_bytes == 4);
        for member in &self.members {
            let (start, end) = groups[member.group];
            if let Work::Exit = member.work {
                writeln!(body, "pc_{start}:\n  br label %leave_{start}").unwrap();
                exits.push((format!("leave_{start}"), member.trip[0].as_ref(), self.cost - member.left, start));
                continue;
            }
            let own = cost(ctx, member.group);
            let text = texts.get(&start);
            if !matches!(member.work, Work::Row(_)) {
                text?;
            }
            writeln!(body, "pc_{start}:\n  ; silicts-internal").unwrap();
            ctx.staged.invalidate(&mut body, start, end);
            if loans {
                ctx.views.reset(&mut body, start);
                ctx.borrows.start(&mut body, start);
            }
            // An access that needs its checked form leaves before any effect.
            let (miss, next) = (format!("missed_{start}"), format!("read_{start}"));
            match member.work {
                Work::Native => {
                    let &(from, to) = text?;
                    let text = &source[from..to];
                    if !native(text) {
                        return None;
                    }
                    body.push_str(text);
                }
                Work::Skip => {}
                Work::Exit => unreachable!("handled above"),
                Work::Loan => {
                    ctx.borrows.lend(&mut body, start, ctx.views.opens(start), Some(self.proven.contains(&start)));
                    exits.push((format!("borrow_checked_{start}"), member.trip[0].as_ref(), self.cost - member.left, start));
                }
                Work::View => {
                    ctx.views.emit(&mut body, ctx.function, ctx.analysis, start, ctx.layout, ctx.borrows, &next);
                    writeln!(body, "  br label %{miss}\n{next}:").unwrap();
                    exits.push((miss, member.trip[0].as_ref(), self.cost - member.left, start));
                }
                Work::Unbox => {
                    let Operation::Value { a, b, .. } = ctx.operation(start) else { return None };
                    unboxed::emit(&mut body, ctx.function, ctx.analysis, start, b, a, *ctx.checked_loans.get(&start)?,
                        ctx.layout?, &next, ctx.borrows);
                    writeln!(body, "  br label %{miss}\n{next}:").unwrap();
                    exits.push((miss, member.trip[0].as_ref(), self.cost - member.left, start));
                }
                Work::Class => {
                    let Operation::Value { a, c, .. } = ctx.operation(start) else { return None };
                    ctx.borrows.class_or(&mut body, start, (a, c & 0xffff), &miss, &next);
                    writeln!(body, "{next}:").unwrap();
                    exits.push((miss, member.trip[0].as_ref(), self.cost - member.left, start));
                }
                Work::Empty => {
                    let (register, tag) = self.empty(ctx, start)?;
                    let slot = strings::slot(&mut body, &format!("empty_{start}"), register, xtensa);
                    writeln!(body, "  store i8 {tag}, ptr {slot}, align 1").unwrap();
                }
                Work::Test => {
                    let (read, flag) = self.test(ctx, start)?;
                    read.strip(&mut body, start, flag, xtensa, ctx.borrows, &miss, &next);
                    writeln!(body, "{next}:").unwrap();
                    exits.push((miss, member.trip[0].as_ref(), self.cost - member.left, start));
                }
                Work::Row(step) => ctx.rows[&h].emit(&mut body, start, step, ctx.analysis),
                Work::Lookup { key } => lookup::strip_read(&mut body, start, ctx.operation(start), key, ctx.analysis),
                Work::Window => {
                    let missed = ctx.windows.strip_access(&mut body, start, self.proven.contains(&start),
                        self.aligned.get(&start).map_or(1, |&(_, _, width)| width));
                    if let Some(name) = missed {
                        exits.push((name, member.trip[0].as_ref(), self.cost - member.left, start));
                    }
                }
                Work::ReadField(slot) => {
                    let Operation::Value { a, c, .. } = ctx.operation(start) else { return None };
                    writeln!(body, "  ; silicts-pc {start}\n  %source_{start} = load ptr, ptr %field_ptr_{slot}").unwrap();
                    heap::load_leased(&mut body, start, a, c);
                }
                Work::StoreField(slot) => {
                    let Operation::Value { a, c, .. } = ctx.operation(start) else { return None };
                    writeln!(body, "  ; silicts-pc {start}\n  %destination_{start} = load ptr, ptr %field_ptr_{slot}").unwrap();
                    heap::store_leased(&mut body, start, a, c, ctx.analysis.kinds[a] == Kind::UInt32);
                }
            }
            // The longest path carries no charge. Any shorter edge gives
            // back what the rest of that path would have charged.
            let mut edges = Vec::new();
            let mut target = |name: &str, end: End| -> String {
                let surplus = match end {
                    End::Leave(pc) => {
                        exits.push((format!("leave_{name}"), member.trip[1].as_ref(), self.cost - member.left + own, pc));
                        return format!("leave_{name}");
                    }
                    End::Next => member.left - own,
                    End::Group(to) => member.left - own - left[&to],
                };
                let next = match end {
                    End::Group(to) => format!("pc_{}", groups[to].0),
                    _ => format!("strip_next_{h}"),
                };
                if surplus == 0 {
                    return next;
                }
                edges.push((format!("refund_{name}"), surplus, next));
                format!("refund_{name}")
            };
            let first = target(&format!("{start}_t"), member.edges.first);
            if let Some((register, other)) = member.edges.other {
                let other = target(&format!("{start}_f"), other);
                writeln!(body, "  ; silicts-pc {}\n  %branch_{start} = load i1, ptr %r{register}\n  br i1 %branch_{start}, label %{first}, label %{other}", end - 1).unwrap();
            } else {
                writeln!(body, "  br label %{first}").unwrap();
            }
            for (name, surplus, next) in edges {
                writeln!(body, "{name}:\n  ; silicts-internal").unwrap();
                charge(&mut body, &name, &format!("-{surplus}"));
                writeln!(body, "  br label %{next}").unwrap();
            }
        }
        writeln!(body, "strip_next_{h}:\n  ; silicts-internal").unwrap();
        if let Some((register, _)) = self.trip {
            writeln!(body, "  %strip_at_{h} = load i32, ptr %r{register}\n  %strip_again_{h} = icmp ne i32 %strip_at_{h}, %strip_stop_{h}").unwrap();
        } else {
            writeln!(body, "  %strip_at_{h} = load i32, ptr %strip_count_{h}\n  %strip_rest_{h} = sub i32 %strip_at_{h}, 1\n  store i32 %strip_rest_{h}, ptr %strip_count_{h}\n  %strip_again_{h} = icmp ne i32 %strip_rest_{h}, 0").unwrap();
        }
        writeln!(body, "  br i1 %strip_again_{h}, label %pc_{h}, label %strip_done_{h}{LIKELY}").unwrap();
        let mut names = definitions(&body);
        names.extend(exits.iter().map(|(name, ..)| name.clone()));
        self.gate(out, ctx);
        out.push_str(&map_names(&body, |name| names.contains(name).then(|| format!("{name}.s"))));
        writeln!(out, "strip_done_{h}:\n  ; silicts-internal").unwrap();
        charge(out, &format!("strip_all_{h}"), &format!("%strip_cost_{h}"));
        writeln!(out, "  br label %pc_{h}").unwrap();
        for (name, trip, partial, pc) in &exits {
            self.leave(out, ctx, name, *trip, *partial, *pc);
        }
        Some(())
    }
}

/// The part of a group's charge that is the same on every path through it.
/// A branching kernel adds its own cost to the counter it receives.
fn cost(ctx: &Context, group: usize) -> usize {
    let (start, end) = ctx.analysis.groups[group];
    match ctx.operation(start) {
        Operation::Call { target, .. } if ctx.analysis.pure[start]
            && ctx.kernels[target].as_ref().is_some_and(|k| k.branching) => 1,
        _ => group_cost(ctx.function, ctx.analysis, ctx.kernels, (start, end)),
    }
}

fn value(out: &mut String, name: &str, sum: &Sum) -> String {
    let mut total: Option<String> = None;
    for (i, &(register, by)) in sum.terms.iter().enumerate() {
        let slot = if register < HELD { format!("r{register}") } else { format!("byte_len_{}", register - HELD) };
        writeln!(out, "  %{name}_r{i} = load i32, ptr %{slot}\n  %{name}_m{i} = mul i32 %{name}_r{i}, {}", by as i32).unwrap();
        let mut term = format!("%{name}_m{i}");
        if let Some(rest) = total {
            writeln!(out, "  %{name}_t{i} = add i32 {rest}, {term}").unwrap();
            term = format!("%{name}_t{i}");
        }
        total = Some(term);
    }
    let Some(total) = total else { return (sum.add as i32).to_string() };
    if sum.add == 0 {
        return total;
    }
    writeln!(out, "  %{name} = add i32 {total}, {}", sum.add as i32).unwrap();
    format!("%{name}")
}

/// The one form of charge that the countdown pass also understands.
pub(super) fn charge(out: &mut String, name: &str, amount: &str) {
    writeln!(out, "  %{name}_old = load i32, ptr %pending\n  %{name}_new = add i32 %{name}_old, {amount}\n  store i32 %{name}_new, ptr %pending").unwrap();
}

/// Independent check of the text a strip repeats: native operations and
/// scalar kernels only. Anything else would need a position or an exact charge.
fn native(text: &str) -> bool {
    text.lines().map(|line| line.split(';').next().unwrap()).all(|line| {
        let runtime = line.match_indices("@uvm_").any(|(at, _)| !line[at..].starts_with("@uvm_aot_scalar_kernel_"));
        let pending = line.contains("%pending") && !line.contains("@uvm_aot_scalar_kernel_");
        !runtime && !pending && !line.contains("%position") && !line.contains("%exit") && !line.trim_start().starts_with("ret ")
    })
}

impl Strips {
    /// `reserved` holds the PC ranges of integer loop versions. They clone
    /// their nest's text and keep its control flow.
    pub(super) fn plan(ctx: &Context, reserved: impl FnOnce() -> Vec<(usize, usize)>) -> Self {
        let mut result = Self::default();
        let mut heads: BTreeSet<usize> = BTreeSet::new();
        for block in &ctx.function.blocks {
            if let Operation::Jump { target } | Operation::Branch { when_false: target, .. } = block.operation {
                if target <= block.pc {
                    heads.insert(target);
                }
            }
        }
        if heads.is_empty() {
            return result;
        }
        let constants = ctx.constants();
        for pc in heads {
            if let Some(strip) = ctx.group_at(pc).and_then(|group| Strip::plan(ctx, group, constants[group].as_ref()?)) {
                result.strips.insert(pc, strip);
            }
        }
        if !result.strips.is_empty() {
            let reserved = reserved();
            result.strips.retain(|pc, _| !reserved.iter().any(|&(start, end)| (start..=end).contains(pc)));
        }
        result.creations = result.strips.keys().filter_map(|h| Some((ctx.rows.get(h)?.create, *h))).collect();
        result
    }

    /// Behind the writebacks of an iterator creation.
    pub(super) fn acquire(&self, out: &mut String, ctx: &Context, pc: usize) {
        if let Some(h) = self.creations.get(&pc) {
            ctx.rows[h].acquire(out);
        }
    }

    pub(super) fn entry(&self, out: &mut String, ctx: &Context) {
        for h in self.creations.values() {
            ctx.rows[h].entry(out);
        }
        for (h, strip) in &self.strips {
            if strip.trip.is_none() {
                writeln!(out, "  %strip_count_{h} = alloca i32").unwrap();
            }
        }
    }

    /// The groups that the strip at this head runs without their labels.
    pub(super) fn members<'a>(&'a self, ctx: &'a Context, pc: usize) -> impl Iterator<Item = (usize, usize)> + 'a {
        self.strips.get(&pc).into_iter().flat_map(|strip| &strip.members).map(|member| ctx.analysis.groups[member.group])
    }

    /// Behind the head's checkpoint, before the group's first operation.
    pub(super) fn enter(&self, out: &mut String, pc: usize) {
        if self.strips.contains_key(&pc) {
            writeln!(out, "  br label %strip_{pc}\nplain_{pc}:").unwrap();
        }
    }

    /// The only entry work of this effect group is what a strip repeats.
    pub(super) fn effect(&mut self, start: usize) {
        self.texts.insert(start, (0, 0));
    }

    /// Text of one native group's operations, without charge or terminator.
    /// The group has no other entry work either.
    pub(super) fn native(&mut self, start: usize, from: usize, to: usize) {
        self.texts.insert(start, (from, to));
    }

    pub(super) fn emit(&self, out: &mut String, ctx: &Context) {
        let mut budget = ctx.function.share(MAX_LINES);
        for (h, strip) in &self.strips {
            let mut text = String::new();
            let done = strip.emit(&mut text, ctx, out, &self.texts);
            let lines = text.lines().count();
            if done.is_some() && lines <= budget {
                budget -= lines;
                out.push_str(&text);
                if let Some(rows) = ctx.rows.get(h) { rows.open(out); }
            } else {
                writeln!(out, "strip_{h}:\n  br label %plain_{h}").unwrap();
                if let Some(rows) = ctx.rows.get(h) { rows.refuse(out); }
            }
        }
    }
}

#[cfg(test)]
#[path = "tests/strips.rs"]
mod tests;
