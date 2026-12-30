// SilicTS calls without a frame. Project license not selected.
//! A small function often works on numbers, Booleans and captured scalar
//! variables alone. Nothing can observe its registers, and only three things
//! can stop it: the depth limit, a stop request and the same in a function
//! that it calls. Such a function gets a native form that never touches the
//! frame arena. Its scalars arrive as native arguments, and a captured
//! variable arrives as the address of its cell, which a frame of a caller
//! owns for the whole call. This also makes a recursive function cheap.
//!
//! The form keeps the charges, the depth limit with its position, and the
//! check for a stop request at the entry. It has no loop, so it runs at most
//! `MAX_CHECKPOINT_INSTRUCTIONS` instructions of its own between two checks.
use super::{arithmetic, calls, cells, emit_kernel_call, emit_scalar, nonzero_constants, pure, rep_kind, verified_kind,
    Function, Kernel, Kind, Operation};
use crate::{ir::Program, values::{reads, successors, writes}};
use std::fmt::Write;
use uvm_runtime::{aot::MAX_CHECKPOINT_INSTRUCTIONS, kernel::layout::Layout10, MAX_CALL_DEPTH};

/// How one parameter arrives.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Parameter {
    /// A native value. If the package has no proof of its kind, only a caller
    /// that holds the kind in a native local can use this form.
    Scalar { kind: Kind, proven: bool },
    /// The address of a captured variable of this kind.
    Variable(Kind),
    /// Nothing reads it.
    Unused,
}

#[derive(Clone, Debug)]
pub(crate) struct Bare {
    pub(super) parameters: Vec<Parameter>,
    /// The kind of each register that holds a native value.
    kinds: Vec<Kind>,
    /// The kind of the variable whose address a register holds.
    variables: Vec<Option<Kind>>,
    /// The registers that the ends deliver. None if every end delivers
    /// undefined.
    ends: Option<Vec<usize>>,
    /// The kind of these registers.
    pub(super) result: Option<Kind>,
    live: Vec<bool>,
}

/// What an instruction does here. Everything else needs a frame.
enum Step {
    Nothing,
    Scalar,
    /// Copy the address of a variable.
    Address,
    Variable,
    Kernel,
    Call,
}

fn passes(kind: Kind) -> bool { matches!(kind, Kind::Number | Kind::Bool | Kind::Primitive(_)) }

/// A parameter without a proof that each reader checks for the same kind.
fn checked(f: &Function, parameter: usize) -> Option<Kind> {
    let mut same = vec![parameter];
    let mut found = None;
    let mut next = 0;
    while let Some(&register) = same.get(next) {
        next += 1;
        for block in &f.blocks {
            match block.operation {
                Operation::Value { opcode: 70, b, c, .. } if b == register => {
                    let kind = rep_kind(c);
                    if !passes(kind) || found.is_some_and(|other| other != kind) { return None; }
                    found = Some(kind);
                }
                Operation::Value { opcode: 3, a, b, .. } if b == register && verified_kind(f, a).is_none() && !same.contains(&a) => same.push(a),
                _ => {}
            }
        }
    }
    found
}

impl Bare {
    fn prove(program: &Program, f: &Function) -> Option<Self> {
        if f.is_async || f.is_generator || f.rest_index.is_some() || !f.suspensions.is_empty()
            || f.verified_tags.len() != f.registers || f.registers > 255 || f.blocks.len() > MAX_CHECKPOINT_INSTRUCTIONS as usize
        {
            return None;
        }
        let mut live = vec![false; f.blocks.len()];
        let mut work = vec![0];
        while let Some(pc) = work.pop() {
            if pc >= live.len() { return None; }
            if std::mem::replace(&mut live[pc], true) { continue; }
            if f.blocks[pc].catch.is_some() { return None; }
            let mut forward = true;
            successors(f, pc, |next| { forward &= next > pc; work.push(next); });
            if !forward { return None; }
        }
        let mut written = vec![false; f.registers];
        let mut read = vec![false; f.registers];
        for block in f.blocks.iter().filter(|block| live[block.pc]) {
            // A check in place keeps the value.
            if !matches!(block.operation, Operation::Value { opcode: 70, a, b, .. } if a == b) {
                for r in writes(block.operation).into_iter().flatten() { written[r] = true; }
            }
            reads(block.operation, |r| read[r] = true);
        }
        let mut kinds: Vec<_> = (0..f.registers).map(|r| verified_kind(f, r).filter(|&kind| passes(kind)).unwrap_or(Kind::Dynamic)).collect();
        let variables: Vec<_> = (0..f.registers).map(|r| cells::closed(f, r)).collect();
        let parameters = (0..f.arity).map(|r| {
            if kinds[r].native() { return Some(Parameter::Scalar { kind: kinds[r], proven: true }); }
            if let Some(kind) = variables[r] { return Some(Parameter::Variable(kind)); }
            if !read[r] { return Some(Parameter::Unused); }
            kinds[r] = checked(f, r).filter(|_| !written[r])?;
            Some(Parameter::Scalar { kind: kinds[r], proven: false })
        }).collect::<Option<Vec<_>>>()?;
        // A copy of such a parameter has its kind.
        for block in f.blocks.iter().filter(|block| live[block.pc]) {
            let Operation::Value { opcode: 3, a, b, .. } = block.operation else { continue };
            if kinds[a] == Kind::Dynamic && variables[a].is_none() && kinds[b].native()
                && f.blocks.iter().filter(|other| live[other.pc] && writes(other.operation).contains(&Some(a))).count() == 1
            {
                kinds[a] = kinds[b];
            }
        }
        let ends = f.blocks.iter().filter(|block| live[block.pc]).filter_map(|block| match block.operation {
            Operation::Return { register } => Some(register),
            _ => None,
        }).collect();
        let ends = if calls::returned(program, f).0 == calls::Returned::Nothing { None } else { Some(ends) };
        Some(Self { parameters, kinds, variables, ends, result: None, live })
    }

