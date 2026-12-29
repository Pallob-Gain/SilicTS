// SilicTS native reads of texts. Project license not selected.
//! Characters, lengths and comparisons without a runtime call.
//!
//! A comparison with a literal reads the other text alone. In a loop, the
//! first read of a text leaves its address and lengths in native locals. The
//! next character is then one test and one load. These windows close wherever
//! the register could get another text or its frame could move.
//!
//! A register that only such reads use needs no text either. `%text_rows`
//! keeps the length that its text would have, and the slot follows before any
//! instruction that could look at the storage of the frame. It then holds any
//! text of this length that owns nothing. The free storage is checked before,
//! so all owner rules, the exact storage charge and the place of a storage
//! error stay as they are.
use super::string_switch::Switches;
use super::{cells, fast_status, refs, store_bits, strings, Analysis, Constant, Function, Kind, Operation, Program};
use crate::values::{reads, successors, writes, Definition, Values};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;
use uvm_runtime::kernel::layout::Layout10;

/// The added reads of one part of a function.
const MAX_SITES: usize = 48;
/// `UVM_TEXT_ROWS` of the prelude.
const MAX_ROWS: usize = 8;
const MAX_WINDOWS: usize = 16;
/// `UVM_TEXT_VARIABLES` of the prelude.
const MAX_VARIABLES: usize = 4;
/// `UVM_TEXT_WAIT` of the prelude. A longer text goes to its slot at once.
const MAX_WAITING: usize = 64;

/// Where native code finds a text.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Text {
    Literal(usize),
    /// The code of an ASCII character is in a local. Any other text is in the
    /// slot of the register.
    Character(usize),
    /// The variable whose cell this register holds.
    Variable(usize),
    /// A register, and whether it is proven to hold a text.
    Slot(usize, bool),
}

/// The first or last place of a piece or search.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Place {
    Start,
    End,
    /// The local of this register, and whether it is an unsigned Number.
    At(usize, bool),
}

/// The text that a character or length is read from.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum Owner { Register(usize), Literal(usize) }

#[derive(Clone, Copy, Debug)]
enum Site {
    /// The result register only needs the length of its text.
    Literal { to: usize, constant: usize },
    Variable { to: usize, cell: usize },
    /// `bytes` reads at the byte offset of a character, otherwise at a UTF-16
    /// index. `kept` has readers that need the character in the slot.
    Character { to: usize, owner: Owner, at: usize, bytes: bool, kept: bool },
    Unit { to: usize, owner: Owner, at: usize },
    Equal { to: usize, left: Text, right: Text },
    Length { to: usize, text: Text, bytes: bool, poll: bool },
    /// The slot of the result gets a piece of a text.
    Cut { to: usize, text: Text, from: Place, end: Place, relative: bool },
    /// The place of another text, or whether it is there.
    Find { to: usize, text: Text, needle: Text, at: Place, selector: usize },
    /// An argument window gets a character.
    Copy { to: usize, from: usize },
    /// The number of the case that a text selects.
    Choice { to: usize, text: Text },
    /// A literal becomes the text of a captured variable.
    /// Its register can be a row.
    Assign { cell: usize, from: usize, constant: usize, waits: bool },
}

/// What the native locals can say. Each fact is one bit of a set.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Fact {
    /// No collection is due.
    Quiet,
    /// The storage has room for every row, and covers the assigned variables.
    Room,
    /// A slot does not have the length of its row yet.
    Pending,
    Window(usize),
    /// The slot of this register owns nothing and has a known length.
    Row(usize),
}

#[derive(Default)]
pub(super) struct Texts {
    sites: BTreeMap<usize, Site>,
    /// The registers with a window, and those whose text can wait in a row.
    windows: Vec<usize>,
    rows: Vec<usize>,
    /// The values whose character is in a local.
    characters: BTreeSet<usize>,
    /// The registers whose variable gets a literal.
    variables: Vec<usize>,
    /// The facts that an instruction ends, and those that can hold before it.
    ends: Vec<u64>,
    known: Vec<u64>,
    /// Sites that must write back their operands before the direct form.
    flushes: BTreeSet<usize>,
    /// A body that resumes finds the slots as they were.
    resumes: bool,
    /// Another lowering has taken over these instructions.
    taken: RefCell<BTreeSet<usize>>,
}

pub(super) struct Context<'a> {
    pub program: &'a Program,
    pub function: &'a Function,
    pub kinds: &'a [Kind],
    pub layout: Layout10,
    /// The writeback of the operands for a checked operation.
    pub flush: &'a str,
    pub gc_hint: usize,
    pub switches: &'a Switches,
}

fn tag(f: &Function, r: usize) -> Option<u8> {
    f.verified_tags.get(r).copied().flatten()
}

/// A text, or a value without a proven type. The first read tests its tag.
fn readable(f: &Function, r: usize) -> bool {
    matches!(tag(f, r), Some(3) | None)
}

/// The text and index registers of a character read, and whether the index is
/// a byte offset.
fn character(f: &Function, op: Operation) -> Option<(usize, usize, usize, bool)> {
    let (to, text, at, bytes) = match op {
        Operation::Value { opcode: 81, a, b, c } if tag(f, b) == Some(3) => (a, b, c, false),
        Operation::Value { opcode: 55, a, b: b @ (65 | 237), c } if c >> 16 == 2 =>
            (a, c & 0xffff, (c & 0xffff) + 1, b == 237),
        _ => return None,
    };
    (tag(f, to) == Some(3) && readable(f, text) && tag(f, at) == Some(11)).then_some((to, text, at, bytes))
}

/// The result, text and index of a code unit.
fn unit(f: &Function, op: Operation) -> Option<(usize, usize, usize)> {
    let Operation::Value { opcode: 55, a, b: 66, c } = op else { return None };
    let text = c & 0xffff;
    (c >> 16 == 2 && tag(f, a) == Some(8) && readable(f, text) && tag(f, text + 1) == Some(11)).then_some((a, text, text + 1))
}

/// Direct forms in loops whose results can stay out of the frame.
pub(super) fn defers(f: &Function, op: Operation) -> bool {
    unit(f, op).is_some() || length(f, op).is_some()
        || piece(f, op).is_some_and(|(_, selector, _)| selector > 68)
}

/// The selector and the window of a piece or search.
fn piece(f: &Function, op: Operation) -> Option<(usize, usize, usize)> {
    match op {
        Operation::Value { opcode: 55, a, b: b @ (67 | 68), c } if c >> 16 == 3 && tag(f, a) == Some(3) => Some((a, b, c & 0xffff)),
        Operation::Value { opcode: 55, a, b: b @ (69..=72), c } if c >> 16 == 3
            && tag(f, a) == Some(if b == 69 { 11 } else { 2 }) => Some((a, b, c & 0xffff)),
        _ => None,
    }
}

/// The instructions inside of a loop.
pub(super) fn loops(f: &Function) -> Vec<bool> {
    let mut loops = vec![false; f.blocks.len()];
    for block in &f.blocks {
        if let Operation::Jump { target } | Operation::Branch { when_false: target, .. } = block.operation {
            if target <= block.pc { loops[target..=block.pc].fill(true); }
        }
    }
    loops
}

/// Each parseInt in a loop that finds its radix itself, or whose radix is ten.
pub(super) fn decimals(program: &Program, f: &Function) -> BTreeSet<usize> {
    let sites: Vec<_> = loops(f).into_iter().enumerate().filter_map(|(pc, repeats)| match f.blocks[pc].operation {
        Operation::Value { opcode: 55, a, b: 114, c } if repeats && c >> 16 == 2 && tag(f, a) == Some(1) => Some((pc, (c & 0xffff) + 1)),
        _ => None,
    }).collect();
    if sites.is_empty() { return BTreeSet::new(); }
    let values = Values::new(f);
    let mut plain = vec![true; values.len()];
    for (definition, value) in values.definitions(f) {
        let Some(plain) = plain.get_mut(value) else { continue };
        *plain &= matches!(definition, Definition::Instruction(pc, 0) if matches!(f.blocks[pc].operation, Operation::Value { opcode: 0, b, .. }
            if match program.constants.get(b) {
                Some(Constant::Undefined) => true,
                Some(&Constant::Number(radix)) => radix == 0.0 || radix == 10.0,
                _ => false,
            }));
    }
    sites.into_iter().filter(|&(pc, radix)| values.read(pc, radix).is_some_and(|value| plain[value])).map(|(pc, _)| pc).collect()
}

