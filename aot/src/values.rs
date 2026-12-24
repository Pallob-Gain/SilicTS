// SilicTS per-value definition webs for native scalar inference. Project
// license not selected.
//! A register can hold several unrelated values: code generation reuses
//! temporaries (class setup in compiler/classes.mjs) and register allocation
//! shares registers between values whose live ranges do not overlap. Facts
//! that guards depend on (use requirements, never-number values, default
//! parameter prologues) are therefore computed per value, not per register.
//!
//! A value is a web: register definitions joined wherever two of them reach a
//! common point at which the register is live. Liveness and control flow use
//! the verifier's operand roles and exceptional edges, exactly as
//! compiler/registers.mjs computes live ranges, so two values that allocation
//! places in one register (disjoint live ranges) always remain two webs and
//! these facts do not change with allocation.
use crate::ir::{CatchTarget, Function, Operation};
use crate::primitive;

const NONE: u32 = u32::MAX;
/// Optional analysis bound: basic blocks x registers entry-state words. A
/// larger function keeps the conservative per-register summary.
const MAX_STATE_WORDS: usize = 1 << 22;
/// Backward liveness sweeps before keeping the per-register summary.
const MAX_LIVENESS_SWEEPS: usize = 1024;

/// One register definition: a parameter or uninitialized register at entry,
/// an instruction's written operand (slot 1 is GENERATOR_YIELD's resume kind),
/// or a catch register on an exceptional edge.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Definition {
    Entry(usize),
    Instruction(usize, usize),
    Catch(usize),
}

pub(crate) struct Values {
    registers: usize,
    count: usize,
    /// Root value of every definition id (see `id`).
    root: Vec<u32>,
    /// Catch-edge definitions, in id order: (catch block, register).
    catches: Vec<(usize, usize)>,
    /// Registers live on entry (only these entry definitions have uses).
    entry_live: Vec<bool>,
    /// Operand values read by each instruction: `reads[start[pc]..start[pc + 1]]`.
    start: Vec<u32>,
    reads: Vec<(u16, u32)>,
}

/// Registers an instruction reads, in the verifier's operand roles
/// (runtime/src/lib.rs `reads`/`arguments`, mirrored by `reads` in
/// compiler/registers.mjs). A new opcode must be added in all three places.
pub(crate) fn reads(operation: Operation, mut visit: impl FnMut(usize)) {
    let window = |c: usize, visit: &mut dyn FnMut(usize)| {
        let first = c & 0xffff;
        for register in first..first + (c >> 16) {
            visit(register);
        }
    };
    match operation {
        Operation::Value { opcode, a, b, c } => {
            if matches!(opcode, 2 | 18 | 19 | 22 | 28 | 39 | 47 | 67 | 74 | 82) {
                visit(a);
            }
            if matches!(
                opcode,
                3..=13 | 17 | 23..=26 | 30..=32 | 38..=40 | 42..=46 | 50..=52 | 56..=58 | 60 | 63 | 68 | 70 | 73 | 74 | 81..=84 | 90..=96
            ) || (opcode == 37 && b != 65535)
            {
                visit(b);
            }
            if opcode == 84 && c != 0 {
                visit((c & 0xffff) - 1);
            }
            if matches!(opcode, 4..=11 | 31 | 56 | 81..=83 | 90..=92 | 94..=96) {
                visit(c);
            }
            if opcode == 46 {
                visit(c & 0xffff);
            }
            if opcode == 60 && !primitive::unary(((c >> 8) & 255) as u8) {
                visit(c >> 16);
            }
            if matches!(opcode, 35 | 36 | 40 | 41 | 53..=55 | 57..=59 | 61 | 64 | 72) {
                window(c, &mut visit);
            }
        }
        Operation::Call { arguments, .. } => window(arguments, &mut visit),
        Operation::Branch { register, .. }
        | Operation::Return { register }
        | Operation::Throw { register } => visit(register),
        Operation::Jump { .. } | Operation::Panic { .. } | Operation::Poll | Operation::ProvenUnwrap
        | Operation::KnownTagTest { .. } => {}
    }
}