    /// The register that a call writes, if only calls write it.
    fn received(&self, f: &Function, call: usize) -> Option<usize> {
        let Operation::Call { destination, .. } = f.blocks[call].operation else { return None };
        let only = destination >= f.arity && f.blocks.iter().filter(|block| self.live[block.pc]).all(|block|
            !writes(block.operation).contains(&Some(destination))
                || matches!(block.operation, Operation::Call { .. }) && !f.bindings.discards(block.pc));
        (only && self.kinds[destination] == Kind::Dynamic && self.variables[destination].is_none()).then_some(destination)
    }

    /// Whether every end delivers a value of the kind in `result`.
    fn agrees(&self) -> bool {
        self.ends.as_ref().is_none_or(|ends| self.result.is_some_and(|kind| ends.iter().all(|&r| self.kinds[r] == kind)))
    }

    /// Whether a call from this form can hand its arguments to the callee and
    /// take the result.
    fn enters(&self, f: &Function, pc: usize, callee: &Self) -> bool {
        let Operation::Call { destination, arguments, .. } = f.blocks[pc].operation else { return false };
        let (first, count) = (arguments & 0xffff, arguments >> 16);
        count == callee.parameters.len()
            && callee.parameters.iter().enumerate().all(|(i, parameter)| match *parameter {
                Parameter::Scalar { kind, .. } => self.kinds[first + i] == kind,
                Parameter::Variable(kind) => self.variables[first + i] == Some(kind),
                Parameter::Unused => true,
            })
            && (f.bindings.discards(pc) || callee.result.map_or(!self.kinds[destination].native(), |kind| self.kinds[destination] == kind))
    }

    fn step(&self, program: &Program, f: &Function, pc: usize, nonzero: &[bool], kernels: &[Option<Kernel>], bodies: &[Option<Self>]) -> Option<Step> {
        let operation = f.blocks[pc].operation;
        Some(match operation {
            Operation::Return { .. } | Operation::Jump { .. } | Operation::Poll | Operation::ProvenUnwrap => Step::Nothing,
            Operation::Branch { register, .. } if self.kinds[register] == Kind::Bool => Step::Nothing,
            Operation::Call { target, destination, arguments } => {
                if let Some(kernel) = kernels.get(target)?.as_ref().filter(|kernel| kernel.depth == 1) {
                    // A failed argument proof also returns Dynamic. Two unknown
                    // kinds cannot justify native loads and a native result.
                    if !f.bindings.discards(pc) && self.kinds[destination].native()
                        && kernel.call_kind(arguments, &self.kinds) == self.kinds[destination]
                    {
                        return Some(Step::Kernel);
                    }
                }
                let callee = bodies.get(target)?.as_ref()?;
                if !self.enters(f, pc, callee) { return None; }
                Step::Call
            }
            // Only an end that delivers nothing can still read it.
            Operation::Value { opcode: 0, a, b, .. } if !self.kinds[a].native()
                && matches!(program.constants.get(b), Some(uvm_runtime::aot::Constant::Undefined)) => Step::Nothing,
            Operation::Value { opcode: 3, a, b, .. } if self.variables[b].is_some() && self.variables[a] == self.variables[b] => Step::Address,
            Operation::Value { opcode: 70, a, b, c } if self.kinds[b] == rep_kind(c) && self.kinds[b].native()
                && (a == b || self.kinds[a] == self.kinds[b]) => if a == b { Step::Nothing } else { Step::Scalar },
            Operation::Value { opcode: 38 | 39, .. } if cells::direct(f, operation, &self.kinds) => Step::Variable,
            Operation::Value { opcode: 0 | 3..=13 | 55 | 60, .. } | Operation::KnownTagTest { .. }
                if pure(operation, &self.kinds, program, nonzero) => Step::Scalar,
            _ => return None,
        })
    }