/// A length or parsed integer without a call if the register `from` holds a
/// text. `call` writes the general form, whose status gets another name. Both
/// leave the result in the slot `to`, and a length also in `%produced_bits`.
pub(super) fn direct(
    out: &mut String, pc: usize, (to, from): (usize, usize), status: &str, layout: Layout10, call: impl FnOnce(&mut String, &str),
) {
    let (p, xtensa, parses) = (format!("text_or_{pc}"), layout.pointer_bytes == 4, status.starts_with("value"));
    let slot = strings::slot(out, &p, from, xtensa);
    writeln!(out, "  %{p}_tag = load i8, ptr {slot}, align 1\n  %{p}_is = icmp eq i8 %{p}_tag, 3
  br i1 %{p}_is, label %{p}_text, label %{p}_other\n{p}_text:").unwrap();
    let text = strings::sref(out, &p, &slot, xtensa);
    if parses {
        writeln!(out, "  %{p}_whole = call i32 @uvm_str_whole(ptr {text})\n  %{p}_odd = icmp eq i32 %{p}_whole, {}
  br i1 %{p}_odd, label %{p}_other, label %{p}_number, !prof !4\n{p}_number:\n  %{p}_bits = sitofp i32 %{p}_whole to double", i32::MIN).unwrap();
    } else {
        writeln!(out, "  %{p}_count = call i32 @uvm_str_count(ptr {text}, i32 0)\n  %{p}_bits = zext i32 %{p}_count to i64
  store i64 %{p}_bits, ptr %produced_bits\n  br label %{p}_number\n{p}_number:").unwrap();
    }
    let result = strings::slot(out, &format!("{p}_to"), to, xtensa);
    let (tag, offset, ty) = if parses { (layout.tag_number, layout.number_offset, "double") } else {
        writeln!(out, "  %{p}_kind = getelementptr i8, ptr {result}, i32 {}\n  store i8 6, ptr %{p}_kind, align 1", layout.primitive_kind).unwrap();
        (layout.tag_primitive, layout.primitive_bits, "i64")
    };
    writeln!(out, "  %{p}_payload = getelementptr i8, ptr {result}, i32 {offset}\n  store {ty} %{p}_bits, ptr %{p}_payload, align 4
  store i8 {tag}, ptr {result}, align 4\n  br label %{p}_end\n{p}_other:").unwrap();
    call(out, &format!("{p}_called"));
    writeln!(out, "  br label %{p}_end\n{p}_end:\n  %{status} = phi i32 [ 0, %{p}_number ], [ %{p}_called, %{p}_other ]").unwrap();
}

/// Operations that move no frame and run no code of the program.
fn keeps_windows(f: &Function, analysis: &Analysis, pc: usize) -> bool {
    use Operation as O;
    match f.blocks[pc].operation {
        _ if analysis.pure[pc] => true,
        O::Poll | O::Jump { .. } | O::Branch { .. } | O::KnownTagTest { .. } | O::ProvenUnwrap => true,
        O::Value { opcode: 0 | 3 | 9..=12 | 17 | 38 | 39 | 60 | 68 | 70 | 73 | 74 | 81..=85, .. } => true,
        O::Value { opcode: 4, a, .. } => tag(f, a) == Some(3),
        O::Value { opcode: 55, b: 32 | 64..=79 | 96..=115 | 211 | 236 | 237, .. } => true,
        _ => false,
    }
}

/// Operations that can use no storage and leave all bounds alone.
fn keeps_room(f: &Function, analysis: &Analysis, pc: usize) -> bool {
    use Operation as O;
    let free = |r: usize| f.storage_free(r);
    match f.blocks[pc].operation {
        _ if analysis.pure[pc] => true,
        O::Poll | O::Jump { .. } | O::Branch { .. } | O::KnownTagTest { .. } | O::ProvenUnwrap => true,
        O::Value { opcode: 9 | 68 | 85, a, .. } => free(a),
        O::Value { opcode: 3, a, b, .. } => free(a) && free(b),
        O::Value { opcode: 0, a, .. } => free(a),
        O::Return { register } => !f.is_async && free(register),
        _ => false,
    }
}

/// Operations that leave a text in the registers that they read.
fn keeps_operands(op: Operation) -> bool {
    matches!(op, Operation::Value { opcode: 4 | 9..=12 | 17 | 38 | 39 | 60 | 68 | 70 | 81 | 85, .. }
        | Operation::Value { opcode: 3 | 84, c: 0, .. } | Operation::Value { opcode: 55, b: 32 | 64..=79 | 96..=115 | 211 | 236 | 237, .. })
}

struct Planner<'a> {
    program: &'a Program,
    f: &'a Function,
    analysis: &'a Analysis,
    values: Values,
    /// The definitions of each value.
    definitions: Vec<Vec<Definition>>,
    uses: Vec<Vec<usize>>,
    loops: Vec<bool>,
    joins: Vec<bool>,
    /// Bindings of a handler. An error writes them on its way.
    caught: BTreeSet<usize>,
    live: crate::values::NativeUses,
    /// Instructions that belong to other lowerings.
    given: &'a BTreeSet<usize>,
    /// Captured variables with a text that a loop assigns.
    variables: Vec<usize>,
    switches: &'a Switches,
}

impl<'a> Planner<'a> {
    fn new(program: &'a Program, f: &'a Function, analysis: &'a Analysis, given: &'a BTreeSet<usize>, switches: &'a Switches) -> Option<Self> {
        let n = f.blocks.len();
        let values = Values::new(f);
        let (mut definitions, mut uses) = (vec![Vec::new(); values.len()], vec![Vec::new(); values.len()]);
        for (definition, value) in values.definitions(f) { definitions.get_mut(value)?.push(definition); }
        for (pc, _, value) in values.uses() { uses.get_mut(value)?.push(pc); }
        let (loops, mut joins) = (loops(f), vec![false; n + 1]);
        for &pc in &analysis.resumes { joins[pc] = true; }
        for block in &f.blocks {
            if let Operation::Jump { target } | Operation::Branch { when_false: target, .. } = block.operation {
                joins[target] = true;
            }
            if let Some(catch) = block.catch { joins[catch.block] = true; }
        }
        let caught = f.blocks.iter().filter_map(|block| block.catch.map(|catch| catch.register)).collect();
        let live = crate::values::NativeUses::all(f)?;
        let mut variables: Vec<_> = f.blocks.iter().filter_map(|block| match block.operation {
            Operation::Value { opcode: 39, a, .. } if loops[block.pc] && cells::string(f, a) => Some(a),
            _ => None,
        }).collect();
        variables.sort_unstable();
        variables.dedup();
        variables.truncate(MAX_VARIABLES);
        Some(Self { program, f, analysis, values, definitions, uses, loops, joins, caught, live, given, variables, switches })
    }

    fn literal_text(&self, constant: usize) -> Option<&'a str> {
        match self.program.constants.get(constant)? {
            Constant::String(text) if text.len() <= uvm_runtime::MAX_STRING_BYTES => Some(text),
            _ => None,
        }
    }

    /// The literal that this value is on every path.
    fn literal(&self, value: usize, depth: usize) -> Option<usize> {
        let mut found = None;
        for definition in &self.definitions[value] {
            let Definition::Instruction(pc, 0) = *definition else { return None };
            let constant = match self.f.blocks[pc].operation {
                Operation::Value { opcode: 0, b, .. } => self.literal_text(b).map(|_| b)?,
                Operation::Value { opcode: 3, b, c: 0, .. } if depth > 0 =>
                    self.literal(self.values.read(pc, b)?, depth - 1)?,
                _ => return None,
            };
            if found.is_some_and(|other| other != constant) { return None; }
            found = Some(constant);
        }
        found
    }

    /// Where a piece or search starts or ends. None needs the checked form.
    fn place(&self, pc: usize, register: usize, missing: Place) -> Option<Place> {
        match self.analysis.kinds[register] {
            Kind::Primitive(6) => return Some(Place::At(register, false)),
            Kind::UInt32 => return Some(Place::At(register, true)),
            _ => {}
        }
        let absent = self.definitions[self.values.read(pc, register)?].iter().all(|definition| matches!(*definition,
            Definition::Instruction(from, 0) if matches!(self.f.blocks[from].operation, Operation::Value { opcode: 0, b, .. }
                if matches!(self.program.constants.get(b), Some(Constant::Undefined)))));
        absent.then_some(missing)
    }

    /// The register whose text `reg` copies just before `pc`.
    fn origin(&self, pc: usize, mut reg: usize) -> usize {
        let released = |at: usize, r: usize| self.f.releases_at(at)
            .any(|row| r / 32 == row.first as usize / 32 && row.dead & 1 << (r % 32) != 0);
        let changes = |at: usize, r: usize| self.f.blocks[at].changes(r)
            || matches!(self.f.blocks[at].operation, Operation::Value { opcode: 3, b, c, .. } if b == r && c != 0);
        let (mut at, first) = (pc, pc.saturating_sub(16));
        while at > first && !self.joins[at] && !released(at, reg) {
            at -= 1;
            let op = self.f.blocks[at].operation;
            if matches!(op, Operation::Jump { .. } | Operation::Return { .. } | Operation::Throw { .. } | Operation::Panic { .. }) { break; }
            if !changes(at, reg) { continue; }
            match op {
                Operation::Value { opcode: 3, a, b, c: 0 } if a == reg && b != reg && readable(self.f, b)
                    && (at + 1..pc).all(|between| !changes(between, b))
                    && (at + 1..=pc).all(|between| !released(between, b)) => reg = b,
                _ => break,
            }
        }
        reg
    }

    fn owner(&self, pc: usize, text: usize) -> Option<Owner> {
        if let Some(constant) = self.values.read(pc, text).and_then(|value| self.literal(value, 2)) {
            return Some(Owner::Literal(constant));
        }
        let register = self.origin(pc, text);
        (!self.caught.contains(&register)).then_some(Owner::Register(register))
    }

    /// A register that can hold a text which no slot has.
    fn free(&self, register: usize) -> bool {
        register >= self.f.arity && !self.analysis.kinds[register].native()
            && tag(self.f, register) == Some(3) && !self.caught.contains(&register)
    }

    /// The instructions that define this value.
    fn producers(&self, value: usize) -> Option<Vec<usize>> {
        self.definitions[value].iter().map(|definition| match *definition {
            Definition::Instruction(pc, 0) if self.f.blocks[pc].catch.is_none() => Some(pc),
            _ => None,
        }).collect()
    }

    /// Can native code replace this reader of a text?
    fn reads_direct(&self, pc: usize, register: usize) -> bool {
        let kinds = &self.analysis.kinds;
        match self.f.blocks[pc].operation {
            Operation::Value { opcode: 9, a, b, c } => kinds[a] == Kind::Bool && self.compares(b, c),
            Operation::Value { opcode: 39, a, b, .. } => b == register && self.loops[pc] && self.variables.contains(&a),
            Operation::Value { opcode: 55, a, b: 211, c } => c & 0xffff == register && kinds[a] == Kind::Primitive(1) && self.switches.contains(pc),
            op => length(self.f, op).is_some_and(|(to, text, ..)| text == register && counted(kinds[to])),
        }
    }

    /// The register that only gets a character for its direct readers.
    fn copies(&self, pc: usize, register: usize) -> Option<(usize, usize)> {
        let Operation::Value { opcode: 3, a, b, c: 0 } = self.f.blocks[pc].operation else { return None };
        if b != register || a == register || !self.free(a) || !self.loops[pc] || self.given.contains(&pc)
            || !self.analysis.dirty_at[pc].is_empty() { return None; }
        let value = self.definitions.iter().position(|all| all[..] == [Definition::Instruction(pc, 0)])?;
        (self.producers(value)?.len() == 1 && self.uses[value].iter().all(|&at| !self.given.contains(&at) && self.reads_direct(at, a))
            && self.pending(&[pc], a, |at| !self.suspends(at))).then_some((value, a))
    }

    fn compares(&self, b: usize, c: usize) -> bool {
        matches!((tag(self.f, b), tag(self.f, c)), (Some(3), Some(3) | None) | (None, Some(3)))
    }

    /// Visit the instructions that can run while the value waits for a reader.
    fn pending(&self, definitions: &[usize], register: usize, mut accept: impl FnMut(usize) -> bool) -> bool {
        let (mut seen, mut work) = (BTreeSet::new(), Vec::new());
        for &pc in definitions { successors(self.f, pc, |next| work.push(next)); }
        while let Some(pc) = work.pop() {
            if !self.live.needs(pc, register) || !seen.insert(pc) { continue; }
            if seen.len() > 512 || !accept(pc) { return false; }
            if writes(self.f.blocks[pc].operation).contains(&Some(register)) { continue; }
            successors(self.f, pc, |next| work.push(next));
            if let Some(catch) = self.f.blocks[pc].catch { work.push(catch.block); }
        }
        true
    }

    fn suspends(&self, pc: usize) -> bool {
        matches!(self.f.blocks[pc].operation, Operation::Value { opcode: 42 | 61..=64, .. })
    }

    /// The variable whose text this value has at every reader.
    fn variable(&self, value: usize, producers: &[usize]) -> Option<usize> {
        let source = |pc: usize| match self.f.blocks[pc].operation {
            Operation::Value { opcode: 38, b, .. } if cells::string(self.f, b) => Some(b),
            _ => None,
        };
        let register = self.register(producers)?;
        let cell = source(*producers.first()?)?;
        let drops = |pc: usize| self.f.blocks[pc].changes(cell)
            || self.f.releases_at(pc).any(|row| cell / 32 == row.first as usize / 32 && row.dead & 1 << (cell % 32) != 0)
            || matches!(self.f.blocks[pc].operation, Operation::Value { opcode: 3, b, c, .. } if b == cell && c != 0);
        (cell != register && producers.iter().all(|&pc| self.loops[pc] && source(pc) == Some(cell))
            && self.uses[value].iter().all(|&pc| !matches!(self.f.blocks[pc].operation, Operation::Value { opcode: 39, .. }))
            && self.pending(producers, register, |pc| !self.suspends(pc) && !drops(pc)
                && (self.uses[value].contains(&pc) || refs::keeps_variables(self.program, self.f, self.analysis, pc))))
            .then_some(cell)
    }

    /// The first literal costs as much as an ordinary store.
    fn repeats(&self, register: usize, producers: &[usize]) -> bool {
        producers.iter().any(|&pc| self.loops[pc]) || self.f.blocks.iter().filter(|block| matches!(block.operation,
            Operation::Value { opcode: 0, a, b, .. } if a == register && self.literal_text(b).is_some())).nth(1).is_some()
    }

    fn register(&self, producers: &[usize]) -> Option<usize> {
        writes(self.f.blocks[*producers.first()?].operation)[0].filter(|&r| self.free(r))
    }

    /// Does every other checked reader write this local back itself?
    fn written_back(&self, pc: usize, register: usize, dirty: &[Vec<usize>]) -> bool {
        let (mut seen, mut work) = (BTreeSet::new(), vec![pc]);
        while let Some(at) = work.pop() {
            let mut visit = |next: usize| if seen.insert(next) { work.push(next); };
            if at == pc || !self.f.blocks[at].changes(register) {
                successors(self.f, at, &mut visit);
                if let Some(catch) = self.f.blocks[at].catch { visit(catch.block); }
            }
        }
        seen.iter().all(|&at| {
            let mut read = false;
            if !self.analysis.pure[at] { self.f.frame_reads(at, |r| read |= r == register); }
            !read || at == pc || dirty[at].contains(&register)
        })
    }
}

/// The result, text, unit and collection point of a length.
fn length(f: &Function, op: Operation) -> Option<(usize, usize, bool, bool)> {
    let Operation::Value { opcode, a, b, c } = op else { return None };
    if opcode == 55 && matches!(b, 64 | 236) && c >> 16 == 1 && tag(f, c & 0xffff).is_none() && matches!(tag(f, a), Some(1 | 11)) {
        return Some((a, c & 0xffff, b == 236, true));
    }
    match strings::read(f, op)? {
        strings::Read::Length { input, poll, machine: true, bytes } => Some((a, input, bytes, poll)),
        _ => None,
    }
}

fn counted(kind: Kind) -> bool {
    matches!(kind, Kind::Primitive(6) | Kind::UInt32)
}

impl Texts {
    /// `given` has the instructions of other lowerings. Without it nothing gets
    /// a row or a window.
    pub(super) fn plan(program: &Program, f: &Function, analysis: &Analysis, enabled: bool, given: Option<&BTreeSet<usize>>, switches: &Switches) -> Self {
        let mut texts = Self::default();
        let (tables, none) = (given.is_some(), BTreeSet::new());
        let relevant = |op: Operation| matches!(op, Operation::Value { opcode: 9, .. } | Operation::Value { opcode: 55, b: 211, .. })
            || character(f, op).is_some() || piece(f, op).is_some() || length(f, op).is_some() || unit(f, op).is_some();
        if !enabled || !analysis.native_strings || f.is_generator || f.verified_tags.is_empty() || !f.bindings.machine_numbers
            || !f.blocks.iter().any(|block| !analysis.pure[block.pc] && relevant(block.operation)) { return texts; }
        let Some(p) = Planner::new(program, f, analysis, given.unwrap_or(&none), switches) else { return texts };
        texts.resumes = !analysis.resumes.is_empty();
        texts.variables.clone_from(&p.variables);
        if tables { texts.values(&p); }
        texts.readers(&p, tables);
        if texts.sites.values().any(|site| !matches!(site, Site::Equal { .. })) { texts.facts(&p); }
        texts
    }

    /// The values that native code keeps apart from their slots.
    fn values(&mut self, p: &Planner) {
        let limit = p.f.share(MAX_SITES);
        for value in 0..p.definitions.len() {
            if self.sites.len() > limit { return; }
            if p.uses[value].is_empty() { continue; }
            let Some(producers) = p.producers(value).filter(|list| !list.is_empty()) else { continue };
            if producers.iter().chain(&p.uses[value]).any(|pc| p.given.contains(pc)) { continue; }
            let Some(register) = p.register(&producers) else { continue };
            if !self.rows.contains(&register) && self.rows.len() == MAX_ROWS { continue; }
            let direct = p.uses[value].iter().all(|&pc| p.reads_direct(pc, register));
            let characters: Option<Vec<_>> = producers.iter().map(|&pc| {
                let (to, text, at, bytes) = character(p.f, p.f.blocks[pc].operation)?;
                (p.loops[pc] && p.analysis.kinds[at] == Kind::Primitive(6) && to != text)
                    .then(|| p.owner(pc, text)).flatten()
                    .filter(|&owner| owner != Owner::Register(to)).map(|owner| (pc, owner, at, bytes))
            }).collect();
            if let Some(characters) = characters {
                let stays = p.pending(&producers, register, |pc| !p.suspends(pc));
                let assigned = p.uses[value].iter().any(|&pc| matches!(p.f.blocks[pc].operation, Operation::Value { opcode: 39, .. }));
                let copies: Vec<_> = if !stays { Vec::new() } else {
                    p.uses[value].iter().filter_map(|&pc| p.copies(pc, register).map(|(value, to)| (pc, value, to))).collect()
                };
                let room = MAX_ROWS.saturating_sub(self.rows.len() + usize::from(!self.rows.contains(&register)));
                let copies = if copies.iter().map(|copy| copy.2).collect::<BTreeSet<_>>().len() > room { Vec::new() } else { copies };
                let kept = assigned || !stays || !direct && !p.uses[value].iter()
                    .all(|&pc| p.reads_direct(pc, register) || copies.iter().any(|copy| copy.0 == pc));
                if !characters.iter().all(|&(_, owner, ..)| self.window(owner)) { continue; }
                for (pc, owner, at, bytes) in characters {
                    self.sites.insert(pc, Site::Character { to: register, owner, at, bytes, kept });
                }
                self.row(register);
                // A resumed body finds the character in the slot alone.
                if stays { self.characters.insert(value); }
                for (pc, value, to) in copies {
                    self.sites.insert(pc, Site::Copy { to, from: register });
                    self.row(to);
                    self.characters.insert(value);
                }
                continue;
            }
            if !direct || !producers.iter().all(|&pc| p.analysis.dirty_at[pc].is_empty()) { continue; }
            if let Some(constant) = p.literal(value, 0) {
                if !p.repeats(register, &producers) || !p.pending(&producers, register, |pc| !p.suspends(pc)) { continue; }
                for &pc in &producers { self.sites.insert(pc, Site::Literal { to: register, constant }); }
                self.row(register);
            } else if let Some(cell) = p.variable(value, &producers) {
                for &pc in &producers { self.sites.insert(pc, Site::Variable { to: register, cell }); }
                self.row(register);
            }
        }
    }

    fn row(&mut self, register: usize) {
        if !self.rows.contains(&register) { self.rows.push(register); }
    }

    /// Reserve a window on this text.
    fn window(&mut self, owner: Owner) -> bool {
        let Owner::Register(register) = owner else { return true };
        if !self.windows.contains(&register) {
            if self.windows.len() == MAX_WINDOWS { return false; }
            self.windows.push(register);
        }
        true
    }

    fn text(&self, p: &Planner, pc: usize, register: usize) -> Text {
        let Some(value) = p.values.read(pc, register) else { return Text::Slot(register, tag(p.f, register) == Some(3)) };
        if let Some(constant) = p.literal(value, 2) { return Text::Literal(constant); }
        if self.characters.contains(&value) { return Text::Character(register); }
        if let Some(&Definition::Instruction(from, 0)) = p.definitions[value].first() {
            if let Some(Site::Variable { cell, .. }) = self.sites.get(&from) { return Text::Variable(*cell); }
        }
        Text::Slot(register, tag(p.f, register) == Some(3))
    }

    fn piece(&self, p: &Planner, pc: usize, to: usize, selector: usize, first: usize) -> Option<Site> {
        let slot = |register: usize| Text::Slot(register, tag(p.f, register) == Some(3));
        let text = slot(first);
        if selector < 69 {
            let (from, end) = (p.place(pc, first + 1, Place::Start)?, p.place(pc, first + 2, Place::End)?);
            return (!p.analysis.kinds[to].native()).then_some(Site::Cut { to, text, from, end, relative: selector == 67 });
        }
        let at = p.place(pc, first + 2, if selector == 72 { Place::End } else { Place::Start })?;
        let kind = p.analysis.kinds[to];
        if !(if selector == 69 { counted(kind) } else { kind == Kind::Bool }) { return None; }
        let needle = match self.text(p, pc, first + 1) {
            Text::Literal(constant) => Text::Literal(constant),
            _ => slot(first + 1),
        };
        Some(Site::Find { to, text, needle, at, selector })
    }

    fn readers(&mut self, p: &Planner, tables: bool) {
        let limit = p.f.share(MAX_SITES);
        let kinds = &p.analysis.kinds;
        for (pc, block) in p.f.blocks.iter().enumerate() {
            if p.analysis.pure[pc] || self.sites.contains_key(&pc) || p.given.contains(&pc) { continue; }
            let site = match block.operation {
                Operation::Value { opcode: 9, a, b, c } if kinds[a] == Kind::Bool && p.compares(b, c) => {
                    let (left, right) = (self.text(p, pc, b), self.text(p, pc, c));
                    if matches!((left, right), (Text::Slot(..), Text::Slot(..))) { continue; }
                    // The literal, or else the character, goes to the right.
                    let last = |text| match text { Text::Literal(_) => 2, Text::Character(_) => 1, _ => 0 };
                    let (left, right) = if last(left) > last(right) { (right, left) } else { (left, right) };
                    Site::Equal { to: a, left, right }
                }
                _ if !tables => continue,
                Operation::Value { opcode: 39, a: cell, b, .. } if p.loops[pc] && p.variables.contains(&cell) => {
                    let Some(value) = p.values.read(pc, b) else { continue };
                    let Some(constant) = p.literal(value, 2) else { continue };
                    let waits = matches!(*p.definitions[value].first().expect("a literal has a definition"),
                        Definition::Instruction(from, _) if matches!(self.sites.get(&from), Some(Site::Literal { .. })));
                    Site::Assign { cell, from: b, constant, waits }
                }
                Operation::Value { opcode: 55, a, b: 211, c } if kinds[a] == Kind::Primitive(1) && p.switches.contains(pc) => {
                    match self.text(p, pc, c & 0xffff) {
                        Text::Slot(..) => continue,
                        text => Site::Choice { to: a, text },
                    }
                }
                op => if let Some((to, text, bytes, poll)) = length(p.f, op) {
                    if !counted(kinds[to]) { continue; }
                    match self.text(p, pc, text) {
                        Text::Slot(..) if !p.loops[pc] => continue,
                        Text::Slot(..) => match p.owner(pc, text) {
                            Some(owner @ Owner::Register(register)) if self.window(owner) =>
                                Site::Length { to, text: Text::Slot(register, tag(p.f, register) == Some(3)), bytes, poll },
                            _ => continue,
                        },
                        text => Site::Length { to, text, bytes, poll },
                    }
                } else if let Some((a, text, index)) = unit(p.f, op) {
                    if !p.loops[pc] || !kinds[a].native() || kinds[index] != Kind::Primitive(6) { continue; }
                    let Some(owner) = p.owner(pc, text).filter(|&owner| self.window(owner)) else { continue };
                    Site::Unit { to: a, owner, at: index }
                } else if let Some((to, selector, first)) = piece(p.f, op) {
                    let Some(site) = self.piece(p, pc, to, selector, first).filter(|_| p.loops[pc] && self.sites.len() < limit) else { continue };
                    site
                } else { continue }
            };
            self.sites.insert(pc, site);
        }
    }

    fn bit(&self, fact: Fact) -> u64 {
        let place = |list: &[usize], r: usize| list.iter().position(|&own| own == r);
        match fact {
            Fact::Quiet => 1,
            Fact::Room => 2,
            Fact::Pending => 4,
            Fact::Window(r) => place(&self.windows, r).map_or(0, |at| 8 << at),
            Fact::Row(r) => place(&self.rows, r).map_or(0, |at| 8 << (MAX_WINDOWS + at)),
        }
    }

    fn all_windows(&self) -> u64 { self.windows.iter().map(|&r| self.bit(Fact::Window(r))).sum() }

    fn all_rows(&self) -> u64 { self.rows.iter().map(|&r| self.bit(Fact::Row(r))).sum() }

    /// Where the locals lose what they say.
    fn facts(&mut self, p: &Planner) {
        let n = p.f.blocks.len();
        let (mut ends, mut starts) = (vec![0u64; n], vec![0u64; n]);
        for (pc, block) in p.f.blocks.iter().enumerate() {
            // A piece writes its slot in the ordinary way.
            let own = self.sites.get(&pc).filter(|site| !matches!(site, Site::Cut { .. }));
            if !keeps_windows(p.f, p.analysis, pc) { ends[pc] |= self.all_windows(); }
            if own.is_none() && !keeps_room(p.f, p.analysis, pc) { ends[pc] |= self.bit(Fact::Room) | self.bit(Fact::Pending); }
            if p.suspends(pc) { ends[pc] |= self.all_rows(); }
            let mut lost: BTreeSet<_> = writes(block.operation).into_iter().flatten().collect();
            if !keeps_operands(block.operation) { reads(block.operation, |r| { lost.insert(r); }); }
            // A site sets the row of its own result.
            let result = own.map(|_| writes(block.operation));
            for &r in &lost {
                ends[pc] |= self.bit(Fact::Window(r));
                if !result.is_some_and(|own| own.contains(&Some(r))) { ends[pc] |= self.bit(Fact::Row(r)); }
            }
            for row in p.f.releases_at(pc) {
                for r in (0..32).filter(|bit| row.dead & 1 << bit != 0).map(|bit| row.first as usize + bit) {
                    ends[pc] |= self.bit(Fact::Window(r)) | self.bit(Fact::Row(r));
                }
            }
            starts[pc] = match self.sites.get(&pc).copied() {
                None | Some(Site::Equal { .. }) => 0,
                Some(Site::Literal { to, .. } | Site::Variable { to, .. } | Site::Copy { to, .. }) =>
                    self.bit(Fact::Room) | self.bit(Fact::Pending) | self.bit(Fact::Row(to)),
                Some(Site::Character { to, owner, .. }) => self.bit(Fact::Quiet) | self.bit(Fact::Room)
                    | self.bit(Fact::Pending) | self.bit(Fact::Row(to)) | self.opened(owner),
                Some(Site::Unit { owner, .. }) => self.bit(Fact::Quiet) | self.opened(owner),
                Some(Site::Length { text, .. }) => self.bit(Fact::Quiet) | match text {
                    Text::Slot(register, _) => self.bit(Fact::Window(register)),
                    _ => 0,
                },
                Some(Site::Find { .. } | Site::Cut { .. } | Site::Choice { .. }) => self.bit(Fact::Quiet),
                Some(Site::Assign { from, .. }) => self.bit(Fact::Room) | self.bit(Fact::Pending) | self.bit(Fact::Row(from)),
            };
        }
        let mut known = vec![0u64; n];
        let mut seen = vec![false; n];
        let mut work = vec![0];
        (known[0], seen[0]) = (if self.resumes { 0 } else { self.all_rows() }, true);
        while let Some(pc) = work.pop() {
            let before = known[pc];
            let after = before & !ends[pc] | starts[pc];
            let mut visit = |next: usize, state: u64| {
                if !seen[next] || known[next] | state != known[next] {
                    (known[next], seen[next]) = (known[next] | state, true);
                    work.push(next);
                }
            };
            if let Some(catch) = p.f.blocks[pc].catch { visit(catch.block, before | after); }
            successors(p.f, pc, |next| visit(next, after));
            if pc == 0 { for &next in &p.analysis.resumes { visit(next, 0); } }
        }
        (self.ends, self.known) = (ends, known);
    }

    fn opened(&self, owner: Owner) -> u64 {
        match owner {
            Owner::Register(register) => self.bit(Fact::Window(register)),
            Owner::Literal(_) => 0,
        }
    }

    pub(super) fn any(&self) -> bool { !self.ends.is_empty() }

    /// A literal for a variable needs the bounds, even if nothing waits.
    fn tables(&self) -> bool {
        !self.rows.is_empty() || self.sites.values().any(|site| matches!(site, Site::Assign { .. }))
    }

    pub(super) fn contains(&self, pc: usize) -> bool { self.sites.contains_key(&pc) }

    /// Instructions that no other staging may take for an ordinary copy.
    pub(super) fn dead_copies(&self) -> BTreeSet<usize> {
        self.sites.iter().filter(|(_, site)| matches!(site, Site::Literal { .. } | Site::Variable { .. } | Site::Copy { .. })).map(|(&pc, _)| pc).collect()
    }

    /// Accesses that read a native local.
    pub(super) fn consumers(&self) -> impl Iterator<Item = usize> + '_ {
        self.sites.iter().filter(|(_, site)| matches!(site, Site::Character { .. } | Site::Unit { .. } | Site::Cut { .. } | Site::Find { .. }))
            .map(|(&pc, _)| pc)
    }

    /// A direct read of a character takes its index from the local. Any other
    /// reader of that slot must write it back itself.
    pub(super) fn settle(&mut self, program: &Program, f: &Function, analysis: &Analysis, dirty: &[Vec<usize>], switches: &Switches) {
        if !self.sites.keys().any(|&pc| !dirty[pc].is_empty()) { return; }
        let none = BTreeSet::new();
        let Some(p) = Planner::new(program, f, analysis, &none, switches) else { return };
        let own: BTreeSet<_> = self.consumers().collect();
        self.flushes = self.sites.keys().copied().filter(|&pc| !dirty[pc].is_empty()
            && (!own.contains(&pc) || !dirty[pc].iter().all(|&r| p.written_back(pc, r, dirty)))).collect();
    }

    pub(super) fn flushes(&self, pc: usize) -> bool { self.flushes.contains(&pc) }

    /// An instruction that can make a collection due ends the quiet time.
    pub(super) fn polls(&mut self, breaks: impl Fn(usize) -> bool) {
        for (pc, ends) in self.ends.iter_mut().enumerate() {
            if breaks(pc) && !self.sites.contains_key(&pc) { *ends |= 1; }
        }
    }

    /// End the facts of the instructions from `start` to `end`.
    pub(super) fn reset(&self, out: &mut String, start: usize, end: usize) {
        if !self.any() { return; }
        let lost = (start..end).fold(0, |all, pc| all | self.ends[pc] & self.known[pc]);
        self.end(out, lost, &format!("text_reset_{start}"));
    }

    fn end(&self, out: &mut String, lost: u64, name: &str) {
        let has = |fact: Fact| lost & self.bit(fact) != 0;
        if has(Fact::Pending) { self.follow(out, name); }
        if has(Fact::Quiet) { out.push_str("  store i1 false, ptr %text_quiet\n"); }
        if has(Fact::Room) { self.forget_room(out); }
        for &r in self.windows.iter().filter(|&&r| has(Fact::Window(r))) {
            writeln!(out, "  store i1 false, ptr %text_open_{r}\n  store i32 0, ptr %text_ascii_{r}\n  store i32 0, ptr %text_bytes_{r}").unwrap();
        }
        for &r in self.rows.iter().filter(|&&r| has(Fact::Row(r))) { self.forget_row(out, r); }
    }

    /// Other code runs these instructions in its own way.
    pub(super) fn passed(&self, out: &mut String, start: usize, end: usize) {
        if !self.any() { return; }
        self.taken.borrow_mut().extend(self.sites.range(start..end).filter(|(_, site)| match site {
            Site::Equal { left, right, .. } => [left, right].iter().any(|text| !matches!(text, Text::Slot(..))),
            _ => true,
        }).map(|(&pc, _)| pc));
        let lost = (start..end).fold(0, |all, pc| all | self.ends[pc]);
        let name = format!("text_passed_{start}_{}", out.len());
        self.end(out, lost & if self.tables() { !0 } else { !self.bit(Fact::Pending) }, &name);
    }

    pub(super) fn taken(&self) -> BTreeSet<usize> { self.taken.take() }

    /// Another body runs in this frame.
    pub(super) fn entered(&self, out: &mut String, pc: usize) {
        if !self.any() { return; }
        let pending = if self.tables() { self.bit(Fact::Pending) } else { 0 };
        self.end(out, 1 | self.bit(Fact::Room) | pending | self.all_windows(), &format!("text_entered_{pc}"));
    }

    /// A checkpoint can look at the storage again.
    pub(super) fn after_checkpoint(&self, out: &mut String) {
        if self.any() { self.forget_room(out); }
    }

    fn forget_room(&self, out: &mut String) {
        if self.tables() { out.push_str("  store i32 0, ptr %text_room\n"); }
    }

    fn forget_row(&self, out: &mut String, r: usize) {
        writeln!(out, "  store i32 -1, ptr %text_held_{r}\n  store i32 -1, ptr %text_want_{r}").unwrap();
    }

    /// Give all slots the lengths of their rows.
    fn follow(&self, out: &mut String, name: &str) {
        writeln!(out, "  %{name}_pending = load i32, ptr %text_rows\n  %{name}_waits = icmp ne i32 %{name}_pending, 0
  br i1 %{name}_waits, label %{name}_follow, label %{name}_exact, !prof !4\n{name}_follow:
  call void @uvm_str_follow(ptr %position, ptr %text_rows)\n  br label %{name}_exact\n{name}_exact:").unwrap();
    }

    pub(super) fn entry(&self, out: &mut String, layout: Layout10) {
        if !self.any() { return; }
        out.push_str("  %text_view = alloca %uvm_sview\n  %text_quiet = alloca i1\n  store i1 false, ptr %text_quiet\n");
        for r in &self.windows {
            writeln!(out, "  %text_open_{r} = alloca i1\n  store i1 false, ptr %text_open_{r}
  %text_data_{r} = alloca ptr\n  store ptr null, ptr %text_data_{r}
  %text_units_{r} = alloca i32\n  store i32 0, ptr %text_units_{r}
  %text_ascii_{r} = alloca i32\n  store i32 0, ptr %text_ascii_{r}
  %text_bytes_{r} = alloca i32\n  store i32 0, ptr %text_bytes_{r}").unwrap();
        }
        if !self.tables() { return; }
        // `uvm_text_rows` of the prelude.
        let (pointer, size) = (layout.pointer_bytes as usize, 8 + layout.pointer_bytes as usize);
        let first = (12 + MAX_ROWS + 4 * MAX_VARIABLES).next_multiple_of(pointer);
        writeln!(out, "  %text_rows = alloca [{} x i8], align 8\n  store i32 0, ptr %text_rows
  %text_room = getelementptr i8, ptr %text_rows, i32 4\n  store i32 0, ptr %text_room
  %text_count = getelementptr i8, ptr %text_rows, i32 8\n  store i32 {}, ptr %text_count", first + size * self.rows.len(), self.rows.len()).unwrap();
        for (half, registers) in self.rows.chunks(4).enumerate() {
            let packed = registers.iter().rev().fold(0u32, |all, &r| all << 8 | r as u32);
            writeln!(out, "  %text_registers_{half} = getelementptr i8, ptr %text_rows, i32 {}\n  store i32 {}, ptr %text_registers_{half}", 12 + 4 * half, packed as i32).unwrap();
        }
        // A new frame has empty slots. They need no text of the length zero.
        let held = if self.resumes { -1 } else { 0 };
        for (row, r) in self.rows.iter().enumerate() {
            let at = first + size * row;
            writeln!(out, "  %text_held_{r} = getelementptr i8, ptr %text_rows, i32 {at}\n  store i32 {held}, ptr %text_held_{r}
  %text_want_{r} = getelementptr i8, ptr %text_rows, i32 {}\n  store i32 {held}, ptr %text_want_{r}
  %text_record_{r} = getelementptr i8, ptr %text_rows, i32 {}\n  %text_code_{r} = alloca i32\n  store i32 -1, ptr %text_code_{r}", at + 4, at + 8).unwrap();
        }
    }
}

/// The byte and UTF-16 lengths of a literal and the words for `uvm_str_is`.
fn forms(text: &str) -> (usize, usize, [i32; 2]) {
    let (len, units) = (text.len(), text.chars().map(char::len_utf16).sum::<usize>());
    let mut bytes = [0u8; 8];
    if len <= 6 {
        bytes[0] = (1 | len << 1 | units << 4) as u8;
        bytes[1..=len].copy_from_slice(text.as_bytes());
    } else {
        bytes.copy_from_slice(&text.as_bytes()[..8.min(len)].iter().copied().chain([0; 8]).take(8).collect::<Vec<_>>());
    }
    let word = |at: usize| i32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"));
    (len, units, [word(0), word(4)])
}

impl Context<'_> {
    fn xtensa(&self) -> bool { self.layout.pointer_bytes == 4 }

    fn literal(&self, constant: usize) -> &str {
        match self.program.constants.get(constant) {
            Some(Constant::String(text)) => text,
            _ => unreachable!("a planned literal is a text"),
        }
    }

    fn slot(&self, out: &mut String, name: &str, register: usize) -> String {
        strings::slot(out, name, register, self.xtensa())
    }

    fn pool(&self, out: &mut String, name: &str, constant: usize) -> String {
        writeln!(out, "  %{name}_pool = getelementptr %uvm_invocation, ptr %position, i32 0, i32 6
  %{name}_constants = load ptr, ptr %{name}_pool
  %{name}_literal = getelementptr %uvm_slot, ptr %{name}_constants, i32 {constant}").unwrap();
        strings::sref(out, name, &format!("%{name}_literal"), self.xtensa())
    }

    /// The address of a text outside of a native local.
    fn reference(&self, out: &mut String, name: &str, text: Text) -> String {
        let slot = match text {
            Text::Literal(constant) => return self.pool(out, name, constant),
            Text::Variable(cell) => cells::handle(out, name, cell, self.layout),
            Text::Character(register) | Text::Slot(register, _) => self.slot(out, name, register),
        };
        strings::sref(out, name, &slot, self.xtensa())
    }

    /// The address of a text. Any other value continues in the slow form.
    fn operand(&self, out: &mut String, p: &str, name: &str, text: Text) -> String {
        let name = format!("{p}_{name}");
        let Text::Slot(register, false) = text else { return self.reference(out, &name, text) };
        let slot = self.slot(out, &name, register);
        writeln!(out, "  %{name}_tag = load i8, ptr {slot}, align 1\n  %{name}_text = icmp eq i8 %{name}_tag, 3
  br i1 %{name}_text, label %{name}_is, label %{p}_slow, !prof !3\n{name}_is:").unwrap();
        strings::sref(out, &name, &slot, self.xtensa())
    }

    /// Any place behind the end of a text means its end.
    fn place(&self, out: &mut String, p: &str, name: &str, place: Place) -> String {
        match place {
            Place::Start => "0".into(),
            Place::End => i32::MAX.to_string(),
            Place::At(register, unsigned) => {
                writeln!(out, "  %{p}_{name} = load i32, ptr %r{register}").unwrap();
                if !unsigned { return format!("%{p}_{name}"); }
                writeln!(out, "  %{p}_{name}_far = icmp slt i32 %{p}_{name}, 0
  %{p}_{name}_near = select i1 %{p}_{name}_far, i32 {}, i32 %{p}_{name}", i32::MAX).unwrap();
                format!("%{p}_{name}_near")
            }
        }
    }

    fn charge(&self, out: &mut String, name: &str) {
        writeln!(out, "  %{name}_count = load i32, ptr %pending\n  %{name}_counted = add i32 %{name}_count, 1\n  store i32 %{name}_counted, ptr %pending").unwrap();
    }

    /// Store a test of the text at `text` against a literal.
    fn is(&self, out: &mut String, name: &str, text: &str, constant: usize) -> String {
        let (len, _, [first, second]) = forms(self.literal(constant));
        let literal = if len > 8 { self.pool(out, &format!("{name}_with"), constant) } else { "null".into() };
        writeln!(out, "  %{name}_is = call i32 @uvm_str_is(ptr {text}, ptr {literal}, i32 {len}, i32 {first}, i32 {second})
  %{name}_same = icmp ne i32 %{name}_is, 0").unwrap();
        format!("%{name}_same")
    }
}

impl Texts {
    /// The direct form of an instruction, with the checked operation for its
    /// other cases.
    pub(super) fn emit(&self, out: &mut String, cx: &Context, pc: usize) {
        let p = format!("text_{pc}");
        let next = format!("pc_{}", pc + 1);
        let Operation::Value { a, b, c, .. } = cx.function.blocks[pc].operation else { unreachable!() };
        writeln!(out, "  ; silicts-pc {pc}").unwrap();
        cx.charge(out, &p);
        match self.sites[&pc] {
            Site::Literal { to, constant } => {
                let len = cx.literal(constant).len();
                if len <= MAX_WAITING {
                    let record = (len > 6).then(|| {
                        let text = cx.pool(out, &format!("{p}_long"), constant);
                        writeln!(out, "  %{p}_record = load ptr, ptr {text}").unwrap();
                        format!("%{p}_record")
                    });
                    self.wait(out, pc, to, len, record);
                } else {
                    writeln!(out, "  br label %{p}_hold").unwrap();
                }
                self.hold(out, pc, to, &next, |out| cx.pool(out, &format!("{p}_from"), constant));
            }
            Site::Variable { to, cell } => {
                let operands = self.place(to) | cell << 16;
                writeln!(out, "  store i32 {pc}, ptr %position_pc, !alias.scope !2
  %{p}_read = call i32 @uvm_str_get(ptr %ctx, ptr %position, ptr %text_rows, i32 {operands})").unwrap();
                fast_status(out, &format!("{p}_read"), &format!("{p}_read"), &next);
            }
            Site::Character { to, owner, at, bytes, kept } => {
                self.read(out, cx, pc, owner, at, bytes);
                self.poll(out, &p, cx.gc_hint);
                writeln!(out, "  %{p}_code = zext i8 %{p}_byte to i32\n  store i32 %{p}_code, ptr %text_code_{to}").unwrap();
                if kept {
                    writeln!(out, "  %{p}_held = load i32, ptr %text_held_{to}\n  %{p}_one = icmp eq i32 %{p}_held, 1
  br i1 %{p}_one, label %{p}_put, label %{p}_hold, !prof !3\n{p}_put:").unwrap();
                    let slot = cx.slot(out, &format!("{p}_dst"), to);
                    writeln!(out, "  call void @uvm_str_put(ptr {slot}, i32 %{p}_code)\n  br label %{next}").unwrap();
                    self.hold(out, pc, to, &format!("{p}_put"), |_| "null".into());
                } else {
                    self.wait(out, pc, to, 1, None);
                    self.hold(out, pc, to, &next, |_| "null".into());
                }
                writeln!(out, "{p}_slow:").unwrap();
                self.leave(out, &p, pc, to);
                let name = if matches!(cx.function.blocks[pc].operation, Operation::Value { opcode: 81, .. }) { "seq_get" } else { "value_op" };
                self.checked(out, cx, pc, name, (a, b, c), &format!("{p}_found"));
                writeln!(out, "{p}_found:").unwrap();
                let slot = cx.slot(out, &format!("{p}_result"), to);
                let text = strings::sref(out, &format!("{p}_result"), &slot, cx.xtensa());
                writeln!(out, "  %{p}_ascii = call i32 @uvm_str_ascii(ptr {text})\n  store i32 %{p}_ascii, ptr %text_code_{to}\n  br label %{next}").unwrap();
            }
            Site::Unit { to, owner, at } => {
                self.read(out, cx, pc, owner, at, false);
                self.poll(out, &p, cx.gc_hint);
                writeln!(out, "  %{p}_bits = zext i8 %{p}_byte to i64").unwrap();
                store_bits(out, to, cx.kinds[to], &format!("%{p}_bits"), &format!("{p}_unit"));
                writeln!(out, "  store i1 true, ptr %dirty_{to}\n  br label %{next}\n{p}_slow:").unwrap();
                self.unknown(out, &p, pc);
                self.checked(out, cx, pc, "value_op", (a, b, c), &format!("{p}_reload"));
                writeln!(out, "{p}_reload:").unwrap();
                strings::reload(out, to, cx.kinds[to], &format!("{p}_reload"), cx.xtensa(), &next);
            }
            Site::Equal { to, left, right } => {
                self.equal(out, cx, &p, to, left, right);
                writeln!(out, "{p}_set:\n  store i1 true, ptr %dirty_{to}\n  br label %{next}").unwrap();
            }
            Site::Length { to, text, bytes, poll } => {
                if poll { self.poll(out, &p, cx.gc_hint); }
                self.length(out, cx, &p, to, text, bytes);
                writeln!(out, "{p}_set:\n  store i1 true, ptr %dirty_{to}\n  br label %{next}").unwrap();
                if matches!(text, Text::Slot(_, false)) {
                    writeln!(out, "{p}_slow:").unwrap();
                    self.unknown(out, &p, pc);
                    self.checked(out, cx, pc, "value_op", (a, b, c), &format!("{p}_reload"));
                    writeln!(out, "{p}_reload:").unwrap();
                    strings::reload(out, to, cx.kinds[to], &format!("{p}_reload"), cx.xtensa(), &next);
                }
            }
            Site::Cut { to, text, from, end, relative } => {
                self.poll(out, &p, cx.gc_hint);
                let source = cx.operand(out, &p, "from", text);
                let (from, end) = (cx.place(out, &p, "first", from), cx.place(out, &p, "last", end));
                let slot = cx.slot(out, &format!("{p}_dst"), to);
                writeln!(out, "  store i32 {pc}, ptr %position_pc, !alias.scope !2
  %{p}_charge = getelementptr %uvm_invocation, ptr %position, i32 0, i32 5
  %{p}_cut = call i32 @uvm_str_cut(ptr %ctx, ptr %{p}_charge, ptr {slot}, ptr {source}, i32 {from}, i32 {end}, i32 {})
  %{p}_wide = icmp eq i32 %{p}_cut, -1\n  br i1 %{p}_wide, label %{p}_slow, label %{p}_done, !prof !4\n{p}_done:", u32::from(relative)).unwrap();
                fast_status(out, &format!("{p}_cut"), &format!("{p}_cut"), &next);
                writeln!(out, "{p}_slow:").unwrap();
                self.unknown(out, &p, pc);
                self.checked(out, cx, pc, "value_op", (a, b, c), &next);
            }
            Site::Find { to, text, needle, at, selector } => {
                self.poll(out, &p, cx.gc_hint);
                let source = cx.operand(out, &p, "from", text);
                let needle = cx.operand(out, &p, "with", needle);
                let at = cx.place(out, &p, "at", at);
                let (name, ends) = match selector {
                    69 | 70 => ("find", ""),
                    71 => ("fits", ", i32 0"),
                    _ => ("fits", ", i32 1"),
                };
                writeln!(out, "  %{p}_found = call i32 @uvm_str_{name}(ptr {source}, ptr {needle}, i32 {at}{ends})
  %{p}_wide = icmp eq i32 %{p}_found, -2\n  br i1 %{p}_wide, label %{p}_slow, label %{p}_done, !prof !4\n{p}_done:").unwrap();
                if selector == 69 {
                    writeln!(out, "  store i32 %{p}_found, ptr %r{to}").unwrap();
                } else {
                    writeln!(out, "  %{p}_there = icmp {} i32 %{p}_found, 0\n  store i1 %{p}_there, ptr %r{to}", if selector == 70 { "sge" } else { "ne" }).unwrap();
                }
                writeln!(out, "  store i1 true, ptr %dirty_{to}\n  br label %{next}\n{p}_slow:").unwrap();
                self.unknown(out, &p, pc);
                self.checked(out, cx, pc, "value_op", (a, b, c), &format!("{p}_reload"));
                writeln!(out, "{p}_reload:").unwrap();
                strings::reload(out, to, cx.kinds[to], &format!("{p}_reload"), cx.xtensa(), &next);
            }
            Site::Copy { to, from } => {
                writeln!(out, "  %{p}_code = load i32, ptr %text_code_{from}\n  store i32 %{p}_code, ptr %text_code_{to}
  %{p}_plain = icmp sgt i32 %{p}_code, -1\n  br i1 %{p}_plain, label %{p}_one, label %{p}_slow, !prof !3\n{p}_one:").unwrap();
                self.wait(out, pc, to, 1, None);
                self.hold(out, pc, to, &next, |_| "null".into());
                writeln!(out, "{p}_slow:").unwrap();
                self.leave(out, &p, pc, to);
                self.checked(out, cx, pc, "move", (a, b, c), &next);
            }
            Site::Choice { to, text } => {
                self.poll(out, &p, cx.gc_hint);
                if let Text::Character(register) = text {
                    let cases = cx.switches.characters(cx.program, pc);
                    writeln!(out, "  %{p}_code = load i32, ptr %text_code_{register}\n  %{p}_plain = icmp sgt i32 %{p}_code, -1
  br i1 %{p}_plain, label %{p}_one, label %{p}_wide, !prof !3\n{p}_one:\n  switch i32 %{p}_code, label %{p}_none [").unwrap();
                    for (byte, _) in &cases { writeln!(out, "    i32 {byte}, label %{p}_is_{byte}").unwrap(); }
                    writeln!(out, "  ]\n{p}_none:\n  store i8 -1, ptr %r{to}\n  br label %{p}_set").unwrap();
                    for (byte, ordinal) in &cases {
                        writeln!(out, "{p}_is_{byte}:\n  store i8 {ordinal}, ptr %r{to}\n  br label %{p}_set").unwrap();
                    }
                    writeln!(out, "{p}_wide:").unwrap();
                }
                let source = cx.reference(out, &format!("{p}_from"), text);
                cx.switches.select(out, pc, &format!("{p}_sw"), &source, cx.xtensa());
                writeln!(out, "  store i8 %{p}_sw_result8, ptr %r{to}\n  br label %{p}_set\n{p}_set:\n  store i1 true, ptr %dirty_{to}\n  br label %{next}").unwrap();
            }
            Site::Assign { cell, from, constant, waits } => {
                let number = self.variables.iter().position(|&own| own == cell).expect("a planned variable");
                let row = if waits { self.place(from) } else { MAX_ROWS };
                let operands = (row | number << 8 | cell << 16 | from << 24) as u32 as i32;
                let source = cx.pool(out, &format!("{p}_from"), constant);
                writeln!(out, "  store i32 {pc}, ptr %position_pc, !alias.scope !2
  %{p}_set = call i32 @uvm_str_set(ptr %ctx, ptr %position, ptr %text_rows, i32 {operands}, ptr {source})").unwrap();
                fast_status(out, &format!("{p}_set"), &format!("{p}_set"), &next);
            }
        }
    }

    fn place(&self, register: usize) -> usize {
        self.rows.iter().position(|&r| r == register).expect("a planned row")
    }

    /// The register only needs a text of `len` bytes. Continue in `hold` if its
    /// slot owns something or the storage has not been checked.
    /// The literal can own its record, except in a fixed image.
    fn wait(&self, out: &mut String, pc: usize, to: usize, len: usize, record: Option<String>) {
        let p = format!("text_{pc}");
        let later = if record.is_some() { "fixed" } else { "later" };
        writeln!(out, "  %{p}_held = load i32, ptr %text_held_{to}\n  %{p}_same = icmp eq i32 %{p}_held, {len}
  br i1 %{p}_same, label %{p}_wait, label %{p}_other\n{p}_other:
  %{p}_room = load i32, ptr %text_room\n  %{p}_free = icmp eq i32 %{p}_room, 2\n  br i1 %{p}_free, label %{p}_bare, label %{p}_hold\n{p}_bare:
  %{p}_known = icmp sgt i32 %{p}_held, -1\n  br i1 %{p}_known, label %{p}_{later}, label %{p}_hold, !prof !3").unwrap();
        if let Some(record) = &record {
            writeln!(out, "{p}_fixed:\n  %{p}_owners = load i32, ptr {record}\n  %{p}_immortal = icmp slt i32 %{p}_owners, 0
  br i1 %{p}_immortal, label %{p}_later, label %{p}_hold, !prof !3").unwrap();
        }
        writeln!(out, "{p}_later:\n  store i32 1, ptr %text_rows\n  br label %{p}_wait\n{p}_wait:\n  store i32 {len}, ptr %text_want_{to}").unwrap();
        if let Some(record) = record { writeln!(out, "  store ptr {record}, ptr %text_record_{to}").unwrap(); }
        writeln!(out, "  br label %pc_{}", pc + 1).unwrap();
    }

    /// Store `source`, or any text of one byte for null, in the ordinary way.
    /// This can find that the next texts may wait.
    fn hold(&self, out: &mut String, pc: usize, to: usize, next: &str, source: impl Fn(&mut String) -> String) {
        let p = format!("text_{pc}");
        let row = self.place(to);
        writeln!(out, "{p}_hold:").unwrap();
        let source = source(out);
        writeln!(out, "  store i32 {pc}, ptr %position_pc, !alias.scope !2
  %{p}_stored = call i32 @uvm_str_hold(ptr %ctx, ptr %position, ptr %text_rows, i32 {row}, ptr {source})").unwrap();
        fast_status(out, &format!("{p}_stored"), &format!("{p}_stored"), next);
    }

    /// The checked operation can change the storage.
    fn unknown(&self, out: &mut String, p: &str, pc: usize) {
        if self.tables() && (self.known[pc] & self.bit(Fact::Pending)) != 0 { self.follow(out, &format!("{p}_rows")); }
        out.push_str("  store i1 false, ptr %text_quiet\n");
        self.forget_room(out);
    }

    /// The checked operation fills the slot itself.
    fn leave(&self, out: &mut String, p: &str, pc: usize, to: usize) {
        self.unknown(out, p, pc);
        self.forget_row(out, to);
    }

    fn checked(&self, out: &mut String, cx: &Context, pc: usize, name: &str, (a, b, c): (usize, usize, usize), next: &str) {
        writeln!(out, "  store i32 {pc}, ptr %position_pc, !alias.scope !2\n{}  %text_{pc}_status = call i32 @uvm_aot_{name}(ptr %ctx, i32 {a}, i32 {b}, i32 {c})", cx.flush).unwrap();
        fast_status(out, &format!("text_{pc}_status"), &format!("text_{pc}_status"), next);
    }

    fn poll(&self, out: &mut String, p: &str, gc_hint: usize) {
        if gc_hint != 0 { return; }
        writeln!(out, "  %{p}_quiet = load i1, ptr %text_quiet\n  br i1 %{p}_quiet, label %{p}_polled, label %{p}_poll, !prof !3\n{p}_poll:
  call void @uvm_aot_collect_if_due(ptr %ctx)\n  store i1 true, ptr %text_quiet").unwrap();
        self.forget_room(out);
        writeln!(out, "  br label %{p}_polled\n{p}_polled:").unwrap();
    }

    /// Another value than a text continues in the slow form.
    fn open(&self, out: &mut String, cx: &Context, p: &str, register: usize) {
        let text = cx.operand(out, p, "from", Text::Slot(register, tag(cx.function, register) == Some(3)));
        writeln!(out, "  call void @uvm_sview_of(ptr %text_view, ptr {text})\n  %{p}_view_data = load ptr, ptr %text_view
  %{p}_view_bytes_ptr = getelementptr %uvm_sview, ptr %text_view, i32 0, i32 1\n  %{p}_view_bytes = load i32, ptr %{p}_view_bytes_ptr
  %{p}_view_units_ptr = getelementptr %uvm_sview, ptr %text_view, i32 0, i32 2\n  %{p}_view_units = load i32, ptr %{p}_view_units_ptr
  %{p}_view_plain = icmp eq i32 %{p}_view_bytes, %{p}_view_units\n  %{p}_view_ascii = select i1 %{p}_view_plain, i32 %{p}_view_bytes, i32 0
  store ptr %{p}_view_data, ptr %text_data_{register}\n  store i32 %{p}_view_bytes, ptr %text_bytes_{register}
  store i32 %{p}_view_units, ptr %text_units_{register}\n  store i32 %{p}_view_ascii, ptr %text_ascii_{register}
  store i1 true, ptr %text_open_{register}").unwrap();
    }

    /// Leave an ASCII character in `byte`. Any other case is slow.
    fn read(&self, out: &mut String, cx: &Context, pc: usize, owner: Owner, at: usize, bytes: bool) {
        let p = format!("text_{pc}");
        writeln!(out, "  %{p}_at = load i32, ptr %r{at}").unwrap();
        match owner {
            Owner::Literal(constant) => {
                let (len, units, ..) = forms(cx.literal(constant));
                let limit = if bytes || len == units { len } else { 0 };
                writeln!(out, "  %{p}_in = icmp ult i32 %{p}_at, {limit}\n  br i1 %{p}_in, label %{p}_inside, label %{p}_slow, !prof !3\n{p}_inside:").unwrap();
                let text = cx.pool(out, &format!("{p}_from"), constant);
                writeln!(out, "  call void @uvm_sview_of(ptr %text_view, ptr {text})\n  %{p}_data = load ptr, ptr %text_view").unwrap();
            }
            Owner::Register(register) => {
                let limit = if bytes { "bytes" } else { "ascii" };
                writeln!(out, "  br label %{p}_test\n{p}_test:\n  %{p}_limit = load i32, ptr %text_{limit}_{register}
  %{p}_in = icmp ult i32 %{p}_at, %{p}_limit\n  br i1 %{p}_in, label %{p}_inside, label %{p}_out, !prof !3\n{p}_out:
  %{p}_seen = load i1, ptr %text_open_{register}\n  br i1 %{p}_seen, label %{p}_slow, label %{p}_open\n{p}_open:").unwrap();
                self.open(out, cx, &p, register);
                writeln!(out, "  br label %{p}_test\n{p}_inside:\n  %{p}_data = load ptr, ptr %text_data_{register}").unwrap();
            }
        }
        writeln!(out, "  %{p}_place = getelementptr i8, ptr %{p}_data, i32 %{p}_at\n  %{p}_byte = load i8, ptr %{p}_place, align 1").unwrap();
        if bytes {
            writeln!(out, "  %{p}_plain = icmp sgt i8 %{p}_byte, -1\n  br i1 %{p}_plain, label %{p}_single, label %{p}_slow, !prof !3\n{p}_single:").unwrap();
        }
    }

    fn length(&self, out: &mut String, cx: &Context, p: &str, to: usize, text: Text, bytes: bool) {
        let done = |out: &mut String, value: &str| writeln!(out, "  store i32 {value}, ptr %r{to}\n  br label %{p}_set").unwrap();
        let count = |out: &mut String| {
            let from = cx.reference(out, &format!("{p}_from"), text);
            writeln!(out, "  %{p}_len = call i32 @uvm_str_count(ptr {from}, i32 {})", u32::from(bytes)).unwrap();
            done(out, &format!("%{p}_len"));
        };
        match text {
            Text::Literal(constant) => {
                let (len, units, ..) = forms(cx.literal(constant));
                done(out, &if bytes { len } else { units }.to_string());
            }
            Text::Character(register) => {
                writeln!(out, "  %{p}_code = load i32, ptr %text_code_{register}\n  %{p}_plain = icmp sgt i32 %{p}_code, -1
  br i1 %{p}_plain, label %{p}_one, label %{p}_wide, !prof !3\n{p}_one:").unwrap();
                done(out, "1");
                writeln!(out, "{p}_wide:").unwrap();
                count(out);
            }
            Text::Variable(_) => count(out),
            Text::Slot(register, _) => {
                writeln!(out, "  %{p}_seen = load i1, ptr %text_open_{register}\n  br i1 %{p}_seen, label %{p}_known, label %{p}_open, !prof !3\n{p}_open:").unwrap();
                self.open(out, cx, p, register);
                writeln!(out, "  br label %{p}_known\n{p}_known:\n  %{p}_len = load i32, ptr %text_{}_{register}", if bytes { "bytes" } else { "units" }).unwrap();
                done(out, &format!("%{p}_len"));
            }
        }
    }

    fn equal(&self, out: &mut String, cx: &Context, p: &str, to: usize, left: Text, right: Text) {
        let done = |out: &mut String, value: &str| writeln!(out, "  store i1 {value}, ptr %r{to}\n  br label %{p}_set").unwrap();
        // Only a text can equal one. The others go to `other`.
        let slot = |out: &mut String, name: &str, text: Text| {
            let Text::Slot(register, false) = text else { return cx.reference(out, name, text) };
            let slot = cx.slot(out, name, register);
            writeln!(out, "  %{name}_tag = load i8, ptr {slot}, align 1\n  %{name}_text = icmp eq i8 %{name}_tag, 3
  br i1 %{name}_text, label %{name}_both, label %{name}_none\n{name}_none:").unwrap();
            done(out, "false");
            writeln!(out, "{name}_both:").unwrap();
            strings::sref(out, name, &slot, cx.xtensa())
        };
        let eq = |out: &mut String, name: &str, a: &str, b: &str| {
            writeln!(out, "  %{name}_eq = call i32 @uvm_str_eq(ptr {a}, ptr {b})\n  %{name}_same = icmp ne i32 %{name}_eq, 0").unwrap();
            done(out, &format!("%{name}_same"));
        };
        let (a, b) = (format!("{p}_a"), format!("{p}_b"));
        match (left, right) {
            (Text::Literal(x), Text::Literal(y)) => done(out, &(cx.literal(x) == cx.literal(y)).to_string()),
            (Text::Character(register), Text::Literal(constant)) => {
                let text = cx.literal(constant);
                writeln!(out, "  %{p}_code = load i32, ptr %text_code_{register}").unwrap();
                if text.len() == 1 {
                    writeln!(out, "  %{p}_same = icmp eq i32 %{p}_code, {}", text.as_bytes()[0]).unwrap();
                    done(out, &format!("%{p}_same"));
                } else {
                    writeln!(out, "  %{p}_plain = icmp sgt i32 %{p}_code, -1\n  br i1 %{p}_plain, label %{p}_differs, label %{p}_wide\n{p}_differs:").unwrap();
                    done(out, "false");
                    writeln!(out, "{p}_wide:").unwrap();
                    let from = cx.reference(out, &a, left);
                    let same = cx.is(out, &a, &from, constant);
                    done(out, &same);
                }
            }
            (_, Text::Literal(constant)) => {
                let from = slot(out, &a, left);
                let same = cx.is(out, &a, &from, constant);
                done(out, &same);
            }
            (Text::Character(x), Text::Character(y)) => {
                writeln!(out, "  %{p}_x = load i32, ptr %text_code_{x}\n  %{p}_y = load i32, ptr %text_code_{y}
  %{p}_any = and i32 %{p}_x, %{p}_y\n  %{p}_wide = icmp slt i32 %{p}_any, 0\n  br i1 %{p}_wide, label %{p}_slots, label %{p}_codes\n{p}_codes:
  %{p}_same = icmp eq i32 %{p}_x, %{p}_y").unwrap();
                done(out, &format!("%{p}_same"));
                writeln!(out, "{p}_slots:").unwrap();
                let (from, with) = (cx.reference(out, &a, left), cx.reference(out, &b, right));
                eq(out, &a, &from, &with);
            }
            (_, Text::Character(register)) => {
                let from = slot(out, &a, left);
                writeln!(out, "  %{p}_code = load i32, ptr %text_code_{register}\n  %{p}_plain = icmp sgt i32 %{p}_code, -1
  br i1 %{p}_plain, label %{p}_one, label %{p}_wide\n{p}_one:
  %{p}_is = call i32 @uvm_str_is_byte(ptr {from}, i32 %{p}_code)\n  %{p}_same = icmp ne i32 %{p}_is, 0").unwrap();
                done(out, &format!("%{p}_same"));
                writeln!(out, "{p}_wide:").unwrap();
                let with = cx.reference(out, &b, right);
                eq(out, &b, &from, &with);
            }
            _ => {
                let from = slot(out, &a, left);
                let with = slot(out, &b, right);
                eq(out, &a, &from, &with);
            }
        }
    }
}