/// Registers an instruction writes, by slot (verifier `writes`, plus the
/// resume-kind destination of GENERATOR_YIELD, as in compiler/registers.mjs).
pub(crate) fn writes(operation: Operation) -> [Option<usize>; 2] {
    match operation {
        Operation::Value { opcode, a, c, .. } => {
            let first = matches!(
                opcode,
                0 | 1
                    | 3..=13
                    | 17
                    | 20
                    | 21
                    | 23..=26
                    | 29..=38
                    | 40..=46
                    | 48..=61
                    | 63
                    | 64
                    | 68
                    | 70
                    | 72 | 73
                    | 81
                    | 83..=84
                    | 90..=96
            )
            .then_some(a);
            [first, (opcode == 63).then_some(c & 0xffff)]
        }
        Operation::Call { destination, .. } | Operation::KnownTagTest { destination, .. } => [Some(destination), None],
        _ => [None, None],
    }
}

/// Instructions with an exceptional edge to their innermost handler: THROW and
/// the operations the verifier gives a handler successor (CAUGHT in
/// compiler/registers.mjs).
pub(crate) fn exceptional(operation: Operation) -> bool {
    matches!(
        operation,
        Operation::Throw { .. }
            | Operation::Call { .. }
            | Operation::Value { opcode: 55, b: 209, .. }
            | Operation::Value {
                opcode: 40 | 42 | 43 | 56..=58 | 61 | 64,
                ..
            }
    )
}

/// The handler an instruction's exceptional edge reaches, if any. A truncated
/// kernel prefix may name a handler beyond its blocks; that edge is ignored.
pub(crate) fn handler(function: &Function, pc: usize) -> Option<CatchTarget> {
    let block = &function.blocks[pc];
    block
        .catch
        .filter(|catch| exceptional(block.operation) && catch.block < function.blocks.len())
}

pub(crate) fn successors(function: &Function, pc: usize, mut visit: impl FnMut(usize)) {
    let count = function.blocks.len();
    let mut add = |next: usize| {
        if next < count {
            visit(next);
        }
    };
    match function.blocks[pc].operation {
        Operation::Jump { target } => add(target),
        Operation::Branch { when_false, .. } => {
            add(when_false);
            add(pc + 1);
        }
        Operation::Return { .. } | Operation::Throw { .. } | Operation::Panic { .. } => {}
        _ => add(pc + 1),
    }
}

type Bits = [u64; 4];

/// Select the inputs of one verified continuation without duplicating its
/// frame restore code. More complex subsets keep the checked frame probe.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ResumeLoad {
    Never,
    Always,
    Only(usize),
    Except(usize),
    Checked,
}

/// Native register uses reachable before the next definition, including
/// uses reached over a loop back edge. A managed read can use its frame slot.
pub(crate) struct NativeUses(Vec<Bits>);

impl NativeUses {
    pub(crate) fn new(function: &Function, pure: &[bool]) -> Option<Self> {
        Values::live_where(function, |pc| pure[pc]).map(Self)
    }

    pub(crate) fn all(function: &Function) -> Option<Self> {
        Values::live(function).map(Self)
    }

    /// The registers that one of these operations still reads from the frame.
    /// An AWAIT among them saves every register that a continuation needs.
    pub(crate) fn managed(function: &Function, managed: &[bool]) -> Option<Self> {
        Values::live_reads(function, |pc, visit| if managed[pc] { function.frame_reads(pc, visit) }).map(Self)
    }