    fn holds(&self, program: &Program, f: &Function, kernels: &[Option<Kernel>], bodies: &[Option<Self>]) -> bool {
        let nonzero = nonzero_constants(program, f);
        let mut work = f.blocks.len();
        for block in f.blocks.iter().filter(|block| self.live[block.pc]) {
            match self.step(program, f, block.pc, &nonzero, kernels, bodies) {
                None => return false,
                Some(Step::Kernel) => if let Operation::Call { target, .. } = block.operation {
                    work += kernels[target].as_ref().map_or(0, |kernel| kernel.instructions);
                },
                Some(_) => {}
            }
            let mut known = true;
            let nothing = matches!(block.operation, Operation::Return { .. }) && self.result.is_none();
            let call = matches!(block.operation, Operation::Call { .. });
            if !nothing && !call { reads(block.operation, |r| known &= self.kinds[r].native() || self.variables[r].is_some()); }
            if !known { return false; }
        }
        work <= MAX_CHECKPOINT_INSTRUCTIONS as usize
    }
}

/// The kind that each function delivers. `return walk(n - 1)` shows none,
/// because its value comes from the end of another call. The last call of such
/// a chain ends at a value with a known kind. So the kind of one end is the
/// kind of all results, if all other ends then have it as well.
fn results(program: &Program, bodies: &mut [Option<Bare>]) {
    loop {
        let mut changed = false;
        for (id, f) in program.functions.iter().enumerate() {
            for block in &f.blocks {
                let Operation::Call { target, .. } = block.operation else { continue };
                let Some(kind) = bodies[target].as_ref().and_then(|callee| callee.result) else { continue };
                let Some(body) = bodies[id].as_mut().filter(|body| body.live[block.pc]) else { continue };
                if let Some(register) = body.received(f, block.pc) {
                    body.kinds[register] = kind;
                    changed = true;
                }
            }
            let Some(body) = bodies[id].as_mut().filter(|body| body.result.is_none()) else { continue };
            body.result = body.ends.iter().flatten().map(|&r| body.kinds[r]).find(|kind| kind.native());
            changed |= body.result.is_some();
        }
        if !changed { break; }
    }
    for body in bodies { if body.as_ref().is_some_and(|body| !body.agrees()) { *body = None; } }
}

/// The functions that can run without a frame and that some code enters.
pub(crate) fn plan(program: &Program, kernels: &[Option<Kernel>]) -> Vec<Option<Bare>> {
    let mut bodies: Vec<_> = program.functions.iter().map(|f| Bare::prove(program, f)).collect();
    results(program, &mut bodies);
    // A call of a function that needs a frame needs one itself.
    loop {
        let failed: Vec<_> = program.functions.iter().enumerate().filter(|&(id, f)|
            bodies[id].as_ref().is_some_and(|body| !body.holds(program, f, kernels, &bodies))).map(|(id, _)| id).collect();
        if failed.is_empty() { break; }
        for id in failed { bodies[id] = None; }
    }
    // A kernel is cheaper still. Its other form serves only a call that has
    // to count the depth.
    let mut entered = vec![false; bodies.len()];
    let mut work: Vec<_> = program.functions.iter().flat_map(|f| &f.blocks).filter_map(|block| match block.operation {
        Operation::Call { target, .. } if kernels[target].is_none() => Some(target),
        _ => None,
    }).collect();
    while let Some(id) = work.pop() {
        let Some(body) = bodies[id].as_ref().filter(|_| !entered[id]) else { continue };
        entered[id] = true;
        let f = &program.functions[id];
        for block in f.blocks.iter().filter(|block| body.live[block.pc]) {
            let Operation::Call { target, .. } = block.operation else { continue };
            if !matches!(body.step(program, f, block.pc, &[], kernels, &bodies), Some(Step::Kernel)) { work.push(target); }
        }
    }
    for (body, entered) in bodies.iter_mut().zip(entered) { if !entered { *body = None; } }
    bodies
}

/// The type that a body returns: its status and its value.
fn returned(result: Option<Kind>) -> String {
    result.map_or_else(|| "i32".to_owned(), |kind| format!("{{ i32, {} }}", kind.llvm()))
}

