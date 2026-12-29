// uVM AOT control-flow representation. Project license not yet selected.
// This representation contains language operations and verified register IDs;
// no target register, machine instruction, LLVM value, or SDK API name occurs.
use uvm_runtime::{aot, Package};

#[cfg(any(test, feature = "ownership-elision"))]
#[path = "ownership.rs"]
mod ownership;

pub const MAX_INSTRUCTIONS: usize = uvm_runtime::MAX_EXECUTABLE_BYTES / 8;

fn argument_window(window: usize, registers: usize) -> Result<usize, String> {
    register_window(window, registers, uvm_runtime::MAX_CALL_ARGUMENTS)
}

fn register_window(window: usize, registers: usize, limit: usize) -> Result<usize, String> {
    if window > u32::MAX as usize {
        return Err("invalid AOT argument window".into());
    }
    let count = window >> 16;
    let first = window & 0xffff;
    if count > limit
        || (count == 0 && window != 0)
        || first.checked_add(count).is_none_or(|end| end > registers)
    {
        return Err("invalid AOT argument window".into());
    }
    Ok(count)
}

fn check_size(total: &mut usize, count: usize) -> Result<(), String> {
    *total = total
        .checked_add(count)
        .ok_or("AOT instruction count overflow")?;
    if *total > MAX_INSTRUCTIONS {
        return Err("AOT instructions exceed the executable package limit".into());
    }
    Ok(())
}

