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
    program
        .functions
        .iter()
        .map(|function| {
            if function.is_async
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
            let kinds = infer(program, &prefix, true, &[]);
            let parameters = kinds[..function.arity].to_vec();
            if parameters.iter().any(|kind| !kind.native()) {
                return None;
            }
            let nonzero = nonzero_constants(program, &prefix);
            let mut initialized = vec![false; function.registers];
            initialized[..function.arity].fill(true);
            for block in &prefix.blocks[..last] {
                let Operation::Value { opcode, a, b, c } = block.operation else {
                    return None;
                };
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
                instructions: last + 1,
            })
        })
        .collect()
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
            writeln!(out, "\n; verified pure scalar leaf, {} original instructions\ndefine internal {result_type} @uvm_aot_scalar_kernel_{id}({parameters}) strictfp {{\nentry:", kernel.instructions).unwrap();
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
            for block in &program.functions[id].blocks[..kernel.instructions - 1] {
                emit_scalar(
                    out,
                    block.operation,
                    &kernel.kinds,
                    &program.constants,
                    block.pc,
                );
            }
            let Operation::Return { register } =
                program.functions[id].blocks[kernel.instructions - 1].operation
            else {
                unreachable!()
            };
            writeln!(out, "  ; silicts-pc {}", kernel.instructions - 1).unwrap();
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
fn input_candidates(function: &Function, conversion_guards: bool) -> Vec<Kind> {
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
) -> Vec<Kind> {
    let mut kinds = vec![Kind::Bottom; function.registers];
    let candidates = input_candidates(function, conversion_guards);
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
                    let result = kernels
                        .get(target)
                        .and_then(Option::as_ref)
                        .map_or(Kind::Dynamic, |kernel| kernel.call_kind(arguments, &kinds));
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
}

/// Registers that may have been written natively since the preceding bridge.
/// A generic operation flushes before either its normal or exception edge, so
/// both successors start clean. Runtime dirty guards still handle path joins.
fn dirty_boundaries(function: &Function, pure: &[bool]) -> Vec<Vec<usize>> {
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
        if pure[pc] {
            match block.operation {
                Operation::Value { a, .. } | Operation::Call { destination: a, .. } => {
                    outgoing[a] = true
                }
                _ => {}
            }
        }
        let mut successors = Vec::with_capacity(3);
        match block.operation {
            Operation::Jump { target } => successors.push(target),
            Operation::Branch { when_false, .. } => {
                successors.push(when_false);
                successors.push(pc + 1);
            }
            Operation::Return { .. } | Operation::Throw { .. } => {}
            _ => successors.push(pc + 1),
        }
        if !pure[pc] {
            if let Some(catch) = block.catch {
                successors.push(catch.block);
            }
        }
        for next in successors.into_iter().filter(|next| *next < count) {
            let mut changed = !reached[next];
            reached[next] = true;
            for (destination, source) in incoming[next].iter_mut().zip(&outgoing) {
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

impl Analysis {
    pub(crate) fn with_kernels(
        program: &Program,
        function: &Function,
        kernels: &[Option<Kernel>],
    ) -> Option<Self> {
        let suspends = function
            .blocks
            .iter()
            .any(|block| matches!(block.operation, Operation::Value { opcode: 42, .. }));
        let mut kinds = infer(program, function, false, kernels);
        let unsigned = crate::integer::unsigned_registers(program, function);
        for (kind, unsigned) in kinds.iter_mut().zip(unsigned) {
            if *kind == Kind::Number && unsigned {
                *kind = Kind::UInt32;
            }
        }
        let nonzero = nonzero_constants(program, function);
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
        let dirty_at = dirty_boundaries(function, &pure);
        let reload_slots = function.blocks.iter().enumerate().filter(|(pc, block)| {
            !pure[*pc] && matches!(block.operation, Operation::Value { opcode: 60, a, .. } if kinds[a].native())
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
    for (register, kind) in analysis
        .kinds
        .iter()
        .enumerate()
        .filter(|(_, kind)| kind.native())
    {
        writeln!(out, "  %r{register} = alloca {}\n  %dirty_{register} = alloca i1\n  store i1 false, ptr %dirty_{register}", kind.llvm()).unwrap();
        let reload = function.blocks.iter().enumerate().any(|(pc, block)| !analysis.pure[pc]
            && matches!(block.operation, Operation::Value { opcode: 60, a, .. } if a == register));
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
                    writeln!(out, "  %depth_ok_{pc} = icmp ult i32 %call_depth, 32\n  br i1 %depth_ok_{pc}, label %kernel_call_{pc}, label %kernel_depth_{pc}\nkernel_depth_{pc}:").unwrap();
                    checkpoint(out, id, pc, &format!("depth_{pc}"));
                    writeln!(out, "  %depth_failure_{pc} = call i32 @uvm_aot_call_depth_trap(ptr %ctx, i32 {id}, i32 {pc})\n  ret i32 %depth_failure_{pc}\nkernel_call_{pc}:").unwrap();
                    writeln!(out, "  ; silicts-pc {pc}").unwrap();
                    let first = arguments & 0xffff;
                    let mut parameters = Vec::new();
                    for (i, expected) in kernel.parameters.iter().enumerate() {
                        let register = first + i;
                        let actual = analysis.kinds[register];
                        writeln!(
                            out,
                            "  %kernel_arg_{pc}_{i} = load {}, ptr %r{register}",
                            actual.llvm()
                        )
                        .unwrap();
                        let value = if actual == Kind::UInt32 && *expected == Kind::Number {
                            writeln!(out, "  %kernel_number_{pc}_{i} = uitofp i32 %kernel_arg_{pc}_{i} to double").unwrap();
                            format!("%kernel_number_{pc}_{i}")
                        } else {
                            format!("%kernel_arg_{pc}_{i}")
                        };
                        parameters.push(format!("{} {value}", expected.llvm()));
                    }
                    writeln!(out, "  %kernel_result_{pc} = call {} @uvm_aot_scalar_kernel_{target}({})\n  store {} %kernel_result_{pc}, ptr %r{destination}\n  store i1 true, ptr %dirty_{destination}", kernel.result.llvm(), parameters.join(", "), kernel.result.llvm()).unwrap();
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
        checkpoint(out, id, pc, &format!("effect_{pc}"));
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
                } else if matches!(opcode, 40..=43 | 56..=58) {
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
                if property_kernels[target].is_some() {
                    crate::property::emit_try(out, pc, target, destination, arguments, &next);
                }
                writeln!(out, "  %prepare_{pc} = call i32 @uvm_aot_prepare_call(ptr %ctx, i32 {target}, i32 {destination}, i32 {arguments})").unwrap();
                check_status(out, &format!("prepare_{pc}"), &format!("prepare_{pc}"), &format!("call_{pc}"));
                writeln!(out, "call_{pc}:\n  %callee_result_{pc} = call i32 @uvm_aot_fn_{target}(ptr %ctx)\n  %finish_{pc} = call i32 @uvm_aot_finish_call(ptr %ctx, i32 %callee_result_{pc})").unwrap();
                throw_status(out, pc, &format!("finish_{pc}"), block.catch, Some(&next));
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