/// Return a status other than success. The value has no meaning then.
fn fail(out: &mut String, result: Option<Kind>, status: &str, name: &str) {
    if result.is_none() {
        writeln!(out, "  ret i32 %{status}").unwrap();
    } else {
        let ty = returned(result);
        writeln!(out, "  %{name} = insertvalue {ty} poison, i32 %{status}, 0\n  ret {ty} %{name}").unwrap();
    }
}

/// Hand all charges to the runtime.
fn account(out: &mut String, name: &str) {
    writeln!(out, "  %{name} = load i32, ptr %pending\n  call void @uvm_aot_account(ptr %ctx, i32 %{name})").unwrap();
}

/// A call, up to the test of its status. The value is in `%bare_value_{pc}`.
fn call(out: &mut String, pc: usize, target: usize, callee: &Bare, control: &str, depth: &str, arguments: &[String]) {
    let ty = returned(callee.result);
    let status = if callee.result.is_some() { format!("bare_call_{pc}") } else { format!("callee_result_{pc}") };
    writeln!(out, "  %{status} = call {ty} @uvm_aot_fn_{target}_bare(ptr %ctx, ptr {control}, i32 {depth}{})",
        arguments.iter().map(|argument| format!(", {argument}")).collect::<String>()).unwrap();
    if let Some(kind) = callee.result {
        writeln!(out, "  %callee_result_{pc} = extractvalue {ty} %{status}, 0\n  %bare_value_{pc} = extractvalue {ty} %{status}, 1").unwrap();
        debug_assert!(kind.native());
    }
    writeln!(out, "  %callee_ok_{pc} = icmp eq i32 %callee_result_{pc}, 0").unwrap();
}

pub(crate) fn declare(out: &mut String) { out.push_str("declare i32 @uvm_aot_attend(ptr, i32, i32, i32)\n"); }

pub(crate) fn emit(out: &mut String, program: &Program, kernels: &[Option<Kernel>], bodies: &[Option<Bare>], layout: Layout10) {
    for (id, body) in bodies.iter().enumerate() {
        if let Some(body) = body { body.emit(out, program, id, kernels, bodies, layout); }
    }
}