    /// The verifier proves initialization at every reachable read, including
    /// the distinct destination and catch writes of AWAIT. A live input must
    /// therefore exist on that continuation, but not necessarily on another.
    /// PC 0 has its own argument loads. Never infer a value's tag from this.
    pub(crate) fn resume_loads(&self, function: &Function, resumes: &[usize]) -> Option<Vec<ResumeLoad>> {
        let mut loads = Vec::with_capacity(function.registers);
        for reg in 0..function.registers {
            let mut needed = 0;
            let mut skipped = 0;
            let mut only = 0;
            let mut except = 0;
            for &pc in resumes.iter().filter(|&&pc| pc != 0) {
                if has(self.0.get(pc)?, reg) {
                    needed += 1;
                    only = pc;
                } else {
                    skipped += 1;
                    except = pc;
                }
                if needed > 1 && skipped > 1 {
                    break;
                }
            }
            loads.push(match (needed, skipped) {
                (0, _) => ResumeLoad::Never,
                (_, 0) => ResumeLoad::Always,
                (1, _) => ResumeLoad::Only(only),
                (_, 1) => ResumeLoad::Except(except),
                _ => ResumeLoad::Checked,
            });
        }
        Some(loads)
    }

    /// Walk backwards from live continuations to the writes that supplied
    /// the saved register. Follow same-representation MOVEs back through
    /// joins and loops. An exceptional edge retains the old value unless
    /// the handler binds the register itself. Reject entry and catch inputs.
    pub(crate) fn resume_definitions(
        &self, function: &Function, resumes: &[usize], reg: usize, same_kind: impl Fn(usize) -> bool,
    ) -> Option<Vec<usize>> {
        let n = function.blocks.len();
        if n > 4096 || reg < function.arity {
            return None;
        }
        let mut incoming = vec![Vec::new(); n];
        // Lowered cleanup blocks can have a dead fallthrough after a
        // return. Only predecessors reachable from entry can supply a slot.
        let mut reachable = vec![false; n];
        let mut work = vec![0];
        while let Some(pc) = work.pop() {
            if std::mem::replace(&mut reachable[pc], true) {
                continue;
            }
            successors(function, pc, |next| {
                incoming[next].push((pc, false));
                work.push(next);
            });
            if let Some(catch) = handler(function, pc) {
                incoming[catch.block].push((pc, true));
                work.push(catch.block);
            }
        }
        let mut pending: Vec<_> = resumes.iter().copied()
            .filter(|&pc| pc != 0 && self.needs(pc, reg)).map(|pc| (pc, reg)).collect();
        // Two paths can name different locals at the very same PC.
        // Bound the number of distinct states for adversarial copy graphs.
        let mut visited = vec![[0; 4]; n];
        let mut remaining = 4 * n;
        let mut defs = Vec::new();
        while let Some((pc, reg)) = pending.pop() {
            if pc == 0 || incoming[pc].is_empty() {
                return None;
            }
            if has(&visited[pc], reg) { continue; }
            remaining = remaining.checked_sub(1)?;
            visited[pc][reg / 64] |= 1 << (reg % 64);
            for &(prev, exceptional) in &incoming[pc] {
                if exceptional {
                    if handler(function, prev)?.register == reg {
                        return None;
                    }
                } else if writes(function.blocks[prev].operation).contains(&Some(reg)) {
                    if let Operation::Value { opcode: 3, b, .. } = function.blocks[prev].operation {
                        if b < function.arity || !same_kind(b) { return None; }
                        pending.push((prev, b));
                    } else {
                        defs.push(prev);
                    }
                    continue;
                }
                pending.push((prev, reg));
            }
        }
        (!defs.is_empty()).then_some(defs)
    }

    pub(crate) fn needs(&self, pc: usize, reg: usize) -> bool {
        self.0.get(pc).is_some_and(|live| has(live, reg))
    }
}
fn has(bits: &Bits, register: usize) -> bool {
    bits[register / 64] & (1 << (register % 64)) != 0
}

fn find(parent: &mut [u32], mut id: u32) -> u32 {
    while parent[id as usize] != id {
        let grand = parent[parent[id as usize] as usize];
        parent[id as usize] = grand;
        id = grand;
    }
    id
}

