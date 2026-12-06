// SilicTS native scalar analysis and LLVM lowering. Project license not selected.
// The native representation is private to generated code. Managed values cross
// the opaque runtime ABI only at effect boundaries; no Rust layout is exposed.
use crate::ir::{Function, Operation, Program};
use crate::primitive;
use crate::{check_status, operation_name, throw_status};
use std::collections::VecDeque;
use std::fmt::Write;
use uvm_runtime::aot::Constant;

const MAX_PENDING: usize = 256;
// Bound optional bridge expansion even for highly branching functions. A
// rejected specialization retains the fully supported strict native emitter.
const MAX_BRIDGE_SLOTS: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Bottom,
    Number,
    UInt32,
    Bool,
    Primitive(u8),
    Dynamic,
}

impl Kind {
    fn tag(self) -> u32 {
        match self {
            Self::Primitive(kind) => u32::from(kind),
            Self::Number => 11,
            Self::Bool => 12,
            _ => unreachable!(),
        }
    }
    fn join(self, other: Self) -> Self {
        if self == other || other == Self::Bottom {
            self
        } else if self == Self::Bottom {
            other
        } else {
            Self::Dynamic
        }
    }
    fn native(self) -> bool {
        matches!(
            self,
            Self::Number | Self::UInt32 | Self::Bool | Self::Primitive(_)
        )
    }
    fn numeric(self) -> bool {
        matches!(self, Self::Number | Self::UInt32)
    }
    fn llvm(self) -> &'static str {
        match self {
            Self::Number => "double",
            Self::UInt32 => "i32",
            Self::Bool => "i1",
            Self::Primitive(kind) => primitive::llvm(kind),
            _ => unreachable!(),
        }
    }
}

/// A guardable, nontrapping scalar leaf derived only from verified operations.
/// Its native body cannot observe frame allocation, receiver, or callback state.
#[derive(Clone)]
pub(crate) struct Kernel {
    kinds: Vec<Kind>,
    parameters: Vec<Kind>,
    result: Kind,
    pub(crate) instructions: usize,
    pub(crate) return_pc: usize,
    pub(crate) depth: usize,
}

impl Kernel {
    pub(crate) fn parameter_tags(&self) -> Vec<u32> {
        self.parameters.iter().map(|kind| kind.tag()).collect()
    }
    pub(crate) fn result_tag(&self) -> u32 {
        self.result.tag()
    }
    fn call_kind(&self, arguments: usize, kinds: &[Kind]) -> Kind {
        let first = arguments & 0xffff;
        let count = arguments >> 16;
        if count != self.parameters.len() {
            return Kind::Dynamic;
        }
        let mut bottom = false;
        for (&actual, &expected) in kinds[first..first + count].iter().zip(&self.parameters) {
            if actual == Kind::Bottom {
                bottom = true;
            } else if actual != expected && !(actual == Kind::UInt32 && expected == Kind::Number) {
                return Kind::Dynamic;
            }
        }
        if bottom {
            Kind::Bottom
        } else {
            self.result
        }
    }
}