impl Bare {
    fn emit(&self, out: &mut String, program: &Program, id: usize, kernels: &[Option<Kernel>], bodies: &[Option<Self>], layout: Layout10) {
        let f = &program.functions[id];
        let ty = returned(self.result);
        write!(out, "\n; A call of this form opens no frame.\ndefine internal {ty} @uvm_aot_fn_{id}_bare(ptr %ctx, ptr %control, i32 %depth").unwrap();
        for (r, parameter) in self.parameters.iter().enumerate() {
            match parameter {
                Parameter::Scalar { kind, .. } => write!(out, ", {} %input_{r}", kind.llvm()).unwrap(),
                Parameter::Variable(_) => write!(out, ", ptr %input_{r}").unwrap(),
                Parameter::Unused => {}
            }
        }
        out.push_str(") {\nentry:\n  %pending = alloca i32\n  store i32 0, ptr %pending\n");
        for (r, kind) in self.kinds.iter().enumerate() {
            if kind.native() { writeln!(out, "  %r{r} = alloca {}\n  %dirty_{r} = alloca i1", kind.llvm()).unwrap(); }
            if self.variables[r].is_some() { writeln!(out, "  %variable_of_{r} = alloca ptr").unwrap(); }
        }
        for (r, parameter) in self.parameters.iter().enumerate() {
            match parameter {
                Parameter::Scalar { kind, .. } => writeln!(out, "  store {} %input_{r}, ptr %r{r}", kind.llvm()).unwrap(),
                Parameter::Variable(_) => writeln!(out, "  store ptr %input_{r}, ptr %variable_of_{r}").unwrap(),
                Parameter::Unused => {}
            }
        }
        writeln!(out, "  %requested = load atomic i32, ptr %control monotonic, align 4
  %attention = icmp ne i32 %requested, 0
  br i1 %attention, label %attend, label %flow0, !prof !4
attend:
  %attended = call i32 @uvm_aot_attend(ptr %ctx, i32 {id}, i32 0, i32 0)
  %resumed = icmp eq i32 %attended, 0
  br i1 %resumed, label %flow0, label %stopped
stopped:").unwrap();
        fail(out, self.result, "attended", "stop");
        let nonzero = nonzero_constants(program, f);
        let arithmetic = arithmetic::plan(program, f);
        let mut starts = vec![false; f.blocks.len() + 1];
        starts[0] = true;
        for block in f.blocks.iter().filter(|block| self.live[block.pc]) {
            match block.operation {
                Operation::Branch { when_false, .. } => { starts[when_false] = true; starts[block.pc + 1] = true; }
                Operation::Jump { target } => starts[target] = true,
                _ => {}
            }
        }
        let (mut first, mut count) = (0, 0);
        for block in f.blocks.iter().filter(|block| self.live[block.pc]) {
            let (pc, next) = (block.pc, block.pc + 1);
            if starts[pc] {
                writeln!(out, "flow{pc}:").unwrap();
                (first, count) = (pc, 0);
            }
            count += 1;
            let charge = |out: &mut String, count: usize| writeln!(out,
                "  %old_count_{pc} = load i32, ptr %pending\n  %new_count_{pc} = add i32 %old_count_{pc}, {count}\n  store i32 %new_count_{pc}, ptr %pending").unwrap();
            match self.step(program, f, pc, &nonzero, kernels, bodies).expect("a proven body") {
                Step::Nothing => {}
                Step::Scalar => emit_scalar(out, super::discharged(block.operation), &self.kinds, program, pc, None, &f.blocks[first..pc], arithmetic[pc]),
                Step::Address => if let Operation::Value { a, b, .. } = block.operation {
                    writeln!(out, "  ; silicts-pc {pc}\n  %address_{pc} = load ptr, ptr %variable_of_{b}\n  store ptr %address_{pc}, ptr %variable_of_{a}").unwrap();
                },
                Step::Variable => {
                    let register = cells::cell(block.operation).expect("a captured variable");
                    writeln!(out, "  ; silicts-pc {pc}\n  %address_{pc} = load ptr, ptr %variable_of_{register}").unwrap();
                    cells::access(out, f, block.operation, &self.kinds, pc, &format!("%address_{pc}"), layout);
                }
                step @ (Step::Kernel | Step::Call) => {
                    let Operation::Call { target, destination, arguments } = block.operation else { unreachable!() };
                    // Settle the charges first, so that a failed call has them.
                    charge(out, count);
                    count = 0;
                    writeln!(out, "  ; silicts-pc {pc}\n  %fits_{pc} = icmp ult i32 %depth, {MAX_CALL_DEPTH}\n  br i1 %fits_{pc}, label %call_{pc}, label %deep_{pc}, !prof !3\ndeep_{pc}:").unwrap();
                    account(out, &format!("deep_count_{pc}"));
                    writeln!(out, "  %deep_status_{pc} = call i32 @uvm_aot_attend(ptr %ctx, i32 {id}, i32 {pc}, i32 1) cold").unwrap();
                    fail(out, self.result, &format!("deep_status_{pc}"), &format!("deep_end_{pc}"));
                    writeln!(out, "call_{pc}:").unwrap();
                    if matches!(step, Step::Kernel) {
                        let kernel = kernels[target].as_ref().expect("a kernel");
                        emit_kernel_call(out, pc, target, destination, arguments, &self.kinds, kernel);
                        if !kernel.branching { count += kernel.instructions; }
                    } else {
                        let callee = bodies[target].as_ref().expect("a proven body");
                        let base = arguments & 0xffff;
                        let values: Vec<_> = callee.parameters.iter().enumerate().filter_map(|(i, parameter)| {
                            let (name, register) = (format!("%argument_{pc}_{i}"), base + i);
                            match parameter {
                                Parameter::Scalar { kind, .. } => {
                                    writeln!(out, "  {name} = load {}, ptr %r{register}", kind.llvm()).unwrap();
                                    Some(format!("{} {name}", kind.llvm()))
                                }
                                Parameter::Variable(_) => {
                                    writeln!(out, "  {name} = load ptr, ptr %variable_of_{register}").unwrap();
                                    Some(format!("ptr {name}"))
                                }
                                Parameter::Unused => None,
                            }
                        }).collect();
                        writeln!(out, "  %deeper_{pc} = add i32 %depth, 1").unwrap();
                        call(out, pc, target, callee, "%control", &format!("%deeper_{pc}"), &values);
                        writeln!(out, "  br i1 %callee_ok_{pc}, label %called_{pc}, label %failed_{pc}, !prof !3\nfailed_{pc}:").unwrap();
                        account(out, &format!("failed_count_{pc}"));
                        fail(out, self.result, &format!("callee_result_{pc}"), &format!("failed_end_{pc}"));
                        writeln!(out, "called_{pc}:").unwrap();
                        if let Some(kind) = callee.result.filter(|_| !f.bindings.discards(pc)) {
                            writeln!(out, "  store {} %bare_value_{pc}, ptr %r{destination}", kind.llvm()).unwrap();
                        }
                    }
                }
            }
            let ends = matches!(block.operation, Operation::Jump { .. } | Operation::Branch { .. } | Operation::Return { .. });
            if !ends && !starts[next] { continue; }
            // A block that ends with a call has a second charge.
            writeln!(out, "  ; silicts-pc {pc}\n  %block_count_{pc} = load i32, ptr %pending\n  %block_sum_{pc} = add i32 %block_count_{pc}, {count}\n  store i32 %block_sum_{pc}, ptr %pending").unwrap();
            match block.operation {
                Operation::Jump { target } => writeln!(out, "  br label %flow{target}").unwrap(),
                Operation::Branch { register, when_false } => writeln!(out,
                    "  %take_{pc} = load i1, ptr %r{register}\n  br i1 %take_{pc}, label %flow{next}, label %flow{when_false}").unwrap(),
                Operation::Return { register } => {
                    account(out, &format!("charged_{pc}"));
                    match self.result {
                        None => out.push_str("  ret i32 0\n"),
                        Some(kind) => writeln!(out, "  %value_{pc} = load {}, ptr %r{register}
  %returned_{pc} = insertvalue {ty} {{ i32 0, {} poison }}, {} %value_{pc}, 1
  ret {ty} %returned_{pc}", kind.llvm(), kind.llvm(), kind.llvm()).unwrap(),
                    }
                }
                _ => writeln!(out, "  br label %flow{next}").unwrap(),
            }
        }
        out.push_str("}\n");
    }

    /// What a caller gets.
    pub(super) fn delivered(&self) -> calls::Returned { self.result.map_or(calls::Returned::Nothing, calls::Returned::Scalar) }

    /// Whether the framed code at `pc` can enter this form.
    pub(super) fn accepts(&self, kinds: &[Kind], first: usize) -> bool {
        self.parameters.iter().enumerate().all(|(i, parameter)|
            !matches!(parameter, Parameter::Scalar { kind, proven: false } if kinds[first + i] != *kind))
    }

    /// The registers of an argument window that hold its scalars.
    pub(super) fn scalars(&self, first: usize) -> impl Iterator<Item = (usize, Kind)> + '_ {
        self.parameters.iter().enumerate().filter_map(move |(i, parameter)| match *parameter {
            Parameter::Scalar { kind, .. } => Some((first + i, kind)),
            _ => None,
        })
    }

    /// The call from a function with a frame, up to the test of its status.
    pub(super) fn enter(&self, out: &mut String, pc: usize, target: usize, first: usize, mut scalar: impl FnMut(&mut String, usize, Kind, &str) -> String, layout: Layout10) {
        let values: Vec<_> = self.parameters.iter().enumerate().filter_map(|(i, parameter)| {
            let (register, name) = (first + i, format!("argument_{pc}_{i}"));
            match *parameter {
                Parameter::Scalar { kind, .. } => Some(format!("{} {}", kind.llvm(), scalar(out, register, kind, &name))),
                Parameter::Variable(_) => Some(format!("ptr {}", cells::handle(out, &name, register, layout))),
                Parameter::Unused => None,
            }
        }).collect();
        call(out, pc, target, self, "%bare_control", "%bare_depth", &values);
    }
}

/// What a function with a frame needs for such calls.
pub(super) fn entry(out: &mut String) {
    out.push_str("  %bare_control_at = getelementptr inbounds %uvm_invocation, ptr %position, i32 0, i32 4\n  %bare_control = load ptr, ptr %bare_control_at\n  %bare_depth = add i32 %call_depth, 1\n");
}

#[cfg(test)]
mod tests {
    use super::super::tests::guard_program;
    use super::*;
    use crate::ir::CatchTarget;
    use uvm_runtime::{aot::Constant, kernel::layout::abi10};
    use Operation::{Branch, Call, Jump, Return, Value as V};