impl Values {
    pub(crate) fn new(function: &Function) -> Self {
        let mut catches = Vec::new();
        for pc in 0..function.blocks.len() {
            if let Some(catch) = handler(function, pc) {
                if !catches.contains(&(catch.block, catch.register)) {
                    catches.push((catch.block, catch.register));
                }
            }
        }
        let mut values = Self {
            registers: function.registers,
            count: function.blocks.len(),
            root: Vec::new(),
            catches,
            entry_live: vec![false; function.registers],
            start: Vec::new(),
            reads: Vec::new(),
        };
        if function.registers > 256 || !values.webs(function) {
            values.per_register(function);
        }
        values
    }

    fn id(&self, definition: Definition) -> u32 {
        (match definition {
            Definition::Entry(register) => register,
            Definition::Instruction(pc, slot) => self.registers + pc * 2 + slot,
            Definition::Catch(index) => self.registers + self.count * 2 + index,
        }) as u32
    }

    /// Backward liveness per PC, as compiler/registers.mjs `intervals`.
    fn live(function: &Function) -> Option<Vec<Bits>> {
        Self::live_where(function, |_| true)
    }

    fn live_where(function: &Function, reads_at_pc: impl Fn(usize) -> bool) -> Option<Vec<Bits>> {
        Self::live_reads(function, |pc, visit| if reads_at_pc(pc) { reads(function.blocks[pc].operation, visit) })
    }

    fn live_reads(function: &Function, reads_at_pc: impl Fn(usize, &mut dyn FnMut(usize))) -> Option<Vec<Bits>> {
        let count = function.blocks.len();
        if count == 0 || function.registers > 256 {
            return None;
        }
        let mut reads_at = vec![[0u64; 4]; count];
        let mut writes_at = vec![[0u64; 4]; count];
        for (pc, block) in function.blocks.iter().enumerate() {
            reads_at_pc(pc, &mut |register| reads_at[pc][register / 64] |= 1 << (register % 64));
            for register in writes(block.operation).into_iter().flatten() {
                writes_at[pc][register / 64] |= 1 << (register % 64);
            }
        }
        let mut live = vec![[0u64; 4]; count];
        let mut converged = false;
        for _ in 0..MAX_LIVENESS_SWEEPS {
            let mut changed = false;
            for pc in (0..count).rev() {
                let mut next = [0u64; 4];
                successors(function, pc, |successor| {
                    for (word, bits) in next.iter_mut().zip(live[successor]) {
                        *word |= bits;
                    }
                });
                for (word, bits) in next.iter_mut().zip(writes_at[pc]) {
                    *word &= !bits;
                }
                if let Some(catch) = handler(function, pc) {
                    let mut caught = live[catch.block];
                    caught[catch.register / 64] &= !(1 << (catch.register % 64));
                    for (word, bits) in next.iter_mut().zip(caught) {
                        *word |= bits;
                    }
                }
                for (word, bits) in next.iter_mut().zip(reads_at[pc]) {
                    *word |= bits;
                }
                if next != live[pc] {
                    live[pc] = next;
                    changed = true;
                }
            }
            if !changed {
                converged = true;
                break;
            }
        }
        converged.then_some(live)
    }


