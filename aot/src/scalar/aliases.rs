// SilicTS SSA forwarding of borrowed arguments. Project license not selected.
//!
//! Use only argument numbers in LLVM, never managed addresses or guessed
//! payload layouts. Each forward edge carries a complete alias environment
//! and an executed instruction count. Only a live join needs a phi.
use super::{calls::{Body, Returned}, Analysis, Function, Kind, NativeUses, Operation, Program};
use std::fmt::Write;
use uvm_runtime::{aot, kernel::layout::Layout10};

/// A value always denotes ONE original argument on the selected path.
/// Track every possible origin as well, to prove branch operands Boolean.
#[derive(Clone, Default)]
struct Alias {
    origins: u32,
    value: String,
    predicate: Option<String>,
}

// A returned value is a physical argument index in SSA. Distinct calls
// can write the same logical destination without losing an older alias.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Root {
    Argument(usize),
    Returned(usize),
}

impl Root {
    fn slot(self) -> String {
        match self {
            Self::Argument(index) => index.to_string(),
            Self::Returned(0) => "%terminal_owner".into(),
            Self::Returned(index) => format!("%terminal_owner_{index}"),
        }
    }
}

struct Edge {
    label: String,
    cost: String,
    copies: usize,
    slots: Vec<Alias>,
}

fn merge(
    ir: &mut String,
    name: &str,
    kind: &str,
    predecessors: &[&Edge],
    input: impl Fn(&Edge) -> &str,
) -> String {
    let first = input(predecessors[0]);
    if predecessors.iter().all(|pred| input(pred) == first) {
        return first.to_owned();
    }
    write!(ir, "  %{name} = phi {kind} ").unwrap();
    for (i, pred) in predecessors.iter().enumerate() {
        if i != 0 {
            ir.push_str(", ");
        }
        write!(ir, "[ {}, %{} ]", input(pred), pred.label).unwrap();
    }
    ir.push('\n');
    format!("%{name}")
}

