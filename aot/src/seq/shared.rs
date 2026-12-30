// SilicTS shared value windows. Project license not selected.
//! One checked access opens a window on the storage of the value in a
//! register. Every later access to that value uses it, in this loop, in
//! later loops and after calls, until the register changes.
//!
//! The storage of a byte view has a fixed address and size for the life of
//! the view, whatever aliases write to it. Only an assignment or release of
//! the owning register closes such a window. A packed list can move whenever
//! it grows. Each operation that is not known to keep every list in place
//! closes all list windows, and so does the checked path of an indexed store.
//!
//! A closed window has length zero, so an access needs one unsigned test. A
//! miss takes the unchanged checked operation. That operation opens the
//! window again once after each closing. The length of a value is kept in the
//! same way, from the first checked read of it.
//!
//! A checked integer conversion has no window, but the same form: one range
//! test, a native result, and the unchanged operation for any other value.
use super::super::borrows::Borrows;
use super::{eligible, target, Mode, Read, Transform, VIEW_ELEMENTS};
use crate::ir::{Function, Operation, Program};
use crate::scalar::{checked::Checked, machine_read_kind, field_kind, keeps::call, refs::Staged, rep_kind, Analysis, Kind};
use crate::values::{reads, successors, writes};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;
use uvm_runtime::aot::{Constant, OPEN_LANES, OPEN_OPTIONAL, OPEN_UNSIGNED, OPEN_VIEW, OPEN_WRITE, TRANSFORM_NUMERIC};

/// One share of the code and native locals that a function can get.
const MAX_SITES: usize = 24;
const MAX_WINDOWS: usize = 8;
/// Accesses outside loops that repay one acquisition.
const MIN_STRAIGHT: usize = 4;

/// What the acquisition checks about the owner. A read window never
/// authorizes a store: a clamped byte array reads like an ordinary one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Class {
    View(u8),
    /// Byte offsets. The limit depends on the width of each access.
    Bytes,
    Store(u8),
    /// Byte offsets of a Buffer or DataView that this window may write.
    Writer,
    List(u8),
    /// A result of this length operation: 84, or BUFFER_OP 3 or 4.
    Length(usize),
}

impl Class {
    /// The window depends on where a list is or how long it is.
    fn list(self) -> bool {
        matches!(self, Self::List(_) | Self::Length(84))
    }

    /// The view kind of a store window.
    fn view(tag: u8) -> u8 {
        if tag & TRANSFORM_NUMERIC != 0 { tag & !TRANSFORM_NUMERIC } else { 10 + tag }
    }

    /// How the operation that stores the owner asks for this window.
    fn want(self) -> Option<u32> {
        match self {
            Self::List(kind) => Some(OPEN_LANES | u32::from(kind)),
            Self::View(kind) => Some(OPEN_VIEW | u32::from(kind)),
            Self::Store(tag) => Some(OPEN_VIEW | OPEN_WRITE | u32::from(Self::view(tag))),
            _ => None,
        }
    }

    /// The length that this window knows too.
    fn length(self) -> Self {
        Self::Length(if self.list() { 84 } else { 3 })
    }
}

struct Window {
    owner: usize,
    class: Class,
    /// PC that names the base and the flag of a tried acquisition.
    name: usize,
    /// Bytes that follow the first one of an access, and the limit's slot.
    limits: Vec<(u32, usize)>,
}

struct Site {
    access: Access,
    /// The kind of the index.
    word: Kind,
    window: usize,
    limit: usize,
    /// Native operands that another checked operation still reads from the frame.
    keep: Vec<usize>,
    copy: Option<StagedView>,
    /// Every path opens the window before this access. A checked success does
    /// not have to.
    open: bool,
}

/// A copy of the view into the argument slot of one access, which alone reads
/// it. A hit does not need it, so only the checked operation makes it.
#[derive(Clone, Copy)]
struct StagedView {
    pc: usize,
    slot: usize,
    source: usize,
}

#[derive(Clone, Copy)]
enum Access {
    Element(Read),
    Write(Writer),
    /// The register that receives the length.
    Length(usize),
}

impl Access {
    fn index(self) -> Option<usize> {
        match self {
            Self::Element(read) => Some(read.index),
            Self::Write(write) => Some(write.base + 2),
            Self::Length(_) => None,
        }
    }
}