    /// Per-value webs. Returns false when the optional bound is exceeded.
    fn webs(&mut self, function: &Function) -> bool {
        let count = function.blocks.len();
        let registers = function.registers;
        let Some(live) = Self::live(function) else { return false };
        // Basic blocks for the forward pass.
        let mut leader = vec![false; count + 1];
        leader[0] = true;
        for (pc, block) in function.blocks.iter().enumerate() {
            match block.operation {
                Operation::Jump { target } => leader[target.min(count)] = true,
                Operation::Branch { when_false, .. } => leader[when_false.min(count)] = true,
                _ => {}
            }
            let ends = matches!(
                block.operation,
                Operation::Jump { .. }
                    | Operation::Branch { .. }
                    | Operation::Return { .. }
                    | Operation::Throw { .. }
                    | Operation::Panic { .. }
            ) || handler(function, pc).is_some();
            if ends {
                leader[pc + 1] = true;
            }
            if let Some(catch) = handler(function, pc) {
                leader[catch.block] = true;
            }
        }
        let starts: Vec<usize> = (0..count).filter(|&pc| leader[pc]).collect();
        if starts.len().saturating_mul(registers) > MAX_STATE_WORDS {
            return false;
        }
        let mut block_of = vec![0usize; count];
        for (index, &first) in starts.iter().enumerate() {
            let end = starts.get(index + 1).copied().unwrap_or(count);
            block_of[first..end].fill(index);
        }
        self.start = vec![0; count + 1];
        let total = self.registers + count * 2 + self.catches.len();
        let mut parent: Vec<u32> = (0..total as u32).collect();
        let catch_ids: Vec<Option<(usize, usize, u32)>> = (0..count)
            .map(|pc| {
                let catch = handler(function, pc)?;
                let index = self
                    .catches
                    .iter()
                    .position(|entry| *entry == (catch.block, catch.register))?;
                Some((
                    catch.block,
                    catch.register,
                    self.id(Definition::Catch(index)),
                ))
            })
            .collect();
        let mut state_in = vec![NONE; starts.len() * registers];
        let mut reached = vec![false; starts.len()];
        let mut queued = vec![false; starts.len()];
        for register in 0..registers {
            if has(&live[0], register) {
                state_in[register] = register as u32;
                self.entry_live[register] = true;
            }
        }
        reached[0] = true;
        queued[0] = true;
        let mut work = std::collections::VecDeque::from([0usize]);
        let mut state = vec![NONE; registers];
        // Joins at a successor only where the register is live: a dead
        // register's reaching definitions are never read there.
        let merge = |target: usize,
                     incoming: &[u32],
                     state_in: &mut [u32],
                     parent: &mut [u32],
                     reached: &mut [bool]|
         -> bool {
            let mut changed = !reached[target];
            reached[target] = true;
            let entry = &live[starts[target]];
            for register in 0..registers {
                let value = incoming[register];
                if value == NONE || !has(entry, register) {
                    continue;
                }
                let slot = &mut state_in[target * registers + register];
                if *slot == NONE {
                    *slot = value;
                    changed = true;
                } else {
                    let left = find(parent, *slot);
                    let right = find(parent, value);
                    if left != right {
                        parent[left.max(right) as usize] = left.min(right);
                    }
                }
            }
            changed
        };
        while let Some(index) = work.pop_front() {
            queued[index] = false;
            state.copy_from_slice(&state_in[index * registers..(index + 1) * registers]);
            let first = starts[index];
            let end = starts.get(index + 1).copied().unwrap_or(count);
            let mut targets = Vec::new();
            for pc in first..end {
                if let Some((catch, register, id)) = catch_ids[pc] {
                    let mut edge = state.clone();
                    edge[register] = id;
                    let target = block_of[catch];
                    if merge(target, &edge, &mut state_in, &mut parent, &mut reached) {
                        targets.push(target);
                    }
                }
                for (slot, register) in writes(function.blocks[pc].operation)
                    .into_iter()
                    .enumerate()
                {
                    if let Some(register) = register {
                        state[register] = self.id(Definition::Instruction(pc, slot));
                    }
                }
            }
            successors(function, end - 1, |next| {
                let target = block_of[next];
                if merge(target, &state, &mut state_in, &mut parent, &mut reached) {
                    targets.push(target);
                }
            });
            for target in targets {
                if !queued[target] {
                    queued[target] = true;
                    work.push_back(target);
                }
            }
        }
        // Record each operand's value by replaying every reached block.
        for (index, &first) in starts.iter().enumerate() {
            let end = starts.get(index + 1).copied().unwrap_or(count);
            state.copy_from_slice(&state_in[index * registers..(index + 1) * registers]);
            for pc in first..end {
                self.start[pc] = self.reads.len() as u32;
                let reached = reached[index];
                reads(function.blocks[pc].operation, |register| {
                    let value = if reached { state[register] } else { NONE };
                    self.reads.push((register as u16, value));
                });
                for (slot, register) in writes(function.blocks[pc].operation)
                    .into_iter()
                    .enumerate()
                {
                    if let Some(register) = register {
                        state[register] = self.id(Definition::Instruction(pc, slot));
                    }
                }
            }
        }
        self.start[count] = self.reads.len() as u32;
        self.root = (0..total as u32).map(|id| find(&mut parent, id)).collect();
        for read in &mut self.reads {
            if read.1 != NONE {
                read.1 = self.root[read.1 as usize];
            }
        }
        true
    }