    const I32: Option<u8> = Some(11);
    const BOOL: Option<u8> = Some(2);
    const NOTHING: Option<u8> = Some(5);

    fn value(opcode: u8, a: usize, b: usize, c: usize) -> Operation { V { opcode, a, b, c } }

    /// `calls++; return on ? walk(n) : n`, with the variable, n and on as
    /// parameters, and a function with a frame that calls it.
    fn program() -> Program {
        let mut p = guard_program(vec![
            value(38, 3, 0, 0), value(39, 0, 1, 0), Branch { register: 2, when_false: 7 },
            value(3, 4, 0, 0), value(3, 5, 1, 0), value(3, 6, 2, 0),
            Call { target: 0, destination: 1, arguments: 3 << 16 | 4 },
            Return { register: 1 },
        ], 7, 3);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.constants.push(Constant::Primitive { kind: 6, bits: 7 });
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.verified_tags = vec![None, I32, BOOL, I32, None, I32, BOOL];
        f.bindings.cell_tags = vec![I32, None, None, None, I32, None, None];
        let mut caller = f.clone();
        caller.blocks = f.blocks[3..].to_vec();
        for (pc, block) in caller.blocks.iter_mut().enumerate() { block.pc = pc; }
        caller.blocks[1].operation = value(3, 5, 3, 0);
        caller.arity = 0;
        caller.captures = 0;
        p.functions.push(caller);
        p
    }