/// Load an index as an i32. A negative one is above every length, so the
/// checked operation reports it.
pub(in crate::scalar) fn load_index(out: &mut String, name: &str, pc: usize, register: usize, kind: Kind) {
    let (ty, extend) = match kind {
        Kind::Primitive(1) => ("i8", "zext"),
        Kind::Primitive(2) => ("i8", "sext"),
        Kind::Primitive(3) => ("i16", "zext"),
        Kind::Primitive(4) => ("i16", "sext"),
        _ => {
            writeln!(out, "  %{name}_{pc} = load i32, ptr %r{register}").unwrap();
            return;
        }
    };
    writeln!(out, "  %{name}_narrow_{pc} = load {ty}, ptr %r{register}
  %{name}_{pc} = {extend} {ty} %{name}_narrow_{pc} to i32").unwrap();
}

/// BUFFER_OP 27 with a literal element kind and byte order, and a value that
/// already has this kind. Its operands are the five registers from `base`.
#[derive(Clone, Copy)]
struct Writer {
    base: usize,
    tag: u8,
    little: bool,
    /// Operands from `base` that have a native local, as a mask.
    natives: u8,
}

impl Writer {
    fn hit(self, out: &mut String, pc: usize, name: usize) {
        let Self { base, tag, little, natives } = self;
        let ty = Kind::Primitive(tag).llvm();
        let bits = crate::primitive::width(tag);
        writeln!(out, "  %write_in_{pc} = load {ty}, ptr %r{}", base + 3).unwrap();
        if tag == 9 {
            // The checked writer defines the payload of a stored NaN.
            writeln!(out, "  %write_ordered_{pc} = fcmp ord float %write_in_{pc}, 0.000000e+00
  br i1 %write_ordered_{pc}, label %write_{pc}, label %byte_checked_{pc}{}
write_{pc}:", super::LIKELY).unwrap();
        }
        let mut data = format!("%write_in_{pc}");
        if tag >= 9 {
            writeln!(out, "  %write_bits_{pc} = bitcast {ty} {data} to i{bits}").unwrap();
            data = format!("%write_bits_{pc}");
        }
        if !little && bits > 8 {
            writeln!(out, "  %write_swap_{pc} = call i{bits} @llvm.bswap.i{bits}(i{bits} {data})").unwrap();
            data = format!("%write_swap_{pc}");
        }
        writeln!(out, "  %byte_ptr_{pc} = load ptr, ptr %byte_base_{name}
  %write_ptr_{pc} = getelementptr i8, ptr %byte_ptr_{pc}, i32 %byte_index_{pc}
  store i{bits} {data}, ptr %write_ptr_{pc}, align 1, !noalias !2").unwrap();
        for register in (0..5).filter(|at| natives & 1 << at != 0).map(|at| base + at) {
            writeln!(out, "  store i1 false, ptr %dirty_{register}").unwrap();
        }
    }
}

/// A checked number operation whose operands are always in their locals.
#[derive(Clone, Copy)]
struct Cast {
    checked: Checked,
    /// A checked operation reads the result from the frame.
    kept: bool,
}

impl Access {
    fn list_store(&self) -> bool {
        matches!(self, Self::Element(Read { mode: Mode::ListStore(..), .. }))
    }
}

/// SEQ_GET of a managed element with a native index, or FIELD_GET of a
/// reference. One call stores the value and opens what follows on it.
#[derive(Clone, Copy)]
struct Element {
    destination: usize,
    receiver: usize,
    place: Place,
    /// SEQ_AT. The result can be undefined, so it opens no window.
    optional: bool,
    opened: Option<Opened>,
}

#[derive(Clone, Copy)]
enum Place {
    Index { register: usize, kind: Kind },
    /// The operand of FIELD_GET.
    Field(usize),
}

/// The window on the stored value, how to ask for it, and its length window.
#[derive(Clone, Copy)]
struct Opened {
    window: usize,
    want: u32,
    length: Option<usize>,
}

impl Element {
    /// Leaves a window or a view of a record on this register.
    fn opens(&self, owner: usize) -> bool {
        !self.optional && self.destination == owner
    }

    fn index(&self) -> Option<usize> {
        match self.place {
            Place::Index { register, .. } => Some(register),
            Place::Field(_) => None,
        }
    }
}

/// SEQ_OP push of a native value whose result is never read.
#[derive(Clone, Copy)]
struct Push {
    receiver: usize,
    value: usize,
}

#[derive(Default)]
pub(super) struct Windows {
    windows: Vec<Window>,
    elements: BTreeMap<usize, Element>,
    pushes: BTreeMap<usize, Push>,
    sites: BTreeMap<usize, Site>,
    casts: BTreeMap<usize, Cast>,
    /// Registers that a checked operation must also write back, because the
    /// hit of an earlier access no longer does.
    spills: BTreeSet<(usize, usize)>,
    /// Copies of a view that the access after them makes itself.
    copies: BTreeSet<usize>,
    /// Windows to close when a staged load really replaces their owner.
    replaced: BTreeMap<usize, Vec<usize>>,
    /// Windows to close at the start of each group.
    closes: BTreeMap<usize, BTreeSet<usize>>,
}

struct Candidate {
    access: Access,
    owner: usize,
    class: Class,
    tail: u32,
    keep: Vec<usize>,
    spills: Vec<(usize, usize)>,
    copy: Option<StagedView>,
}

/// The lists that a function makes itself. A register can hold the result of
/// the constructors in its set, which reach it through moves, or a value from
/// anywhere else. A list leaves if something other than a move, an access
/// through it or the return of the function reads its register. Until then
/// no other list, parameter, field or call result can be the same one.
struct Made {
    sites: Vec<BTreeSet<usize>>,
    other: Vec<bool>,
    leaves: BTreeSet<usize>,
}

impl Made {
    fn new(function: &Function) -> Self {
        use Operation::Value as V;
        let mut sites = vec![BTreeSet::new(); function.registers];
        let mut other: Vec<_> = (0..function.registers).map(|r| r < function.arity).collect();
        let mut moves = Vec::new();
        for block in &function.blocks {
            if let Some(catch) = block.catch { other[catch.register] = true; }
            match block.operation {
                V { opcode: 55, a, b: 212 | 219, .. } => { sites[a].insert(block.pc); }
                V { opcode: 3, a, b, .. } => moves.push((a, b)),
                op => for r in writes(op).into_iter().flatten() { other[r] = true; }
            }
        }
        while sites.iter().any(|sites| !sites.is_empty()) {
            let mut changed = false;
            for &(to, from) in &moves {
                let before = (sites[to].len(), other[to]);
                let more = sites[from].clone();
                sites[to].extend(more);
                other[to] |= other[from];
                changed |= before != (sites[to].len(), other[to]);
            }
            if !changed { break; }
        }
        let mut leaves = BTreeSet::new();
        let made = sites.iter().any(|sites| !sites.is_empty());
        for block in function.blocks.iter().filter(|_| made) {
            let through = match block.operation {
                V { opcode: 3 | 81 | 83 | 84, b, .. } => Some(b),
                V { opcode: 82, a, .. } => Some(a),
                Operation::Return { register } => Some(register),
                _ => None,
            };
            let mut operands = Vec::new();
            reads(block.operation, |r| operands.push(r));
            if let Some(at) = operands.iter().position(|&r| Some(r) == through) { operands.remove(at); }
            for r in operands { leaves.extend(&sites[r]); }
        }
        Self { sites, other, leaves }
    }

    /// The list in `list` cannot be the value of `owner`.
    fn distinct(&self, list: usize, owner: usize) -> bool {
        !self.other[list] && !self.sites[list].is_empty() && self.sites[list].iter()
            .all(|site| !self.sites[owner].contains(site) && (!self.other[owner] || !self.leaves.contains(site)))
    }
}

struct Plan<'a> {
    program: &'a Program,
    function: &'a Function,
    analysis: &'a Analysis,
    /// PCs that more than the previous instruction can reach.
    joins: Vec<bool>,
    predecessors: Vec<Vec<usize>>,
    /// PCs of effects that read each register from the frame.
    managed: Vec<Vec<usize>>,
    /// Every definition of the register is a native operation or a checked
    /// read of an element or field. Each leaves the value in the local if a
    /// native operation consumes it.
    loaded: Vec<bool>,
    taken: Vec<bool>,
    staged: &'a Staged,
    made: Made,
    /// A native push needs the compact list operations of the runtime. A
    /// fused push and pop pair has its own lowering.
    pushes: bool,
}

impl<'a> Plan<'a> {
    fn new(
        program: &'a Program, function: &'a Function, analysis: &'a Analysis, staged: &'a Staged, taken: Vec<bool>,
    ) -> Self {
        let mut joins = vec![false; function.blocks.len() + 1];
        let mut predecessors = vec![Vec::new(); function.blocks.len()];
        let mut managed = vec![Vec::new(); function.registers];
        let mut loaded: Vec<_> = analysis.kinds.iter().map(|kind| kind.native()).collect();
        for default in &analysis.defaults { loaded[default.register] = false; }
        for block in &function.blocks {
            let pc = block.pc;
            if let Some(to) = target(block.operation) { joins[to] = true; }
            successors(function, pc, |to| predecessors[to].push(pc));
            if let Some(catch) = block.catch {
                joins[catch.block] = true;
                predecessors[catch.block].push(pc);
                loaded[catch.register] = false;
            }
            if !analysis.pure[pc] {
                function.frame_reads(pc, |r| managed[r].push(pc));
            }
            for r in writes(block.operation).into_iter().flatten() {
                // So does the result of a direct call.
                let pure = analysis.pure[pc] && analysis.omitted[pc].is_none()
                    || matches!(block.operation, Operation::Call { .. }) && !analysis.property_reads[pc];
                loaded[r] &= pure || !taken[pc] && (analysis.buffer_reads[pc]
                    || matches!(block.operation, Operation::Value { opcode, b, c, .. }
                        if opcode == 60 || opcode == 73 && field_kind(c) == analysis.kinds[r]
                            || machine_read_kind(opcode, b, c) == Some(analysis.kinds[r])));
            }
        }
        for &pc in &analysis.resumes { joins[pc] = true; }
        let pushes = function.bindings.compact_lists
            && !function.blocks.iter().any(|block| matches!(block.operation, Operation::Value { opcode: 55, b: 213, .. }));
        Self { program, function, analysis, joins, predecessors, managed, loaded, taken, staged, made: Made::new(function), pushes }
    }

    fn operation(&self, pc: usize) -> Operation {
        self.function.blocks[pc].operation
    }

    /// The register whose value the receiver slot holds at `pc`. Follow
    /// staging copies back through code that always runs before the access.
    fn owner(&self, pc: usize, mut slot: usize) -> usize {
        let mut from = pc;
        while let Some((at, source)) = self.staging(pc, from, slot) { (from, slot) = (at, source); }
        slot
    }

    /// The copy before `from` that gives the slot its value at `pc`, and its
    /// source, if that still holds the same value there.
    fn staging(&self, pc: usize, from: usize, slot: usize) -> Option<(usize, usize)> {
        let mut at = from;
        while at > 0 && !self.joins[at] {
            at -= 1;
            let op = self.operation(at);
            if matches!(op, Operation::Jump { .. } | Operation::Return { .. } | Operation::Throw { .. } | Operation::Panic { .. }) {
                break;
            }
            if !writes(op).contains(&Some(slot)) { continue; }
            let Operation::Value { opcode: 3, b, c: 0, .. } = op else { break };
            let changed = (at + 1..pc).any(|between| writes(self.operation(between)).contains(&Some(b)))
                || (at..=pc).any(|between| self.released(between, b) || self.moved(between, b));
            return (b != slot && !self.analysis.kinds[b].native() && !changed).then_some((at, b));
        }
        None
    }

    /// The copy of the view that only the checked form of the access at `pc`
    /// needs. Nothing between the two can fail, wait or continue in the
    /// strict body, which reads the slot from the frame.
    fn staged_view(&self, pc: usize, slot: usize) -> Option<StagedView> {
        let (at, source) = self.staging(pc, pc, slot)?;
        let quiet = |pc: usize| self.analysis.pure[pc] && !matches!(self.operation(pc), Operation::Call { .. });
        let alone = !cfg!(feature = "ownership-elision") && slot >= self.function.arity && !self.taken[at]
            && (at + 1..pc).all(quiet) && self.managed[slot] == [pc]
            && self.function.blocks.iter().all(|block| {
                let mut read = false;
                reads(block.operation, |r| read |= r == slot);
                (!read || block.pc == pc) && (block.pc == at || !block.changes(slot))
            });
        alone.then_some(StagedView { pc: at, slot, source })
    }

    /// An ownership-taking move leaves its source empty.
    fn moved(&self, pc: usize, register: usize) -> bool {
        matches!(self.operation(pc), Operation::Value { opcode: 3, b, c, .. } if b == register && c != 0)
    }

    fn released(&self, pc: usize, register: usize) -> bool {
        self.function.releases_at(pc).any(|row| {
            let bit = register.wrapping_sub(row.first as usize);
            bit < 32 && row.dead & (1 << bit) != 0
        })
    }

    /// A native operand of the access at `pc`. Its hit reads the local and
    /// leaves the frame alone. Any other checked reader must write the local
    /// back itself. The ordinary plan may expect that of this access instead.
    fn operand(&self, pc: usize, register: usize, site: &mut Candidate) -> bool {
        self.loaded[register] && self.written_back(pc, register, &mut site.keep, &mut site.spills)
    }

    /// Let every other checked reader of the register write it back itself.
    fn written_back(
        &self, pc: usize, register: usize, keep: &mut Vec<usize>, spills: &mut Vec<(usize, usize)>,
    ) -> bool {
        self.managed[register].iter().filter(|&&at| at != pc).all(|&at| {
            if self.taken[at] { return false; }
            if !self.analysis.dirty_at[at].contains(&register) {
                if !self.element(at) { return false; }
                spills.push((at, register));
            }
            if !keep.contains(&register) { keep.push(register); }
            true
        })
    }

    /// Scalar accesses that write back exactly the operands in their list
    /// before the checked operation reads any of them.
    fn element(&self, pc: usize) -> bool {
        use Operation::Value as V;
        match self.operation(pc) {
            V { opcode: 81, a, .. } => !self.analysis.kinds[a].native() || self.analysis.buffer_reads[pc],
            V { opcode: 82, c, .. } => self.analysis.kinds[c].native(),
            V { opcode: 84, c, .. } if c >> 16 == 1 => self.pushes && self.analysis.kinds[(c & 0xffff) - 1].native(),
            V { opcode: 54, b: 37 | 47..=55 | 57, c, .. } => self.analysis.kinds[(c & 0xffff) + 2].native(),
            V { opcode: 54, b: 27, .. } => true,
            // It writes back whatever a continuation reads.
            V { opcode: 42, .. } => true,
            V { opcode: 60, .. } => self.conversion(pc).is_some(),
            V { opcode: 54, a, b, c } => (58..=77).contains(&b)
                && machine_read_kind(54, b, c) == Some(self.analysis.kinds[a]),
            _ => false,
        }
    }

    /// The literal in a register at `pc`, set by code that always runs before.
    fn literal(&self, pc: usize, mut register: usize) -> Option<&'a Constant> {
        let mut at = pc;
        while at > 0 && !self.joins[at] {
            at -= 1;
            let op = self.operation(at);
            if matches!(op, Operation::Jump { .. }) { return None; }
            if !writes(op).contains(&Some(register)) { continue; }
            match op {
                Operation::Value { opcode: 0, b, .. } => return self.program.constants.get(b),
                Operation::Value { opcode: 3, b, c: 0, .. } => register = b,
                _ => return None,
            }
        }
        None
    }

    /// The result of the store at `pc` is never observed. A hit leaves its old
    /// value alone, so that must not keep storage alive.
    fn ignores(&self, pc: usize, result: usize) -> bool {
        let store = |op| matches!(op, Operation::Value { opcode: 54, b: 27 | 37 | 47..=55 | 57, .. });
        result >= self.function.arity && store(self.operation(pc)) && self.function.blocks.iter().all(|block| {
            let mut read = false;
            reads(block.operation, |r| read |= r == result);
            !read && (!block.changes(result)
                || self.analysis.pure[block.pc] || store(block.operation))
        })
    }

    fn writer(&self, pc: usize) -> Option<Candidate> {
        let Operation::Value { opcode: 54, a: result, b: 27, c } = self.operation(pc) else { return None };
        let (base, a) = (c & 0xffff, self.analysis);
        if c >> 16 != 5 || !self.ignores(pc, result) { return None; }
        let kind = match self.literal(pc, base + 1)? {
            Constant::Number(kind) => *kind,
            Constant::Primitive { kind: 5 | 6, bits } => *bits as u32 as f64,
            _ => return None,
        };
        let tag = [2, 1, 0, 4, 3, 6, 5, 9, 10].into_iter().enumerate()
            .find(|&(at, _)| at as f64 == kind).map(|(_, tag)| tag).filter(|&tag| tag != 0)?;
        let &Constant::Bool(little) = self.literal(pc, base + 4)? else { return None };
        let exact = match a.kinds[base + 3] {
            Kind::Primitive(value) => value == tag,
            Kind::Number => tag == 10,
            _ => false,
        };
        let natives: Vec<_> = (base + 1..base + 5).filter(|&r| a.kinds[r].native()).collect();
        if !exact || !self.word(base + 2) || a.kinds[base].native() || a.dirty_at[pc].iter().any(|r| !natives.contains(r)) {
            return None;
        }
        let mask = natives.iter().fold(0, |mask, r| mask | 1 << (r - base));
        let mut site = Candidate {
            access: Access::Write(Writer { base, tag, little, natives: mask }), owner: self.owner(pc, base), class: Class::Writer,
            tail: crate::primitive::width(tag) / 8 - 1, keep: Vec::new(), spills: Vec::new(), copy: self.staged_view(pc, base),
        };
        natives.iter().all(|&r| self.operand(pc, r, &mut site)).then_some(site)
    }

    /// A result that no checked operation reads from the frame.
    fn result(&self, register: usize) -> bool {
        register >= self.function.arity && self.managed[register].is_empty()
            && self.analysis.kinds[register].native()
    }

    /// The same for an element, which a checked conversion or a scalar access
    /// may also read.
    fn converted(&self, pc: usize, register: usize, site: &mut Candidate) -> bool {
        register >= self.function.arity && self.analysis.kinds[register].native()
            && self.managed[register].iter().all(|&at| self.element(at))
            && self.written_back(pc, register, &mut site.keep, &mut site.spills)
    }

    fn conversion(&self, pc: usize) -> Option<Checked> {
        let checked = Checked::of(self.analysis, pc, self.operation(pc))?;
        (checked.to >= self.function.arity
            && self.analysis.dirty_at[pc].iter().all(|&r| checked.operands().any(|operand| operand == r)))
            .then_some(checked)
    }

    /// An operation whose operands are always in their locals. It leaves the
    /// state of an operand alone, so only the omitted write-back matters.
    fn cast(&self, pc: usize) -> Option<(Cast, Vec<(usize, usize)>)> {
        let checked = self.conversion(pc)?;
        let (mut keep, mut spills) = (Vec::new(), Vec::new());
        // A reader of the result that is no scalar access expects it in the
        // frame. The operation itself can read it in its next round.
        let readers = &self.managed[checked.to];
        if !readers.iter().all(|&at| self.element(at)) || !self.written_back(pc, checked.to, &mut keep, &mut spills) {
            return None;
        }
        if readers.contains(&pc) && !self.analysis.dirty_at[pc].contains(&checked.to) { spills.push((pc, checked.to)); }
        let cast = Cast { checked, kept: !readers.is_empty() };
        checked.operands().all(|r| self.loaded[r] && self.written_back(pc, r, &mut keep, &mut spills))
            .then_some((cast, spills))
    }

    fn word(&self, register: usize) -> bool {
        matches!(self.analysis.kinds[register], Kind::Primitive(1..=6))
    }

    fn access(&self, pc: usize) -> Option<Candidate> {
        use Operation::Value as V;
        let (f, a) = (self.function, self.analysis);
        if let Some(site) = self.length(pc).or_else(|| self.writer(pc)) { return Some(site); }
        let lane = |kind: Kind| match kind {
            Kind::Primitive(tag @ 1..=9) if f.bindings.primitive_lists => Some(tag),
            Kind::Number => Some(10),
            _ => None,
        };
        let (receiver, index, destination, mode, class, tail, operands) = match self.operation(pc) {
            V { opcode: 54, a: dst, b: code @ 58..=77, c }
                if machine_read_kind(54, code, c) == Some(a.kinds[dst]) =>
            {
                let base = c & 0xffff;
                if code < 68 {
                    let tag = (code - 57) as u8;
                    (base, base + 1, dst, Mode::MachineView(tag, None), Class::View(tag), 0, 1)
                } else {
                    let tag = (code - 67) as u8;
                    if a.kinds[base + 2] != Kind::Bool { return None; }
                    (base, base + 1, dst, Mode::MachineOffset(tag, None), Class::Bytes,
                        crate::primitive::width(tag) / 8 - 1, 2)
                }
            }
            V { opcode: 54, a: ignored, b: code @ (37 | 47..=55 | 57), c } if c >> 16 == 3 => {
                let base = c & 0xffff;
                let tag = Transform::machine_output(code, a.kinds[base + 2])?;
                if !self.ignores(pc, ignored) { return None; }
                (base, base + 1, base + 2, Mode::MachineStore(tag, a.kinds[base + 2]), Class::Store(tag), 0, 2)
            }
            V { opcode: 81, a: dst, b: receiver, c: index } => {
                let &(checked, rep) = a.read_checks.get(&(pc + 1))?;
                if checked != dst || rep_kind(rep) != a.kinds[dst] || !a.buffer_reads[pc]
                    || self.operation(pc + 1) != Operation::ProvenUnwrap
                { return None; }
                let tag = lane(a.kinds[dst])?;
                (receiver, index, dst, Mode::MachineList(tag), Class::List(tag), 0, 1)
            }
            V { opcode: 82, a: receiver, b: index, c: value } => {
                let tag = lane(a.kinds[value])?;
                if index == value { return None; }
                (receiver, index, value, Mode::ListStore(tag, 0), Class::List(tag), 0, 1)
            }
            _ => return None,
        };
        let store = matches!(mode, Mode::MachineStore(..) | Mode::ListStore(..));
        let mut natives: Vec<_> = (index..index + operands).collect();
        if store && !natives.contains(&destination) { natives.push(destination); }
        if a.kinds[receiver].native() || !self.word(index) || natives.contains(&receiver)
            || !store && natives.contains(&destination)
            || a.dirty_at[pc].iter().any(|r| !natives.contains(r))
        { return None; }
        let read = Read {
            pc, pair: None, alias: None, length: None, copy: None, receiver, destination, index,
            index_type: "i32", bounded: false, mode,
        };
        let mut site = Candidate {
            access: Access::Element(read), owner: self.owner(pc, receiver), class, tail,
            keep: Vec::new(), spills: Vec::new(),
            copy: if class.list() { None } else { self.staged_view(pc, receiver) },
        };
        ((store || self.converted(pc, destination, &mut site))
            && natives.iter().all(|&r| self.operand(pc, r, &mut site))).then_some(site)
    }

    fn length(&self, pc: usize) -> Option<Candidate> {
        use Operation::Value as V;
        let (receiver, destination, selector) = match self.operation(pc) {
            // Text has its own inline length.
            V { opcode: 84, a, b, c: 0 } if self.function.verified_tags[b] != Some(3) => (b, a, 84),
            V { opcode: 54, a, b: b @ (3 | 4), c } if c >> 16 == 1 => (c & 0xffff, a, b),
            _ => return None,
        };
        if self.analysis.kinds[destination] != Kind::Primitive(6) || !self.result(destination)
            || self.analysis.kinds[receiver].native() || !self.analysis.dirty_at[pc].is_empty()
        { return None; }
        Some(Candidate {
            access: Access::Length(destination), owner: self.owner(pc, receiver), class: Class::Length(selector),
            tail: 0, keep: Vec::new(), spills: Vec::new(), copy: None,
        })
    }

    fn managed_element(&self, pc: usize, spills: &mut BTreeSet<(usize, usize)>) -> Option<Element> {
        let Operation::Value { opcode: opcode @ (81 | 83), a: destination, b: receiver, c: index } = self.operation(pc) else { return None };
        let a = self.analysis;
        // Text has its own inline character read.
        if a.kinds[destination].native() || a.kinds[receiver].native() || a.buffer_reads[pc]
            || self.function.verified_tags[receiver] == Some(3)
            || a.kinds[index] != Kind::UInt32 && !self.word(index) || !self.loaded[index]
            || a.dirty_at[pc].iter().any(|&r| r != index)
        { return None; }
        let (mut keep, mut written) = (Vec::new(), Vec::new());
        if !self.written_back(pc, index, &mut keep, &mut written) { return None; }
        spills.extend(written);
        let place = Place::Index { register: index, kind: a.kinds[index] };
        Some(Element { destination, receiver, place, optional: opcode == 83, opened: None })
    }

    /// FIELD_GET of a reference. A text has its own form.
    fn managed_field(&self, pc: usize) -> Option<Element> {
        let Operation::Value { opcode: 73, a: destination, b: receiver, c } = self.operation(pc) else { return None };
        let a = self.analysis;
        if c >> 16 & 255 != 13 || a.kinds[destination].native() || a.kinds[receiver].native()
            || self.function.verified_tags[destination] == Some(3)
            || a.buffer_reads[pc] || a.property_reads[pc] || !a.dirty_at[pc].is_empty()
        { return None; }
        Some(Element { destination, receiver, place: Place::Field(c), optional: false, opened: None })
    }

    fn push(&self, pc: usize, spills: &mut BTreeSet<(usize, usize)>) -> Option<Push> {
        let Operation::Value { opcode: 84, a: count, b: receiver, c } = self.operation(pc) else { return None };
        let value = (c & 0xffff).checked_sub(1)?;
        let a = self.analysis;
        if c >> 16 != 1 || a.kinds[receiver].native() || !matches!(a.kinds[value], Kind::Number | Kind::UInt32 | Kind::Primitive(1..=9))
            || self.function.verified_tags[count] != Some(11) || self.read(count) || !self.loaded[value]
            || a.dirty_at[pc].iter().any(|&r| r != value)
        { return None; }
        let (mut keep, mut written) = (Vec::new(), Vec::new());
        if !self.written_back(pc, value, &mut keep, &mut written) { return None; }
        spills.extend(written);
        Some(Push { receiver, value })
    }

    fn read(&self, register: usize) -> bool {
        let mut found = false;
        for block in &self.function.blocks { self.function.frame_reads(block.pc, |r| found |= r == register); }
        found
    }

    /// A push, length write or store that cannot change the list of this owner.
    fn changes_another(&self, operation: Operation, owner: usize) -> bool {
        match operation {
            Operation::Value { opcode: 84, b, c, .. } => c != 0 && self.made.distinct(b, owner),
            Operation::Value { opcode: 82, a, .. } => self.made.distinct(a, owner),
            _ => false,
        }
    }

    /// Before which instructions a window is open on every path, given those
    /// that close it and those that open it again when they succeed.
    fn open(&self, closing: &BTreeSet<usize>, opens: impl Fn(usize) -> bool) -> Vec<bool> {
        let blocks = &self.function.blocks;
        let mut before = vec![None; blocks.len()];
        let mut work = Vec::new();
        let mut join = |work: &mut Vec<usize>, pc: usize, open: bool| {
            let merged = before[pc].map_or(open, |old| old && open);
            if before[pc] != Some(merged) {
                before[pc] = Some(merged);
                work.push(pc);
            }
            merged
        };
        for &pc in std::iter::once(&0).chain(&self.analysis.resumes) { join(&mut work, pc, false); }
        while let Some(pc) = work.pop() {
            let kept = join(&mut work, pc, true) && !closing.contains(&pc);
            if let Some(catch) = blocks[pc].catch { join(&mut work, catch.block, kept); }
            let kept = kept || opens(pc);
            crate::values::successors(self.function, pc, |next| { join(&mut work, next, kept); });
        }
        before.into_iter().map(|open| open == Some(true)).collect()
    }

    /// PCs before which a window on this owner must be closed. An AWAIT can
    /// drop the owner, and another job can run before the body continues. A
    /// staged load closes the window itself, if it does replace the owner.
    fn closing(&self, owner: usize, class: Class, stores: &BTreeSet<usize>) -> BTreeSet<usize> {
        let mut result = BTreeSet::new();
        for block in &self.function.blocks {
            let pc = block.pc;
            if matches!(block.operation, Operation::Value { opcode: 42, .. })
                || block.changes(owner) && self.staged.load(pc).is_none() || self.moved(pc, owner) || self.released(pc, owner)
                || class.list() && !self.analysis.pure[pc] && !stores.contains(&pc)
                    && !keeps_lists(self.program, block.operation) && !self.changes_another(block.operation, owner)
            {
                result.insert(pc);
            }
        }
        result
    }

    /// The closing PCs from which an access of the window can come next.
    /// Another change before each access closes the window in time. Loops
    /// share the registers of short copies, and a strip cannot contain a
    /// group that closes a window.
    fn needed(&self, closing: BTreeSet<usize>, sites: impl Iterator<Item = usize>) -> BTreeSet<usize> {
        let mut result = BTreeSet::new();
        let mut open = vec![false; self.function.blocks.len()];
        let mut work: Vec<_> = sites.collect();
        for &pc in &work { open[pc] = true; }
        while let Some(pc) = work.pop() {
            for &from in &self.predecessors[pc] {
                if closing.contains(&from) { result.insert(from); }
                else if !std::mem::replace(&mut open[from], true) { work.push(from); }
            }
        }
        result
    }
}

/// A read of a managed element with a native index.
#[derive(Clone, Copy)]
pub(in crate::scalar) struct Loan {
    pub destination: usize,
    pub receiver: usize,
    pub index: usize,
    pub kind: Kind,
    /// It also opens a window on the element, a list or a view of numbers.
    pub opens: bool,
}

/// The lists behind the elements that native code borrows (`scalar/borrows.rs`).
pub(in crate::scalar) struct Owners<'a>(Plan<'a>);