    /// The conservative summary for functions beyond the analysis bound: every
    /// definition of a register is one value.
    fn per_register(&mut self, function: &Function) {
        let count = function.blocks.len();
        self.start = vec![0; count + 1];
        self.reads.clear();
        self.entry_live.fill(true);
        let total = self.registers + count * 2 + self.catches.len();
        self.root = vec![0; total];
        for register in 0..self.registers {
            self.root[register] = register as u32;
        }
        for (pc, block) in function.blocks.iter().enumerate() {
            self.start[pc] = self.reads.len() as u32;
            reads(block.operation, |register| {
                self.reads.push((register as u16, register as u32))
            });
            for (slot, register) in writes(block.operation).into_iter().enumerate() {
                let id = self.id(Definition::Instruction(pc, slot)) as usize;
                self.root[id] = register.map_or(NONE, |register| register as u32);
            }
        }
        self.start[count] = self.reads.len() as u32;
        for (index, &(_, register)) in self.catches.iter().enumerate() {
            let id = self.id(Definition::Catch(index)) as usize;
            self.root[id] = register as u32;
        }
    }

    /// Number of value identifiers; every value is below this bound.
    pub(crate) fn len(&self) -> usize {
        self.root.len()
    }

    /// The value of a parameter (or other register) on entry, if it is read.
    pub(crate) fn entry(&self, register: usize) -> Option<usize> {
        self.entry_live
            .get(register)
            .copied()
            .unwrap_or(false)
            .then(|| self.root[register] as usize)
    }

    /// The value `register` holds when the instruction at `pc` reads it, or
    /// None for an unreachable instruction or a register it does not read.
    pub(crate) fn read(&self, pc: usize, register: usize) -> Option<usize> {
        let range = self.start[pc] as usize..self.start[pc + 1] as usize;
        self.reads[range]
            .iter()
            .find(|(read, _)| usize::from(*read) == register)
            .and_then(|&(_, value)| (value != NONE).then_some(value as usize))
    }

    /// The value the instruction at `pc` writes in `slot`.
    pub(crate) fn written(&self, pc: usize, slot: usize) -> usize {
        self.root[self.id(Definition::Instruction(pc, slot)) as usize] as usize
    }

    /// Every definition with its value. Entry definitions of registers that
    /// are not live on entry and slots an instruction does not write are
    /// omitted.
    pub(crate) fn definitions(&self, function: &Function) -> Vec<(Definition, usize)> {
        let mut result = Vec::new();
        for register in 0..self.registers {
            if self.entry_live[register] {
                result.push((Definition::Entry(register), self.root[register] as usize));
            }
        }
        for (pc, block) in function.blocks.iter().enumerate() {
            for (slot, register) in writes(block.operation).into_iter().enumerate() {
                if register.is_some() {
                    result.push((Definition::Instruction(pc, slot), self.written(pc, slot)));
                }
            }
        }
        for index in 0..self.catches.len() {
            let id = self.id(Definition::Catch(index)) as usize;
            result.push((Definition::Catch(index), self.root[id] as usize));
        }
        result
    }

    /// Every read operand as (pc, register, value).
    pub(crate) fn uses(&self) -> impl Iterator<Item = (usize, usize, usize)> + '_ {
        (0..self.count).flat_map(move |pc| {
            let range = self.start[pc] as usize..self.start[pc + 1] as usize;
            self.reads[range]
                .iter()
                .filter(|(_, value)| *value != NONE)
                .map(move |&(register, value)| (pc, usize::from(register), value as usize))
        })
    }
}