pub(crate) fn kernels(program: &Program) -> Vec<Option<Kernel>> {
    // Bounded bottom-up proof: recursive components never acquire a seed and
    // cannot specialize. Every accepted call reaches a previously proven DAG.
    let mut result = vec![None; program.functions.len()];
    for _ in 0..uvm_runtime::aot::MAX_SCALAR_KERNEL_DEPTH {
        let mut changed = false;
        for id in 0..program.functions.len() {
            if result[id].is_none() {
                if let Some(kernel) = prove_kernel(program, id, &result) {
                    result[id] = Some(kernel);
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    result
}
fn prove_kernel(program: &Program, id: usize, kernels: &[Option<Kernel>]) -> Option<Kernel> {
    let function = &program.functions[id];
    if function.is_async
        || function.is_generator
        || function.captures != 0
        || function.receives_this
        || function.rest_index.is_some()
        || function.blocks.iter().any(|block| block.catch.is_some())
    {
        return None;
    }
    let last = function
        .blocks
        .iter()
        .position(|block| matches!(block.operation, Operation::Return { .. }))?;
    if last + 1 > uvm_runtime::aot::MAX_SCALAR_KERNEL_INSTRUCTIONS {
        return None;
    }
    let mut prefix = function.clone();
    prefix.blocks.truncate(last + 1);
    let kinds = infer(program, &prefix, true, kernels, &[]);
    let parameters = kinds[..function.arity].to_vec();
    if parameters.iter().any(|kind| !kind.native()) {
        return None;
    }
    let nonzero = nonzero_constants(program, &prefix);
    let mut initialized = vec![false; function.registers];
    initialized[..function.arity].fill(true);
    let mut instructions = last + 1;
    let mut depth = 1;
    for block in &prefix.blocks[..last] {
        match block.operation {
            Operation::Call {
                target,
                destination,
                arguments,
            } => {
                let callee = kernels.get(target)?.as_ref()?;
                if callee.call_kind(arguments, &kinds) != kinds[destination]
                    || !kinds[destination].native()
                {
                    return None;
                }
                let first = arguments & 0xffff;
                let count = arguments >> 16;
                if initialized[first..first + count].iter().any(|value| !value) {
                    return None;
                }
                instructions = instructions.checked_add(callee.instructions)?;
                depth = depth.max(callee.depth + 1);
                if instructions > uvm_runtime::aot::MAX_SCALAR_KERNEL_INSTRUCTIONS
                    || depth > uvm_runtime::aot::MAX_SCALAR_KERNEL_DEPTH
                {
                    return None;
                }
                initialized[destination] = true;
            }
            Operation::Value { opcode, a, b, c } => {
                if !matches!(opcode, 0 | 3..=13 | 60)
                    || !pure(block.operation, &kinds, program, &nonzero)
                {
                    return None;
                }
                if opcode != 0 && !initialized[b] {
                    return None;
                }
                let right = if opcode == 60 {
                    let (_, operation, right) = primitive::decode(c);
                    (!primitive::unary(operation)).then_some(right)
                } else {
                    matches!(opcode, 4..=11).then_some(c)
                };
                if right.is_some_and(|right| !initialized[right]) {
                    return None;
                }
                initialized[a] = true;
            }
            _ => return None,
        }
    }
    let Operation::Return { register } = prefix.blocks[last].operation else {
        unreachable!()
    };
    if !initialized[register] || !kinds[register].native() {
        return None;
    }
    Some(Kernel {
        result: kinds[register],
        kinds,
        parameters,
        instructions,
        return_pc: last,
        depth,
    })
}

/// Emit the stable raw adapter separately from the private LLVM-typed function.
/// A size-limited strict module retains tiny declining adapters so registration
/// remains identical, and the runtime falls back before charging or effects.
pub(crate) fn emit_kernels(
    out: &mut String,
    program: &Program,
    kernels: &[Option<Kernel>],
    optimize: bool,
    limit: usize,
) -> Result<(), String> {
    for (id, kernel) in kernels
        .iter()
        .enumerate()
        .filter_map(|(id, kernel)| kernel.as_ref().map(|kernel| (id, kernel)))
    {
        let result_type = kernel.result.llvm();
        if optimize {
            let parameters = kernel
                .parameters
                .iter()
                .enumerate()
                .map(|(i, kind)| format!("{} %arg{i}", kind.llvm()))
                .collect::<Vec<_>>()
                .join(", ");
            writeln!(out, "\n; verified pure scalar call DAG, {} expanded original instructions\ndefine internal {result_type} @uvm_aot_scalar_kernel_{id}({parameters}) alwaysinline strictfp {{\nentry:", kernel.instructions).unwrap();
            for (register, kind) in kernel
                .kinds
                .iter()
                .enumerate()
                .filter(|(_, kind)| kind.native())
            {
                writeln!(
                    out,
                    "  %r{register} = alloca {}\n  %dirty_{register} = alloca i1",
                    kind.llvm()
                )
                .unwrap();
            }
            for (register, kind) in kernel.parameters.iter().enumerate() {
                writeln!(
                    out,
                    "  store {} %arg{register}, ptr %r{register}",
                    kind.llvm()
                )
                .unwrap();
            }
            for block in &program.functions[id].blocks[..kernel.return_pc] {
                if let Operation::Call {
                    target,
                    destination,
                    arguments,
                } = block.operation
                {
                    emit_kernel_call(
                        out,
                        block.pc,
                        target,
                        destination,
                        arguments,
                        &kernel.kinds,
                        kernels[target].as_ref().unwrap(),
                    );
                    continue;
                }
                emit_scalar(
                    out,
                    block.operation,
                    &kernel.kinds,
                    &program.constants,
                    block.pc,
                );
            }
            let Operation::Return { register } =
                program.functions[id].blocks[kernel.return_pc].operation
            else {
                unreachable!()
            };
            writeln!(out, "  ; silicts-pc {}", kernel.return_pc).unwrap();
            writeln!(
                out,
                "  %result = load {result_type}, ptr %r{register}\n  ret {result_type} %result\n}}"
            )
            .unwrap();
        }
        writeln!(out, "define i32 @uvm_aot_scalar_adapter_{id}(ptr %arguments, ptr %result) strictfp {{\nentry:").unwrap();
        if !optimize {
            out.push_str("  ret i32 4\n}\n");
            continue;
        }
        let mut arguments = Vec::new();
        for (register, kind) in kernel.parameters.iter().enumerate() {
            writeln!(out, "  %slot{register} = getelementptr {{ i64, i32, i32 }}, ptr %arguments, i32 {register}\n  %bits{register} = load i64, ptr %slot{register}, align 8").unwrap();
            let value = match kind {
                Kind::Primitive(kind) => primitive::from_bits(
                    out,
                    *kind,
                    &format!("%bits{register}"),
                    &format!("argument{register}"),
                ),
                Kind::Number => {
                    writeln!(
                        out,
                        "  %arg{register} = bitcast i64 %bits{register} to double"
                    )
                    .unwrap();
                    format!("%arg{register}")
                }
                Kind::Bool => {
                    writeln!(out, "  %arg{register} = trunc i64 %bits{register} to i1").unwrap();
                    format!("%arg{register}")
                }
                _ => unreachable!(),
            };
            arguments.push(format!("{} {value}", kind.llvm()));
        }
        writeln!(
            out,
            "  %value = call {result_type} @uvm_aot_scalar_kernel_{id}({})",
            arguments.join(", ")
        )
        .unwrap();
        let bits = match kernel.result {
            Kind::Primitive(kind) => primitive::to_bits(out, kind, "%value", "output"),
            Kind::Number => {
                out.push_str("  %output = bitcast double %value to i64\n");
                "%output".into()
            }
            Kind::Bool => {
                out.push_str("  %output = zext i1 %value to i64\n");
                "%output".into()
            }
            _ => unreachable!(),
        };
        writeln!(out, "  store i64 {bits}, ptr %result, align 8\n  %tag = getelementptr {{ i64, i32, i32 }}, ptr %result, i32 0, i32 1\n  store i32 {}, ptr %tag, align 4\n  %reserved = getelementptr {{ i64, i32, i32 }}, ptr %result, i32 0, i32 2\n  store i32 0, ptr %reserved, align 4\n  ret i32 0\n}}", kernel.result.tag()).unwrap();
        if out.len() > limit {
            return Err(crate::LLVM_SIZE_ERROR.into());
        }
    }
    Ok(())
}

fn emit_kernel_call(
    out: &mut String,
    pc: usize,
    target: usize,
    destination: usize,
    arguments: usize,
    kinds: &[Kind],
    kernel: &Kernel,
) {
    writeln!(out, "  ; silicts-pc {pc}").unwrap();
    let first = arguments & 0xffff;
    let mut parameters = Vec::new();
    for (i, expected) in kernel.parameters.iter().enumerate() {
        let register = first + i;
        let actual = kinds[register];
        writeln!(
            out,
            "  %kernel_arg_{pc}_{i} = load {}, ptr %r{register}",
            actual.llvm()
        )
        .unwrap();
        let value = if actual == Kind::UInt32 && *expected == Kind::Number {
            writeln!(
                out,
                "  %kernel_number_{pc}_{i} = uitofp i32 %kernel_arg_{pc}_{i} to double"
            )
            .unwrap();
            format!("%kernel_number_{pc}_{i}")
        } else {
            format!("%kernel_arg_{pc}_{i}")
        };
        parameters.push(format!("{} {value}", expected.llvm()));
    }
    writeln!(out, "  %kernel_result_{pc} = call {} @uvm_aot_scalar_kernel_{target}({})\n  store {} %kernel_result_{pc}, ptr %r{destination}\n  store i1 true, ptr %dirty_{destination}", kernel.result.llvm(), parameters.join(", "), kernel.result.llvm()).unwrap();
}

fn binary_type(left: Kind, right: Kind, output: Kind, booleans: bool) -> Kind {
    if left == Kind::Dynamic || right == Kind::Dynamic {
        Kind::Dynamic
    } else if left == Kind::Bottom || right == Kind::Bottom {
        Kind::Bottom
    } else if (left == Kind::Number && right == Kind::Number)
        || (booleans && left == Kind::Bool && right == Kind::Bool)
    {
        output
    } else {
        Kind::Dynamic
    }
}

fn unary_type(input: Kind, expected: Kind, output: Kind) -> Kind {
    match input {
        Kind::Bottom => Kind::Bottom,
        kind if kind == expected => output,
        _ => Kind::Dynamic,
    }
}

fn constant_kind(constant: Option<&Constant>) -> Kind {
    match constant {
        Some(Constant::Number(_)) => Kind::Number,
        Some(Constant::Bool(_)) => Kind::Bool,
        Some(Constant::Primitive { kind, .. }) => Kind::Primitive(*kind),
        _ => Kind::Dynamic,
    }
}

/// Candidate parameter representations are derived from operations, then checked
/// without effects on entry. This is a specialization guard, never a claim that
/// a TypeScript annotation makes a dynamic caller trustworthy.
fn input_candidates(
    function: &Function,
    conversion_guards: bool,
    kernels: &[Option<Kernel>],
) -> Vec<Kind> {
    let mut needs = vec![Kind::Bottom; function.registers];
    for block in &function.blocks {
        let mut require = |register: usize, kind: Kind| {
            needs[register] = needs[register].join(kind);
        };
        match block.operation {
            Operation::Value {
                opcode: 4..=11,
                b,
                c,
                ..
            } => {
                require(b, Kind::Number);
                require(c, Kind::Number);
            }
            Operation::Value { opcode: 12, b, .. } => require(b, Kind::Bool),
            Operation::Value { opcode: 13, b, .. } => require(b, Kind::Number),
            Operation::Value {
                opcode: 60, b, c, ..
            } => {
                let (kind, operation, right) = primitive::decode(c);
                // Conversion accepts other kinds; its input must not be
                // specialized under an assumption that changes that behavior.
                if operation != 0 || conversion_guards {
                    require(b, Kind::Primitive(kind));
                    if !primitive::unary(operation) {
                        require(right, Kind::Primitive(kind));
                    }
                }
            }
            Operation::Call {
                target, arguments, ..
            } => {
                if let Some(callee) = kernels.get(target).and_then(Option::as_ref) {
                    let first = arguments & 0xffff;
                    if arguments >> 16 == callee.parameters.len() {
                        for (index, kind) in callee.parameters.iter().enumerate() {
                            require(first + index, *kind);
                        }
                    }
                }
            }
            Operation::Branch { register, .. } => require(register, Kind::Bool),
            _ => {}
        }
    }
    loop {
        let mut changed = false;
        for block in function.blocks.iter().rev() {
            if let Operation::Value {
                opcode: 3, a, b, ..
            } = block.operation
            {
                let joined = needs[b].join(needs[a]);
                if joined != needs[b] {
                    needs[b] = joined;
                    changed = true;
                }
            }
        }
        if !changed {
            return needs;
        }
    }
}

/// Monotone whole-function type proof. Every definition of a native register
/// must agree. Checked inputs seed the proof; catch destinations and general
/// operation results remain dynamic. Source annotations are never trusted.
fn infer(
    program: &Program,
    function: &Function,
    conversion_guards: bool,
    kernels: &[Option<Kernel>],
    properties: &[Option<uvm_runtime::aot::PropertyKernel>],
) -> Vec<Kind> {
    let mut kinds = vec![Kind::Bottom; function.registers];
    let candidates = input_candidates(function, conversion_guards, kernels);
    // A read can speculate on the exact kind accepted by a subsequent identity
    // conversion: mismatches continue at that conversion in strict code. Entry
    // parameter guards retain their narrower, existing inference rules.
    let read_candidates = input_candidates(function, true, kernels);
    // Arity already includes captured arguments, receiver and rest slots.
    for (register, kind) in kinds.iter_mut().enumerate().take(function.arity) {
        *kind = if candidates[register].native() {
            candidates[register]
        } else {
            Kind::Dynamic
        };
    }
    if let Some(rest) = function.rest_index {
        kinds[rest] = Kind::Dynamic;
    }
    for block in &function.blocks {
        if let Some(catch) = block.catch {
            kinds[catch.register] = Kind::Dynamic;
        }
    }
    // Every register can change at most twice (bottom -> scalar -> dynamic).
    // Scanning again propagates both scalar facts and their invalidation.
    loop {
        let mut changed = false;
        for block in &function.blocks {
            let (destination, result) = match block.operation {
                Operation::Value { opcode, a, b, c } => {
                    let result = match opcode {
                        0 => constant_kind(program.constants.get(b)),
                        3 => kinds[b],
                        4..=8 => binary_type(kinds[b], kinds[c], Kind::Number, false),
                        9 => binary_type(kinds[b], kinds[c], Kind::Bool, true),
                        10 | 11 => binary_type(kinds[b], kinds[c], Kind::Bool, false),
                        12 => unary_type(kinds[b], Kind::Bool, Kind::Bool),
                        13 => unary_type(kinds[b], Kind::Number, Kind::Number),
                        60 => {
                            let (kind, operation, _) = primitive::decode(c);
                            if primitive::comparison(operation) {
                                Kind::Bool
                            } else {
                                Kind::Primitive(kind)
                            }
                        }
                        // Indexed binary reads establish a candidate only after
                        // the normal checked operation and an exact-kind guard.
                        54 if b == 7 && !properties.is_empty() && read_candidates[a].native() => {
                            read_candidates[a]
                        }
                        // These operations only read `a` and never replace it.
                        2 | 18 | 19 | 22 | 28 | 39 | 47 => continue,
                        _ => Kind::Dynamic,
                    };
                    (a, result)
                }
                Operation::Call {
                    target,
                    destination,
                    arguments,
                } => {
                    let property_get = properties
                        .get(target)
                        .and_then(Option::as_ref)
                        .is_some_and(|kernel| kernel.operation == 1);
                    let result = if property_get && read_candidates[destination].native() {
                        // This is a guarded candidate, not a static type proof.
                        // The post-call bridge deopts at the next PC on mismatch.
                        read_candidates[destination]
                    } else {
                        kernels
                            .get(target)
                            .and_then(Option::as_ref)
                            .map_or(Kind::Dynamic, |kernel| kernel.call_kind(arguments, &kinds))
                    };
                    (destination, result)
                }
                _ => continue,
            };
            let joined = kinds[destination].join(result);
            if joined != kinds[destination] {
                kinds[destination] = joined;
                changed = true;
            }
        }
        if !changed {
            return kinds;
        }
    }
}

fn pure(operation: Operation, kinds: &[Kind], program: &Program, nonzero: &[bool]) -> bool {
    match operation {
        Operation::Value {
            opcode: 0, a, b, ..
        } => {
            kinds[a].native()
                && (kinds[a] == constant_kind(program.constants.get(b))
                    || kinds[a] == Kind::UInt32
                        && constant_kind(program.constants.get(b)) == Kind::Number)
        }
        Operation::Value {
            opcode: 3, a, b, ..
        } => {
            kinds[a].native() && (kinds[a] == kinds[b] || kinds[a].numeric() && kinds[b].numeric())
        }
        Operation::Value {
            opcode: 4..=8 | 13,
            a,
            b,
            c,
        } => {
            kinds[a].numeric()
                && kinds[b].numeric()
                && (matches!(operation, Operation::Value { opcode: 13, .. }) || kinds[c].numeric())
        }
        Operation::Value { opcode: 9, a, b, c } => {
            kinds[a] == Kind::Bool
                && (kinds[b].numeric() && kinds[c].numeric()
                    || kinds[b] == Kind::Bool && kinds[c] == Kind::Bool)
        }
        Operation::Value {
            opcode: 10 | 11,
            a,
            b,
            c,
        } => kinds[a] == Kind::Bool && kinds[b].numeric() && kinds[c].numeric(),
        Operation::Value {
            opcode: 12, a, b, ..
        } => kinds[a] == Kind::Bool && kinds[b] == Kind::Bool,
        Operation::Value {
            opcode: 60,
            a,
            b,
            c,
        } => {
            let (kind, operation, right) = primitive::decode(c);
            let input = Kind::Primitive(kind);
            kinds[b] == input
                && kinds[a] == if primitive::comparison(operation) { Kind::Bool } else { input }
                && (primitive::unary(operation) || kinds[right] == input)
                // Only side-effect-free, nontrapping operations join a pure
                // checkpoint group. Other divisions use the checked helper.
                && (!primitive::integer(kind) || !matches!(operation, 4 | 5) || nonzero[right])
        }
        Operation::Jump { .. } => true,
        Operation::Branch { register, .. } => kinds[register] == Kind::Bool,
        _ => false,
    }
}

/// Whole-function nonzero proof for immutable primitive literal registers.
/// Conservatively reject reassigned registers and propagate simple moves.
fn nonzero_constants(program: &Program, function: &Function) -> Vec<bool> {
    let mut definitions = vec![None; function.registers];
    let mut repeated = vec![false; function.registers];
    for register in 0..function.arity {
        repeated[register] = true;
    }
    for block in &function.blocks {
        if let Some(catch) = block.catch {
            repeated[catch.register] = true;
        }
        let destination = match block.operation {
            Operation::Value {
                opcode: 2 | 18 | 19 | 22 | 28 | 39 | 47,
                ..
            } => continue,
            Operation::Value { a, .. } => a,
            Operation::Call { destination, .. } => destination,
            _ => continue,
        };
        if definitions[destination].is_some() {
            repeated[destination] = true;
        }
        definitions[destination] = Some(block.operation);
    }
    let mut nonzero = vec![false; function.registers];
    loop {
        let mut changed = false;
        for register in 0..function.registers {
            if repeated[register] || nonzero[register] {
                continue;
            }
            let value = match definitions[register] {
                Some(Operation::Value { opcode: 0, b, .. }) => {
                    matches!(program.constants.get(b), Some(Constant::Primitive { kind: 1..=8, bits }) if *bits != 0)
                }
                Some(Operation::Value { opcode: 3, b, .. }) => nonzero[b],
                _ => false,
            };
            if value {
                nonzero[register] = true;
                changed = true;
            }
        }
        if !changed {
            return nonzero;
        }
    }
}

pub(crate) struct Analysis {
    kinds: Vec<Kind>,
    pure: Vec<bool>,
    /// Pure straight-line groups stop at branch destinations and after effects.
    groups: Vec<(usize, usize)>,
    resumes: Vec<usize>,
    suspends: bool,
    dirty_at: Vec<Vec<usize>>,
    checkpoint_at: Vec<bool>,
    property_reads: Vec<bool>,
    buffer_reads: Vec<bool>,
}

/// Every effect clears pending pure-instruction accounting before executing.
/// Consequently only a normal edge from a pure instruction can arrive at an
/// effect with a nonzero count. Catch and async-resume edges arrive clean. A
/// pure branch/backedge still counts even when it writes no scalar register.
fn pending_boundaries(function: &Function, pure: &[bool]) -> Vec<bool> {
    let mut pending = vec![false; function.blocks.len()];
    for (pc, block) in function.blocks.iter().enumerate() {
        if !pure[pc] {
            continue;
        }
        let mut mark = |next: usize| {
            if let Some(pending) = pending.get_mut(next) {
                *pending = true;
            }
        };
        match block.operation {
            Operation::Jump { target } => mark(target),
            Operation::Branch { when_false, .. } => {
                mark(when_false);
                mark(pc + 1);
            }
            Operation::Return { .. } | Operation::Throw { .. } => {}
            _ => mark(pc + 1),
        }
    }
    pending
}

/// Registers that may have been written natively since the preceding bridge.
/// A generic operation flushes before either its normal or exception edge, so
/// both successors start clean. Runtime dirty guards still handle path joins.
#[cfg(test)]
fn dirty_boundaries(function: &Function, pure: &[bool]) -> Vec<Vec<usize>> {
    dirty_boundaries_with_deferred(function, pure, &[])
}
fn dirty_boundaries_with_deferred(
    function: &Function,
    pure: &[bool],
    deferred: &[bool],
) -> Vec<Vec<usize>> {
    let count = function.blocks.len();
    let mut incoming = vec![vec![false; function.registers]; count];
    let mut reached = vec![false; count];
    let mut queued = vec![false; count];
    let mut work = VecDeque::from([0]);
    reached[0] = true;
    queued[0] = true;
    while let Some(pc) = work.pop_front() {
        queued[pc] = false;
        let block = &function.blocks[pc];
        let mut outgoing = if pure[pc] {
            incoming[pc].clone()
        } else {
            vec![false; function.registers]
        };
        if pure[pc] || deferred.get(pc).copied().unwrap_or(false) {
            match block.operation {
                Operation::Value { a, .. } | Operation::Call { destination: a, .. } => {
                    outgoing[a] = true
                }
                _ => {}
            }
        }
        let mut successors = Vec::with_capacity(3);
        match block.operation {
            Operation::Jump { target } => successors.push((target, false)),
            Operation::Branch { when_false, .. } => {
                successors.push((when_false, false));
                successors.push((pc + 1, false));
            }
            Operation::Return { .. } | Operation::Throw { .. } => {}
            _ => successors.push((pc + 1, false)),
        }
        if !pure[pc] {
            if let Some(catch) = block.catch {
                successors.push((catch.block, true));
            }
        }
        for (next, is_catch) in successors.into_iter().filter(|(next, _)| *next < count) {
            let mut changed = !reached[next];
            reached[next] = true;
            // A successful native property result is deferred only along the
            // normal edge. A throwing getter never publishes that value. Edge
            // identity matters: catch and normal fallthrough may share a PC.
            let clean = vec![false; function.registers];
            let edge = if is_catch { &clean } else { &outgoing };
            for (destination, source) in incoming[next].iter_mut().zip(edge) {
                if *source && !*destination {
                    *destination = true;
                    changed = true;
                }
            }
            if changed && !queued[next] {
                work.push_back(next);
                queued[next] = true;
            }
        }
    }
    incoming
        .into_iter()
        .enumerate()
        .map(|(pc, dirty)| {
            if pure[pc] {
                Vec::new()
            } else {
                dirty
                    .into_iter()
                    .enumerate()
                    .filter_map(|(register, dirty)| dirty.then_some(register))
                    .collect()
            }
        })
        .collect()
}

// Optional backward liveness is bounded and applies only to immutable scalar
// temporaries. It never changes registers that could retain a previous managed
// reference, parameters, catch destinations, or suspended-frame restoration.
// Runtime control/budget checks are independent of whether a dead scalar boxes.
fn prune_dead_scalar_temporaries(
    function: &Function,
    kinds: &[Kind],
    pure: &[bool],
    deferred: &[bool],
    dirty_at: &mut [Vec<usize>],
) {
    if function.is_async || function.is_generator || function.registers > 256 {
        return;
    }
    type Bits = [u64; 4];
    fn set(bits: &mut Bits, register: usize) {
        bits[register / 64] |= 1 << (register % 64);
    }
    fn clear(bits: &mut Bits, register: usize) {
        bits[register / 64] &= !(1 << (register % 64));
    }
    fn contains(bits: &Bits, register: usize) -> bool {
        bits[register / 64] & (1 << (register % 64)) != 0
    }
    fn merge(destination: &mut Bits, source: &Bits) {
        for (destination, source) in destination.iter_mut().zip(source) {
            *destination |= source;
        }
    }
    let count = function.blocks.len();
    let mut reads = vec![[0; 4]; count];
    let mut writes = vec![None; count];
    let mut write_count = vec![0u8; function.registers];
    let mut candidates = vec![false; function.registers];
    for (pc, block) in function.blocks.iter().enumerate() {
        let use_registers = &mut reads[pc];
        let mut use_arguments = |window: usize| {
            for register in (window & 65535)..(window & 65535) + (window >> 16) {
                set(use_registers, register);
            }
        };
        match block.operation {
            Operation::Call {
                destination,
                arguments,
                ..
            } => {
                use_arguments(arguments);
                writes[pc] = Some(destination);
            }
            Operation::Branch { register, .. }
            | Operation::Return { register }
            | Operation::Throw { register } => set(use_registers, register),
            Operation::Jump { .. } => {}
            Operation::Value { opcode, a, b, c } => {
                // Keep this table aligned with the verified runtime operands.
                // A future opcode must conservatively disable this optimization.
                if opcode > 64 {
                    return;
                }
                if matches!(
                    opcode,
                    35 | 36 | 40 | 41 | 53 | 54 | 55 | 57 | 58 | 59 | 61 | 64
                ) {
                    use_arguments(c);
                }
                if matches!(opcode, 0 | 1 | 3..=13 | 17 | 20 | 21 | 23..=26 | 29..=38 | 40..=46 | 48..=61 | 63..=64)
                {
                    writes[pc] = Some(a);
                }
                match opcode {
                    2 | 18 | 19 | 22 | 28 | 47 => set(use_registers, a),
                    3 | 12 | 13 | 17 | 23..=26 | 30 | 32 => set(use_registers, b),
                    4..=11 | 31 | 56 => {
                        set(use_registers, b);
                        set(use_registers, c);
                    }
                    37 if b == 65535 => {}
                    37 | 38 | 40 | 42..=45 | 50..=52 | 57 | 58 | 63 => set(use_registers, b),
                    39 => {
                        set(use_registers, a);
                        set(use_registers, b);
                    }
                    46 => {
                        set(use_registers, b);
                        set(use_registers, c & 65535);
                    }
                    60 => {
                        set(use_registers, b);
                        if !primitive::unary(((c >> 8) & 255) as u8) {
                            set(use_registers, c >> 16);
                        }
                    }
                    _ => {}
                }
                // These are unreachable in ordinary functions, but retaining
                // full materialization is safer than inferring suspend semantics.
                if matches!(opcode, 42 | 62 | 63 | 64) {
                    return;
                }
            }
        }
        if let Some(register) = writes[pc] {
            write_count[register] = write_count[register].saturating_add(1);
            candidates[register] = kinds[register].native()
                && (pure[pc] || deferred.get(pc).copied().unwrap_or(false));
        }
    }
    for register in 0..function.registers {
        candidates[register] &= write_count[register] == 1 && register >= function.arity;
    }
    for block in &function.blocks {
        if let Some(catch) = block.catch {
            candidates[catch.register] = false;
        }
    }
    let mut live = vec![[0; 4]; count];
    // Usually one or two backward sweeps suffice. Adversarial CFGs exceeding
    // this compile-time budget keep the conservative existing flush sets.
    for _ in 0..32 {
        let mut changed = false;
        for pc in (0..count).rev() {
            let block = &function.blocks[pc];
            let mut next = [0; 4];
            let mut add_normal = |successor: usize| {
                if let Some(successor) = live.get(successor) {
                    merge(&mut next, successor);
                }
            };
            match block.operation {
                Operation::Jump { target } => add_normal(target),
                Operation::Branch { when_false, .. } => {
                    add_normal(pc + 1);
                    add_normal(when_false);
                }
                Operation::Return { .. } | Operation::Throw { .. } => {}
                _ => add_normal(pc + 1),
            }
            if let Some(register) = writes[pc] {
                clear(&mut next, register);
            }
            if let Some(catch) = block.catch {
                let mut exception = live[catch.block];
                // Calls can throw before writing their destination: only the
                // catch register is defined on the exceptional edge.
                clear(&mut exception, catch.register);
                merge(&mut next, &exception);
            }
            merge(&mut next, &reads[pc]);
            if next != live[pc] {
                live[pc] = next;
                changed = true;
            }
        }
        if !changed {
            for (pc, registers) in dirty_at.iter_mut().enumerate() {
                registers
                    .retain(|&register| !candidates[register] || contains(&live[pc], register));
            }
            return;
        }
    }
}

impl Analysis {
    pub(crate) fn with_kernels(
        program: &Program,
        function: &Function,
        kernels: &[Option<Kernel>],
    ) -> Option<Self> {
        if function.is_generator {
            return None;
        }
        let suspends = function
            .blocks
            .iter()
            .any(|block| matches!(block.operation, Operation::Value { opcode: 42, .. }));
        let properties = crate::property::kernels(program);
        let mut kinds = infer(program, function, false, kernels, &properties);
        let unsigned = crate::integer::unsigned_registers(program, function);
        for (kind, unsigned) in kinds.iter_mut().zip(unsigned) {
            if *kind == Kind::Number && unsigned {
                *kind = Kind::UInt32;
            }
        }
        let nonzero = nonzero_constants(program, function);
        let property_reads: Vec<_> = function
            .blocks
            .iter()
            .map(|block| {
                matches!(block.operation, Operation::Call { target, destination, .. }
                if kinds[destination].native() && properties.get(target).and_then(Option::as_ref)
                    .is_some_and(|kernel| kernel.operation == 1))
            })
            .collect();
        let buffer_reads: Vec<_> = function
            .blocks
            .iter()
            .map(|block| {
                matches!(block.operation, Operation::Value { opcode: 54, a, b: 7, .. }
                if kinds[a].native())
            })
            .collect();
        let pure: Vec<_> = function
            .blocks
            .iter()
            .map(|block| match block.operation {
                Operation::Call {
                    target,
                    destination,
                    arguments,
                } => kernels
                    .get(target)
                    .and_then(Option::as_ref)
                    .is_some_and(|kernel| {
                        kernel.call_kind(arguments, &kinds) == kinds[destination]
                            && kinds[destination].native()
                    }),
                operation => pure(operation, &kinds, program, &nonzero),
            })
            .collect();
        if !pure.iter().any(|value| *value) {
            return None;
        }
        let mut dirty_at = dirty_boundaries_with_deferred(function, &pure, &property_reads);
        prune_dead_scalar_temporaries(function, &kinds, &pure, &property_reads, &mut dirty_at);
        let checkpoint_at = pending_boundaries(function, &pure);
        let reload_slots = function.blocks.iter().enumerate().filter(|(pc, block)| {
            property_reads[*pc] || buffer_reads[*pc] || !pure[*pc] && matches!(block.operation, Operation::Value { opcode: 60, a, .. } if kinds[a].native())
        }).count();
        let bridge_slots = dirty_at.iter().map(Vec::len).sum::<usize>()
            + reload_slots
            + if suspends {
                kinds.iter().filter(|kind| kind.native()).count()
            } else {
                0
            };
        if bridge_slots > MAX_BRIDGE_SLOTS {
            return None;
        }
        let mut starts = vec![false; function.blocks.len()];
        let mut resumes = vec![0];
        starts[0] = true;
        for block in &function.blocks {
            match block.operation {
                Operation::Jump { target } => starts[target] = true,
                Operation::Branch { when_false, .. } => starts[when_false] = true,
                Operation::Value { opcode: 42, .. } => {
                    if block.pc + 1 < starts.len() {
                        starts[block.pc + 1] = true;
                        resumes.push(block.pc + 1);
                    }
                    if let Some(catch) = block.catch {
                        resumes.push(catch.block);
                    }
                }
                _ => {}
            }
            if let Some(catch) = block.catch {
                starts[catch.block] = true;
            }
        }
        let mut groups = Vec::new();
        let mut start = 0;
        while start < pure.len() {
            let mut end = start + 1;
            if pure[start] && !matches!(function.blocks[start].operation, Operation::Call { .. }) {
                while end < pure.len()
                    && end - start < MAX_PENDING
                    && pure[end]
                    && !starts[end]
                    && !matches!(function.blocks[end].operation, Operation::Call { .. })
                    && !matches!(
                        function.blocks[end - 1].operation,
                        Operation::Jump { .. } | Operation::Branch { .. }
                    )
                {
                    end += 1;
                }
            }
            groups.push((start, end));
            start = end;
        }
        Some(Self {
            kinds,
            pure,
            groups,
            resumes: {
                resumes.sort_unstable();
                resumes.dedup();
                resumes
            },
            suspends,
            dirty_at,
            checkpoint_at,
            property_reads,
            buffer_reads,
        })
    }
}

fn checkpoint(out: &mut String, id: usize, pc: usize, suffix: &str) {
    out.push_str("  ; silicts-internal\n");
    writeln!(out, "  %pending_{suffix} = load i32, ptr %pending\n  %checkpoint_{suffix} = call i32 @uvm_aot_checkpoint(ptr %ctx, i32 {id}, i32 {pc}, i32 %pending_{suffix})").unwrap();
    check_status(
        out,
        &format!("checkpoint_{suffix}"),
        &format!("checkpoint_{suffix}"),
        &format!("after_checkpoint_{suffix}"),
    );
    writeln!(
        out,
        "after_checkpoint_{suffix}:\n  store i32 0, ptr %pending"
    )
    .unwrap();
}

fn flush(out: &mut String, kinds: &[Kind], registers: &[usize], pc: usize) {
    out.push_str("  ; silicts-internal\n");
    for &register in registers {
        let kind = &kinds[register];
        debug_assert!(kind.native());
        let ty = kind.llvm();
        writeln!(out, "  %dirty_{pc}_{register} = load i1, ptr %dirty_{register}\n  br i1 %dirty_{pc}_{register}, label %flush_{pc}_{register}, label %flushed_{pc}_{register}\nflush_{pc}_{register}:\n  %flush_value_{pc}_{register} = load {ty}, ptr %r{register}").unwrap();
        match kind {
            Kind::UInt32 => writeln!(out, "  %flush_number_{pc}_{register} = uitofp i32 %flush_value_{pc}_{register} to double\n  %flushed_status_{pc}_{register} = call i32 @uvm_aot_set_number(ptr %ctx, i32 {register}, double %flush_number_{pc}_{register})").unwrap(),
            Kind::Number => writeln!(out, "  %flushed_status_{pc}_{register} = call i32 @uvm_aot_set_number(ptr %ctx, i32 {register}, double %flush_value_{pc}_{register})").unwrap(),
            Kind::Bool => writeln!(out, "  %flush_bool_{pc}_{register} = zext i1 %flush_value_{pc}_{register} to i32\n  %flushed_status_{pc}_{register} = call i32 @uvm_aot_set_bool(ptr %ctx, i32 {register}, i32 %flush_bool_{pc}_{register})").unwrap(),
            Kind::Primitive(kind) => {
                let bits = primitive::to_bits(out, *kind, &format!("%flush_value_{pc}_{register}"), &format!("flush_primitive_{pc}_{register}"));
                writeln!(out, "  %flushed_status_{pc}_{register} = call i32 @uvm_aot_set_primitive(ptr %ctx, i32 {register}, i32 {kind}, i64 {bits})").unwrap();
            }
            _ => unreachable!(),
        }
        check_status(
            out,
            &format!("flushed_status_{pc}_{register}"),
            &format!("flushed_{pc}_{register}"),
            &format!("flush_done_{pc}_{register}"),
        );
        writeln!(out, "flush_done_{pc}_{register}:\n  store i1 false, ptr %dirty_{register}\n  br label %flushed_{pc}_{register}\nflushed_{pc}_{register}:").unwrap();
    }
}

fn emit_scalar(
    out: &mut String,
    operation: Operation,
    kinds: &[Kind],
    constants: &[Constant],
    pc: usize,
) {
    let Operation::Value { opcode, a, b, c } = operation else {
        return;
    };
    // Debug consumers cannot recover the individual PCs from a fused native
    // region's entry label. Keep exact provenance without changing execution.
    writeln!(out, "  ; silicts-pc {pc}").unwrap();
    let result_type = kinds[a].llvm();
    let result = if opcode == 0 {
        match constants[b] {
            Constant::Number(number) if kinds[a] == Kind::UInt32 => (number as u32).to_string(),
            Constant::Number(number) => format!("0x{:016X}", number.to_bits()),
            Constant::Bool(value) => value.to_string(),
            Constant::Primitive { kind, bits } => primitive::literal(kind, bits),
            _ => unreachable!(),
        }
    } else {
        let left_type = kinds[b].llvm();
        writeln!(out, "  %left_{pc} = load {left_type}, ptr %r{b}").unwrap();
        if opcode == 60 {
            let (kind, operation, right) = primitive::decode(c);
            if !primitive::unary(operation) {
                writeln!(
                    out,
                    "  %right_{pc} = load {}, ptr %r{right}",
                    primitive::llvm(kind)
                )
                .unwrap();
            }
            primitive::emit(
                out,
                kind,
                operation,
                &format!("%left_{pc}"),
                &format!("%right_{pc}"),
                pc,
            )
        } else if opcode == 3 {
            if kinds[a] == kinds[b] {
                format!("%left_{pc}")
            } else {
                let conversion = if kinds[a] == Kind::UInt32 {
                    "fptoui double"
                } else {
                    "uitofp i32"
                };
                writeln!(
                    out,
                    "  %converted_{pc} = {conversion} %left_{pc} to {result_type}"
                )
                .unwrap();
                format!("%converted_{pc}")
            }
        } else {
            if matches!(opcode, 4..=11) {
                writeln!(out, "  %right_{pc} = load {}, ptr %r{c}", kinds[c].llvm()).unwrap();
            }
            let integer = matches!(opcode, 4..=11)
                && kinds[b] == Kind::UInt32
                && kinds[c] == Kind::UInt32
                && (kinds[a] == Kind::UInt32 || matches!(opcode, 9..=11));
            let code = match (opcode, integer) {
                (4, true) => "add i32",
                (5, true) => "sub i32",
                (6, true) => "mul i32",
                (8, true) => "urem i32",
                (9, true) => "icmp eq i32",
                (10, true) => "icmp ult i32",
                (11, true) => "icmp ule i32",
                (4, false) => "fadd double",
                (5, false) => "fsub double",
                (6, false) => "fmul double",
                (7, _) => "fdiv double",
                (8, false) => "frem double",
                (9, false) if kinds[b].numeric() => "fcmp oeq double",
                (9, false) => "icmp eq i1",
                (10, false) => "fcmp olt double",
                (11, false) => "fcmp ole double",
                (12, _) => "xor i1",
                (13, _) => "fneg double",
                _ => unreachable!(),
            };
            let mut left = format!("%left_{pc}");
            let mut right = format!("%right_{pc}");
            if !integer && kinds[b] == Kind::UInt32 {
                writeln!(out, "  %number_left_{pc} = uitofp i32 {left} to double").unwrap();
                left = format!("%number_left_{pc}");
            }
            if !integer && matches!(opcode, 4..=11) && kinds[c] == Kind::UInt32 {
                writeln!(out, "  %number_right_{pc} = uitofp i32 {right} to double").unwrap();
                right = format!("%number_right_{pc}");
            }
            let operands = match opcode {
                13 => left,
                12 => format!("{left}, true"),
                _ => format!("{left}, {right}"),
            };
            writeln!(out, "  %scalar_{pc} = {code} {operands}").unwrap();
            if kinds[a] == Kind::UInt32 && !integer {
                writeln!(
                    out,
                    "  %integer_result_{pc} = fptoui double %scalar_{pc} to i32"
                )
                .unwrap();
                format!("%integer_result_{pc}")
            } else {
                format!("%scalar_{pc}")
            }
        }
    };
    writeln!(
        out,
        "  store {result_type} {result}, ptr %r{a}\n  store i1 true, ptr %dirty_{a}"
    )
    .unwrap();
}

/// Load through a temporary ABI slot so the native local itself never escapes.
/// A resumed strict frame may hold a different scalar kind; failing a guard
/// resumes the strict function at its saved PC before any effect is executed.
fn guard_scalar(out: &mut String, register: usize, kind: Kind, prefix: &str) {
    load_scalar(out, register, kind, prefix, "guard_fallback");
}

fn load_scalar(out: &mut String, register: usize, kind: Kind, prefix: &str, failure: &str) {
    if let Kind::Primitive(primitive_kind) = kind {
        let label = format!("{prefix}_{register}");
        writeln!(out, "  %{label}_status = call i32 @uvm_aot_try_get_primitive(ptr %ctx, i32 {register}, i32 {primitive_kind}, ptr %guard_temp_{register})\n  %{label}_ok = icmp eq i32 %{label}_status, 1\n  br i1 %{label}_ok, label %{label}_loaded, label %{failure}\n{label}_loaded:\n  %{label}_value = load i64, ptr %guard_temp_{register}").unwrap();
        let value = primitive::from_bits(out, primitive_kind, &format!("%{label}_value"), &label);
        writeln!(out, "  store {} {value}, ptr %r{register}", kind.llvm()).unwrap();
        return;
    }
    let name = if kind.numeric() { "number" } else { "bool" };
    let ty = if kind.numeric() { "double" } else { "i32" };
    let label = format!("{prefix}_{register}");
    writeln!(out, "  %{label}_status = call i32 @uvm_aot_try_get_{name}(ptr %ctx, i32 {register}, ptr %guard_temp_{register})\n  %{label}_ok = icmp eq i32 %{label}_status, 1\n  br i1 %{label}_ok, label %{label}_loaded, label %{failure}\n{label}_loaded:\n  %{label}_value = load {ty}, ptr %guard_temp_{register}").unwrap();
    match kind {
        Kind::Number => writeln!(out, "  store double %{label}_value, ptr %r{register}").unwrap(),
        Kind::Bool => writeln!(out, "  %{label}_bool = trunc i32 %{label}_value to i1\n  store i1 %{label}_bool, ptr %r{register}").unwrap(),
        Kind::UInt32 => {
            // Branch before fptoui: NaN/out-of-range conversion is poison in
            // LLVM. The round trip additionally rejects fractional values.
            writeln!(out, "  %{label}_low = fcmp oge double %{label}_value, 0.000000e+00\n  %{label}_high = fcmp ole double %{label}_value, 0x{:016X}\n  %{label}_range = and i1 %{label}_low, %{label}_high\n  %{label}_bits = bitcast double %{label}_value to i64\n  %{label}_not_negzero = icmp ne i64 %{label}_bits, 9223372036854775808\n  %{label}_valid = and i1 %{label}_range, %{label}_not_negzero\n  br i1 %{label}_valid, label %{label}_convert, label %guard_fallback\n{label}_convert:\n  %{label}_integer = fptoui double %{label}_value to i32\n  %{label}_roundtrip = uitofp i32 %{label}_integer to double\n  %{label}_exact = fcmp oeq double %{label}_value, %{label}_roundtrip\n  br i1 %{label}_exact, label %{label}_stored, label %guard_fallback\n{label}_stored:\n  store i32 %{label}_integer, ptr %r{register}", f64::from(u32::MAX).to_bits()).unwrap();
        }
        _ => unreachable!(),
    }
}

fn property_scalar_bridge(
    out: &mut String,
    pc: usize,
    target: usize,
    destination: usize,
    arguments: usize,
    kind: Kind,
    next: &str,
) {
    writeln!(out, "  %property_{pc} = call i32 @uvm_aot_try_property_scalar(ptr %ctx, i32 {target}, i32 {destination}, i32 {arguments}, i32 {}, ptr %property_bits)\n  switch i32 %property_{pc}, label %property_failed_{pc} [\n    i32 0, label %property_native_{pc}\n    i32 4, label %property_generic_{pc}\n  ]\nproperty_failed_{pc}:\n  ret i32 %property_{pc}\nproperty_native_{pc}:\n  %property_raw_{pc} = load i64, ptr %property_bits", kind.tag()).unwrap();
    let raw = format!("%property_raw_{pc}");
    let value = match kind {
        Kind::Primitive(kind) => primitive::from_bits(out, kind, &raw, &format!("property_{pc}")),
        Kind::Number => {
            writeln!(out, "  %property_number_{pc} = bitcast i64 {raw} to double").unwrap();
            format!("%property_number_{pc}")
        }
        Kind::Bool => {
            writeln!(out, "  %property_bool_{pc} = trunc i64 {raw} to i1").unwrap();
            format!("%property_bool_{pc}")
        }
        _ => unreachable!(),
    };
    writeln!(out, "  store {} {value}, ptr %r{destination}\n  store i1 true, ptr %dirty_{destination}\n  br label %{next}\nproperty_generic_{pc}:", kind.llvm()).unwrap();
}

fn scalar_reload_after_effect(
    out: &mut String,
    id: usize,
    pc: usize,
    destination: usize,
    kind: Kind,
    next: &str,
    source: &str,
) {
    let reload = format!("{source}_reload_{pc}");
    let fallback = format!("{source}_strict_{pc}");
    writeln!(out, "{reload}:").unwrap();
    load_scalar(out, destination, kind, &reload, &fallback);
    writeln!(out, "  store i1 false, ptr %dirty_{destination}\n  br label %{next}\n{fallback}:\n  %{source}_resume_{pc} = call i32 @uvm_aot_enter_strict(ptr %ctx, i32 {})", pc + 1).unwrap();
    check_status(
        out,
        &format!("{source}_resume_{pc}"),
        &format!("{source}_resume_{pc}"),
        &format!("{source}_continue_{pc}"),
    );
    writeln!(out, "{source}_continue_{pc}:\n  %{source}_fallback_{pc} = call i32 @uvm_aot_fn_{id}_strict(ptr %ctx)\n  ret i32 %{source}_fallback_{pc}").unwrap();
}

pub(crate) fn emit(
    out: &mut String,
    program: &Program,
    function: &Function,
    id: usize,
    analysis: &Analysis,
    kernels: &[Option<Kernel>],
    property_kernels: &[Option<uvm_runtime::aot::PropertyKernel>],
) {
    writeln!(out, "\n; native scalar lowering: checked package, bounded checkpoints, strict budget fallback\ndefine internal i32 @uvm_aot_fn_{id}_fast(ptr %ctx) strictfp {{\nentry:\n  %pending = alloca i32\n  store i32 0, ptr %pending").unwrap();
    let has_scalar_calls =
        function.blocks.iter().enumerate().any(|(pc, block)| {
            analysis.pure[pc] && matches!(block.operation, Operation::Call { .. })
        });
    if has_scalar_calls {
        out.push_str("  %call_depth = call i32 @uvm_aot_call_depth(ptr %ctx)\n");
    }
    if analysis.property_reads.iter().any(|&read| read) {
        out.push_str("  %property_bits = alloca i64\n");
    }
    for (register, kind) in analysis
        .kinds
        .iter()
        .enumerate()
        .filter(|(_, kind)| kind.native())
    {
        writeln!(out, "  %r{register} = alloca {}\n  %dirty_{register} = alloca i1\n  store i1 false, ptr %dirty_{register}", kind.llvm()).unwrap();
        let reload = function.blocks.iter().enumerate().any(|(pc, block)| !analysis.pure[pc]
            && (matches!(block.operation, Operation::Value { opcode: 60, a, .. } if a == register)
                || analysis.buffer_reads[pc] && matches!(block.operation, Operation::Value { a, .. } if a == register)
                || analysis.property_reads[pc] && matches!(block.operation, Operation::Call { destination, .. } if destination == register)));
        if register < function.arity || analysis.suspends || reload {
            let ty = match kind {
                Kind::Primitive(_) => "i64",
                kind if kind.numeric() => "double",
                _ => "i32",
            };
            writeln!(out, "  %guard_temp_{register} = alloca {ty}").unwrap();
        }
    }
    if analysis.suspends {
        out.push_str("  %resume_pc = call i32 @uvm_aot_resume_pc(ptr %ctx)\n  %fresh = icmp eq i32 %resume_pc, 0\n  br i1 %fresh, label %fresh_entry, label %restore_entry\nfresh_entry:\n");
    }
    for (register, kind) in analysis
        .kinds
        .iter()
        .enumerate()
        .take(function.arity)
        .filter(|(_, kind)| kind.native())
    {
        guard_scalar(out, register, *kind, "guard");
    }
    if analysis.suspends {
        out.push_str("  br label %resume_ready\nrestore_entry:\n");
        for (register, kind) in analysis
            .kinds
            .iter()
            .enumerate()
            .filter(|(_, kind)| kind.native())
        {
            writeln!(out, "  %present_{register} = call i32 @uvm_aot_register_initialized(ptr %ctx, i32 {register})\n  %initialized_{register} = icmp eq i32 %present_{register}, 1\n  br i1 %initialized_{register}, label %restore_{register}, label %restored_{register}\nrestore_{register}:").unwrap();
            guard_scalar(out, register, *kind, "restore");
            writeln!(out, "  br label %restored_{register}\nrestored_{register}:").unwrap();
        }
        writeln!(out, "  br label %resume_ready\nresume_ready:\n  %entry_checkpoint = call i32 @uvm_aot_checkpoint(ptr %ctx, i32 {id}, i32 %resume_pc, i32 0)").unwrap();
        check_status(
            out,
            "entry_checkpoint",
            "entry_checkpoint",
            "resume_dispatch",
        );
        out.push_str("resume_dispatch:\n  switch i32 %resume_pc, label %invalid_resume [\n");
        for pc in &analysis.resumes {
            writeln!(out, "    i32 {pc}, label %pc_{pc}").unwrap();
        }
        out.push_str("  ]\ninvalid_resume:\n  ret i32 2\n");
    } else {
        checkpoint(out, id, 0, "entry");
        out.push_str("  br label %pc_0\n");
    }
    for &(start, end) in &analysis.groups {
        writeln!(out, "pc_{start}:\n  ; silicts-internal").unwrap();
        if analysis.pure[start] {
            let count = match function.blocks[start].operation {
                Operation::Call { target, .. } => {
                    1 + kernels[target].as_ref().unwrap().instructions
                }
                _ => end - start,
            };
            writeln!(out, "  %before_{start} = load i32, ptr %pending\n  %needs_check_{start} = icmp ugt i32 %before_{start}, {}\n  br i1 %needs_check_{start}, label %check_{start}, label %body_{start}\ncheck_{start}:", MAX_PENDING - count).unwrap();
            checkpoint(out, id, start, &format!("group_{start}"));
            writeln!(out, "  br label %body_{start}\nbody_{start}:").unwrap();
            for block in &function.blocks[start..end] {
                if let Operation::Call {
                    target,
                    destination,
                    arguments,
                } = block.operation
                {
                    let kernel = kernels[target].as_ref().unwrap();
                    let pc = block.pc;
                    writeln!(out, "  %depth_ok_{pc} = icmp ule i32 %call_depth, {}\n  br i1 %depth_ok_{pc}, label %kernel_call_{pc}, label %kernel_depth_{pc}\nkernel_depth_{pc}:", uvm_runtime::MAX_CALL_DEPTH - kernel.depth).unwrap();
                    checkpoint(out, id, pc, &format!("depth_{pc}"));
                    let native_registers: Vec<_> = analysis
                        .kinds
                        .iter()
                        .enumerate()
                        .filter_map(|(register, kind)| kind.native().then_some(register))
                        .collect();
                    flush(out, &analysis.kinds, &native_registers, pc);
                    // Continue the original unexecuted call at a depth limit;
                    // only its actual deepest invocation may report the fault.
                    writeln!(
                        out,
                        "  %depth_resume_{pc} = call i32 @uvm_aot_enter_strict(ptr %ctx, i32 {pc})"
                    )
                    .unwrap();
                    check_status(
                        out,
                        &format!("depth_resume_{pc}"),
                        &format!("depth_resume_{pc}"),
                        &format!("depth_strict_{pc}"),
                    );
                    writeln!(out, "depth_strict_{pc}:\n  %depth_fallback_{pc} = call i32 @uvm_aot_fn_{id}_strict(ptr %ctx)\n  ret i32 %depth_fallback_{pc}\nkernel_call_{pc}:").unwrap();
                    emit_kernel_call(
                        out,
                        pc,
                        target,
                        destination,
                        arguments,
                        &analysis.kinds,
                        kernel,
                    );
                    continue;
                }
                emit_scalar(
                    out,
                    block.operation,
                    &analysis.kinds,
                    &program.constants,
                    block.pc,
                );
            }
            writeln!(out, "  ; silicts-internal\n  %old_count_{start} = load i32, ptr %pending\n  %new_count_{start} = add i32 %old_count_{start}, {count}\n  store i32 %new_count_{start}, ptr %pending").unwrap();
            if matches!(
                function.blocks[end - 1].operation,
                Operation::Jump { .. } | Operation::Branch { .. }
            ) {
                writeln!(out, "  ; silicts-pc {}", end - 1).unwrap();
            }
            match function.blocks[end - 1].operation {
                Operation::Jump { target } => writeln!(out, "  br label %pc_{target}").unwrap(),
                Operation::Branch { register, when_false } => writeln!(out, "  %branch_{start} = load i1, ptr %r{register}\n  br i1 %branch_{start}, label %pc_{end}, label %pc_{when_false}").unwrap(),
                _ => writeln!(out, "  br label %pc_{end}").unwrap(),
            }
            continue;
        }
        let pc = start;
        if analysis.checkpoint_at[pc] {
            checkpoint(out, id, pc, &format!("effect_{pc}"));
        } else {
            // There is no uncharged pure work and no native dirty value on any
            // incoming edge. The ordinary effect tick still checks control,
            // validates the PC and charges this instruction at the same PC.
            // A raw property bridge can have a dirty scalar without pending
            // instruction charges; flush it below before this effect's tick.
        }
        flush(out, &analysis.kinds, &analysis.dirty_at[pc], pc);
        writeln!(
            out,
            "  %tick_{pc} = call i32 @uvm_aot_tick(ptr %ctx, i32 {id}, i32 {pc})"
        )
        .unwrap();
        check_status(
            out,
            &format!("tick_{pc}"),
            &format!("tick_{pc}"),
            &format!("op_{pc}"),
        );
        writeln!(out, "op_{pc}:\n  ; silicts-pc {pc}").unwrap();
        let block = &function.blocks[pc];
        let next = format!("pc_{}", pc + 1);
        match block.operation {
            Operation::Value { opcode, a, b, c } => {
                let name = operation_name(opcode).unwrap();
                writeln!(out, "  %value_{pc} = call i32 @uvm_aot_{name}(ptr %ctx, i32 {a}, i32 {b}, i32 {c})").unwrap();
                if opcode == 60 && analysis.kinds[a].native() {
                    // A checked primitive conversion/operation can establish a
                    // native result even when its input was dynamically typed.
                    // The helper already wrote the managed frame: reload clean,
                    // never restart a strict function after a completed effect.
                    let reload = format!("primitive_reload_{pc}");
                    check_status(out, &format!("value_{pc}"), &format!("value_{pc}"), &reload);
                    writeln!(out, "{reload}:\n  ; silicts-internal").unwrap();
                    load_scalar(out, a, analysis.kinds[a], &reload, "primitive_reload_trap");
                    writeln!(out, "  store i1 false, ptr %dirty_{a}\n  br label %{next}").unwrap();
                } else if analysis.buffer_reads[pc] {
                    let reload = format!("buffer_reload_{pc}");
                    check_status(out, &format!("value_{pc}"), &format!("value_{pc}"), &reload);
                    scalar_reload_after_effect(out, id, pc, a, analysis.kinds[a], &next, "buffer");
                } else if matches!(opcode, 40..=43 | 56..=58 | 61..=64) {
                    throw_status(out, pc, &format!("value_{pc}"), block.catch, Some(&next));
                } else {
                    check_status(out, &format!("value_{pc}"), &format!("value_{pc}"), &next);
                }
            }
            Operation::Branch { register, when_false } => {
                writeln!(out, "  %condition_{pc} = call i32 @uvm_aot_condition(ptr %ctx, i32 {register})\n  switch i32 %condition_{pc}, label %condition_trap_{pc} [\n    i32 0, label %pc_{when_false}\n    i32 1, label %{next}\n  ]\ncondition_trap_{pc}:\n  ret i32 2").unwrap();
            }
            Operation::Return { register } => writeln!(out, "  %return_{pc} = call i32 @uvm_aot_return(ptr %ctx, i32 {register})\n  ret i32 %return_{pc}").unwrap(),
            Operation::Throw { register } => {
                writeln!(out, "  %throw_{pc} = call i32 @uvm_aot_throw(ptr %ctx, i32 {register})").unwrap();
                throw_status(out, pc, &format!("throw_{pc}"), block.catch, None);
            }
            Operation::Call { target, destination, arguments } => {
                if analysis.property_reads[pc] {
                    property_scalar_bridge(out, pc, target, destination, arguments, analysis.kinds[destination], &next);
                } else if property_kernels[target].is_some() {
                    crate::property::emit_try(out, pc, target, destination, arguments, &next);
                }
                writeln!(out, "  %prepare_{pc} = call i32 @uvm_aot_prepare_call(ptr %ctx, i32 {target}, i32 {destination}, i32 {arguments})").unwrap();
                check_status(out, &format!("prepare_{pc}"), &format!("prepare_{pc}"), &format!("call_{pc}"));
                writeln!(out, "call_{pc}:\n  %callee_result_{pc} = call i32 @uvm_aot_fn_{target}(ptr %ctx)\n  %finish_{pc} = call i32 @uvm_aot_finish_call(ptr %ctx, i32 %callee_result_{pc})").unwrap();
                let reload = format!("property_reload_{pc}");
                throw_status(out, pc, &format!("finish_{pc}"), block.catch, Some(if analysis.property_reads[pc] { &reload } else { &next }));
                if analysis.property_reads[pc] {
                    scalar_reload_after_effect(out, id, pc, destination, analysis.kinds[destination], &next, "property");
                }
            }
            Operation::Jump { .. } => unreachable!(),
        }
    }
    // Keep structural validity for unreachable bytecode fallthrough, just as in
    // the strict emitter. The package verifier rejects reachable fallthrough.
    writeln!(out, "pc_{}:\n  ; silicts-internal\n  unreachable\nprimitive_reload_trap:\n  ret i32 2\nguard_fallback:\n  %fallback = call i32 @uvm_aot_fn_{id}_strict(ptr %ctx)\n  ret i32 %fallback\n}}", function.blocks.len()).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::{Block, CatchTarget};

    fn function(operations: Vec<Operation>, registers: usize) -> Function {
        Function {
            name: "dirty fixture".into(),
            registers,
            arity: 0,
            captures: 0,
            is_async: false,
            is_generator: false,
            receives_this: false,
            rest_index: None,
            modern_values: true,
            handlers: Vec::new(),
            blocks: operations
                .into_iter()
                .enumerate()
                .map(|(pc, operation)| Block {
                    pc,
                    operation,
                    catch: None,
                })
                .collect(),
        }
    }
    fn constant(a: usize) -> Operation {
        Operation::Value {
            opcode: 0,
            a,
            b: 0,
            c: 0,
        }
    }
    fn effect(a: usize) -> Operation {
        Operation::Value {
            opcode: 18,
            a,
            b: 0,
            c: 0,
        }
    }

    #[test]
    fn liveness_prunes_only_dead_single_writer_scalars() {
        let mut f = function(
            vec![
                constant(0),
                constant(1),
                constant(2),
                effect(1),
                constant(2),
                Operation::Return { register: 1 },
            ],
            3,
        );
        f.arity = 1;
        let pure = [true, true, true, false, true, false];
        let mut dirty = dirty_boundaries(&f, &pure);
        prune_dead_scalar_temporaries(&f, &[Kind::Number; 3], &pure, &[], &mut dirty);
        assert_eq!(dirty[3], [0, 1, 2]);
        f.arity = 0;
        let mut dirty = dirty_boundaries(&f, &pure);
        prune_dead_scalar_temporaries(&f, &[Kind::Number; 3], &pure, &[], &mut dirty);
        assert_eq!(dirty[3], [1, 2]);
        for variant in 0..2 {
            f.is_async = variant == 0;
            f.is_generator = variant == 1;
            let mut dirty = dirty_boundaries(&f, &pure);
            prune_dead_scalar_temporaries(&f, &[Kind::Number; 3], &pure, &[], &mut dirty);
            assert_eq!(dirty[3], [0, 1, 2]);
        }
    }

    #[test]
    fn liveness_preserves_catch_inputs_and_old_throwing_destinations() {
        let mut f = function(
            vec![
                constant(0),
                constant(1),
                Operation::Call {
                    target: 0,
                    destination: 1,
                    arguments: 0,
                },
                Operation::Return { register: 1 },
                effect(0),
                Operation::Return { register: 1 },
            ],
            3,
        );
        f.blocks[2].catch = Some(CatchTarget {
            block: 4,
            register: 2,
        });
        let pure = [true, true, false, false, false, false];
        let mut dirty = dirty_boundaries(&f, &pure);
        prune_dead_scalar_temporaries(&f, &[Kind::Number; 3], &pure, &[], &mut dirty);
        assert_eq!(dirty[2], [0, 1]);
        f.blocks[2].catch = Some(CatchTarget {
            block: 4,
            register: 0,
        });
        f.blocks[4].operation = Operation::Return { register: 1 };
        let mut dirty = dirty_boundaries(&f, &pure);
        prune_dead_scalar_temporaries(&f, &[Kind::Number; 3], &pure, &[], &mut dirty);
        assert!(dirty[2].contains(&0));
    }

    #[test]
    fn liveness_preserves_call_arguments_backedges_and_deferred_reads() {
        let f = function(
            vec![
                constant(0),
                constant(1),
                Operation::Call {
                    target: 0,
                    destination: 2,
                    arguments: 1 | (1 << 16),
                },
                effect(1),
                Operation::Call {
                    target: 1,
                    destination: 3,
                    arguments: 0,
                },
                Operation::Branch {
                    register: 1,
                    when_false: 7,
                },
                Operation::Jump { target: 3 },
                Operation::Return { register: 3 },
            ],
            4,
        );
        let pure = [true, true, false, false, false, false, false, false];
        let deferred = [false, false, true, false, true, false, false, false];
        let mut dirty = dirty_boundaries_with_deferred(&f, &pure, &deferred);
        prune_dead_scalar_temporaries(&f, &[Kind::Number; 4], &pure, &deferred, &mut dirty);
        assert_eq!(dirty[2], [1]);
        assert!(dirty[3].is_empty());
        assert_eq!(dirty[5], [3]);
    }

    #[test]
    fn liveness_keeps_indirect_windows_cells_timers_and_packed_operands() {
        let cases = [
            (
                Operation::Value {
                    opcode: 39,
                    a: 0,
                    b: 1,
                    c: 0,
                },
                vec![0, 1],
            ),
            (
                Operation::Value {
                    opcode: 46,
                    a: 5,
                    b: 2,
                    c: 3 | (1 << 16),
                },
                vec![2, 3],
            ),
            (
                Operation::Call {
                    target: 0,
                    destination: 5,
                    arguments: 1 | (3 << 16),
                },
                vec![1, 2, 3],
            ),
            (
                Operation::Value {
                    opcode: 40,
                    a: 5,
                    b: 2,
                    c: 3 | (2 << 16),
                },
                vec![2, 3, 4],
            ),
            (
                Operation::Value {
                    opcode: 60,
                    a: 5,
                    b: 1,
                    c: 5 | (1 << 8) | (3 << 16),
                },
                vec![1, 3],
            ),
        ];
        for (effect, expected) in cases {
            let f = function(
                vec![
                    constant(0),
                    constant(1),
                    constant(2),
                    constant(3),
                    constant(4),
                    effect,
                    Operation::Return { register: 5 },
                ],
                6,
            );
            let pure = [true, true, true, true, true, false, false];
            let mut dirty = dirty_boundaries(&f, &pure);
            prune_dead_scalar_temporaries(&f, &[Kind::Number; 6], &pure, &[], &mut dirty);
            assert_eq!(dirty[5], expected);
        }
    }

    fn leaf_program(operations: Vec<Operation>, arity: usize) -> Program {
        let mut function = function(operations, 4);
        function.arity = arity;
        Program {
            fingerprint: 0,
            abi_version: uvm_runtime::aot::ABI_VERSION,
            constants: vec![Constant::Primitive { kind: 5, bits: 2 }],
            functions: vec![function],
        }
    }

    #[test]
    fn scalar_kernel_proof_rejects_effects_captures_branches_and_uninitialized_reads() {
        let scalar = vec![
            Operation::Value {
                opcode: 60,
                a: 1,
                b: 0,
                c: 5,
            },
            Operation::Value {
                opcode: 0,
                a: 2,
                b: 0,
                c: 0,
            },
            Operation::Value {
                opcode: 60,
                a: 3,
                b: 1,
                c: 5 | (1 << 8) | (2 << 16),
            },
            Operation::Return { register: 3 },
        ];
        let base = leaf_program(scalar, 1);
        let kernel = kernels(&base)[0]
            .clone()
            .expect("guarded typed scalar prefix");
        assert_eq!(kernel.instructions, 4);
        assert_eq!(kernel.parameter_tags(), [5]);
        assert_eq!(kernel.result_tag(), 5);
        for variant in 0..7 {
            let mut program = base.clone();
            match variant {
                0 => program.functions[0].captures = 1,
                1 => program.functions[0].is_async = true,
                2 => program.functions[0].receives_this = true,
                3 => program.functions[0].rest_index = Some(0),
                4 => program.functions[0].blocks[1].operation = effect(0),
                5 => program.functions[0].blocks[1].operation = Operation::Jump { target: 2 },
                _ => {
                    program.functions[0].blocks[0].operation = Operation::Value {
                        opcode: 60,
                        a: 1,
                        b: 3,
                        c: 5,
                    }
                }
            }
            assert!(kernels(&program)[0].is_none(), "variant {variant}");
        }
        let mut division = base.clone();
        division.functions[0].blocks[2].operation = Operation::Value {
            opcode: 60,
            a: 3,
            b: 1,
            c: 5 | (4 << 8) | (2 << 16),
        };
        assert!(kernels(&division)[0].is_some());
        division.constants[0] = Constant::Primitive { kind: 5, bits: 0 };
        assert!(
            kernels(&division)[0].is_none(),
            "zero divisors must retain runtime traps"
        );
    }

    #[test]
    fn scalar_call_dag_proof_tracks_expanded_cost_depth_and_rejects_recursion() {
        let mut leaf = function(
            vec![
                constant(1),
                Operation::Value {
                    opcode: 4,
                    a: 2,
                    b: 0,
                    c: 1,
                },
                Operation::Return { register: 2 },
            ],
            4,
        );
        leaf.arity = 1;
        let mut wrapper = function(
            vec![
                Operation::Call {
                    target: 0,
                    destination: 1,
                    arguments: 1 << 16,
                },
                Operation::Return { register: 1 },
            ],
            4,
        );
        wrapper.arity = 1;
        let mut program = Program {
            fingerprint: 0,
            abi_version: uvm_runtime::aot::ABI_VERSION,
            constants: vec![Constant::Number(1.0)],
            functions: vec![leaf, wrapper.clone()],
        };
        let proof = kernels(&program);
        assert_eq!(
            (
                proof[0].as_ref().unwrap().instructions,
                proof[0].as_ref().unwrap().depth
            ),
            (3, 1)
        );
        let wrapper_proof = proof[1].as_ref().unwrap();
        assert_eq!(
            (
                wrapper_proof.instructions,
                wrapper_proof.return_pc,
                wrapper_proof.depth
            ),
            (5, 1, 2)
        );
        assert_eq!(wrapper_proof.parameter_tags(), [11]);
        let ir = crate::emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
        assert!(ir.contains("alwaysinline strictfp"));
        assert!(ir.contains("call double @uvm_aot_scalar_kernel_0"));
        for id in 2..9 {
            wrapper.blocks[0].operation = Operation::Call {
                target: id - 1,
                destination: 1,
                arguments: 1 << 16,
            };
            program.functions.push(wrapper.clone());
        }
        let proof = kernels(&program);
        assert_eq!(proof[7].as_ref().unwrap().depth, 8);
        assert!(proof[8].is_none());
        program.functions[0].blocks[0].operation = Operation::Call {
            target: 1,
            destination: 1,
            arguments: 1 << 16,
        };
        assert!(kernels(&program).iter().all(Option::is_none));
    }
    #[test]
    fn deferred_property_scalar_is_flushed_on_success_but_not_on_throw() {
        let mut body = function(
            vec![
                Operation::Call {
                    target: 0,
                    destination: 0,
                    arguments: 0,
                },
                effect(0),
                Operation::Return { register: 0 },
                effect(1),
            ],
            2,
        );
        body.blocks[0].catch = Some(CatchTarget {
            block: 3,
            register: 1,
        });
        let dirty =
            dirty_boundaries_with_deferred(&body, &[false; 4], &[true, false, false, false]);
        assert_eq!(dirty[1], [0]);
        assert!(dirty[2].is_empty());
        assert!(dirty[3].is_empty());
    }
    #[test]
    fn shared_catch_and_normal_successor_preserves_successful_deferred_result() {
        let mut body = function(
            vec![
                Operation::Call {
                    target: 0,
                    destination: 0,
                    arguments: 0,
                },
                effect(0),
                Operation::Return { register: 0 },
            ],
            2,
        );
        body.blocks[0].catch = Some(CatchTarget {
            block: 1,
            register: 1,
        });
        let mut dirty = dirty_boundaries_with_deferred(&body, &[false; 3], &[true, false, false]);
        assert_eq!(
            dirty[1],
            [0],
            "successful scalar result must reach the shared block"
        );
        prune_dead_scalar_temporaries(
            &body,
            &[Kind::Number; 2],
            &[false; 3],
            &[true, false, false],
            &mut dirty,
        );
        assert_eq!(
            dirty[1],
            [0],
            "generic read at shared target requires managed materialization"
        );
        assert!(
            dirty[2].is_empty(),
            "the preceding effect already materializes it"
        );
    }
    #[test]
    fn scalar_kernel_size_cap_and_strict_fallback_keep_original_instructions() {
        let mut operations = vec![constant(0); 127];
        operations.push(Operation::Return { register: 0 });
        let program = leaf_program(operations, 0);
        assert_eq!(kernels(&program)[0].as_ref().unwrap().instructions, 128);
        let mut too_large = program.clone();
        too_large.functions[0].blocks.insert(
            0,
            Block {
                pc: 0,
                operation: constant(0),
                catch: None,
            },
        );
        assert!(kernels(&too_large)[0].is_none());
        let strict = crate::emit_llvm_inner(
            &program,
            "x86_64-pc-windows-msvc",
            false,
            crate::MAX_LLVM_BYTES,
        )
        .unwrap();
        assert!(strict.contains("define i32 @uvm_aot_scalar_adapter_0"));
        assert!(strict.contains("ret i32 4"));
        assert!(!strict.contains("define internal i32 @uvm_aot_scalar_kernel"));
        assert_eq!(strict.matches("call i32 @uvm_aot_tick").count(), 128);
    }

    #[test]
    fn dirty_diamond_unions_writes_and_effects_clear_following_boundaries() {
        let function = function(
            vec![
                constant(0),
                Operation::Branch {
                    register: 1,
                    when_false: 4,
                },
                constant(2),
                Operation::Jump { target: 5 },
                effect(0),
                effect(0),
                Operation::Return { register: 0 },
            ],
            3,
        );
        let dirty = dirty_boundaries(&function, &[true, true, true, true, false, false, false]);
        assert_eq!(dirty[4], vec![0]);
        assert_eq!(dirty[5], vec![0, 2]);
        assert!(dirty[6].is_empty());
    }

    #[test]
    fn backedge_reaches_an_effect_before_the_next_native_write() {
        let function = function(
            vec![
                Operation::Jump { target: 2 },
                effect(0),
                constant(0),
                Operation::Branch {
                    register: 1,
                    when_false: 1,
                },
                Operation::Return { register: 0 },
            ],
            2,
        );
        let dirty = dirty_boundaries(&function, &[true, false, true, true, false]);
        assert_eq!(dirty[1], vec![0]);
        assert_eq!(dirty[4], vec![0]);
    }

    #[test]
    fn caught_calls_start_clean_and_handler_writes_become_dirty() {
        let mut function = function(
            vec![
                constant(0),
                Operation::Call {
                    target: 0,
                    destination: 2,
                    arguments: 0,
                },
                effect(0),
                constant(1),
                effect(1),
                Operation::Return { register: 1 },
            ],
            3,
        );
        function.blocks[1].catch = Some(CatchTarget {
            block: 3,
            register: 2,
        });
        let dirty = dirty_boundaries(&function, &[true, false, false, true, false, false]);
        assert_eq!(dirty[1], vec![0]);
        assert!(dirty[2].is_empty());
        assert_eq!(dirty[4], vec![1]);
        assert!(dirty[5].is_empty());
    }

    #[test]
    fn pending_effects_only_require_checks_after_pure_predecessors() {
        let mut function = function(
            vec![
                effect(0),
                effect(1),
                constant(0),
                Operation::Branch {
                    register: 0,
                    when_false: 6,
                },
                effect(0),
                Operation::Jump { target: 1 },
                effect(0),
                effect(1),
                Operation::Return { register: 0 },
            ],
            2,
        );
        function.blocks[4].catch = Some(CatchTarget {
            block: 7,
            register: 1,
        });
        let pure = [false, false, true, true, false, true, false, false, false];
        assert_eq!(
            pending_boundaries(&function, &pure),
            [false, true, false, true, true, false, true, false, false]
        );
        // A pure branch can require a checkpoint without any dirty scalar.
        assert!(dirty_boundaries(&function, &pure)[1].is_empty());
    }

    #[test]
    fn adjacent_effects_keep_ticks_without_duplicate_zero_checkpoints() {
        let program = leaf_program(
            vec![
                constant(0),
                effect(0),
                effect(0),
                Operation::Return { register: 0 },
            ],
            0,
        );
        let ir = crate::emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
        let fast = ir
            .split("define internal i32 @uvm_aot_fn_0_fast")
            .nth(1)
            .unwrap();
        assert!(fast.contains("%checkpoint_effect_1 = call"));
        assert!(!fast.contains("%checkpoint_effect_2 = call"));
        assert!(!fast.contains("%checkpoint_effect_3 = call"));
        for pc in 1..=3 {
            assert!(fast.contains(&format!("%tick_{pc} = call")));
        }
    }

    #[test]
    fn many_scalar_effect_pairs_keep_native_ir_growth_linear() {
        fn emit(pairs: usize) -> String {
            let mut operations = Vec::new();
            for register in 0..pairs {
                operations.extend([constant(register), effect(register)]);
            }
            operations.push(Operation::Return { register: 0 });
            let program = Program {
                fingerprint: 0,
                abi_version: uvm_runtime::aot::ABI_VERSION,
                constants: vec![Constant::Number(1.0)],
                functions: vec![function(operations, pairs)],
            };
            crate::emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap()
        }
        let small = emit(64);
        let large = emit(128);
        assert!(large.contains("define internal i32 @uvm_aot_fn_0_fast"));
        assert!(
            large.len() < small.len() * 3,
            "IR grew from {} to {} bytes",
            small.len(),
            large.len()
        );
        assert_eq!(large.matches("call i32 @uvm_aot_set_number").count(), 128);
    }
}