#[allow(clippy::too_many_arguments)]
pub(super) fn project(
    out: &mut String,
    program: &Program,
    caller: &Function,
    analysis: &Analysis,
    pc: usize,
    target: usize,
    destination: usize,
    arguments: usize,
    native_uses: Option<&NativeUses>,
    remap: Option<(&[Root], &str)>,
    budget: &mut usize,
) -> Option<(String, usize, bool)> {
    let callee = &program.functions[target];
    // A remapped selector names slots relative to the physical roots.
    // A terminal region starts at zero, a projected caller at its window.
    let first = arguments & 0xffff;
    let count = arguments >> 16;
    let size = callee.blocks.len();
    // This proof does not require a read-only callee prefix. Even a
    // reassigned parameter is just a new private alias. If we decline,
    // call_window independently proves whether a real frame can borrow.
    if program.abi_version != aot::TYPED_ABI_VERSION
        || !(1..=uvm_runtime::MAX_CALL_ARGUMENTS).contains(&count)
        || callee.arity != count
        || (remap.is_none() && first + count > caller.registers)
        || callee.registers < count
        || caller.verified_tags.is_empty()
        || callee.verified_tags.is_empty()
        || callee.is_async
        || callee.is_generator
        || callee.rest_index.is_some()
        || !callee.suspensions.is_empty()
        || !(2..=aot::FORWARD_LIMIT).contains(&size)
        || size > *budget
    {
        return None;
    }

    // Only follow prefixes that can still return a borrowed value. Any
    // other outgoing path re-enters the original function *before* any
    // effects. Never cross a protected instruction or back edge. In
    // particular a loop or handler on a sibling path need not defeat an
    // early return. The projected subgraph is still strictly forward.
    let mut eligible = [false; aot::FORWARD_LIMIT];
    for (index, block) in callee.blocks.iter().enumerate().rev() {
        if block.catch.is_some() { continue; }
        let next = || eligible.get(index + 1).copied().unwrap_or(false);
        eligible[index] = match block.operation {
            Operation::Return { .. } => true,
            Operation::Value { opcode: 3, .. } => next(),
            Operation::Jump { target } if target > index => *eligible.get(target)?,
            Operation::Branch { when_false, .. } if when_false > index + 1 => {
                next() || *eligible.get(when_false)?
            }
            _ => false,
        };
    }
    if !eligible[0] {
        return None;
    }

    let live = NativeUses::all(callee)?;
    let mut initial = vec![Alias::default(); callee.registers];
    let mut operands = [0usize; 32];
    let mut booleans = 0u32;
    let mut may_charge = 0u32;
    let mut loaded = 0u32;
    let mut ir = String::new();
    for (param, slot) in initial[..count].iter_mut().enumerate() {
        // Track logical operands separately. Two call results can name
        // distinct dynamic roots even if they share a physical register.
        let source = 1u32.checked_shl(param as u32)?;
        let selected = match remap {
            Some((indices, _)) => match *indices.get(param)? {
                Root::Argument(index) => index,
                owner @ Root::Returned(_) => {
                    // It may carry storage, but can never prove a Boolean.
                    may_charge |= source;
                    *slot = Alias { origins: source, value: owner.slot(), predicate: None };
                    continue;
                }
            },
            None => param,
        };
        let id = first + selected;
        if id >= caller.registers { return None; }
        if super::verified_kind(caller, id) == Some(Kind::Bool) {
            booleans |= source;
        }
        if !caller.storage_free(id) {
            may_charge |= source;
        }
        let take = if remap.is_some() {
            0
        } else {
            super::refs::retire(caller, pc, destination, id)
        };
        operands[param] = selected | take;
        let predicate = if super::refs::native_boolean(caller, analysis, native_uses, pc, id) {
            let name = format!("%alias_input_{pc}_{id}");
            let bit = 1u32.checked_shl(selected as u32)?;
            if loaded & bit == 0 {
                writeln!(ir, "  {name} = load i1, ptr %r{id}").unwrap();
                loaded |= bit;
            }
            Some(name)
        } else {
            None
        };
        *slot = Alias {
            origins: source,
            value: (selected | take).to_string(),
            predicate,
        };
    }

    // Build privately. A late failure (including an input missing from
    // just one predecessor) must not leak a partial graph into the caller.
    let mut incoming = vec![Vec::<usize>::new(); size];
    let mut edges = Vec::<Edge>::new();
    let mut returns = Vec::new();
    let mut copies = 0;
    let mut joins = 0;
    let mut cold_arm = false;
    // A remapped selector runs before the enclosing region's first
    // effect. Retry the original region, including any wrapper prefix.
    let mut retry = |ir: &mut String| {
        cold_arm = true;
        if let Some((_, target)) = remap {
            writeln!(ir, "  br label %{target}").unwrap();
        } else {
            writeln!(ir, "  br label %ref_cold_{pc}").unwrap();
        }
    };
    writeln!(ir, "  br label %alias_{pc}_0").unwrap();
    for (index, block) in callee.blocks.iter().enumerate() {
        if index > 0 && incoming[index].is_empty() {
            continue;
        }
        let label = format!("alias_{pc}_{index}");
        writeln!(ir, "{label}:").unwrap();
        if !eligible[index] {
            retry(&mut ir);
            continue;
        }
        let (mut slots, cost, mut path_copies) = if index == 0 {
            (std::mem::take(&mut initial), "0".to_owned(), 0)
        } else {
            let pred: Vec<_> = incoming[index].iter().map(|&i| &edges[i]).collect();
            let first = pred.first()?;
            let mut slots = first.slots.clone();
            if pred.len() > 1 {
                for (reg, slot) in slots.iter_mut().enumerate() {
                    if !live.needs(index, reg) {
                        *slot = Alias::default();
                        continue;
                    }
                    for edge in &pred {
                        let other = &edge.slots[reg];
                        if other.origins == 0 {
                            return None;
                        }
                        slot.origins |= other.origins;
                    }
                    slot.value = merge(&mut ir, &format!("{label}_r{reg}"), "i32", &pred, |e| {
                        &e.slots[reg].value
                    });
                    // Carry the predicate in parallel with the selected slot
                    // index. One missing shadow keeps the checked frame read.
                    slot.predicate = if pred.iter().all(|edge| edge.slots[reg].predicate.is_some())
                    {
                        Some(merge(
                            &mut ir,
                            &format!("{label}_bool{reg}"),
                            "i1",
                            &pred,
                            |edge| {
                                edge.slots[reg]
                                    .predicate
                                    .as_deref()
                                    .expect("verified native predicate")
                            },
                        ))
                    } else {
                        None
                    };
                    if slot.value.starts_with('%') {
                        joins += 1;
                        if joins > 64 {
                            return None;
                        }
                    }
                }
            }
            let cost = merge(&mut ir, &format!("{label}_work"), "i32", &pred, |e| &e.cost);
            // The CFG is acyclic. Only one predecessor executes, so
            // bound the storage on the longest path, not all arms added
            // together. The generated code still uses a single constant.
            let peak = pred.iter().map(|edge| edge.copies).max()?;
            (slots, cost, peak)
        };
        for row in callee.releases_at(index) {
            let mut dead = row.dead;
            while dead != 0 {
                *slots.get_mut(row.first as usize + dead.trailing_zeros() as usize)? =
                    Alias::default();
                dead &= dead - 1;
            }
        }
        let source = |r: usize| slots.get(r).filter(|s| s.origins != 0);
        let mut edge = |next: usize| {
            if next <= index || next >= size {
                return None;
            }
            incoming[next].push(edges.len());
            Some(())
        };
        let charged = if matches!(block.operation, Operation::Return { .. }) {
            cost
        } else {
            writeln!(
                ir,
                "  %{label}_next = add i32 {cost}, {}",
                1 << aot::FORWARD_DEPTH_SHIFT
            )
            .unwrap();
            format!("%{label}_next")
        };
        match block.operation {
            Operation::Value { opcode: 3, a, b, c } => {
                let value = source(b)?.clone();
                if value.origins & may_charge != 0 {
                    path_copies += 1;
                }
                // Treat optional last-use transfers as consuming the source
                // even though an in-place borrower would copy on escape.
                if c != 0 && a != b {
                    *slots.get_mut(b)? = Alias::default();
                }
                *slots.get_mut(a)? = value;
                edge(index + 1)?;
                writeln!(ir, "  br label %alias_{pc}_{}", index + 1).unwrap();
            }
            Operation::Jump { target } => {
                edge(target)?;
                writeln!(ir, "  br label %alias_{pc}_{target}").unwrap();
            }
            Operation::Branch {
                register,
                when_false,
            } => {
                let cond = source(register)?;
                if cond.origins & !booleans != 0 {
                    retry(&mut ir);
                    continue;
                }
                edge(index + 1)?;
                edge(when_false)?;
                let test = if let Some(pred) = &cond.predicate {
                    pred.clone()
                } else {
                    // At a join the Boolean argument itself can vary. Read
                    // the already-flushed frame at that selected index.
                    writeln!(ir, "  %{label}_offset = and i32 {}, 255\n  %{label}_arg = add i32 %{label}_offset, {first}\n  %{label}_flag = call i32 @uvm_aot_condition(ptr %ctx, i32 %{label}_arg)\n  %{label}_test = icmp eq i32 %{label}_flag, 1", cond.value).unwrap();
                    format!("%{label}_test")
                };
                writeln!(
                    ir,
                    "  br i1 {test}, label %alias_{pc}_{}, label %alias_{pc}_{when_false}",
                    index + 1
                )
                .unwrap();
            }
            Operation::Return { register } => {
                copies = copies.max(path_copies);
                let position = ((index & 15) << aot::FORWARD_PC_SHIFT)
                    | ((index >> 4) << aot::FORWARD_PAGE_SHIFT);
                writeln!(ir, "  %{label}_position = or i32 {charged}, {position}\n  %{label}_result = or i32 %{label}_position, {}\n  br label %alias_exit_{pc}", source(register)?.value).unwrap();
                returns.push(format!("[ %{label}_result, %{label} ]"));
            }
            _ => return None,
        }
        edges.push(Edge {
            label,
            slots,
            cost: charged,
            copies: path_copies,
        });
    }
    if returns.is_empty() {
        return None;
    }
    writeln!(
        ir,
        "alias_exit_{pc}:\n  %alias_selected_{pc} = phi i32 {}",
        returns.join(", ")
    )
    .unwrap();
    if remap.is_none() && !cold_arm && callee.handlers.is_empty()
        && !callee.blocks.iter().any(|b| b.catch.is_some())
    {
        for operand in &mut operands[..count] {
            *operand |= copies << aot::FORWARD_SCRATCH_SHIFT;
        }
        let selector = Selector {
            callee, live: &live, pc, first, operands,
            // Eager tests require proven, live Boolean shadows on every edge.
            booleans: booleans & loaded,
            tests: vec![None; size],
            depth: vec![usize::MAX; size],
            adjustments: Vec::new(),
            ids: 0,
            ir: String::new(),
        };
        if let Some((compact, slot)) = selector.emit() {
            *budget -= size;
            out.push_str(&compact);
            return Some((slot, copies, false));
        }
    }
    // Terminal calls reserve the maximum scratch in the first preflight.
    let parameter = if copies == 0 || remap.is_some() {
        format!("%alias_selected_{pc}")
    } else {
        writeln!(
            ir,
            "  %alias_quota_{pc} = or i32 %alias_selected_{pc}, {}",
            copies << aot::FORWARD_SCRATCH_SHIFT
        )
        .unwrap();
        format!("%alias_quota_{pc}")
    };
    *budget -= size;
    out.push_str(&ir);
    Some((parameter, copies, cold_arm))
}