    fn planned(edit: impl FnOnce(&mut Program)) -> Option<Bare> {
        let mut p = program();
        edit(&mut p);
        let kernels = super::super::kernels(&p);
        plan(&p, &kernels).swap_remove(0)
    }

    #[test]
    fn a_recursive_function_on_scalars_needs_no_frame() {
        let body = planned(|_| {}).expect("a body without a frame");
        assert_eq!(body.parameters, [Parameter::Variable(Kind::Primitive(6)),
            Parameter::Scalar { kind: Kind::Primitive(6), proven: true }, Parameter::Scalar { kind: Kind::Bool, proven: true }]);
        assert_eq!(body.result, Some(Kind::Primitive(6)));
        let (p, mut ir) = (program(), String::new());
        let kernels = super::super::kernels(&p);
        emit(&mut ir, &p, &kernels, &plan(&p, &kernels), abi10(4, 0));
        assert!(ir.contains("define internal { i32, i32 } @uvm_aot_fn_0_bare(ptr %ctx, ptr %control, i32 %depth, ptr %input_0, i32 %input_1, i1 %input_2) {"), "{ir}");
        // The position and the charges of a call at the limit, and those of a failed one.
        assert!(ir.contains("icmp ult i32 %depth, 32") && ir.contains("call i32 @uvm_aot_attend(ptr %ctx, i32 0, i32 6, i32 1)"));
        assert_eq!(ir.matches("call void @uvm_aot_account(").count(), 3);
        let helpers: std::collections::BTreeSet<_> = ir.split("@uvm_").skip(1).map(|rest| rest.split('(').next().unwrap()).collect();
        assert_eq!(helpers.into_iter().collect::<Vec<_>>(), ["aot_account", "aot_attend", "aot_fn_0_bare"]);
    }

    /// `calls++; if (on) return walk(n); return n`, whose first end delivers
    /// what the call gives.
    #[test]
    fn a_result_that_comes_from_a_call_has_the_kind_of_the_last_end() {
        fn split(p: &mut Program) {
            let f = &mut p.functions[0];
            f.blocks[6].operation = Call { target: 0, destination: 7, arguments: 3 << 16 | 4 };
            f.blocks[7].operation = Return { register: 7 };
            let end = f.blocks[7].clone();
            f.blocks.push(end);
            f.blocks[8].pc = 8;
            f.blocks[8].operation = Return { register: 1 };
            f.blocks[2].operation = Branch { register: 2, when_false: 8 };
            f.registers = 8;
            f.verified_tags.push(None);
            f.bindings.cell_tags.push(None);
        }
        let body = planned(split).expect("a body without a frame");
        assert_eq!((body.result, body.kinds[7]), (Some(Kind::Primitive(6)), Kind::Primitive(6)));
        // Something else also writes the register, no end shows a kind, or two
        // ends differ.
        assert!(planned(|p| { split(p); p.functions[0].blocks[1].operation = value(3, 7, 0, 0); }).is_none());
        assert!(planned(|p| { split(p); p.functions[0].blocks[8].operation = Return { register: 7 }; }).is_none());
        assert!(planned(|p| { split(p); p.functions[0].blocks[7].operation = Return { register: 2 }; }).is_none());
    }

    #[test]
    fn a_failed_kernel_argument_check_is_not_a_dynamic_result() {
        let mut p = program();
        let mut square = guard_program(vec![value(6, 1, 0, 0), Return { register: 1 }], 2, 1).functions.remove(0);
        square.verified_tags = vec![Some(1), Some(1)];
        p.functions.push(square);
        let f = &mut p.functions[0];
        f.registers += 1;
        f.verified_tags.push(None);
        f.bindings.cell_tags.push(None);
        // The argument is Boolean, the numeric kernel expects a number, and
        // the result register has no verified kind.
        f.blocks[6].operation = Call { target: 2, destination: 7, arguments: 1 << 16 | 2 };
        let kernels = super::super::kernels(&p);
        assert!(kernels[2].is_some());
        let f = &p.functions[0];
        let body = Bare::prove(&p, f).unwrap();
        assert_eq!(body.kinds[7], Kind::Dynamic);
        assert!(body.step(&p, f, 6, &[], &kernels, &[]).is_none());
    }

