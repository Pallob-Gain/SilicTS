// SilicTS SSA forwarding of borrowed arguments. Project license not selected.
//!
//! Use only argument numbers in LLVM, never managed addresses or guessed
//! payload layouts. Each forward edge carries a complete alias environment
//! and an executed instruction count. Only a live join needs a phi.
use super::{Analysis, Function, Kind, NativeUses, Operation, Program};
use std::fmt::Write;
use uvm_runtime::aot;

/// A value always denotes ONE original argument on the selected path.
/// Track every possible origin as well, to prove branch operands Boolean.
#[derive(Clone, Default)]
struct Alias {
    origins: u32,
    value: String,
    predicate: Option<String>,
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
    remap: Option<&[usize]>,
    budget: &mut usize,
) -> Option<(String, bool, bool)> {
    let callee = &program.functions[target];
    let first = if remap.is_some() {
        0
    } else {
        arguments & 0xffff
    };
    let count = arguments >> 16;
    let size = callee.blocks.len();
    // This proof does not require a read-only callee prefix. Even a
    // reassigned parameter is just a new private alias. If we decline,
    // call_window independently proves whether a real frame can borrow.
    if program.abi_version != aot::TYPED_ABI_VERSION
        || !(1..=uvm_runtime::MAX_CALL_ARGUMENTS).contains(&count)
        || callee.arity != count
        || first + count > caller.registers
        || callee.registers < count
        || caller.verified_tags.is_empty()
        || callee.verified_tags.is_empty()
        || callee.is_async
        || callee.is_generator
        || callee.rest_index.is_some()
        || !callee.handlers.is_empty()
        || !callee.suspensions.is_empty()
        || !(2..=aot::FORWARD_LIMIT).contains(&size)
        || size > *budget
        || callee.blocks.iter().any(|b| b.catch.is_some())
    {
        return None;
    }

    // Only follow prefixes that can still return a borrowed value. Any
    // other outgoing path re-enters the original function *before* any
    // effects. Reading a verified Boolean here changes no machine state.
    let mut eligible = [false; aot::FORWARD_LIMIT];
    for (index, block) in callee.blocks.iter().enumerate().rev() {
        let next = || eligible.get(index + 1).copied().unwrap_or(false);
        eligible[index] = match block.operation {
            Operation::Return { .. } => true,
            Operation::Value { opcode: 3, .. } => next(),
            Operation::Jump { target } if target > index => *eligible.get(target)?,
            Operation::Branch { when_false, .. } if when_false > index + 1 => {
                next() || *eligible.get(when_false)?
            }
            Operation::Jump { .. } | Operation::Branch { .. } => return None,
            _ => false,
        };
    }
    if !eligible[0] {
        return None;
    }

    let live = NativeUses::all(callee)?;
    let mut initial = vec![Alias::default(); callee.registers];
    let mut booleans = 0u32;
    let mut may_charge = 0u32;
    let mut loaded = 0u32;
    let mut ir = String::new();
    for (param, slot) in initial[..count].iter_mut().enumerate() {
        let selected = match remap {
            Some(indices) => *indices.get(param)?,
            None => param,
        };
        let id = first + selected;
        let source = 1u32.checked_shl(selected as u32)?;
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
        let predicate = if super::refs::native_boolean(caller, analysis, native_uses, pc, id) {
            let name = format!("%alias_input_{pc}_{id}");
            if loaded & source == 0 {
                writeln!(ir, "  {name} = load i1, ptr %r{id}").unwrap();
                loaded |= source;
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
    writeln!(ir, "  br label %alias_{pc}_0").unwrap();
    for (index, block) in callee.blocks.iter().enumerate() {
        if index > 0 && incoming[index].is_empty() {
            continue;
        }
        let label = format!("alias_{pc}_{index}");
        writeln!(ir, "{label}:").unwrap();
        if !eligible[index] {
            cold_arm = true;
            writeln!(ir, "  br label %ref_cold_{pc}").unwrap();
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
                if cond.origins & !booleans != 0 || when_false <= index + 1 {
                    return None;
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
    let parameter = if copies == 0 {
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
    Some((parameter, copies != 0, cold_arm))
}

// One acyclic continuation can select either a live input or the result
// of a completed call. Keep a slot index, never a reference into the arena.
struct Arm {
    slot: usize,
    pc: usize,
    cost: usize,
    copies: usize,
}

fn copy_root(roots: &mut [Option<usize>], op: Operation) -> Option<()> {
    let Operation::Value { opcode: 3, a, b, c } = op else { return None };
    let root = (*roots.get(b)?)?;
    if c != 0 && a != b {
        roots[b] = None;
    }
    *roots.get_mut(a)? = Some(root);
    Some(())
}

fn result_arm(f: &Function, mut roots: Vec<Option<usize>>, mut pc: usize) -> Option<Arm> {
    let (mut cost, mut copies) = (0, 0);
    loop {
        cost += 1;
        match f.blocks.get(pc)?.operation {
            Operation::Return { register } => {
                return Some(Arm { slot: (*roots.get(register)?)?, pc, cost, copies });
            }
            Operation::Jump { target } if target > pc => pc = target,
            op => {
                copy_root(&mut roots, op)?;
                copies += 1;
                pc += 1;
            }
        }
    }
}

struct Join {
    predicate: usize,
    yes: Arm,
    no: Arm,
}

impl Join {
    fn emit(&self, out: &mut String) {
        let Self { predicate, yes, no } = self;
        writeln!(out, "  %joined_flag = load i1, ptr %r{predicate}").unwrap();
        for (name, left, right) in [
            ("slot", yes.slot, no.slot),
            ("pc", yes.pc, no.pc),
            ("cost", yes.cost, no.cost),
        ] {
            writeln!(out, "  %joined_{name} = select i1 %joined_flag, i32 {left}, i32 {right}").unwrap();
        }
        writeln!(out, "  store i32 %joined_pc, ptr %position_pc
  %joined_return = call i32 @uvm_aot_return_counted(ptr %ctx, i32 %joined_slot, i32 %joined_cost)
  ret i32 %joined_return").unwrap();
    }
}

// Include only a verified Boolean that is available at entry. The argument
// or the result can be copied on either edge, including after a join. Each
// complete path must lead to one live owner without a second effect.
fn joined_return(f: &Function, analysis: &Analysis, mut roots: Vec<Option<usize>>,
    call: usize, destination: usize) -> Option<Join> {
    roots[destination] = Some(destination);
    for block in &f.blocks[call + 1..] {
        if let Operation::Branch { register, when_false } = block.operation {
            let predicate = roots[register]?;
            if predicate >= f.arity || analysis.kinds[predicate] != Kind::Bool
                || super::verified_kind(f, predicate) != Some(Kind::Bool)
                || when_false <= block.pc + 1 {
                return None;
            }
            let mut yes = result_arm(f, roots.clone(), block.pc + 1)?;
            let mut no = result_arm(f, roots, when_false)?;
            for arm in [&mut yes, &mut no] {
                arm.cost += block.pc + 1;
                arm.copies += block.pc - call - 1;
            }
            return Some(Join { predicate, yes, no });
        }
        copy_root(&mut roots, block.operation)?;
    }
    None
}

/// Prove a terminal region of parameter aliases followed by a forwarding
/// call and a return through zero or more local aliases. No transient
/// owner escapes. Use the original window even for reordered, duplicated
/// or overwritten aliases. Every virtual copy still counts towards quota.
pub(super) fn terminal(
    out: &mut String,
    program: &Program,
    f: &Function,
    analysis: &Analysis,
    sites: &[Option<usize>],
    budget: &mut usize,
) -> Option<()> {
    if program.abi_version != aot::TYPED_ABI_VERSION
        || f.verified_tags.is_empty()
        || !(1..=uvm_runtime::MAX_CALL_ARGUMENTS).contains(&f.arity)
        || !(3..=aot::FORWARD_LIMIT).contains(&f.blocks.len())
        || f.is_async
        || f.is_generator
        || f.rest_index.is_some()
        || !f.handlers.is_empty()
        || !f.suspensions.is_empty()
        || !f.releases.is_empty()
        || f.blocks.iter().any(|b| b.catch.is_some())
        || sites.iter().skip(1).any(Option::is_some)
    {
        return None;
    }
    let last = f.blocks.len() - 1;
    let call = f.blocks[..last].iter().position(|block| matches!(block.operation, Operation::Call { .. }))?;
    // PC zero must start a separate copy prefix. A call there has its
    // own projection and retry labels.
    if call == 0 {
        return None;
    }
    let Operation::Call {
        target,
        destination,
        arguments,
    } = f.blocks[call].operation
    else {
        return None;
    };
    let first = arguments & 0xffff;
    let count = arguments >> 16;
    if destination < f.arity
        || analysis.kinds[destination].native()
        || !(1..=uvm_runtime::MAX_CALL_ARGUMENTS).contains(&count)
        || f.arity > program.functions[target].registers
    {
        return None;
    }
    let mut roots = vec![None; f.registers];
    for (index, value) in roots.get_mut(..f.arity)?.iter_mut().enumerate() {
        *value = Some(index);
    }
    for block in &f.blocks[..call] {
        copy_root(&mut roots, block.operation)?;
    }
    let remap = roots
        .get(first..first + count)?
        .iter()
        .copied()
        .collect::<Option<Vec<_>>>()?;
    let join = joined_return(f, analysis, roots, call, destination);
    let (register, tail) = if let Some(plan) = &join {
        (destination, plan.yes.copies.max(plan.no.copies))
    } else {
        if analysis.pure.iter().any(|&pure| pure) {
            return None;
        }
        let Operation::Return { register } = f.blocks[last].operation else {
            return None;
        };
        // A named local between the call and return is often two MOVEs.
        // Require one unbroken chain. Never skip a check or a second use.
        let mut result = destination;
        for block in &f.blocks[call + 1..last] {
            let Operation::Value { opcode: 3, a, b, .. } = block.operation else {
                return None;
            };
            if b != result || a < f.arity || analysis.kinds[a].native() {
                return None;
            }
            result = a;
        }
        if result != register {
            return None;
        }
        (register, last - call - 1)
    };
    let parameter = if let Some(arg) = program.reference_result(f, target, arguments) {
        remap[arg].to_string()
    } else {
        project(
            out,
            program,
            f,
            analysis,
            0,
            target,
            destination,
            arguments,
            None,
            Some(&remap),
            budget,
        )?
        .0
    };
    // Reserve the post-call copies too. The result is one of the input
    // roots, so each such copy costs at most one original window.
    let copies = call + count - 1 + tail;
    let window = f.storage_window((f.arity << 16) | (copies << aot::FORWARD_PREFIX_SHIFT));
    // Keep the normal prefix intact for
    // near-limit inputs, unprojected paths, depth failures and diagnostics.
    // This edge never duplicates an executed call.
    writeln!(out, "  store i32 {call}, ptr %position_pc
  %terminal_status = call i32 @uvm_aot_forward_ref(ptr %ctx, i32 {target}, i32 {register}, i32 {window}, i32 {parameter})
  %terminal_retry = icmp eq i32 %terminal_status, {}
  br i1 %terminal_retry, label %ref_cold_0, label %terminal_done
terminal_done:", aot::SCALAR_DECLINED).unwrap();
    if let Some(plan) = join {
        // The first MOVE can belong to a pure group. Account from entry
        // regardless of whether the first managed PC was already counted.
        writeln!(out, "  store i32 {}, ptr %pending", call + 1).unwrap();
        super::fast_status(out, "terminal_status", "terminal_status", "terminal_join");
        out.push_str("terminal_join:\n");
        plan.emit(out);
        writeln!(out, "ref_cold_0:\n  store i32 0, ptr %position_pc").unwrap();
        return Some(());
    }
    writeln!(out, "  %terminal_count = add i32 %counted_0, {call}
  store i32 %terminal_count, ptr %pending").unwrap();
    let next = format!("pc_{last}");
    super::fast_status(out, "terminal_status", "terminal_status",
        if tail == 0 { &next } else { "terminal_forwarded" });
    if tail != 0 {
        // A failed call never executed its continuation.
        writeln!(out, "terminal_forwarded:
  %terminal_total = add i32 %terminal_count, {tail}
  store i32 %terminal_total, ptr %pending
  br label %{next}").unwrap();
    }
    writeln!(out, "ref_cold_0:\n  store i32 0, ptr %position_pc").unwrap();
    Some(())
}