// Keep the full alias analysis above as the safety proof, including release
// masks, last-use moves, Boolean inputs and the maximum copy reservation.
// For an immutable selector, collapse the resulting CFG into selects of
// encoded *slot numbers*. No managed value is cloned or loaded speculatively.
// The complete path, including every virtual MOVE and JUMP, must still be
// charged at the original RETURN PC.
struct Selector<'a> {
    callee: &'a Function,
    live: &'a NativeUses,
    pc: usize,
    first: usize,
    booleans: u32,
    adjustments: Vec<(usize, usize)>,
    operands: [usize; 32],
    depth: Vec<usize>,
    tests: Vec<Option<(usize, Vec<Option<usize>>)>>,
    ids: usize,
    ir: String,
}

impl Selector<'_> {
    // Each distinct test emits exactly one select. A shared suffix may have
    // been reached after more instructions on one edge. Normalize its cost to
    // the shortest incoming path and add the difference only on longer edges.
    fn emit(mut self) -> Option<(String, String)> {
        let mut count = 0;
        self.depth[0] = 0;
        for (index, block) in self.callee.blocks.iter().enumerate() {
            let next = self.depth[index].checked_add(1)?;
            let mut reach = |child: usize| -> Option<()> {
                if child <= index { return None; }
                let depth = self.depth.get_mut(child)?;
                *depth = (*depth).min(next);
                Some(())
            };
            match block.operation {
                Operation::Return { .. } => {}
                Operation::Jump { target } => reach(target)?,
                // The verified last-use hints can consume a *logical*
                // source, but cannot change its original caller slot.
                // project() already rejected any reuse after consumption.
                Operation::Value { opcode: 3, c: 0 | aot::MOVE_LAST_STRING | aot::MOVE_LAST_LEAF, .. } =>
                    reach(index + 1)?,
                // Direct parameter branches already have refs::projection.
                // Here the condition must come from a private copy.
                Operation::Branch { register, when_false } if register >= self.callee.arity => {
                    count += 1;
                    if count > 7 { return None; }
                    reach(index + 1)?;
                    reach(when_false)?;
                }
                _ => return None,
            }
        }
        if count == 0 { return None; }
        let mut slots = vec![None; self.callee.registers];
        for (i, slot) in slots[..self.callee.arity].iter_mut().enumerate() {
            *slot = Some(i);
        }
        let selected = self.arm(0, 0, slots, 0)?;
        Some((self.ir, selected))
    }

    fn arm(&mut self, mut index: usize, mut cost: usize, mut slots: Vec<Option<usize>>, parent: usize) -> Option<String> {
        loop {
            match self.callee.blocks[index].operation {
                Operation::Value { opcode: 3, a, b, .. } => {
                    let source = (*slots.get(b)?)?;
                    if slots.get_mut(a)?.replace(source).is_some() { return None; }
                    index += 1;
                }
                Operation::Jump { target } => index = target,
                Operation::Return { register } => {
                    self.ids += 1;
                    let origin = (*slots.get(register)?)?;
                    let operand = self.operands[origin]
                        | ((index & 15) << aot::FORWARD_PC_SHIFT)
                        | ((index >> 4) << aot::FORWARD_PAGE_SHIFT)
                        | (cost << aot::FORWARD_DEPTH_SHIFT);
                    return Some(operand.to_string());
                }
                Operation::Branch { register, when_false } => {
                    let pc = self.pc;
                    let name = |id| if id == 0 { pc.to_string() } else { format!("{pc}_{id}") };
                    let minimum = self.depth[index];
                    let id = if let Some((id, previous)) = &self.tests[index] {
                        // The suffix can be shared only if every live binding
                        // still names precisely the same physical argument.
                        if previous.iter().zip(&slots).enumerate().any(|(i, (a, b))|
                            a != b && self.live.needs(index, i)) { return None; }
                        *id
                    } else {
                        let test = (*slots.get(register)?)?;
                        if self.booleans & (1 << test) == 0 { return None; }
                        let id = self.ids;
                        self.ids += 1;
                        self.tests[index] = Some((id, slots.clone()));
                        let yes = self.arm(index + 1, minimum + 1, slots.clone(), id)?;
                        let no = self.arm(when_false, minimum + 1, slots, id)?;
                        let key = name(id);
                        let cond = self.first + test;
                        writeln!(self.ir, "  %ref_test_{key} = load i1, ptr %r{cond}").unwrap();
                        writeln!(self.ir, "  %ref_slot_{key} = select i1 %ref_test_{key}, i32 {yes}, i32 {no}").unwrap();
                        id
                    };
                    let result = format!("%ref_slot_{}", name(id));
                    let extra = cost.checked_sub(minimum)? << aot::FORWARD_DEPTH_SHIFT;
                    if extra == 0 { return Some(result); }
                    if self.adjustments.contains(&(parent, id)) { return None; }
                    self.adjustments.push((parent, id));
                    let adjusted = format!("%ref_path_{pc}_{parent}_{id}");
                    writeln!(self.ir, "  {adjusted} = add i32 {result}, {extra}").unwrap();
                    return Some(adjusted);
                }
                _ => return None,
            }
            cost += 1;
        }
    }
}