    #[test]
    fn an_effect_that_someone_can_observe_needs_a_frame() {
        let refuse: [(&str, fn(&mut Program)); 13] = [
            ("an async function", |p| p.functions[0].is_async = true),
            ("a generator", |p| p.functions[0].is_generator = true),
            ("a rest list", |p| p.functions[0].rest_index = Some(2)),
            ("a handler", |p| p.functions[0].blocks[6].catch = Some(CatchTarget { block: 7, register: 3 })),
            ("a loop", |p| p.functions[0].blocks[7].operation = Jump { target: 0 }),
            ("a thrown error", |p| p.functions[0].blocks[7].operation = Operation::Throw { register: 1 }),
            ("a result of a list", |p| p.functions[0].verified_tags[1] = None),
            ("an open variable", |p| p.functions[0].bindings.cell_tags[0] = None),
            ("a variable of another kind", |p| p.functions[0].bindings.cell_tags[4] = BOOL),
            ("an argument of another kind", |p| p.functions[0].verified_tags[5] = Some(14)),
            ("a list", |p| p.functions[0].blocks[1].operation = value(81, 1, 0, 1)),
            ("a division that can trap", |p| p.functions[0].blocks[1].operation = value(60, 1, 1, 6 | 4 << 8 | 1 << 16)),
            ("a callee with a frame", |p| {
                p.functions[0].blocks[6].operation = Call { target: 1, destination: 1, arguments: 0 };
                p.functions[1].blocks[1].operation = value(81, 5, 0, 1);
            }),
        ];
        for (name, edit) in refuse { assert!(planned(edit).is_none(), "{name}"); }
        // A caller that never names it leaves nothing to emit.
        assert!(planned(|p| {
            p.functions[1].blocks[3].operation = value(3, 1, 3, 0);
            p.functions[0].blocks[6].operation = value(3, 1, 3, 0);
        }).is_none());
    }

    #[test]
    fn only_a_caller_with_the_kind_in_a_local_enters_an_unproven_parameter() {
        let check = |p: &mut Program, tags: [usize; 2]| {
            let f = &mut p.functions[0];
            f.verified_tags[1] = None;
            f.verified_tags[5] = None;
            f.blocks[1].operation = value(70, 3, 1, tags[0]);
            f.blocks[7].operation = value(70, 3, 1, tags[1]);
            f.blocks.push(crate::ir::Block { pc: 8, ..f.blocks[6].clone() });
            f.blocks[8].operation = Return { register: 3 };
            f.blocks[5].operation = value(3, 6, 2, 0);
            f.blocks[4].operation = value(3, 5, 3, 0);
            f.verified_tags[5] = I32;
            f.blocks[6].operation = Call { target: 0, destination: 3, arguments: 3 << 16 | 4 };
        };
        let body = planned(|p| check(p, [11, 11])).expect("one kind");
        assert_eq!(body.parameters[1], Parameter::Scalar { kind: Kind::Primitive(6), proven: false });
        let mut kinds = vec![Kind::Dynamic; 7];
        assert!(!body.accepts(&kinds, 4));
        kinds[5] = Kind::Primitive(6);
        assert!(body.accepts(&kinds, 4));
        // Two checks for different kinds, and a parameter that changes.
        assert!(planned(|p| check(p, [11, 14])).is_none());
        assert!(planned(|p| { check(p, [11, 11]); p.functions[0].blocks[2].operation = value(3, 1, 3, 0); }).is_none());
    }

    #[test]
    fn an_end_without_a_value_returns_the_status_alone() {
        let mut p = program();
        let f = &mut p.functions[0];
        f.verified_tags.push(NOTHING);
        f.registers += 1;
        f.bindings.cell_tags.push(None);
        f.blocks[7].operation = value(0, 7, 1, 0);
        f.blocks.push(crate::ir::Block { pc: 8, ..f.blocks[6].clone() });
        f.blocks[8].operation = Return { register: 7 };
        let kernels = super::super::kernels(&p);
        let bodies = plan(&p, &kernels);
        // The recursive call would take a value that does not exist.
        assert!(bodies[0].is_none());
        p.functions[0].blocks[6].operation = Call { target: 0, destination: 7, arguments: 3 << 16 | 4 };
        let bodies = plan(&p, &kernels);
        assert_eq!(bodies[0].as_ref().map(|body| body.result), Some(None));
        let mut ir = String::new();
        emit(&mut ir, &p, &kernels, &bodies, abi10(4, 0));
        assert!(ir.contains("define internal i32 @uvm_aot_fn_0_bare(") && ir.contains("  ret i32 0\n") && !ir.contains("extractvalue"));
    }
}
