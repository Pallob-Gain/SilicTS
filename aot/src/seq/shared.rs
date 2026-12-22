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
use super::{eligible, target, Mode, Read, Transform};
use crate::ir::{Function, Operation, Program};
use crate::scalar::{machine, machine_read_kind, rep_kind, Analysis, Kind};
use crate::values::{reads, writes};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;
use uvm_runtime::aot::{Constant, TRANSFORM_NUMERIC};

/// Limits on the code and native locals added to one function.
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
    window: usize,
    limit: usize,
    /// Native operands that another checked operation still reads from the frame.
    keep: Vec<usize>,
}

#[derive(Clone, Copy)]
enum Access {
    Element(Read),
    Write(Writer),
    /// The register that receives the length.
    Length(usize),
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

/// PRIMITIVE_OP 0 or 17 to an integer type that does not hold every input.
#[derive(Clone, Copy)]
struct Cast {
    from: usize,
    to: usize,
    kinds: (u8, u8),
    truncates: bool,
}

impl Cast {
    /// Leaves for `byte_checked_{pc}` unless the value fits.
    fn hit(self, out: &mut String, pc: usize) {
        let Self { from, to, kinds: (source, result), truncates } = self;
        let ty = if source == 0 { Kind::Number } else { Kind::Primitive(source) }.llvm();
        writeln!(out, "  %left_{pc} = load {ty}, ptr %r{from}").unwrap();
        let fits = machine::checked_fits(out, source, result, truncates, pc);
        writeln!(out, "  br i1 {fits}, label %byte_load_{pc}, label %byte_checked_{pc}{}
byte_load_{pc}:", super::LIKELY).unwrap();
        let value = machine::checked_value(out, source, result, pc);
        writeln!(out, "  store {} {value}, ptr %r{to}\n  store i1 false, ptr %dirty_{to}",
            Kind::Primitive(result).llvm()).unwrap();
    }
}

impl Access {
    fn list_store(&self) -> bool {
        matches!(self, Self::Element(Read { mode: Mode::ListStore(..), .. }))
    }
}

#[derive(Default)]
pub(super) struct Windows {
    windows: Vec<Window>,
    sites: BTreeMap<usize, Site>,
    casts: BTreeMap<usize, Cast>,
    /// Registers that a checked operation must also write back, because the
    /// hit of an earlier access no longer does.
    spills: BTreeSet<(usize, usize)>,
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
}

struct Plan<'a> {
    program: &'a Program,
    function: &'a Function,
    analysis: &'a Analysis,
    /// PCs that more than the previous instruction can reach.
    joins: Vec<bool>,
    /// PCs of effects that read each register from the frame.
    managed: Vec<Vec<usize>>,
    /// Every definition of the register is a native operation.
    native: Vec<bool>,
    /// The same, or a checked element read. Both leave the value in the local
    /// if a native operation consumes it.
    loaded: Vec<bool>,
    taken: Vec<bool>,
}

impl<'a> Plan<'a> {
    fn new(program: &'a Program, function: &'a Function, analysis: &'a Analysis, taken: Vec<bool>) -> Self {
        let mut joins = vec![false; function.blocks.len() + 1];
        let mut managed = vec![Vec::new(); function.registers];
        let mut native: Vec<_> = analysis.kinds.iter().map(|kind| kind.native()).collect();
        for default in &analysis.defaults { native[default.register] = false; }
        let mut loaded = native.clone();
        for block in &function.blocks {
            let pc = block.pc;
            if let Some(to) = target(block.operation) { joins[to] = true; }
            if !analysis.pure[pc] {
                reads(block.operation, |r| managed[r].push(pc));
            }
            for r in writes(block.operation).into_iter().flatten() {
                let pure = analysis.pure[pc] && analysis.omitted[pc].is_none();
                native[r] &= pure;
                loaded[r] &= pure || !taken[pc] && (analysis.buffer_reads[pc]
                    || matches!(block.operation, Operation::Value { opcode, b, c, .. }
                        if machine_read_kind(opcode, b, c) == Some(analysis.kinds[r])));
            }
        }
        for &pc in &analysis.resumes { joins[pc] = true; }
        Self { program, function, analysis, joins, managed, native, loaded, taken }
    }

    fn operation(&self, pc: usize) -> Operation {
        self.function.blocks[pc].operation
    }