fn check_names(total: &mut usize, count: usize) -> Result<(), String> {
    *total = total
        .checked_add(count)
        .ok_or("AOT name storage overflow")?;
    if count > uvm_runtime::MAX_STRING_BYTES || *total > uvm_runtime::MAX_STRING_STORAGE_BYTES {
        return Err("AOT function names exceed the package string limits".into());
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CatchTarget {
    pub block: usize,
    pub register: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation {
    Value {
        opcode: u8,
        a: usize,
        b: usize,
        c: usize,
    },
    /// One instruction charge and a candidate for a bounded native checkpoint.
    Poll,
    /// A fatal trap has no normal successor or application exception edge.
    Panic { kind: u8 },
    /// Retain the original instruction charge and PC without inspecting a value.
    ProvenUnwrap,
    /// A verified tag makes the predicate a literal, with no extra pool entry.
    KnownTagTest { destination: usize, result: bool },
    Jump {
        target: usize,
    },
    Branch {
        register: usize,
        when_false: usize,
    },
    Return {
        register: usize,
    },
    Throw {
        register: usize,
    },
    Call {
        target: usize,
        destination: usize,
        arguments: usize,
    },
}

#[derive(Clone, Debug)]
pub struct Block {
    /// Original instruction position, retained for budgets and diagnostics.
    pub pc: usize,
    pub operation: Operation,
    pub catch: Option<CatchTarget>,
}

impl Block {
    /// Is there an edge to a place that `at` accepts, other than the one to
    /// the next instruction? An error that leaves the instruction enters the
    /// handler like a jump.
    pub(crate) fn enters(&self, mut at: impl FnMut(usize) -> bool) -> bool {
        let (Operation::Jump { target } | Operation::Branch { when_false: target, .. }) = self.operation else {
            return self.catch.is_some_and(|catch| at(catch.block));
        };
        at(target) || self.catch.is_some_and(|catch| at(catch.block))
    }

    /// The registers that this instruction writes on any of its edges. An
    /// error also writes the register of the handler.
    pub(crate) fn defines(&self) -> impl Iterator<Item = usize> {
        crate::values::writes(self.operation).into_iter().flatten().chain(self.catch.map(|catch| catch.register))
    }

    pub(crate) fn changes(&self, register: usize) -> bool {
        self.defines().any(|written| written == register)
    }
}

#[derive(Clone, Debug)]
pub struct Function {
    pub name: String,
    pub registers: usize,
    pub arity: usize,
    /// Exact UVM40 register facts from the immutable host verifier only.
    /// Empty for raw inspection IR. Never emitted into the firmware image.
    pub(crate) verified_tags: Vec<Option<u8>>,
    pub(crate) suspensions: Vec<aot::SuspendMask>,
    pub(crate) releases: Vec<aot::SuspendMask>,
    pub(crate) bindings: crate::bindings::Bindings,
    pub captures: usize,
    pub is_async: bool,
    pub is_generator: bool,
    pub receives_this: bool,
    pub rest_index: Option<usize>,
    pub blocks: Vec<Block>,
    /// Original verified handlers; fixed firmware emits these as shared flash
    /// metadata, with a sparse map of the protected ranges.
    pub handlers: Vec<aot::Handler>,
}

/// The limits on added code and native locals grow by one share for each
/// full part of this many instructions. No loop needs more than one share of
/// a limit for a part, so a body that stands in its caller brings the room
/// for its own fast forms.
const SHARED_PART: usize = 32;
/// The firm bound for a very long function.
const MAX_SHARES: usize = 64;

impl Function {
    /// How many of something this function can have if one share is `each`.
    /// A long function often holds the loops of many short ones, and none of
    /// them may lose its fast form because of the others.
    pub(crate) fn share(&self, each: usize) -> usize {
        each * (1 + self.blocks.len() / SHARED_PART).min(MAX_SHARES)
    }

    /// The innermost handler whose range holds this instruction. The catch
    /// edge of a block exists only if the instruction can also throw.
    pub(crate) fn protection(&self, pc: usize) -> Option<usize> {
        self.handlers.iter().enumerate()
            .filter(|(_, handler)| (handler.start..handler.end).contains(&pc))
            .min_by_key(|(_, handler)| handler.end - handler.start)
            .map(|(id, _)| id)
    }

    /// Can this body return to the scheduler and continue later? An async
    /// body without AWAIT cannot. It runs like a synchronous one and only
    /// its return and an uncaught throw go through the async ABI.
    pub(crate) fn pauses(&self) -> bool {
        self.is_generator || !self.suspensions.is_empty()
            || self.blocks.iter().any(|block| matches!(block.operation, Operation::Value { opcode: 42 | 62 | 63, .. }))
    }

    /// Can control leave this body between these instructions?
    pub(crate) fn pauses_in(&self, start: usize, end: usize) -> bool {
        self.blocks[start..=end].iter()
            .any(|block| matches!(block.operation, Operation::Value { opcode: 42 | 62 | 63, .. }))
    }

    /// Registers that this instruction reads from the frame if it is no
    /// native operation. An AWAIT hands the whole frame to the scheduler. It
    /// reads every register which one of its two continuations still needs.
    pub(crate) fn frame_reads(&self, pc: usize, mut visit: impl FnMut(usize)) {
        let operation = self.blocks[pc].operation;
        crate::values::reads(operation, &mut visit);
        let Operation::Value { opcode: 42, b, .. } = operation else { return };
        let first = self.suspensions.partition_point(|row| (row.pc as usize) < pc);
        let mut dead = [0u32; 8];
        for row in self.suspensions[first..].iter().take_while(|row| row.pc as usize == pc) {
            dead[usize::from(row.first) / 32] |= row.dead;
        }
        for register in (0..self.registers).filter(|&r| r != b && dead.get(r / 32).is_none_or(|bits| bits & 1 << (r % 32) == 0)) {
            visit(register);
        }
    }

    /// A successful ownership MOVE empties its source in the MOVE itself.
    /// At a join another incoming path may still need the release.
    fn fuse_transfers(&mut self) {
        if self.releases.is_empty() { return; }
        let mut target = vec![false; self.blocks.len()];
        for block in &self.blocks {
            match block.operation {
                Operation::Jump { target: t } | Operation::Branch { when_false: t, .. } => target[t] = true,
                _ => {}
            }
            if let Some(catch) = block.catch { target[catch.block] = true; }
        }
        self.releases.retain_mut(|row| {
            let pc = row.pc as usize;
            if pc == 0 || target[pc] { return true; }
            if let Operation::Value { opcode: 3, b, c: aot::MOVE_OWNED, .. } = self.blocks[pc-1].operation {
                if b / 32 == row.first as usize / 32 { row.dead &= !(1 << (b % 32)); }
            }
            row.dead != 0
        });
        self.fuse_join_transfers();
    }

    /// One digit per register for the native audit: a hexadecimal verified
    /// scalar or string tag, `r` for a checked record and `.` without a proof.
    pub(crate) fn register_facts(&self) -> String {
        self.verified_tags.iter().enumerate().map(|(register, tag)| match tag {
            Some(tag) => char::from_digit(u32::from(*tag), 16).unwrap(),
            None if self.bindings.records.contains(&register) => 'r',
            None => '.',
        }).collect()
    }

    pub(crate) fn releases_at(&self, pc: usize) -> impl Iterator<Item = &aot::SuspendMask> {
        let first = self.releases.partition_point(|row| (row.pc as usize) < pc);
        self.releases[first..].iter().take_while(move |row| row.pc as usize == pc)
    }

    /// Only these verified physical tags exclude string storage. In
    /// particular, null and undefined need no native scalar shadow.
    pub(crate) fn storage_free(&self, register: usize) -> bool {
        matches!(self.verified_tags.get(register), Some(Some(1 | 2 | 4..=15)))
    }

    /// Only emitted for verified fixed calls. The physical frame still
    /// contains every argument. Keep strings and opaque inputs in the
    /// logical storage scan, including untyped buffers and BigInts.
    pub(crate) fn storage_window(&self, window: usize) -> usize {
        let first = window & 0xffff;
        let count = ((window & !aot::CALL_TAKE_MIXED) >> 16) & 0xff;
        if first > 255 || !(1..=uvm_runtime::MAX_CALL_ARGUMENTS).contains(&count) {
            return window;
        }
        if first + count > self.verified_tags.len() { return window; }
        let mut mask = 0usize;
        for i in 0..count {
            if !self.storage_free(first + i) {
                if i >= 8 { return window; }
                mask |= 1usize << i;
            }
        }
        // Keep ordinary calls unchanged if no work would be saved.
        if mask.count_ones() as usize == count {
            return window;
        }
        window | aot::CALL_STORAGE_PROOF | (mask << aot::CALL_STORAGE_SHIFT)
    }

    /// Raw IR has neither verified tags nor the loader-resolved SDK import.
    /// Never classify an external registry entry by its name or return type.
    pub(crate) fn clock_binding(&self, op: Operation) -> Option<u32> {
        if self.verified_tags.is_empty() {
            return None;
        }
        match op {
            Operation::Value { opcode: 35, b, c: 0, .. } if self.bindings.clock == Some(b) => Some(0),
            Operation::Value { opcode: 49, b: 0, c: 0, .. } => Some(0),
            Operation::Value { opcode: 48, b: 0, c: 0, .. } => Some(aot::CLOCK_WALL),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Program {
    pub fingerprint: u64,
    pub abi_version: u32,
    /// Verified scalar literals; native lowering must not infer their type from
    /// source annotations or from the mutable managed frame.
    pub constants: Vec<aot::Constant>,
    pub functions: Vec<Function>,
}

impl Program {
    /// A single read of one parameter, with no other effects. The emitted
    /// bridge retains the caller's inputs through the result publication.
    pub(crate) fn reference_result(&self, caller: &Function, target: usize, args: usize) -> Option<usize> {
        let callee = &self.functions[target];
        let [Block { operation: Operation::Return { register }, .. }] = callee.blocks.as_slice() else {
            return None;
        };
        (*register < callee.arity && callee.releases.is_empty() && !callee.is_async
            && self.call_window(caller, target, args) & aot::BORROW_SUFFIX != 0).then_some(*register)
    }
}

// Use only verified package facts here. An inspection Program may be edited,
// and its register annotations (if any) cannot prove the tag of a live value.
fn fold_verified_tags(blocks: &mut [Block], register_tag: impl Fn(usize) -> Option<u8>) {
    if !blocks.iter().any(|block| matches!(block.operation, Operation::Value { opcode: 68 | 70, .. })) {
        return;
    }
    // The true edge of a singleton TAG_TEST can justify the immediately
    // following UNBOX only if neither the branch nor UNBOX has another entry.
    // Await/yield resume at the next PC and cannot precede either instruction.
    let mut target = vec![false; blocks.len()];
    for block in blocks.iter() {
        match block.operation {
            Operation::Jump { target: pc } | Operation::Branch { when_false: pc, .. } => target[pc] = true,
            _ => {}
        }
        if let Some(catch) = block.catch {
            target[catch.block] = true;
        }
    }
    // Backwards so folding a test never hides it from its guarded unbox.
    for pc in (0..blocks.len()).rev() {
        let Operation::Value { opcode, a, b, c } = blocks[pc].operation else { continue };
        match opcode {
            68 => {
                if let Some(tag) = register_tag(b) {
                    blocks[pc].operation = Operation::KnownTagTest {
                        destination: a,
                        result: c & (1 << tag) != 0,
                    };
                }
            }
            70 => {
                let guarded = pc >= 2 && !target[pc] && !target[pc - 1] && matches!(
                    (blocks[pc - 2].operation, blocks[pc - 1].operation),
                    (Operation::Value { opcode: 68, a: flag, b: source, c: mask },
                     Operation::Branch { register, .. })
                        if flag == register && flag != b && source == b && mask == 1 << c
                );
                // PromiseResolve of an immediate scalar preserves its exact
                // bits even on a queued resume. No additional entry may
                // bypass that AWAIT. A failed one goes to its handler. Keep
                // the MOVE and both original PCs.
                let awaited = pc > 0 && !target[pc]
                    && matches!(c, 1 | 2 | 6..=15)
                    && matches!(blocks[pc - 1].operation,
                        Operation::Value { opcode: 42, a: out, b: src, .. }
                        if out == b && register_tag(src) == Some(c as u8));
                if guarded || awaited || register_tag(b) == Some(c as u8) {
                    blocks[pc].operation = Operation::Value { opcode: 3, a, b, c: 0 };
                }
            }
            _ => {}
        }
    }
}

// An indexed read and its in-place check share one register. The unchecked
// value reaches only the check, whose failure bypasses every handler. All
// other reads of that register therefore see the checked tag. Follow it
// through copies, so repeating the same check on an argument is a copy.
fn fold_checked_copies(function: &mut Function, constants: &[aot::Constant]) {
    use Operation::Value;
    let blocks = &function.blocks;
    let repeated = |at: usize| match blocks[at].operation {
        Value { opcode: 70, a, b, c } if a != b => Some((a, b, c)),
        _ => None,
    };
    if !(0..blocks.len()).any(|at| repeated(at).is_some()) { return; }
    #[derive(Clone, Copy, PartialEq)]
    enum Tag { Unseen, Exact(usize), Mixed }
    let mut tags: Vec<_> = (0..function.registers).map(|reg| match function.verified_tags[reg] {
        Some(tag) => Tag::Exact(tag.into()),
        None if reg < function.arity => Tag::Mixed,
        None => Tag::Unseen,
    }).collect();
    for block in blocks {
        if let Some(catch) = block.catch { tags[catch.register] = Tag::Mixed; }
    }
    // Every register changes at most twice.
    loop {
        let mut changed = false;
        for (at, block) in blocks.iter().enumerate() {
            let [first, second] = crate::values::writes(block.operation);
            for reg in [first, second].into_iter().flatten() {
                let checked = matches!((block.operation, blocks.get(at + 1).map(|next| next.operation)),
                    (Value { opcode: 54 | 55 | 81, .. }, Some(Value { opcode: 70, a, b, .. })) if a == reg && b == reg);
                if checked || function.verified_tags[reg].is_some() { continue; }
                let tag = match block.operation {
                    Value { opcode: 70, c, .. } => Tag::Exact(c),
                    Value { opcode: 3, b, .. } => tags[b],
                    Value { opcode: 0, b, .. } => match constants.get(b) {
                        Some(aot::Constant::Number(_)) => Tag::Exact(1),
                        Some(aot::Constant::Bool(_)) => Tag::Exact(2),
                        Some(aot::Constant::Primitive { kind, .. }) => Tag::Exact(usize::from(*kind) + 5),
                        _ => Tag::Mixed,
                    },
                    _ => Tag::Mixed,
                };
                let joined = match (tags[reg], tag) {
                    (old, Tag::Unseen) => old,
                    (Tag::Unseen, new) => new,
                    (old, new) if old == new => old,
                    _ => Tag::Mixed,
                };
                changed |= joined != tags[reg];
                tags[reg] = joined;
            }
        }
        if !changed { break; }
    }
    let copies: Vec<_> = (0..blocks.len()).filter_map(|at| {
        let (a, b, c) = repeated(at)?;
        (tags[b] == Tag::Exact(c)).then_some((at, a, b))
    }).collect();
    for (at, a, b) in copies {
        function.blocks[at].operation = Value { opcode: 3, a, b, c: 0 };
    }
}

// A field name with one position across all packed layouts needs no
// linear walk. Conflicts need a separate receiver proof below. The high
// byte is private to typed AOT and carries no source-package authority.
fn field_positions(constants: &[aot::Constant]) -> std::collections::HashMap<(&str, u8), usize> {
    let mut positions = std::collections::HashMap::new();
    for constant in constants {
        let aot::Constant::RecordLayout(fields, _) = constant else { continue };
        for (index, (key, kind)) in fields.iter().enumerate() {
            let position = index + 1;
            let seen = positions.entry((key.as_str(), *kind)).or_insert(position);
            if *seen != position {
                *seen = 0;
            }
        }
    }
    positions
}

fn layout_position(constants: &[aot::Constant], layout: usize, key: &str, kind: u8) -> Option<usize> {
    let aot::Constant::RecordLayout(fields, _) = constants.get(layout)? else { return None };
    fields.iter().position(|(name, k)| name == key && *k == kind).map(|i| i + 1)
}

// When unrelated layouts put a key at different positions, follow only
// exact reaching allocations and their copies. A branch can preserve a
// common ordinal across distinct layouts. Unknown/catch writes cannot.
fn local_field_positions(function: &mut Function, constants: &[aot::Constant]) {
    use crate::values::{Definition, Values};
    use Operation::Value;
    if !function.blocks.iter().any(|b| matches!(b.operation, Value { opcode: 72, .. }))
        || !function.blocks.iter().any(|b| matches!(b.operation,
            Value { opcode: 73 | 74, c, .. } if c >> 24 == 0))
    {
        return;
    }
    #[derive(Clone, Copy, PartialEq)]
    enum Origin { Layout(usize), Copy(usize), Join(usize), Other }
    let values = Values::new(function);
    let mut origins = vec![None; values.len()];
    let mut joins = Vec::new();
    for (definition, id) in values.definitions(function) {
        let origin = match definition {
            Definition::Instruction(pc, 0) => match function.blocks[pc].operation {
                Value { opcode: 72, b, .. } => Origin::Layout(b),
                Value { opcode: 3, b, .. } => values.read(pc, b).map_or(Origin::Other, Origin::Copy),
                _ => Origin::Other,
            },
            _ => Origin::Other,
        };
        if let Some(prior) = origins[id].replace(origin) {
            if prior == Origin::Other || origin == Origin::Other {
                origins[id] = Some(Origin::Other);
            } else if prior != origin {
                origins[id] = Some(Origin::Join(joins.len()));
                joins.push((prior, origin));
            }
        }
    }
    for block in &mut function.blocks {
        let Value { opcode: 73 | 74, b, c, .. } = &mut block.operation else { continue };
        if *c >> 24 != 0 { continue; }
        let aot::Constant::String(key) = &constants[*c & 0xffff] else { continue };
        let Some(value) = values.read(block.pc, *b) else { continue };
        // Bound total expansion, including repeated diamonds and cycles.
        // Do not publish the hint until every reaching origin agrees.
        let mut pending = [Origin::Other; 32];
        let mut len = 1;
        pending[0] = Origin::Copy(value);
        let mut ordinal = None;
        for _ in 0..pending.len() {
            len -= 1;
            match pending[len] {
                Origin::Layout(index) => {
                    let Some(position) = layout_position(constants, index, key, (*c >> 16) as u8) else { break };
                    if ordinal.replace(position).is_some_and(|seen| seen != position) { break; }
                }
                Origin::Copy(source) => {
                    let Some(origin) = origins[source] else { break };
                    pending[len] = origin;
                    len += 1;
                }
                Origin::Join(index) if len + 2 <= pending.len() => {
                    (pending[len], pending[len + 1]) = joins[index];
                    len += 2;
                }
                _ => break,
            }
            if len == 0 {
                if let Some(position) = ordinal { *c |= position << 24; }
                break;
            }
        }
    }
}

/// Capability for one fixed, typed emission. Building an emitter with the
/// feature and a receipt never changes ordinary package lowering.
#[doc(hidden)]
pub struct FixedOwnershipProof(());

impl FixedOwnershipProof {
    pub fn requested(request: Option<&str>, fixed_llvm: bool) -> Result<Option<Self>, String> {
        let compiled = if cfg!(all(feature = "ownership-elision", not(feature = "ownership-audit"))) {
            option_env!("SILICTS_D7_AUDITED")
        } else {
            None
        };
        Self::check(request, fixed_llvm, compiled)
    }

    fn check(request: Option<&str>, fixed_llvm: bool, compiled: Option<&str>) -> Result<Option<Self>, String> {
        let Some(proof) = request else { return Ok(None) };
        if !fixed_llvm {
            return Err("--ownership-proof requires fixed-shape or fixed-firmware typed LLVM emission".into());
        }
        if compiled != Some(proof) || proof.len() != 64
            || !proof.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        {
            return Err("--ownership-proof requires a matching audited production emitter".into());
        }
        Ok(Some(Self(())))
    }
}

impl Program {
    pub(crate) fn machine_numbers(&self) -> bool {
        self.functions.first().is_some_and(|f| f.bindings.machine_numbers)
    }

    pub(crate) fn primitive_lists(&self) -> bool {
        self.functions.first().is_some_and(|f| f.bindings.primitive_lists)
    }

    pub(crate) fn compact_lists(&self) -> bool {
        self.functions.first().is_some_and(|f| f.bindings.compact_lists)
    }

    pub fn from_package(package: &Package) -> Result<Self, String> {
        Self::from_package_with_loans(package, false)
    }

    #[doc(hidden)]
    pub fn from_audited_fixed_package(package: &Package, _: FixedOwnershipProof) -> Result<Self, String> {
        Self::from_package_with_loans(package, true)
    }

    #[cfg(feature = "ownership-audit")]
    #[doc(hidden)]
    pub fn from_ownership_audit(package: &Package) -> Result<Self, String> {
        Self::from_package_with_loans(package, true)
    }

    fn from_package_with_loans(package: &Package, _loans: bool) -> Result<Self, String> {
        let mut program = Self::lower_checked(package.aot_ir(), package.aot_machine_numbers())?;
        let Some(fingerprint) = package.aot_typed_fingerprint() else {
            return Ok(program);
        };
        program.abi_version = aot::TYPED_ABI_VERSION;
        program.fingerprint = fingerprint;
        program.drop_handler_edges(|function, block| match block.operation {
            // The value of a verified scalar await is no Promise that could reject.
            Operation::Value { opcode: 42, b, .. } =>
                package.aot_register_tag(function, b).is_none_or(|tag| !matches!(tag, 1 | 2 | 6..=15)),
            operation => crate::values::exceptional(operation),
        });
        let bindings = crate::bindings::Bindings::verified(package, &program);
        let direct_only = package.aot_direct_only();
        let depths = package.aot_depth_bounds();
        let states = package.aot_state_access();
        let mut cells = package.aot_cell_tags();
        let positions = field_positions(&program.constants);
        // Only an immutable, fully verified package can supply presence facts.
        // Never trust source assertions, speculative scalar kinds or edited IR.
        for (id, function) in program.functions.iter_mut().enumerate() {
            if !package.aot_has_verified_tags(id) {
                return Err("missing UVM40 register proof".into());
            }
            function.verified_tags = (0..function.registers)
                .map(|reg| package.aot_register_tag(id, reg))
                .collect();
            function.bindings = bindings.clone();
            function.bindings.direct_only = direct_only[id];
            function.bindings.discarded_calls = package.aot_discard_calls(id);
            function.bindings.record_layouts = (0..function.registers)
                .map(|reg| package.aot_record_layout(id, reg)).collect();
            function.bindings.records = (0..function.registers)
                .filter(|&reg| function.bindings.record_layouts[reg].is_some()).collect();
            function.bindings.depth_bound = Some(depths[id]);
            function.bindings.state_access = Some(states[id]);
            function.bindings.cell_tags = std::mem::take(&mut cells[id]);
            function.releases = package.aot_releases(id).to_vec();
            function.suspensions = package.aot_suspensions(id).to_vec();
            fold_verified_tags(&mut function.blocks, |reg| function.verified_tags[reg]);
            fold_checked_copies(function, &program.constants);
            for block in &mut function.blocks {
                if let Operation::Value { opcode: 3, c, .. } = &mut block.operation {
                    *c = package.aot_move_operand(id, block.pc);
                }
                if let Operation::Value { opcode: 37, a, b: 65535, c } = &mut block.operation {
                    *c = crate::scalar::empty_variable(&function.bindings.cell_tags, *a);
                }
                if let Operation::Value { opcode: 73 | 74, b, c, .. } = &mut block.operation {
                    if let aot::Constant::String(key) = &program.constants[*c & 0xffff] {
                        // A direct call or branch join can preserve a specific
                        // constructor even where unrelated layouts disagree.
                        // All physical accesses still check the live slot.
                        let kind = (*c >> 16) as u8;
                        let position = package.aot_record_layout(id, *b)
                            .and_then(|layout| layout_position(&program.constants, layout, key, kind))
                            .or_else(|| positions.get(&(key.as_str(), kind)).copied());
                        if let Some(position) = position {
                            *c |= position << 24;
                        }
                    }
                }
                if let Operation::Value { opcode: 67, a, .. } = block.operation {
                    block.operation = match package.aot_register_presence(id, a) {
                        Some(true) => Operation::ProvenUnwrap,
                        Some(false) => Operation::Panic { kind: aot::PANIC_UNWRAP },
                        None => continue,
                    };
                }
            }
            #[cfg(feature = "ownership-elision")]
            if _loans && package.aot_machine_numbers() {
                ownership::apply(id, function, &package.aot_borrow_candidates(id));
            }
            local_field_positions(function, &program.constants);
            function.fuse_transfers();
            function.bindings.json_literals = crate::bindings::json_literals(function);
            function.bindings.json_moves = crate::bindings::json_moves(function);
            function.bindings.stringify = crate::bindings::stringify_layouts(function,
                |reg| package.aot_record_layout(id, reg));
        }
        let open = std::sync::Arc::new(crate::bindings::open_layouts(&program));
        for function in &mut program.functions { function.bindings.open_layouts = open.clone(); }
        crate::scalar::keeps::plan(&mut program);
        crate::integer::specialize_machine(&mut program);
        // A scalar kernel has no effect that could throw. A failed check
        // ends the program and passes every handler.
        let kernels = crate::scalar::kernels(&program);
        program.drop_handler_edges(|_, block| !matches!(block.operation,
            Operation::Call { target, .. } if kernels[target].is_some()));
        Ok(program)
    }

    /// The package marks every instruction of a protected range. Keep the
    /// edge only where an error can leave the instruction. The rest of a
    /// `try` block then compiles like code outside of it.
    fn drop_handler_edges(&mut self, throws: impl Fn(usize, &Block) -> bool) {
        for (id, function) in self.functions.iter_mut().enumerate() {
            if function.handlers.is_empty() { continue; }
            for block in &mut function.blocks {
                if block.catch.is_some() && !throws(id, block) { block.catch = None; }
            }
        }
    }

    /// Fast-only code keeps constant numeric lists in the image if no
    /// instruction can change them and the program holds enough elements.
    pub fn keep_constant_lists(&mut self) {
        for (function, tables) in crate::tables::find(self).into_iter().enumerate() {
            self.functions[function].bindings.tables = tables;
        }
    }

    /// Construct target-independent control flow from an owned inspection view.
    /// Structural checks do not reproduce package validation or authenticate the
    /// fingerprint. Executable builds must use an unmodified `from_package`
    /// result with its identical source package.
    pub fn lower(program: aot::Program) -> Result<Self, String> {
        Self::lower_checked(program, false)
    }

    fn lower_checked(program: aot::Program, machine_numbers: bool) -> Result<Self, String> {
        if program.abi_version != aot::ABI_VERSION {
            return Err("unsupported uVM AOT runtime ABI".into());
        }
        if program.functions.len() > 4096 {
            return Err("AOT program exceeds 4096 functions".into());
        }
        let mut functions = Vec::with_capacity(program.functions.len());
        let mut instructions = 0;
        let mut names = 0;
        let mut handlers = 0usize;
        for function in &program.functions {
            if function.registers == 0 || function.registers > 256 {
                return Err("invalid AOT function register count".into());
            }
            if function.code.is_empty() || function.code.len() > 65536 {
                return Err("invalid AOT function instruction count".into());
            }
            check_size(&mut instructions, function.code.len())?;
            check_names(&mut names, function.name.len())?;
            handlers = handlers
                .checked_add(function.handlers.len())
                .ok_or("AOT handler count overflow")?;
            if handlers > 4096 {
                return Err("AOT program exceeds 4096 exception handlers".into());
            }
            if function.handler_at.len() != function.code.len() {
                return Err("invalid AOT handler map length".into());
            }
            let mut blocks = Vec::with_capacity(function.code.len());
            for (pc, instruction) in function.code.iter().enumerate() {
                let aot::Instruction { opcode, a, b, c } = *instruction;
                if (opcode != 66 && a >= function.registers)
                    || b > u16::MAX as usize
                    || c > u32::MAX as usize
                {
                    return Err("invalid AOT instruction operand".into());
                }
                let operation = match opcode {
                    3 if c != 0 => return Err("invalid raw AOT MOVE operand".into()),
                    14 | 15 if c >= function.code.len() => {
                        return Err("invalid AOT branch target".into());
                    }
                    14 => Operation::Jump { target: c },
                    15 => Operation::Branch {
                        register: a,
                        when_false: c,
                    },
                    16 => Operation::Return { register: a },
                    27 => Operation::Throw { register: a },
                    33 => {
                        if b >= program.functions.len() {
                            return Err("invalid AOT call target".into());
                        }
                        Operation::Call {
                            target: b,
                            destination: a,
                            arguments: c,
                        }
                    }
                    65 if a == 0 && b == 0 && c == 0 => Operation::Poll,
                    65 => return Err("invalid AOT poll operands".into()),
                    66 if aot::valid_panic_kind(a) && b == 0 && c == 0 => {
                        Operation::Panic { kind: a as u8 }
                    }
                    66 => return Err("invalid AOT panic operands".into()),
                    // BOX erases the verifier's result fact, but its value is
                    // already in the same representation as a managed MOVE.
                    69 if c == 0 => Operation::Value { opcode: 3, a, b, c },
                    69 => return Err("invalid AOT box operand".into()),
                    0..=64 | 67 | 68 | 70 | 72..=74 | 81..=86 => Operation::Value { opcode, a, b, c },
                    _ => return Err(format!("unsupported AOT opcode {opcode}")),
                };
                let catch = match function.handler_at[pc] {
                    Some(id) => {
                        let handler = function
                            .handlers
                            .get(id)
                            .ok_or("invalid AOT handler index")?;
                        if handler.catch_pc >= function.code.len()
                            || handler.register >= function.registers
                        {
                            return Err("invalid AOT catch target".into());
                        }
                        Some(CatchTarget {
                            block: handler.catch_pc,
                            register: handler.register,
                        })
                    }
                    None => None,
                };
                blocks.push(Block {
                    pc,
                    operation,
                    catch,
                });
            }
            functions.push(Function {
                name: function.name.clone(),
                registers: function.registers,
                arity: function.arity,
                verified_tags: Vec::new(),
                suspensions: Vec::new(),
                releases: Vec::new(),
                bindings: Default::default(),
                captures: function.captures,
                is_async: function.is_async,
                    is_generator: function.is_generator,
                receives_this: function.receives_this,
                rest_index: function.rest_index,
                handlers: function.handlers.clone(),
                blocks,
            });
        }
        for function in &mut functions {
            function.bindings.machine_numbers = machine_numbers;
        }
        let lowered = Self {
            fingerprint: program.fingerprint,
            abi_version: program.abi_version,
            constants: program.constants,
            functions,
        };
        lowered.validate()?;
        Ok(lowered)
    }

    /// Bound and check the public, mutable code-generation representation before
    /// generating source. This is not a substitute for `Package` verification:
    /// literal/state/native-resource references and definite initialization are
    /// established by that verifier, not by this structural view.
    pub fn validate(&self) -> Result<(), String> {
        if !matches!(self.abi_version, aot::ABI_VERSION | aot::TYPED_ABI_VERSION) {
            return Err("unsupported uVM AOT runtime ABI".into());
        }
        let machine = self.machine_numbers();
        if self.functions.iter().any(|f| f.bindings.machine_numbers != machine) {
            return Err("inconsistent AOT numeric formats".into());
        }
        if self.functions.len() > 4096 {
            return Err("AOT program exceeds 4096 functions".into());
        }
        for constant in &self.constants {
            // Raw inspection IR need not have passed the package loader.
            // Check each layout once, even when several constructors share it.
            if let aot::Constant::RecordLayout(fields, _) = constant {
                if !(1..=64).contains(&fields.len()) {
                    return Err("invalid AOT packed record field count".into());
                }
                if fields.iter().any(|(_, kind)| *kind == 13) {
                    // Match host layout validation even on raw inspection IR.
                    aot::FixedLayout::offsets(fields)?;
                }
                let mut key_bytes = 0usize;
                for (index, (key, kind)) in fields.iter().enumerate() {
                    key_bytes = key_bytes.saturating_add(key.len());
                    if key.is_empty() || key_bytes > 4096 || !(1..=13).contains(kind)
                        || fields[..index].iter().any(|(previous, _)| previous == key)
                    {
                        return Err("invalid AOT packed record field".into());
                    }
                }
            }
            if let aot::Constant::Primitive { kind, bits } = constant {
                if !crate::primitive::valid_constant(*kind, *bits) {
                    return Err("invalid AOT primitive constant".into());
                }
            }
        }
        let mut instructions = 0;
        let mut names = 0;
        for function in &self.functions {
            if self.abi_version == aot::TYPED_ABI_VERSION
                && function.verified_tags.len() != function.registers
            {
                return Err("incomplete typed AOT register proof".into());
            }
            if function.registers == 0 || function.registers > 256 {
                return Err("invalid AOT function register count".into());
            }
            if function.arity > uvm_runtime::MAX_CALL_ARGUMENTS
                || function.arity > function.registers
                || function.captures > function.arity
            {
                return Err("invalid AOT function parameter metadata".into());
            }
            let leading = function.captures + usize::from(function.receives_this);
            if leading > function.arity
                || function
                    .rest_index
                    .is_some_and(|rest| rest < leading || rest + 1 != function.arity)
            {
                return Err("invalid AOT receiver or rest parameter metadata".into());
            }
            if function.blocks.is_empty() || function.blocks.len() > 65536 {
                return Err("invalid AOT function instruction count".into());
            }
            check_size(&mut instructions, function.blocks.len())?;
            check_names(&mut names, function.name.len())?;
            let register = |id| -> Result<(), String> {
                if id >= function.registers {
                    Err("invalid AOT register".into())
                } else {
                    Ok(())
                }
            };
            let target = |id| -> Result<(), String> {
                if id >= function.blocks.len() {
                    Err("invalid AOT branch target".into())
                } else {
                    Ok(())
                }
            };
            for (pc, block) in function.blocks.iter().enumerate() {
                if block.pc != pc {
                    return Err("AOT block positions must be sequential instruction indices".into());
                }
                if let Some(catch) = block.catch {
                    target(catch.block)?;
                    register(catch.register)?;
                }
                match block.operation {
                    Operation::Value { opcode, a, b, c } => {
                        if !matches!(opcode, 0..=13 | 17..=26 | 28..=32 | 34..=64 | 67 | 68 | 70 | 72..=74 | 81..=86) {
                            return Err("unsupported AOT value operation".into());
                        }
                        register(a)?;
                        if b > u16::MAX as usize || c > u32::MAX as usize {
                            return Err("invalid AOT instruction operand".into());
                        }
                        if matches!(opcode, 3..=13 | 17 | 23..=26 | 30..=32 | 37..=40 | 42..=46 | 50..=52 | 68 | 70 | 73 | 74 | 81..=86)
                            && !(opcode == 37 && b == u16::MAX as usize)
                        {
                            register(b)?;
                        }
                        if matches!(opcode, 4..=11 | 31 | 81..=83) {
                            register(c)?;
                        }
                        // Only the verified package can set this operand. Its
                        // source proof excludes reads before a fresh definition.
                        // BOX also lowers to MOVE, with an opaque destination.
                        if opcode == 3 && c != 0 {
                            let valid = self.abi_version == aot::TYPED_ABI_VERSION && a != b
                                && matches!(
                                    (c, function.verified_tags[a], function.verified_tags[b]),
                                    (aot::MOVE_LAST_STRING, None | Some(3), Some(3))
                                    | (aot::MOVE_LAST_LEAF | aot::MOVE_OWNED, None, None)
                                );
                            if !valid {
                                return Err("invalid verified AOT MOVE operand".into());
                            }
                        }
                        if opcode == 32 && c > 1 {
                            return Err("invalid AOT buffer text encoding".into());
                        }
                        if matches!(opcode, 35 | 40 | 53) {
                            let count = argument_window(c, function.registers)?;
                            if opcode == 53 && !(1..=7).contains(&count) {
                                return Err("invalid AOT Date.UTC argument count".into());
                            }
                        }
                        if matches!(opcode, 36 | 41) {
                            let callee = self.functions.get(b).ok_or("invalid AOT call target")?;
                            let count = argument_window(c, function.registers)?;
                            if opcode == 36 && count != callee.captures {
                                return Err("AOT closure capture count mismatch".into());
                            }
                            if opcode == 41 && (!callee.is_async || count != callee.arity) {
                                return Err("invalid AOT async call target or arguments".into());
                            }
                        }
                        if opcode == 85 && c >= self.functions.len() {
                            return Err("invalid AOT function test target".into());
                        }
                        if opcode == 86
                            && self.functions.get(c & 0xffff).is_none_or(|callee| c >> 16 >= callee.captures)
                        {
                            return Err("invalid AOT closure capture".into());
                        }
                        if opcode == 42 && !function.is_async {
                            return Err("AOT await requires an async function".into());
                        }
                        // Only the verified package proves the type of a new
                        // variable that has no value yet.
                        let empty = if opcode == 37 && b == u16::MAX as usize {
                            crate::scalar::empty_variable(&function.bindings.cell_tags, a)
                        } else { 0 };
                        if matches!(opcode, 37..=39 | 42..=45 | 50 | 52) && c != empty && c != 0 {
                            return Err("invalid AOT reserved operand".into());
                        }
                        if opcode == 68 && !(1..=u16::MAX as usize).contains(&c) {
                            return Err("invalid AOT tag test mask".into());
                        }
                        if opcode == 70 && !(1..=15).contains(&c) {
                            return Err("invalid AOT unbox tag".into());
                        }
                        if opcode == 72 {
                            let Some(aot::Constant::RecordLayout(fields, _)) = self.constants.get(b) else {
                                return Err("invalid AOT STRUCT_NEW layout constant".into());
                            };
                            // The first argument is the prototype. The remaining
                            // registers supply exactly one value per layout key.
                            let count = register_window(c, function.registers, uvm_runtime::MAX_RECORD_FIELDS + 1)?;
                            if fields.is_empty() || count != fields.len() + 1 {
                                return Err("invalid AOT STRUCT_NEW argument count".into());
                            }
                        }
                        if matches!(opcode, 73 | 74) {
                            // The UVM40 verifier proves Number for field code 10, but
                            // checked field storage still requires the legacy primitive tag.
                            if machine && ((c >> 16) & 255) == 10 {
                                return Err("unsupported UVM40 f64 field storage".into());
                            }
                            if !(1..=13).contains(&((c >> 16) & 255)) || c >> 24 > uvm_runtime::MAX_RECORD_FIELDS
                                || (c >> 24 != 0 && self.abi_version != aot::TYPED_ABI_VERSION) {
                                return Err("invalid AOT field kind".into());
                            }
                            if !matches!(self.constants.get(c & 0xffff), Some(aot::Constant::String(key))
                                if (1..=4096).contains(&key.len())) {
                                return Err("invalid AOT field key".into());
                            }
                        }
                        if opcode == 84 && c != 0 {
                            if c >> 16 > 1 || c & 0xffff == 0 {
                                return Err("invalid AOT sequence operation".into());
                            }
                            register((c & 0xffff) - 1)?;
                        }
                        if matches!(opcode, 47..=49 | 67) && (b != 0 || c != 0) {
                            return Err("invalid AOT reserved operand".into());
                        }
                        if opcode == 46 {
                            register(c & 0xffff)?;
                            // 0 timeout, 1 interval, 2 animation frame; package
                            // validation limits frames to UVM35 and later.
                            if c >> 16 > 2 {
                                return Err("invalid AOT timer mode".into());
                            }
                        }
                        if opcode == 51 && c > 11 {
                            return Err("invalid AOT Date accessor".into());
                        }
                        if opcode == 53 && b != 0 {
                            return Err("invalid AOT reserved operand".into());
                        }
                        if opcode == 54 {
                            let count = argument_window(c, function.registers)?;
                            let valid = if machine { aot::valid_machine_buffer(b, count) }
                                else { uvm_runtime::valid_buffer_operation(b, count) };
                            if !valid {
                                return Err("invalid AOT buffer operation or argument count".into());
                            }
                        }
                        if opcode == 55 {
                            let count = argument_window(c, function.registers)?;
                            if (!machine && matches!(b, 219 | 225..=237))
                                || !uvm_runtime::valid_value_operation(b, count)
                            {
                                return Err(
                                    "invalid AOT ordinary value operation or argument count".into(),
                                );
                            }
                        }
                        if matches!(opcode, 56..=58) {
                            register(b)?;
                            if opcode == 56 {
                                register(c)?;
                            } else {
                                let count = argument_window(c, function.registers)?;
                                if (opcode == 57 && count == 0) || (opcode == 58 && count != 2) {
                                    return Err("invalid AOT method argument window".into());
                                }
                            }
                        }
                        if opcode == 59 {
                            let count = argument_window(c, function.registers)?;
                            if !uvm_runtime::valid_promise_operation(b, count) {
                                return Err(
                                    "invalid AOT Promise operation or argument count".into()
                                );
                            }
                        }
                        if opcode == 61 {
                            let callee = self.functions.get(b).ok_or("invalid generator target")?;
                            let count = argument_window(c, function.registers)?;
                            if !callee.is_generator || callee.captures != 0 || count != callee.arity { return Err("invalid generator call arguments".into()); }
                        }
                        if opcode == 62 && (!function.is_generator || a != 0 || b != 0 || c != 0) { return Err("invalid generator start".into()); }
                        if opcode == 63 { register(b)?; register(c & 65535)?; if !function.is_generator || c >> 16 > 1 || a == (c & 65535) { return Err("invalid generator yield".into()); } }
                        if opcode == 64 {
                            let count = argument_window(c, function.registers)?;
                            if !matches!((b, count), (0..=2, 2) | (3 | 4, 1)) {
                                return Err("invalid generator resume".into());
                            }
                        }
                        if opcode == 60 {
                            register(b)?;
                            let (kind, operation, right) = crate::primitive::decode(c);
                            if machine {
                                if !aot::valid_machine_primitive(c, function.registers) {
                                    return Err("invalid AOT machine numeric operation".into());
                                }
                            } else if !(1..=10).contains(&kind)
                                || operation > 15
                                || (kind >= 9 && matches!(operation, 7..=11 | 15))
                            {
                                return Err("invalid AOT primitive operation".into());
                            }
                            if crate::primitive::unary(operation) {
                                if right != 0 {
                                    return Err("invalid AOT primitive unary operand".into());
                                }
                            } else {
                                register(right)?;
                            }
                        }
                    }
                    Operation::Panic { kind } if !aot::valid_panic_kind(kind as usize) => {
                        return Err("invalid AOT panic kind".into());
                    }
                    Operation::Panic { .. } | Operation::Poll | Operation::ProvenUnwrap => {}
                    Operation::KnownTagTest { destination, .. } => register(destination)?,
                    Operation::Jump {
                        target: destination,
                    } => target(destination)?,
                    Operation::Branch {
                        register: condition,
                        when_false,
                    } => {
                        register(condition)?;
                        target(when_false)?;
                    }
                    Operation::Return { register: value }
                    | Operation::Throw { register: value } => register(value)?,
                    Operation::Call {
                        target,
                        destination,
                        arguments,
                    } => {
                        let callee = self
                            .functions
                            .get(target)
                            .ok_or("invalid AOT call target")?;
                        register(destination)?;
                        let count = argument_window(arguments, function.registers)?;
                        if callee.is_async || callee.is_generator || count != callee.arity {
                            return Err("invalid AOT call target or arguments".into());
                        }
                    }
                }
            }
            // Reachable fallthrough must never become LLVM `unreachable`.
            // Worklists are bounded by the instruction count; visit each PC once.
            let mut seen = vec![false; function.blocks.len()];
            let mut pending = vec![0];
            seen[0] = true;
            while let Some(pc) = pending.pop() {
                let block = &function.blocks[pc];
                let mut successors = [None; 3];
                match block.operation {
                    Operation::Return { .. } | Operation::Panic { .. } => {}
                    Operation::Throw { .. } => successors[0] = block.catch.map(|catch| catch.block),
                    Operation::Jump { target } => successors[0] = Some(target),
                    operation => {
                        if pc + 1 >= function.blocks.len() {
                            return Err("reachable AOT function fallthrough".into());
                        }
                        successors[0] = Some(pc + 1);
                        if let Operation::Branch { when_false, .. } = operation {
                            successors[1] = Some(when_false);
                        } else if matches!(
                            operation,
                            Operation::Call { .. }
                                | Operation::Value { opcode: 55, b: 209, .. }
                                | Operation::Value {
                                    opcode: 40..=43 | 56..=58 | 61 | 64,
                                    ..
                                }
                        ) {
                            successors[1] = block.catch.map(|catch| catch.block);
                        }
                    }
                }
                for next in successors.into_iter().flatten() {
                    if !seen[next] {
                        seen[next] = true;
                        pending.push(next);
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tag_tests {
    use super::*;

    #[test]
    fn ownership_proof_requires_a_fixed_request_and_the_matching_approved_tool() {
        let proof = "a1".repeat(32);
        let expected = Some(proof.as_str());
        assert!(FixedOwnershipProof::check(None, true, expected).unwrap().is_none());
        assert!(FixedOwnershipProof::check(expected, true, expected).unwrap().is_some());
        assert!(FixedOwnershipProof::check(expected, false, expected).is_err());
        assert!(FixedOwnershipProof::check(expected, true, None).is_err());
        assert!(FixedOwnershipProof::check(Some(&"7".repeat(64)), true, expected).is_err());
        for invalid in ["".to_string(), "3".repeat(63), "g".repeat(64), "A".repeat(64)] {
            assert!(FixedOwnershipProof::check(Some(&invalid), true, Some(&invalid)).is_err());
        }
        #[cfg(any(not(feature = "ownership-elision"), feature = "ownership-audit"))]
        assert!(FixedOwnershipProof::requested(expected, true).is_err());
    }

    #[test]
    fn the_limits_of_a_function_grow_with_its_length_up_to_a_firm_bound() {
        let share = |length: usize| Function {
            name: "long".into(), registers: 1, arity: 0, captures: 0,
            verified_tags: vec![None], suspensions: vec![], releases: vec![],
            bindings: Default::default(), is_async: false, is_generator: false,
            receives_this: false, rest_index: None, handlers: vec![],
            blocks: vec![Block { pc: 0, operation: Operation::Poll, catch: None }; length],
        }.share(8);
        assert_eq!([1, 31, 32, 63, 64, 320].map(share), [8, 8, 16, 16, 24, 88]);
        // A caller has room for what it contains and for its own loops.
        assert!(share(40 + 5 * 32) >= share(40) + 5 * 8);
        assert_eq!([2015, 2016, 20_000, 65_536].map(share), [504, 512, 512, 512]);
    }

    #[test]
    fn field_positions_only_specialize_one_ordinal_per_name_and_kind() {
        let layouts = [
            aot::Constant::RecordLayout(vec![("x".into(), 11), ("y".into(), 11)], 0),
            aot::Constant::RecordLayout(vec![("p".into(), 1), ("y".into(), 11), ("x".into(), 11)], 0),
            aot::Constant::RecordLayout(vec![("x".into(), 1)], 0),
        ];
        let positions = super::field_positions(&layouts);
        assert_eq!(positions[&("x", 11)], 0);
        assert_eq!(positions[&("x", 1)], 1);
        assert_eq!(positions[&("y", 11)], 2);
    }

    #[test]
    fn local_field_positions_follow_copies_but_reject_conflicting_joins_and_catch_writes() {
        use Operation::{Branch, Call, Jump, Return, Value};
        let constants = [
            aot::Constant::RecordLayout(vec![("x".into(), 11), ("y".into(), 11)], 0),
            aot::Constant::RecordLayout(vec![("y".into(), 11), ("x".into(), 11)], 0),
            aot::Constant::String("x".into()),
            aot::Constant::RecordLayout(vec![("x".into(), 11), ("other".into(), 12)], 0),
            aot::Constant::RecordLayout(vec![("x".into(), 12), ("other".into(), 11)], 0),
        ];
        let field = 11 << 16 | 2;
        let make = |b| Value { opcode: 72, a: 3, b, c: 3 << 16 };
        let read = |b| Value { opcode: 73, a: 5, b, c: field };
        let mut f = Function {
            name: "ordinal".into(), registers: 6, arity: 3, captures: 0,
            verified_tags: vec![None; 6], suspensions: vec![], releases: vec![],
            bindings: Default::default(), is_async: false, is_generator: false,
            receives_this: false, rest_index: None, handlers: vec![],
            blocks: [
                make(0),
                Value { opcode: 3, a: 4, b: 3, c: 0 },
                read(4),
                make(1),
                Value { opcode: 74, a: 5, b: 3, c: field },
                Branch { register: 1, when_false: 8 },
                make(0),
                Jump { target: 9 },
                make(1),
                read(3),
                make(1),
                Call { target: 0, destination: 5, arguments: 0 },
                read(3),
                Return { register: 5 },
            ].into_iter().enumerate().map(|(pc, operation)| Block { pc, operation, catch: None }).collect(),
        };
        f.blocks[11].catch = Some(CatchTarget { block: 12, register: 3 });
        local_field_positions(&mut f, &constants);
        for (pc, ordinal) in [(2, 1), (4, 2), (9, 0), (12, 0)] {
            let Value { c, .. } = f.blocks[pc].operation else { panic!() };
            assert_eq!(c, field | ordinal << 24, "at {pc}");
        }
        // An unrelated layout disagrees globally, but both incoming
        // allocations use slot zero. A differing scalar kind opts out.
        for (other, ordinal) in [(3, 1), (4, 0)] {
            f.blocks[8].operation = make(other);
            f.blocks[9].operation = read(3);
            local_field_positions(&mut f, &constants);
            let Value { c, .. } = f.blocks[9].operation else { panic!() };
            assert_eq!(c, field | ordinal << 24);
        }
    }

    #[test]
    fn repeated_checks_fold_only_when_every_visible_definition_has_the_checked_tag() {
        use Operation::{Call, Jump, Return, Value};
        let constants = [
            aot::Constant::Primitive { kind: 6, bits: 7 },
            aot::Constant::Number(7.0),
        ];
        let ops = [
            Value { opcode: 81, a: 2, b: 0, c: 1 },
            Value { opcode: 70, a: 2, b: 2, c: 11 },
            Value { opcode: 3, a: 3, b: 2, c: 0 },
            Value { opcode: 0, a: 3, b: 0, c: 0 },
            Value { opcode: 70, a: 5, b: 3, c: 11 },
            Return { register: 5 },
        ];
        for case in 0..9 {
            let mut f = Function {
                name: "copies".into(), registers: 6, arity: 2, captures: 0,
                verified_tags: vec![None, Some(11), None, None, None, Some(11)],
                suspensions: vec![], releases: vec![],
                bindings: Default::default(), is_async: false, is_generator: false,
                receives_this: false, rest_index: None, handlers: vec![],
                blocks: ops.into_iter().enumerate()
                    .map(|(pc, operation)| Block { pc, operation, catch: None }).collect(),
            };
            match case {
                1 => f.blocks[1].operation = Value { opcode: 70, a: 2, b: 2, c: 1 },
                2 => f.blocks[1].operation = Value { opcode: 70, a: 4, b: 2, c: 11 },
                3 => f.blocks[3].operation = Value { opcode: 0, a: 3, b: 1, c: 0 },
                4 => f.blocks[3].operation = Call { target: 0, destination: 3, arguments: 0 },
                5 => f.blocks[3].operation = Value { opcode: 3, a: 3, b: 0, c: 0 },
                6 => f.blocks[3].catch = Some(CatchTarget { block: 5, register: 3 }),
                7 => f.blocks[0].operation = Jump { target: 1 },
                // Any other producer is visible outside its check.
                8 => f.blocks[0].operation = Call { target: 0, destination: 2, arguments: 0 },
                _ => {}
            }
            fold_checked_copies(&mut f, &constants);
            let folded = f.blocks[4].operation == Value { opcode: 3, a: 5, b: 3, c: 0 };
            assert_eq!(folded, matches!(case, 0 | 7), "{case}");
            assert_ne!(f.blocks[1].operation, Value { opcode: 3, a: 2, b: 2, c: 0 });
        }
    }

    #[test]
    fn raw_struct_and_field_operands_require_matching_layout_and_key_constants() {
        use aot::{Constant, Instruction};
        let raw = aot::Program {
            abi_version: aot::ABI_VERSION,
            fingerprint: 0,
            constants: vec![
                Constant::RecordLayout(vec![("x".into(), 11)], 0),
                Constant::String("x".into()),
            ],
            functions: vec![aot::Function {
                name: "record".into(),
                registers: 4,
                arity: 2,
                captures: 0,
                is_async: false,
                is_generator: false,
                receives_this: false,
                rest_index: None,
                code: vec![
                    Instruction { opcode: 72, a: 2, b: 0, c: 2 << 16 },
                    Instruction { opcode: 73, a: 3, b: 2, c: 11 << 16 | 1 },
                    Instruction { opcode: 74, a: 3, b: 2, c: 11 << 16 | 1 },
                    Instruction { opcode: 16, a: 3, b: 0, c: 0 },
                ],
                handlers: Vec::new(),
                handler_at: vec![None; 4],
            }],
        };
        Program::lower(raw.clone()).unwrap();
        for c in [aot::MOVE_LAST_STRING, aot::MOVE_LAST_LEAF] {
            let mut forged = raw.clone();
            forged.functions[0].code[0] = Instruction { opcode: 3, a: 2, b: 0, c };
            assert!(Program::lower(forged).unwrap_err().contains("raw AOT MOVE"));
        }
        for (pc, a, b, c) in [
            (0, 2, 1, 2 << 16), // string in place of layout
            (0, 2, 0, 1 << 16), // missing initializer
            (0, 2, 0, 2 << 16 | 3), // window past end
            (1, 3, 4, 11 << 16 | 1), // missing receiver
            (1, 3, 2, 11 << 16), // layout in place of key
            (1, 3, 2, 14 << 16 | 1), // unknown kind
            (2, 4, 2, 11 << 16 | 1), // invalid value register
            (2, 3, 2, 1), // absent kind
            (2, 3, 2, 11 << 16 | 2), // absent key
        ] {
            let mut edited = raw.clone();
            let op = &mut edited.functions[0].code[pc];
            (op.a, op.b, op.c) = (a, b, c);
            assert!(Program::lower(edited).is_err(), "accepted {pc}: {a} {b} {c}");
        }
        // Ordinary objects and class instances both admit reference-only
        // layouts. Match the access descriptors to the root field as well.
        for class_id in [0, 1] {
            let mut rooted = raw.clone();
            rooted.constants[0] = Constant::RecordLayout(vec![("x".into(), 13)], class_id);
            for op in &mut rooted.functions[0].code[1..=2] {
                op.c = 13 << 16 | 1;
            }
            Program::lower(rooted).unwrap();
        }
        for (index, bad) in [
            (0, Constant::RecordLayout(vec![], 0)),
            (0, Constant::RecordLayout(vec![("x".into(), 0)], 0)),
            (0, Constant::RecordLayout(vec![("".into(), 11)], 0)),
            (0, Constant::RecordLayout(vec![("x".into(), 14)], 1)),
            (1, Constant::String(String::new())),
            (1, Constant::String("x".repeat(4097))),
        ] {
            let mut edited = raw.clone();
            edited.constants[index] = bad;
            assert!(Program::lower(edited).is_err());
        }
    }

    fn guarded() -> Vec<Block> {
        [
            Operation::Value { opcode: 68, a: 1, b: 0, c: 1 << 15 },
            Operation::Branch { register: 1, when_false: 3 },
            Operation::Value { opcode: 70, a: 2, b: 0, c: 15 },
            Operation::Return { register: 0 },
        ]
        .into_iter()
        .enumerate()
        .map(|(pc, operation)| Block { pc, operation, catch: None })
        .collect()
    }

    #[test]
    fn verified_tags_fold_predicates_and_only_matching_unboxes() {
        for tag in [1, 15] {
            let mut code = guarded();
            code[1].operation = Operation::Jump { target: 2 };
            fold_verified_tags(&mut code, |reg| (reg == 0).then_some(tag));
            assert_eq!(code[0].operation, Operation::KnownTagTest { destination: 1, result: tag == 15 });
            let expected = if tag == 15 {
                Operation::Value { opcode: 3, a: 2, b: 0, c: 0 }
            } else {
                Operation::Value { opcode: 70, a: 2, b: 0, c: 15 }
            };
            assert_eq!(code[2].operation, expected);
        }
    }

    #[test]
    fn await_proof_preserves_only_the_exact_scalar_on_an_exclusive_resume() {
        for tag in [1, 2, 6, 13, 15] {
            for case in 0..6 {
                let mut code = guarded();
                code[0].operation = Operation::Poll;
                code[1].operation = Operation::Value { opcode: 42, a: 1, b: 0, c: 0 };
                code[2].operation = Operation::Value { opcode: 70, a: 2, b: 1, c: tag };
                match case {
                    1 => code[0].operation = Operation::Jump { target: 2 },
                    2 => code[1].catch = Some(CatchTarget { block: 2, register: 1 }),
                    3 => code[1].operation = Operation::Value { opcode: 42, a: 2, b: 0, c: 0 },
                    _ => {}
                }
                fold_verified_tags(&mut code, |r| (r == 0 && case != 4)
                    .then_some(if case == 5 { 3 } else { tag as u8 }));
                assert_eq!(matches!(code[2].operation,
                    Operation::Value { opcode: 3, a: 2, b: 1, c: 0 }), case == 0);
            }
        }
    }

    #[test]
    fn only_an_exclusive_matching_true_edge_discharges_unbox() {
        let mut code = guarded();
        fold_verified_tags(&mut code, |_| None);
        assert_eq!(code[2].operation, Operation::Value { opcode: 3, a: 2, b: 0, c: 0 });
        for case in 0..9 {
            let mut code = guarded();
            match case {
                0 | 1 => code[3].operation = Operation::Jump { target: 1 + case },
                2 | 3 => code[3].catch = Some(CatchTarget { block: case - 1, register: 0 }),
                4 => code[1].operation = Operation::Branch { register: 1, when_false: 2 },
                5 => code[1].operation = Operation::Branch { register: 2, when_false: 3 },
                6 => code[0].operation = Operation::Value { opcode: 68, a: 1, b: 0, c: 0xffff },
                7 => code[0].operation = Operation::Value { opcode: 68, a: 1, b: 2, c: 1 << 15 },
                _ => {
                    code[0].operation = Operation::Value { opcode: 68, a: 0, b: 0, c: 1 << 15 };
                    code[1].operation = Operation::Branch { register: 0, when_false: 3 };
                }
            }
            fold_verified_tags(&mut code, |_| None);
            assert!(matches!(code[2].operation, Operation::Value { opcode: 70, .. }), "{case}");
        }
    }
}