impl<'a> Owners<'a> {
    pub fn new(program: &'a Program, function: &'a Function, analysis: &'a Analysis, staged: &'a Staged) -> Self {
        Self(Plan::new(program, function, analysis, staged, vec![false; function.blocks.len()]))
    }

    /// The register whose list the receiver slot holds at `pc`.
    pub fn of(&self, pc: usize, receiver: usize) -> usize {
        self.0.owner(pc, receiver)
    }

    /// PCs before which every element of the list in `owner` must have an
    /// owner of its own. `stores` are the indexed stores that write in place.
    /// Such a store never writes to a list of references. A new record can
    /// take the place of an element at once, and not just with its store.
    pub fn closing(&self, owner: usize, stores: &BTreeSet<usize>) -> BTreeSet<usize> {
        let mut result = self.0.closing(owner, Class::Length(84), stores);
        let placed: Vec<_> = result.iter().copied().filter(|&pc| pc > 0
            && matches!(self.0.operation(pc), Operation::Value { opcode: 82, .. })
            && matches!(self.0.operation(pc - 1), Operation::Value { opcode: 72, .. })).collect();
        result.extend(placed.into_iter().map(|pc| pc - 1));
        result
    }

    /// Some path from the read at `pc` leads back to it without a closing one.
    pub fn repeats(&self, pc: usize, closing: &BTreeSet<usize>) -> bool {
        let mut seen = vec![false; self.0.function.blocks.len()];
        let mut work = Vec::new();
        successors(self.0.function, pc, |next| work.push(next));
        while let Some(at) = work.pop() {
            if closing.contains(&at) { continue; }
            if at == pc { return true; }
            if std::mem::replace(&mut seen[at], true) { continue; }
            successors(self.0.function, at, |next| work.push(next));
        }
        false
    }