    /// The register whose value the receiver slot holds at `pc`. Follow
    /// staging copies back through code that always runs before the access.
    fn owner(&self, pc: usize, mut slot: usize) -> usize {
        let mut at = pc;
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
            if b == slot || self.analysis.kinds[b].native() || changed { break; }
            slot = b;
        }
        slot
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
        self.native[register] && self.written_back(pc, register, &mut site.keep, &mut site.spills)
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
            V { opcode: 81, a, .. } => self.analysis.kinds[a].native() && self.analysis.buffer_reads[pc],
            V { opcode: 82, c, .. } => self.analysis.kinds[c].native(),
            V { opcode: 54, b: 37 | 47..=55 | 57, c, .. } => self.analysis.kinds[(c & 0xffff) + 2].native(),
            V { opcode: 54, b: 27, .. } => true,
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
            !read && (!writes(block.operation).contains(&Some(result))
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
            tail: crate::primitive::width(tag) / 8 - 1, keep: Vec::new(), spills: Vec::new(),
        };
        natives.iter().all(|&r| self.operand(pc, r, &mut site)).then_some(site)
    }

    /// A result that no checked operation reads from the frame.
    fn result(&self, register: usize) -> bool {
        register >= self.function.arity && self.managed[register].is_empty()
            && self.analysis.kinds[register].native()
    }

    /// The same for an element, which a checked conversion may also read.
    fn converted(&self, pc: usize, register: usize, site: &mut Candidate) -> bool {
        register >= self.function.arity && self.analysis.kinds[register].native()
            && self.managed[register].iter().all(|&at| self.conversion(at).is_some())
            && self.written_back(pc, register, &mut site.keep, &mut site.spills)
    }

    fn conversion(&self, pc: usize) -> Option<Cast> {
        let Operation::Value { opcode: 60, a: to, b: from, c } = self.operation(pc) else { return None };
        let (result @ 1..=8, mode @ (0 | 17), 0) = crate::primitive::decode(c) else { return None };
        let source = match self.analysis.kinds[from] {
            Kind::Number => 0,
            Kind::Primitive(kind @ 1..=9) => kind,
            _ => return None,
        };
        (!self.analysis.pure[pc] && self.analysis.kinds[to] == Kind::Primitive(result) && self.result(to)
            && self.analysis.dirty_at[pc].iter().all(|&r| r == from))
            .then_some(Cast { from, to, kinds: (source, result), truncates: mode == 17 })
    }

    /// A conversion whose operand is always in its local. It leaves the
    /// operand's own state alone, so only the omitted write-back matters.
    fn cast(&self, pc: usize) -> Option<(Cast, Vec<(usize, usize)>)> {
        let cast = self.conversion(pc)?;
        let (mut keep, mut spills) = (Vec::new(), Vec::new());
        (self.loaded[cast.from] && self.written_back(pc, cast.from, &mut keep, &mut spills)).then_some((cast, spills))
    }

    fn word(&self, register: usize) -> bool {
        matches!(self.analysis.kinds[register], Kind::Primitive(5 | 6))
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
            tail: 0, keep: Vec::new(), spills: Vec::new(),
        })
    }

    /// PCs before which a window on this owner must be closed.
    fn closing(&self, owner: usize, class: Class, stores: &BTreeSet<usize>) -> BTreeSet<usize> {
        let mut result = BTreeSet::new();
        for block in &self.function.blocks {
            let pc = block.pc;
            if writes(block.operation).contains(&Some(owner)) || self.moved(pc, owner) || self.released(pc, owner)
                || class.list() && !self.analysis.pure[pc] && !stores.contains(&pc)
                    && !keeps_lists(block.operation)
            {
                result.insert(pc);
            }
        }
        result
    }
}

/// Neither resizes nor replaces any list, directly or through a call. A Map,
/// a Set, a cell and a record store references to lists, never their elements,
/// and releasing a value runs no application code.
fn keeps_lists(operation: Operation) -> bool {
    use Operation::Value as V;
    matches!(operation,
        V { opcode: 0 | 3 | 38 | 39 | 48 | 49 | 60 | 68 | 70 | 72 | 73 | 74 | 81, .. } | V { opcode: 84, c: 0, .. }
        | V { opcode: 55, b: 160..=173 | 175..=177 | 214..=217, .. }
        | V { opcode: 54, b: 3 | 4 | 27 | 37 | 47..=55 | 57..=77, .. }
        | Operation::Branch { .. } | Operation::Jump { .. } | Operation::Poll
        | Operation::ProvenUnwrap | Operation::KnownTagTest { .. } | Operation::Return { .. })
}