// A continuation still names the original physical owner, even when
// earlier copies overwrote this slot in the *logical* register file.
fn copy_root(roots: &mut [Option<Root>], op: Operation) -> Option<()> {
    let Operation::Value { opcode: 3, a, b, c } = op else { return None };
    let root = (*roots.get(b)?)?;
    if c != 0 && a != b {
        roots[b] = None;
    }
    *roots.get_mut(a)? = Some(root);
    Some(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Read {
    pc: usize,
    name: &'static str,
    result: usize,
    field: Option<u8>,
}

// A terminal region must reach the same checked read on every path.
// A projection in the caller can instead choose the exact read PC and
// descriptor, or retry the original wrapper before any logical entry.
// For a read, cost includes the read but not the subsequent RETURN.
struct Arm {
    slot: String,
    rhs: String,
    pc: String,
    cost: String,
    copies: usize,
    guard: Option<String>,
    read: Option<Read>,
}

impl Arm {
    /// `body` is the native body that contains this region. It hands its
    /// scalar result to its caller and not to the runtime.
    fn emit(&self, out: &mut String, body: Option<(&Body, Layout10)>) {
        let body = body.filter(|(body, _)| body.delivers());
        let Self { slot, rhs, pc, cost, read, .. } = self;
        writeln!(out, "  store i32 {pc}, ptr %position_pc, !alias.scope !2").unwrap();
        if let Some(Read { pc: read_pc, name, result, field }) = *read {
            // A trap leaves through the ordinary exit. In particular, a
            // failing FIELD_GET must report its own PC and no RETURN.
            writeln!(out, "  ; silicts-pc {read_pc}
  store i32 {cost}, ptr %pending").unwrap();
            let return_pc = read_pc + 1;
            if let Some(kind) = field {
                // No managed address survives another call. Load the exact
                // width as integer bits, preserving NaNs and signed zero.
                // Read-only or boxed fields still use checked FIELD_GET.
                let width = match kind {
                    11 => 64,
                    12 => 8,
                    _ => crate::primitive::width(kind),
                };
                let align = (width / 8).min(4);
                writeln!(out, "  %joined_address = call ptr @uvm_aot_try_scalar_field(ptr %ctx, i32 {slot}, i32 {rhs})
  %joined_ready = icmp ne ptr %joined_address, null
  br i1 %joined_ready, label %joined_load, label %joined_checked
joined_load:
  %joined_bits = load i{width}, ptr %joined_address, align {align}").unwrap();
                let value = if width == 64 {
                    "%joined_bits"
                } else {
                    writeln!(out, "  %joined_wide = zext i{width} %joined_bits to i64").unwrap();
                    "%joined_wide"
                };
                writeln!(out, "  ; silicts-pc {return_pc}
  store i32 {return_pc}, ptr %position_pc, !alias.scope !2
  %joined_scalar_cost = add i32 {cost}, 1").unwrap();
                if body.is_some() {
                    super::calls::deliver(out, "joined_scalar", value, "%joined_scalar_cost");
                } else {
                    writeln!(out, "  %joined_scalar = call i32 @uvm_aot_return_scalar_counted(ptr %ctx, i32 {kind}, i64 {value}, i32 %joined_scalar_cost)
  ret i32 %joined_scalar").unwrap();
                }
                writeln!(out, "joined_checked:
  ; silicts-pc {read_pc}").unwrap();
            }
            writeln!(out, "  %joined_read = call i32 @uvm_aot_{name}(ptr %ctx, i32 {result}, i32 {slot}, i32 {rhs})").unwrap();
            super::fast_status(out, "joined_read", "joined_read", "joined_done");
            writeln!(out, "joined_done:
  ; silicts-pc {return_pc}
  store i32 {return_pc}, ptr %position_pc, !alias.scope !2
  %joined_total = add i32 {cost}, 1").unwrap();
            if let Some((Body { returned: Returned::Scalar(kind), .. }, layout)) = body {
                let bits = super::spills::frame_bits(out, *kind, result, "joined_result", layout);
                super::calls::deliver(out, "joined_return", &bits, "%joined_total");
                return;
            }
            writeln!(out, "  %joined_return = call i32 @uvm_aot_return_counted(ptr %ctx, i32 {result}, i32 %joined_total)").unwrap();
        } else {
            writeln!(out, "  %joined_return = call i32 @uvm_aot_return_counted(ptr %ctx, i32 {slot}, i32 {cost})").unwrap();
        }
        out.push_str("  ret i32 %joined_return\n");
    }
}

struct Caller<'a> {
    f: &'a Function,
    pc: usize,
    first: usize,
    uses: Option<&'a NativeUses>,
}

struct Continuation<'a> {
    caller: Option<Caller<'a>>,
    f: &'a Function,
    analysis: &'a Analysis,
    last: Root,
    branches: usize,
    ir: String,
}

impl Continuation<'_> {
    fn arm(&mut self, roots: Vec<Option<Root>>, pc: usize, cost: usize) -> Option<Arm> {
        let mark = self.ir.len();
        let arm = self.walk(roots, pc, cost)
            .filter(|arm| self.caller.is_none() || arm.read.is_some());
        // Discard partial predicate code on a cold arm. Keep its branch
        // budget spent so failed paths cannot cause exponential expansion.
        if arm.is_none() { self.ir.truncate(mark); }
        arm
    }

    fn walk(&mut self, mut roots: Vec<Option<Root>>, mut pc: usize, mut cost: usize) -> Option<Arm> {
        let mut copies = 0;
        loop {
            cost += 1;
            let owner = |reg: usize| Some((*roots.get(reg)?)?.slot());
            let op = self.f.blocks.get(pc)?.operation;
            match op {
                Operation::Jump { target } if target > pc => pc = target,
                Operation::Value { opcode: 3, .. } => {
                    copy_root(&mut roots, op)?;
                    copies += 1;
                    pc += 1;
                }
                Operation::Branch { register, when_false } => {
                    let Root::Argument(predicate) = (*roots.get(register)?)? else { return None };
                    if predicate >= self.f.arity || when_false <= pc + 1 || self.branches >= 7 {
                        return None;
                    }
                    // Bound expanded branches, including repeated suffixes.
                    // Eager selects only read verified Boolean inputs.
                    let (suffix, source, native) = if let Some(caller) = &self.caller {
                        let id = caller.first + predicate;
                        if super::verified_kind(caller.f, id) != Some(Kind::Bool) { return None; }
                        let native = super::refs::native_boolean(caller.f, self.analysis, caller.uses, caller.pc, id);
                        (format!("_call_{}_{}", caller.pc, self.branches), id, native)
                    } else {
                        if self.analysis.kinds[predicate] != Kind::Bool
                            || super::verified_kind(self.f, predicate) != Some(Kind::Bool) { return None; }
                        let suffix = if self.branches == 0 { String::new() } else { format!("_{}", self.branches) };
                        (suffix, predicate, true)
                    };
                    self.branches += 1;
                    let yes = self.arm(roots.clone(), pc + 1, cost);
                    let no = self.arm(roots, when_false, cost);
                    match (&yes, &no) {
                        (Some(left), Some(right)) if left.read != right.read => {
                            // Only the caller's checked ABI accepts a dynamic
                            // read PC. The result is published to the caller,
                            // so the two wrapper-local destinations may differ.
                            self.caller.as_ref()?;
                            let (a, b) = (left.read?, right.read?);
                            if a.name != b.name || a.field != b.field { return None; }
                        }
                        (None, None) => return None,
                        (None, _) | (_, None) if self.caller.is_none() => return None,
                        _ => {}
                    }
                    if native {
                        writeln!(self.ir, "  %joined_flag{suffix} = load i1, ptr %r{source}").unwrap();
                    } else {
                        writeln!(self.ir, "  %joined_bool{suffix} = call i32 @uvm_aot_condition(ptr %ctx, i32 {source})
  %joined_flag{suffix} = icmp eq i32 %joined_bool{suffix}, 1").unwrap();
                    }
                    // Before a caller-side projection, predicates are pure
                    // reads of verified inputs. A cold edge must retry the
                    // entire call, never just a suffix of a virtual frame.
                    let enabled = |arm: &Option<Arm>| match arm {
                        None => "false".to_owned(),
                        Some(arm) => arm.guard.clone().unwrap_or_else(|| "true".to_owned()),
                    };
                    let guard = if yes.as_ref().is_some_and(|a| a.guard.is_none())
                        && no.as_ref().is_some_and(|a| a.guard.is_none())
                    {
                        None
                    } else {
                        let guard = format!("%joined_hot{suffix}");
                        writeln!(self.ir, "  {guard} = select i1 %joined_flag{suffix}, i1 {}, i1 {}",
                            enabled(&yes), enabled(&no)).unwrap();
                        Some(guard)
                    };
                    let (yes, no) = match (yes, no) {
                        (Some(yes), Some(no)) => (yes, no),
                        (yes, no) => {
                            let mut arm = yes.or(no)?;
                            arm.copies += copies;
                            arm.guard = guard;
                            return Some(arm);
                        }
                    };
                    let mut pick = |name, left: String, right: String| {
                        if left == right { return left; }
                        let selected = format!("%joined_{name}{suffix}");
                        writeln!(self.ir, "  {selected} = select i1 %joined_flag{suffix}, i32 {left}, i32 {right}").unwrap();
                        selected
                    };
                    return Some(Arm {
                        slot: pick("slot", yes.slot, no.slot),
                        rhs: pick("rhs", yes.rhs, no.rhs),
                        pc: pick("pc", yes.pc, no.pc),
                        cost: pick("cost", yes.cost, no.cost),
                        copies: copies + yes.copies.max(no.copies),
                        guard,
                        read: yes.read,
                    });
                }
                Operation::Return { register } => {
                    // A straight forwarding wrapper must actually use the
                    // result. A conditional may prefer a different owner.
                    if self.branches == 0 && roots[register] != Some(self.last) {
                        return None;
                    }
                    return Some(Arm {
                        slot: owner(register)?, rhs: String::new(), pc: pc.to_string(),
                        cost: cost.to_string(), copies, guard: None, read: None,
                    });
                }
                Operation::Value { opcode, a, b, c } if a >= self.f.arity => {
                    // These operations cannot re-enter, mutate an input,
                    // allocate, or add string bytes. Keep the original ABI
                    // operation and its tag/bounds checks, executed once.
                    let rhs = match opcode {
                        9 if self.caller.is_none() && !self.analysis.pure[pc] => owner(c)?,
                        73 if super::field_kind(c).native() => c.to_string(),
                        84 if c == 0 => c.to_string(),
                        _ => return None,
                    };
                    if self.f.blocks.get(pc + 1)?.operation != (Operation::Return { register: a }) {
                        return None;
                    }
                    return Some(Arm {
                        slot: owner(b)?, rhs, pc: pc.to_string(), cost: cost.to_string(), copies,
                        guard: None,
                        read: Some(Read {
                            pc, name: crate::operation_name(opcode)?, result: a,
                            field: (opcode == 73).then_some((c >> 16) as u8),
                        }),
                    });
                }
                _ => return None,
            }
        }
    }
}

fn terminal_cold(f: &Function) -> &'static str {
    // A CALL at PC zero has its own ordinary projection and retry label.
    if matches!(f.blocks[0].operation, Operation::Call { .. }) { "terminal_cold" } else { "ref_cold_0" }
}

struct Stage {
    pc: usize,
    target: usize,
    window: usize,
    operand: String,
}

impl Stage {
    fn emit(&self, out: &mut String, index: usize, copies: usize, cold: &str) {
        let Self { pc, target, window, operand } = self;
        let owner = Root::Returned(index).slot();
        let suffix = if index == 0 { String::new() } else { format!("_{index}") };
        let status = format!("terminal_status{suffix}");
        let join = format!("terminal_join{suffix}");
        let window = if index == 0 { window | (copies << aot::FORWARD_PREFIX_SHIFT) } else { *window };
        writeln!(out, "  ; silicts-pc {pc}
  store i32 {pc}, ptr %position_pc, !alias.scope !2
  %{status} = call i32 @uvm_aot_forward_ref(ptr %ctx, i32 {target}, i32 {owner}, i32 {window}, i32 {operand})").unwrap();
        if index == 0 {
            // The entire region can decline before the first control
            // check. No later edge may replay an earlier logical call.
            writeln!(out, "  %terminal_retry = icmp eq i32 %terminal_status, {}
  br i1 %terminal_retry, label %{cold}, label %terminal_done
terminal_done:", aot::SCALAR_DECLINED).unwrap();
        }
        writeln!(out, "  store i32 {}, ptr %pending", pc + 1).unwrap();
        super::fast_status(out, &status, &status, &join);
        writeln!(out, "{join}:").unwrap();
    }
}

fn region_calls(program: &Program, f: &Function) -> Option<Vec<usize>> {
    if program.abi_version != aot::TYPED_ABI_VERSION { return None; }
    f.forward_calls()
}

/// A bounded wrapper can select a sequence or record in its caller.
/// A direct read needs one entry, a nested selector needs two. Retry
/// the original call only before the first logical entry.
#[allow(clippy::too_many_arguments)]
pub(super) fn read_call(
    out: &mut String, program: &Program, caller: &Function, analysis: &Analysis,
    pc: usize, target: usize, destination: usize, arguments: usize,
    uses: Option<&NativeUses>, budget: &mut usize, next: &str,
) -> Option<()> {
    let f = &program.functions[target];
    let first = arguments & 0xffff;
    let mut remaining = budget.checked_sub(f.blocks.len())?;
    if f.arity != arguments >> 16 || first + f.arity > caller.registers
        || caller.verified_tags.is_empty()
        || !f.blocks.iter().any(|b| matches!(b.operation,
            Operation::Value { opcode: 84, c: 0, .. } | Operation::Value { opcode: 73, .. }))
    {
        return None;
    }
    let calls = region_calls(program, f)?;
    let mut roots = vec![None; f.registers];
    for (id, root) in roots.get_mut(..f.arity)?.iter_mut().enumerate() {
        *root = Some(Root::Argument(id));
    }
    let last = Root::Returned(pc + 1);
    let (start, nested) = match calls.as_slice() {
        [] => (0, None),
        &[call] => {
            let Operation::Call { target: selector, destination: result, arguments: args } = f.blocks[call].operation else {
                return None;
            };
            let count = args >> 16;
            if result < f.arity || !(1..=uvm_runtime::MAX_CALL_ARGUMENTS).contains(&count) { return None; }
            for block in &f.blocks[..call] {
                copy_root(&mut roots, block.operation)?;
            }
            let first = args & 0xffff;
            let remap = roots.get(first..first + count)?.iter().copied().collect::<Option<Vec<_>>>()?;
            *roots.get_mut(result)? = Some(last);
            (call + 1, Some((call, selector, args, remap)))
        }
        _ => return None,
    };
    let mut continuation = Continuation {
        caller: Some(Caller { f: caller, pc, first, uses }),
        f, analysis, last, branches: 0, ir: String::new(),
    };
    let exit = continuation.arm(roots, start, start)?;
    let Read { name, field, .. } = exit.read?;
    let read = &exit.pc;
    let kind = *analysis.kinds.get(destination)?;
    // Reuse the normal scalar call's return join. Its slow edge checks the
    // requested tag. The projected edge must prove that very same tag.
    let (name, extra, success) = match (name, field) {
        ("seq_op", None) if !kind.native() => ("length", String::new(), next.to_owned()),
        ("field_get", Some(tag)) => {
            let (bits, success) = if kind.native() {
                if super::field_kind(usize::from(tag) << 16) != kind
                    || super::verified_kind(caller, destination) != Some(kind)
                    || analysis.property_reads[pc] { return None; }
                ("%produced_bits", format!("return_reload_{pc}"))
            } else {
                ("null", next.to_owned())
            };
            ("field", format!(", i32 {}, ptr {bits}", exit.rhs), success)
        }
        _ => return None,
    };
    let mut ir = String::new();
    let (selector, call, copies, work) = if let Some((call, selector, args, remap)) = nested {
        let count = remap.len();
        let (operand, scratch) = if let Some(arg) = program.reference_result(f, selector, args) {
            remaining = remaining.checked_sub(1)?;
            (remap[arg].slot(), 0)
        } else {
            let retry = format!("{name}_slow_{pc}");
            let (operand, scratch, _) = project(
                &mut ir, program, caller, analysis, pc, selector, destination, (count << 16) | first,
                uses, Some((&remap, &retry)), &mut remaining,
            )?;
            (operand, scratch)
        };
        writeln!(ir, "  {} = and i32 {operand}, 255", last.slot()).unwrap();
        ir.push_str(&continuation.ir);
        writeln!(ir, "  %selector_path_{pc} = lshr i32 {operand}, {}
  %selector_depth_{pc} = and i32 %selector_path_{pc}, {}
  %selector_work_{pc} = add i32 %selector_depth_{pc}, 1
  %wrapper_work_{pc} = add i32 %selector_work_{pc}, {}",
            aot::FORWARD_DEPTH_SHIFT, aot::FORWARD_LIMIT - 1, exit.cost).unwrap();
        // Every earlier instruction could hold a copy, including the result.
        let copies = call + count + scratch + 1 + exit.copies;
        (selector, call, copies, format!("%wrapper_work_{pc}"))
    } else {
        // The selected owner is already a caller argument. No virtual
        // selector entry, temporary result or extra copy is required.
        ir = continuation.ir;
        (target, aot::DIRECT_READ_PC, exit.copies, exit.cost)
    };
    if copies > u8::MAX as usize { return None; }
    let base = caller.storage_window(arguments);
    let window = if call == aot::DIRECT_READ_PC && read.starts_with('%') && copies > 0 {
        // A short arm may read before the longest arm's copy count. Each
        // preceding instruction holds at most one new owner. Both bounds
        // therefore apply on the selected path, including at quota.
        writeln!(ir, "  %read_short_{pc} = icmp ult i32 {read}, {copies}
  %read_copies_{pc} = select i1 %read_short_{pc}, i32 {read}, i32 {copies}
  %read_prefix_{pc} = shl i32 %read_copies_{pc}, {}
  %read_window_{pc} = or i32 %read_prefix_{pc}, {base}", aot::FORWARD_PREFIX_SHIFT).unwrap();
        format!("%read_window_{pc}")
    } else {
        (base | (copies << aot::FORWARD_PREFIX_SHIFT)).to_string()
    };
    *budget = remaining;
    out.push_str(&ir);
    if let Some(guard) = exit.guard {
        writeln!(out, "  br i1 {guard}, label %{name}_hot_{pc}, label %{name}_slow_{pc}
{name}_hot_{pc}:").unwrap();
    }
    let status = format!("{name}_call_{pc}");
    writeln!(out, "  %{status} = call i32 @uvm_aot_try_{name}_call(ptr %ctx, i32 {target}, i32 {destination}, i32 {window}, i32 {selector}, i32 {call}, i32 {}, i32 {read}, i32 {work}{extra})
  %{name}_retry_{pc} = icmp eq i32 %{status}, {}
  br i1 %{name}_retry_{pc}, label %{name}_slow_{pc}, label %{name}_done_{pc}
{name}_done_{pc}:", exit.slot, aot::SCALAR_DECLINED).unwrap();
    super::fast_status(out, &status, &status, &success);
    writeln!(out, "{name}_slow_{pc}:").unwrap();
    Some(())
}

/// Prove a terminal region of parameter aliases and forwarding calls
/// followed by a return or scalar read through local aliases. No transient
/// owner escapes. Use the original window even for reordered, duplicated
/// or overwritten aliases. Every virtual copy still counts towards quota.
pub(super) fn terminal(
    out: &mut String,
    program: &Program,
    f: &Function,
    analysis: &Analysis,
    sites: &[Option<usize>],
    body: Option<(&Body, Layout10)>,
    budget: &mut usize,
) -> Option<()> {
    if sites.iter().skip(1).any(Option::is_some) { return None; }
    let calls = region_calls(program, f)?;
    let last = *calls.last()?;
    if calls.len() > aot::MAX_SCALAR_KERNEL_DEPTH { return None; }
    let chain = calls.len() > 1;
    let mut roots = vec![None; f.registers];
    for (index, value) in roots.get_mut(..f.arity)?.iter_mut().enumerate() {
        *value = Some(Root::Argument(index));
    }

    // Build all selections privately, using only immutable arguments.
    // A missing root or unsupported operation at any step discards the
    // whole region, including its expansion cost.
    let mut selections = String::new();
    let mut remaining = *budget;
    let mut stages = Vec::new();
    let mut copies = 0;
    for block in &f.blocks[..=last] {
        let Operation::Call { target, destination, arguments } = block.operation else {
            copy_root(&mut roots, block.operation)?;
            continue;
        };
        let first = arguments & 0xffff;
        let count = arguments >> 16;
        if destination < f.arity || analysis.kinds[destination].native()
            || !(1..=uvm_runtime::MAX_CALL_ARGUMENTS).contains(&count)
        {
            return None;
        }
        let remap = roots.get(first..first + count)?.iter().copied().collect::<Option<Vec<_>>>()?;
        let index = stages.len();
        let label = if index == 0 && block.pc != 0 { 0 } else { f.blocks.len() + index };
        let (parameter, scratch) = if let Some(arg) = program.reference_result(f, target, arguments) {
            (remap[arg].slot(), 0)
        } else {
            let (parameter, scratch, _) = project(
                &mut selections, program, f, analysis, label, target, destination, count << 16,
                None, Some((&remap, terminal_cold(f))), &mut remaining,
            )?;
            (parameter, scratch)
        };
        // Each earlier instruction can own at most one virtual copy,
        // including results kept alive across another selector. Only
        // one callee's argument window and scratch are live at a time.
        copies = copies.max(block.pc + count - 1 + scratch);
        let result = Root::Returned(index);
        writeln!(selections, "  {} = and i32 {parameter}, 255", result.slot()).unwrap();
        roots[destination] = Some(result);

        // Sequences scan all physical roots, even for a smaller logical
        // call. For one call trim unused scalar inputs to fit the callee.
        let mut base = 0;
        let mut end = f.arity;
        if !chain && end > program.functions[target].registers {
            let needed = |id| !f.storage_free(id) || remap.contains(&Root::Argument(id));
            base = (0..end).find(|&id| needed(id))?;
            end = (base..end).rfind(|&id| needed(id))? + 1;
            if end - base > program.functions[target].registers { return None; }
        }
        // A CALL at entry may have no virtual copies at all. If its
        // scan includes unrelated charged roots, still request a retry
        // on quota failure instead of trapping on the wider estimate.
        if end - base > count { copies = copies.max(1); }
        let mut window = f.storage_window(base | ((end - base) << 16));
        if chain { window |= aot::FORWARD_CHAIN; }
        let operand = if base == 0 {
            parameter
        } else {
            // The index is in [base, end). Subtraction cannot borrow
            // from the packed charge or return PC.
            writeln!(selections, "  %terminal_operand = sub i32 {parameter}, {base}").unwrap();
            "%terminal_operand".to_owned()
        };
        stages.push(Stage { pc: block.pc, target, window, operand });
    }

    let mut continuation = Continuation {
        caller: None, f, analysis, last: Root::Returned(stages.len() - 1), branches: 0, ir: String::new(),
    };
    let exit = continuation.arm(roots, last + 1, last + 1)?;
    match body.map(|(body, _)| body.returned) {
        None | Some(Returned::Managed) => {}
        // Only the read has a result that the body can deliver.
        Some(Returned::Scalar(kind)) if exit.read.is_some_and(|read| {
            super::verified_kind(f, read.result) == Some(kind)
                && read.field.is_none_or(|field| u32::from(field) == kind.tag())
        }) => {}
        Some(_) => return None,
    }
    copies += exit.copies;
    if copies > u8::MAX as usize { return None; }
    *budget = remaining;
    out.push_str(&selections);
    let cold = terminal_cold(f);
    for (index, stage) in stages.iter().enumerate() {
        stage.emit(out, index, copies, cold);
    }
    out.push_str(&continuation.ir);
    exit.emit(out, body);
    writeln!(out, "{cold}:\n  ; silicts-pc 0\n  store i32 0, ptr %position_pc, !alias.scope !2").unwrap();
    Some(())
}