    pub fn needed(&self, closing: &BTreeSet<usize>, sites: impl Iterator<Item = usize>) -> BTreeSet<usize> {
        self.0.needed(closing.clone(), sites)
    }
}

/// Neither resizes nor replaces any list, directly or through a call. A Map,
/// a Set, a cell and a record store references to lists, never their elements,
/// and releasing a value runs no application code. Neither does an operator,
/// a conversion to text, a search or a property read, whatever the types of
/// its operands. A text operation reads texts, and a copy is a new list.
pub(in crate::scalar) fn keeps_lists(p: &Program, operation: Operation) -> bool {
    use Operation::Value as V;
    call(p, operation).lists || matches!(operation,
        V { opcode: 0..=13 | 17 | 37..=39 | 48 | 49 | 60 | 67..=70 | 72..=74 | 81 | 83 | 85 | 86, .. } | V { opcode: 84, c: 0, .. }
        | V { opcode: 55, b: 1 | 3..=5 | 10 | 12..=14 | 16 | 32..=44 | 64..=79 | 96..=115 | 160..=173 | 175..=177 | 211 | 214..=218
            | 225 | 236 | 237, .. }
        | V { opcode: 54, b: 3 | 4 | 27 | 37 | 47..=55 | 57..=77, .. }
        | Operation::Branch { .. } | Operation::Jump { .. } | Operation::Poll
        | Operation::ProvenUnwrap | Operation::KnownTagTest { .. } | Operation::Return { .. })
}