impl Windows {
    pub(super) fn plan(
        program: &Program, function: &Function, analysis: &Analysis, taken: impl Fn(usize) -> bool,
    ) -> Self {
        let mut result = Self::default();
        if !function.bindings.machine_numbers || analysis.suspends || !eligible(function)
            || cfg!(target_endian = "big")
        { return result; }
        let taken = (0..function.blocks.len()).map(taken).collect();
        let plan = Plan::new(program, function, analysis, taken);
        let mut found: BTreeMap<usize, Candidate> = (0..function.blocks.len())
            .filter(|&pc| !analysis.pure[pc] && !plan.taken[pc])
            .filter_map(|pc| Some((pc, plan.access(pc)?))).collect();
        for pc in (0..function.blocks.len()).filter(|&pc| !analysis.pure[pc] && !plan.taken[pc]) {
            if result.casts.len() == MAX_SITES { break; }
            if let Some((cast, spills)) = plan.cast(pc) {
                result.casts.insert(pc, cast);
                result.spills.extend(spills);
            }
        }
        if found.is_empty() { return result; }

        let mut loops: Vec<(usize, usize)> = function.blocks.iter()
            .filter_map(|b| target(b.operation).filter(|&to| to <= b.pc).map(|to| (to, b.pc))).collect();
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
        // a long straight sequence.
        let all = stores(&found);
        for (owner, class) in keys(&found) {
            let closing = plan.closing(owner, class, &all);
            let open = |pc: usize| innermost(pc)
                .is_some_and(|(head, latch)| closing.range(head..=latch).next().is_none());
            let of = |site: &Candidate| (site.owner, site.class) == (owner, class);
            let mut hot = 0;
            let mut straight = 0;
            for (&pc, _) in found.iter().filter(|(_, site)| of(site)) {
                hot += usize::from(open(pc));
                straight += usize::from(innermost(pc).is_none());
            }
            let sequence = hot == 0 && straight >= MIN_STRAIGHT;
            found.retain(|&pc, site| !of(site) || if sequence { innermost(pc).is_none() } else { open(pc) });
        }
        for (pc, site) in found {
            if result.sites.len() == MAX_SITES { break; }
            let window = result.windows.iter().position(|w| (w.owner, w.class) == (site.owner, site.class));
            let window = match window {
                Some(window) => window,
                None if result.windows.len() == MAX_WINDOWS => continue,
                None => {
                    result.windows.push(Window { owner: site.owner, class: site.class, name: pc, limits: Vec::new() });
                    result.windows.len() - 1
                }
            };
            let limit = result.windows[window].limit(site.tail, pc);
            result.sites.insert(pc, Site { access: site.access, window, limit, keep: site.keep });
            result.spills.extend(site.spills);
        }
        // Close every window at the exact set of accesses that remain.
        let stores: BTreeSet<_> = result.sites.iter()
            .filter(|(_, site)| site.access.list_store()).map(|(&pc, _)| pc).collect();
        for (index, window) in result.windows.iter().enumerate() {
            for pc in plan.closing(window.owner, window.class, &stores) {
                let group = analysis.groups.partition_point(|&(start, _)| start <= pc) - 1;
                result.closes.entry(analysis.groups[group].0).or_default().insert(index);
            }
        }
        result
    }

    pub(super) fn is_empty(&self) -> bool {
        self.windows.is_empty()
    }

    pub(super) fn contains(&self, pc: usize) -> bool {
        self.opens(pc) || self.casts.contains_key(&pc)
    }

    pub(super) fn casts(&self) -> impl Iterator<Item = usize> + '_ {
        self.casts.keys().copied()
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

    pub(super) fn entry(&self, out: &mut String) {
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

    pub(super) fn closes(&self, start: usize) -> bool {
        self.closes.contains_key(&start)
    }

    pub(super) fn bound(&self, pc: usize) -> Option<super::Bound> {
        if self.casts.contains_key(&pc) { return Some(super::Bound::Value); }
        let site = self.sites.get(&pc)?;
        let slot = format!("byte_len_{}", site.limit);
        Some(match site.access {
            Access::Element(read) => super::Bound::Index { slot, index: read.index },
            Access::Write(write) => super::Bound::Index { slot, index: write.base + 2 },
            Access::Length(_) => super::Bound::Nonzero(slot),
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
            cast.hit(out, pc);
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
                match site.access {
                    Access::Element(read) => read.load_index(out),
                    Access::Write(write) => writeln!(out, "  %byte_index_{pc} = load i32, ptr %r{}", write.base + 2).unwrap(),
                    Access::Length(_) => unreachable!(),
                }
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
    pub(super) fn emit(&self, out: &mut String, pc: usize) -> bool {
        if !self.contains(pc) { return false; }
        writeln!(out, "  ; silicts-pc {pc}").unwrap();
        self.hit(out, pc, true);
        writeln!(out, "  %byte_charge_{pc} = load i32, ptr %pending
  %byte_count_{pc} = add i32 %byte_charge_{pc}, 1
  store i32 %byte_count_{pc}, ptr %pending
  br label %pc_{}
byte_checked_{pc}:", pc + 1).unwrap();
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
            Class::Store(tag) => {
                let view = if tag & TRANSFORM_NUMERIC != 0 { tag & !TRANSFORM_NUMERIC } else { 10 + tag };
                ("numeric", format!("i32 {view}, "))
            }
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