impl Windows {
    pub(super) fn plan(
        program: &Program, function: &Function, analysis: &Analysis, staged: &Staged, taken: impl Fn(usize) -> bool,
    ) -> Self {
        let mut result = Self::default();
        if !function.bindings.machine_numbers || !eligible(function) { return result; }
        let taken = (0..function.blocks.len()).map(taken).collect();
        let plan = Plan::new(program, function, analysis, staged, taken);
        let mut found: BTreeMap<usize, Candidate> = (0..function.blocks.len())
            .filter(|&pc| !analysis.pure[pc] && !plan.taken[pc])
            .filter_map(|pc| Some((pc, plan.access(pc)?))).collect();
        for pc in (0..function.blocks.len()).filter(|&pc| !analysis.pure[pc] && !plan.taken[pc]) {
            if result.casts.len() == function.share(MAX_SITES) { break; }
            if let Some((cast, spills)) = plan.cast(pc) {
                result.casts.insert(pc, cast);
                result.spills.extend(spills);
            }
        }
        for pc in (0..function.blocks.len()).filter(|&pc| !analysis.pure[pc] && !plan.taken[pc]) {
            let element = plan.managed_element(pc, &mut result.spills).or_else(|| plan.managed_field(pc));
            if let Some(element) = element { result.elements.insert(pc, element); }
        }
        if plan.pushes {
            for pc in (0..function.blocks.len()).filter(|&pc| !analysis.pure[pc] && !plan.taken[pc]) {
                if let Some(push) = plan.push(pc, &mut result.spills) { result.pushes.insert(pc, push); }
            }
        }
        if found.is_empty() { return result; }
        // One window serves the reads and writes of a view. An ordinary and a
        // clamped byte array read alike, so their reads keep a window of their own.
        let written: BTreeMap<usize, u8> = found.values().filter_map(|site| match site.class {
            Class::Store(tag) if tag & TRANSFORM_NUMERIC != 0 => Some((site.owner, tag)),
            _ => None,
        }).collect();
        for site in found.values_mut() {
            let (Class::View(kind @ 2..), Some(&tag)) = (site.class, written.get(&site.owner)) else { continue };
            if VIEW_ELEMENTS[usize::from(Class::view(tag))] == kind { site.class = Class::Store(tag); }
        }

        let mut loops: Vec<(usize, usize)> = function.blocks.iter()
            .flat_map(|b| target(b.operation).into_iter().chain(b.catch.map(|catch| catch.block))
                .filter(|&to| to <= b.pc).map(|to| (to, b.pc))).collect();
        loops.sort_unstable_by_key(|&(head, latch)| latch - head);
        let innermost = |pc: usize| loops.iter().find(|&&(head, latch)| (head..=latch).contains(&pc)).copied();
        let stores = |found: &BTreeMap<usize, Candidate>| -> BTreeSet<usize> {
            found.iter().filter(|(_, site)| site.access.list_store()).map(|(&pc, _)| pc).collect()
        };
        let keys = |found: &BTreeMap<usize, Candidate>| -> Vec<(usize, Class)> {
            let mut keys: Vec<_> = Vec::new();
            for site in found.values() {
                if !keys.contains(&(site.owner, site.class)) { keys.push((site.owner, site.class)); }
            }
            keys
        };
        // An access repays its window in a loop that never closes it, or in
        // a long straight sequence. The operation that stores the owner opens
        // one window on it without another call, which any access repays.
        let all = stores(&found);
        let keyed = keys(&found);
        let first = |owner: usize| keyed.iter().filter(|key| key.0 == owner && key.1.want().is_some())
            .map(|key| key.1).max_by_key(|class| matches!(class, Class::Store(_)));
        let mut reached = BTreeSet::new();
        for &(owner, class) in &keyed {
            let closing = plan.closing(owner, class, &all);
            let first = first(owner);
            let opened = Some(class) == first || first.is_some_and(|first| first.length() == class);
            let elements = &result.elements;
            // A skipped load leaves the window as it is.
            let opens = |pc: usize| opened && elements.get(&pc).is_some_and(|element| element.opens(owner))
                && !closing.iter().any(|&at| staged.survives(pc, at));
            let of = |site: &Candidate| (site.owner, site.class) == (owner, class);
            if opened && elements.values().any(|element| element.opens(owner)) {
                let replaced = closing.iter().copied().chain(staged.loads_of(owner)).collect();
                let open = plan.open(&replaced, opens);
                reached.extend(found.iter().filter(|(&pc, site)| of(site) && open[pc]).map(|(&pc, _)| pc));
            }
            let open = |pc: usize| reached.contains(&pc) || innermost(pc)
                .is_some_and(|(head, latch)| closing.range(head..=latch).all(|&at| opens(at)));
            let mut hot = 0;
            let mut straight = 0;
            for (&pc, _) in found.iter().filter(|(_, site)| of(site)) {
                hot += usize::from(open(pc));
                straight += usize::from(innermost(pc).is_none());
            }
            let sequence = hot == 0 && straight >= MIN_STRAIGHT;
            found.retain(|&pc, site| !of(site) || if sequence { innermost(pc).is_none() } else { open(pc) });
        }
        // The deepest loops come first if there is no room for all of them.
        let mut order: Vec<usize> = found.keys().copied().collect();
        if found.len() > function.share(MAX_SITES) || keys(&found).len() > function.share(MAX_WINDOWS) {
            let depth = |pc: usize| loops.iter().filter(|&&(head, latch)| (head..=latch).contains(&pc))
                .map(|&(head, _)| head).collect::<BTreeSet<_>>().len();
            order.sort_by_key(|&pc| std::cmp::Reverse(depth(pc)));
        }
        for pc in order {
            if result.sites.len() == function.share(MAX_SITES) { break; }
            let site = found.remove(&pc).expect("a planned access");
            let window = result.windows.iter().position(|w| (w.owner, w.class) == (site.owner, site.class));
            let window = match window {
                Some(window) => window,
                None if result.windows.len() == function.share(MAX_WINDOWS) => continue,
                None => {
                    result.windows.push(Window { owner: site.owner, class: site.class, name: pc, limits: Vec::new() });
                    result.windows.len() - 1
                }
            };
            let limit = result.windows[window].limit(site.tail, pc);
            // Another list window can close at a checked store that misses.
            let open = reached.contains(&pc) && !site.class.list();
            if let Some(copy) = site.copy { result.copies.insert(copy.pc); }
            let word = site.access.index().map_or(Kind::Dynamic, |index| analysis.kinds[index]);
            result.sites.insert(pc, Site { access: site.access, word, window, limit, keep: site.keep, copy: site.copy, open });
            result.spills.extend(site.spills);
        }
        // Close every window at the exact set of accesses that remain.
        let stores = result.list_stores();
        for (index, window) in result.windows.iter().enumerate() {
            let sites = result.sites.iter().filter(|(_, site)| site.window == index).map(|(&pc, _)| pc);
            for pc in plan.needed(plan.closing(window.owner, window.class, &stores), sites) {
                let group = analysis.groups.partition_point(|&(start, _)| start <= pc) - 1;
                result.closes.entry(analysis.groups[group].0).or_default().insert(index);
            }
            for pc in staged.loads_of(window.owner) { result.replaced.entry(pc).or_default().push(index); }
        }
        for element in result.elements.values_mut() {
            let of = |window: &&Window| element.opens(window.owner) && window.class.want().is_some();
            let class = result.windows.iter().filter(of).map(|window| window.class)
                .max_by_key(|class| matches!(class, Class::Store(_)));
            let Some(class) = class else { continue };
            let on = |class: Class| result.windows.iter()
                .position(|window| (window.owner, window.class) == (element.destination, class));
            element.opened = Some(Opened { window: on(class).unwrap(), want: class.want().unwrap(), length: on(class.length()) });
        }
        result
    }

    pub(super) fn is_empty(&self) -> bool {
        self.windows.is_empty()
    }

    pub(super) fn contains(&self, pc: usize) -> bool {
        self.opens(pc) || self.casts.contains_key(&pc)
    }

    /// Checked operations whose native form reads its operands from locals.
    pub(super) fn consumers(&self) -> impl Iterator<Item = usize> + '_ {
        self.casts.keys().chain(self.sites.keys()).chain(self.pushes.keys()).copied()
            .chain(self.elements.iter().filter(|(_, element)| element.index().is_some()).map(|(&pc, _)| pc))
    }

    pub(super) fn copies(&self, pc: usize) -> bool {
        self.copies.contains(&pc)
    }

    /// The register that a miss at `pc` copies before its checked operation.
    pub(super) fn source(&self, pc: usize) -> Option<usize> {
        self.sites.get(&pc)?.copy.map(|copy| copy.source)
    }

    pub(super) fn casts(&self, pc: usize) -> bool {
        self.casts.contains_key(&pc)
    }

    /// A success of the checked operation at `pc` continues in `pin`.
    pub(super) fn opens(&self, pc: usize) -> bool {
        self.sites.contains_key(&pc)
    }

    pub(super) fn read(&self, pc: usize) -> Option<Read> {
        match self.sites.get(&pc)?.access {
            Access::Element(read) => Some(read),
            Access::Write(_) | Access::Length(_) => None,
        }
    }

    pub(super) fn view_store(&self, pc: usize) -> bool {
        self.sites.get(&pc).is_some_and(|site| match site.access {
            Access::Element(read) => read.writes_view(),
            Access::Write(_) => true,
            Access::Length(_) => false,
        })
    }

    pub(super) fn spills(&self) -> &BTreeSet<(usize, usize)> {
        &self.spills
    }

    /// The native operand that a helper takes by value and not from the frame.
    pub(super) fn argument(&self, pc: usize) -> Option<usize> {
        self.elements.get(&pc).and_then(Element::index).or_else(|| self.pushes.get(&pc).map(|push| push.value))
    }

    /// The checked push at `pc`. A success continues at the next PC.
    pub(super) fn push(&self, out: &mut String, pc: usize, kinds: &[Kind]) -> bool {
        let Some(&Push { receiver, value }) = self.pushes.get(&pc) else { return false };
        let kind = match kinds[value] {
            Kind::Primitive(kind) => kind,
            _ => 10,
        };
        writeln!(out, "  %push_value_{pc} = load {}, ptr %r{value}", kinds[value].llvm()).unwrap();
        let bits = crate::scalar::scalar_bits(out, kinds[value], &format!("%push_value_{pc}"), &format!("push_{pc}"));
        let status = format!("pushed_{pc}");
        writeln!(out, "  %{status} = call i32 @uvm_aot_seq_push_bits(ptr %ctx, i32 {receiver}, i32 {kind}, i64 {bits})").unwrap();
        crate::scalar::fast_status(out, &status, &status, &format!("pc_{}", pc + 1));
        true
    }

    /// Element and field reads that can also open a record, with its register.
    pub(super) fn records(&self) -> BTreeMap<usize, usize> {
        self.elements.iter().filter(|(_, element)| element.opened.is_none())
            .map(|(&pc, element)| (pc, element.destination)).collect()
    }

    /// The field read at `pc` opens a window on the view that it stores.
    pub(super) fn opens_field(&self, pc: usize) -> bool {
        self.elements.get(&pc).is_some_and(|element| element.opened.is_some() && matches!(element.place, Place::Field(_)))
    }

    /// The element reads whose value native code can borrow from the list.
    pub(super) fn loans(&self) -> BTreeMap<usize, Loan> {
        self.elements.iter().filter_map(|(&pc, element)| {
            let Place::Index { register: index, kind } = element.place else { return None };
            Some((pc, Loan {
                destination: element.destination, receiver: element.receiver, index, kind, opens: element.opened.is_some(),
            }))
        }).collect()
    }

    /// Open the window on the borrowed element at `pc`, which the list has at `place`.
    pub(super) fn lend(&self, out: &mut String, pc: usize, place: &str) {
        let Some(Element { opened: Some(opened), .. }) = self.elements.get(&pc) else { return };
        writeln!(out, "  call void @uvm_aot_slot_open(ptr %ctx, ptr {place}, i32 {}, ptr %element)", opened.want).unwrap();
        self.keep(out, ("lent", pc), opened);
    }

    /// Fill the window that a helper has opened in `%element`.
    fn keep(&self, out: &mut String, (name, pc): (&str, usize), opened: &Opened) {
        let window = &self.windows[opened.window];
        writeln!(out, "  %{name}_base_{pc} = load ptr, ptr %element
  %{name}_end_{pc} = getelementptr {{ ptr, i32 }}, ptr %element, i32 0, i32 1
  %{name}_length_{pc} = load i32, ptr %{name}_end_{pc}
  store ptr %{name}_base_{pc}, ptr %byte_base_{window}
  store i1 true, ptr %byte_seen_{window}", window = window.name).unwrap();
        for (_, slot) in window.limits.iter().chain(opened.length.iter().flat_map(|&at| &self.windows[at].limits)) {
            writeln!(out, "  store i32 %{name}_length_{pc}, ptr %byte_len_{slot}").unwrap();
        }
    }

    /// Indexed stores that write to a compact list in place unless they miss.
    pub(super) fn list_stores(&self) -> BTreeSet<usize> {
        self.sites.iter().filter(|(_, site)| site.access.list_store()).map(|(&pc, _)| pc).collect()
    }

    /// The checked element or field read at `pc`. A success continues at
    /// `after`. A field without anything to open keeps its ordinary form.
    pub(super) fn read_element(&self, out: &mut String, pc: usize, layout: Option<usize>, after: &str) -> bool {
        let Some(&Element { destination, receiver, place, optional, opened }) = self.elements.get(&pc) else { return false };
        let want = opened.map_or(layout.unwrap_or(0) as u32, |opened| opened.want);
        let next = if want == 0 { after.to_owned() } else { format!("element_open_{pc}") };
        match place {
            Place::Field(_) if want == 0 => return false,
            Place::Field(operand) => writeln!(out,
                "  %element_{pc} = call i32 @uvm_aot_field_get_open(ptr %ctx, i32 {destination}, i32 {receiver}, i32 {operand}, i32 {want}, ptr %element)").unwrap(),
            Place::Index { register, kind } => {
                let unsigned = matches!(kind, Kind::UInt32 | Kind::Primitive(5));
                let target = destination as u32 | if unsigned { OPEN_UNSIGNED } else { 0 } | if optional { OPEN_OPTIONAL } else { 0 };
                load_index(out, "element_at", pc, register, kind);
                writeln!(out, "  %element_{pc} = call i32 @uvm_aot_seq_get_open(ptr %ctx, i32 {target}, i32 {receiver}, i32 %element_at_{pc}, i32 {want}, ptr %element)").unwrap();
            }
        }
        crate::scalar::fast_status(out, &format!("element_{pc}"), &format!("element_{pc}"), &next);
        if want == 0 { return true; }
        writeln!(out, "element_open_{pc}:").unwrap();
        if let Some(opened) = opened {
            self.keep(out, ("element", pc), &opened);
        } else {
            writeln!(out, "  %element_base_{pc} = load ptr, ptr %element").unwrap();
            crate::scalar::keep_view(out, &format!("element_{pc}"), destination, want, &format!("%element_base_{pc}"));
        }
        writeln!(out, "  br label %{after}").unwrap();
        true
    }

    pub(super) fn entry(&self, out: &mut String) {
        if !self.elements.is_empty() { writeln!(out, "  %element = alloca {{ ptr, i32 }}").unwrap(); }
        for window in &self.windows {
            let name = window.name;
            writeln!(out, "  %byte_base_{name} = alloca ptr\n  %byte_seen_{name} = alloca i1\n  store i1 false, ptr %byte_seen_{name}").unwrap();
            for &(_, slot) in &window.limits {
                writeln!(out, "  %byte_len_{slot} = alloca i32\n  store i32 0, ptr %byte_len_{slot}").unwrap();
            }
        }
    }

    fn close(&self, out: &mut String, window: usize) {
        let window = &self.windows[window];
        for &(_, slot) in &window.limits {
            writeln!(out, "  store i32 0, ptr %byte_len_{slot}").unwrap();
        }
        writeln!(out, "  store i1 false, ptr %byte_seen_{}", window.name).unwrap();
    }

    /// Close windows before the group at `start` runs.
    pub(super) fn reset(&self, out: &mut String, start: usize) {
        for &window in self.closes.get(&start).into_iter().flatten() {
            self.close(out, window);
        }
    }

    /// Close the windows of the register that the staged load at `pc` replaces.
    pub(super) fn replace(&self, out: &mut String, pc: usize) {
        for &window in self.replaced.get(&pc).into_iter().flatten() { self.close(out, window); }
    }

    pub(super) fn closes(&self, start: usize) -> bool {
        self.closes.contains_key(&start)
    }

    pub(super) fn bound(&self, pc: usize) -> Option<super::Bound> {
        if self.casts.contains_key(&pc) { return Some(super::Bound::Value); }
        let site = self.sites.get(&pc)?;
        let slot = format!("byte_len_{}", site.limit);
        // A narrow index wraps around, so it has no range over several passes.
        Some(match site.access.index().filter(|_| matches!(site.word, Kind::Primitive(5 | 6))) {
            Some(index) => super::Bound::Index { slot, index },
            None => super::Bound::Nonzero(slot),
        })
    }

    /// The slot that holds the result of the length operation at `pc`.
    pub(super) fn length(&self, pc: usize) -> Option<usize> {
        self.sites.get(&pc).filter(|site| matches!(site.access, Access::Length(_))).map(|site| site.limit)
    }

    pub(super) fn unaligned(&self, pc: usize) -> Option<(String, u32, bool)> {
        let site = self.sites.get(&pc)?;
        let (width, scaled) = match site.access {
            Access::Element(read) => read.unaligned()?,
            Access::Write(Writer { tag, .. }) => (crate::primitive::width(tag) / 8, false),
            Access::Length(_) => return None,
        };
        if width == 1 { return None; }
        Some((format!("byte_base_{}", self.windows[site.window].name), width.min(4), scaled))
    }

    /// The native form of the operation at `pc`, without a charge. A `test`
    /// leaves for `byte_checked_{pc}` first.
    pub(super) fn hit(&self, out: &mut String, pc: usize, test: bool) -> bool {
        if let Some(cast) = self.casts.get(&pc) {
            cast.checked.hit(out, pc, cast.kept);
            return true;
        }
        let Some(site) = self.sites.get(&pc) else { return false };
        let slot = site.limit;
        match site.access {
            Access::Length(to) => {
                writeln!(out, "  %byte_limit_{pc} = load i32, ptr %byte_len_{slot}").unwrap();
                if test { self.test(out, pc, "ne", &format!("%byte_limit_{pc}, 0")); }
                writeln!(out, "  store i32 %byte_limit_{pc}, ptr %r{to}\n  store i1 false, ptr %dirty_{to}").unwrap();
            }
            Access::Element(_) | Access::Write(_) => {
                load_index(out, "byte_index", pc, site.access.index().unwrap(), site.word);
                if test {
                    writeln!(out, "  %byte_limit_{pc} = load i32, ptr %byte_len_{slot}").unwrap();
                    self.test(out, pc, "ult", &format!("%byte_index_{pc}, %byte_limit_{pc}"));
                }
                let name = self.windows[site.window].name;
                match site.access {
                    Access::Element(read) => read.hit(out, name),
                    Access::Write(write) => write.hit(out, pc, name),
                    Access::Length(_) => unreachable!(),
                }
                for register in &site.keep {
                    writeln!(out, "  store i1 true, ptr %dirty_{register}").unwrap();
                }
            }
        }
        true
    }

    fn test(&self, out: &mut String, pc: usize, code: &str, operands: &str) {
        writeln!(out, "  %byte_inside_{pc} = icmp {code} i32 {operands}
  br i1 %byte_inside_{pc}, label %byte_load_{pc}, label %byte_checked_{pc}{}
byte_load_{pc}:", super::LIKELY).unwrap();
    }

    /// The whole access before the checked operation at `pc`.
    pub(super) fn emit(&self, out: &mut String, pc: usize, borrows: &Borrows) -> bool {
        if !self.contains(pc) { return false; }
        writeln!(out, "  ; silicts-pc {pc}").unwrap();
        self.hit(out, pc, true);
        writeln!(out, "  %byte_charge_{pc} = load i32, ptr %pending
  %byte_count_{pc} = add i32 %byte_charge_{pc}, 1
  store i32 %byte_count_{pc}, ptr %pending
  br label %pc_{}
byte_checked_{pc}:", pc + 1).unwrap();
        if let Some(StagedView { slot, source, .. }) = self.sites.get(&pc).and_then(|site| site.copy) {
            borrows.before(out, pc);
            let status = format!("byte_owner_{pc}");
            writeln!(out, "  store i32 {pc}, ptr %position_pc, !alias.scope !2
  %{status} = call i32 @uvm_aot_move(ptr %ctx, i32 {slot}, i32 {source}, i32 0)").unwrap();
            crate::scalar::fast_status(out, &status, &status, &format!("byte_owned_{pc}"));
            writeln!(out, "byte_owned_{pc}:").unwrap();
        }
        if self.sites.get(&pc).is_some_and(|site| site.access.list_store()) {
            // The checked store can append and move this list. Another owner
            // may hold the same one.
            for (index, window) in self.windows.iter().enumerate() {
                if window.class.list() { self.close(out, index); }
            }
        }
        true
    }

    /// Open the window once after a successful checked access.
    pub(super) fn pin(&self, out: &mut String, pc: usize) -> bool {
        let Some(site) = self.sites.get(&pc) else { return false };
        if site.open {
            writeln!(out, "byte_pin_{pc}:\n  br label %pc_{}", pc + 1).unwrap();
            return true;
        }
        let window = &self.windows[site.window];
        let name = window.name;
        let receiver = match site.access {
            Access::Element(read) => read.receiver,
            Access::Write(write) => write.base,
            Access::Length(from) => {
                writeln!(out, "byte_pin_{pc}:
  %window_len_{pc} = load i32, ptr %r{from}
  store i32 %window_len_{pc}, ptr %byte_len_{}
  br label %pc_{}", site.limit, pc + 1).unwrap();
                return true;
            }
        };
        let (helper, kind) = match window.class {
            Class::View(tag) => ("machine_view", format!("i32 {tag}, ")),
            Class::Bytes => ("byte", String::new()),
            Class::Writer => ("byte_store", String::new()),
            Class::List(10) => ("number", String::new()),
            Class::List(tag) => ("lane_list", format!("i32 {tag}, ")),
            Class::Length(_) => unreachable!("no element window"),
            Class::Store(tag) => ("numeric", format!("i32 {}, ", Class::view(tag))),
        };
        writeln!(out, "byte_pin_{pc}:
  %byte_known_{pc} = load i1, ptr %byte_seen_{name}
  br i1 %byte_known_{pc}, label %pc_{next}, label %byte_resolve_{pc}
byte_resolve_{pc}:
  store i1 true, ptr %byte_seen_{name}
  %byte_window_{pc} = call ptr @uvm_aot_{helper}_window(ptr %ctx, i32 {}, {kind}ptr %window_len)
  %window_len_{pc} = load i32, ptr %window_len
  store ptr %byte_window_{pc}, ptr %byte_base_{name}", receiver, next = pc + 1).unwrap();
        for &(tail, slot) in &window.limits {
            if tail == 0 {
                writeln!(out, "  store i32 %window_len_{pc}, ptr %byte_len_{slot}").unwrap();
                continue;
            }
            // Count the offsets at which a whole access fits.
            writeln!(out, "  %offset_short_{pc}_{tail} = icmp ult i32 %window_len_{pc}, {tail}
  %offset_bound_{pc}_{tail} = sub i32 %window_len_{pc}, {tail}
  %offset_limit_{pc}_{tail} = select i1 %offset_short_{pc}_{tail}, i32 0, i32 %offset_bound_{pc}_{tail}
  store i32 %offset_limit_{pc}_{tail}, ptr %byte_len_{slot}").unwrap();
        }
        writeln!(out, "  br label %pc_{}", pc + 1).unwrap();
        true
    }
}

impl Window {
    fn limit(&mut self, tail: u32, pc: usize) -> usize {
        if let Some(&(_, slot)) = self.limits.iter().find(|&&(t, _)| t == tail) { return slot; }
        self.limits.push((tail, pc));
        pc
    }
}

#[cfg(test)]
#[path = "../scalar/tests/shared_windows.rs"]
mod tests;
