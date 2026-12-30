// SilicTS native scalar analysis and LLVM lowering. Project license not selected.
// Native locals are private to generated code. Only fixed, linked packages with
// a checked target layout can read the published v10 invocation and slot fields.
pub(super) mod budgeted;
#[path = "seq.rs"]
mod seq;
pub(super) mod scaling;
mod fp;
mod arithmetic;
mod machine_plan;
pub(crate) mod bitwise;
pub(crate) mod machine;
mod construct;
mod conversion;
mod flow;
mod indexes;
mod lookup;
mod cursor;
mod cursor_window;
mod insert_run;
mod polls;
mod resume_slots;
mod spills;
mod cells;
mod variable_records;
mod function_loans;
pub(crate) mod calls;
pub(crate) mod bare;
pub(crate) use cells::empty as empty_variable;
pub(crate) use views::keep as keep_view;
mod states;
mod stack_pair;
mod rows;
mod strips;
mod strings;
mod string_switch;
mod string_add;
mod string_writes;
mod texts;
mod unboxed;
mod checked;
mod borrows;
mod refs;
pub(crate) mod keeps;
mod aliases;
mod views;

use crate::ir::{Function, Operation, Program};
use crate::primitive;
use crate::values::{writes, Definition, NativeUses, ResumeLoad, Values};
use crate::{check_status, operation_name};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt::Write;
use uvm_runtime::aot::{Constant, AWAIT_READY_FRESH};

const MAX_PENDING: usize = uvm_runtime::aot::MAX_CHECKPOINT_INSTRUCTIONS as usize;
// Bound optional bridge expansion even for highly branching functions. A
// rejected specialization retains the fully supported strict native emitter.
const MAX_BRIDGE_SLOTS: usize = 4096;

fn guarded_index_read(opcode: u8, b: usize) -> bool {
    opcode == 81 || (opcode == 54 && matches!(b, 7 | 36 | 38..=46))
        || (opcode == 55 && matches!(b, 1 | 163 | 169))
}

fn optional_index_read(opcode: u8, b: usize) -> bool {
    opcode == 83 || (opcode == 55 && matches!(b, 1 | 161 | 214 | 226..=235))
}

/// A completed operation that leaves its result in the frame. Its status has
/// one successor, so the verified kind of the destination holds there. The
/// operations which are not listed can unwind, suspend or resume, or bind
/// their result in another way. The steps of an iterator (214 to 217) keep
/// their flag in the frame, where the plans of whole traversals expect it.
fn frame_result(function: &Function, operation: Operation) -> Option<Kind> {
    let Operation::Value { opcode, a, b, .. } = operation else { return None };
    // An await of a scalar returns its operand. Any other await with a verified
    // result has written the value behind the Promise to the frame.
    let settled = opcode == 42 && !verified_kind(function, b).is_some_and(Kind::native);
    let plain = (settled || matches!(opcode, 35 | 54 | 55 | 84))
        && !guarded_index_read(opcode, b) && !optional_index_read(opcode, b) && !(opcode == 55 && matches!(b, 209 | 214..=217))
        && writes(operation) == [Some(a), None];
    plain.then(|| verified_kind(function, a)).flatten().filter(|kind| kind.native())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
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

// The register verifier uses different IDs from the raw scalar adapter ABI.
// None means there is no proof (including raw IR and dynamic entries).
fn verified_kind(function: &Function, register: usize) -> Option<Kind> {
    let tag = function.verified_tags.get(register).copied().flatten()?;
    Some(rep_kind(usize::from(tag)))
}

// UVM40's dedicated clock opcodes return an exact i64. The SDK's
// zero-argument native import retains its documented binary64 result.
fn clock_kind(function: &Function, opcode: u8) -> Kind {
    if function.bindings.machine_numbers && matches!(opcode, 48 | 49) {
        Kind::Primitive(8)
    } else {
        Kind::Number
    }
}

// UVM40 encodes f64 as zero, which is not a legal primitive width.
fn numeric_kind(function: &Function, code: u8) -> Kind {
    if function.bindings.machine_numbers {
        machine_plan::kind(code)
    } else {
        Kind::Primitive(code)
    }
}

// A successful UVM40 load establishes the result representation. The
// receiver, bounds and byte order are still checked at its original PC.
fn machine_read_kind(opcode: u8, b: usize, c: usize) -> Option<Kind> {
    let code = match (opcode, b, c >> 16) {
        (84, _, 0) if c == 0 => 6,
        (54, 3..=5, 1) | (54, 19, 2) => 6,
        (54, 58..=67, 2) => b - 57,
        (54, 68..=77, 3) => b - 67,
        _ => return None,
    };
    Some(if code == 10 { Kind::Number } else { Kind::Primitive(code as u8) })
}

// FIELD_GET encodes its checked result in the scalar ABI's kind space,
// which differs from the verified register representation IDs.
fn field_kind(operand: usize) -> Kind {
    match (operand >> 16) & 255 {
        1..=10 => Kind::Primitive((operand >> 16) as u8),
        11 => Kind::Number,
        12 => Kind::Bool,
        _ => Kind::Dynamic,
    }
}

fn rep_kind(tag: usize) -> Kind {
    match tag {
        1 => Kind::Number,
        2 => Kind::Bool,
        6..=15 => Kind::Primitive((tag - 5) as u8),
        _ => Kind::Dynamic,
    }
}

/// Only a single-entry prefix of assertions on arguments can be discharged by
/// their loads. Each checks its own argument, in place or into a fresh local.
/// Keep the original order and PCs for charging and failure.
fn entry_checks(function: &Function) -> Option<Vec<(usize, usize)>> {
    if function.verified_tags.is_empty() || function.is_generator {
        return None;
    }
    let mut checks = Vec::new();
    for block in &function.blocks {
        let Operation::Value { opcode: 70, a, b, c } = block.operation else { break };
        // UVM40 encodes machine integers and f32 as reps 6..=14. Both
        // consumers still require exact rep_kind equality before fusion.
        let scalar = matches!(c, 1 | 2) || function.bindings.machine_numbers && matches!(c, 6..=14);
        if (a != b && a < function.arity) || b >= function.arity || !scalar
            || checks.last().is_some_and(|&(prev, _)| prev >= b)
        {
            return None;
        }
        checks.push((b, c));
    }
    let n = checks.len();
    if n == 0 || n > MAX_PENDING
        || function.handlers.iter().any(|handler| handler.catch_pc < n)
        || function.blocks.iter().any(|block| {
            block.catch.is_some_and(|catch| catch.block < n)
                || matches!(block.operation, Operation::Jump { target }
                    | Operation::Branch { when_false: target, .. } if target < n)
        })
    {
        return None;
    }
    Some(checks)
}

/// After the argument loads have performed the prefix, an in-place check has
/// no effect left and one into a fresh local is only its copy. Proofs and
/// emitters must both use this form, or the local stays uninitialized.
fn discharged(operation: Operation) -> Operation {
    match operation {
        Operation::Value { opcode: 70, a, b, .. } if a != b => Operation::Value { opcode: 3, a, b, c: 0 },
        Operation::Value { opcode: 70, .. } => Operation::ProvenUnwrap,
        operation => operation,
    }
}

fn discharge_checks(function: &mut Function, count: usize) {
    for block in &mut function.blocks[..count] {
        block.operation = discharged(block.operation);
    }
}

/// A guardable, nontrapping scalar call DAG derived only from verified operations.
/// Its native body cannot observe frame allocation, receiver, or callback state.
#[derive(Clone)]
pub(crate) struct Kernel {
    kinds: Vec<Kind>,
    parameters: Vec<Kind>,
    /// Parameters whose kind the body also requires under the ordinary
    /// function rules (arithmetic, NOT, primitive operations, an ADD or EQ
    /// with numeric evidence). The others are Numbers only by the kernel rule
    /// for ADD/EQ operands, so a caller guards their arguments only when the
    /// call itself has numeric evidence (see `requirements`).
    required: Vec<bool>,
    result: Kind,
    pub(crate) instructions: usize,
    pub(crate) return_pc: usize,
    live: flow::Reachable,
    /// Variable path length. Private calls carry an instruction accumulator.
    pub(crate) branching: bool,
    shared: bool,
    pub(crate) depth: usize,
}

impl Kernel {
    // Private, reusable kernels can stay out of line. External adapters
    // retain the stable platform ABI. Tiny calls disappear even at -Os.
    pub(crate) fn convention(&self) -> &'static str {
        if self.shared { "fastcc " } else { "" }
    }
    /// A counted adapter also needs an unambiguous diagnostic location.
    /// A child may return through several blocks since its work is already
    /// included in the caller's native counter.
    pub(crate) fn adapter_version(&self, function: &Function) -> Option<u32> {
        let flag = if function.is_async { uvm_runtime::aot::SCALAR_ASYNC } else { 0 };
        if !self.branching {
            return Some(flag | uvm_runtime::aot::SCALAR_KERNEL_VERSION);
        }
        // Leaf adapters encode exactly one pass over their instructions.
        // Keep a larger bounded loop cost private to direct native calls.
        if self.depth == 1 && self.instructions != self.return_pc + 1 {
            return None;
        }
        let single_return = !function.blocks[..self.return_pc].iter()
            .any(|block| matches!(block.operation, Operation::Return { .. }));
        single_return.then_some(flag | uvm_runtime::aot::SCALAR_COUNTED_KERNEL_VERSION)
    }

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
    if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION {
        let mut calls = vec![0usize; result.len()];
        for block in program.functions.iter().flat_map(|f| &f.blocks) {
            if let Operation::Call { target, .. } = block.operation {
                if let Some(sites) = calls.get_mut(target) { *sites += 1; }
            }
        }
        for (kernel, sites) in result.iter_mut().zip(calls) {
            if let Some(kernel) = kernel {
                // The verifier counts expanded callees. Limit duplication
                // across a call DAG as well as across immediate callers.
                kernel.shared = share_kernel(kernel.instructions, sites);
            }
        }
    }
    result
}

fn share_kernel(instructions: usize, sites: usize) -> bool {
    instructions > 12 && sites > 1 && instructions.saturating_mul(sites) > 48
}

fn prove_kernel(program: &Program, id: usize, kernels: &[Option<Kernel>]) -> Option<Kernel> {
    if program.functions[id].is_async { return None; }
    prove_body(program, id, kernels)
}

// An async leaf can return a scalar through a Promise. Only the adapter
// table is extended. Direct native calls must never treat the Promise as
// a raw result, including inside other proven scalar bodies.
pub(crate) fn adapters(program: &Program, direct: &[Option<Kernel>]) -> Vec<Option<Kernel>> {
    direct.iter().enumerate().map(|(id, kernel)| {
        let f = &program.functions[id];
        if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION && f.is_async
            && !f.blocks.iter().any(|b| matches!(
                b.operation, Operation::Value { opcode: 42 | 62 | 63, .. }
            ))
        {
            prove_body(program, id, direct)
        } else {
            kernel.clone()
        }
    }).collect()
}

fn prove_body(program: &Program, id: usize, kernels: &[Option<Kernel>]) -> Option<Kernel> {
    let function = &program.functions[id];
    if function.is_generator
        // Only immutable closure values whose scalar tags were derived
        // from every CLOSURE producer can become adapter parameters.
        || (function.captures != 0 && (program.abi_version != uvm_runtime::aot::TYPED_ABI_VERSION
            || !(0..function.captures).all(|r| verified_kind(function, r).is_some_and(|kind| kind.native()))))
        || function.receives_this
        || function.rest_index.is_some()
        || function.blocks.iter().any(|block| block.catch.is_some())
    {
        return None;
    }
    if function.blocks.is_empty() { return None; }
    let mut live = flow::Reachable::of(function)?;
    let last = live.len() - 1;
    if !matches!(function.blocks[last].operation, Operation::Return { .. })
        || program.abi_version != uvm_runtime::aot::TYPED_ABI_VERSION
            && function.blocks[..last].iter()
                .any(|b| matches!(b.operation, Operation::Branch { .. } | Operation::Jump { .. }))
    {
        return None;
    }
    let mut prefix = function.clone();
    prefix.blocks.truncate(last + 1);
    // A dead jump may target the discarded tail, and a dead write must
    // never supply a type fact to a reachable operation. Normalize only
    // this private inference copy. Emission skips those PCs as well.
    for block in &mut prefix.blocks {
        if !live.contains(block.pc) {
            block.operation = Operation::ProvenUnwrap;
        }
    }
    if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION {
        live.fold_placeholders(program, &mut prefix);
    }
    // The runtime adapter checks exact tags before charging any work, and
    // direct calls prove the same kinds in call_kind. Keep each assertion in
    // the instruction count and reject any other UNBOX in the body below.
    let checks = entry_checks(function).unwrap_or_default();
    discharge_checks(&mut prefix, checks.len());
    // A wrapping cast describes its result, never the input width. Use
    // the discharged in-place check as evidence only inside this adapter
    // proof. Every caller checks the exact tag before taking this path.
    // A later definition would invalidate a register-wide fact.
    for &(reg, tag) in &checks {
        if (6..=14).contains(&tag)
            && prefix.verified_tags.get(reg) == Some(&None)
            && !prefix.blocks.iter().any(|b| crate::values::writes(b.operation).contains(&Some(reg)))
        {
            prefix.verified_tags[reg] = Some(tag as u8);
        }
    }
    let kinds = infer(program, &prefix, Proof::Kernel, kernels, &[]);
    let parameters = kinds[..function.arity].to_vec();
    if parameters.iter().any(|kind| !kind.native())
        || checks.iter().any(|&(reg, tag)| parameters[reg] != rep_kind(tag))
    {
        return None;
    }
    let nonzero = nonzero_constants(program, &prefix);
    let flow::Bounds { instructions, depth, branching } =
        flow::check(program, &prefix, &kinds, &nonzero, kernels, live)?;
    let Operation::Return { register } = prefix.blocks[last].operation else {
        unreachable!()
    };
    let values = Values::new(&prefix);
    let never = never_number(program, &prefix, &values);
    let ordinary = requirements(
        program,
        &prefix,
        &values,
        &never,
        true,
        Proof::Function,
        kernels,
        &[],
        &NumericEvidence::default(),
    );
    let required = parameters
        .iter()
        .enumerate()
        .map(|(register, kind)| {
            verified_kind(function, register) == Some(*kind)
                || checks.iter().any(|&(reg, _)| reg == register)
                || values.entry(register).is_some_and(|value| ordinary[value] == *kind)
        })
        .collect();
    Some(Kernel {
        result: kinds[register],
        kinds,
        parameters,
        required,
        instructions,
        return_pc: last,
        live,
        branching,
        shared: false,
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
                .chain(kernel.branching.then(|| "ptr %pending".to_owned()))
                .collect::<Vec<_>>()
                .join(", ");
            let cc = kernel.convention();
            // Let the target optimizer decide at each larger call site,
            // including constant specialization and the target size profile.
            let inline = if kernel.shared { "" } else { "alwaysinline " };
            writeln!(out, "\n; verified pure scalar call DAG, {} expanded original instructions\ndefine internal {cc}{result_type} @uvm_aot_scalar_kernel_{id}({parameters}) {inline}{{\nentry:", kernel.instructions).unwrap();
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
            let arithmetic = arithmetic::plan(program, &program.functions[id]);
            if kernel.branching {
                flow::emit(
                    out, program, &program.functions[id].blocks[..=kernel.return_pc],
                    &kernel.kinds, kernel.result, kernels, &arithmetic, kernel.live,
                );
                if out.len() > limit { return Err(crate::LLVM_SIZE_ERROR.into()); }
            } else {
                for block in &program.functions[id].blocks[..kernel.return_pc] {
                    let operation = discharged(block.operation);
                    if kernel.live.elided(block.pc) || operation == Operation::ProvenUnwrap {
                        // Dead placeholder or exact checked prefix. Retain the original charge.
                        writeln!(out, "  ; silicts-pc {}", block.pc).unwrap();
                        continue;
                    }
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
                        operation,
                        &kernel.kinds,
                        program,
                        block.pc,
                        None,
                        &program.functions[id].blocks[..block.pc],
                        arithmetic[block.pc],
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
        }
        if kernel.adapter_version(&program.functions[id]).is_none() { continue; }
        writeln!(out, "define i32 @uvm_aot_scalar_adapter_{id}(ptr %arguments, ptr %result) {{\nentry:").unwrap();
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
        if kernel.branching {
            out.push_str("  %callback_work = alloca i32\n  store i32 0, ptr %callback_work\n");
            arguments.push("ptr %callback_work".to_owned());
        }
        writeln!(
            out,
            "  %value = call {}{result_type} @uvm_aot_scalar_kernel_{id}({})",
            kernel.convention(), arguments.join(", ")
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
        let work = if kernel.branching {
            out.push_str("  %charged = load i32, ptr %callback_work\n");
            "%charged"
        } else { "0" };
        writeln!(out, "  store i64 {bits}, ptr %result, align 8\n  %tag = getelementptr {{ i64, i32, i32 }}, ptr %result, i32 0, i32 1\n  store i32 {}, ptr %tag, align 4\n  %reserved = getelementptr {{ i64, i32, i32 }}, ptr %result, i32 0, i32 2\n  store i32 {work}, ptr %reserved, align 4\n  ret i32 0\n}}", kernel.result.tag()).unwrap();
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
    if kernel.branching { parameters.push("ptr %pending".to_owned()); }
    writeln!(out, "  %kernel_result_{pc} = call {}{} @uvm_aot_scalar_kernel_{target}({})\n  store {} %kernel_result_{pc}, ptr %r{destination}\n  store i1 true, ptr %dirty_{destination}", kernel.convention(), kernel.result.llvm(), parameters.join(", "), kernel.result.llvm()).unwrap();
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

/// A compiler default-parameter prologue (`defaultValue` in
/// compiler/library.mjs) whose initializer is one literal:
///
/// ```text
/// pc:   MOVE r, p              pc+3: JUMP_FALSE m -> pc+6
/// pc+1: CONST u, undefined     pc+4: CONST d, literal
/// pc+2: EQ m, p, u             pc+5: MOVE r, d
/// ```
///
/// Recognized only when no instruction or handler writes the parameter and its
/// entry value is read by nothing but `pc` and `pc+2`, so the argument the
/// guard inspected is the value every execution of `pc+2` compares. Its
/// specialization guard then also accepts `undefined`:
/// the managed frame keeps the argument, the native local holds the literal
/// (read only by the `MOVE` at `pc`, which `pc+5` overwrites on that path) and
/// the comparison at `pc+2` reads a native omitted flag, so the prologue still
/// executes, and charges, exactly the interpreter's instructions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DefaultParameter {
    pub(crate) register: usize,
    pub(crate) pc: usize,
    pub(crate) constant: usize,
}

fn default_parameters(
    program: &Program,
    function: &Function,
    values: &Values,
) -> Vec<DefaultParameter> {
    let blocks = &function.blocks;
    let mut result: Vec<DefaultParameter> = Vec::new();
    for pc in 0..blocks.len().saturating_sub(5) {
        let (
            Operation::Value {
                opcode: 3,
                a: binding,
                b: parameter,
                ..
            },
            Operation::Value {
                opcode: 0,
                a: undefined,
                b: undefined_constant,
                ..
            },
            Operation::Value {
                opcode: 9,
                a: missing,
                b: compared,
                c: against,
            },
            Operation::Branch {
                register: condition,
                when_false,
            },
            Operation::Value {
                opcode: 0,
                a: default,
                b: constant,
                ..
            },
            Operation::Value {
                opcode: 3,
                a: target,
                b: source,
                ..
            },
        ) = (
            blocks[pc].operation,
            blocks[pc + 1].operation,
            blocks[pc + 2].operation,
            blocks[pc + 3].operation,
            blocks[pc + 4].operation,
            blocks[pc + 5].operation,
        )
        else {
            continue;
        };
        if parameter >= function.arity
            || compared != parameter
            || against != undefined
            || condition != missing
            || when_false != pc + 6
            || target != binding
            || source != default
            || [binding, undefined, missing, default].contains(&parameter)
            || [undefined, missing, default].contains(&binding)
            || !matches!(
                program.constants.get(undefined_constant),
                Some(Constant::Undefined)
            )
            || !constant_kind(program.constants.get(constant)).native()
            || result.iter().any(|item| item.register == parameter)
        {
            continue;
        }
        let Some(entry) = values.entry(parameter) else {
            continue;
        };
        let written = blocks.iter().any(|block| {
            block.catch.is_some_and(|catch| catch.register == parameter)
                || writes(block.operation).contains(&Some(parameter))
        });
        if written {
            continue;
        }
        if values.read(pc, parameter) != Some(entry)
            || values.read(pc + 2, parameter) != Some(entry)
            || values
                .uses()
                .any(|(at, _, value)| value == entry && at != pc && at != pc + 2)
        {
            continue;
        }
        result.push(DefaultParameter {
            register: parameter,
            pc,
            constant,
        });
    }
    result
}

/// Values that never hold a Number (greatest fixed point over their
/// definitions): non-numeric literals (undefined, null, Boolean, string and
/// other non-number constants), Boolean results (EQ/LT/LE/NOT and primitive
/// comparisons), TEXT, ADD with such an operand (string concatenation or a
/// trap) and copies of these. Parameters, catch values and every other
/// operation may hold a Number. Uninitialized registers trap when read, so
/// their entry definitions are neutral.
fn never_number(program: &Program, function: &Function, values: &Values) -> Vec<bool> {
    let definitions = values.definitions(function);
    let mut never = vec![true; values.len()];
    loop {
        let mut changed = false;
        for &(definition, value) in &definitions {
            if !never[value] {
                continue;
            }
            let operand = |pc: usize, register: usize| {
                values.read(pc, register).is_some_and(|value| never[value])
            };
            let holds = match definition {
                Definition::Entry(register) => register >= function.arity
                    || verified_kind(function, register).is_some_and(|kind| kind != Kind::Number),
                Definition::Catch(_) => false,
                Definition::Instruction(_, 1) => false,
                Definition::Instruction(pc, _) => match function.blocks[pc].operation {
                    Operation::Value { opcode: 0, b, .. } => matches!(
                        program.constants.get(b),
                        Some(
                            Constant::Undefined
                                | Constant::Null
                                | Constant::Bool(_)
                                | Constant::String(_)
                                | Constant::BigInt(_)
                                | Constant::RegExp(_)
                                | Constant::JsonSchema(_)
                                | Constant::RecordLayout(..)
                                | Constant::Symbol(_)
                        )
                    ),
                    Operation::KnownTagTest { .. } | Operation::Value { opcode: 68 | 72 | 85, .. } => true,
                    Operation::Value { opcode: 73, c, .. } => field_kind(c) != Kind::Number,
                    Operation::Value { opcode: 3, b, .. } => operand(pc, b),
                    Operation::Value {
                        opcode: 4, b, c, ..
                    } => operand(pc, b) || operand(pc, c),
                    Operation::Value {
                        opcode: 9..=12 | 17,
                        ..
                    } => true,
                    Operation::Value { opcode: 60, c, .. } => {
                        primitive::comparison(primitive::decode(c).1)
                    }
                    _ => false,
                },
            };
            if !holds {
                never[value] = false;
                changed = true;
            }
        }
        if !changed {
            return never;
        }
    }
}

struct Contracts {
    inputs: BTreeMap<usize, usize>,
    reads: BTreeMap<usize, usize>,
}

/// Exact Number checks are evidence for ambiguous ADD and EQ, even when
/// neither operand is a literal. They cannot by themselves establish a
/// native register. The successful load and consumer still have to agree.
#[derive(Default)]
struct NumericEvidence {
    native_strings: bool,
    /// The calls that can leave their scalar result in a native local.
    calls: Vec<bool>,
    contracts: Option<Contracts>,
    defaults: OptionalReads,
    parameters: Vec<usize>,
    reads: Vec<usize>,
    checked_kinds: BTreeMap<usize, Kind>,
}

impl NumericEvidence {
    fn entry(checks: &[(usize, usize)]) -> Self {
        Self {
            native_strings: false,
            calls: Vec::new(),
            contracts: None,
            defaults: OptionalReads::new(),
            parameters: checks.iter().filter_map(|&(reg, tag)| (tag == 1).then_some(reg)).collect(),
            reads: Vec::new(),
            checked_kinds: BTreeMap::new(),
        }
    }

    fn with_reads(mut self, reads: &BTreeMap<usize, (usize, usize)>) -> Self {
        for (&pc, &(_, tag)) in reads {
            if tag == 1 { self.reads.push(pc - 1); }
            self.checked_kinds.insert(pc - 1, rep_kind(tag));
        }
        self
    }
}

/// Values speculated to be numbers (greatest fixed point): number literals,
/// SUB/MUL/DIV/MOD/NEG results, ADD with a speculated operand and no
/// never-number operand, number-result scalar kernel calls whose Number
/// arguments the callee requires or that are themselves speculated or
/// required to be numbers, copies of these,
/// parameters of default-parameter prologues with a number literal, and
/// parameters, field reads and indexed binary reads that are required to be
/// numbers. This only selects which comparisons and additions speculate;
/// every speculation stays behind an exact runtime-kind guard.
#[allow(clippy::too_many_arguments)]
fn speculated_numbers(
    program: &Program,
    function: &Function,
    values: &Values,
    definitions: &[(Definition, usize)],
    never: &[bool],
    need: &[Kind],
    kernels: &[Option<Kernel>],
    properties: &[Option<uvm_runtime::aot::PropertyKernel>],
    evidence: &NumericEvidence,
) -> Vec<bool> {
    let mut number = vec![true; values.len()];
    loop {
        let mut changed = false;
        for &(definition, value) in definitions {
            if !number[value] {
                continue;
            }
            let operand = |pc: usize, register: usize, facts: &[bool]| {
                values.read(pc, register).is_some_and(|value| facts[value])
            };
            let required = need[value] == Kind::Number;
            let holds = match definition {
                Definition::Entry(register) => {
                    register >= function.arity || required || evidence.parameters.contains(&register)
                        || verified_kind(function, register) == Some(Kind::Number)
                }
                Definition::Catch(_) | Definition::Instruction(_, 1) => false,
                Definition::Instruction(pc, _) if evidence.reads.binary_search(&pc).is_ok() => true,
                Definition::Instruction(pc, _) => match bitwise::decode(function.blocks[pc].operation) {
                    Operation::Value { opcode: 0, b, .. } => {
                        matches!(program.constants.get(b), Some(Constant::Number(_)))
                    }
                    Operation::Value { opcode: 73, c, .. } => field_kind(c) == Kind::Number,
                    Operation::Value { opcode: 3, b, .. } => operand(pc, b, &number),
                    Operation::Value {
                        opcode: 4, b, c, ..
                    } => {
                        !operand(pc, b, never)
                            && !operand(pc, c, never)
                            && (operand(pc, b, &number) || operand(pc, c, &number))
                    }
                    Operation::Value {
                        opcode: 5..=8 | 13 | 90..=96, ..
                    } => true,
                    Operation::Value { opcode, b, .. } if guarded_index_read(opcode, b) => {
                        !properties.is_empty() && required
                    }
                    Operation::Call { destination, .. }
                        if verified_kind(function, destination) == Some(Kind::Number) => true,
                    Operation::Call {
                        target, arguments, ..
                    } => {
                        properties
                            .get(target)
                            .and_then(Option::as_ref)
                            .is_some_and(|kernel| kernel.operation == 1)
                            && required
                            || kernels
                                .get(target)
                                .and_then(Option::as_ref)
                                .is_some_and(|kernel| {
                                    // Only a call that will run natively
                                    // returns a Number: every Number argument
                                    // the callee does not itself require must
                                    // have numeric evidence of its own, so
                                    // speculating on the result never guards
                                    // the arguments it was derived from.
                                    let first = arguments & 0xffff;
                                    kernel.result == Kind::Number
                                        && arguments >> 16 == kernel.parameters.len()
                                        && kernel.parameters.iter().enumerate().all(
                                            |(index, kind)| {
                                                *kind != Kind::Number
                                                    || kernel.required[index]
                                                    || operand(pc, first + index, &number)
                                                    || values.read(pc, first + index).is_some_and(
                                                        |value| need[value] == Kind::Number,
                                                    )
                                            },
                                        )
                                })
                    }
                    _ => false,
                },
            };
            if !holds {
                number[value] = false;
                changed = true;
            }
        }
        if !changed {
            return number;
        }
    }
}

/// What an inference proves.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Proof {
    /// A pure scalar kernel. Its arguments are checked exactly before any
    /// charge or effect: the raw adapter declines a mismatch, which keeps the
    /// ordinary call, and a native caller inlines it only for matching native
    /// arguments. A kernel speculation therefore never restarts strict code,
    /// so every ADD and EQ operand (except next to a never-number operand)
    /// may be required to be a Number.
    Kernel,
    /// An ordinary function's fast body, whose failed parameter guard
    /// restarts the strict copy and whose failed read guard continues in it.
    Function,
}

/// Use requirements per value, derived from operations and checked without
/// effects at entry (parameters) or after a completed read. A requirement is
/// a specialization guard, never a claim that a TypeScript annotation makes a
/// dynamic caller trustworthy. Rules:
///
/// - SUB, MUL, DIV, MOD and NEG operands: Number. LT and LE operands: Number
///   unless an operand never holds a Number (the VM orders only numbers,
///   native primitives and BigInts and traps on every other kind).
/// - ADD and EQ (also string concatenation and string, object, null and
///   undefined equality): nothing when an operand never holds a Number.
///   Otherwise, in a kernel proof, Number on both operands; in a function,
///   Number on both only when one of them is speculated or required to be a
///   Number (for ADD, also when its result is required to be a Number).
/// - NOT and branch conditions: Bool. Primitive operations: their exact kinds.
/// - Scalar kernel call arguments: their parameter kinds. In a function, a
///   parameter the callee does not itself require (`Kernel::required`)
///   follows the ADD rule across the call: its argument is required only when
///   no Number argument never holds a Number and some Number argument is
///   speculated or required to be a Number, or the call's Number result is
///   required to be a Number. Otherwise the call stays managed and the
///   adapter declines non-numbers at run time.
/// - A MOVE passes its destination value's requirement to its source value.
///
/// Requirements belong to values, not registers, so a reused register never
/// passes one value's requirement to another (see values.rs).
#[allow(clippy::too_many_arguments)]
fn requirements(
    program: &Program,
    function: &Function,
    values: &Values,
    never: &[bool],
    conversion_guards: bool,
    proof: Proof,
    kernels: &[Option<Kernel>],
    properties: &[Option<uvm_runtime::aot::PropertyKernel>],
    evidence: &NumericEvidence,
) -> Vec<Kind> {
    let definitions = values.definitions(function);
    let mut need = vec![Kind::Bottom; values.len()];
    // Requirements only grow (each value at most Bottom -> kind -> Dynamic)
    // and speculation only grows with them; the bound merely caps work.
    for _ in 0..64 {
        let number = speculated_numbers(
            program,
            function,
            values,
            &definitions,
            never,
            &need,
            kernels,
            properties,
            evidence,
        );
        let mut grew = false;
        loop {
            let mut changed = false;
            for (pc, block) in function.blocks.iter().enumerate() {
                let value = |register: usize| values.read(pc, register);
                let never_number = |register: usize| value(register).is_some_and(|v| never[v]);
                let numeric = |register: usize, need: &[Kind]| {
                    value(register).is_some_and(|v| number[v] || need[v] == Kind::Number)
                };
                let mut require = |register: usize, kind: Kind, need: &mut Vec<Kind>| {
                    if let Some(v) = value(register) {
                        let joined = need[v].join(kind);
                        if joined != need[v] {
                            need[v] = joined;
                            changed = true;
                        }
                    }
                };
                match bitwise::decode(block.operation) {
                    Operation::Value {
                        opcode: 5..=8 | 90..=92 | 94..=96,
                        b,
                        c,
                        ..
                    } => {
                        require(b, Kind::Number, &mut need);
                        require(c, Kind::Number, &mut need);
                    }
                    Operation::Value {
                        opcode: 10 | 11,
                        b,
                        c,
                        ..
                    } if !never_number(b) && !never_number(c) => {
                        require(b, Kind::Number, &mut need);
                        require(c, Kind::Number, &mut need);
                    }
                    Operation::Value {
                        opcode: opcode @ (4 | 9),
                        b,
                        c,
                        ..
                    } if !never_number(b) && !never_number(c) => {
                        let result = opcode == 4 && need[values.written(pc, 0)] == Kind::Number;
                        if proof == Proof::Kernel
                            || result
                            || numeric(b, &need)
                            || numeric(c, &need)
                        {
                            require(b, Kind::Number, &mut need);
                            require(c, Kind::Number, &mut need);
                        }
                    }
                    Operation::Value { opcode: 72, b, c, .. }
                        if function.bindings.machine_numbers =>
                    {
                        // A closed record may be the sole consumer of a typed
                        // parameter. Demand its native representation through
                        // the argument MOVEs only with independent slot proofs.
                        let Some(Constant::RecordLayout(fields, _)) = program.constants.get(b) else { continue };
                        if fields.len() + 1 != c >> 16 || fields.iter().any(|(_, tag)| !(1..=12).contains(tag)) {
                            continue;
                        }
                        for (i, (_, tag)) in fields.iter().enumerate() {
                            let reg = (c & 0xffff) + i + 1;
                            let kind = field_kind(usize::from(*tag) << 16);
                            if verified_kind(function, reg) == Some(kind) {
                                require(reg, kind, &mut need);
                            }
                        }
                    }
                    Operation::Value { opcode: 74, a, c, .. }
                        if verified_kind(function, a) == Some(field_kind(c)) => {
                        require(a, field_kind(c), &mut need);
                    }
                    Operation::Value { opcode: 54, b: 37 | 47..=55 | 57, c, .. }
                        if function.bindings.machine_numbers && c >> 16 == 3 =>
                    {
                        // A fill parameter may have no arithmetic users. Pass
                        // its verified demand back through the staging MOVEs.
                        // A view selector alone never proves its source type.
                        let slot = (c & 0xffff) + 2;
                        if let Some(kind @ (Kind::Primitive(1..=9) | Kind::Number)) = verified_kind(function, slot) {
                            require(slot, kind, &mut need);
                        }
                    }
                    Operation::Value { opcode: 12, b, .. } => require(b, Kind::Bool, &mut need),
                    Operation::Value { opcode: 13 | 93, b, .. } => require(b, Kind::Number, &mut need),
                    Operation::Value { opcode: 55, b: 32 | 35 | 96 | 104 | 111 | 112 | 113, c, .. }
                        if c >> 16 == 1 && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION =>
                    {
                        let input = c & 0xffff;
                        if let Some(kind) = verified_kind(function, input).filter(|k| k.native()) {
                            require(input, kind, &mut need);
                        }
                    }
                    Operation::Value {
                        opcode: 60, b, c, ..
                    } => {
                        let (kind, operation, right) = primitive::decode(c);
                        // A conversion's destination is not evidence of its input
                        // kind. Prefer the verified source kind to an identity guard.
                        let source = verified_kind(function, b);
                        if function.bindings.machine_numbers {
                            // Conversions, mixed comparisons and shift counts can have
                            // distinct source and result kinds. A destination proves none.
                            let operand = machine_plan::kind(kind);
                            let left = if matches!(operation, 0 | 16..=19) { source } else { Some(operand) };
                            if let Some(k) = left.filter(|k| k.native()) { require(b, k, &mut need); }
                            if !primitive::unary(operation) {
                                let input = if matches!(operation, 23..=25) {
                                    // A mixed comparison encodes only the left kind. On
                                    // the right an exact f64 entry/read guard can supply
                                    // the missing evidence through MOVE chains. Keep the
                                    // normal checked load and reject conflicting demands.
                                    verified_kind(function, right).or_else(|| {
                                        (!never_number(right) && numeric(right, &need)).then_some(Kind::Number)
                                    })
                                } else if matches!(operation, 10 | 11) {
                                    verified_kind(function, right)
                                } else { Some(operand) };
                                if let Some(k) = input.filter(|k| k.native()) { require(right, k, &mut need); }
                            }
                        } else if let Some(input) = source.filter(|&k| {
                            operation == 0 && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
                                && conversion::total(k, Kind::Primitive(kind))
                        }) {
                            require(b, input, &mut need);
                        } else if operation != 0 || conversion_guards
                            || source == Some(Kind::Primitive(kind))
                        {
                            require(b, Kind::Primitive(kind), &mut need);
                            if !primitive::unary(operation) {
                                require(right, Kind::Primitive(kind), &mut need);
                            }
                        }
                    }
                    Operation::Value { opcode: 3, b, .. } => {
                        let kind = need[values.written(pc, 0)];
                        if kind != Kind::Bottom {
                            require(b, kind, &mut need);
                        }
                    }
                    Operation::Call {
                        target, arguments, ..
                    } => {
                        if let Some(callee) = kernels.get(target).and_then(Option::as_ref) {
                            let first = arguments & 0xffff;
                            if arguments >> 16 == callee.parameters.len() {
                                let numbers = || {
                                    callee
                                        .parameters
                                        .iter()
                                        .enumerate()
                                        .filter(|(_, kind)| **kind == Kind::Number)
                                        .map(|(index, _)| first + index)
                                };
                                let evidence = numbers().all(|register| !never_number(register))
                                    && (callee.result == Kind::Number
                                        && need[values.written(pc, 0)] == Kind::Number
                                        || numbers().any(|register| numeric(register, &need)));
                                for (index, kind) in callee.parameters.iter().enumerate() {
                                    if proof == Proof::Kernel || callee.required[index] || evidence
                                    {
                                        require(first + index, *kind, &mut need);
                                    }
                                }
                            }
                        }
                    }
                    Operation::Branch { register, .. } => require(register, Kind::Bool, &mut need),
                    _ => {}
                }
            }
            if !changed {
                break;
            }
            grew = true;
        }
        if !grew {
            break;
        }
    }
    need
}

/// Whole-function inference result: native kinds per register and the
/// recognized default-parameter prologues whose parameters stay native.
pub(crate) struct Inference {
    checked_defaults: OptionalReads,
    kinds: Vec<Kind>,
    defaults: Vec<DefaultParameter>,
}

/// Monotone whole-function type proof. Every definition of a native register
/// must agree. Checked inputs seed the proof; catch destinations and general
/// operation results remain dynamic. Source annotations are never trusted.
fn infer(
    program: &Program,
    function: &Function,
    proof: Proof,
    kernels: &[Option<Kernel>],
    properties: &[Option<uvm_runtime::aot::PropertyKernel>],
) -> Vec<Kind> {
    infer_values(program, function, proof, kernels, properties, &OptionalReads::new(), NumericEvidence::default()).kinds
}

/// `infer` with the recognized default-parameter prologues. Scalar kernels
/// receive native arguments, which cannot be omitted, so they never recognize
/// one. Kernel inputs may also speculate on the exact kind a primitive
/// conversion accepts; function parameters keep the narrower rule.
fn infer_values(
    program: &Program,
    function: &Function,
    proof: Proof,
    kernels: &[Option<Kernel>],
    properties: &[Option<uvm_runtime::aot::PropertyKernel>],
    optional: &OptionalReads,
    mut evidence: NumericEvidence,
) -> Inference {
    let conversion_guards = proof == Proof::Kernel;
    let mut kinds = vec![Kind::Bottom; function.registers];
    let values = Values::new(function);
    let never = never_number(program, function, &values);
    // Structural prologues: the parameter's literal is a Number fact of the
    // bytecode, like a number operand, so it may seed speculation.
    let prologues = if proof == Proof::Function {
        default_parameters(program, function, &values)
    } else {
        Vec::new()
    };
    evidence.parameters.extend(prologues
        .iter()
        .filter(|default| {
            matches!(
                program.constants.get(default.constant),
                Some(Constant::Number(_))
            )
        })
        .map(|default| default.register));
    let candidates = requirements(
        program,
        function,
        &values,
        &never,
        conversion_guards,
        proof,
        kernels,
        properties,
        &evidence,
    );
    // A read can speculate on the exact kind accepted by a subsequent identity
    // conversion: mismatches continue at that conversion in strict code. Entry
    // parameter guards retain their narrower, existing inference rules.
    let read_candidates = if conversion_guards {
        candidates.clone()
    } else {
        requirements(
            program,
            function,
            &values,
            &never,
            true,
            proof,
            kernels,
            properties,
            &evidence,
        )
    };
    let parameter = |register: usize| {
        let candidate = values.entry(register).map_or(Kind::Bottom, |value| candidates[value]);
        if let Some(contracts) = &evidence.contracts {
            if let Some(tag) = contracts.inputs.get(&register) {
                return rep_kind(*tag);
            }
            if verified_kind(function, register) != Some(candidate) { return Kind::Dynamic; }
        }
        match verified_kind(function, register) {
            // A forwarding or identity kernel can have no arithmetic from
            // which to infer a signature. Native callers already hold the
            // verified argument, so no managed load is required in a kernel.
            Some(kind) if proof == Proof::Kernel => kind,
            // A parameter that is only copied, usually into the arguments of
            // another call, has no arithmetic either. One native load replaces
            // a runtime copy per use.
            Some(kind) if candidate == Kind::Bottom && kind.native() && !function.is_generator
                && function.blocks.iter().enumerate().any(|(pc, block)| {
                    matches!(block.operation, Operation::Value { opcode: 3, b, .. } if b == register)
                        && values.read(pc, register) == values.entry(register)
                }) => kind,
            Some(kind) if kind != candidate => Kind::Dynamic,
            _ => candidate,
        }
    };
    let read = |pc: usize| match optional.get(&pc) {
        Some(contract) => rep_kind(contract.tag),
        None => {
            if let Some(contracts) = &evidence.contracts {
                if let Some(tag) = contracts.reads.get(&pc) {
                    return rep_kind(*tag);
                }
                match function.blocks[pc].operation {
                    Operation::Call { target, .. } if properties.get(target).is_some_and(Option::is_none) => {}
                    operation if frame_result(function, operation).is_some() => {}
                    _ => return Kind::Dynamic,
                }
            }
            // A private SEQ_GET + UNBOX proves the source width even when
            // its sole consumer is e.g. u32.wrap, which accepts any number.
            // Keep the check at the original PC and only type its success edge.
            if function.bindings.machine_numbers
                && matches!(function.blocks[pc].operation, Operation::Value { opcode: 81, .. })
            {
                if let Some(&source @ (Kind::Number | Kind::Primitive(1..=9))) = evidence.checked_kinds.get(&pc) {
                    return source;
                }
            }
            // A packed read with an in-place UNBOX establishes its source
            // width even if the only consumer asks for a wider primitive.
            // Keep the original read and mismatch trap, widening afterwards.
            if let Some(&source @ Kind::Primitive(_)) = evidence.checked_kinds.get(&pc) {
                if let (Operation::Value { opcode: 54, a, b: 36, .. },
                        Some(Operation::Value { opcode: 60, b, c, .. })) =
                    (function.blocks[pc].operation, function.blocks.get(pc + 2).map(|b| b.operation))
                {
                    let (dest, operation, _) = primitive::decode(c);
                    if a == b && operation == 0 && conversion::total(source, numeric_kind(function, dest)) {
                        return source;
                    }
                }
            }
            read_candidates[values.written(pc, 0)]
        }
    };
    // An element store of a compact list takes the result of a call from its
    // local. A list with another representation still reads the frame.
    let mut listed = vec![false; function.registers];
    if function.bindings.primitive_lists {
        for block in &function.blocks {
            if let Operation::Value { opcode: 82, c, .. } = block.operation { listed[c] = true; }
        }
    }
    // Arity already includes captured arguments, receiver and rest slots.
    for (register, kind) in kinds.iter_mut().enumerate().take(function.arity) {
        let candidate = parameter(register);
        *kind = if candidate.native() {
            candidate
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
    if function.is_generator {
        // generator_step supplies two distinct writes on every re-entry after
        // YIELD, including delegated yields. next/throw/return payloads may be
        // arbitrary objects. The resume reason is exactly Number(0 | 1 | 2).
        // Join with every other definition, including parameters and catches.
        for block in &function.blocks {
            if let Operation::Value { opcode: 63, a, c, .. } = block.operation {
                kinds[a] = Kind::Dynamic;
                let reason = c & 0xffff;
                kinds[reason] = kinds[reason].join(Kind::Number);
            }
        }
    }
    let defaults: Vec<_> = prologues
        .into_iter()
        .filter(|default| {
            parameter(default.register) == constant_kind(program.constants.get(default.constant))
        })
        .collect();
    let chain = proof == Proof::Function && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
        && scalar_chain_source(function);
    // Every register can change at most twice (bottom -> scalar -> dynamic).
    // Scanning again propagates both scalar facts and their invalidation.
    loop {
        let mut changed = false;
        for block in &function.blocks {
            let (destination, result) = match bitwise::decode(block.operation) {
                Operation::KnownTagTest { destination, .. } => (destination, Kind::Bool),
                Operation::Value { opcode, a, b, c } => {
                    let result = match opcode {
                        0 => constant_kind(program.constants.get(b)),
                        1 if evidence.native_strings && proof == Proof::Function =>
                            states::result(function, a, b).unwrap_or(Kind::Dynamic),
                        38 if evidence.native_strings && proof == Proof::Function =>
                            cells::result(function, a, b).unwrap_or(Kind::Dynamic),
                        9..=12 | 55 | 68 | 84..=86 if evidence.native_strings
                            && strings::read(function, block.operation).is_some() => {
                            // Only an always-scalar destination can defer the
                            // store. A mixed owner still requires managed assignment.
                            let kind = match opcode {
                                9..=12 | 68 | 85 => Kind::Bool,
                                86 => verified_kind(function, a).unwrap_or(Kind::Dynamic),
                                55 if b != 64 => verified_kind(function, a).unwrap_or(Kind::Dynamic),
                                _ if function.bindings.machine_numbers => Kind::Primitive(6),
                                _ => Kind::Number,
                            };
                            if verified_kind(function, a) == Some(kind) { kind } else { Kind::Dynamic }
                        }
                        3 => kinds[b],
                        // A number, boolean or primitive cannot adopt a thenable.
                        // The normal continuation has the exact input bits even
                        // when the caller must suspend and re-enter via its frame.
                        42 if proof == Proof::Function && function.is_async
                            && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
                            && (chain || verified_kind(function, b).is_some_and(Kind::native)) => {
                                match kinds[b] {
                                    Kind::Bottom => Kind::Bottom,
                                    kind if chain && kind.native() => kind,
                                    kind if Some(kind) == verified_kind(function, b) => kind,
                                    _ => Kind::Dynamic,
                                }
                            }
                        // The checked producer guarantees the exact kind on
                        // success. Raw/legacy IR keeps using the managed result.
                        73 if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION => field_kind(c),
                        // A packed read gets its kind from the adjacent exact
                        // check below, never from its selector alone.
                        54 | 84 if proof == Proof::Function && function.bindings.machine_numbers
                            && !guarded_index_read(opcode, b)
                            && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION =>
                            machine_read_kind(opcode, b, c).unwrap_or(Kind::Dynamic),
                        35 | 48 | 49 if function.clock_binding(block.operation).is_some() && proof == Proof::Function
                            && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION => clock_kind(function, opcode),
                        // Every successful numeric Buffer/DataView read is a
                        // Number. The managed operation still checks its input.
                        54 if b == 26 && c >> 16 == 4 && proof == Proof::Function
                            && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION => Kind::Number,
                        55 if matches!(b, 96 | 104 | 111 | 112 | 113) && c >> 16 == 1
                            && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION =>
                            fp::unary_result(b, kinds[c & 0xffff], program.machine_numbers()),
                        // TRUTHY of an exact scalar is a native comparison. A
                        // later conflicting input revokes the whole chain.
                        55 if b == 32 && c >> 16 == 1 && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION =>
                            match kinds[c & 0xffff] {
                                Kind::Bottom => Kind::Bottom,
                                kind if kind.native() => Kind::Bool,
                                _ => Kind::Dynamic,
                            },
                        // A direct Number conversion needs a native input.
                        // Revoke the result as soon as any input becomes dynamic.
                        55 if b == 35 && c >> 16 == 1 && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION =>
                            match kinds[c & 0xffff] {
                                Kind::Bottom => Kind::Bottom,
                                kind if conversion::total(kind, Kind::Number) => Kind::Number,
                                _ => Kind::Dynamic,
                            },
                        55 if b == 213 && c >> 16 == 2 && proof == Proof::Function
                            && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION =>
                            verified_kind(function, a).filter(|k|
                                matches!(k, Kind::Number | Kind::Primitive(1..=9))).unwrap_or(Kind::Dynamic),
                        55 if b == 218 && c >> 16 == 1
                            && proof == Proof::Function
                            && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
                            && verified_kind(function, a) == Some(Kind::Number) => Kind::Number,
                        55 if b == 211 && c >> 16 == 2 && proof == Proof::Function
                            && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
                            && verified_kind(function, a) == Some(Kind::Primitive(1)) => Kind::Primitive(1),
                        // Only the adjacent exact check proves the projected kind.
                        // An arbitrary parse can also produce an object.
                        55 if b == 209 => evidence.checked_kinds.get(&block.pc).copied().unwrap_or(Kind::Dynamic),
                        68 if evidence.defaults.contains_key(&block.pc) => Kind::Bool,
                        70 if block.pc >= 4 && evidence.defaults.contains_key(&(block.pc - 4)) => rep_kind(c),
                        // A check into another register either traps or gives
                        // it the exact kind, also where the input stays opaque:
                        // a checked parameter, or the cold edge of a private
                        // async producer after resuming. Keep the check at its
                        // original PC. The result can join other definitions
                        // of the same native local.
                        70 if proof == Proof::Function
                            && function.bindings.machine_numbers && a != b
                            && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
                            && verified_kind(function, a) == Some(rep_kind(c)) => rep_kind(c),
                        // The omitted test of a recognized default-parameter
                        // prologue reads the guard's native omitted flag.
                        9 if defaults.iter().any(|default| default.pc + 2 == block.pc) => {
                            match kinds[b] {
                                Kind::Bottom => Kind::Bottom,
                                kind if kind.native() => Kind::Bool,
                                _ => Kind::Dynamic,
                            }
                        }
                        4..=8 | 90..=92 | 94..=96 => binary_type(kinds[b], kinds[c], Kind::Number, false),
                        9 => binary_type(kinds[b], kinds[c], Kind::Bool, true),
                        10 | 11 => binary_type(kinds[b], kinds[c], Kind::Bool, false),
                        12 => unary_type(kinds[b], Kind::Bool, Kind::Bool),
                        13 | 93 => unary_type(kinds[b], Kind::Number, Kind::Number),
                        60 => {
                            let (kind, operation, _) = primitive::decode(c);
                            if primitive::comparison(operation) {
                                Kind::Bool
                            } else {
                                numeric_kind(function, kind)
                            }
                        }
                        // Run the checked read once. A mismatched kind resumes
                        // strict execution at the next instruction, never the read.
                        _ if optional_index_read(opcode, b) && optional.contains_key(&block.pc) => read(block.pc),
                        _ if guarded_index_read(opcode, b)
                            && !properties.is_empty()
                            && read(block.pc).native() => {
                            read(block.pc)
                        }
                        // Only a successful write can establish a result kind.
                        _ if crate::values::writes(block.operation)[0].is_none() => continue,
                        _ => Kind::Dynamic,
                    };
                    // Take any other verified result from the frame, but only
                    // if native code needs that kind. It costs one read.
                    let known = result == Kind::Dynamic && proof == Proof::Function
                        && function.bindings.machine_numbers
                        && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
                        && frame_result(function, block.operation) == Some(read(block.pc));
                    (a, if known { read(block.pc) } else { result })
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
                    let result = if property_get && read(block.pc).native() {
                        // This is a guarded candidate, not a static type proof.
                        // The post-call bridge deopts at the next PC on mismatch.
                        read(block.pc)
                    } else {
                        let result = kernels
                            .get(target)
                            .and_then(Option::as_ref)
                            .map_or(Kind::Dynamic, |kernel| kernel.call_kind(arguments, &kinds));
                        // A non-kernel callee can still produce a verified
                        // scalar. Only reload it when a consumer needs that
                        // exact kind. Property bridges have their own exits.
                        let wanted = match verified_kind(function, destination) {
                            Some(kind @ (Kind::Number | Kind::Primitive(_))) if listed[destination] => kind,
                            _ => read(block.pc),
                        };
                        if proof == Proof::Function && result == Kind::Dynamic
                            && properties.get(target).is_some_and(Option::is_none) && wanted.native()
                            && verified_kind(function, destination) == Some(wanted)
                        {
                            wanted
                        } else {
                            result
                        }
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
            let defaults = defaults
                .into_iter()
                .filter(|default| kinds[default.register].native())
                .collect();
            return Inference { kinds, defaults, checked_defaults: evidence.defaults };
        }
    }
}

fn pure(operation: Operation, kinds: &[Kind], program: &Program, nonzero: &[bool]) -> bool {
    let operation = bitwise::decode(operation);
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
            opcode: 4..=8 | 13 | 90..=96,
            a,
            b,
            c,
        } => {
            kinds[a].numeric()
                && kinds[b].numeric()
                && (matches!(operation, Operation::Value { opcode: 13 | 93, .. }) || kinds[c].numeric())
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
        Operation::Value { opcode: 55, a, b: selector @ (96 | 104 | 111 | 112 | 113), c } => {
            program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION && c >> 16 == 1
                && kinds[a].native() && kinds[a] == fp::unary_result(selector, kinds[c & 0xffff], program.machine_numbers())
        }
        Operation::Value { opcode: 55, a, b: 32, c } => {
            program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION && c >> 16 == 1
                && kinds[a] == Kind::Bool && kinds[c & 0xffff].native()
        }
        Operation::Value { opcode: 55, a, b: 35, c } => {
            program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION && c >> 16 == 1
                && kinds[a] == Kind::Number && conversion::total(kinds[c & 0xffff], Kind::Number)
        }
        Operation::Value {
            opcode: 60,
            a,
            b,
            c,
        } => {
            let (kind, operation, right) = primitive::decode(c);
            if program.machine_numbers() {
                let proven = !primitive::unary(operation) && nonzero[right];
                return machine_plan::select(c, kinds, b, proven) == Some(kinds[a]);
            }
            let input = Kind::Primitive(kind);
            if operation == 0 && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION {
                return kinds[a] == input && conversion::total(kinds[b], input);
            }
            kinds[b] == input
                && kinds[a] == if primitive::comparison(operation) { Kind::Bool } else { input }
                && (primitive::unary(operation) || kinds[right] == input)
                // Only side-effect-free, nontrapping operations join a pure
                // checkpoint group. Other divisions use the checked helper.
                && (!primitive::integer(kind) || !matches!(operation, 4 | 5) || nonzero[right])
        }
        Operation::KnownTagTest { destination, .. } => kinds[destination] == Kind::Bool,
        Operation::Jump { .. } | Operation::Poll | Operation::ProvenUnwrap => true,
        Operation::Branch { register, .. } => kinds[register] == Kind::Bool,
        _ => false,
    }
}

/// Every definition of a divisor must be nonzero. In a typed synchronous
/// function, different literals can establish this on each arm of a join.
fn nonzero_constants(program: &Program, function: &Function) -> Vec<bool> {
    let mut nonzero = vec![false; function.registers];
    if !function.blocks.iter().any(|block| matches!(block.operation,
        Operation::Value { opcode: 60, c, .. } if matches!(primitive::decode(c), (1..=8, 4 | 5, _))))
    {
        return nonzero;
    }
    // A missing definition on even one path leaves the slot live on entry.
    let Some(live) = NativeUses::all(function) else { return nonzero };
    let mut blocked: Vec<_> = (0..function.registers)
        .map(|r| r < function.arity || live.needs(0, r))
        .collect();
    let typed = program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
        && !function.is_generator;
    let kind = |r| match verified_kind(function, r) {
        Some(Kind::Primitive(k @ 1..=8)) if typed => Some(k),
        _ => None,
    };
    let mut defined = vec![false; function.registers];
    let mut copies = vec![Vec::new(); function.registers];
    let mut pending = vec![0usize; function.registers];
    for block in &function.blocks {
        if let Some(catch) = block.catch {
            blocked[catch.register] = true;
        }
        let [first, second] = writes(block.operation);
        if let Some(resume) = second {
            blocked[resume] = true;
        }
        let Some(dst) = first else { continue };
        let expected = kind(dst);
        if defined[dst] && expected.is_none() {
            blocked[dst] = true;
        }
        defined[dst] = true;
        match block.operation {
            Operation::Value { opcode: 0, b, .. } => {
                blocked[dst] |= !matches!(program.constants.get(b),
                    Some(&Constant::Primitive { kind: k @ 1..=8, bits })
                        if bits != 0 && primitive::valid_constant(k, bits)
                            && expected.is_none_or(|tag| tag == k));
            }
            // The compiler inserts primitive conversions around MOVEs.
            // Follow only exact identities. Narrowing can turn nonzero into zero.
            Operation::Value { opcode: opcode @ (3 | 60), b, c, .. }
                if kind(b) == expected
                    && (opcode == 3 || expected.map(usize::from) == Some(c)) =>
            {
                copies[b].push(dst);
                pending[dst] += 1;
            }
            _ => blocked[dst] = true,
        }
    }
    // Discharge each copy edge once. Cycles and chains dependent on any
    // blocked or undefined input remain unproven.
    let mut ready: Vec<_> = (0..function.registers)
        .filter(|&r| defined[r] && !blocked[r] && pending[r] == 0)
        .collect();
    while let Some(src) = ready.pop() {
        nonzero[src] = true;
        for &dst in &copies[src] {
            pending[dst] -= 1;
            if pending[dst] == 0 && !blocked[dst] {
                ready.push(dst);
            }
        }
    }
    // Literal joins remain more precise for a union such as {-1, 1}.
    // Derive computed divisors separately, using only integer producer facts.
    if typed && function.blocks.iter().any(|block| matches!(block.operation,
        Operation::Value { opcode: 60, c, .. }
            if matches!(primitive::decode(c), (1..=8, 4 | 5, r) if !nonzero[r]))) {
        crate::integer::for_each_proven_interval(program, function, &live, kind, |r, lo, hi| {
            nonzero[r] |= lo > 0 || hi < 0;
        });
    }
    nonzero
}

#[derive(Clone, Copy)]
struct OptionalRead {
    source: usize,
    destination: usize,
    tag: usize,
    // Staged cursor projections copy each branch into a common slot.
    staged: bool,
}

impl OptionalRead {
    fn unbox(self) -> usize { if self.staged { 6 } else { 5 } }
    fn last(self) -> usize { if self.staged { 7 } else { 5 } }
}

type OptionalReads = BTreeMap<usize, OptionalRead>;

pub(crate) struct Analysis {
    native_strings: bool,
    /// The framed calls whose scalar result is only in its native local.
    native_results: Vec<bool>,
    /// The parameters that a native body has only in their locals.
    arrivals: Vec<usize>,
    /// The scalar arguments of a framed call that its native form takes from
    /// their locals. Any other form writes them to the frame first.
    late: BTreeMap<usize, Vec<usize>>,
    kinds: Vec<Kind>,
    /// (parameter register, verified tag) for each entry PC checked by its load.
    entry_checks: Vec<(usize, usize)>,
    /// UNBOX PC -> (result register, verified tag) proven by the preceding load.
    read_checks: BTreeMap<usize, (usize, usize)>,
    optional_reads: OptionalReads,
    checked_defaults: OptionalReads,
    pure: Vec<bool>,
    /// Pure straight-line groups stop at branch destinations and after effects.
    groups: Vec<(usize, usize)>,
    resumes: Vec<usize>,
    suspends: bool,
    dirty_at: Vec<Vec<usize>>,
    ready_awaits: Vec<usize>,
    /// The sites that a path with other work can reach again.
    awaits_after_work: BTreeMap<usize, Vec<usize>>,
    property_reads: Vec<bool>,
    buffer_reads: Vec<bool>,
    /// Native parameters of recognized default-parameter prologues; their
    /// guards also accept `undefined`.
    defaults: Vec<DefaultParameter>,
    /// The parameter whose native omitted flag a prologue's pure EQ reads.
    omitted: Vec<Option<usize>>,
}

// A private ID register compared only in native code needs no tagged
// Number in the frame. Check every use, including loop and catch edges.
// Leave mixed joins, alternate definitions and suspension on the normal
// producer path since they can expose a managed register implicitly.
fn comparison_ids(function: &Function, analysis: &Analysis) -> Vec<bool> {
    let mut ids = vec![false; function.registers];
    for block in &function.blocks {
        if let Operation::Value { opcode: 55, a, b: 218, c } = block.operation {
            if c >> 16 == 1 && a >= function.arity && analysis.kinds[a] == Kind::UInt32
                && verified_kind(function, a) == Some(Kind::Number)
            {
                ids[a] = true;
            }
        }
    }
    if !ids.iter().any(|&id| id) { return ids; }
    for block in &function.blocks {
        let op = block.operation;
        if let Some(catch) = block.catch { ids[catch.register] = false; }
        if !matches!(op, Operation::Value { opcode: 55, b: 218, c, .. } if c >> 16 == 1) {
            for reg in writes(op).into_iter().flatten() { ids[reg] = false; }
        }
        if !analysis.pure[block.pc] || !matches!(op, Operation::Value { opcode: 9..=11, .. }) {
            function.frame_reads(block.pc, |reg| ids[reg] = false);
        }
    }
    ids
}

// AOT-only site classification. The runtime receives AWAIT_READY_DISCARD
// because the managed destination is dead until its next writeback. The
// immediate continuation takes the original native bits instead.
const NATIVE_AWAIT: usize = usize::MAX;

// UVM40 preserves verified bare scalar inputs across AWAIT. A closed
// chain can also prove the result from its producers, including across
// a real suspension. Reconstruct that fact only for closed scalar producers:
// no calls, property reads, handler edges, generator input or guarded reads.
// infer_values still joins every definition and rejects any conflicting kind.
fn scalar_chain_source(function: &Function) -> bool {
    function.is_async && !function.is_generator && function.rest_index.is_none()
        && !function.verified_tags.is_empty()
        && (0..function.arity).all(|r| verified_kind(function, r).is_some_and(Kind::native))
        && function.blocks.iter().all(|b| b.catch.is_none() && matches!(b.operation,
            Operation::Value { opcode: 0 | 3..=13 | 42 | 60, .. }
                | Operation::Poll | Operation::Return { .. }))
}

// Only successful operations can reach the next site. Clock reads still
// execute and trap at their own PCs, but their exact result owns no roots.
fn scalar_frame_step(f: &Function, pc: usize, pure: &[bool], kinds: &[Kind], chain: bool) -> bool {
    let op = f.blocks[pc].operation;
    match op {
        Operation::Value { opcode: 42, b, .. } =>
            verified_kind(f, b).is_some_and(Kind::native) || chain && kinds[b].native(),
        // Private iterators use an undefined placeholder. It has no
        // native accumulator, but the verified tags exclude all roots.
        Operation::Value { opcode: 0, a, .. }
            if !chain && matches!(f.verified_tags.get(a), Some(Some(4 | 5))) => true,
        Operation::Value { opcode: 3, a, b, .. }
            if !chain && matches!(f.verified_tags.get(a), Some(Some(4 | 5)))
                && f.verified_tags.get(a) == f.verified_tags.get(b) => true,
        Operation::Value { opcode: 55, b: 32, .. } => pure[pc],
        Operation::Value { opcode: 0 | 3..=13 | 60 | 68..=70, a, .. } =>
            pure[pc] && kinds[a].native(),
        Operation::Value { opcode, a, .. } if f.clock_binding(op).is_some() =>
            kinds[a] == clock_kind(f, opcode),
        // A scalar kernel takes and returns numbers only, also in the
        // ordinary frames that it uses at the call depth limit.
        Operation::Call { destination, .. } => pure[pc] && kinds[destination].native(),
        Operation::Poll | Operation::Jump { .. } | Operation::Branch { .. } |
            Operation::Return { .. } | Operation::KnownTagTest { .. } | Operation::ProvenUnwrap => true,
        _ => false,
    }
}

/// The handler that can receive an error of this instruction. The verifier
/// gives only throwing operations such an edge, and the value of a verified
/// scalar await is no Promise that could reject.
pub(crate) fn rejection(f: &Function, pc: usize) -> Option<crate::ir::CatchTarget> {
    match f.blocks[pc].operation {
        Operation::Value { opcode: 42, b, .. } if verified_kind(f, b).is_some_and(Kind::native) => None,
        _ => crate::values::handler(f, pc),
    }
}

// The handlers that a rejected await can resume at.
fn rejection_entries(f: &Function) -> Vec<bool> {
    let mut entries = vec![false; f.blocks.len()];
    for block in &f.blocks {
        if let (Operation::Value { opcode: 42, .. }, Some(catch)) = (block.operation, rejection(f, block.pc)) {
            entries[catch.block] = true;
        }
    }
    entries
}

// An immediate continuation may skip the release sweep only when no path
// into this site has ever owned a managed slot. Propagate invalidation
// through joins, later awaits and backedges. A managed exit with no path
// back cannot affect earlier sites. An operation that can throw is never a
// scalar step, so its handler is invalid along with its normal edge.
fn scalar_await_sites(f: &Function, pure: &[bool], kinds: &[Kind]) -> Vec<bool> {
    if !f.is_async || f.is_generator || f.rest_index.is_some() || f.verified_tags.is_empty()
        || !(0..f.arity).all(|r| f.storage_free(r))
    {
        return Vec::new();
    }
    let chain = scalar_chain_source(f);
    let mut scalar = vec![true; f.blocks.len()];
    let mut work = Vec::new();
    for block in &f.blocks {
        if !scalar_frame_step(f, block.pc, pure, kinds, chain) {
            scalar[block.pc] = false;
            work.push(block.pc);
        }
    }
    while let Some(pc) = work.pop() {
        let mut spread = |next: usize| if scalar[next] {
            scalar[next] = false;
            work.push(next);
        };
        if let Some(catch) = rejection(f, pc) { spread(catch.block); }
        crate::values::successors(f, pc, spread);
    }
    scalar
}

// A mixed activation may keep captured objects live across many
// suspensions. An immediate bare scalar need not scan the dead mask if
// none of those slots or the overwritten destination can hold a root.
// This weaker proof never authorizes cross-site scheduler shortcuts.
#[derive(Clone, Copy, Default)]
struct AwaitRelease {
    keep_roots: bool,
    scan_end: Option<usize>,
    window: Option<(usize, usize)>,
    // The part of the owner table that lists every possible owner.
    owners: Option<(usize, usize)>,
}

// A mixed function can alternate between two scalar sites even when
// captured values survive elsewhere. Reuse another site's completed
// sweep only for an exact predecessor. All intervening paths must be
// pure, and both sites must clear exactly the same possible owners.
// An unrelated entry still performs the ordinary release in full.
// Each site gets the resume PCs of its predecessors.
fn await_predecessors(
    f: &Function, pure: &[bool], kinds: &[Kind], ready: &[usize], releases: &[AwaitRelease],
) -> Vec<Vec<usize>> {
    use uvm_runtime::aot::AWAIT_READY_DISCARD;
    if releases.is_empty() || ready.is_empty() || f.blocks.len() > u16::MAX as usize {
        return Vec::new();
    }
    let eligible = |pc: usize| {
        let Operation::Value { opcode: 42, a, b, .. } = f.blocks[pc].operation else { return None; };
        if !matches!(ready[pc], NATIVE_AWAIT | AWAIT_READY_DISCARD) || !f.storage_free(a) || !f.storage_free(b) {
            return None;
        }
        // The operand occupies the low byte and is never an owner.
        releases[pc].window.map(|(word, bits)| (word & !255, bits))
    };
    // The PC after a site must name its success, never another rejection.
    let entries = rejection_entries(f);
    let mut pred = vec![Vec::new(); f.blocks.len()];
    let mut visited = vec![[usize::MAX; 2]; f.blocks.len()];
    let mut budget = 1_000_000;
    for start in 0..f.blocks.len() {
        let Some(window) = eligible(start) else { continue };
        if start + 1 == f.blocks.len() || entries[start + 1] { continue; }
        let mut work = vec![(start + 1, true)];
        let mut destinations = Vec::new();
        while let Some((pc, clean)) = work.pop() {
            if budget == 0 { return pred; }
            budget -= 1;
            if visited[pc][clean as usize] == start { continue; }
            visited[pc][clean as usize] = start;
            let op = f.blocks[pc].operation;
            if let Some(catch) = rejection(f, pc) { work.push((catch.block, false)); }
            if matches!(op, Operation::Value { opcode: 42, .. }) {
                if clean && pc != start && eligible(pc) == Some(window) {
                    destinations.push(pc);
                }
                continue;
            }
            let next_clean = clean && pure[pc] && scalar_frame_step(f, pc, pure, kinds, false)
                && f.releases_at(pc).next().is_none();
            crate::values::successors(f, pc, |next| work.push((next, next_clean)));
        }
        for dest in destinations {
            if visited[dest][0] != start {
                pred[dest].push(start + 1);
            }
        }
    }
    pred
}

impl AwaitRelease {
    // A discard probe never reads its scalar operand. Use that word for
    // the cleanup mask and keep the original operand on the spill edge.
    fn discard_operands(self, dst: usize, operand: usize) -> (usize, usize) {
        match (self.window, self.scan_end) {
            // A nonempty window starts at the first owner, so bit 30
            // is implicit. When the second mask word is free, use it
            // for the exclusive storage scan bound plus one. Empty
            // windows leave both the leading bit and second word clear.
            (Some((packed, mask)), Some(end)) if packed >> 16 == 0 && mask & (1 << 30) != 0 =>
                (dst | (packed & !255) | ((end + 1) << 16), mask & !(1 << 30)),
            (Some((packed, mask)), _) => (dst | (packed & !255), mask),
            (None, _) => (dst, self.owners.map_or(operand, Self::listed)),
        }
    }

    fn listed((start, len): (usize, usize)) -> usize {
        uvm_runtime::aot::AWAIT_READY_OWNERS | len << 16 | start
    }

    // A fully spilled await names its window or its list, if it has one.
    fn spilled_operands(self, operand: usize) -> (usize, usize) {
        self.window.unwrap_or((operand, self.owners.map_or(0, Self::listed)))
    }

    // A probe reads its operand and may decline. The list shares its word.
    fn probe_operand(self, operand: usize) -> usize {
        operand | self.owners.map_or(0, |(start, len)| (start + 1) << 8 | len << 24)
    }
}

// A fresh call result has exactly one use before the mandatory wait.
// Require the package verifier's dead-slot proof, including any loop
// backedges. An exposed completion always keeps its Promise identity.
// The call of an async function never throws itself. A rejected child gets
// a real Promise, and the wait delivers its error to the handler.
fn private_async_call(f: &Function, pc: usize, result: usize) -> bool {
    if !f.is_async || f.is_generator || f.verified_tags.len() != f.registers { return false; }
    let Some(next) = f.blocks.get(pc + 1) else { return false };
    if !matches!(next.operation,
        Operation::Value { opcode: 42, b, .. } if b == result) { return false; }
    let start = f.suspensions.partition_point(|r| (r.pc as usize) < pc + 1);
    f.suspensions[start..].iter().take_while(|r| r.pc as usize == pc + 1)
        .any(|r| r.first as usize == result / 32 * 32 && r.dead & (1 << (result % 32)) != 0)
}

fn await_releases(f: &Function) -> Vec<AwaitRelease> {
    await_release_plan(f).0
}

/// The lists that `AWAIT_READY_OWNERS` sites of this function select.
pub(crate) fn await_owners(f: &Function) -> Vec<u8> {
    await_release_plan(f).1
}

fn await_release_plan(f: &Function) -> (Vec<AwaitRelease>, Vec<u8>) {
    if !f.is_async || f.is_generator || f.rest_index.is_some()
        || f.verified_tags.len() != f.registers
    { return Default::default(); }
    let Some(entries) = crate::suspension_entries(f, true) else { return Default::default(); };
    let (mut plan, mut lists) = (vec![AwaitRelease::default(); f.blocks.len()], Vec::<u8>::new());
    for block in &f.blocks {
        let Operation::Value { opcode: 42, a, b, .. } = block.operation else { continue };
        let pc = block.pc;
        let start = f.suspensions.partition_point(|row| (row.pc as usize) < pc);
        let rows = &f.suspensions[start..];
        if !rows.first().is_some_and(|row| row.pc as usize == pc) { continue; }
        // At a fully spilled await the ordinary helper publishes the result,
        // including when it overwrites a managed destination. Its immediate
        // edge can ignore dead scalar slots even for a real Promise. Lay out
        // only possible owners, in the original release order. Wide windows
        // use the full fixed table. Never apply this reduction to a queued
        // task, whose saved slots must also preserve the exact holes.
        let owners = rows.iter().take_while(|row| row.pc as usize == pc)
            .flat_map(|row| {
                let possible = row.dead & entries[pc][row.first as usize / 32];
                (0..32).filter_map(move |i| (possible & (1 << i) != 0).then_some(row.first as usize + i))
            }).collect::<Vec<_>>();
        let first = owners.first().copied();
        plan[pc].keep_roots = first.is_none() && verified_kind(f, b).is_some_and(Kind::native)
            && entries[pc][a / 32] & (1 << (a % 32)) == 0;
        // Only a successful discard overwrites a with Undefined. The
        // incoming owner union includes old physical values from deferred
        // scalar stores and every incoming branch. Clear only the slots
        // that this particular immediate continuation actually drops.
        let mut survivors = entries[pc];
        for row in rows.iter().take_while(|row| row.pc as usize == pc) {
            survivors[row.first as usize / 32] &= !row.dead;
        }
        survivors[a / 32] &= !(1 << (a % 32));
        let end = survivors.iter().rposition(|&word| word != 0).map_or(0, |i|
            32 * (i + 1) - survivors[i].leading_zeros() as usize);
        plan[pc].scan_end = (end < f.registers).then_some(end);
        let first = first.unwrap_or(0);
        let mut packed = b | (first << 8);
        let mut mask = uvm_runtime::aot::AWAIT_READY_WINDOW;
        if owners.iter().all(|slot| {
            match slot.checked_sub(first) {
                Some(i @ 0..=30) => mask |= 1 << (30 - i),
                Some(i @ 31..=46) => packed |= 1 << (62 - i),
                _ => return false,
            }
            true
        }) {
            plan[pc].window = Some((packed, mask));
            // The operand of a probe has no room for a window.
            if !verified_kind(f, b).is_some_and(Kind::native) { continue; }
        }
        // Owners that are far apart. A list costs one step per owner and the
        // full table one step per dead slot. Equal lists share their bytes.
        let dead: usize = rows.iter().take_while(|row| row.pc as usize == pc)
            .map(|row| row.dead.count_ones() as usize).sum();
        let list = owners.iter().map(|&slot| slot as u8).collect::<Vec<_>>();
        if list.len() >= dead || list.len() > 255 { continue; }
        let start = if list.is_empty() { 0 } else {
            lists.windows(list.len()).position(|other| other == list).unwrap_or(lists.len())
        };
        if start >= 0xffff { continue; }
        if start == lists.len() { lists.extend(&list); }
        plan[pc].owners = Some((start, list.len()));
    }
    (plan, lists)
}

/// On a loop back edge a scalar await can often resume without changing
/// frames. Restrict the probe to verified scalars, which cannot reject.
/// Other awaits retain the single normal bridge and its exact exceptional
/// spill set.
///
/// The map names every site that other work can reach again, for example an
/// inner loop whose outer loop makes a call. Its list holds the instructions
/// that end the pure path from the site. After one of them the next probe
/// needs the full cleanup (`AWAIT_READY_FRESH`). Without a pure way back the
/// list is empty and every probe needs it.
fn ready_awaits(
    function: &Function, pure: &[bool], kinds: &[Kind],
) -> (Vec<usize>, BTreeMap<usize, Vec<usize>>) {
    let mut after_work = BTreeMap::new();
    if !function.is_async || function.suspensions.is_empty() || function.verified_tags.is_empty() {
        return (Vec::new(), after_work);
    }
    let mut sites = vec![0; function.blocks.len()];
    let mut first = function.blocks.len();
    for block in function.blocks.iter().rev() {
        match block.operation {
            Operation::Jump { target } | Operation::Branch { when_false: target, .. }
                if target < block.pc => first = first.min(target),
            Operation::Value { opcode: 42, b, .. } if first <= block.pc
                && verified_kind(function, b).is_some_and(Kind::native) => sites[block.pc] = uvm_runtime::aot::AWAIT_READY_ONLY,
            _ => {}
        }
    }
    // In a straight-line scalar chain, the first ordinary suspension
    // establishes the owner. All following operands have a native proof,
    // and no edge can return to the same PC or enter through a handler.
    let chain = first == function.blocks.len() && scalar_chain_source(function)
        && function.blocks.iter().all(|b| scalar_frame_step(function, b.pc, pure, kinds, true));
    if chain {
        for block in function.blocks.iter()
            .filter(|b| matches!(b.operation, Operation::Value { opcode: 42, .. })).skip(1)
        {
            sites[block.pc] = uvm_runtime::aot::AWAIT_READY_ONLY;
        }
    }
    if !sites.iter().any(|&mode| mode != 0) { return (sites, after_work); }
    let Some(live) = crate::values::NativeUses::all(function) else { return (sites, after_work) };
    // A rejection from a different await can resume at a shared handler.
    // In that case a matching resume PC does not identify our suspension.
    let catch_entries = rejection_entries(function);
    // A successful await at another PC always establishes its own
    // continuation, queued or immediate. The runtime checks the last PC
    // before skipping a sweep. Such paths cannot repeat *this* resume,
    // so they retain full cleanup without disqualifying native transfers.
    #[derive(Clone, Copy, PartialEq)]
    enum Path { Clean, Dirty, Fresh }
    use Path::{Clean, Dirty, Fresh};
    let mut native = None;
    let mut visits = 4_000_000usize;
    let mut seen = vec![[usize::MAX; 3]; function.blocks.len()];
    for (pc, mode) in sites.iter_mut().enumerate() {
        if *mode == 0 || visits == 0 || pc + 1 == function.blocks.len() || catch_entries[pc + 1] {
            continue;
        }
        let Operation::Value { a, b, .. } = function.blocks[pc].operation else { continue };
        let mut todo = if chain { Vec::new() } else { vec![(pc + 1, Clean)] };
        let mut returns = chain;
        let (mut same_site, mut work, mut ends) = (false, false, Vec::new());
        while let Some((at, mut path)) = todo.pop() {
            if at == pc {
                returns = true;
                same_site |= path == Clean;
                work |= path == Dirty;
                continue;
            }
            let stamp = &mut seen[at][path as usize];
            if *stamp == pc { continue; }
            if visits == 0 { returns = false; break; }
            visits -= 1;
            *stamp = pc;
            let block = &function.blocks[at];
            // Never take the fresh proof on an exceptional edge.
            if let Some(handler) = rejection(function, at) {
                todo.push((handler.block, Dirty));
                if path != Dirty { ends.push(at); }
            }
            if matches!(block.operation, Operation::Value { opcode: 42, .. }) {
                path = Fresh;
            } else if path == Clean && (!pure[at] || function.releases_at(at).next().is_some()) {
                path = Dirty;
                ends.push(at);
            }
            crate::values::successors(function, at, |next| todo.push((next, path)));
        }
        if !returns { continue; }
        if !live.needs(pc + 1, a) {
            *mode = uvm_runtime::aot::AWAIT_READY_DISCARD;
        } else if kinds[a].native() && kinds[b].native() && native
            .get_or_insert_with(|| NativeUses::new(function, pure))
            .as_ref().is_some_and(|uses| uses.needs(pc + 1, a))
        {
            *mode = NATIVE_AWAIT;
        } else if same_site {
            // A managed consumer benefits from the repeat check only
            // when it can actually return to the same suspension.
            *mode = uvm_runtime::aot::AWAIT_READY_REPEAT;
        }
        if work && *mode != uvm_runtime::aot::AWAIT_READY_ONLY {
            if !same_site { ends.clear(); }
            after_work.insert(pc, ends);
        }
    }
    (sites, after_work)
}

/// Registers that may have been written natively since the preceding bridge.
/// A generic operation flushes before either its normal or exception edge, so
/// both successors start clean. Runtime dirty guards still handle path joins.
#[cfg(test)]
fn dirty_boundaries(function: &Function, pure: &[bool]) -> Vec<Vec<usize>> {
    dirty_boundaries_with_deferred(function, pure, &[])
}
#[cfg(test)]
fn dirty_boundaries_with_deferred(
    function: &Function,
    pure: &[bool],
    deferred: &[bool],
) -> Vec<Vec<usize>> {
    dirty_flow(function, pure, deferred, &[])
}

fn dirty_flow(
    function: &Function,
    pure: &[bool],
    deferred: &[bool],
    ready: &[usize],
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
        } else if ready.get(pc).is_some_and(|&mode| mode != 0) {
            // On success the native slots and dirty flags survive. A real
            // suspension spills them, then reentry starts with clean flags.
            let Operation::Value { a, b, .. } = block.operation else { unreachable!() };
            let mut live = incoming[pc].clone();
            live[a] = false;
            // The discard probe never reads its scalar operand. It can
            // still be live on the continuation (e.g. a loop's done flag).
            if !matches!(ready[pc], uvm_runtime::aot::AWAIT_READY_DISCARD | NATIVE_AWAIT) {
                live[b] = false;
            }
            let masks = &function.suspensions;
            let start = masks.partition_point(|mask| (mask.pc as usize) < pc);
            for mask in masks[start..].iter().take_while(|mask| mask.pc as usize == pc) {
                let mut dead = mask.dead;
                while dead != 0 {
                    let reg = mask.first as usize + dead.trailing_zeros() as usize;
                    if reg < live.len() { live[reg] = false; }
                    dead &= dead - 1;
                }
            }
            // Release masks concern the old value. The result of an immediate
            // native await is new, and must reach any later managed consumer
            // (including a return or another suspension) even when a == b.
            if ready[pc] == NATIVE_AWAIT { live[a] = true; }
            live
        } else {
            vec![false; function.registers]
        };
        if pure[pc] || deferred.get(pc).copied().unwrap_or(false) {
            match block.operation {
                // A store to a state or a captured variable only reads its local.
                Operation::Value { opcode: 2 | 39, .. } => {}
                Operation::Value { a, .. } | Operation::Call { destination: a, .. }
                | Operation::KnownTagTest { destination: a, .. } => {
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
            Operation::Return { .. } | Operation::Throw { .. } | Operation::Panic { .. } => {}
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
    ready_awaits: &[usize],
    dirty_at: &mut [Vec<usize>],
) {
    if function.is_generator || function.registers > 256 {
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
        // Reuse the same operand roles as the definition webs. In particular
        // SEQ_SET consumes three registers, and SEQ_OP packs a one-based source in the low bits.
        if let Operation::Value { opcode, .. } = block.operation {
            // Keep full materialization for a future opcode.
            if !matches!(opcode, 0..=61 | 67 | 68 | 70 | 72..=74 | 81..=86) {
                return;
            }
        }
        crate::values::reads(block.operation, |register| set(&mut reads[pc], register));
        writes[pc] = crate::values::writes(block.operation)[0];
        if let Some(register) = writes[pc] {
            write_count[register] = write_count[register].saturating_add(1);
            candidates[register] = kinds[register].native()
                && (pure[pc] || deferred.get(pc).copied().unwrap_or(false)
                    || ready_awaits.get(pc) == Some(&NATIVE_AWAIT));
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
                Operation::Return { .. } | Operation::Throw { .. } | Operation::Panic { .. } => {}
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
    /// One character per register for the native audit: `n` when the emitted
    /// body keeps the register in a native local, `.` when only the frame has it.
    pub(crate) fn native_locals(&self, arity: usize) -> String {
        self.kinds.iter().enumerate()
            .map(|(r, kind)| if kind.native() { 'n' } else if r < arity { 'a' } else { '.' }).collect()
    }

    /// Fixed typed code can keep an accumulator or loop counter in native
    /// storage across unrelated effects, including repeated checked reads.
    /// The writebacks move to the actual managed consumers, and to every
    /// AWAIT that needs the value afterwards. If that plan does not apply, a
    /// body that suspends may still prune its existing writeback sites.
    pub(crate) fn keep_native_locals(
        &mut self, program: &Program, function: &Function, own: Option<&calls::Body>, bodies: &[Option<calls::Body>],
    ) {
        if function.verified_tags.is_empty() || function.is_generator
            || (self.suspends && function.suspensions.is_empty())
        {
            return;
        }
        let synchronous = !self.suspends && function.suspensions.is_empty();
        let mut eligible: Vec<_> = self.kinds.iter().enumerate()
            .map(|(reg, kind)| kind.native() && (reg >= function.arity
                || own.is_some_and(|body| body.arrives(self, reg)))).collect();
        // The locals whose present writebacks already cover every suspension.
        let mut covered_by_plan = eligible.clone();
        for block in &function.blocks {
            let pc = block.pc;
            // A mixed result can continue in managed code at the next PC.
            // Such a continuation can observe locals outside the read operands.
            if (self.property_reads[pc] || self.buffer_reads[pc])
                && !self.read_checks.contains_key(&(pc + 1)) && !self.optional_reads.contains_key(&pc)
            {
                return;
            }
            if let Some(catch) = block.catch {
                // The exceptional edge writes a managed Error independently
                // of the operation's normal destination.
                eligible[catch.register] = false;
            }
            if self.pure[pc] {
                continue;
            }
            if let Operation::Value { opcode, .. } = block.operation {
                if opcode == 42 {
                    // The ready path can decline. A slot must be dead on
                    // both continuations or have a writeback at this exact
                    // await. Do not add a new spill to any suspension.
                    let masks = &function.suspensions;
                    let start = masks.partition_point(|row| (row.pc as usize) < pc);
                    let mut covered = vec![false; function.registers];
                    for row in masks[start..].iter().take_while(|row| row.pc as usize == pc) {
                        let mut bits = row.dead;
                        while bits != 0 {
                            let reg = row.first as usize + bits.trailing_zeros() as usize;
                            if reg < covered.len() { covered[reg] = true; }
                            bits &= bits - 1;
                        }
                    }
                    if masks.get(start).is_none_or(|row| row.pc as usize != pc) {
                        return;
                    }
                    for &reg in &self.dirty_at[pc] { covered[reg] = true; }
                    for (keep, safe) in covered_by_plan.iter_mut().zip(covered) {
                        *keep &= safe;
                    }
                } else if !matches!(opcode, 0..=41 | 43..=61 | 67 | 68 | 70 | 72..=74 | 81..=86) {
                    return;
                }
            }
            // No stale managed string or heap root can occupy a candidate.
            for reg in writes(block.operation).into_iter().flatten() {
                eligible[reg] = false;
            }
            if !synchronous {
                crate::values::reads(block.operation, |reg| {
                    covered_by_plan[reg] &= self.dirty_at[pc].contains(&reg);
                });
            }
        }
        let arrivals = (0..function.arity).filter(|&reg| eligible[reg]).collect();
        let passed = function.blocks.iter().filter_map(|block| {
            let native = calls::native_arguments(program, function, self, bodies, block.pc);
            (!native.is_empty()).then_some((block.pc, native))
        }).collect();
        if spills::refine(function, self, &eligible, arrivals, &passed) || synchronous {
            return;
        }
        for (keep, safe) in eligible.iter_mut().zip(covered_by_plan) { *keep &= safe; }
        let mut last_read = vec![None; function.registers];
        for (pc, registers) in self.dirty_at.iter_mut().enumerate() {
            if registers.is_empty() {
                continue;
            }
            // The suspension consumes all live values even when its
            // operand is the only register named by the instruction.
            if matches!(function.blocks[pc].operation, Operation::Value { opcode: 42, .. }) {
                continue;
            }
            crate::values::reads(function.blocks[pc].operation, |reg| last_read[reg] = Some(pc));
            registers.retain(|&reg| !eligible[reg] || last_read[reg] == Some(pc));
        }
    }

    /// A nullable property, .at() or Map.get() result followed by a private literal
    /// default. The producer supplies the nullish test. The present arm still
    /// owns its original UNBOX and cannot accept a different non-null type.
    pub(crate) fn fuse_optional_reads(
        &self,
        program: &Program,
        function: &Function,
        kernels: &[Option<Kernel>],
        properties: &[Option<uvm_runtime::aot::PropertyKernel>],
    ) -> Option<(Function, Self)> {
        if function.verified_tags.is_empty() || function.is_generator
            || !function.blocks.iter().any(|b| matches!(b.operation, Operation::Value { opcode: 68, c: 48, .. }))
        {
            return None;
        }
        let mut targets = vec![0u8; function.blocks.len()];
        let live = NativeUses::all(function)?;
        for block in &function.blocks {
            if let Operation::Jump { target } | Operation::Branch { when_false: target, .. } = block.operation {
                targets[target] = targets[target].saturating_add(1);
            }
            if let Some(catch) = block.catch {
                targets[catch.block] = targets[catch.block].saturating_add(1);
            }
        }
        let mut reads = OptionalReads::new();
        for span in function.blocks.windows(6) {
            let pc = span[0].pc;
            let Operation::Value { opcode: 68, a: flag, b: source, c: 48 } = span[1].operation else { continue };
            let Operation::Value { opcode: 0, a: destination, b: literal, .. } = span[3].operation else { continue };
            let supported = match span[0].operation {
                Operation::Call { target, destination, .. } => source == destination
                    && properties[target].is_some_and(|kernel| kernel.operation == 1),
                Operation::Value { opcode, a, b, .. } => source == a && optional_index_read(opcode, b),
                _ => false,
            };
            // An error of the read would need the frame of its handler.
            if !supported || span[0].catch.is_some() { continue; }
            let next_value = matches!(span[0].operation, Operation::Value { opcode: 55, b: 214, .. });
            if next_value && (!function.bindings.machine_numbers ||
                !matches!(span[0].operation, Operation::Value { c, .. } if c >> 16 == 1))
            { continue; }
            if function.bindings.machine_numbers {
                // A checked property, at(), map.get() or next().value ?? literal may have separate arm
                // temporaries. Keep both copies and the original join. Only
                // the private tag test and exact UNBOX are replaceable.
                if let Operation::Value { opcode: 3, a: join, b, c: 0 } = span[4].operation {
                    let Some(arm) = function.blocks.get(pc+6..pc+8) else { continue };
                    let Operation::Value { opcode: 70, a: value, b: input, c: tag @ (1 | 2 | 6..=14) } =
                        arm[0].operation else { continue };
                    let table = matches!(span[0].operation, Operation::Value { opcode: 55, b: 161, .. });
                    if !next_value && !table && (tag >= 6 || !matches!(span[0].operation,
                        Operation::Call { .. } | Operation::Value { opcode: 83, .. }
                            | Operation::Value { opcode: 55, b: 1, .. }))
                    { continue; }
                    let mut slots = [source, flag, destination, value, join];
                    slots.sort_unstable();
                    if slots[0] < function.arity || slots.windows(2).any(|s| s[0] == s[1])
                        || b != destination || input != source
                        || span[2].operation != (Operation::Branch { register: flag, when_false: pc + 6 })
                        || span[5].operation != (Operation::Jump { target: pc + 8 })
                        || arm[1].operation != (Operation::Value { opcode: 3, a: join, b: value, c: 0 })
                        || targets[pc+1..=pc+7] != [0, 0, 0, 0, 0, 1, 0]
                        || live.needs(pc + 8, source) || live.needs(pc + 8, flag)
                        || constant_kind(program.constants.get(literal)) != rep_kind(tag)
                        || [destination, value, join].iter().any(|&r| verified_kind(function, r) != Some(rep_kind(tag)))
                    { continue; }
                    reads.insert(pc, OptionalRead { source, destination: value, tag, staged: true });
                    continue;
                }
            }
            let Operation::Value { opcode: 70, a, b, c: tag @ (1 | 2 | 6..=14) } = span[5].operation else { continue };
            if tag >= 6 && (!function.bindings.machine_numbers ||
                !matches!(span[0].operation, Operation::Value { opcode: 55, b: 1 | 161 | 214 | 226..=235, .. }))
            { continue; }
            if source == flag || source == destination || flag == destination
                || a != destination || b != source || source < function.arity
                || live.needs(pc + 6, source) || live.needs(pc + 6, flag)
                || targets[pc+1..=pc+5] != [0, 0, 0, 0, 1]
                || !matches!(span[2].operation, Operation::Branch { register, when_false }
                    if register == flag && when_false == pc + 5)
                || !matches!(span[4].operation, Operation::Jump { target } if target == pc + 6)
                || constant_kind(program.constants.get(literal)) != rep_kind(tag)
            {
                continue;
            }
            reads.insert(pc, OptionalRead { source, destination, tag, staged: false });
        }
        if reads.is_empty() {
            return None;
        }
        let mut fast = function.clone();
        // Physical register sharing can preclude some of these reads. Every
        // round gives up at least one and recomputes all dataflow, because
        // the others must not lose their native form with it.
        for _ in 0..8 {
            for (&pc, &read) in &reads {
                let Operation::Value { a: flag, .. } = function.blocks[pc + 1].operation else { unreachable!() };
                // The emitter replaces this placeholder with the producer flag.
                fast.blocks[pc + 1].operation = Operation::KnownTagTest { destination: flag, result: false };
                fast.blocks[pc + read.unbox()].operation = Operation::Value {
                    opcode: 3, a: read.destination, b: read.source, c: 0,
                };
            }
            let evidence = NumericEvidence::entry(&self.entry_checks).with_reads(&self.read_checks);
            let mut analysis = Self::analyze(program, &fast, kernels, &reads, evidence)?;
            let before = reads.len();
            reads.retain(|&pc, read| {
                let exact = (analysis.property_reads[pc] || analysis.buffer_reads[pc])
                    && !analysis.pure[pc] && analysis.pure[pc + 1..=pc + read.last()].iter().all(|&p| p)
                    && analysis.kinds[read.source] == rep_kind(read.tag)
                    && analysis.kinds[read.destination] == rep_kind(read.tag);
                if !exact {
                    fast.blocks[pc + 1].operation = function.blocks[pc + 1].operation;
                    fast.blocks[pc + read.unbox()].operation = function.blocks[pc + read.unbox()].operation;
                }
                exact
            });
            if reads.is_empty() { return None; }
            if before != reads.len() { continue; }
            if !analysis.supports_entry_checks(&self.entry_checks)
                || self.read_checks.iter().any(|(&pc, &(reg, tag))| {
                    analysis.pure[pc - 1] || !(analysis.property_reads[pc - 1] || analysis.buffer_reads[pc - 1])
                        || analysis.kinds[reg] != rep_kind(tag)
                })
            {
                return None;
            }
            analysis.entry_checks.clone_from(&self.entry_checks);
            analysis.read_checks.clone_from(&self.read_checks);
            analysis.optional_reads = reads;
            return Some((fast, analysis));
        }
        None
    }

    /// A typed firmware function may never restart in a second body. Keep
    /// specializations with local exits. Where the type can really vary,
    /// recompute from the verified contracts alone, so only the affected
    /// definitions and their dependent operations need managed values.
    pub(crate) fn single_body(
        &self, program: &Program, function: &Function, kernels: &[Option<Kernel>],
    ) -> Option<Self> {
        self.with_contracts(program, function, kernels, false, Vec::new())
    }

    /// Reuse the normal proof, liveness, spill and bridge-size limits. A string
    /// result never introduces a speculative guard or a second execution body.
    pub(crate) fn native_strings(
        &mut self, program: &Program, function: &Function, kernels: &[Option<Kernel>],
        bodies: &[Option<calls::Body>],
    ) {
        let calls = calls::results(function, bodies);
        if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION
            && (states::present(function) || cells::present(function) || calls.contains(&true)
                || function.blocks.iter().any(|b| strings::read(function, b.operation).is_some()
                    || matches!(b.operation, Operation::Value { opcode: 55, b: 211, .. })))
        {
            if let Some(updated) = self.with_contracts(program, function, kernels, true, calls) {
                *self = updated;
            }
        }
    }

    fn with_contracts(
        &self, program: &Program, function: &Function, kernels: &[Option<Kernel>], native_strings: bool,
        calls: Vec<bool>,
    ) -> Option<Self> {
        let mut evidence = NumericEvidence::entry(&self.entry_checks).with_reads(&self.read_checks);
        evidence.native_strings = native_strings;
        evidence.calls = calls;
        evidence.defaults.clone_from(&self.checked_defaults);
        evidence.contracts = Some(Contracts {
            inputs: self.entry_checks.iter().copied().collect(),
            reads: self.read_checks.iter().map(|(&pc, &(_, tag))| (pc - 1, tag)).collect(),
        });
        let mut analysis = Self::analyze(program, function, kernels, &self.optional_reads, evidence)?;
        if !analysis.supports_entry_checks(&self.entry_checks)
            || self.read_checks.iter().any(|(&pc, &(reg, tag))| {
                analysis.pure[pc - 1] || !(analysis.property_reads[pc - 1] || analysis.buffer_reads[pc - 1])
                    || analysis.kinds[reg] != rep_kind(tag)
            })
            || self.optional_reads.iter().any(|(&pc, d)| {
                !(analysis.property_reads[pc] || analysis.buffer_reads[pc]) || analysis.pure[pc]
                    || !analysis.pure[pc + 1..=pc + d.last()].iter().all(|&p| p)
                    || analysis.kinds[d.destination] != rep_kind(d.tag)
                    || analysis.kinds[d.source] != rep_kind(d.tag)
            })
            || self.checked_defaults.iter().any(|(&pc, d)| {
                !analysis.pure[pc..=pc + 4].iter().all(|&p| p)
                    || analysis.kinds[d.destination] != rep_kind(d.tag)
            })
        {
            return None;
        }
        analysis.entry_checks.clone_from(&self.entry_checks);
        analysis.read_checks.clone_from(&self.read_checks);
        analysis.optional_reads.clone_from(&self.optional_reads);
        Some(analysis)
    }

    /// An undefined-only test selects the literal. A supplied value must
    /// pass the original UNBOX at its own PC, after any earlier defaults.
    /// Restrict the input mask to immutable arguments in the fresh prefix.
    pub(crate) fn literal_defaults(
        &self, program: &Program, function: &Function, kernels: &[Option<Kernel>],
    ) -> Option<Self> {
        if function.verified_tags.is_empty() || function.is_generator || !self.optional_reads.is_empty()
            || !function.blocks.iter().any(|b| matches!(b.operation, Operation::Value { opcode: 68, c: 32, .. }))
        {
            return None;
        }
        let mut evidence = NumericEvidence::entry(&self.entry_checks).with_reads(&self.read_checks);
        let mut end = function.blocks.len();
        let mut written = vec![false; function.arity.min(32)];
        for block in &function.blocks {
            let pc = block.pc;
            if matches!(block.operation, Operation::Value { opcode: 42, .. }) { end = end.min(pc); }
            if let Operation::Jump { target } | Operation::Branch { when_false: target, .. } = block.operation {
                if target <= pc { end = end.min(target); }
            }
            if let Some(catch) = block.catch {
                end = end.min(catch.block);
            }
            for reg in writes(block.operation).into_iter().flatten() {
                if let Some(slot) = written.get_mut(reg) { *slot = true; }
            }
        }
        for span in function.blocks[..end].windows(5) {
            let pc = span[0].pc;
            let Operation::Value { opcode: 68, a: flag, b: source, c: 32 } = span[0].operation else { continue };
            let Operation::Value { opcode: 0, a: destination, b: literal, .. } = span[2].operation else { continue };
            let Operation::Value { opcode: 70, a, b, c: tag @ (1 | 2 | 6..=14) } = span[4].operation else { continue };
            if written.get(source) != Some(&false) || a != destination || b != source
                || flag < function.arity || destination < function.arity || flag == destination
                || !matches!(span[1].operation, Operation::Branch { register, when_false }
                    if register == flag && when_false == pc + 4)
                || !matches!(span[3].operation, Operation::Jump { target } if target == pc + 5)
                || constant_kind(program.constants.get(literal)) != rep_kind(tag)
            {
                continue;
            }
            evidence.defaults.insert(pc, OptionalRead { source, destination, tag, staged: false });
        }
        if evidence.defaults.is_empty() { return None; }
        let mut analysis = Self::analyze(program, function, kernels, &OptionalReads::new(), evidence)?;
        if !analysis.supports_entry_checks(&self.entry_checks)
            || self.read_checks.iter().any(|(&pc, &(reg, tag))| {
                analysis.pure[pc - 1] || !(analysis.property_reads[pc - 1] || analysis.buffer_reads[pc - 1])
                    || analysis.kinds[reg] != rep_kind(tag)
            })
            || analysis.checked_defaults.iter().any(|(&pc, d)| {
                !analysis.pure[pc..=pc+4].iter().all(|&p| p)
                    || analysis.kinds[d.destination] != rep_kind(d.tag)
            })
        {
            return None;
        }
        analysis.entry_checks.clone_from(&self.entry_checks);
        analysis.read_checks.clone_from(&self.read_checks);
        Some(analysis)
    }

    /// Fuse only successful read edges with a private in-place assertion.
    /// An accessor can execute arbitrary code, so a failed reload must use its
    /// completed result and must never restart the read.
    pub(crate) fn fused_checks(
        program: &Program,
        function: &Function,
        kernels: &[Option<Kernel>],
        properties: &[Option<uvm_runtime::aot::PropertyKernel>],
    ) -> Option<(Function, Self)> {
        if function.verified_tags.is_empty() || function.is_generator {
            return None;
        }
        // AWAIT resumes at its successor or a handler. A consecutive
        // producer/check pair cannot have AWAIT as its first instruction,
        // and all alternate handler and branch entries are excluded below.
        let entry = Self::fused_entry(program, function, kernels);
        let base = entry.as_ref().map_or(function, |(fast, _)| fast);
        let mut reads = BTreeMap::new();
        // The UVM40 wire proof gives the raw decoder result and the
        // successful UNBOX different register types. Only redirect a
        // private scratch with one consumer into a fresh scalar slot.
        // Any other use, alias, exception entry or intervening release
        // leaves the original pair intact, including its trap location.
        let mut usage = None;
        for pair in base.blocks.windows(2) {
            let Operation::Value { opcode: 70, a, b, c } = pair[1].operation else { continue };
            if a != b {
                if !matches!(pair[0].operation, Operation::Value { opcode: 55, a: dest, b: 209, c: args }
                    if dest == b && args >> 16 == 2)
                    || a < base.arity || b < base.arity
                    || base.verified_tags.get(a).copied().flatten().map(usize::from) != Some(c)
                { continue; }
                let (uses, defs) = usage.get_or_insert_with(|| {
                    let mut uses = vec![0usize; base.registers];
                    let mut defs = vec![0usize; base.registers];
                    for block in &base.blocks {
                        crate::values::reads(block.operation, |r| uses[r] += 1);
                        for r in crate::values::writes(block.operation).into_iter().flatten() {
                            defs[r] += 1;
                        }
                        if let Some(catch) = block.catch { defs[catch.register] += 1; }
                    }
                    (uses, defs)
                });
                if uses[b] != 1 || defs[b] != 1 || defs[a] != 1 ||
                    base.releases.iter().any(|row| row.pc as usize == pair[1].pc &&
                        [a, b].into_iter().any(|r| row.first as usize / 32 == r / 32 &&
                            row.dead & (1 << (r % 32)) != 0))
                { continue; }
            }
            if !matches!(c, 1 | 2 | 6..=15)
                // A throwing getter still takes its original exception edge
                // before a result exists. Only fuse inside one protected region.
                || base.protection(pair[0].pc) != base.protection(pair[1].pc)
            {
                continue;
            }
            let supported = match pair[0].operation {
                Operation::Value { opcode: 55, a: dest, b: 209, c: args } => dest == b && args >> 16 == 2,
                Operation::Value { opcode, a: dest, b, .. } => dest == a && guarded_index_read(opcode, b),
                Operation::Call { target, destination, .. } => destination == a
                    && properties[target].is_some_and(|kernel| kernel.operation == 1),
                _ => false,
            };
            if supported {
                reads.insert(pair[1].pc, (a, c));
            }
        }
        if reads.is_empty() {
            return entry;
        }
        for block in &base.blocks {
            if let Operation::Jump { target } | Operation::Branch { when_false: target, .. } = block.operation {
                reads.remove(&target);
            }
            if let Some(catch) = block.catch {
                reads.remove(&catch.block);
            }
        }
        for handler in &base.handlers {
            reads.remove(&handler.catch_pc);
        }
        if reads.is_empty() {
            return entry;
        }
        let mut fast = base.clone();
        for (&pc, &(reg, _)) in &reads {
            if let Operation::Value { opcode: 55, a, b: 209, .. } = &mut fast.blocks[pc - 1].operation {
                *a = reg;
            }
            fast.blocks[pc].operation = Operation::ProvenUnwrap;
        }
        // Mixed functions can use only some read results natively. Retry
        // once after restoring rejected assertions, then fail closed.
        for _ in 0..2 {
            let evidence = entry.as_ref().map_or_else(NumericEvidence::default,
                |(_, prior)| NumericEvidence::entry(&prior.entry_checks)).with_reads(&reads);
            let Some(mut analysis) = Self::analyze(program, &fast, kernels, &OptionalReads::new(), evidence) else { break };
            let before = reads.len();
            reads.retain(|&pc, &mut (reg, tag)| {
                let exact = (analysis.property_reads[pc - 1] || analysis.buffer_reads[pc - 1])
                    && !analysis.pure[pc - 1] && analysis.kinds[reg] == rep_kind(tag);
                if !exact {
                    fast.blocks[pc - 1].operation = base.blocks[pc - 1].operation;
                    fast.blocks[pc].operation = base.blocks[pc].operation;
                }
                exact
            });
            if reads.is_empty() {
                break;
            }
            if before == reads.len() {
                if let Some((_, prior)) = &entry {
                    if !analysis.supports_entry_checks(&prior.entry_checks) {
                        break;
                    }
                    analysis.entry_checks.clone_from(&prior.entry_checks);
                }
                analysis.read_checks = reads;
                return Some((fast, analysis));
            }
        }
        entry
    }

    fn supports_entry_checks(&self, checks: &[(usize, usize)]) -> bool {
        // An integer narrowing guard could also fail for a valid Number.
        // The entry prefix runs only on the fresh path. Neither a success
        // nor a rejection continuation can enter the middle of this prefix.
        checks.iter().all(|&(reg, tag)| {
            self.kinds[reg] == rep_kind(tag)
                && !self.defaults.iter().any(|default| default.register == reg)
        })
    }

    /// In-place UNBOX is a check, with no write on success. Fuse only a
    /// single-entry prefix whose exact checks run in the native load order.
    /// The original function remains available for strict execution.
    fn fused_entry(
        program: &Program,
        function: &Function,
        kernels: &[Option<Kernel>],
    ) -> Option<(Function, Self)> {
        let checks = entry_checks(function)?;
        let mut fast = function.clone();
        discharge_checks(&mut fast, checks.len());
        let mut analysis = Self::analyze(program, &fast, kernels, &OptionalReads::new(), NumericEvidence::entry(&checks))?;
        if !analysis.supports_entry_checks(&checks) {
            return None;
        }
        analysis.entry_checks = checks;
        Some((fast, analysis))
    }

    pub(crate) fn with_kernels(
        program: &Program,
        function: &Function,
        kernels: &[Option<Kernel>],
    ) -> Option<Self> {
        Self::analyze(program, function, kernels, &OptionalReads::new(), NumericEvidence::default())
    }

    fn analyze(
        program: &Program,
        function: &Function,
        kernels: &[Option<Kernel>],
        optional: &OptionalReads,
        evidence: NumericEvidence,
    ) -> Option<Self> {
        // Only verified synchronous generators have the two-write resume
        // contract. Their driver, phase checks and result ownership stay
        // managed. Optimize the arithmetic between these boundaries.
        if function.is_generator && (function.is_async || function.verified_tags.is_empty()
            || program.abi_version != uvm_runtime::aot::TYPED_ABI_VERSION
            || !function.blocks.iter().any(|b| matches!(b.operation, Operation::Value { opcode: 62, .. })))
        {
            return None;
        }
        let (resumes, suspends) = continuations(function);
        let properties = crate::property::kernels(program);
        let native_strings = evidence.native_strings;
        let calls = evidence.calls.clone();
        let Inference {
            mut kinds,
            defaults,
            checked_defaults,
        } = infer_values(program, function, Proof::Function, kernels, &properties, optional, evidence);
        let unsigned = bitwise::unsigned_registers(program, function, &kinds);
        for (kind, unsigned) in kinds.iter_mut().zip(unsigned) {
            if *kind == Kind::Number && unsigned {
                *kind = Kind::UInt32;
            }
        }
        seq::narrow_counters(program, function, &mut kinds);
        if function.bindings.machine_numbers {
            // UInt32 is a private representation of an exact Number, not
            // the machine u32 kind. Keep e.g. the literal exponent of a
            // double power at its original width instead of forcing both
            // operands through the managed call path.
            for block in &function.blocks {
                if matches!(block.operation, Operation::Value { opcode: 60, .. }) {
                    crate::values::reads(block.operation, |r| {
                        if kinds[r] == Kind::UInt32 {
                            kinds[r] = Kind::Number;
                        }
                    });
                }
            }
        }
        let nonzero = nonzero_constants(program, function);
        let omitted: Vec<Option<usize>> = function
            .blocks
            .iter()
            .map(|block| match block.operation {
                Operation::Value {
                    opcode: 9, a, b, ..
                } if kinds[a] == Kind::Bool => defaults
                    .iter()
                    .find(|default| default.pc + 2 == block.pc && default.register == b)
                    .map(|default| default.register),
                _ => None,
            })
            .collect();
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
                matches!(block.operation, Operation::Value { opcode, a, b, .. }
                    if (guarded_index_read(opcode, b) || (opcode == 55 && b == 209)
                        || (optional_index_read(opcode, b) && optional.contains_key(&block.pc)))
                        && kinds[a].native())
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
                operation => {
                    omitted[block.pc].is_some() || checked_defaults.contains_key(&block.pc)
                        || (block.pc >= 4 && checked_defaults.contains_key(&(block.pc - 4)))
                        || pure(operation, &kinds, program, &nonzero)
                        || native_strings && (states::direct(function, operation, &kinds)
                            || cells::direct(function, operation, &kinds))
                }
            })
            .collect();
        if !native_strings && !pure.iter().any(|value| *value) {
            return None;
        }
        let (ready_awaits, awaits_after_work) = ready_awaits(function, &pure, &kinds);
        // Clocks can trap, so retain the original pre-call flush. Only a
        // successful sample defines a new scalar local on the normal edge.
        let mut deferred = property_reads.clone();
        let repeats = texts::loops(function);
        let native_results: Vec<_> = function.blocks.iter().map(|block| {
            calls.get(block.pc) == Some(&true) && !pure[block.pc] && !property_reads[block.pc]
                && matches!(block.operation, Operation::Call { destination, .. }
                    if kinds[destination].native() && kinds[destination] != Kind::UInt32)
        }).collect();
        for block in &function.blocks {
            deferred[block.pc] |= native_results[block.pc];
            if let Operation::Value { opcode, a, .. } = block.operation {
                deferred[block.pc] |= kinds[a] == clock_kind(function, opcode)
                    && function.clock_binding(block.operation).is_some();
                deferred[block.pc] |= native_strings && kinds[a].native() && !pure[block.pc]
                    && (strings::read(function, block.operation).is_some_and(strings::Read::defers)
                        || repeats[block.pc] && texts::defers(function, block.operation));
                // The number of a case.
                deferred[block.pc] |= native_strings && kinds[a] == Kind::Primitive(1) && !pure[block.pc]
                    && matches!(block.operation, Operation::Value { opcode: 55, b: 211, .. });
            }
        }
        let mut dirty_at = dirty_flow(function, &pure, &deferred, &ready_awaits);
        prune_dead_scalar_temporaries(function, &kinds, &pure, &deferred, &ready_awaits, &mut dirty_at);
        // The verifier computes the union of the success and exceptional
        // live-ins. Omit stores that the scheduler would immediately discard.
        // The await/yield operand is read *before* the release, even if it is
        // dead in both continuations. Raw IR without masks retains all stores.
        for mask in &function.suspensions {
            let pc = mask.pc as usize;
            let operand = match function.blocks[pc].operation {
                Operation::Value { opcode: 42 | 63, b, .. } => Some(b),
                Operation::Value { opcode: 62, .. } => None,
                _ => continue,
            };
            dirty_at[pc].retain(|&reg| {
                let bit = reg.wrapping_sub(mask.first as usize);
                Some(reg) == operand || bit >= 32 || mask.dead & (1 << bit) == 0
            });
        }
        let reload_slots = function.blocks.iter().enumerate().filter(|(pc, block)| {
            property_reads[*pc] || buffer_reads[*pc] || !pure[*pc] && matches!(block.operation,
                Operation::Value { opcode: 60 | 70 | 73, a, .. } | Operation::Value { opcode: 55, a, b: 211 | 213 | 218, .. }
                | Operation::Call { destination: a, .. } if kinds[a].native())
                || !pure[*pc] && frame_result(function, block.operation).is_some_and(|kind| {
                    writes(block.operation)[0].is_some_and(|a| kinds[a] == kind)
                })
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
        // A resumed generator starts with new native slots. Never enter
        // a fused scalar region partway through one of its definitions.
        for &pc in &resumes { starts[pc] = true; }
        for block in &function.blocks {
            match block.operation {
                Operation::Poll => starts[block.pc] = true,
                Operation::Jump { target } => starts[target] = true,
                Operation::Branch { when_false, .. } => starts[when_false] = true,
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
            native_strings,
            native_results,
            arrivals: Vec::new(),
            late: BTreeMap::new(),
            kinds,
            entry_checks: Vec::new(),
            read_checks: BTreeMap::new(),
            optional_reads: OptionalReads::new(),
            checked_defaults,
            pure,
            groups,
            resumes,
            suspends,
            dirty_at,
            ready_awaits,
            awaits_after_work,
            property_reads,
            buffer_reads,
            defaults,
            omitted,
        })
    }
}

impl Analysis {
    /// Register representations for the integer loop analysis (intloop.rs).
    /// Read-only: the per-register kinds and the emitted IR are unchanged.
    pub(crate) fn loop_reps(&self) -> Vec<crate::intloop::Rep> {
        use crate::intloop::Rep;
        self.kinds
            .iter()
            .map(|kind| match kind {
                Kind::Number => Rep::Number,
                Kind::UInt32 => Rep::UInt32,
                Kind::Bool => Rep::Bool,
                _ => Rep::Other,
            })
            .collect()
    }

    /// Fast lowering without scalar specialization: every register stays
    /// managed and only jumps and verified no-ops are pure. It replaces ticks
    /// with stored positions and deferred charges, so functions with nothing to
    /// specialize (including unverified generators) run without
    /// the explicit-budget strict path.
    pub(crate) fn plain(function: &Function) -> Self {
        let count = function.blocks.len();
        let (resumes, suspends) = continuations(function);
        Self {
            native_strings: false,
            native_results: Vec::new(),
            arrivals: Vec::new(),
            late: BTreeMap::new(),
            kinds: vec![Kind::Dynamic; function.registers],
            entry_checks: Vec::new(),
            read_checks: BTreeMap::new(),
            optional_reads: OptionalReads::new(),
            checked_defaults: OptionalReads::new(),
            pure: function
                .blocks
                .iter()
                .map(|block| matches!(block.operation, Operation::Jump { .. } | Operation::Poll | Operation::ProvenUnwrap))
                .collect(),
            groups: (0..count).map(|pc| (pc, pc + 1)).collect(),
            resumes,
            suspends,
            dirty_at: vec![Vec::new(); count],
            ready_awaits: Vec::new(),
            awaits_after_work: BTreeMap::new(),
            property_reads: vec![false; count],
            buffer_reads: vec![false; count],
            defaults: Vec::new(),
            omitted: vec![None; count],
        }
    }
}

/// Verified continuation PCs of an await (42) or a generator start/yield
/// (62/63): the next instruction, plus its catch block for a rejected await.
fn continuations(function: &Function) -> (Vec<usize>, bool) {
    let mut resumes = vec![0];
    let mut suspends = false;
    for block in &function.blocks {
        let Operation::Value { opcode, .. } = block.operation else {
            continue;
        };
        if opcode == 42 || (function.is_generator && matches!(opcode, 62 | 63)) {
            suspends = true;
            if block.pc + 1 < function.blocks.len() {
                resumes.push(block.pc + 1);
            }
            if let Some(catch) = rejection(function, block.pc) {
                resumes.push(catch.block);
            }
        }
    }
    resumes.sort_unstable();
    resumes.dedup();
    (resumes, suspends)
}

/// Original instructions charged by one native group: a pure run, a weighted
/// pure scalar call (CALL plus its expanded callee), or one effect.
fn group_cost(
    function: &Function,
    analysis: &Analysis,
    kernels: &[Option<Kernel>],
    (start, end): (usize, usize),
) -> usize {
    match function.blocks[start].operation {
        Operation::Call { target, .. } if analysis.pure[start] => {
            1 + kernels[target].as_ref().unwrap().instructions
        }
        _ => end - start,
    }
}

fn group_successors(function: &Function, analysis: &Analysis, end: usize) -> Vec<usize> {
    let last = end - 1;
    let block = &function.blocks[last];
    let mut next = Vec::with_capacity(3);
    match block.operation {
        Operation::Jump { target } => next.push(target),
        Operation::Branch { when_false, .. } => {
            next.push(when_false);
            next.push(last + 1);
        }
        Operation::Return { .. } | Operation::Throw { .. } | Operation::Panic { .. } => {}
        _ => next.push(last + 1),
    }
    if !analysis.pure[last] {
        if let Some(catch) = block.catch {
            next.push(catch.block);
        }
    }
    next.retain(|&pc| pc < function.blocks.len());
    next
}

/// Place conditional checkpoints so deferred charges never exceed MAX_PENDING
/// on any path. A site flushes when the native counter exceeds its threshold;
/// sites sit on every target of a backward edge (every loop) and wherever a
/// forward path would otherwise pass MAX_PENDING. Returns each group's
/// threshold, or None where no check is needed. Thresholds leave room for the
/// longest forward run to the next site, so loops flush about every
/// MAX_PENDING instructions, as the former per-group checks did.
fn check_sites(
    function: &Function,
    analysis: &Analysis,
    kernels: &[Option<Kernel>],
) -> Vec<Option<usize>> {
    let groups = &analysis.groups;
    let count = groups.len();
    let mut index = vec![usize::MAX; function.blocks.len()];
    for (group, &(start, _)) in groups.iter().enumerate() {
        index[start] = group;
    }
    let cost: Vec<usize> = groups
        .iter()
        .map(|&group| group_cost(function, analysis, kernels, group))
        .collect();
    let successors: Vec<Vec<usize>> = groups
        .iter()
        .map(|&(_, end)| {
            group_successors(function, analysis, end)
                .into_iter()
                .map(|pc| index[pc])
                .collect()
        })
        .collect();
    // POLL carries no register effects. Make it a conditional site, not an
    // unconditional runtime call. Retain the CFG proof for older packages,
    // extra catch edges and scalar calls weighted by their expanded bodies.
    let mut check: Vec<bool> = groups.iter()
        .map(|&(start, _)| matches!(function.blocks[start].operation, Operation::Poll))
        .collect();
    let mut backward = vec![false; count];
    for (group, next) in successors.iter().enumerate() {
        for &target in next {
            debug_assert!(target != usize::MAX, "group successors start groups");
            if target <= group {
                check[target] = true;
                backward[target] = true;
            }
        }
    }
    // Forward pass in PC order: every remaining edge goes forward, so each
    // group's predecessors are final. Entry and resumed frames start at 0.
    let mut incoming = vec![0usize; count];
    for group in 0..count {
        let threshold = (MAX_PENDING / 2).min(MAX_PENDING - cost[group]);
        let mut after = incoming[group];
        if check[group] || after + cost[group] > MAX_PENDING {
            check[group] = true;
            after = if backward[group] {
                threshold
            } else {
                after.min(threshold)
            };
        }
        let out = after + cost[group];
        debug_assert!(out <= MAX_PENDING);
        for &target in &successors[group] {
            if target > group {
                incoming[target] = incoming[target].max(out);
            }
        }
    }
    // Longest run from each site to the next site or exit. A site may let the
    // counter reach MAX_PENDING minus that run; the first pass's conservative
    // thresholds guarantee the result is never negative.
    let mut run = vec![0usize; count];
    for group in (0..count).rev() {
        let longest = successors[group]
            .iter()
            .filter(|&&target| target > group && !check[target])
            .map(|&target| run[target])
            .max()
            .unwrap_or(0);
        run[group] = cost[group] + longest;
    }
    (0..count)
        .map(|group| check[group].then(|| MAX_PENDING - run[group]))
        .collect()
}

/// A checkpoint is due once per up to 256 charged instructions. The weight
/// lays the poll and its spills out of the loop's straight-line path.
const CHECK_DUE: &str = r#"!{!"branch_weights", i32 1, i32 64}"#;

fn conditional_checkpoint(
    out: &mut String, id: usize, pc: usize, label: &str, threshold: usize,
    pairs: Option<&stack_pair::Pairs>, texts: Option<&texts::Texts>,
) {
    writeln!(out, "  %before_{label} = load i32, ptr %pending\n  %needs_check_{label} = icmp ugt i32 %before_{label}, {threshold}\n  br i1 %needs_check_{label}, label %check_{label}, label %body_{label}, !prof {CHECK_DUE}\ncheck_{label}:").unwrap();
    checkpoint(out, id, pc, &format!("group_{label}"));
    // Mixed expressions and failed read checks cannot continue a native pair.
    if let Some(pairs) = pairs { pairs.after_checkpoint(out, pc); }
    if let Some(texts) = texts { texts.after_checkpoint(out); }
    writeln!(out, "  br label %body_{label}\nbody_{label}:").unwrap();
}

// Never a source of the position: a countdown poll can skip the helper.
pub(crate) fn checkpoint(out: &mut String, id: usize, pc: usize, suffix: &str) {
    out.push_str("  ; silicts-internal\n");
    writeln!(out, "  %pending_{suffix} = load i32, ptr %pending\n  %checkpoint_{suffix} = call i32 @uvm_aot_checkpoint(ptr %ctx, i32 {id}, i32 {pc}, i32 %pending_{suffix})").unwrap();
    // A failed checkpoint has already settled its own charges.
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

/// Fast-path status edge. Every non-OK status leaves through `%exit`, which
/// charges the frame's deferred instructions exactly once before returning.
pub(crate) fn fast_status(out: &mut String, status: &str, suffix: &str, next: &str) {
    writeln!(out, "  %ok_{suffix} = icmp eq i32 %{status}, 0\n  br i1 %ok_{suffix}, label %{next}, label %fail_{suffix}, !prof !3\nfail_{suffix}:\n  store i32 %{status}, ptr %exit_status\n  br label %exit").unwrap();
}

// Only reached after an immediately successful scalar await. No MOVE
// charge or managed reload. Only the native-only transfer needs a deferred
// writeback. A suspended task returns before this block and reloads its
// own result through the resume entry.
fn forward_await(out: &mut String, pc: usize, a: usize, b: usize, analysis: &Analysis, dirty: bool) {
    let kinds = &analysis.kinds;
    debug_assert!(kinds[a] == kinds[b] || kinds[a] == Kind::Number && kinds[b] == Kind::UInt32);
    writeln!(out, "await_copy_{pc}:\n  ; silicts-internal\n  %await_bits_{pc} = load {}, ptr %r{b}", kinds[b].llvm()).unwrap();
    let value = if kinds[a] == kinds[b] {
        format!("%await_bits_{pc}")
    } else {
        writeln!(out, "  %await_number_{pc} = uitofp i32 %await_bits_{pc} to double").unwrap();
        format!("%await_number_{pc}")
    };
    writeln!(out, "  store {} {value}, ptr %r{a}\n  store i1 {dirty}, ptr %dirty_{a}\n  br label %pc_{}", kinds[a].llvm(), pc + 1).unwrap();
}

/// `pc` only names the labels and values of this site.
pub(crate) fn flush(
    out: &mut String, kinds: &[Kind], registers: &[usize], pc: impl std::fmt::Display,
) {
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
        fast_status(
            out,
            &format!("flushed_status_{pc}_{register}"),
            &format!("flushed_{pc}_{register}"),
            &format!("flush_done_{pc}_{register}"),
        );
        writeln!(out, "flush_done_{pc}_{register}:\n  store i1 false, ptr %dirty_{register}\n  br label %flushed_{pc}_{register}\nflushed_{pc}_{register}:").unwrap();
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_scalar(
    out: &mut String,
    operation: Operation,
    kinds: &[Kind],
    program: &Program,
    pc: usize,
    omitted: Option<usize>,
    prefix: &[crate::ir::Block],
    plan: arithmetic::Plan,
) {
    let constants = &program.constants;
    if let Operation::KnownTagTest { destination, result } = operation {
        writeln!(out, "  ; silicts-pc {pc}\n  store i1 {result}, ptr %r{destination}\n  store i1 true, ptr %dirty_{destination}").unwrap();
        return;
    }
    let operation = bitwise::decode(operation);
    let Operation::Value { opcode, a, b, c } = operation else {
        return;
    };
    // Debug consumers cannot recover the individual PCs from a fused native
    // region's entry label. Keep exact provenance without changing execution.
    writeln!(out, "  ; silicts-pc {pc}").unwrap();
    if let Some(parameter) = omitted {
        // `parameter === undefined` of a default-parameter prologue: the entry
        // guard recorded whether the managed argument was undefined.
        writeln!(out, "  %scalar_{pc} = load i1, ptr %omitted_{parameter}\n  store i1 %scalar_{pc}, ptr %r{a}\n  store i1 true, ptr %dirty_{a}").unwrap();
        return;
    }
    let result_type = kinds[a].llvm();
    let result = if matches!(opcode, 90..=96) {
        bitwise::emit(out, operation, kinds, pc, prefix, constants)
    } else if opcode == 0 {
        match constants[b] {
            Constant::Number(number) if kinds[a] == Kind::UInt32 => (number as u32).to_string(),
            Constant::Number(number) => format!("0x{:016X}", number.to_bits()),
            Constant::Bool(value) => value.to_string(),
            Constant::Primitive { kind, bits } => primitive::literal(kind, bits),
            _ => unreachable!(),
        }
    } else {
        // Unary value operations use a one-argument window. Primitive casts
        // encode the source register directly.
        let selector = b;
        let b = if opcode == 55 { c & 0xffff } else { b };
        let left_type = kinds[b].llvm();
        writeln!(out, "  %left_{pc} = load {left_type}, ptr %r{b}").unwrap();
        if opcode == 60 && program.machine_numbers() {
            machine_plan::emit(out, c, kinds, b, pc, plan)
        } else if opcode == 55 && selector == 32 {
            // Ordered nonzero rejects NaN and both signs of zero. Integer
            // lanes keep their source width, including high bits of u64.
            let op = if matches!(left_type, "float" | "double") {
                format!("fcmp one {left_type} %left_{pc}, 0.0")
            } else {
                format!("icmp ne {left_type} %left_{pc}, 0")
            };
            writeln!(out, "  %truthy_{pc} = {op}").unwrap();
            format!("%truthy_{pc}")
        } else if opcode == 55 && selector != 35 {
            fp::emit_unary(out, selector, kinds[b], pc)
        } else if opcode == 55 || (opcode == 60 && primitive::decode(c).1 == 0) {
            conversion::emit(out, kinds[b], kinds[a], pc)
        } else if opcode == 60 {
            let (kind, operation, right) = primitive::decode(c);
            if !primitive::unary(operation) {
                writeln!(
                    out,
                    "  %right_{pc} = load {}, ptr %r{right}",
                    primitive::llvm(kind)
                )
                .unwrap();
            }
            let mut left = format!("%left_{pc}");
            let mut right = format!("%right_{pc}");
            plan.fences.apply(out, kind, pc, &mut left, &mut right);
            primitive::emit(out, kind, operation, &left, &right, pc, plan.integer)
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
            if !integer {
                plan.fences.apply(out, 10, pc, &mut left, &mut right);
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

/// Guard of a default-parameter prologue's parameter (`DefaultParameter`): an
/// exact `kind` or `undefined`. Undefined keeps the managed argument and stores
/// the prologue's literal in the native local; any other kind restarts in
/// strict code. With `flag`, it also records in `%omitted_N` whether the
/// argument was undefined, for the prologue's native comparison.
fn guard_default(
    out: &mut String,
    register: usize,
    kind: Kind,
    prefix: &str,
    literal: &str,
    flag: bool,
) {
    let label = format!("{prefix}_{register}");
    let record = |value: bool| {
        if flag {
            format!("  store i1 {value}, ptr %omitted_{register}\n")
        } else {
            String::new()
        }
    };
    load_scalar(out, register, kind, prefix, &format!("{label}_absent"));
    writeln!(out, "{}  br label %{label}_done\n{label}_absent:\n  %{label}_undefined = call i32 @uvm_aot_is_undefined(ptr %ctx, i32 {register})\n  %{label}_omitted = icmp eq i32 %{label}_undefined, 1\n  br i1 %{label}_omitted, label %{label}_default, label %guard_fallback, !prof !3\n{label}_default:\n  store {} {literal}, ptr %r{register}\n{}  br label %{label}_done\n{label}_done:", record(false), kind.llvm(), record(true)).unwrap();
}

/// The LLVM literal of a native scalar constant.
fn scalar_literal(constant: &Constant) -> String {
    match *constant {
        Constant::Number(number) => format!("0x{:016X}", number.to_bits()),
        Constant::Bool(value) => value.to_string(),
        Constant::Primitive { kind, bits } => primitive::literal(kind, bits),
        _ => unreachable!("default-parameter literals are native scalars"),
    }
}

/// Unpack one entry or continuation input in the mask's register order.
fn load_input(out: &mut String, masks: [u32; 2], register: usize, destination: usize, kind: Kind, prefix: &str, failure: Option<&str>) {
    let label = format!("{prefix}_{register}");
    let bit = 1u32 << register;
    let [first, second] = masks.map(|mask| (mask & (bit - 1)).count_ones());
    // A branch-local register is loaded only on its own edge. A shared
    // register can have a different packed index if earlier slots differ.
    let slot = if masks[0] & bit == 0 {
        second.to_string()
    } else if masks[1] & bit == 0 || first == second {
        first.to_string()
    } else {
        writeln!(out, "  %{label}_slot = select i1 %first_resume, i32 {first}, i32 {second}").unwrap();
        format!("%{label}_slot")
    };
    unpack_slot(out, &slot, destination, kind, &label, failure);
}

fn unpack_slot(out: &mut String, slot: &str, destination: usize, kind: Kind, label: &str, failure: Option<&str>) {
    if let Some(failure) = failure {
        let weights = guard_weights(failure, true);
        let tag = if kind == Kind::UInt32 { Kind::Number.tag() } else { kind.tag() };
        writeln!(out, "  %{label}_tag_ptr = getelementptr i8, ptr %input_tags, i32 {slot}\n  %{label}_tag = load i8, ptr %{label}_tag_ptr\n  %{label}_ok = icmp eq i8 %{label}_tag, {tag}\n  br i1 %{label}_ok, label %{label}_loaded, label %{failure}{weights}\n{label}_loaded:").unwrap();
    }
    writeln!(out, "  %{label}_bits_ptr = getelementptr i64, ptr %input_bits, i32 {slot}\n  %{label}_input = load i64, ptr %{label}_bits_ptr").unwrap();
    if kind == Kind::UInt32 {
        writeln!(out, "  %{label}_value = bitcast i64 %{label}_input to double").unwrap();
        if let Some(failure) = failure {
            unpack_unsigned(out, destination, label, failure);
        } else {
            // The fixed emitter owns every spill. Whole-function unsigned
            // proofs exclude parameters, catch bindings and await results.
            // Sparse inactive slots are zero. No dynamic source can inject
            // a fraction, negative zero, NaN or an out-of-range value here.
            writeln!(out, "  %{label}_integer = fptoui double %{label}_value to i32\n  store i32 %{label}_integer, ptr %r{destination}").unwrap();
        }
    } else {
        store_bits(out, destination, kind, &format!("%{label}_input"), label);
    }
}

// A missing optional argument, nullish result or mixed expression is an
// ordinary alternate path. Bias only checks leading to a trap or strict code.
fn guard_weights(failure: &str, success_first: bool) -> &'static str {
    if failure == "guard_fallback" || failure.contains("_trap") || failure.contains("_strict_") {
        if success_first { ", !prof !3" } else { ", !prof !4" }
    } else {
        ""
    }
}

fn load_scalar(out: &mut String, register: usize, kind: Kind, prefix: &str, failure: &str) {
    let weights = guard_weights(failure, true);
    if let Kind::Primitive(primitive_kind) = kind {
        let label = format!("{prefix}_{register}");
        writeln!(out, "  %{label}_status = call i32 @uvm_aot_try_get_primitive(ptr %ctx, i32 {register}, i32 {primitive_kind}, ptr %guard_temp_{register})\n  %{label}_ok = icmp eq i32 %{label}_status, 1\n  br i1 %{label}_ok, label %{label}_loaded, label %{failure}{weights}\n{label}_loaded:\n  %{label}_value = load i64, ptr %guard_temp_{register}").unwrap();
        let value = primitive::from_bits(out, primitive_kind, &format!("%{label}_value"), &label);
        writeln!(out, "  store {} {value}, ptr %r{register}", kind.llvm()).unwrap();
        return;
    }
    let name = if kind.numeric() { "number" } else { "bool" };
    let ty = if kind.numeric() { "double" } else { "i32" };
    let label = format!("{prefix}_{register}");
    writeln!(out, "  %{label}_status = call i32 @uvm_aot_try_get_{name}(ptr %ctx, i32 {register}, ptr %guard_temp_{register})\n  %{label}_ok = icmp eq i32 %{label}_status, 1\n  br i1 %{label}_ok, label %{label}_loaded, label %{failure}{weights}\n{label}_loaded:\n  %{label}_value = load {ty}, ptr %guard_temp_{register}").unwrap();
    match kind {
        Kind::Number => writeln!(out, "  store double %{label}_value, ptr %r{register}").unwrap(),
        Kind::Bool => writeln!(out, "  %{label}_bool = trunc i32 %{label}_value to i1\n  store i1 %{label}_bool, ptr %r{register}").unwrap(),
        Kind::UInt32 => unpack_unsigned(out, register, &label, failure),
        _ => unreachable!(),
    }
}

fn unpack_unsigned(out: &mut String, register: usize, label: &str, failure: &str) {
    let weights = guard_weights(failure, true);
    // Branch before fptoui: NaN/out-of-range conversion is poison in
    // LLVM. The round trip additionally rejects fractional values.
    writeln!(out, "  %{label}_low = fcmp oge double %{label}_value, 0.000000e+00\n  %{label}_high = fcmp ole double %{label}_value, 0x{:016X}\n  %{label}_range = and i1 %{label}_low, %{label}_high\n  %{label}_bits = bitcast double %{label}_value to i64\n  %{label}_not_negzero = icmp ne i64 %{label}_bits, 9223372036854775808\n  %{label}_valid = and i1 %{label}_range, %{label}_not_negzero\n  br i1 %{label}_valid, label %{label}_convert, label %{failure}{weights}\n{label}_convert:\n  %{label}_integer = fptoui double %{label}_value to i32\n  %{label}_roundtrip = uitofp i32 %{label}_integer to double\n  %{label}_exact = fcmp oeq double %{label}_value, %{label}_roundtrip\n  br i1 %{label}_exact, label %{label}_stored, label %{failure}{weights}\n{label}_stored:\n  store i32 %{label}_integer, ptr %r{register}", f64::from(u32::MAX).to_bits()).unwrap();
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
    writeln!(out, "  %property_{pc} = call i32 @uvm_aot_try_property_scalar(ptr %ctx, i32 {target}, i32 {destination}, i32 {arguments}, i32 {}, ptr %produced_bits)\n  switch i32 %property_{pc}, label %property_failed_{pc} [\n    i32 0, label %property_native_{pc}\n    i32 4, label %property_generic_{pc}\n  ]\nproperty_failed_{pc}:\n  store i32 %property_{pc}, ptr %exit_status\n  br label %exit\nproperty_native_{pc}:\n  %property_raw_{pc} = load i64, ptr %produced_bits", kind.tag()).unwrap();
    store_bits(out, destination, kind, &format!("%property_raw_{pc}"), &format!("property_{pc}"));
    writeln!(out, "  store i1 true, ptr %dirty_{destination}\n  br label %{next}\nproperty_generic_{pc}:").unwrap();
}

// The wire bits are shared by the scalar callback, property and frame ABIs.
// In particular, a u64 must never take a round trip through a double.
/// The raw bits that the scalar adapters take for one native value.
fn scalar_bits(out: &mut String, kind: Kind, value: &str, label: &str) -> String {
    match kind {
        Kind::Primitive(kind) => return primitive::to_bits(out, kind, value, label),
        Kind::Bool => writeln!(out, "  %{label}_bits = zext i1 {value} to i64").unwrap(),
        Kind::UInt32 => writeln!(out, "  %{label}_number = uitofp i32 {value} to double\n  %{label}_bits = bitcast double %{label}_number to i64").unwrap(),
        Kind::Number => writeln!(out, "  %{label}_bits = bitcast double {value} to i64").unwrap(),
        _ => unreachable!(),
    }
    format!("%{label}_bits")
}

fn store_bits(out: &mut String, destination: usize, kind: Kind, raw: &str, label: &str) {
    let value = match kind {
        Kind::Primitive(kind) => primitive::from_bits(out, kind, raw, label),
        Kind::Number => {
            writeln!(out, "  %{label}_number = bitcast i64 {raw} to double").unwrap();
            format!("%{label}_number")
        }
        Kind::Bool => {
            writeln!(out, "  %{label}_bool = trunc i64 {raw} to i1").unwrap();
            format!("%{label}_bool")
        }
        _ => unreachable!(),
    };
    writeln!(out, "  store {} {value}, ptr %r{destination}", kind.llvm()).unwrap();
}

// A genuinely mixed read may feed a short arithmetic expression before
// returning to managed storage. A missed scalar load still has every live
// input in the frame. Evaluate only that expression there and rejoin at
// its managed consumer. The mismatched source and expression outputs
// only have managed copies on that edge. No path may consume an outdated
// native copy before the next definition, including the next iteration.
fn managed_join<'a>(
    function: &'a Function,
    analysis: &Analysis,
    group: usize,
    native_uses: Option<&NativeUses>,
) -> Option<&'a [crate::ir::Block]> {
    let &(first, end) = analysis.groups.get(group + 1)?;
    if !analysis.pure[first] || end - first > 4 || function.is_generator {
        return None;
    }
    let expression = &function.blocks[first..end];
    if expression.iter().any(|b| function.releases_at(b.pc).next().is_some()) { return None; }
    if expression.iter().any(|block| {
        block.catch.is_some() || !matches!(block.operation, Operation::Value { opcode: 0 | 3..=13, .. })
    }) {
        return None;
    }
    if let Some(uses) = native_uses {
        let stale = function.blocks[first - 1..end].iter()
            .flat_map(|block| writes(block.operation).into_iter().flatten())
            .any(|reg| uses.needs(end, reg));
        // A mixed MOVE or arithmetic result can retain a managed payload.
        // A later numeric iteration must replace it before the next effect
        // even when no native consumer needs the temporary any more.
        let replaced = analysis.dirty_at.get(end).is_some_and(|flush| {
            expression.iter().all(|block| match block.operation {
                Operation::Value { opcode: 3..=8 | 13, a, .. } => flush.contains(&a),
                _ => true,
            })
        });
        if !stale && replaced {
            return Some(expression);
        }
    }
    // A terminal managed tail never starts another native iteration.
    for block in function.blocks[end..].iter().take(8) {
        if block.catch.is_some() || analysis.pure[block.pc] {
            return None;
        }
        match block.operation {
            Operation::Return { .. } => return Some(expression),
            Operation::Value { opcode: 0 | 3..=13 | 38 | 39, .. } => {}
            _ => return None,
        }
    }
    None
}

// A mismatched scalar is a completed operation with a managed result.
// Never send it through exception dispatch or retry the read. A statically
// verified call result has no dynamic continuation and must fail closed.
fn producer_status(out: &mut String, pc: usize, status: &str, allow_mixed: bool, optional: bool) {
    if optional {
        debug_assert!(allow_mixed);
        let nullish = uvm_runtime::aot::SCALAR_NULLISH;
        writeln!(out, "  store i32 %producer_{pc}, ptr %optional_status\n  %wrong_tag_{pc} = icmp eq i32 %producer_{pc}, 4\n  %absent_{pc} = icmp eq i32 %producer_{pc}, {nullish}\n  %mixed_tag_{pc} = or i1 %wrong_tag_{pc}, %absent_{pc}\n  %{status}_{pc} = select i1 %mixed_tag_{pc}, i32 0, i32 %producer_{pc}").unwrap();
        return;
    }
    let mismatch = if allow_mixed { 0 } else { 2 };
    writeln!(out, "  %mixed_tag_{pc} = icmp eq i32 %producer_{pc}, 4\n  %{status}_{pc} = select i1 %mixed_tag_{pc}, i32 {mismatch}, i32 %producer_{pc}").unwrap();
}

/// The producer's status covers one private coalescing expression. Only
/// status 5 chooses the literal. Status 4 must trap at the present arm's
/// UNBOX after the two original test/branch charges and any checkpoint.
fn optional_arm(out: &mut String, pc: usize, read: OptionalRead) {
    let OptionalRead { source, destination, tag, .. } = read;
    writeln!(out, "  %optional_check_{pc} = load i32, ptr %optional_status\n  %invalid_{pc} = icmp eq i32 %optional_check_{pc}, 4\n  br i1 %invalid_{pc}, label %optional_trap_{pc}, label %optional_present_{pc}, !prof !4\noptional_trap_{pc}:\n  ; silicts-pc {pc}\n  store i32 {pc}, ptr %position_pc, !alias.scope !2\n  %optional_pending_{pc} = load i32, ptr %pending\n  %optional_charge_{pc} = add i32 %optional_pending_{pc}, 1\n  store i32 %optional_charge_{pc}, ptr %pending\n  %optional_error_{pc} = call i32 @uvm_aot_unbox(ptr %ctx, i32 {destination}, i32 {source}, i32 {tag}) cold\n  store i32 %optional_error_{pc}, ptr %exit_status\n  br label %exit\noptional_present_{pc}:").unwrap();
}

fn produced_bits(out: &mut String, pc: usize, destination: usize, kind: Kind) {
    writeln!(out, "  %produced_raw_{pc} = load i64, ptr %produced_bits").unwrap();
    store_bits(out, destination, kind, &format!("%produced_raw_{pc}"), &format!("produced_{pc}"));
}

#[allow(clippy::too_many_arguments)]
fn scalar_reload_after_effect(
    out: &mut String,
    id: usize,
    pc: usize,
    destination: usize,
    analysis: &Analysis,
    next: &str,
    source: &str,
    delivered: bool,
    join: Option<&[crate::ir::Block]>,
    site: Option<usize>,
) {
    let reload = format!("{source}_reload_{pc}");
    let kind = analysis.kinds[destination];
    writeln!(out, "{reload}:").unwrap();
    let load = |out: &mut String, failure: &str| {
        if delivered {
            let weights = guard_weights(failure, false);
            writeln!(out, "  br i1 %mixed_tag_{pc}, label %{failure}, label %produced_{pc}{weights}\nproduced_{pc}:").unwrap();
            produced_bits(out, pc, destination, kind);
        } else {
            load_scalar(out, destination, kind, &reload, failure);
        }
    };
    if analysis.read_checks.contains_key(&(pc + 1)) {
        load(out, &format!("read_trap_{}", pc + 1));
        writeln!(out, "  store i1 false, ptr %dirty_{destination}\n  br label %{next}").unwrap();
        return;
    }
    if analysis.optional_reads.contains_key(&pc) {
        debug_assert!(delivered);
        load(out, &format!("optional_test_{pc}"));
        writeln!(out, "  br label %optional_test_{pc}\noptional_test_{pc}:\n  store i1 false, ptr %dirty_{destination}\n  br label %{next}").unwrap();
        return;
    }
    if let Some(expression) = join {
        let first = pc + 1;
        let name = format!("mixed_{first}");
        load(out, &name);
        writeln!(out, "  store i1 false, ptr %dirty_{destination}\n  br label %{next}\n{name}:\n  ; silicts-internal\n  store i1 false, ptr %dirty_{destination}").unwrap();
        if let Some(threshold) = site {
            conditional_checkpoint(out, id, first, &name, threshold, None, None);
        }
        for block in expression {
            let Operation::Value { opcode, a, b, c } = block.operation else { unreachable!() };
            let op = operation_name(opcode).unwrap();
            let at = block.pc;
            let status = format!("mixed_result_{at}");
            let resume = format!("mixed_done_{at}");
            writeln!(out, "  ; silicts-pc {at}\n  store i32 {at}, ptr %position_pc, !alias.scope !2\n  %mixed_pending_{at} = load i32, ptr %pending\n  %mixed_count_{at} = add i32 %mixed_pending_{at}, 1\n  store i32 %mixed_count_{at}, ptr %pending\n  %{status} = call i32 @uvm_aot_{op}(ptr %ctx, i32 {a}, i32 {b}, i32 {c})").unwrap();
            fast_status(out, &status, &status, &resume);
            writeln!(out, "{resume}:\n  store i1 false, ptr %dirty_{a}").unwrap();
        }
        writeln!(out, "  br label %pc_{}", first + expression.len()).unwrap();
        return;
    }
    let fallback = format!("{source}_strict_{pc}");
    load(out, &fallback);
    // The completed effect stays completed: strict code continues at the next
    // unexecuted PC after this frame's deferred charges are settled.
    writeln!(out, "  store i1 false, ptr %dirty_{destination}\n  br label %{next}\n{fallback}:\n  ; silicts-internal\n  %{source}_pending_{pc} = load i32, ptr %pending\n  call void @uvm_aot_account(ptr %ctx, i32 %{source}_pending_{pc})\n  %{source}_resume_{pc} = call i32 @uvm_aot_enter_strict(ptr %ctx, i32 {})", pc + 1).unwrap();
    check_status(
        out,
        &format!("{source}_resume_{pc}"),
        &format!("{source}_resume_{pc}"),
        &format!("{source}_continue_{pc}"),
    );
    writeln!(out, "{source}_continue_{pc}:\n  %{source}_fallback_{pc} = call i32 @uvm_aot_fn_{id}_strict(ptr %ctx)\n  ret i32 %{source}_fallback_{pc}").unwrap();
}

/// Entry or restore guard of one native register.
fn guard_parameter(
    out: &mut String,
    program: &Program,
    analysis: &Analysis,
    register: usize,
    kind: Kind,
    prefix: &str,
) {
    match analysis
        .defaults
        .iter()
        .find(|default| default.register == register)
    {
        Some(default) => guard_default(
            out,
            register,
            kind,
            prefix,
            &scalar_literal(&program.constants[default.constant]),
            analysis.omitted.contains(&Some(register)),
        ),
        None => guard_scalar(out, register, kind, prefix),
    }
}

// A fresh check or a checked read also covers immutable local copies.
// Require a single definition, including both normal and exceptional writes.
// This is valid even for a frame suspended by the strict body, which executes
// the same assertions. Never propagate narrowing or a speculative guard.
fn checked_copies(function: &Function, analysis: &Analysis) -> Vec<bool> {
    let mut proven = vec![false; function.registers];
    let mut single = vec![None; function.registers];
    let mut repeated = vec![false; function.registers];
    for block in &function.blocks {
        for reg in writes(block.operation).into_iter().flatten() {
            if single[reg].replace(block.pc).is_some() {
                repeated[reg] = true;
            }
        }
        if let Some(catch) = block.catch {
            repeated[catch.register] = true;
        }
    }
    for &(reg, _) in &analysis.entry_checks {
        proven[reg] = !repeated[reg] && single[reg].is_none();
    }
    for (&pc, &(reg, _)) in &analysis.read_checks {
        if reg >= function.arity && !repeated[reg] && single[reg] == Some(pc - 1) {
            proven[reg] = true;
        }
    }
    loop {
        let mut changed = false;
        for (reg, &definition) in single.iter().enumerate().skip(function.arity) {
            let Some(pc) = definition else { continue };
            if repeated[reg] || proven[reg] { continue; }
            if let Operation::Value { opcode: 3, b, .. } = function.blocks[pc].operation {
                if proven[b] && analysis.kinds[reg] == analysis.kinds[b] {
                    proven[reg] = true;
                    changed = true;
                }
            }
        }
        if !changed { return proven; }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SavedScalar {
    Constant(u64),
    VaryingUnsigned,
}

// A finally completion flag can be constant at every live suspension even
// if it changes afterwards. Require exact bits for every reaching write,
// including signed zero, primitive widths and floating NaN payloads.
fn saved_scalar(
    program: &Program, function: &Function, uses: &NativeUses, resumes: &[usize],
    reg: usize, kinds: &[Kind],
) -> Option<SavedScalar> {
    let kind = kinds[reg];
    let mut result = None;
    for pc in uses.resume_definitions(function, resumes, reg, |source| kinds[source] == kind)? {
        let Operation::Value { opcode: 0, b, .. } = function.blocks[pc].operation else { return None };
        let bits = match (kind, program.constants.get(b)?) {
            (Kind::UInt32, _) => u64::from(crate::integer::unsigned_literal(program, b)?),
            (Kind::Number, Constant::Number(n)) => n.to_bits(),
            (Kind::Bool, Constant::Bool(value)) => u64::from(*value),
            (Kind::Primitive(k), Constant::Primitive { kind, bits }) if k == *kind => *bits,
            _ => return None,
        };
        let literal = SavedScalar::Constant(bits);
        if result.is_none() || result == Some(literal) {
            result = Some(literal);
        } else if kind == Kind::UInt32 {
            // The restore still needs the saved value, but every possible
            // writer proved that narrowing it to an unsigned integer is exact.
            result = Some(SavedScalar::VaryingUnsigned);
        } else {
            return None;
        }
    }
    result
}

/// A fixed continuation always re-enters this body. Its local native
/// scalars need a frame copy only for a managed consumer or for an actual
/// reload. A rematerialized literal has neither cost on a native-only path.
/// Keep managed writes and both yield outputs separate from scalar locals,
/// including when register allocation reuses a slot for a new value.
fn continuation_spills(
    f: &Function, analysis: &Analysis, restore: &[ResumeLoad], saved: &[Option<SavedScalar>],
) -> Option<Vec<Vec<usize>>> {
    let mut local: Vec<_> = analysis.kinds.iter().enumerate().map(|(reg, kind)|
        reg >= f.arity && kind.native() && (restore[reg] == ResumeLoad::Never
            || matches!(saved[reg], Some(SavedScalar::Constant(_))))
    ).collect();
    let mut managed = vec![false; f.blocks.len()];
    for block in &f.blocks {
        let pc = block.pc;
        // A failed speculative reload could transfer to a body that
        // expects the whole frame. Do not prune across such a boundary.
        if (analysis.property_reads[pc] || analysis.buffer_reads[pc])
            && !analysis.read_checks.contains_key(&(pc + 1)) && !analysis.optional_reads.contains_key(&pc)
        {
            return None;
        }
        if let Some(catch) = block.catch { local[catch.register] = false; }
        // A verified clock sample is effectful, but its successful result is
        // written straight to the typed local. Keep the clock call, its error
        // edge and pre-call state. Only the result may avoid a later writeback.
        let local_clock = matches!(block.operation, Operation::Value { opcode, a, .. }
            if f.clock_binding(block.operation).is_some() && analysis.kinds[a] == clock_kind(f, opcode));
        if !analysis.pure[pc] && !local_clock {
            for reg in writes(block.operation).into_iter().flatten() { local[reg] = false; }
        }
        // A scalar kernel can still need its physical arguments at the
        // depth limit. Await and yield consume their inputs before pruning.
        managed[pc] = !analysis.pure[pc] || matches!(block.operation,
            Operation::Call { .. } | Operation::Value { opcode: 42 | 63 | 70, .. });
    }
    if !local.contains(&true) { return None; }
    // Follow both edges of a throwing instruction. The normal destination
    // is not overwritten when control instead reaches a handler.
    let uses = NativeUses::new(f, &managed)?;
    let mut spills = analysis.dirty_at.clone();
    for (pc, regs) in spills.iter_mut().enumerate() {
        regs.retain(|&reg| !local[reg] || uses.needs(pc, reg));
    }
    Some(spills)
}

// A verified sparse frame can have disjoint live ranges after different
// awaits. Plan one compact transfer per continuation, reusing the same
// scratch space and the existing entry checkpoint. Keep the union when
// the savings are tiny or duplicating shared loads would inflate the body.
struct ResumeRow {
    pc: usize,
    slots: Vec<usize>,
}

fn compact_resumes(resumes: &[usize], saved: &[usize], uses: &NativeUses) -> Vec<ResumeRow> {
    // resumes starts with the fresh entry, which has its own argument list.
    if !(3..=5).contains(&resumes.len()) || saved.len() < 4 { return Vec::new(); }
    let mut rows = Vec::new();
    let mut total = 0;
    for &pc in &resumes[1..] {
        let slots: Vec<_> = saved.iter().copied().filter(|&r| uses.needs(pc, r)).collect();
        total += slots.len();
        if slots.len() + 2 > saved.len() || total > saved.len() * 3 / 2 {
            return Vec::new();
        }
        rows.push(ResumeRow { pc, slots });
    }
    rows
}

/// Emit one function's unlimited-budget native body as `definition` (for
/// example `internal i32 @uvm_aot_fn_3_fast` or, in fast-only fixed firmware,
/// `i32 @uvm_aot_fn_3`). Effects store their exact position in the
/// invocation's `Position` record and charge a native counter instead of
/// calling `uvm_aot_tick`. Returns whether the body continues in the strict
/// copy (`_strict`), which the caller must then emit.
///
/// With `loops`, a verified single body also gets integer versions of its
/// counted loop nests (`loopemit::apply`; the outcomes stay in `loops`).
#[allow(clippy::too_many_arguments)]
pub(super) fn emit(
    out: &mut String,
    program: &Program,
    function: &Function,
    id: usize,
    analysis: &Analysis,
    kernels: &[Option<Kernel>],
    property_kernels: &[Option<uvm_runtime::aot::PropertyKernel>],
    verified_fixed: bool,
    dispatch: crate::Dispatch,
    xtensa: bool,
    definition: &str,
    mut loops: Option<&mut crate::loopemit::Request>,
    native_layout: Option<uvm_runtime::kernel::layout::Layout10>,
    bodies: &[Option<calls::Body>],
) -> bool {
    // The rows and windows of texts give way to a lowering that covers more.
    let (start, mut given, mut rounds) = (out.len(), Some(BTreeSet::new()), 0);
    loop {
        out.truncate(start);
        match emit_body(out, program, function, id, analysis, kernels, property_kernels, verified_fixed, dispatch,
            xtensa, definition, loops.as_deref_mut(), native_layout, bodies, given.as_ref()) {
            Ok(strict) => return strict,
            Err(taken) => {
                rounds += 1;
                given = given.filter(|_| !taken.is_empty() && rounds < 4).map(|all| &all | &taken);
            }
        }
    }
}

/// The error has the instructions that another lowering took from the texts,
/// or none if their labels do not hold at all.
#[allow(clippy::too_many_arguments)]
fn emit_body(
    out: &mut String,
    program: &Program,
    function: &Function,
    id: usize,
    analysis: &Analysis,
    kernels: &[Option<Kernel>],
    property_kernels: &[Option<uvm_runtime::aot::PropertyKernel>],
    verified_fixed: bool,
    dispatch: crate::Dispatch,
    xtensa: bool,
    definition: &str,
    loops: Option<&mut crate::loopemit::Request>,
    native_layout: Option<uvm_runtime::kernel::layout::Layout10>,
    bodies: &[Option<calls::Body>],
    direct_texts: Option<&BTreeSet<usize>>,
) -> Result<bool, BTreeSet<usize>> {
    let mut layout = crate::loopemit::Layout::default();
    let mut body = String::new();
    let out_final = out;
    let out = &mut body;
    let mut unwind = crate::Unwind::<true>::default();
    let single = verified_fixed && program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION;
    let scalar_sites = if single && !analysis.ready_awaits.is_empty() {
        scalar_await_sites(function, &analysis.pure, &analysis.kinds)
    } else {
        Vec::new()
    };
    let await_releases = if single && !function.suspensions.is_empty() {
        await_releases(function)
    } else { Vec::new() };
    let predecessor = await_predecessors(function, &analysis.pure, &analysis.kinds,
        &analysis.ready_awaits, &await_releases);
    let scale_regions = (single && xtensa).then(|| scaling::regions(function));
    let arithmetic = arithmetic::plan(program, function);
    let sites = check_sites(function, analysis, kernels);
    let mixed_reads = verified_fixed && !function.is_generator && (0..function.blocks.len()).any(|pc| {
        (analysis.property_reads[pc] || analysis.buffer_reads[pc])
            && !analysis.read_checks.contains_key(&(pc + 1)) && !analysis.optional_reads.contains_key(&pc)
    });
    // Such a result is the frame's only escaping value and needs no slot.
    let scalar_return = |pc: usize| match function.blocks[pc].operation {
        Operation::Return { register } if single && !mixed_reads && !analysis.suspends
            && !function.is_async && !function.is_generator
            && analysis.dirty_at[pc].contains(&register)
            && verified_kind(function, register) == Some(match analysis.kinds[register] {
                Kind::UInt32 => Kind::Number,
                kind => kind,
            }) => Some(register),
        _ => None,
    };
    // A function without a result ends in one shared literal. The return
    // helper names that value, so the literal needs no managed register.
    let void_return = |pc: usize| single && !analysis.suspends && !function.is_async && !function.is_generator
        && calls::returns_nothing(program, function, pc);
    // The native body of a function that direct calls enter, and the bodies
    // that this function calls.
    let own = bodies.get(id).and_then(Option::as_ref);
    let entered = |pc: usize| native_layout.and_then(|layout| calls::at(function, analysis, bodies, pc).map(|body| (body, layout)));
    // A call of a function value can enter the body that the value names.
    let invokes_bodies = single && calls::closures::present(bodies) && function.blocks.iter().any(|block|
        matches!(block.operation, Operation::Value { opcode: 40 | 57, .. }));
    let direct_strings = single && native_layout.is_some();
    let switches = string_switch::Switches::plan(program, function, direct_strings);
    let mut texts = texts::Texts::plan(program, function, analysis,
        direct_strings && !mixed_reads && dispatch == crate::Dispatch::FastOnly, direct_texts, &switches);
    let staged = if single {
        refs::Staged::plan_native(program, function, analysis, direct_strings, &texts.dead_copies())
    } else {
        refs::Staged::default()
    };
    let byte_loops = if single && !mixed_reads && function.blocks.iter().any(|b|
        matches!(b.operation, Operation::Value { opcode: 54, b: 26 | 27 | 36..=55 | 57..=77, .. }
            | Operation::Value { opcode: 73 | 81..=84, .. })
            || !analysis.pure[b.pc] && matches!(b.operation, Operation::Value { opcode: 60, .. }))
    {
        seq::Loops::analyze_staged(program, function, analysis, &staged)
    } else {
        seq::Loops::default()
    };
    let ids = (single && !mixed_reads && !function.is_generator && analysis.optional_reads.is_empty())
        .then(|| comparison_ids(function, analysis));
    let native_id = |reg: usize| ids.as_ref().is_some_and(|flags| flags[reg]);
    // A direct field store reads its native local, like scalar arithmetic.
    let direct_stores = if single && !mixed_reads { views::store_sites(function, analysis) } else { Vec::new() };
    // Managed consumers already see the frame. Only native consumers need
    // a second copy, including reads on loop back edges and in catch blocks.
    // A managed operation whose verified result native code reads afterwards.
    let in_frame = |block: &crate::ir::Block| !analysis.pure[block.pc]
        && matches!(block.operation, Operation::Value { a, .. }
            if analysis.kinds[a].native() && frame_result(function, block.operation).is_some());
    let reloads = verified_fixed && function.blocks.iter().any(|block| {
        !analysis.pure[block.pc] && matches!(block.operation, Operation::Value { opcode: 60 | 73, .. }
            | Operation::Value { opcode: 55, b: 211 | 213 | 218, .. }) || in_frame(block)
    });
    let function_loans = if single && !mixed_reads && dispatch == crate::Dispatch::FastOnly && native_layout.is_some() {
        function_loans::Loans::plan(function, analysis, &staged)
    } else {
        function_loans::Loans::default()
    };
    // An immediately settled scalar await reads its operand's native bits
    // after the scheduler checkpoint. Keep these dependencies across loops,
    // preceding managed producers and other suspension entries too.
    let native_uses = (mixed_reads || reloads || (verified_fixed && analysis.suspends))
        .then(|| {
            let mut consumers = analysis.pure.clone();
            // An inline character read takes its index from the local.
            for (pc, block) in function.blocks.iter().enumerate().filter(|_| analysis.native_strings) {
                consumers[pc] |= matches!(strings::read(function, block.operation), Some(strings::Read::Unit { .. }));
            }
            // An inline range test or window access reads the local as well.
            for pc in byte_loops.consumers().chain(texts.consumers()).chain(function_loans.consumers()) { consumers[pc] = true; }
            for (pc, store) in direct_stores.iter().enumerate() { consumers[pc] |= store; }
            // A native call takes its scalar arguments from their locals.
            for (pc, native) in consumers.iter_mut().enumerate() { *native |= entered(pc).is_some(); }
            if !analysis.suspends {
                for (pc, native) in consumers.iter_mut().enumerate() { *native |= scalar_return(pc).is_some(); }
                return NativeUses::new(function, &consumers);
            }
            for block in &function.blocks {
                if let Operation::Value { opcode: 42, a, b, .. } = block.operation {
                    consumers[block.pc] = analysis.kinds[a].native() && analysis.kinds[b].native()
                        && analysis.ready_awaits.get(block.pc) != Some(&uvm_runtime::aot::AWAIT_READY_DISCARD);
                } else if let Operation::Value { opcode: 74, a, .. } = block.operation {
                    // A cached field store after reentry can read its source
                    // from the native local even if it has no other uses.
                    consumers[block.pc] = analysis.kinds[a].native();
                } else if checked::Checked::of(analysis, block.pc, block.operation).is_some() {
                    // Its inline form takes the operands from their locals.
                    consumers[block.pc] = true;
                }
            }
            NativeUses::new(function, &consumers)
        }).flatten();
    let needs_copy = |pc: usize, reg| native_uses.as_ref().is_none_or(|uses| uses.needs(pc + 1, reg));
    // The runtime wrote this verified result to its frame slot.
    let load_frame_result = |out: &mut String, pc: usize, a: usize| {
        if needs_copy(pc, a) {
            match native_layout.filter(|_| analysis.kinds[a] != Kind::UInt32) {
                Some(layout) => spills::load_result(out, analysis.kinds[a], a, pc, layout),
                None => load_scalar(out, a, analysis.kinds[a], &format!("result_{pc}"), "primitive_reload_trap"),
            }
        }
        writeln!(out, "  store i1 false, ptr %dirty_{a}").unwrap();
    };
    let restore = if analysis.suspends {
        native_uses.as_ref().and_then(|uses| uses.resume_loads(function, &analysis.resumes))
    } else {
        None
    };
    let resume_load = |reg: usize| restore.as_ref().map_or(ResumeLoad::Checked, |loads| loads[reg]);
    let restored = |reg: usize| analysis.suspends && resume_load(reg) != ResumeLoad::Never;
    // A verified fresh check also covers a saved argument if no operation
    // (including an await destination or catch binding) can replace it.
    // This never changes the caller proof or the package signature.
    let stable_inputs = (verified_fixed && analysis.suspends).then(|| checked_copies(function, analysis));
    let mut saved_scalars = vec![None; function.registers];
    if let Some(uses) = native_uses.as_ref().filter(|_| verified_fixed && restore.is_some()) {
        for (reg, kind) in analysis.kinds.iter().enumerate() {
            if (*kind == Kind::UInt32 || single && kind.native()) && restored(reg) {
                saved_scalars[reg] = saved_scalar(program, function, uses, &analysis.resumes, reg, &analysis.kinds);
            }
        }
    }
    // A dual module can resume via its budgeted body. Only fixed builds
    // know that the very same rematerialization code owns every resume.
    let pruned = restore.as_deref().filter(|_| single && dispatch == crate::Dispatch::FastOnly)
        .and_then(|loads| continuation_spills(function, analysis, loads, &saved_scalars));
    let dirty_at = pruned.as_ref().unwrap_or(&analysis.dirty_at);
    let exact_restore = |reg: usize, kind| verified_fixed && (single || verified_kind(function, reg) == Some(kind)
        || stable_inputs.as_ref().is_some_and(|proven| proven[reg]) || saved_scalars[reg].is_some());
    let literal = |reg: usize| matches!(saved_scalars[reg], Some(SavedScalar::Constant(_)));
    writeln!(out, "\n; native lowering: unlimited budget, stored positions, deferred charges\ndefine {} {{\nentry:\n  %pending = alloca i32\n  store i32 0, ptr %pending\n  %exit_status = alloca i32",
        own.map_or_else(|| format!("{definition}(ptr %ctx)"), |body| body.definition(id))).unwrap();
    debug_assert!(!analysis.native_strings || direct_strings);
    let string_stores = string_writes::Writes::plan(program, function, direct_strings);
    if !switches.is_empty() {
        out.push_str("  %switch_view = alloca %uvm_sview
");
    }
    let fits_depth = |kernel: &Kernel| single && function.bindings.depth_bound
        .is_some_and(|bound| bound + kernel.depth <= uvm_runtime::MAX_CALL_DEPTH);
    let field_loops = if single && !mixed_reads && function.blocks.iter().any(|block|
        matches!(block.operation, Operation::Value { opcode: 73 | 74, .. }))
    {
        let native_call = |target: usize| kernels[target].as_ref().is_some_and(fits_depth);
        crate::heap::Loops::analyze(function, &analysis.pure, native_call, |pc, reg, operand, write| {
            let expected = field_kind(operand);
            let actual = analysis.kinds[reg];
            if write {
                actual == expected || (actual == Kind::UInt32 && expected == Kind::Number)
            } else {
                // A leased field reload bypasses the frame and clears
                // its dirty bit. A later resume needs a physical copy.
                !restored(reg) && needs_copy(pc, reg) && actual == expected
            }
        })
    } else {
        crate::heap::Loops::default()
    };
    field_loops.entry(out);
    states::entry(out, function, &analysis.pure);
    let captured = cells::Handles::plan(function, &analysis.pure);
    let mut constructors = if single {
        construct::Constructors::analyze(program, function, analysis)
    } else {
        construct::Constructors::default()
    };
    if verified_fixed {
        constructors.plan_emplacement(function, analysis, &sites, dirty_at);
    }
    byte_loops.entry(out);
    let mut spilled;
    let dirty_at = if byte_loops.spills().next().is_some() {
        spilled = dirty_at.clone();
        for (pc, register) in byte_loops.spills() { spilled[pc].push(register); }
        &spilled
    } else { dirty_at };
    staged.entry(out);
    texts.settle(program, function, analysis, dirty_at, &switches);
    if let Some(layout) = native_layout { texts.entry(out, layout); }
    constructors.plan_runs(program, function, analysis, &sites, dirty_at, &arithmetic, (&captured, native_layout));
    // Bound expansion across repeated call sites as well as per projection.
    let mut alias_budget = function.share(256);
    let needs_depth = function.blocks.iter().enumerate().any(|(pc, block)| {
        analysis.pure[pc] && matches!(block.operation,
            Operation::Call { target, .. } if !fits_depth(kernels[target].as_ref().unwrap()))
    });
    let enters_bare = (0..function.blocks.len()).any(|pc| entered(pc).is_some_and(|(body, _)| body.bare(function, analysis, pc).is_some()));
    let needs_depth = needs_depth || enters_bare;
    if needs_depth {
        out.push_str("  %call_depth = call i32 @uvm_aot_call_depth(ptr %ctx)\n");
    }
    for default in analysis
        .defaults
        .iter()
        .filter(|default| analysis.omitted.contains(&Some(default.register)))
    {
        writeln!(
            out,
            "  %omitted_{} = alloca i1\n  store i1 false, ptr %omitted_{}",
            default.register, default.register
        )
        .unwrap();
    }
    // The entry checkpoint can transfer exact-width arguments, including
    // speculative inputs. Two continuations can select exact masks with a
    // single compare. For more continuations batch only the common inputs.
    // Defaults and integer narrowing need more than a tag.
    let produces = |kind| verified_fixed && matches!(kind, Kind::Number | Kind::Bool | Kind::Primitive(_));
    let passed = |reg: usize| own.and_then(|body| body.passed(reg)).filter(|&kind| kind == analysis.kinds[reg]);
    let mut inputs = analysis.checked_defaults.values().fold(0u32, |mask, d| mask | (1 << d.source));
    let mut resumes = [0u32; 2];
    for (reg, &kind) in analysis.kinds.iter().take(32).enumerate() {
        if !produces(kind) || analysis.defaults.iter().any(|default| default.register == reg) {
            continue;
        }
        if reg < function.arity && passed(reg).is_none() {
            inputs |= 1 << reg;
        }
        if literal(reg) { continue; }
        match resume_load(reg) {
            ResumeLoad::Always => {
                resumes[0] |= 1 << reg;
                resumes[1] |= 1 << reg;
            }
            ResumeLoad::Only(pc) if analysis.resumes.len() == 3 => {
                // Entry PC 0 comes first, then the two distinct saved PCs.
                let edge = usize::from(pc != analysis.resumes[1]);
                resumes[edge] |= 1 << reg;
            }
            _ => {}
        }
    }
    let batched = |reg: usize| reg < 32 && (resumes[0] | resumes[1]) & (1 << reg) != 0;
    // A compact list replaces individual probes when the 32-bit mask or
    // its two continuation layouts cannot represent a verified transfer.
    // The input positions below 32 still match the ordinary mask order.
    let from_frame = |r: usize| analysis.kinds[r].native() && restored(r)
        && !literal(r);
    let sparse = single && (0..function.registers).any(|r| {
        from_frame(r) && !batched(r) || r >= 32 && r < function.arity && analysis.kinds[r].native()
    });
    let mut args = Vec::new();
    let mut saved = Vec::new();
    if sparse {
        for r in 0..function.registers {
            if (r < 32 && inputs & (1 << r) != 0)
                || (r >= 32 && r < function.arity && analysis.kinds[r].native())
            { args.push(r); }
            if from_frame(r) { saved.push(r); }
        }
    }
    let produces_index = |pc: usize, opcode, a: usize, b| {
        analysis.buffer_reads[pc] && (guarded_index_read(opcode, b) || optional_index_read(opcode, b)
            || (opcode == 55 && b == 209))
            && produces(analysis.kinds[a])
    };
    // Both halves of a pair ask here. Only the generic call of a managed
    // result can store through its temporary. Bodies with a budget keep the
    // MOVE, because the budget can end between the two instructions.
    let merged_move = |pc: usize| {
        let target = function.bindings.json_move(pc).filter(|_| single && !analysis.buffer_reads[pc])?;
        let Operation::Value { a, .. } = function.blocks[pc].operation else { return None };
        (!analysis.kinds[a].native() && !analysis.kinds[target].native()).then_some(target)
    };
    let indexes = indexes::plan(program, function, analysis, single && !mixed_reads, produces_index);
    let number_keys = lookup::plan(function, analysis, single && !mixed_reads, produces_index);
    // A mixed read can continue in the strict copy, which reads every slot.
    let checked_slots = native_layout.filter(|_| single && !mixed_reads && dispatch == crate::Dispatch::FastOnly
        && function.blocks.iter().any(|b| matches!(b.operation, Operation::Value { opcode: 70, .. })))
        .map(|layout| (layout, unboxed::frame_uses(function, analysis)));
    let checked_numbers = native_layout.filter(|_| single && !mixed_reads && dispatch == crate::Dispatch::FastOnly)
        .and_then(|layout| checked::Plan::new(function, analysis, layout));
    // A slot that only ever holds one scalar kind owns nothing. Fixed code
    // writes it in place. Any other destination needs the checked setter.
    let publish = |out: &mut String, registers: &[usize], pc: &dyn std::fmt::Display| {
        let layout = native_layout.filter(|_| dispatch == crate::Dispatch::FastOnly);
        let (direct, checked): (Vec<_>, Vec<_>) = registers.iter().copied()
            .partition(|&r| layout.is_some() && spills::permanent(function, &analysis.kinds, &analysis.arrivals, r));
        if let Some(layout) = layout {
            spills::write_frame(out, function, &analysis.kinds, &analysis.arrivals, &direct, pc, layout);
        }
        if !checked.is_empty() || direct.is_empty() {
            flush(out, &analysis.kinds, &checked, pc);
        }
    };
    // Merged calls read the parameters from the frame.
    let merged_calls = |out: &mut String, budget: &mut usize| {
        let mark = out.len();
        let merged = aliases::terminal(out, program, function, analysis, &sites, own.zip(native_layout), budget);
        if merged.is_some() && !analysis.arrivals.is_empty() {
            let region = out.split_off(mark);
            publish(out, &analysis.arrivals, &"arrivals");
            out.push_str(&region);
        }
    };
    let text_layout = native_layout.filter(|_| direct_strings && !mixed_reads && dispatch == crate::Dispatch::FastOnly);
    let (repeats, decimals) = match text_layout {
        Some(_) => (texts::loops(function), texts::decimals(program, function)),
        None => Default::default(),
    };
    let unit_indices = if analysis.native_strings && single {
        lookup::unit_indices(function, analysis)
    } else {
        BTreeMap::new()
    };
    let insertions = lookup::insertions(function, analysis, single && !mixed_reads && verified_fixed);
    let dense_lookups = lookup::Dense::plan(program, function, analysis, &number_keys);
    dense_lookups.entry(out);
    let public_windows = cursor_window::Windows::plan(program, function, analysis, single && !mixed_reads && verified_fixed);
    public_windows.entry(out);
    let insertion_runs: BTreeMap<_, _> = insertions.keys().take(function.share(8)).filter_map(|&pc| {
        insert_run::prove(program, function, analysis, pc).map(|run| (pc, run))
    }).collect();
    for pc in insertion_runs.keys() {
        writeln!(out, "  %filled_{pc} = alloca i1\n  store i1 false, ptr %filled_{pc}").unwrap();
    }
    let stack_pairs = stack_pair::Pairs::plan(function, analysis, &sites, single && !mixed_reads);
    stack_pairs.entry(out);
    let cursor_steps = cursor::plan(function, analysis, &sites, single && !mixed_reads);
    let [row_loops, row_steps] = rows::plan(function, analysis, &sites, single && !mixed_reads);
    // One of these can step over the label of a group.
    let fused = stack_pairs.any() || !cursor_steps.is_empty() || !insertion_runs.is_empty()
        || public_windows.any() || constructors.has_runs();
    if fused && texts.any() { return Err(BTreeSet::new()); }
    let mut loans = if single && !mixed_reads && dispatch == crate::Dispatch::FastOnly {
        variable_records::Loans::candidates(function, analysis, &staged)
    } else {
        variable_records::Loans::default()
    };
    let views = |loans: &variable_records::Loans| if single && !mixed_reads {
        views::Views::plan(program, function, analysis, views::Context {
            // The accesses that follow rely on the view that each site opens.
            taken: &|pc| field_loops.at(pc).is_some() || constructors.forwards(pc) || byte_loops.opens_field(pc)
                || staged.load(pc).is_some(),
            restored: &restored,
            fused,
            layout: native_layout.filter(|_| dispatch == crate::Dispatch::FastOnly),
            texts: direct_strings,
            opens: byte_loops.records().into_iter().filter(|&(pc, _)| !constructors.forwards(pc)).chain(loans.opens()).collect(),
            staged: &staged,
        })
    } else {
        views::Views::default()
    };
    let views = loop {
        let views = views(&loans);
        if loans.is_empty() || loans.settle(function, &views) { break views; }
    };
    constructors.keep(program, function, analysis, &loans);
    let constructors = constructors;
    views.entry(out);
    loans.entry(out);
    function_loans.entry(out);
    constructors.entry(out);
    let borrows = match native_layout.filter(|_| single && !mixed_reads && !fused && row_loops.is_empty() && row_steps.is_empty()
        && dispatch == crate::Dispatch::FastOnly)
    {
        Some(layout) => borrows::Borrows::plan(&borrows::Context {
            program, function, analysis, staged: &staged, windows: &byte_loops, views: &views, layout,
            texts: direct_strings, ids: &native_id, function_loans: &function_loans,
        }),
        None => borrows::Borrows::default(),
    };
    borrows.entry(out);
    let polls = if single {
        polls::Polls::plan(function, analysis, mixed_reads, &byte_loops, &dense_lookups, &borrows)
    } else {
        polls::Polls::default()
    };
    if texts.any() { texts.polls(|pc| polls.breaks(pc)); }
    // UNBOX of a borrowed value, and whether the result also goes to the frame.
    let checked_loans: BTreeMap<usize, bool> = function.blocks.iter().filter_map(|block| {
        let Operation::Value { opcode: 70, a, b, .. } = block.operation else { return None };
        let (pc, (_, uses)) = (block.pc, checked_slots.as_ref()?);
        let delivered = needs_copy(pc, a) && produces(analysis.kinds[a]);
        let needed = !delivered || restored(a) || uses.as_ref().is_none_or(|uses| uses.needs(pc + 1, a));
        (borrows.lends(pc, b) && unboxed::direct(function, analysis, b, a, needed)).then_some((pc, needed))
    }).collect();
    let strip_input = strips::Context {
        program, function, analysis, kernels, sites: &sites, dirty: dirty_at,
        windows: &byte_loops, staged: &staged, fields: &field_loops, lookups: &dense_lookups, borrows: &borrows,
        views: &views, checked_loans: &checked_loans, layout: native_layout,
        rows: &row_loops,
    };
    let mut strips = if single && !mixed_reads {
        // An integer version clones its nest from the emitted text. Decide
        // without the build's options, so that a control image differs only
        // in the versions themselves.
        strips::Strips::plan(&strip_input, || loops.as_deref().map_or_else(Vec::new, |request| {
            let reps = analysis.loop_reps();
            let input = crate::intloop::Input { program, function, reps: &reps, kernels: request.kernels, strict: false };
            let options = crate::intloop::Options { enabled: true, ..request.options };
            crate::intloop::analyze(&input, &options).into_iter().filter_map(|outcome| match outcome {
                crate::intloop::Outcome::Versioned(version) => Some((version.header, version.end)),
                _ => None,
            }).collect()
        }))
    } else {
        strips::Strips::default()
    };
    strips.entry(out, &strip_input);
    if !cursor_steps.is_empty() {
        out.push_str("  %cursor_data = alloca [3 x double], align 8\n");
    }
    if !row_loops.is_empty() || !row_steps.is_empty() {
        out.push_str("  %row_bits = alloca [2 x i64], align 8\n");
    }
    // Index, property and call results are consumed immediately. All three
    // can use the same scratch slot, even on the slow path through a getter.
    let mut scalar_output = analysis.property_reads.iter().any(|&read| read)
        || single && function.blocks.iter().any(|block| function.clock_binding(block.operation).is_some())
        || (0..function.blocks.len()).any(|pc| entered(pc).is_some_and(|(body, _)| body.needs_storage()))
        || invokes_bodies
        || function.blocks.iter().any(|block| match block.operation {
            Operation::Value { opcode: 54, a, b, .. } =>
                matches!((b, analysis.kinds[a]), (3, Kind::UInt32) | (26, Kind::Number)),
            Operation::Value { opcode: 84, a, c: 0, .. } => analysis.kinds[a] == Kind::UInt32,
            Operation::Call { target, .. } if single && analysis.pure[block.pc] =>
                kernels[target].as_ref().is_some_and(|k| k.branching && k.depth > 1),
            _ => false,
        });
    // What a load that another lowering replaces leaves behind.
    let forget = |out: &mut String, pc: usize| if let Some(register) = staged.load(pc) {
        staged.forget(out, pc);
        byte_loops.replace(out, pc);
        views.replace(out, register);
    };
    // Code that jumps past a group leaves behind what its start would clear.
    let skip_group = |out: &mut String, start: usize, end: usize| {
        dense_lookups.reset(out, start);
        public_windows.reset(out, start);
        byte_loops.reset(out, start);
        staged.invalidate(out, start, end);
        views.reset(out, start);
        texts.passed(out, start, end);
        constructors.forget(out);
        for pc in start..end { forget(out, pc); }
    };
    // One word for each await that is reached again both directly and after
    // other work. Every entry of this body starts with a full cleanup.
    let mut work_ends = BTreeMap::<usize, Vec<usize>>::new();
    if single {
        for (site, ends) in &analysis.awaits_after_work {
            if ends.is_empty() { continue; }
            writeln!(out, "  %after_work_{site} = alloca i32\n  store i32 {AWAIT_READY_FRESH}, ptr %after_work_{site}").unwrap();
            for &end in ends { work_ends.entry(end).or_default().push(*site); }
        }
    }
    // A site with several predecessors names the one that ran last. Any of
    // them is right at first, because the runtime compares it.
    let mut followers = BTreeMap::<usize, Vec<usize>>::new();
    for (site, priors) in predecessor.iter().enumerate().filter(|(_, priors)| priors.len() > 1) {
        writeln!(out, "  %prior_{site} = alloca i32\n  store i32 {}, ptr %prior_{site}", priors[0]).unwrap();
        for prior in priors { followers.entry(prior - 1).or_default().push(site); }
    }
    let mut reload = vec![false; analysis.kinds.len()];
    for (pc, block) in function.blocks.iter().enumerate().filter(|(pc, _)| !analysis.pure[*pc]) {
        let (destination, delivered) = match block.operation {
            Operation::Value { opcode: 55, a, b: 218, .. } if native_id(a) => continue,
            Operation::Value { opcode: 55, a, b: 218, .. } if analysis.kinds[a] == Kind::UInt32
                && needs_copy(pc, a) => (a, true),
            Operation::Value { opcode: 60 | 70 | 73, a, .. } | Operation::Value { opcode: 55, a, b: 211 | 213 | 218, .. }
                if needs_copy(pc, a) => (a, produces(analysis.kinds[a])),
            Operation::Value { opcode, a, b, c } if function.bindings.machine_numbers
                && needs_copy(pc, a) && machine_read_kind(opcode, b, c) == Some(analysis.kinds[a]) =>
                (a, produces(analysis.kinds[a])),
            Operation::Value { opcode, a, b, .. } if analysis.buffer_reads[pc] =>
                (a, produces_index(pc, opcode, a, b)),
            Operation::Call { destination, .. } => (destination, produces(analysis.kinds[destination])),
            Operation::Value { a, .. } if in_frame(block) && needs_copy(pc, a)
                && (native_layout.is_none() || analysis.kinds[a] == Kind::UInt32) => (a, false),
            _ => continue,
        };
        scalar_output |= delivered;
        reload[destination] |= !delivered;
    }
    for (register, kind) in analysis
        .kinds
        .iter()
        .enumerate()
        .filter(|(_, kind)| kind.native())
    {
        writeln!(out, "  %r{register} = alloca {}\n  %dirty_{register} = alloca i1\n  store i1 false, ptr %dirty_{register}", kind.llvm()).unwrap();
        let input = register < 32 && inputs & (1 << register) != 0;
        let saved_load = restored(register) && !batched(register)
            && !literal(register);
        if (register < function.arity && !input && (!sparse || register < 32))
            || (saved_load && !sparse) || reload[register] {
            let ty = match kind {
                Kind::Primitive(_) => "i64",
                kind if kind.numeric() => "double",
                _ => "i32",
            };
            writeln!(out, "  %guard_temp_{register} = alloca {ty}").unwrap();
        }
    }
    // One entry helper observes control at the first (or resumed) PC and
    // returns this invocation's position record; the frame starts with no
    // deferred charges.
    if analysis.suspends {
        out.push_str("  %resume_pc = call i32 @uvm_aot_resume_pc(ptr %ctx)\n  %fresh = icmp eq i32 %resume_pc, 0\n");
    }
    if !analysis.optional_reads.is_empty() {
        // Spans are single-entry and cannot overlap. LLVM promotes this
        // shared temporary to SSA, including the property adapter fast edge.
        out.push_str("  %optional_status = alloca i32\n");
    }
    if scalar_output {
        out.push_str("  %produced_bits = alloca i64, align 8\n");
    }
    let rows = if sparse && function.is_async && !function.is_generator && restore.is_some() {
        native_uses.as_ref().map(|uses| compact_resumes(&analysis.resumes, &saved, uses)).unwrap_or_default()
    } else { Vec::new() };
    let count = inputs.count_ones().max(resumes[0].count_ones()).max(resumes[1].count_ones());
    let direct_resume = if single && dispatch == crate::Dispatch::FastOnly
        && analysis.suspends && rows.is_empty() && inputs == 0 && args.is_empty()
    {
        resume_slots::Plan::prove(native_layout, function, analysis, native_uses.as_ref(),
            restore.as_deref(), (0..function.registers).filter(|&r| from_frame(r)))
    } else { None };
    if let Some((body, layout)) = own.zip(native_layout) {
        // The caller has opened this frame and passes its position record.
        debug_assert!(!sparse && !analysis.suspends);
        body.receive(out, analysis, layout);
        if count > 0 {
            writeln!(out, "  %input_bits = alloca i64, i32 {count}, align 8\n  %input_tags = alloca i8, i32 {count}\n  call void @uvm_aot_read_scalars(ptr %ctx, i32 {inputs}, ptr %input_bits, ptr %input_tags)").unwrap();
        }
    } else if direct_resume.is_some() {
        writeln!(out, "  %position = call ptr @uvm_aot_enter(ptr %ctx, i32 {id}, i32 %resume_pc)").unwrap();
    } else if sparse {
        let mut table = |name: &str, slots: &[usize]| {
            if slots.is_empty() { return "null".to_owned(); }
            let symbol = format!("@uvm_{name}_{id}");
            let values = slots.iter().map(|reg| format!("i8 {reg}")).collect::<Vec<_>>().join(", ");
            writeln!(out_final, "{symbol} = private unnamed_addr constant [{} x i8] [{values}]", slots.len()).unwrap();
            symbol
        };
        let first = table("inputs", &args);
        let count = args.len().max(rows.iter().map(|row| row.slots.len()).max().unwrap_or(saved.len()));
        writeln!(out, "  %input_bits = alloca i64, i32 {count}, align 8\n  %input_tags = alloca i8, i32 {count}").unwrap();
        let (ptr, size) = if !rows.is_empty() {
            let mut ptr = first;
            let mut size = args.len().to_string();
            for ResumeRow { pc, slots } in &rows {
                let list = table(&format!("resume_{pc}"), slots);
                writeln!(out, "  %at_{pc} = icmp eq i32 %resume_pc, {pc}\n  %slots_{pc} = select i1 %at_{pc}, ptr {list}, ptr {ptr}\n  %size_{pc} = select i1 %at_{pc}, i32 {}, i32 {size}", slots.len()).unwrap();
                ptr = format!("%slots_{pc}");
                size = format!("%size_{pc}");
            }
            (ptr, size)
        } else if analysis.suspends && args != saved {
            let later = table("saved", &saved);
            writeln!(out, "  %slot_list = select i1 %fresh, ptr {first}, ptr {later}\n  %slot_count = select i1 %fresh, i32 {}, i32 {}", args.len(), saved.len()).unwrap();
            ("%slot_list".to_string(), "%slot_count".to_string())
        } else {
            (first, args.len().to_string())
        };
        writeln!(out, "  %position = call ptr @uvm_aot_enter_slots(ptr %ctx, i32 {id}, ptr {ptr}, i32 {size}, ptr %input_bits, ptr %input_tags)").unwrap();
    } else if count > 0 {
        // Share one buffer sized to the largest individual transfer.
        let mask = if analysis.suspends && resumes != [inputs; 2] {
            let saved = if resumes[0] == resumes[1] {
                resumes[0].to_string()
            } else {
                writeln!(out, "  %first_resume = icmp eq i32 %resume_pc, {}", analysis.resumes[1]).unwrap();
                writeln!(out, "  %resume_mask = select i1 %first_resume, i32 {}, i32 {}", resumes[0], resumes[1]).unwrap();
                "%resume_mask".to_owned()
            };
            writeln!(out, "  %input_mask = select i1 %fresh, i32 {inputs}, i32 {saved}").unwrap();
            "%input_mask".to_owned()
        } else {
            inputs.to_string()
        };
        writeln!(out, "  %input_bits = alloca i64, i32 {count}, align 8\n  %input_tags = alloca i8, i32 {count}\n  %position = call ptr @uvm_aot_enter_scalars(ptr %ctx, i32 {id}, i32 {mask}, ptr %input_bits, ptr %input_tags)").unwrap();
    } else {
        let entry_pc = if analysis.suspends { "%resume_pc" } else { "0" };
        writeln!(out, "  %position = call ptr @uvm_aot_enter(ptr %ctx, i32 {id}, i32 {entry_pc})").unwrap();
    }
    if own.is_none() {
        out.push_str("  %entered = icmp ne ptr %position, null\n  br i1 %entered, label %enter_ok, label %enter_failed, !prof !3\nenter_failed:\n  ret i32 2\nenter_ok:\n");
    }
    out.push_str("  %position_pc = getelementptr inbounds i8, ptr %position, i32 4\n");
    if let Some(target) = native_layout { captured.entry(out, target); }
    if enters_bare { bare::entry(out); }
    if analysis.suspends {
        out.push_str("  br i1 %fresh, label %fresh_entry, label %restore_entry\nfresh_entry:\n");
    }
    for (register, kind) in analysis
        .kinds
        .iter()
        .enumerate()
        .take(function.arity)
        .filter(|(_, kind)| kind.native())
    {
        let check = analysis.entry_checks.iter().position(|&(reg, _)| reg == register);
        if passed(register).is_some() && check.is_none() {
            // `receive` has stored it.
        } else if (register < 32 && inputs & (1 << register) != 0) || (sparse && register >= 32) {
            // A direct, verified parameter already has its representation.
            // Only explicit UNBOX at opaque entry and v8 speculation test tags.
            let failure = match check {
                Some(pc) => Some(format!("entry_trap_{pc}")),
                None if verified_kind(function, register) == Some(*kind) =>
                    (!single).then(|| "primitive_reload_trap".to_owned()),
                None => Some("guard_fallback".to_owned()),
            };
            if sparse {
                let slot = args.binary_search(&register).unwrap();
                unpack_slot(out, &slot.to_string(), register, *kind, &format!("entry_{register}"), failure.as_deref());
            } else {
                load_input(out, [inputs; 2], register, register, *kind, "entry", failure.as_deref());
            }
        } else if let Some(pc) = check {
            load_scalar(out, register, *kind, "entry", &format!("entry_trap_{pc}"));
        } else if verified_kind(function, register) == Some(*kind) {
            // Only direct entries can have verified arguments. Keep the
            // opaque ABI load fail-closed, but no speculative restart or
            // duplicate strict body is needed. Resumes stay guarded below.
            load_scalar(out, register, *kind, "verified", "primitive_reload_trap");
        } else {
            guard_parameter(out, program, analysis, register, *kind, "guard");
        }
    }
    if analysis.suspends {
        out.push_str("  br label %resume_dispatch\nrestore_entry:\n");
        let direct_slots = direct_resume.as_ref().map(|plan| (plan, plan.frame(out)));
        for (register, kind) in analysis
            .kinds
            .iter()
            .enumerate()
            .filter(|(register, kind)| kind.native() && restored(*register))
        {
            if let Some(SavedScalar::Constant(bits)) = saved_scalars[register] {
                // Only native consumers read this slot. On other continuations
                // a new definition precedes any use. Keep its dirty bit clear.
                let value = match kind {
                    Kind::UInt32 => bits.to_string(),
                    Kind::Number => format!("0x{bits:016X}"),
                    Kind::Bool => (bits != 0).to_string(),
                    Kind::Primitive(k) => primitive::literal(*k, bits),
                    _ => unreachable!(),
                };
                writeln!(out, "  store {} {value}, ptr %r{register}", kind.llvm()).unwrap();
                continue;
            }
            if let Some((plan, frame)) = &direct_slots {
                plan.load(out, frame, register, *kind);
                continue;
            }
            if !rows.is_empty() { continue; }
            // A sparse transfer writes zero bits for unused, missing slots.
            // A reachable native read of a live slot is initialized, and
            // unneeded values are clean until overwritten. No presence probe
            // is necessary when the sparse list covers every continuation.
            let load = match resume_load(register) {
                ResumeLoad::Checked if sparse => ResumeLoad::Always,
                load => load,
            };
            match load {
                ResumeLoad::Only(pc) | ResumeLoad::Except(pc) => {
                    let cmp = if matches!(load, ResumeLoad::Only(_)) { "eq" } else { "ne" };
                    writeln!(out, "  %initialized_{register} = icmp {cmp} i32 %resume_pc, {pc}").unwrap();
                }
                ResumeLoad::Checked => {
                    writeln!(out, "  %present_{register} = call i32 @uvm_aot_register_initialized(ptr %ctx, i32 {register})\n  %initialized_{register} = icmp eq i32 %present_{register}, 1").unwrap();
                }
                ResumeLoad::Always => {}
                ResumeLoad::Never => unreachable!(),
            }
            if load != ResumeLoad::Always {
                writeln!(out, "  br i1 %initialized_{register}, label %restore_{register}, label %restored_{register}\nrestore_{register}:").unwrap();
            }
            if sparse {
                let slot = saved.binary_search(&register).unwrap();
                unpack_slot(out, &slot.to_string(), register, *kind, &format!("restore_{register}"), None);
            } else if batched(register) {
                let failure = if exact_restore(register, *kind) {
                    "primitive_reload_trap"
                } else {
                    "guard_fallback"
                };
                load_input(out, resumes, register, register, *kind, "restore", (!single).then_some(failure));
            } else if exact_restore(register, *kind) {
                // A resumed frame may have uninitialized locals. Once present,
                // an exact verified kind needs no speculative strict restart.
                load_scalar(out, register, *kind, "restore", "primitive_reload_trap");
            } else {
                guard_parameter(out, program, analysis, register, *kind, "restore");
            }
            if load != ResumeLoad::Always {
                writeln!(out, "  br label %restored_{register}\nrestored_{register}:").unwrap();
            }
        }
        out.push_str("  br label %resume_dispatch\nresume_dispatch:\n  switch i32 %resume_pc, label %invalid_resume [\n");
        for pc in &analysis.resumes {
            let label = if *pc == 0 || rows.is_empty() { "pc" } else { "unpack_resume" };
            writeln!(out, "    i32 {pc}, label %{label}_{pc}").unwrap();
        }
        out.push_str("  ]\ninvalid_resume:\n  ret i32 2\n");
        // Read only the slots initialized by this exact PC's transfer.
        // An invalid resume traps before any compact scratch load.
        for ResumeRow { pc, slots } in &rows {
            writeln!(out, "unpack_resume_{pc}:").unwrap();
            for (slot, &reg) in slots.iter().enumerate() {
                unpack_slot(out, &slot.to_string(), reg, analysis.kinds[reg], &format!("resume_{pc}_r{reg}"), None);
            }
            writeln!(out, "  br label %pc_{pc}").unwrap();
        }
    } else {
        out.push_str("  br label %pc_0\n");
    }
    // A mismatch is fatal. Replay only the failed check for its diagnostic,
    // settling the prefix exactly once through the ordinary trap exit.
    for (pc, &(reg, tag)) in analysis.entry_checks.iter().enumerate() {
        writeln!(out, "entry_trap_{pc}:\n  ; silicts-pc {pc}\n  store i32 {pc}, ptr %position_pc, !alias.scope !2\n  store i32 {}, ptr %pending\n  %entry_error_{pc} = call i32 @uvm_aot_unbox(ptr %ctx, i32 {reg}, i32 {reg}, i32 {tag}) cold\n  store i32 %entry_error_{pc}, ptr %exit_status\n  br label %exit", pc + 1).unwrap();
    }
    for (group, &(start, end)) in analysis.groups.iter().enumerate() {
        let group_begin = out.len();
        if let Some(&(reg, tag)) = analysis.read_checks.get(&start) {
            // Failed exact load. Observe the same checkpoint as the success
            // edge, then charge just the original UNBOX, never its group.
            writeln!(out, "read_trap_{start}:\n  ; silicts-internal").unwrap();
            if let Some(threshold) = sites[group] {
                conditional_checkpoint(out, id, start, &format!("read_{start}"), threshold, None, None);
            }
            writeln!(out, "  ; silicts-pc {start}\n  store i32 {start}, ptr %position_pc, !alias.scope !2\n  %read_pending_{start} = load i32, ptr %pending\n  %read_charged_{start} = add i32 %read_pending_{start}, 1\n  store i32 %read_charged_{start}, ptr %pending\n  %read_error_{start} = call i32 @uvm_aot_unbox(ptr %ctx, i32 {reg}, i32 {reg}, i32 {tag}) cold\n  store i32 %read_error_{start}, ptr %exit_status\n  br label %exit").unwrap();
        }
        layout.group(start, group_begin, out.len());
        writeln!(out, "pc_{start}:\n  ; silicts-internal").unwrap();
        let prologue = out.len();
        dense_lookups.reset(out, start);
        public_windows.reset(out, start);
        byte_loops.reset(out, start);
        for (site, run) in &insertion_runs {
            if run.exit == start {
                writeln!(out, "  store i1 false, ptr %filled_{site}").unwrap();
            }
        }
        let mut plain = out.len() == prologue;
        staged.invalidate(out, start, end);
        constructors.leave(out, start);
        // A strip may leave this out. It replaces no record: the managed copies
        // in it are the ones already done, so each view pointer stays exact.
        views.reset(out, start);
        borrows.start(out, start);
        texts.reset(out, start, end);
        for (from, to) in strips.members(&strip_input, start) { texts.passed(out, from, to); }
        // Only a helper of this body can leave a root, and none runs without
        // the label of its group. A strip skips the labels in its loop, but
        // the code behind it relies on them, so its entry stands for them.
        let ended: BTreeSet<_> = std::iter::once((start, end)).chain(strips.members(&strip_input, start))
            .flat_map(|(from, to)| work_ends.range(from..to)).flat_map(|(_, sites)| sites).collect();
        for site in ended {
            writeln!(out, "  store i32 {AWAIT_READY_FRESH}, ptr %after_work_{site}").unwrap();
        }
        if let Some(threshold) = sites[group] {
            conditional_checkpoint(out, id, start, &start.to_string(), threshold, Some(&stack_pairs), Some(&texts));
        }
        strips.enter(out, start);
        let mut prologue = out.len();
        // A merged MOVE already replaced the only value released here.
        if start == 0 || merged_move(start - 1).is_none() {
            if borrows.release(out, function, start) {
                prologue = out.len();
            } else {
                constructors.releases(out, function, start, &loans);
            }
        }
        stack_pairs.emit(out, start, &analysis.kinds);
        byte_loops.open_map(out, start);
        if dispatch == crate::Dispatch::FastOnly {
            if let Some(table) = function.bindings.tables.iter().find(|table| table.start == start) {
                let mut resets = String::new();
                texts.passed(&mut resets, start, table.end);
                for pc in start + 1..table.end {
                    byte_loops.reset(&mut resets, pc);
                    staged.invalidate(&mut resets, pc, pc + 1);
                    views.reset(&mut resets, pc);
                    forget(&mut resets, pc);
                }
                table.emit(out, id, &analysis.kinds, dirty_at, &resets);
            }
        }
        if analysis.pure[start] {
            // A Boolean input may be staged in the first native group.
            // Inspect the original roots before any staging instructions.
            if single && start == 0 {
                merged_calls(out, &mut alias_budget);
            }
            if let Some(read) = [5, 6].into_iter().find_map(|offset|
                analysis.optional_reads.get(&start.checked_sub(offset)?).filter(|r| r.unbox() == offset)) {
                let entry = out.len();
                optional_arm(out, start, *read);
                // A strip reaches this arm only behind a proven exact hit.
                if entry == prologue && dense_lookups.counted_key(start - read.unbox()).is_some() {
                    prologue = out.len();
                }
            }
            plain &= out.len() == prologue;
            let operations = out.len();
            let count = match function.blocks[start].operation {
                // The kernel itself adds the executed branch cost. The group
                // bound used by the checkpoint planner stays conservative.
                Operation::Call { target, .. } if kernels[target].as_ref().is_some_and(|k| k.branching) => 1,
                _ => group_cost(function, analysis, kernels, (start, end)),
            };
            for block in &function.blocks[start..end] {
                if block.pc != start {
                    for row in function.releases_at(block.pc) { loans.release(out, block.pc, row.first as usize, row.dead); }
                }
                if let Some(d) = analysis.checked_defaults.get(&block.pc) {
                    let Operation::Value { a: flag, .. } = block.operation else { unreachable!() };
                    let pc = block.pc;
                    let arg = d.source;
                    let slot = (inputs & ((1u32 << arg) - 1)).count_ones();
                    // Tag zero includes null, undefined and heap objects. The
                    // omitted path must distinguish undefined from every other
                    // value. Supplied scalars never need this frame probe.
                    writeln!(out, "  ; silicts-pc {pc}\n  %arg_tag_ptr_{pc} = getelementptr i8, ptr %input_tags, i32 {slot}\n  %arg_tag_{pc} = load i8, ptr %arg_tag_ptr_{pc}\n  %arg_other_{pc} = icmp eq i8 %arg_tag_{pc}, 0\n  br i1 %arg_other_{pc}, label %arg_test_{pc}, label %arg_present_{pc}\narg_test_{pc}:\n  %arg_undefined_{pc} = call i32 @uvm_aot_is_undefined(ptr %ctx, i32 {arg})\n  %arg_missing_{pc} = icmp eq i32 %arg_undefined_{pc}, 1\n  store i1 %arg_missing_{pc}, ptr %r{flag}\n  br label %arg_done_{pc}\narg_present_{pc}:\n  store i1 false, ptr %r{flag}\n  br label %arg_done_{pc}\narg_done_{pc}:\n  store i1 true, ptr %dirty_{flag}").unwrap();
                    continue;
                }
                if let Some(d) = block.pc.checked_sub(4).and_then(|pc| analysis.checked_defaults.get(&pc)) {
                    let pc = block.pc;
                    debug_assert_eq!(pc, start);
                    let OptionalRead { source, destination, tag, .. } = *d;
                    writeln!(out, "  ; silicts-pc {pc}").unwrap();
                    load_input(out, [inputs; 2], source, destination, rep_kind(tag), &format!("arg_{pc}"), Some(&format!("arg_trap_{pc}")));
                    writeln!(out, "  store i1 true, ptr %dirty_{destination}\n  br label %arg_ok_{pc}\narg_trap_{pc}:\n  store i32 {pc}, ptr %position_pc, !alias.scope !2\n  %arg_pending_{pc} = load i32, ptr %pending\n  %arg_charged_{pc} = add i32 %arg_pending_{pc}, 1\n  store i32 %arg_charged_{pc}, ptr %pending\n  %arg_error_{pc} = call i32 @uvm_aot_unbox(ptr %ctx, i32 {destination}, i32 {source}, i32 {tag}) cold\n  store i32 %arg_error_{pc}, ptr %exit_status\n  br label %exit\narg_ok_{pc}:").unwrap();
                    continue;
                }
                if let Operation::KnownTagTest { destination, .. } = block.operation {
                    let pc = block.pc;
                    if pc > 0 && analysis.optional_reads.contains_key(&(pc - 1)) {
                        let nullish = uvm_runtime::aot::SCALAR_NULLISH;
                        writeln!(out, "  ; silicts-pc {pc}\n  %optional_kind_{pc} = load i32, ptr %optional_status\n  %nullish_{pc} = icmp eq i32 %optional_kind_{pc}, {nullish}\n  store i1 %nullish_{pc}, ptr %r{destination}\n  store i1 true, ptr %dirty_{destination}").unwrap();
                        continue;
                    }
                }
                if let Operation::Call {
                    target,
                    destination,
                    arguments,
                } = block.operation
                {
                    let kernel = kernels[target].as_ref().unwrap();
                    let pc = block.pc;
                    if fits_depth(kernel) {
                        emit_kernel_call(out, pc, target, destination, arguments, &analysis.kinds, kernel);
                        continue;
                    }
                    writeln!(out, "  %depth_ok_{pc} = icmp ule i32 %call_depth, {}\n  br i1 %depth_ok_{pc}, label %kernel_call_{pc}, label %kernel_depth_{pc}, !prof !3\nkernel_depth_{pc}:", uvm_runtime::MAX_CALL_DEPTH - kernel.depth).unwrap();
                    if verified_fixed && kernel.depth == 1 {
                        // The failed CALL is the faulting PC. No argument can
                        // be observed: push_frame checks depth first. Account
                        // earlier instructions, then let depth_trap tick the
                        // failed CALL and check cancellation exactly once.
                        writeln!(out, "  %depth_pending_{pc} = load i32, ptr %pending\n  call void @uvm_aot_account(ptr %ctx, i32 %depth_pending_{pc})\n  %depth_trap_{pc} = call i32 @uvm_aot_call_depth_trap(ptr %ctx, i32 {id}, i32 {pc}) cold\n  ret i32 %depth_trap_{pc}").unwrap();
                    } else {
                        checkpoint(out, id, pc, &format!("depth_{pc}"));
                        texts.entered(out, pc);
                        // The prepared call can trap here. A countdown poll
                        // may skip the helper, so it never sets the position.
                        writeln!(out, "  store i32 {pc}, ptr %position_pc, !alias.scope !2").unwrap();
                        if single {
                            // Use the ordinary native frames at the limit so
                            // the first failing child reports its exact PC.
                            // Only private scalar arguments can be observed.
                            let first = arguments & 0xffff;
                            let args = (first..first + (arguments >> 16)).collect::<Vec<_>>();
                            flush(out, &analysis.kinds, &args, pc);
                            writeln!(out, "  call void @uvm_aot_account(ptr %ctx, i32 1)\n  %depth_prepare_{pc} = call i32 @uvm_aot_prepare_call(ptr %ctx, i32 {target}, i32 {destination}, i32 {arguments})").unwrap();
                            check_status(out, &format!("depth_prepare_{pc}"), &format!("depth_prepare_{pc}"), &format!("depth_child_{pc}"));
                            writeln!(out, "depth_child_{pc}:\n  %depth_callee_{pc} = call i32 @uvm_aot_fn_{target}(ptr %ctx)").unwrap();
                            if kernel.branching {
                                // A shorter arm can fit even when the deepest
                                // path cannot. Resume after the already charged
                                // call, keeping the caller's other SSA values.
                                writeln!(out, "  %producer_{pc} = call i32 @uvm_aot_finish_call_scalar(ptr %ctx, i32 %depth_callee_{pc}, i32 {}, ptr %produced_bits)", kernel.result.tag()).unwrap();
                                producer_status(out, pc, "depth_finish", false, false);
                                check_status(out, &format!("depth_finish_{pc}"), &format!("depth_finish_{pc}"), &format!("depth_return_{pc}"));
                                writeln!(out, "depth_return_{pc}:").unwrap();
                                produced_bits(out, pc, destination, kernel.result);
                                writeln!(out, "  store i1 false, ptr %dirty_{destination}").unwrap();
                                writeln!(out, "  br label %pc_{end}").unwrap();
                            } else {
                                // Straight-line kernels always reach full depth.
                                writeln!(out, "  %depth_status_{pc} = call i32 @uvm_aot_finish_call(ptr %ctx, i32 %depth_callee_{pc})\n  %depth_failed_{pc} = icmp ne i32 %depth_status_{pc}, 0\n  %depth_exit_{pc} = select i1 %depth_failed_{pc}, i32 %depth_status_{pc}, i32 2\n  ret i32 %depth_exit_{pc}").unwrap();
                            }
                        } else {
                            let native_registers: Vec<_> = analysis.kinds.iter().enumerate()
                                .filter_map(|(r, kind)| kind.native().then_some(r)).collect();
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
                            writeln!(out, "depth_strict_{pc}:\n  %depth_fallback_{pc} = call i32 @uvm_aot_fn_{id}_strict(ptr %ctx)\n  ret i32 %depth_fallback_{pc}").unwrap();
                        }
                    }
                    writeln!(out, "kernel_call_{pc}:").unwrap();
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
                let text_start = out.len();
                if let Some(target) = native_layout {
                    if states::emit(out, function, block.operation, &analysis.kinds, block.pc, target)
                        || captured.emit(out, function, block.operation, &analysis.kinds, block.pc, target)
                    {
                        layout.instruction(block.pc, text_start, out.len());
                        continue;
                    }
                }
                if block.pc > start && scale_regions.as_ref().is_some_and(|hot| hot[block.pc])
                    && scaling::emit(out, block.pc, function.blocks[block.pc - 1].operation,
                        block.operation, &analysis.kinds, &program.constants)
                {
                    layout.instruction(block.pc, text_start, out.len());
                    continue;
                }
                emit_scalar(
                    out,
                    block.operation,
                    &analysis.kinds,
                    program,
                    block.pc,
                    analysis.omitted[block.pc],
                    &function.blocks[start..block.pc],
                    arithmetic[block.pc],
                );
                layout.instruction(block.pc, text_start, out.len());
            }
            if plain { strips.native(start, operations, out.len()); }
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
        plain &= out.len() == prologue;
        if plain { strips.effect(start); }
        let pc = start;
        // In place of a tick: the exact diagnostic PC (read by traps, awaits,
        // yields and inline caches) and, once dirty scalars are written back,
        // a deferred charge for this instruction, settled by the next
        // checkpoint, return or exit. The record's function is already this
        // one: `uvm_aot_enter` set it, and the runtime gives it back to this
        // frame whenever a callee, kernel or caught exception completes here.
        // A pinned access cannot fail. Its hit skips this group, and its miss
        // reaches the position store below before any flush or helper.
        byte_loops.emit(out, pc, &borrows);
        borrows.emit(out, pc, views.opens(pc), &byte_loops);
        // A staged load needs its operands only if it runs.
        if staged.load(pc).is_none() && byte_loops.source(pc).is_none() { borrows.before(out, pc); }
        staged.missed(out, pc);
        if let Some(layout) = native_layout.filter(|_| texts.contains(pc)) {
            let mut flush = String::new();
            if texts.flushes(pc) {
                writeln!(out, "  store i32 {pc}, ptr %position_pc, !alias.scope !2").unwrap();
                publish(out, &dirty_at[pc], &format!("{pc}_text"));
            } else if !dirty_at[pc].is_empty() {
                publish(&mut flush, &dirty_at[pc], &format!("{pc}_text"));
            }
            let input = texts::Context { program, function, kinds: &analysis.kinds, layout, flush: &flush, gc_hint: polls.hint(pc), switches: &switches };
            texts.emit(out, &input, pc);
            continue;
        }
        // A cached collection read cannot fail. Its probe emits the PC
        // immediately before entering the checked path. If a frame write
        // might run first it must still have the original diagnostic PC.
        let deferred_read = match function.blocks[pc].operation {
            Operation::Value { opcode: 55, a, b, .. } if produces_index(pc, 55, a, b) =>
                (dense_lookups.can_bypass(pc) || public_windows.contains(pc))
                    && dirty_at[pc].iter().all(|r| number_keys.get(&pc) == Some(r)),
            _ => false,
        };
        if !deferred_read {
            writeln!(out, "  store i32 {pc}, ptr %position_pc, !alias.scope !2").unwrap();
        }
        byte_loops.reuse_number(out, pc);
        constructors.place_fields(out, pc, |out, done| {
            let dirty: Vec<_> = dirty_at[pc].iter().copied().filter(|&r| !done(r)).collect();
            publish(out, &dirty, &format_args!("leaf_{pc}"));
        });
        function_loans.emit(out, pc, |out, done| {
            let dirty: Vec<_> = dirty_at[pc].iter().copied().filter(|&r| !done(r)).collect();
            publish(out, &dirty, &format_args!("lent_{pc}"));
        });
        function_loans.take(out, function, pc);
        let direct_store = match field_loops.at(pc) {
            Some(crate::heap::Access::ScalarStore) => Some(pc),
            Some(crate::heap::Access::SharedStore(slot)) => Some(slot),
            _ => None,
        };
        let direct_input = match function.blocks[pc].operation {
            // A field store consumes the local, but a later suspension
            // implicitly consumes the frame copy too. Keep the writeback
            // when that slot can be reloaded. Literal restores need none.
            Operation::Value { opcode: 74, a, .. } if direct_store.is_some() && !from_frame(a) => Some(a),
            Operation::Value { opcode: 74, .. } if direct_store.is_none() => views.input(pc),
            Operation::Value { opcode: 82, .. } => constructors.indexed_store(pc).map(|(index, _)| index),
            Operation::Value { opcode: 81 | 83 | 84, .. } if byte_loops.argument(pc).is_some() => byte_loops.argument(pc),
            Operation::Return { .. } => scalar_return(pc),
            _ => number_keys.get(&pc).or_else(|| unit_indices.get(&pc)).copied(),
        };
        let await_mode = analysis.ready_awaits.get(pc).copied().unwrap_or_default();
        let native_await = await_mode == NATIVE_AWAIT;
        let await_mode = if native_await { uvm_runtime::aot::AWAIT_READY_DISCARD } else { await_mode };
        let discard = await_mode == uvm_runtime::aot::AWAIT_READY_DISCARD;
        let repeat = await_mode == uvm_runtime::aot::AWAIT_READY_REPEAT;
        if single && await_mode != 0 && (discard || repeat || analysis.dirty_at[pc].len() >= 2)
        {
            let Operation::Value { a, b, .. } = function.blocks[pc].operation else { unreachable!() };
            let dirty = &dirty_at[pc];
            if !discard && dirty.contains(&b) {
                flush(out, &analysis.kinds, &[b], pc);
            }
            // Charge once, even on cancellation. A decline hasn't enqueued a
            // job or changed scheduler order, so only that edge may retry.
            writeln!(out, "  %await_count_{pc} = load i32, ptr %pending\n  %await_one_{pc} = add i32 %await_count_{pc}, 1\n  store i32 %await_one_{pc}, ptr %pending").unwrap();
            // A site with nothing to release can still follow another one.
            let priors = predecessor.get(pc).map_or(&[][..], Vec::as_slice);
            let await_mode = if discard && scalar_sites.get(pc) == Some(&true) {
                uvm_runtime::aot::AWAIT_READY_SCALAR_FRAME
            } else if discard && priors.is_empty() && await_releases.get(pc).is_some_and(|p| p.keep_roots) {
                uvm_runtime::aot::AWAIT_READY_KEEP_ROOTS
            } else { await_mode };
            let releases = await_releases.get(pc).copied().unwrap_or_default();
            let (dst, input) = match await_mode {
                uvm_runtime::aot::AWAIT_READY_DISCARD => releases.discard_operands(a, b),
                uvm_runtime::aot::AWAIT_READY_ONLY | uvm_runtime::aot::AWAIT_READY_REPEAT =>
                    (a, releases.probe_operand(b)),
                _ => (a, b),
            };
            let paired = !priors.is_empty() && await_mode == uvm_runtime::aot::AWAIT_READY_DISCARD;
            let await_mode = match priors {
                [prior] if paired => uvm_runtime::aot::AWAIT_READY_PAIR | prior,
                _ if paired => uvm_runtime::aot::AWAIT_READY_PAIR,
                _ => await_mode,
            };
            let after_work = analysis.awaits_after_work.get(&pc);
            let repeated = after_work.is_some_and(|ends| !ends.is_empty());
            let mut probe = (await_mode | after_work.map_or(0, |_| if repeated { 0 } else { AWAIT_READY_FRESH })).to_string();
            if repeated {
                writeln!(out, "  %work_{pc} = load i32, ptr %after_work_{pc}\n  %probe_{pc} = or i32 %work_{pc}, {probe}").unwrap();
                probe = format!("%probe_{pc}");
            }
            if paired && priors.len() > 1 {
                writeln!(out, "  %last_{pc} = load i32, ptr %prior_{pc}\n  %follow_{pc} = or i32 %last_{pc}, {probe}").unwrap();
                probe = format!("%follow_{pc}");
            }
            writeln!(out, "  ; silicts-pc {pc}\n  %ready_{pc} = call i32 @uvm_aot_await(ptr %ctx, i32 {dst}, i32 {input}, i32 {probe})").unwrap();
            // Keep the common ready edge adjacent to its continuation.
            // A decline still spills every required scalar before retrying.
            let weights = if discard || repeat { r#", !prof !{!"branch_weights", i32 1, i32 16}"# } else { "" };
            writeln!(out, "  %suspend_{pc} = icmp eq i32 %ready_{pc}, {}\n  br i1 %suspend_{pc}, label %spill_{pc}, label %continued_{pc}{weights}\ncontinued_{pc}:", uvm_runtime::aot::SCALAR_DECLINED).unwrap();
            if repeated { writeln!(out, "  store i32 0, ptr %after_work_{pc}").unwrap(); }
            for site in followers.get(&pc).into_iter().flatten() {
                writeln!(out, "  store i32 {}, ptr %prior_{site}", pc + 1).unwrap();
            }
            let forward = native_await || !discard && analysis.kinds[a].native() && needs_copy(pc, a);
            let next = if forward {
                format!("await_copy_{pc}")
            } else {
                format!("pc_{}", pc + 1)
            };
            let ready = format!("ready_{pc}");
            fast_status(out, &ready, &ready, &next);
            writeln!(out, "spill_{pc}:").unwrap();
            let others: Vec<_> = dirty.iter().copied().filter(|&reg| discard || reg != b).collect();
            // Reacquire the frame after the probe. A possible managed owner
            // anywhere in the spill set keeps the original ordered writebacks.
            if !native_layout.filter(|_| dispatch == crate::Dispatch::FastOnly)
                .is_some_and(|layout| spills::write_frame(out, function, &analysis.kinds, &analysis.arrivals, &others, pc, layout))
            {
                flush(out, &analysis.kinds, &others, pc);
            }
            let status = format!("await_slow_{pc}");
            writeln!(out, "  %{} = call i32 @uvm_aot_await(ptr %ctx, i32 {a}, i32 {b}, i32 {})", status, uvm_runtime::aot::AWAIT_PARK).unwrap();
            fast_status(out, &status, &status, &next);
            if forward && in_frame(&function.blocks[pc]) {
                writeln!(out, "await_copy_{pc}:\n  ; silicts-internal").unwrap();
                load_frame_result(out, pc, a);
                writeln!(out, "  br label %pc_{}", pc + 1).unwrap();
            } else if forward {
                forward_await(out, pc, a, b, analysis, native_await);
            }
            continue;
        }
        let indexed_read = indexes.get(&pc);
        let insert = insertions.get(&pc);
        if insert.is_some() || indexed_read.is_some() || direct_input.is_some() || matches!(function.blocks[pc].operation, Operation::Value { opcode: 72, .. }) {
            let dirty: Vec<_> = dirty_at[pc].iter().copied()
                .filter(|&r| Some(r) != direct_input && !insert.is_some_and(|site| site.argument(r))
                    && !constructors.temporary(pc, r)
                    && !indexed_read.is_some_and(|read| read.argument(r))).collect();
            publish(out, &dirty, &pc);
        } else {
            publish(out, &dirty_at[pc], &pc);
        }
        let gc_hint = polls.hint(pc);
        strips.acquire(out, &strip_input, pc);
        if let Some(step) = cursor_steps.get(&pc) {
            step.emit(out, pc, gc_hint);
        } else if let Some(rows) = pc.checked_sub(1).and_then(|poll| row_loops.get(&poll).or_else(|| row_steps.get(&poll))) {
            rows.fuse(out, gc_hint, analysis, &skip_group);
        }
        writeln!(out, "  %count_{pc} = load i32, ptr %pending\n  %counted_{pc} = add i32 %count_{pc}, 1\n  store i32 %counted_{pc}, ptr %pending").unwrap();
        writeln!(out, "  ; silicts-pc {pc}").unwrap();
        let block = &function.blocks[pc];
        let next = format!("pc_{}", pc + 1);
        if single && pc == 0 {
            merged_calls(out, &mut alias_budget);
        }
        let optional = analysis.optional_reads.contains_key(&pc);
        let requested = |kind: Kind| kind.tag() | if optional { uvm_runtime::aot::SCALAR_OPTIONAL } else { 0 };
        let join = || if verified_fixed && !optional && !analysis.read_checks.contains_key(&(pc + 1)) {
            managed_join(function, analysis, group, native_uses.as_ref())
        } else {
            None
        };
        let next_site = sites.get(group + 1).copied().flatten();
        match block.operation {
            Operation::Value { opcode, a, b, c } => {
                // Keep the original PC, checkpoint and charge. Only the
                // redundant owner assignment itself can disappear.
                if staged.redundant(pc) || byte_loops.copies(pc) || pc != 0 && merged_move(pc - 1).is_some() || void_return(pc + 1) {
                    writeln!(out, "  br label %{next}").unwrap();
                    continue;
                }
                if staged.load(pc).is_some() {
                    staged.skip_repeat(out, pc, &next, false);
                    byte_loops.replace(out, pc);
                    views.replace(out, a);
                    borrows.replace(out, pc);
                    borrows.before(out, pc);
                }
                if matches!(opcode, 0 | 3 | 72) && constructors.emit(out, function, pc, a, b, &next, &skip_group) {
                    continue;
                }
                if opcode == 3 { borrows.copy(out, pc, (a, b), &next); }
                let next = constructors.skip_placed(out, pc, next);
                if opcode == 72 { constructors.place_record(out, pc, (b, c), &next); }
                if opcode == 38 { loans.emit(out, pc, &views, &constructors, &next); }
                if let Some((index, source)) = constructors.indexed_store(pc) {
                    if constructors.emplaced(pc) {
                        writeln!(out, "  br i1 %placed_{}, label %{next}, label %fallback_store_{pc}\nfallback_store_{pc}:", pc - 1).unwrap();
                    }
                    let flags = uvm_runtime::aot::ARRAY_MOVE_SOURCE | uvm_runtime::aot::ARRAY_INDEX_I32;
                    let packed = source as u32 | flags;
                    writeln!(out, "  %store_index_{pc} = load i32, ptr %r{index}\n  %value_{pc} = call i32 @uvm_aot_seq_set(ptr %ctx, i32 {a}, i32 %store_index_{pc}, i32 {packed})").unwrap();
                    let status = format!("value_{pc}");
                    fast_status(out, &status, &status, &next);
                    continue;
                }
                if matches!(opcode, 81 | 83) && byte_loops.read_element(out, pc, views.opens(pc), &borrows.after(pc)) {
                    borrows.pin(out, pc);
                    continue;
                }
                if opcode == 84 && byte_loops.push(out, pc, &analysis.kinds) { continue; }
                let pinned = byte_loops.reuse_operands(out, pc);
                if opcode == 82 {
                    if byte_loops.list_store(pc) {
                        let status = format!("store_{pc}");
                        writeln!(out, "  %{status} = call i32 @uvm_aot_seq_set(ptr %ctx, i32 {a}, i32 {b}, i32 {c})").unwrap();
                        fast_status(out, &status, &status, &format!("byte_pin_{pc}"));
                        byte_loops.pin(out, pc);
                        continue;
                    }
                }
                // Only dedicated ABI entries decode this operand. Never pass
                // the hint to a generic operation or a package selector.
                if direct_strings && matches!(opcode, 4 | 17 | 55 | 81)
                    && string_add::emit(out, function, pc, xtensa, &next, &staged, gc_hint) {
                    continue;
                }
                let gc_slot = a | gc_hint;
                if opcode == 3 && !native_id(a) && !native_id(b) && native_layout
                    .filter(|_| dispatch == crate::Dispatch::FastOnly)
                    .is_some_and(|layout| spills::copy_slot(out, function, &analysis.kinds, (a, b), pc, layout))
                {
                    writeln!(out, "  br label %{next}").unwrap();
                    continue;
                }
                if analysis.native_strings {
                    // The register holds null or undefined whenever it holds a
                    // value, so its slot owns nothing. The tag is all of it.
                    if let (0, Some(tag @ (4 | 5))) = (opcode, function.verified_tags[a]) {
                        let slot = strings::slot(out, &format!("empty_{pc}"), a, xtensa);
                        writeln!(out, "  store i8 {tag}, ptr {slot}, align 1\n  br label %{next}").unwrap();
                        continue;
                    }
                    if let Some(strings::Read::Unit { text, index, c }) = strings::read(function, block.operation) {
                        strings::unit(out, pc, a, &analysis.kinds, (text, index, c), direct_input == Some(index),
                            gc_hint, xtensa, &next);
                        continue;
                    }
                    if function_loans.capture(out, pc, block.operation) {
                        strings::checked(out, pc, a, analysis.kinds[a], xtensa, &next);
                        continue;
                    }
                    if let Some(read) = strings::read(function, block.operation) {
                        let mut read = read.at(function, pc);
                        if let strings::Read::Function { known: known @ None, .. } = &mut read {
                            if function_loans.ask(out, pc) { *known = Some(pc); }
                        }
                        read.emit(out, pc, a, analysis.kinds[a], gc_hint, xtensa, &next, &borrows);
                        continue;
                    }
                }
                if let Some(layout) = native_layout.filter(|_| opcode == 84 && c == 0 && borrows.copies(b)) {
                    strings::element_length(out, function, (&analysis.kinds, &analysis.arrivals), pc, (a, b), layout, &next, &borrows);
                }
                if opcode == 55 && b == 211 && switches.emit(out, pc, a, gc_hint, xtensa,
                    needs_copy(pc, a) && analysis.kinds[a] == Kind::Primitive(1), analysis.native_strings && analysis.kinds[a] == Kind::Primitive(1), &next)
                {
                    continue;
                }
                let direct_read = if program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION {
                    crate::direct_scalar_name(opcode, b)
                } else {
                    None
                };
                if let Some(clock) = function.clock_binding(block.operation).filter(|_| single) {
                    let flags = clock | if gc_hint == 0 { uvm_runtime::aot::CLOCK_POLL } else { 0 };
                    let status = format!("clock_{pc}");
                    let ready = format!("clock_ready_{pc}");
                    writeln!(out, "  %{status} = call i32 @uvm_aot_clock_i64(ptr %ctx, i32 {flags}, ptr %produced_bits)").unwrap();
                    fast_status(out, &status, &status, &ready);
                    writeln!(out, "{ready}:\n  %time_{pc} = load i64, ptr %produced_bits, align 8").unwrap();
                    let kind = clock_kind(function, opcode);
                    let sample = if kind == Kind::Number {
                        writeln!(out, "  %sample_{pc} = sitofp i64 %time_{pc} to double").unwrap();
                        format!("double %sample_{pc}")
                    } else {
                        format!("i64 %time_{pc}")
                    };
                    if analysis.kinds[a] == kind {
                        writeln!(out, "  store {sample}, ptr %r{a}\n  store i1 true, ptr %dirty_{a}\n  br label %{next}").unwrap();
                    } else {
                        // A reused slot can own a managed value. Commit the
                        // replacement immediately with ordinary accounting.
                        let commit = format!("clock_commit_{pc}");
                        let setter = if kind == Kind::Number { "set_number" } else { "set_primitive" };
                        let tag = if kind == Kind::Number { "" } else { "i32 8, " };
                        writeln!(out, "  %{commit} = call i32 @uvm_aot_{setter}(ptr %ctx, i32 {a}, {tag}{sample})").unwrap();
                        fast_status(out, &commit, &commit, &next);
                    }
                    continue;
                }
                if opcode == 54 {
                    if byte_loops.view_store(pc) {
                        let status = format!("view_write_{pc}");
                        writeln!(out, "  %{status} = call i32 @uvm_aot_buffer_op(ptr %ctx, i32 {a}, i32 {b}, i32 {c})").unwrap();
                        fast_status(out, &status, &status, &format!("byte_pin_{pc}"));
                        byte_loops.pin(out, pc);
                        continue;
                    }
                }
                if opcode == 54 && b == 27 && byte_loops.numeric_writer(pc) {
                    let status = format!("writer_{pc}");
                    writeln!(out, "  %{status} = call i32 @uvm_aot_buffer_op(ptr %ctx, i32 {a}, i32 27, i32 {c})").unwrap();
                    fast_status(out, &status, &status, &format!("writer_ready_{pc}"));
                    writeln!(out, "writer_ready_{pc}:").unwrap();
                    byte_loops.pin_numeric(out, pc);
                    writeln!(out, "  br label %{next}").unwrap();
                    continue;
                }
                if opcode == 54 && b == 26 && analysis.kinds[a] == Kind::Number {
                    let status = format!("numeric_{pc}");
                    let ready = format!("numeric_ready_{pc}");
                    if let Some(read) = indexed_read {
                        read.emit(out, pc, a, 11, gc_hint, &status);
                    } else if let Some(name) = direct_read {
                        writeln!(out, "  %{status} = call i32 @uvm_aot_{name}_scalar(ptr %ctx, i32 {gc_slot}, i32 {c}, i32 11, ptr %produced_bits)").unwrap();
                    } else {
                        writeln!(out, "  %{status} = call i32 @uvm_aot_buffer_get_scalar(ptr %ctx, i32 {gc_slot}, i32 26, i32 {c}, i32 11, ptr %produced_bits)").unwrap();
                    }
                    fast_status(out, &status, &status, &ready);
                    writeln!(out, "{ready}:").unwrap();
                    produced_bits(out, pc, a, Kind::Number);
                    byte_loops.pin_numeric(out, pc);
                    writeln!(out, "  store i1 false, ptr %dirty_{a}\n  br label %{next}").unwrap();
                    continue;
                }
                if (opcode == 54 && b == 3 || opcode == 84 && c == 0) && analysis.kinds[a] == Kind::UInt32 {
                    // Only the canonical counted loop proof assigns this
                    // representation. A successful length fits exactly.
                    let status = format!("length_{pc}");
                    let ready = format!("length_ready_{pc}");
                    if opcode == 84 {
                        writeln!(out, "  %len_op_{pc} = call i32 @uvm_aot_seq_op(ptr %ctx, i32 {a}, i32 {b}, i32 0)").unwrap();
                        fast_status(out, &format!("len_op_{pc}"), &format!("len_op_{pc}"), &format!("len_load_{pc}"));
                        writeln!(out, "len_load_{pc}:\n  %{status} = call i32 @uvm_aot_get_number(ptr %ctx, i32 {a}, ptr %produced_bits)").unwrap();
                    } else {
                        if let Some(name) = direct_read {
                            writeln!(out, "  %{status} = call i32 @uvm_aot_{name}_scalar(ptr %ctx, i32 {gc_slot}, i32 {c}, i32 11, ptr %produced_bits)").unwrap();
                        } else {
                            writeln!(out, "  %{status} = call i32 @uvm_aot_buffer_get_scalar(ptr %ctx, i32 {gc_slot}, i32 3, i32 {c}, i32 11, ptr %produced_bits)").unwrap();
                        }
                    }
                    fast_status(out, &status, &status, &ready);
                    writeln!(out, "{ready}:\n  %length_raw_{pc} = load double, ptr %produced_bits\n  %length_value_{pc} = fptoui double %length_raw_{pc} to i32\n  store i32 %length_value_{pc}, ptr %r{a}\n  store i1 false, ptr %dirty_{a}\n  br label %{next}").unwrap();
                    continue;
                }
                if let Some(slot) = direct_store {
                    crate::heap::scalar_store(out, pc, slot, a, b, c, analysis.kinds[a] == Kind::UInt32);
                    continue;
                }
                if opcode == 73 && (!mixed_reads && constructors.forward(out, pc, a, &next)
                    || byte_loops.read_element(out, pc, views.opens(pc), &next)) {
                    continue;
                }
                if let Some(crate::heap::Access::ReloadAfterStore(store)) = field_loops.at(pc) {
                    crate::heap::reload(out, pc, store, a, c);
                }
                if field_loops.at(pc) == Some(crate::heap::Access::ReuseRead) {
                    crate::heap::reuse_read(out, pc);
                }
                // The checked operation below is the fallback of this access.
                if let Some(value) = views.receiver(pc).map(|_| views.input(pc)) {
                    views.emit(out, function, analysis, pc, native_layout, &borrows, &format!("pc_{}", pc + 1));
                    borrows.settle(out, pc);
                    flush(out, &analysis.kinds, &value.into_iter().collect::<Vec<_>>(), pc);
                }
                if opcode == 55 && b == 218 && native_id(a) {
                    borrows.class(out, pc, (a, c & 0xffff), &next);
                    // Zero is reserved for a trap. The comparison consumes the
                    // returned integer directly, including the full u32 range.
                    writeln!(out, "  %class_key_{pc} = call i32 @uvm_aot_class_id(ptr %ctx, i32 {})
  %class_ok_{pc} = icmp ne i32 %class_key_{pc}, 0
  br i1 %class_ok_{pc}, label %class_ready_{pc}, label %class_trap_{pc}, !prof !3
class_trap_{pc}:
  store i32 {}, ptr %exit_status
  br label %exit
class_ready_{pc}:
  store i32 %class_key_{pc}, ptr %r{a}
  store i1 false, ptr %dirty_{a}
  br label %{next}", (c & 0xffff) | gc_hint, uvm_runtime::aot::TRAP).unwrap();
                    continue;
                }
                if opcode == 55 && b == 218 && needs_copy(pc, a) && analysis.kinds[a] == Kind::UInt32 {
                    // One checked ID read supplies both the frame value
                    // and the native ID. Compare the ID as an integer thereafter.
                    let status = format!("class_id_{pc}");
                    let ready = format!("class_id_ready_{pc}");
                    writeln!(out, "  %{status} = call i32 @uvm_aot_value_scalar(ptr %ctx, i32 {gc_slot}, i32 218, i32 {c}, i32 11, ptr %produced_bits)").unwrap();
                    fast_status(out, &status, &status, &ready);
                    writeln!(out, "{ready}:\n  %class_number_{pc} = load double, ptr %produced_bits\n  %class_key_{pc} = fptoui double %class_number_{pc} to i32\n  store i32 %class_key_{pc}, ptr %r{a}\n  store i1 false, ptr %dirty_{a}\n  br label %{next}").unwrap();
                    continue;
                }
                let machine_read = function.bindings.machine_numbers
                    && machine_read_kind(opcode, b, c) == Some(analysis.kinds[a]);
                if (opcode == 73 || opcode == 55 && matches!(b, 211 | 213 | 218) || machine_read)
                    && needs_copy(pc, a) && produces(analysis.kinds[a])
                {
                    // Checked operations publish their exact bits with
                    // the managed result. No kind probe or retry is needed.
                    let kind = analysis.kinds[a];
                    let (operation, expected) = if machine_read {
                        (if opcode == 54 { "buffer_get_scalar" } else { "machine_length_scalar" }, kind)
                    } else if opcode == 73 {
                        ("field_get_scalar", field_kind(c))
                    } else if b == 213 {
                        ("value_scalar", verified_kind(function, a).unwrap_or(Kind::Dynamic))
                    } else {
                        ("value_scalar", if b == 211 { Kind::Primitive(1) } else { Kind::Number })
                    };
                    debug_assert_eq!(kind, expected);
                    let tag = kind.tag();
                    let status = format!("exact_{pc}");
                    let ready = format!("exact_ready_{pc}");
                    let slot = if matches!(opcode, 54 | 55) { gc_slot } else { a };
                    if let Some(name) = direct_read {
                        writeln!(out, "  %{status} = call i32 @uvm_aot_{name}_scalar(ptr %ctx, i32 {slot}, i32 {c}, i32 {tag}, ptr %produced_bits)").unwrap();
                    } else {
                        let call = |out: &mut String, status: &str|
                            writeln!(out, "  %{status} = call i32 @uvm_aot_{operation}(ptr %ctx, i32 {slot}, i32 {b}, i32 {c}, i32 {tag}, ptr %produced_bits)").unwrap();
                        match text_layout.filter(|_| opcode == 84 && kind == Kind::Primitive(6) && repeats[pc]) {
                            Some(layout) => texts::direct(out, pc, (a, b), &status, layout, call),
                            None => call(out, &status),
                        }
                    }
                    fast_status(out, &status, &status, &ready);
                    writeln!(out, "{ready}:").unwrap();
                    produced_bits(out, pc, a, kind);
                    writeln!(out, "  store i1 false, ptr %dirty_{a}").unwrap();
                    if byte_loops.pins(pc) {
                        writeln!(out, "  br label %byte_pin_{pc}").unwrap();
                        byte_loops.pin(out, pc);
                    } else {
                        writeln!(out, "  br label %{next}").unwrap();
                    }
                    continue;
                }
                if let Some(plan) = checked_numbers.as_ref().filter(|_| opcode == 60 && !byte_loops.casts(pc)) {
                    plan.emit(out, function, analysis, pc, restored(a), &next);
                }
                let delivered = produces_index(pc, opcode, a, b)
                    || (matches!(opcode, 60 | 70) && needs_copy(pc, a) && produces(analysis.kinds[a]));
                if let Some((layout, uses)) = checked_slots.as_ref().filter(|_| opcode == 70) {
                    // A result without a native reader goes to the frame only.
                    let needed = !delivered || restored(a) || uses.as_ref().is_none_or(|uses| uses.needs(pc + 1, a));
                    if unboxed::direct(function, analysis, b, a, needed) {
                        unboxed::emit(out, function, analysis, pc, b, a, needed, *layout, &next, &borrows);
                    } else {
                        unboxed::copy(out, function, analysis, pc, (a, b), *layout, &next, &borrows);
                    }
                }
                if opcode == 70 { borrows.settle(out, pc); }
                if delivered {
                    let name = match opcode {
                        60 => "primitive_scalar",
                        70 => "unbox_scalar",
                        81 => "seq_get_scalar",
                        83 => "seq_at_scalar",
                        55 => "value_scalar",
                        _ => "buffer_get_scalar",
                    };
                    let tag = requested(analysis.kinds[a]);
                    if opcode == 55 && b == 209 {
                        let input = c & 0xffff;
                        let schema = input + 1;
                        writeln!(out, "  %producer_{pc} = call i32 @uvm_aot_json_parse_typed_scalar(ptr %ctx, i32 {a}, i32 {input}, i32 {schema}, i32 {tag}, ptr %produced_bits)").unwrap();
                    } else if let Some(read) = indexed_read {
                        read.emit(out, pc, a, tag, gc_hint, &format!("producer_{pc}"));
                    } else if let Some(&key) = number_keys.get(&pc) {
                        lookup::emit(out, pc, gc_slot, b, key, analysis, tag, &dense_lookups);
                    } else if public_windows.emit(out, pc, gc_slot, c, tag) {
                        // The original producer status and optional branch follow.
                    } else if let Some(name) = direct_read {
                        writeln!(out, "  %producer_{pc} = call i32 @uvm_aot_{name}_scalar(ptr %ctx, i32 {gc_slot}, i32 {c}, i32 {tag}, ptr %produced_bits)").unwrap();
                    } else {
                        let slot = if matches!(opcode, 54 | 55) { gc_slot } else { a };
                        writeln!(out, "  %producer_{pc} = call i32 @uvm_aot_{name}(ptr %ctx, i32 {slot}, i32 {b}, i32 {c}, i32 {tag}, ptr %produced_bits)").unwrap();
                    }
                    // An exact result has no mixed-value continuation. A
                    // mismatched producer leaves the output slot unwritten.
                    producer_status(out, pc, "value", !matches!(opcode, 60 | 70), optional);
                } else {
                    let slot = match (opcode, b) {
                        (55, 2 | 160..=179 | 214..=219) => gc_slot,
                        _ if direct_read.is_some() => gc_slot,
                        _ => a,
                    };
                    let typed = program.abi_version == uvm_runtime::aot::TYPED_ABI_VERSION;
                    let slot = if slot == a {
                        crate::native_destination(function, typed, pc, opcode, a, c)
                    } else { slot };
                    let slot = merged_move(pc).map_or(slot, |target| {
                        debug_assert_eq!(slot, a);
                        uvm_runtime::aot::JSON_MOVES | a << 16 | target
                    });
                    let (name, b, c) = crate::native_operation(
                        function, typed.then_some(program), pc, opcode, b, c,
                    ).unwrap();
                    let c = if opcode == 82 { constructors.store_source(function, pc, c) } else { c };
                    let child = program.functions.get(b).filter(|child| single && opcode == 41
                        && child.is_async && !child.is_generator);
                    // Only the parent's kill mask proves exclusivity. A child
                    // returning synchronously has no suspension rows of its own.
                    let private = child.is_some() && private_async_call(function, pc, a);
                    let plain = child.is_some_and(|child| child.never_waits() && child.arity == c >> 16);
                    let c = if plain {
                        function.storage_window(program.prepared_window(function, b, c, pc, a))
                    } else { c };
                    let b = b | if private { uvm_runtime::aot::PRIVATE_ASYNC_CALL } else { 0 }
                        | if plain { uvm_runtime::aot::PLAIN_ASYNC_CALL } else { 0 };
                    let (b, c) = if opcode == 42 && c == 0 {
                        await_releases.get(pc).map_or((b, c), |p| p.spilled_operands(b))
                    } else { (b, c) };
                    if staged.load(pc).is_none() { staged.skip_repeat(out, pc, &next, pinned); }
                    dense_lookups.reuse_receiver(out, pc, &next);
                    if let Some(target) = native_layout {
                        if matches!(opcode, 0 | 3 | 38) && !analysis.kinds[a].native()
                            && string_stores.emit(out, pc, target, &next)
                        {
                            continue;
                        }
                        if opcode == 39 && direct_strings { string_writes::assign(out, function, pc, a, b, target, &next); }
                    }
                    if typed && matches!(block.operation, Operation::Value { opcode: 55, b: 162 | 168, .. }) {
                        let hint = lookup::capacity(out, program, function, analysis, pc);
                        if let Some(site) = insert {
                            site.emit(out, pc, staged.insertion_slot(pc, slot), b, &hint, insertion_runs.get(&pc));
                        } else {
                            writeln!(out, "  %value_{pc} = call i32 @uvm_aot_{name}(ptr %ctx, i32 {slot}, i32 {b}, i32 {hint})").unwrap();
                        }
                    } else if invokes_bodies && matches!(opcode, 40 | 57) {
                        calls::closures::call(out, pc, name, opcode == 57, function.pauses(), (slot, b, c));
                    } else {
                        let call = |out: &mut String, status: &str|
                            writeln!(out, "  %{status} = call i32 @uvm_aot_{name}(ptr %ctx, i32 {slot}, i32 {b}, i32 {c})").unwrap();
                        if let Some(layout) = text_layout.filter(|_| decimals.contains(&pc)) {
                            if gc_hint == 0 { out.push_str("  call void @uvm_aot_collect_if_due(ptr %ctx)\n"); }
                            texts::direct(out, pc, (a, b), &format!("value_{pc}"), layout, call);
                        } else { call(out, &format!("value_{pc}")); }
                    }
                }
                if opcode == 42 && analysis.kinds[a].native() && !in_frame(block) && needs_copy(pc, a) {
                    let status = format!("value_{pc}");
                    fast_status(out, &status, &status, &format!("await_copy_{pc}"));
                    forward_await(out, pc, a, b, analysis, false);
                } else if matches!(opcode, 60 | 70) && analysis.kinds[a].native() {
                    // A checked primitive operation or UNBOX can establish a
                    // native result even when its input was dynamically typed.
                    // The helper already wrote the managed frame: reload clean,
                    // never restart a strict function after a completed effect.
                    let reload = format!("primitive_reload_{pc}");
                    fast_status(out, &format!("value_{pc}"), &format!("value_{pc}"), &reload);
                    writeln!(out, "{reload}:\n  ; silicts-internal").unwrap();
                    if delivered {
                        produced_bits(out, pc, a, analysis.kinds[a]);
                    } else if needs_copy(pc, a) {
                        load_scalar(out, a, analysis.kinds[a], &reload, "primitive_reload_trap");
                    }
                    writeln!(out, "  store i1 false, ptr %dirty_{a}\n  br label %{next}").unwrap();
                } else if analysis.buffer_reads[pc] {
                    let reload = format!("buffer_reload_{pc}");
                    if opcode == 55 && b == 209 {
                        // A malformed payload throws at the parse PC. Only its
                        // normal successor may inspect the projected result.
                        unwind.status(out, pc, &format!("value_{pc}"), block.catch, Some(&reload));
                    } else {
                        fast_status(out, &format!("value_{pc}"), &format!("value_{pc}"), &reload);
                    }
                    if byte_loops.pins(pc) {
                        scalar_reload_after_effect(out, id, pc, a, analysis, &format!("byte_pin_{pc}"),
                            "buffer", delivered, None, next_site);
                        byte_loops.pin(out, pc);
                    } else {
                        scalar_reload_after_effect(out, id, pc, a, analysis, &next, "buffer", delivered, join(), next_site);
                    }
                } else if in_frame(block) {
                    let ready = format!("result_ready_{pc}");
                    if opcode == 42 {
                        unwind.status(out, pc, &format!("value_{pc}"), block.catch, Some(&ready));
                    } else {
                        fast_status(out, &format!("value_{pc}"), &format!("value_{pc}"), &ready);
                    }
                    writeln!(out, "{ready}:\n  ; silicts-internal").unwrap();
                    load_frame_result(out, pc, a);
                    writeln!(out, "  br label %{next}").unwrap();
                } else if matches!(opcode, 40..=43 | 56..=58 | 61..=64) || (opcode == 55 && b == 209) {
                    unwind.status(out, pc, &format!("value_{pc}"), block.catch, Some(&next));
                } else {
                    fast_status(out, &format!("value_{pc}"), &format!("value_{pc}"), &next);
                }
            }
            Operation::Branch { register, when_false } => {
                if let Some(flag) = native_layout.filter(|_| dispatch == crate::Dispatch::FastOnly && !native_id(register))
                    .and_then(|layout| spills::load_bool(out, function, &analysis.kinds, register, pc, layout))
                {
                    writeln!(out, "  br i1 {flag}, label %{next}, label %pc_{when_false}").unwrap();
                    continue;
                }
                writeln!(out, "  %condition_{pc} = call i32 @uvm_aot_condition(ptr %ctx, i32 {register})\n  switch i32 %condition_{pc}, label %condition_trap_{pc} [\n    i32 0, label %pc_{when_false}\n    i32 1, label %{next}\n  ]\ncondition_trap_{pc}:\n  store i32 2, ptr %exit_status\n  br label %exit").unwrap();
            }
            Operation::Return { register } if own.zip(native_layout).is_some_and(|(body, layout)|
                body.leave(out, analysis, pc, register, scalar_return(pc).is_some() || void_return(pc), layout)) => {}
            Operation::Return { .. } if void_return(pc) => writeln!(out, "  %charged_{pc} = load i32, ptr %pending\n  %return_{pc} = call i32 @uvm_aot_return_scalar_counted(ptr %ctx, i32 {}, i64 0, i32 %charged_{pc})\n  ret i32 %return_{pc}",
                uvm_runtime::aot::RETURN_UNDEFINED).unwrap(),
            Operation::Return { register } if scalar_return(pc).is_some() => {
                let kind = analysis.kinds[register];
                writeln!(out, "  %result_{pc} = load {}, ptr %r{register}", kind.llvm()).unwrap();
                let bits = scalar_bits(out, kind, &format!("%result_{pc}"), &format!("result_{pc}"));
                writeln!(out, "  %charged_{pc} = load i32, ptr %pending\n  %return_{pc} = call i32 @uvm_aot_return_scalar_counted(ptr %ctx, i32 {}, i64 {bits}, i32 %charged_{pc})\n  ret i32 %return_{pc}",
                    if kind == Kind::UInt32 { Kind::Number.tag() } else { kind.tag() }).unwrap();
            }
            Operation::Return { register } => writeln!(out, "  %charged_{pc} = load i32, ptr %pending\n  %return_{pc} = call i32 @uvm_aot_return_counted(ptr %ctx, i32 {register}, i32 %charged_{pc})\n  ret i32 %return_{pc}").unwrap(),
            Operation::Throw { register } => {
                let register = function.throw_operand(pc, register);
                writeln!(out, "  %throw_{pc} = call i32 @uvm_aot_throw(ptr %ctx, i32 {register})").unwrap();
                unwind.status(out, pc, &format!("throw_{pc}"), block.catch, None);
            }
            Operation::Call { target, destination, arguments } => {
                if let Some(late) = analysis.late.get(&pc) {
                    // Every form but the native one finds its arguments in the
                    // frame. Ask first whether this call gets such a form.
                    let native = entered(pc).is_some() && property_kernels[target].is_none() && {
                        let (mut probe, mut budget) = (String::new(), alias_budget);
                        let projected = !analysis.kinds[destination].native() && (refs::projection(&mut probe, program,
                            function, analysis, pc, target, destination, arguments, native_uses.as_ref()).is_some()
                            || aliases::project(&mut probe, program, function, analysis, pc, target, destination, arguments,
                                native_uses.as_ref(), None, &mut budget).is_some());
                        !projected && aliases::read_call(&mut probe, program, function, analysis, pc, target,
                            destination, arguments, native_uses.as_ref(), &mut budget, &next).is_none() && probe.is_empty()
                    };
                    if !native { publish(out, late, &format!("{pc}_late")); }
                }
                if single && !analysis.kinds[destination].native() {
                    let projection = refs::projection(out, program, function, analysis, pc, target, destination, arguments, native_uses.as_ref())
                        .map(|operand| (operand, 0, false))
                        .or_else(|| aliases::project(out, program, function, analysis, pc, target, destination, arguments, native_uses.as_ref(), None, &mut alias_budget));
                    if let Some((parameter, copies, cold_arm)) = projection {
                        let quota_guard = copies != 0;
                        let arguments = function.storage_window(arguments);
                        writeln!(out, "  %forward_{pc} = call i32 @uvm_aot_forward_ref(ptr %ctx, i32 {target}, i32 {destination}, i32 {arguments}, i32 {parameter})").unwrap();
                        if quota_guard {
                            writeln!(out, "  %quota_{pc} = icmp eq i32 %forward_{pc}, {}\n  br i1 %quota_{pc}, label %ref_cold_{pc}, label %ref_done_{pc}\nref_done_{pc}:", uvm_runtime::aot::SCALAR_DECLINED).unwrap();
                        }
                        fast_status(out, &format!("forward_{pc}"), &format!("forward_{pc}"), &next);
                        if !quota_guard && !cold_arm { continue; }
                        // No operation in the callee has run on this edge.
                        writeln!(out, "ref_cold_{pc}:").unwrap();
                    } else {
                        let _ = aliases::read_call(out, program, function, analysis, pc, target,
                            destination, arguments, native_uses.as_ref(), &mut alias_budget, &next);
                    }
                } else if single && produces(analysis.kinds[destination]) {
                    let _ = aliases::read_call(out, program, function, analysis, pc, target,
                        destination, arguments, native_uses.as_ref(), &mut alias_budget, &next);
                }
                if analysis.property_reads[pc] {
                    if optional {
                        out.push_str("  store i32 0, ptr %optional_status\n");
                    }
                    property_scalar_bridge(out, pc, target, destination, arguments, analysis.kinds[destination], &next);
                } else if property_kernels[target].is_some() {
                    crate::property::emit_try(out, pc, target, destination, arguments, &next, true);
                }
                let arguments = program.prepared_window(function, target, arguments, pc, destination);
                if let Some((body, layout)) = entered(pc) {
                    if !body.emit(out, program, function, id, analysis, pc, target, destination, arguments, &next, layout) { continue; }
                    if body.returned != calls::Returned::Managed {
                        writeln!(out, "  %finish_{pc} = call i32 @uvm_aot_finish_call(ptr %ctx, i32 %callee_result_{pc})").unwrap();
                        unwind.status(out, pc, &format!("finish_{pc}"), block.catch, None);
                        continue;
                    }
                } else {
                    let arguments = if single { function.storage_window(arguments) } else { arguments };
                    writeln!(out, "  %prepare_{pc} = call i32 @uvm_aot_prepare_call(ptr %ctx, i32 {target}, i32 {destination}, i32 {arguments})").unwrap();
                    fast_status(out, &format!("prepare_{pc}"), &format!("prepare_{pc}"), &format!("call_{pc}"));
                    writeln!(out, "call_{pc}:\n  %callee_result_{pc} = call i32 @uvm_aot_fn_{target}(ptr %ctx)").unwrap();
                }
                // Preserve specialized property reload joins. A dedicated
                // sink has no consumers on either normal or exceptional edges.
                if function.bindings.discards(pc) && !analysis.property_reads[pc] {
                    writeln!(out, "  %finish_{pc} = call i32 @uvm_aot_finish_call_discard(ptr %ctx, i32 %callee_result_{pc})").unwrap();
                    unwind.status(out, pc, &format!("finish_{pc}"), block.catch, Some(&next));
                    continue;
                }
                let kind = analysis.kinds[destination];
                if produces(kind) {
                    let tag = requested(kind);
                    writeln!(out, "  %producer_{pc} = call i32 @uvm_aot_finish_call_scalar(ptr %ctx, i32 %callee_result_{pc}, i32 {tag}, ptr %produced_bits)").unwrap();
                    producer_status(out, pc, "finish", analysis.property_reads[pc], optional);
                } else {
                    writeln!(out, "  %finish_{pc} = call i32 @uvm_aot_finish_call(ptr %ctx, i32 %callee_result_{pc})").unwrap();
                }
                let reload = if analysis.property_reads[pc] {
                    format!("property_reload_{pc}")
                } else {
                    format!("return_reload_{pc}")
                };
                unwind.status(out, pc, &format!("finish_{pc}"), block.catch, Some(if kind.native() { &reload } else { &next }));
                if analysis.property_reads[pc] {
                    scalar_reload_after_effect(out, id, pc, destination, analysis, &next, "property", produces(kind), join(), next_site);
                } else if kind.native() {
                    debug_assert_eq!(verified_kind(function, destination), Some(kind));
                    writeln!(out, "{reload}:").unwrap();
                    if produces(kind) {
                        produced_bits(out, pc, destination, kind);
                    } else {
                        load_scalar(out, destination, kind, &reload, "primitive_reload_trap");
                    }
                    writeln!(out, "  store i1 false, ptr %dirty_{destination}\n  br label %{next}").unwrap();
                }
            }
            Operation::KnownTagTest { destination, result } => {
                // An unspecialized or mixed-kind register stays in the managed frame.
                writeln!(out, "  %value_{pc} = call i32 @uvm_aot_set_bool(ptr %ctx, i32 {destination}, i32 {})", u32::from(result)).unwrap();
                fast_status(out, &format!("value_{pc}"), &format!("value_{pc}"), &next);
            }
            Operation::Panic { kind } => {
                // The common exit accounts for the faulting instruction and the
                // pending charge. Fatal failures never enter an application catch.
                writeln!(out, "  %panic_{pc} = call i32 @uvm_aot_panic(ptr %ctx, i32 {kind}, i32 0, i32 0) cold\n  store i32 %panic_{pc}, ptr %exit_status\n  br label %exit").unwrap();
            }
            Operation::Jump { .. } | Operation::Poll | Operation::ProvenUnwrap => unreachable!(),
        }
    }
    layout.finish(out.len());
    strips.emit(out, &strip_input);
    unwind.emit(out, fast_status);
    let taken = texts.taken();
    if !taken.is_empty() { return Err(taken); }
    // Keep structural validity for unreachable bytecode fallthrough, just as in
    // the strict emitter. The package verifier rejects reachable fallthrough.
    writeln!(
        out,
        "pc_{}:\n  ; silicts-internal\n  unreachable",
        function.blocks.len()
    )
    .unwrap();
    if out.contains("label %primitive_reload_trap") {
        out.push_str("primitive_reload_trap:\n  store i32 2, ptr %exit_status\n  br label %exit\n");
    }
    // Specialization guards run before the first instruction, so a failed
    // guard has no deferred charges and restarts in the strict copy.
    if out.contains("label %guard_fallback") {
        writeln!(out, "guard_fallback:\n  %fallback = call i32 @uvm_aot_fn_{id}_strict(ptr %ctx)\n  ret i32 %fallback").unwrap();
    }
    if out.contains("label %exit") {
        out.push_str("exit:\n  ; silicts-internal\n  %exit_code = load i32, ptr %exit_status\n  %exit_pending = load i32, ptr %pending\n  call void @uvm_aot_account(ptr %ctx, i32 %exit_pending)\n  ret i32 %exit_code\n");
    }
    out.push_str("}\n");
    let strict = out.contains(&format!("@uvm_aot_fn_{id}_strict(ptr %ctx)"));
    if let Some(request) = loops {
        let reps = analysis.loop_reps();
        let input = crate::intloop::Input {
            program,
            function,
            reps: &reps,
            kernels: request.kernels,
            strict,
        };
        request.outcomes = if single {
            crate::loopemit::apply(out_final, &mut body, &input, &layout, &request.options)
        } else if request.record {
            crate::loopemit::unversioned(&input, &request.options)
        } else {
            Vec::new()
        };
    }
    out_final.push_str(&body);
    Ok(strict)
}

#[cfg(test)]
mod tests {
    mod counted;
    mod divisors;

    use super::*;
    use crate::ir::{Block, CatchTarget};

    fn function(operations: Vec<Operation>, registers: usize) -> Function {
        Function {
            name: "dirty fixture".into(),
            registers,
            arity: 0,
            verified_tags: Vec::new(),
            suspensions: Vec::new(),
            releases: Vec::new(),
            bindings: Default::default(),
            captures: 0,
            is_async: false,
            is_generator: false,
            receives_this: false,
            rest_index: None,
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
    fn liveness_keeps_checked_sequence_and_unwrap_operands() {
        for (operation, operands) in [
            (op(67, 2, 0, 0), &[2][..]),
            (op(68, 3, 1, 0xffff), &[1][..]),
            (op(70, 3, 2, 15), &[2][..]),
            (op(72, 3, 4, 2 << 16 | 1), &[1, 2][..]),
            (op(73, 3, 1, 11 << 16 | 2), &[1][..]),
            (op(74, 0, 1, 11 << 16 | 2), &[0, 1][..]),
            (op(81, 3, 1, 2), &[1, 2][..]),
            (op(82, 0, 1, 2), &[0, 1, 2][..]),
            (op(83, 3, 1, 2), &[1, 2][..]),
            (op(84, 3, 1, 0), &[1][..]),
            (op(84, 3, 1, 3), &[1, 2][..]),
            (op(84, 3, 1, 0x10003), &[1, 2][..]),
        ] {
            let function = function(
                vec![
                    constant(0),
                    constant(1),
                    constant(2),
                    operation,
                    Operation::Panic { kind: 2 },
                ],
                4,
            );
            let pure = [true, true, true, false, false];
            let mut dirty = dirty_boundaries(&function, &pure);
            prune_dead_scalar_temporaries(&function, &[Kind::Number; 4], &pure, &[], &[], &mut dirty);
            assert_eq!(dirty[3], operands, "{operation:?}");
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
        prune_dead_scalar_temporaries(&f, &[Kind::Number; 3], &pure, &[], &[], &mut dirty);
        assert_eq!(dirty[3], [0, 1, 2]);
        f.arity = 0;
        let mut dirty = dirty_boundaries(&f, &pure);
        prune_dead_scalar_temporaries(&f, &[Kind::Number; 3], &pure, &[], &[], &mut dirty);
        assert_eq!(dirty[3], [1, 2]);
        for variant in 0..3 {
            f.is_async = variant != 1;
            f.is_generator = variant == 1;
            if variant == 2 { f.suspensions.push(uvm_runtime::aot::SuspendMask { pc: 3, first: 0, dead: 0 }); }
            let mut dirty = dirty_boundaries(&f, &pure);
            prune_dead_scalar_temporaries(&f, &[Kind::Number; 3], &pure, &[], &[], &mut dirty);
            assert_eq!(dirty[3], if variant == 1 { vec![0, 1, 2] } else { vec![1, 2] });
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
        prune_dead_scalar_temporaries(&f, &[Kind::Number; 3], &pure, &[], &[], &mut dirty);
        assert_eq!(dirty[2], [0, 1]);
        f.blocks[2].catch = Some(CatchTarget {
            block: 4,
            register: 0,
        });
        f.blocks[4].operation = Operation::Return { register: 1 };
        let mut dirty = dirty_boundaries(&f, &pure);
        prune_dead_scalar_temporaries(&f, &[Kind::Number; 3], &pure, &[], &[], &mut dirty);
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
        prune_dead_scalar_temporaries(&f, &[Kind::Number; 4], &pure, &deferred, &[], &mut dirty);
        assert_eq!(dirty[2], [1]);
        assert!(dirty[3].is_empty());
        assert_eq!(dirty[5], [3]);
    }

    #[test]
    fn the_dead_result_of_a_native_await_is_not_written_back() {
        let wait = Operation::Value { opcode: 42, a: 1, b: 0, c: 0 };
        let f = function(vec![constant(0), wait, constant(2), effect(2), Operation::Return { register: 2 }], 3);
        let (pure, ready) = ([true, false, true, false, false], [0, NATIVE_AWAIT, 0, 0, 0]);
        for (ready, kept) in [(&ready[..], vec![2]), (&[], vec![1, 2])] {
            let mut dirty = vec![vec![], vec![], vec![], vec![1, 2], vec![]];
            prune_dead_scalar_temporaries(&f, &[Kind::Number; 3], &pure, &[], ready, &mut dirty);
            assert_eq!(dirty[3], kept);
        }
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
            prune_dead_scalar_temporaries(&f, &[Kind::Number; 6], &pure, &[], &[], &mut dirty);
            assert_eq!(dirty[5], expected);
        }
    }

    #[test]
    fn async_leaf_has_only_a_promise_adapter_and_never_a_direct_scalar_target() {
        let mut p = leaf_program(vec![constant(0), Operation::Return { register: 0 }], 0);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].is_async = true;
        let direct = kernels(&p);
        assert!(direct[0].is_none());
        let mut ir = String::new();
        let proofs = adapters(&p, &direct);
        let proof = proofs[0].as_ref().unwrap();
        assert_eq!(proof.adapter_version(&p.functions[0]),
            Some(uvm_runtime::aot::SCALAR_ASYNC | uvm_runtime::aot::SCALAR_KERNEL_VERSION));
        emit_kernels(&mut ir, &p, &proofs, true, usize::MAX).unwrap();
        assert!(ir.contains("@uvm_aot_scalar_adapter_0"));
        p.functions[0].blocks[0].operation = op(42, 0, 1, 0);
        assert!(adapters(&p, &direct)[0].is_none());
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
        assert!(ir.contains("alwaysinline {"));
        assert!(!ir.contains("strictfp"));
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
    fn scalar_join_ignores_only_definitely_overwritten_undefined_initializers() {
        let mut p = guard_program(vec![
            op(0, 2, 1, 0), op(3, 3, 2, 0),
            Operation::Branch { register: 0, when_false: 5 },
            op(13, 3, 1, 0), Operation::Jump { target: 6 },
            op(3, 3, 1, 0), Operation::Return { register: 3 },
        ], 4, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(2), Some(1), None, None];
        let proof = kernels(&p);
        let kernel = proof[0].as_ref().unwrap();
        assert!(kernel.live.elided(0) && kernel.live.elided(1));
        assert_eq!(kernel.instructions, 7);
        let mut ir = String::new();
        emit_kernels(&mut ir, &p, &proof, true, usize::MAX).unwrap();
        assert!(ir.contains("%cost2 = add i32 %prev2, 3"));
        assert!(!ir.contains("%r2 = alloca"));
        let mut temp_read = p.clone();
        temp_read.functions[0].blocks[5].operation = op(3, 3, 2, 0);
        assert!(kernels(&temp_read)[0].is_none());
        p.functions[0].blocks[2].operation = Operation::Branch { register: 0, when_false: 6 };
        assert!(kernels(&p)[0].is_none());
    }

    #[test]
    fn terminal_arms_keep_native_signatures_and_skip_dead_jumps_after_returns() {
        let mut p = guard_program(vec![
            Operation::Branch { register: 0, when_false: 5 },
            op(13, 2, 1, 0),
            Operation::Return { register: 2 },
            effect(1),
            Operation::Jump { target: 7 },
            op(3, 2, 1, 0),
            Operation::Return { register: 2 },
            op(0, 3, 1, 0),
            Operation::Return { register: 3 },
        ], 4, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(2), Some(1), Some(1), None];
        let proof = kernels(&p);
        let kernel = proof[0].as_ref().unwrap();
        assert_eq!((kernel.return_pc, kernel.instructions), (6, 7));
        assert_eq!(kernel.adapter_version(&p.functions[0]), None);
        let mut ir = String::new();
        emit_kernels(&mut ir, &p, &proof, true, usize::MAX).unwrap();
        assert_eq!(ir.matches("ret double").count(), 2);
        assert!(!ir.contains("flow7"));
        assert!(ir.contains("%cost2 = add i32 %prev2, 2"));
        assert!(ir.contains("%cost6 = add i32 %prev6, 2"));
        // Moving a branch onto a supposedly dead effect or onto a
        // differently typed return must reject the entire kernel.
        for target in [3, 4, 7] {
            p.functions[0].blocks[0].operation = Operation::Branch { register: 0, when_false: target };
            assert!(kernels(&p)[0].is_none());
        }
    }

    #[test]
    fn counted_callback_adapters_share_branch_kernels_and_preserve_single_return_pcs() {
        let mut p = guard_program(vec![
            Operation::Branch { register: 0, when_false: 3 },
            op(13, 2, 1, 0),
            Operation::Jump { target: 4 },
            op(3, 2, 1, 0),
            Operation::Return { register: 2 },
        ], 3, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(2), Some(1), Some(1)];
        let mut wrapped = function(vec![call(0, 2, 0, 2), Operation::Return { register: 2 }], 3);
        wrapped.arity = 2;
        wrapped.verified_tags = p.functions[0].verified_tags.clone();
        p.functions.push(wrapped);
        let proof = kernels(&p);
        let mut ir = String::new();
        emit_kernels(&mut ir, &p, &proof, true, usize::MAX).unwrap();
        for (id, f) in p.functions.iter().enumerate() {
            let kernel = proof[id].as_ref().unwrap();
            assert_eq!(kernel.adapter_version(f), Some(uvm_runtime::aot::SCALAR_COUNTED_KERNEL_VERSION));
            let body = ir.split(&format!("define i32 @uvm_aot_scalar_adapter_{id}(")).nth(1).unwrap()
                .split("\n}").next().unwrap();
            assert!(body.contains("ptr %callback_work)"));
            assert!(body.contains("store i32 %charged, ptr %reserved"));
        }
        // Early returns can leave different failure PCs. Keep this function
        // private even though a wrapper with one final RETURN can adapt.
        p.functions[0].blocks[2].operation = Operation::Return { register: 2 };
        let proof = kernels(&p);
        assert_eq!(proof[0].as_ref().unwrap().adapter_version(&p.functions[0]), None);
        assert!(proof[1].as_ref().unwrap().adapter_version(&p.functions[1]).is_some());
    }

    #[test]
    fn bounded_scalar_loop_charges_backedges_and_final_false_test() {
        // i = 1, while (i < 2) { x += i; ++i; }
        let mut p = guard_program(vec![
            constant(1), op(0, 2, 4, 0), constant(3),
            Operation::Poll, op(10, 4, 1, 2), Operation::Branch { register: 4, when_false: 9 },
            op(4, 0, 0, 1), op(4, 1, 1, 3), Operation::Jump { target: 3 },
            Operation::Return { register: 0 },
        ], 5, 1);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(1), Some(1), Some(1), Some(1), Some(2)];
        let proof = kernels(&p);
        let k = proof[0].as_ref().unwrap();
        assert!(k.branching);
        assert_eq!(k.instructions, 3 + 6 + 3 + 1);
        assert_eq!(k.adapter_version(&p.functions[0]), None);
        let mut ir = String::new();
        emit_kernels(&mut ir, &p, &proof, true, usize::MAX).unwrap();
        assert!(ir.contains("br label %flow3"));
        assert!(ir.contains("store i32 %total9, ptr %pending"));
        p.constants[4] = Constant::Number(21.0);
        assert_eq!(kernels(&p)[0].as_ref().unwrap().instructions, 127);
        p.constants[4] = Constant::Number(22.0);
        assert!(kernels(&p)[0].is_none());
        p.constants[4] = Constant::Number(2.0);
        for bad in [op(3, 1, 0, 0), op(5, 1, 1, 3), op(3, 1, 1, 0)] {
            p.functions[0].blocks[7].operation = bad;
            assert!(kernels(&p)[0].is_none());
        }
        p.functions[0].blocks[7].operation = op(4, 1, 1, 3);
        p.functions[0].blocks[1].operation = op(3, 2, 0, 0);
        assert!(kernels(&p)[0].is_none());
    }

    #[test]
    fn bounded_scalar_loop_proves_offset_inclusive_step_and_branching_child() {
        let mut p = guard_program(vec![
            Operation::Branch { register: 0, when_false: 3 },
            op(13, 2, 1, 0),
            Operation::Jump { target: 4 },
            op(3, 2, 1, 0),
            Operation::Return { register: 2 },
        ], 3, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(2), Some(1), Some(1)];
        // i = 1, while (i + 1 <= bound) { x = branch(b, x); i += 2; }
        p.constants.push(Constant::Number(18.0));
        let mut parent = function(vec![
            constant(2), constant(3), op(0, 4, 4, 0), op(0, 5, 6, 0),
            Operation::Poll, op(4, 6, 2, 3), op(11, 7, 6, 5),
            Operation::Branch { register: 7, when_false: 11 },
            call(0, 1, 0, 2), op(4, 2, 2, 4), Operation::Jump { target: 4 },
            Operation::Return { register: 1 },
        ], 8);
        parent.arity = 2;
        parent.verified_tags = vec![Some(2), Some(1), Some(1), Some(1), Some(1), Some(1), Some(1), Some(2)];
        p.functions.push(parent);
        let proof = kernels(&p);
        let k = proof[1].as_ref().unwrap();
        assert_eq!((k.instructions, k.depth), (4 + 9 * (7 + 5) + 4 + 1, 2));
        let mut ir = String::new();
        emit_kernels(&mut ir, &p, &proof, true, usize::MAX).unwrap();
        let body = ir.split("@uvm_aot_scalar_kernel_1(").nth(1).unwrap().split("\n}").next().unwrap();
        assert!(body.contains("ptr %pending)"));
        assert!(body.contains("call double @uvm_aot_scalar_kernel_0("));
        // Charge the child through its own counter, not a second time.
        assert!(body.contains("%cost10 = add i32 %prev10, 3"));
        p.constants[6] = Constant::Number(20.0);
        assert!(kernels(&p)[1].is_none());
        p.constants[6] = Constant::Number(1.0);
        // The zero-trip path remains bounded by the static body size.
        assert_eq!(kernels(&p)[1].as_ref().unwrap().instructions, 17);
    }

    #[test]
    fn nested_forward_calls_require_initialized_arguments_and_bound_the_entire_dag() {
        let mut p = guard_program(
            vec![op(13, 1, 0, 0), Operation::Return { register: 1 }],
            2, 1,
        );
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let mut branch = function(
            vec![
                Operation::Branch { register: 0, when_false: 3 },
                call(0, 2, 1, 1),
                Operation::Return { register: 2 },
                Operation::Return { register: 1 },
            ],
            3,
        );
        branch.arity = 2;
        let mut wrapper = function(
            vec![call(1, 2, 0, 2), Operation::Return { register: 2 }],
            3,
        );
        wrapper.arity = 2;
        p.functions.extend([branch, wrapper]);
        let proof = kernels(&p);
        for (id, count, depth) in [(1, 6, 2), (2, 8, 3)] {
            let kernel = proof[id].as_ref().unwrap();
            assert!(kernel.branching);
            assert_eq!((kernel.instructions, kernel.depth), (count, depth));
        }
        // A result defined only on the untaken edge cannot be read.
        let mut uninitialized = p.clone();
        uninitialized.functions[1].blocks[3].operation = Operation::Return { register: 2 };
        assert!(kernels(&uninitialized)[1..].iter().all(Option::is_none));
        // Even an optional child counts in the static expansion bound.
        let mut body = vec![op(13, 1, 0, 0); 124];
        body.push(Operation::Return { register: 1 });
        p.functions[0] = function(body, 2);
        p.functions[0].arity = 1;
        let proof = kernels(&p);
        assert_eq!(proof[0].as_ref().unwrap().instructions, 125);
        assert!(proof[1..].iter().all(Option::is_none));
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
            &[],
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
    fn sharing_is_reserved_for_reused_nontrivial_kernels() {
        assert!(!share_kernel(4, 100));
        assert!(!share_kernel(128, 1));
        assert!(!share_kernel(16, 3));
        assert!(share_kernel(17, 3));
        let mut operations = vec![constant(0); 31];
        operations.push(Operation::Return { register: 0 });
        let mut program = leaf_program(operations, 0);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let call = Operation::Call { target: 0, destination: 1, arguments: 0 };
        program.functions.push(function(vec![call, call, Operation::Return { register: 1 }], 2));
        let proof = kernels(&program);
        assert!(proof[0].as_ref().unwrap().shared);
        let mut ir = String::new();
        emit_kernels(&mut ir, &program, &proof, true, crate::MAX_LLVM_BYTES).unwrap();
        assert!(ir.contains("define internal fastcc i32 @uvm_aot_scalar_kernel_0() {"));
        assert!(ir.contains("call fastcc i32 @uvm_aot_scalar_kernel_0()"));
        assert!(ir.contains("define i32 @uvm_aot_scalar_adapter_0("));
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
            crate::Dispatch::Dual,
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

    /// Longest deferred charge reachable on any path from `pc` with `pending`
    /// already charged, honoring each site's flush threshold.
    fn worst_pending(function: &Function, analysis: &Analysis, sites: &[Option<usize>]) -> usize {
        let mut worst = 0;
        let mut seen = std::collections::HashSet::new();
        let mut work = vec![(0usize, 0usize)];
        while let Some((group, pending)) = work.pop() {
            if !seen.insert((group, pending)) {
                continue;
            }
            let mut pending = pending;
            if let Some(threshold) = sites[group] {
                if pending > threshold {
                    pending = 0;
                }
            }
            pending += group_cost(function, analysis, &[], analysis.groups[group]);
            worst = worst.max(pending);
            for pc in group_successors(function, analysis, analysis.groups[group].1) {
                let next = analysis
                    .groups
                    .iter()
                    .position(|&(start, _)| start == pc)
                    .unwrap();
                work.push((next, pending));
            }
        }
        worst
    }

    #[test]
    fn check_sites_cover_every_loop_and_bound_deferred_charges() {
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
        let analysis = Analysis {
            groups: vec![
                (0, 1),
                (1, 2),
                (2, 4),
                (4, 5),
                (5, 6),
                (6, 7),
                (7, 8),
                (8, 9),
            ],
            pure: vec![false, false, true, true, false, true, false, false, false],
            ..Analysis::plain(&function)
        };
        let sites = check_sites(&function, &analysis, &[]);
        // Only the loop head needs a check: the jump at 5 goes backward. The
        // forward catch edge from 4 and straight-line effects never do.
        assert_eq!(
            sites.iter().map(Option::is_some).collect::<Vec<_>>(),
            [false, true, false, false, false, false, false, false]
        );
        // The loop flushes once a full window minus its longest forward run
        // (head..catch..return: 1 + 2 + 1 + 1 + 1 = 6) has accumulated.
        assert_eq!(sites[1], Some(MAX_PENDING - 6));
        assert!(worst_pending(&function, &analysis, &sites) <= MAX_PENDING);
    }

    #[test]
    fn explicit_sites_still_cover_forward_paths_that_skip_markers() {
        let mut operations = vec![effect(0); 600];
        operations[200] = Operation::Poll;
        operations[400] = Operation::Poll;
        operations[180] = Operation::Branch { register: 0, when_false: 201 };
        operations[590] = Operation::Branch { register: 0, when_false: 400 };
        operations.push(Operation::Return { register: 0 });
        let function = function(operations, 1);
        let analysis = Analysis::plain(&function);
        let sites = check_sites(&function, &analysis, &[]);
        assert!(sites[200].is_some() && sites[400].is_some());
        assert!(worst_pending(&function, &analysis, &sites) <= MAX_PENDING);
    }

    #[test]
    fn check_sites_split_long_straight_runs() {
        let operations: Vec<_> = (0..700)
            .map(|_| effect(0))
            .chain([Operation::Return { register: 0 }])
            .collect();
        let function = function(operations, 1);
        let analysis = Analysis::plain(&function);
        let sites = check_sites(&function, &analysis, &[]);
        let count = sites.iter().filter(|site| site.is_some()).count();
        assert!((2..=6).contains(&count), "{count} sites");
        assert!(worst_pending(&function, &analysis, &sites) <= MAX_PENDING);
    }

    #[test]
    fn fast_effects_store_positions_instead_of_ticking() {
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
        assert!(!fast.contains("call i32 @uvm_aot_tick("));
        assert!(fast.contains("%position = call ptr @uvm_aot_enter(ptr %ctx, i32 0, i32 0)"));
        for pc in 1..=3 {
            assert!(fast.contains(&format!("  store i32 {pc}, ptr %position_pc, !alias.scope !2\n")));
        }
        // The record's function is this one from entry on (the runtime gives
        // it back after nested frames), so effects store only the PC.
        assert!(!fast.contains(", ptr %position\n"));
        // Straight-line code needs no checkpoint; the return charges the frame
        // and every failed helper settles deferred charges in `%exit`.
        assert!(!fast.contains("@uvm_aot_checkpoint("));
        assert!(fast.contains("call i32 @uvm_aot_return_counted(ptr %ctx, i32 0, i32 %charged_3)"));
        assert!(fast.contains("exit:\n"));
        assert!(fast.contains("call void @uvm_aot_account(ptr %ctx, i32 %exit_pending)"));
        assert!(!fast.contains("\n  ret i32 %value_"));
        // The strict copy keeps exact per-instruction ticks for budgets.
        let strict = ir
            .split("define internal i32 @uvm_aot_fn_0_strict")
            .nth(1)
            .unwrap()
            .split("define ")
            .next()
            .unwrap();
        for pc in 0..=3 {
            assert!(strict.contains(&format!("%tick_{pc} = call i32 @uvm_aot_tick")));
        }
    }

    #[test]
    fn trap_hints_leave_application_control_flow_and_helpers_unannotated() {
        let p = leaf_program(vec![constant(0), effect(0), Operation::Jump { target: 1 }], 0);
        for ir in [
            crate::emit_llvm(&p, "x86_64-pc-windows-msvc").unwrap(),
            crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap(),
        ] {
            assert!(ir.contains(r#"!3 = !{!"branch_weights", i32 2000, i32 1}"#));
            assert!(ir.contains(r#"!4 = !{!"branch_weights", i32 1, i32 2000}"#));
            assert!(ir.contains("br i1 %ok_checkpoint_"));
            assert!(ir.contains("br i1 %entered, label %enter_ok, label %enter_failed, !prof !3"));
            for line in ir.lines() {
                if line.contains("br i1 %ok_") || line.contains("br i1 %call_ok_") {
                    assert!(line.ends_with(", !prof !3"), "{line}");
                }
                if line.contains("call ") || line.starts_with("declare ") {
                    assert!(!line.contains("noalias") && !line.contains("!alias.scope"), "{line}");
                }
            }
        }
        for ordinary in ["optional_test_12", "mixed_4", "entry_0_absent"] {
            assert_eq!(guard_weights(ordinary, true), "");
        }
    }

    #[test]
    fn fixed_firmware_calls_fast_bodies_directly() {
        let program = leaf_program(
            vec![constant(0), effect(0), Operation::Jump { target: 1 }],
            0,
        );
        let dual = crate::emit_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(dual.contains("@uvm_aot_fast_enabled(ptr %ctx)"));
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(!fixed.contains("uvm_aot_fast_enabled"));
        assert!(!fixed.contains("call i32 @uvm_aot_tick("));
        assert!(!fixed.contains("_strict(ptr %ctx)"));
        assert!(!fixed.contains("_fast(ptr %ctx)"));
        let body = fixed
            .split("define i32 @uvm_aot_fn_0(ptr %ctx) {")
            .nth(1)
            .unwrap();
        // The infinite loop still observes cancellation at its checkpoint.
        assert!(body.contains("@uvm_aot_checkpoint(ptr %ctx, i32 0, i32 1,"));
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

    fn op(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
        Operation::Value { opcode, a, b, c }
    }

    /// Constants: 0 = 1.0, 1 = undefined, 2 = null, 3 = "x", 4 = 2.0, 5 = true.
    pub(super) fn guard_program(operations: Vec<Operation>, registers: usize, arity: usize) -> Program {
        let mut function = function(operations, registers);
        function.arity = arity;
        Program {
            fingerprint: 0,
            abi_version: uvm_runtime::aot::ABI_VERSION,
            constants: vec![
                Constant::Number(1.0),
                Constant::Undefined,
                Constant::Null,
                Constant::String("x".into()),
                Constant::Number(2.0),
                Constant::Bool(true),
            ],
            functions: vec![function],
        }
    }

    #[test]
    fn machine_store_requires_private_slots_and_checks_signed_indices() {
        let mut p = guard_program(vec![
            Operation::Poll, op(3, 3, 2, 0), op(3, 4, 0, 0), op(54, 5, 3, 1 << 16 | 4),
            op(60, 6, 3, 6 | 13 << 8 | 5 << 16), Operation::Branch { register: 6, when_false: 11 },
            op(3, 7, 0, 0), op(3, 8, 2, 0), op(3, 9, 1, 0), op(54, 10, 50, 3 << 16 | 7),
            Operation::Jump { target: 0 }, Operation::Return { register: 2 },
        ], 11, 3);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.verified_tags = vec![None; 11];
        for slot in [1, 9] { f.verified_tags[slot] = Some(9); } // i16
        for slot in [2, 3, 5, 8] { f.verified_tags[slot] = Some(11); } // i32
        f.verified_tags[6] = Some(2);
        let mut a = Analysis::with_kernels(&p, &p.functions[0], &[]).unwrap();
        assert_eq!(a.kinds[1], Kind::Primitive(4));
        let store = |p: &Program, a: &Analysis| seq::Loops::analyze(p, &p.functions[0], a).read(9);
        // Fixed-shape code refines the spill sites before analyzing loops.
        // Without that proof the length receiver still has a pending writeback.
        assert!(store(&p, &a).is_none());
        a.keep_native_locals(&p, &p.functions[0], None, &[]);
        let mut code = String::new();
        let write = store(&p, &a).unwrap();
        write.emit(&mut code);
        write.pin(&mut code);
        assert!(code.contains("icmp ult i32 %byte_index_9, %byte_limit_9"));
        assert!(code.contains("store i16 %write_in_9, ptr %write_ptr_9, align 1"));
        assert!(code.contains("call ptr @uvm_aot_numeric_window(ptr %ctx, i32 7, i32 3,"));
        assert!(code.contains("store i1 %byte_acquired_9, ptr %byte_seen_9"));
        for (pc, changed) in [
            (6, op(3, 7, 1, 0)), // different receiver
            (7, op(3, 8, 2, 1)), // destructive move
            (9, op(54, 10, 51, 3 << 16 | 7)), // signedness mismatch
            (11, Operation::Jump { target: 0 }), // re-enter after leaving
            (11, Operation::Return { register: 10 }), // observed store result
            (11, Operation::Return { register: 8 }), // observed staged index
        ] {
            let mut q = p.clone();
            q.functions[0].blocks[pc].operation = changed;
            assert!(store(&q, &a).is_none(), "{changed:?}");
        }
        a.dirty_at[9].push(1);
        assert!(store(&p, &a).is_none());
    }

    #[test]
    fn scan_window_ends_before_the_surrounding_loop_can_change_the_owner() {
        use Operation::{Branch, Jump, Poll};
        let mut p = guard_program(vec![
            Poll, op(3, 1, 0, 0), Poll,
            Branch { register: 2, when_false: 8 },
            op(3, 3, 1, 0), op(3, 4, 5, 0), op(54, 6, 58, 2 << 16 | 3),
            op(3, 7, 6, 0), Branch { register: 2, when_false: 11 },
            op(3, 5, 8, 0), Jump { target: 2 },
            op(3, 1, 0, 0), Jump { target: 0 }, Operation::Return { register: 5 },
        ], 9, 1);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.verified_tags = vec![None; 9];
        let mut a = Analysis::plain(f);
        for pc in [0, 2, 3, 5, 7, 8, 9, 10, 12] { a.pure[pc] = true; }
        for slot in [4, 5, 8] { a.kinds[slot] = Kind::Primitive(6); }
        a.kinds[6] = Kind::Primitive(1);
        a.dirty_at[6].push(4);
        let plan = |p: &Program| seq::Loops::analyze(p, &p.functions[0], &a);
        let loops = plan(&p);
        let mut code = String::new();
        loops.reset(&mut code, 2);
        assert!(code.is_empty());
        loops.read(6).unwrap().emit(&mut code);
        assert!(code.contains("icmp ult i32 %byte_index_6, %byte_limit_6"));
        assert!(code.contains("load i8, ptr %packed_addr_6, align 1"));
        loops.reset(&mut code, 11);
        assert!(code.contains("store i32 0, ptr %byte_len_6"));
        assert!(code.contains("store i1 false, ptr %byte_seen_6"));
        for (pc, changed) in [
            (1, Jump { target: 5 }),  // another entry after staging
            (3, Branch { register: 2, when_false: 6 }), // bypass receiver
            (8, Branch { register: 6, when_false: 11 }), // read skipped result at join
            (8, Branch { register: 2, when_false: 12 }), // bypass reset
            (9, op(3, 1, 0, 0)), // replace owner before next load
            (9, op(3, 3, 0, 0)), // replace receiver before next load
            (13, Operation::Return { register: 4 }), // observe skipped flush
        ] {
            let mut q = p.clone();
            q.functions[0].blocks[pc].operation = changed;
            assert!(plan(&q).read(6).is_none(), "{changed:?}");
        }
        p.functions[0].releases.push(uvm_runtime::aot::SuspendMask { pc: 7, first: 0, dead: 1 << 3 });
        assert!(plan(&p).read(6).is_none());
    }

    #[test]
    fn machine_windows_require_stable_roots_and_private_operands() {
        let mut p = guard_program(vec![
            Operation::Poll, op(3, 1, 0, 0), op(3, 2, 1, 0),
            op(54, 3, 3, 1 << 16 | 2), op(60, 4, 7, 6 | 13 << 8 | 3 << 16),
            Operation::Branch { register: 4, when_false: 12 },
            op(3, 1, 0, 0), op(3, 5, 1, 0), op(3, 6, 7, 0),
            op(54, 8, 58, 2 << 16 | 5), op(3, 9, 8, 0), Operation::Jump { target: 0 },
            Operation::Return { register: 9 },
        ], 10, 1);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.verified_tags = vec![None; 10];
        let mut a = Analysis::plain(f);
        for pc in [4, 5, 8, 10] { a.pure[pc] = true; }
        for slot in [3, 6, 7] { a.kinds[slot] = Kind::Primitive(6); }
        a.kinds[8] = Kind::Primitive(1);
        a.dirty_at[9].push(6);
        let read = |p: &Program, a: &Analysis| seq::Loops::analyze(p, &p.functions[0], a).read(9);
        let mut code = String::new();
        let load = read(&p, &a).unwrap();
        load.emit(&mut code);
        load.pin(&mut code);
        assert!(code.contains("icmp ult i32 %byte_index_9, %byte_limit_9"));
        assert!(code.contains("load i8, ptr %packed_addr_9, align 1"));
        assert!(code.contains("call ptr @uvm_aot_machine_view_window(ptr %ctx, i32 5, i32 1,"));
        for (pc, changed) in [
            (6, op(3, 1, 2, 0)), // different owner
            (7, op(3, 5, 1, 1)), // destructive MOVE
            (9, op(54, 8, 59, 2 << 16 | 5)), // same width, different tag
            (10, op(3, 0, 8, 0)), // clobber the owner
            (10, op(3, 5, 8, 0)), // clobber the pinned receiver
            (10, Operation::Jump { target: 7 }), // second entry
            (12, Operation::Return { register: 6 }), // stale index visible
            (12, Operation::Return { register: 8 }), // stale managed result
        ] {
            let mut q = p.clone();
            q.functions[0].blocks[pc].operation = changed;
            assert!(read(&q, &a).is_none(), "{changed:?}");
        }
        a.dirty_at[9].push(7);
        assert!(read(&p, &a).is_none());
        a.dirty_at[9].pop();
        p.functions[0].releases.push(uvm_runtime::aot::SuspendMask { pc: 8, first: 0, dead: 1 << 5 });
        assert!(read(&p, &a).is_none());
    }

    #[test]
    fn machine_windows_validate_the_outer_loop_before_reusing_a_nested_read() {
        let mut p = guard_program(vec![
            Operation::Poll, Operation::Branch { register: 1, when_false: 12 },
            op(3, 6, 7, 0), Operation::Poll, Operation::Branch { register: 2, when_false: 10 },
            op(3, 3, 0, 0), op(3, 4, 6, 0), op(54, 5, 58, 2 << 16 | 3),
            op(3, 8, 5, 0), Operation::Jump { target: 3 },
            op(3, 9, 7, 0), Operation::Jump { target: 0 }, Operation::Return { register: 8 },
        ], 10, 1);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.verified_tags = vec![None; 10];
        let mut a = Analysis::plain(f);
        for pc in [1, 2, 4, 6, 8, 10] { a.pure[pc] = true; }
        for slot in [4, 6, 7, 9] { a.kinds[slot] = Kind::Primitive(6); }
        a.kinds[5] = Kind::Primitive(1);
        a.dirty_at[7].push(4);
        let read = |p: &Program| seq::Loops::analyze(p, &p.functions[0], &a).read(7);
        let mut code = String::new();
        read(&p).unwrap().emit(&mut code);
        assert!(code.contains("icmp ult i32 %byte_index_7, %byte_limit_7"));
        for (pc, changed) in [
            (2, op(3, 0, 7, 0)), // owner changed between passes
            (9, Operation::Jump { target: 5 }), // bypass inner header
            (10, op(3, 3, 7, 0)), // pinned slot overwritten after the inner loop
            (10, Operation::Jump { target: 7 }), // side entry
            (12, Operation::Jump { target: 3 }), // re-enter after leaving
        ] {
            let mut q = p.clone();
            q.functions[0].blocks[pc].operation = changed;
            assert!(read(&q).is_none(), "{changed:?}");
        }
        p.functions[0].releases.push(uvm_runtime::aot::SuspendMask { pc: 10, first: 0, dead: 1 << 3 });
        assert!(read(&p).is_none());
    }

    #[test]
    fn machine_byte_offsets_keep_full_bounds_dynamic_order_and_trap_edges() {
        // The trip count is independent of the byte view. A successful
        // first read alone cannot prove any subsequent offset in range.
        let mut p = guard_program(vec![
            Operation::Poll, Operation::Branch { register: 1, when_false: 9 },
            op(3, 2, 0, 0), op(3, 3, 2, 0), op(3, 4, 8, 0), op(3, 5, 9, 0),
            op(54, 6, 76, 3 << 16 | 3), op(3, 7, 6, 0), Operation::Jump { target: 0 },
            Operation::Return { register: 7 },
        ], 10, 1);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.verified_tags = vec![None; 10];
        let mut a = Analysis::plain(f);
        for pc in [1, 4, 5, 7] { a.pure[pc] = true; }
        for slot in [4, 8] { a.kinds[slot] = Kind::Primitive(6); }
        for slot in [1, 5, 9] { a.kinds[slot] = Kind::Bool; }
        a.kinds[6] = Kind::Primitive(9);
        a.dirty_at[6].extend([4, 5]);
        let read = |p: &Program, a: &Analysis| seq::Loops::analyze(p, &p.functions[0], a).read(6);
        let mut code = String::new();
        let load = read(&p, &a).unwrap();
        load.emit(&mut code);
        load.pin(&mut code);
        for part in [
            "icmp ult i32 %byte_index_6, %byte_limit_6",
            "load i32, ptr %offset_addr_6, align 1",
            "call i32 @llvm.bswap.i32", "select i1 %offset_little_6",
            "bitcast i32 %offset_word_6 to float", "store i1 false, ptr %dirty_5",
            "call ptr @uvm_aot_byte_window(ptr %ctx, i32 3,",
            "sub i32 %offset_bytes_6, 3", "select i1 %offset_short_6, i32 0",
        ] { assert!(code.contains(part), "{part}"); }
        for (pc, changed) in [
            (2, op(3, 2, 3, 0)), // receiver overwrite aliases owner
            (5, op(3, 5, 4, 0)), // stale index input
            (6, op(54, 6, 77, 3 << 16 | 3)), // wrong result type
            (7, op(3, 3, 6, 0)), // clobber pinned view
            (9, Operation::Return { register: 5 }), // order register escapes
        ] {
            let mut q = p.clone();
            q.functions[0].blocks[pc].operation = changed;
            assert!(read(&q, &a).is_none(), "{changed:?}");
        }
        let mut fixed = p.clone();
        let offset = fixed.constants.len();
        fixed.constants.push(Constant::Primitive { kind: 6, bits: 3 });
        fixed.functions[0].blocks[4].operation = op(0, 4, offset, 0);
        let mut fast = String::new();
        read(&fixed, &a).unwrap().emit(&mut fast);
        assert!(fast.contains("icmp ult i32 %byte_index_6, %byte_limit_6"));
        fixed.constants[offset] = Constant::Number(3.0);
        assert!(read(&fixed, &a).is_none());
        for (slot, kind) in [(4, Kind::Primitive(5)), (5, Kind::Dynamic)] {
            let original = a.kinds[slot];
            a.kinds[slot] = kind;
            assert!(read(&p, &a).is_none());
            a.kinds[slot] = original;
        }
    }

    #[test]
    fn machine_nested_list_store_requires_private_staging_and_a_stable_owner() {
        // Slot 3 is used before and after the loop, with independent definitions.
        let mut p = guard_program(vec![
            op(3, 3, 0, 0), op(3, 4, 3, 0),
            Operation::Poll, Operation::Branch { register: 1, when_false: 13 },
            Operation::Poll, Operation::Branch { register: 2, when_false: 11 },
            op(3, 3, 4, 0), op(3, 5, 7, 0), op(3, 6, 8, 0), op(82, 3, 5, 6),
            Operation::Jump { target: 4 }, op(3, 7, 8, 0), Operation::Jump { target: 2 },
            op(3, 3, 4, 0), Operation::Return { register: 3 },
        ], 9, 3);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.bindings.primitive_lists = true;
        f.verified_tags = vec![None; 9];
        let mut a = Analysis::plain(f);
        for pc in [3, 5, 7, 8, 11] { a.pure[pc] = true; }
        for r in [5, 6, 7, 8] { a.kinds[r] = Kind::Primitive(6); }
        a.dirty_at[9].extend([5, 6]);
        let store = |p: &Program| seq::Loops::analyze(p, &p.functions[0], &a).read(9);
        let mut code = String::new();
        let write = store(&p).unwrap();
        write.emit(&mut code);
        write.pin(&mut code);
        assert!(code.contains("icmp ult i32 %byte_index_9, %byte_limit_9"));
        assert!(code.contains("ptr %list_addr_9, align 4"));
        assert!(code.contains("call ptr @uvm_aot_lane_list_window(ptr %ctx, i32 3, i32 6,"));
        for (pc, changed) in [
            (11, op(3, 4, 0, 0)), // replace owner between passes
            (11, op(3, 3, 0, 0)), // replace pinned receiver
            (11, Operation::Jump { target: 9 }), // skip operand preparation
            (13, op(3, 0, 4, 0)), // loop's staging slot remains live at return
            (14, Operation::Return { register: 6 }), // stale stored word escapes
        ] {
            let mut q = p.clone();
            q.functions[0].blocks[pc].operation = changed;
            assert!(store(&q).is_none(), "{changed:?}");
        }
    }

    #[test]
    fn machine_nested_list_walk_requires_an_invariant_window_and_fresh_counter() {
        let mut p = guard_program(vec![
            Operation::Poll, Operation::Branch { register: 1, when_false: 16 },
            op(3, 2, 0, 0), op(0, 3, 6, 0), op(0, 4, 7, 0),
            Operation::Poll, op(84, 5, 2, 0), op(60, 6, 3, 6 | 13 << 8 | 5 << 16),
            Operation::Branch { register: 6, when_false: 14 },
            op(81, 7, 2, 3), Operation::ProvenUnwrap, op(60, 3, 3, 6 | 1 << 8 | 4 << 16),
            op(3, 8, 7, 0), Operation::Jump { target: 5 },
            op(3, 8, 4, 0), Operation::Jump { target: 0 }, Operation::Return { register: 1 },
        ], 9, 2);
        p.constants.extend([0, 1].map(|bits| Constant::Primitive { kind: 6, bits }));
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.bindings.primitive_lists = true;
        f.verified_tags = vec![None; 9];
        let mut a = Analysis::plain(f);
        for pc in [1, 3, 4, 7, 8, 11, 12, 14] { a.pure[pc] = true; }
        for r in [3, 4, 5, 7, 8] { a.kinds[r] = Kind::Primitive(6); }
        a.kinds[6] = Kind::Bool;
        a.buffer_reads[9] = true;
        a.read_checks.insert(10, (7, 11));
        a.dirty_at[9].push(3);
        let read = |p: &Program| seq::Loops::analyze(p, &p.functions[0], &a).read(9);
        let mut code = String::new();
        read(&p).unwrap().emit(&mut code);
        assert!(code.contains("icmp ne i32 %byte_limit_9, 0"));
        assert!(code.contains("load i32, ptr %list_addr_9, align 4"));
        for (pc, changed) in [
            (3, op(0, 3, 7, 0)), // nonzero starting index
            (11, op(60, 3, 3, 6 | 1 << 8 | 5 << 16)), // nonunit stride
            (14, op(3, 0, 8, 0)), // replace owner before restaging
            (14, op(3, 5, 8, 0)), // clobber cached length
            (14, Operation::Jump { target: 5 }), // skip counter reset
        ] {
            let mut q = p.clone();
            q.functions[0].blocks[pc].operation = changed;
            assert!(read(&q).is_none(), "{changed:?}");
        }
        p.functions[0].releases.push(uvm_runtime::aot::SuspendMask { pc: 14, first: 0, dead: 1 });
        assert!(read(&p).is_none());
    }

    #[test]
    fn machine_windows_preserve_the_list_type_check_and_f32_bits() {
        let mut p = guard_program(vec![
            Operation::Poll, op(84, 1, 0, 0), op(60, 2, 3, 6 | 13 << 8 | 1 << 16),
            Operation::Branch { register: 2, when_false: 9 }, op(3, 4, 3, 0),
            op(81, 5, 0, 4), Operation::ProvenUnwrap, op(3, 6, 5, 0),
            Operation::Jump { target: 0 }, Operation::Return { register: 6 },
        ], 7, 1);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.bindings.primitive_lists = true;
        f.verified_tags = vec![None; 7];
        let mut a = Analysis::plain(f);
        for pc in [2, 3, 4, 7] { a.pure[pc] = true; }
        for r in [1, 3, 4] { a.kinds[r] = Kind::Primitive(6); }
        a.kinds[5] = Kind::Primitive(9);
        a.buffer_reads[5] = true;
        let read = |a: &Analysis| seq::Loops::analyze(&p, &p.functions[0], a).read(5);
        assert!(read(&a).is_none());
        a.read_checks.insert(6, (5, 11));
        assert!(read(&a).is_none());
        a.read_checks.insert(6, (5, 14));
        let load = read(&a).unwrap();
        let mut code = String::new();
        load.emit(&mut code);
        load.pin(&mut code);
        assert!(code.contains("load float, ptr %list_addr_5, align 4"));
        assert!(code.contains("getelementptr float, ptr %byte_ptr_5"));
        assert!(code.contains("call ptr @uvm_aot_lane_list_window(ptr %ctx, i32 0, i32 9,"));
        p.functions[0].bindings.primitive_lists = false;
        assert!(seq::Loops::analyze(&p, &p.functions[0], &a).read(5).is_none());
    }

    #[test]
    fn machine_operations_widen_checked_packed_reads_to_f64() {
        let mut p = guard_program(vec![
            // Fused reads replace the in-place u8 check with ProvenUnwrap
            // and pass its original tag separately in NumericEvidence.
            op(54, 2, 36, 2 << 16), Operation::ProvenUnwrap,
            op(60, 3, 2, 0), Operation::Return { register: 3 },
        ], 4, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].bindings.machine_numbers = true;
        p.functions[0].verified_tags = vec![None, Some(11), Some(6), Some(1)];
        let evidence = NumericEvidence::default().with_reads(&BTreeMap::from([(1, (2, 6))]));
        let inferred = infer_values(&p, &p.functions[0], Proof::Function, &[], &[None],
            &OptionalReads::new(), evidence);
        assert_eq!(inferred.kinds[2], Kind::Primitive(1));
        assert_eq!(inferred.kinds[3], Kind::Number);
    }

    #[test]
    fn machine_operations_reject_legacy_f64_field_tags() {
        for opcode in [73, 74] {
            let mut p = guard_program(vec![
                op(opcode, 1, 0, (10 << 16) | 3), Operation::Return { register: 1 },
            ], 2, 2);
            p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
            p.functions[0].verified_tags = vec![None, Some(15)];
            p.validate().unwrap();
            p.functions[0].bindings.machine_numbers = true;
            p.functions[0].verified_tags[1] = Some(1);
            assert!(p.validate().unwrap_err().contains("UVM40 f64 field"));
        }
    }

    #[test]
    fn machine_operations_keep_number_operands_at_their_declared_width() {
        let mut p = guard_program(vec![
            constant(0), op(0, 1, 4, 0), op(60, 2, 0, (37 << 8) | (1 << 16)),
            op(60, 3, 2, 1 << 8), Operation::Return { register: 3 },
        ], 4, 0);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].bindings.machine_numbers = true;
        p.functions[0].verified_tags = vec![Some(1); 4];
        let analysis = Analysis::with_kernels(&p, &p.functions[0], &[]).unwrap();
        assert_eq!(analysis.kinds, [Kind::Number; 4]);
        assert!(analysis.pure[..4].iter().all(|&pure| pure));
    }

    #[test]
    fn native_interval_divisor_requires_every_reaching_definition() {
        // numerator / ((flag ? 3 : 5) + 1)
        let mut p = guard_program(vec![
            Operation::Branch { register: 0, when_false: 3 },
            constant(2), Operation::Jump { target: 4 }, op(0, 2, 1, 0), op(0, 3, 2, 0),
            op(60, 4, 2, 5 | (1 << 8) | (3 << 16)),
            op(60, 5, 1, 5 | (4 << 8) | (4 << 16)),
            Operation::Return { register: 5 },
        ], 6, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(10); 6];
        p.functions[0].verified_tags[0] = Some(2);
        p.constants = [3, 5, 1].map(|bits| Constant::Primitive { kind: 5, bits }).to_vec();
        let proven = |p: &Program| nonzero_constants(p, &p.functions[0])[4];
        p.validate().unwrap();
        assert!(proven(&p));
        assert!(kernels(&p)[0].is_some());
        assert!(crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap().contains(" = udiv i32 "));
        for replacement in [op(3, 2, 1, 0), op(3, 2, 4, 0), Operation::Poll] {
            let mut bad = p.clone();
            bad.functions[0].blocks[3].operation = replacement;
            assert!(!proven(&bad));
        }
        let mut bad = p.clone();
        bad.functions[0].blocks[3].catch = Some(CatchTarget { block: 4, register: 2 });
        assert!(!proven(&bad));
        let mut bad = p.clone();
        bad.functions[0].verified_tags[2] = None;
        assert!(!proven(&bad));
        let mut bad = p.clone();
        bad.functions[0].is_async = true;
        assert!(proven(&bad));
        bad.functions[0].suspensions.push(uvm_runtime::aot::SuspendMask { pc: 1, first: 0, dead: 0 });
        assert!(proven(&bad));
        // An awaited value has no known range.
        bad.functions[0].blocks[1].operation = op(42, 2, 1, 0);
        assert!(!proven(&bad));
        let mut bad = p.clone();
        bad.functions[0].is_generator = true;
        assert!(!proven(&bad));
        p.constants[1] = Constant::Primitive { kind: 5, bits: u32::MAX.into() };
        assert!(!proven(&p)); // One path wraps to zero, retain the exception.
        assert!(kernels(&p)[0].is_none());
    }

    fn parameter_kinds(program: &Program) -> Vec<Kind> {
        let function = &program.functions[0];
        infer(program, function, Proof::Function, &[], &[])[..function.arity].to_vec()
    }

    fn fast_body(program: &Program) -> String {
        let ir = crate::emit_llvm(program, "x86_64-pc-windows-msvc").unwrap();
        ir.split("define internal i32 @uvm_aot_fn_0_fast")
            .nth(1)
            .expect("scalar fast body")
            .split("\n}\n")
            .next()
            .unwrap()
            .to_string()
    }

    #[test]
    fn gc_fresh_meets_backedges_branches_resume_catch_and_cursor_fallbacks() {
        let clock = op(49, 0, 0, 0);
        let mut f = function(vec![
            clock, Operation::Poll, Operation::Branch { register: 1, when_false: 5 },
            op(55, 2, 160, 0), Operation::Jump { target: 6 }, clock, clock,
            Operation::Branch { register: 1, when_false: 9 }, Operation::Jump { target: 1 },
            op(55, 2, 214, 1 << 16), clock, op(55, 2, 216, 1 << 16), clock,
            clock, clock, clock, Operation::Return { register: 0 }, clock,
        ], 3);
        f.verified_tags = vec![Some(1), Some(2), None];
        f.blocks[12].catch = Some(CatchTarget { block: 13, register: 2 });
        let mut analysis = Analysis::plain(&f);
        analysis.resumes.push(14);
        let hints = |f: &Function| {
            let polls = polls::Polls::plan(f, &analysis, false, &seq::Loops::default(), &lookup::Dense::default(), &borrows::Borrows::default());
            (0..f.blocks.len()).filter(|&pc| polls.hint(pc) != 0).collect::<Vec<_>>()
        };
        // 6 has both fresh and allocating predecessors. 10 and 12 must
        // account for generic cursor effects. 13/14 can reenter cold.
        assert_eq!(hints(&f), [1, 2, 3, 5, 7, 8, 9, 11, 15, 16]);
        // An allocating backedge invalidates the entire initial pure run.
        f.blocks[7].operation = op(55, 2, 167, 0);
        assert_eq!(hints(&f), [7, 15, 16]);
    }

    #[test]
    fn gc_fresh_clock_hints_are_native_only_and_cannot_enter_as_register_ids() {
        let mut p = guard_program(vec![
            op(49, 0, 0, 0), op(48, 1, 0, 0), op(35, 2, 0, 0),
            op(49, 3, 0, 0), op(5, 4, 3, 0), Operation::Return { register: 4 },
        ], 5, 0);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(1); 5];
        let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert!(ir.contains("%clock_0 = call i32 @uvm_aot_clock_i64(ptr %ctx, i32 2,"));
        assert!(ir.contains("%clock_1 = call i32 @uvm_aot_clock_i64(ptr %ctx, i32 1,"));
        assert!(ir.contains("call i32 @uvm_aot_native_call(ptr %ctx, i32 2,"));
        assert!(ir.contains("%clock_3 = call i32 @uvm_aot_clock_i64(ptr %ctx, i32 2,"));
        p.functions[0].blocks[0].operation = op(49, uvm_runtime::aot::GC_FRESH, 0, 0);
        assert!(crate::emit_fixed_llvm(&p, "xtensa-esp-elf").is_err());
    }

    #[test]
    fn machine_clocks_keep_i64_in_registers_and_the_verified_import_abi() {
        let mut program = guard_program(vec![
            op(48, 0, 0, 0), op(49, 1, 0, 0),
            op(60, 2, 1, 8 | 2 << 8), op(35, 3, 7, 0),
            Operation::Return { register: 2 },
        ], 4, 0);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.bindings.machine_numbers = true;
        f.bindings.clock = Some(7);
        f.verified_tags = vec![Some(13), Some(13), Some(13), Some(1)];
        let ir = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert_eq!(ir.matches("call i32 @uvm_aot_clock_i64(").count(), 3);
        assert!(ir.contains("store i64 %time_0, ptr %r0"));
        assert!(ir.contains("store i64 %time_1, ptr %r1"));
        assert!(ir.contains("sub i64 %left_2, %right_2"));
        assert_eq!(ir.matches("sitofp i64 %time_").count(), 1);
        assert!(ir.contains("sitofp i64 %time_3 to double"));
    }

    #[test]
    fn native_clock_reads_select_only_verified_clock_operations_and_keep_units() {
        let mut program = guard_program(vec![
            op(48, 0, 0, 0), op(48, 1, 0, 0), op(5, 2, 1, 0),
            op(49, 3, 0, 0), op(35, 4, 7, 0), op(5, 5, 4, 3),
            op(4, 6, 2, 5), Operation::Return { register: 6 },
        ], 7, 0);
        let emit = |program: &Program| crate::emit_fixed_llvm(program, "xtensa-esp-elf").unwrap();
        program.functions[0].name = "uvm.clock.microseconds".into();
        let raw = emit(&program);
        assert!(!raw.contains("@uvm_aot_clock_i64("));
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        program.functions[0].verified_tags = vec![Some(1); 7];
        let unbound = emit(&program);
        assert_eq!(unbound.matches("call i32 @uvm_aot_clock_i64(").count(), 3);
        assert!(unbound.contains("call i32 @uvm_aot_native_call("));
        program.functions[0].bindings.clock = Some(7);
        for ir in [emit(&program), fast_body(&program)] {
            assert_eq!(ir.matches("call i32 @uvm_aot_clock_i64(").count(), 4);
            assert_eq!(ir.matches("sitofp i64 %time_").count(), 4);
            assert!(ir.contains("%clock_0 = call i32 @uvm_aot_clock_i64(ptr %ctx, i32 3,"));
            assert!(ir.contains("%clock_1 = call i32 @uvm_aot_clock_i64(ptr %ctx, i32 1,"));
            assert!(ir.contains("%clock_3 = call i32 @uvm_aot_clock_i64(ptr %ctx, i32 0,"));
            assert!(!ir.contains("call i32 @uvm_aot_clock_us("));
            assert!(!ir.contains("call i32 @uvm_aot_wall_time_ms("));
            assert_eq!(ir.matches("fsub double").count(), 2);
            assert!(!ir.contains("call i32 @uvm_aot_native_call("));
            assert!(!ir.contains("call i32 @uvm_aot_get_number("));
        }
        for other in [op(35, 4, 6, 0), op(35, 4, 7, 1 << 16), op(48, 1, 2, 0), op(49, 1, 0, 4)] {
            assert_eq!(program.functions[0].clock_binding(other), None);
        }
    }

    #[test]
    fn string_switch_keeps_verified_ordinal_and_pivots_native() {
        let mut program = guard_program(vec![
            op(0, 1, 6, 0), op(55, 2, 211, 2 << 16), op(0, 3, 7, 0),
            op(60, 4, 2, 1 | (13 << 8) | (3 << 16)),
            Operation::Branch { register: 4, when_false: 6 }, Operation::Return { register: 3 },
            Operation::Return { register: 2 },
        ], 5, 1);
        program.constants.extend([Constant::Primitive { kind: 3, bits: 3 },
            Constant::Primitive { kind: 1, bits: 2 }]);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        program.functions[0].verified_tags = vec![None, Some(8), Some(6), Some(6), Some(2)];
        let emit = |program: &Program| crate::emit_fixed_llvm(program, "xtensa-esp-elf").unwrap();
        let ir = emit(&program);
        assert_eq!(ir.matches("call i32 @uvm_aot_switch_string_scalar(").count(), 1);
        assert!(ir.contains("icmp ult i8"));
        for helper in ["unbox", "value_op", "primitive", "primitive_scalar", "condition"] {
            assert!(!ir.contains(&format!("call i32 @uvm_aot_{helper}(")), "{helper}");
        }
        program.functions[0].verified_tags[2] = None;
        assert!(!emit(&program).contains("call i32 @uvm_aot_switch_string_scalar("));
    }

    #[test]
    fn verified_field_reads_deliver_exact_native_bits_without_a_second_frame_load() {
        for kind in 1usize..=12 {
            let field = kind << 16 | 3; // "x"
            let (tag, operation) = match kind {
                11 => (1, op(4, 2, 1, 1)),
                12 => (2, op(12, 2, 1, 0)),
                _ => (kind as u8 + 5, op(60, 2, 1, kind | 1 << 8 | 1 << 16)),
            };
            let mut program = guard_program(vec![
                op(73, 1, 0, field), operation, op(74, 2, 0, field),
                Operation::Return { register: 2 },
            ], 3, 1);
            program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
            program.functions[0].verified_tags = vec![None, Some(tag), Some(tag)];
            let ir = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
            assert!(ir.contains(&format!("call i32 @uvm_aot_field_get_scalar(ptr %ctx, i32 1, i32 0, i32 {field}, i32 {kind}, ptr %produced_bits)")));
            assert!(ir.contains("call i32 @uvm_aot_field_set("));
            assert!(!ir.contains("call i32 @uvm_aot_try_get_"));
            assert!(!ir.contains("mixed_tag_0"));
            assert!(!ir.contains("call i32 @uvm_aot_primitive("));
            program.abi_version = uvm_runtime::aot::ABI_VERSION;
            program.functions[0].verified_tags.clear();
            let legacy = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
            assert!(legacy.contains("call i32 @uvm_aot_field_get("));
            assert!(!legacy.contains("call i32 @uvm_aot_field_get_scalar("));
        }
    }

    #[test]
    fn borrowed_copies_at_joins_require_both_slots_on_every_edge() {
        let mut p = guard_program(vec![
            Operation::Branch { register: 1, when_false: 4 },
            op(3, 2, 0, 0), op(0, 3, 3, 0),
            Operation::Jump { target: 6 },
            op(3, 2, 0, 0), op(0, 3, 3, 0),
            op(3, 2, 0, 0), op(0, 3, 3, 0),
            Operation::Return { register: 2 },
        ], 4, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(3), Some(2), Some(3), Some(3)];
        let ir = fast_body(&p);
        for (pc, name) in [(1, "move"), (2, "const"), (4, "move"), (5, "const")] {
            assert!(ir.contains(&format!("%value_{pc} = call i32 @uvm_aot_{name}(")), "{ir}");
        }
        for pc in [6, 7] {
            assert!(ir.contains(&format!("%counted_{pc} = add i32 %count_{pc}, 1")));
            assert!(!ir.contains(&format!("%value_{pc} =")));
            assert!(!ir.contains(&format!("%already_{pc} =")));
        }
        let plan = |p: &Program| {
            let f = &p.functions[0];
            refs::Staged::plan(p, f, &Analysis::plain(f))
        };
        for changed in [
            Operation::Poll, // missing owner on this edge
            op(0, 2, 3, 0), // equal tag and different source
            op(3, 2, 0, uvm_runtime::aot::MOVE_LAST_STRING),
        ] {
            let mut other = p.clone();
            other.functions[0].blocks[4].operation = changed;
            let staged = plan(&other);
            assert!(!staged.redundant(6));
            assert!(staged.redundant(7));
        }
        for root in [0, 2] {
            let mut other = p.clone();
            other.functions[0].releases.push(uvm_runtime::aot::SuspendMask { pc: 6, first: 0, dead: 1 << root });
            assert!(!plan(&other).redundant(6));
        }
    }

    #[test]
    fn borrowed_copies_follow_only_successful_calls_with_one_result_identity() {
        use uvm_runtime::aot::{SuspendMask, TYPED_ABI_VERSION};
        let mut p = guard_program(vec![
            op(3, 3, 0, 0), op(3, 4, 0, 0), op(3, 5, 0, 0), op(3, 6, 2, 0),
            Operation::Call { target: 1, destination: 7, arguments: (3 << 16) | 4 },
            op(3, 3, 7, 0),
            Operation::Return { register: 3 },
        ], 8, 3);
        p.abi_version = TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![None, None, Some(2), None, None, None, Some(2), None];
        let mut callee = function(vec![
            op(3, 3, 0, 0),
            Operation::Branch { register: 2, when_false: 3 },
            Operation::Return { register: 3 },
            Operation::Return { register: 1 },
        ], 4);
        callee.arity = 3;
        callee.verified_tags = vec![None, None, Some(2), None];
        p.functions.push(callee);
        let plan = |p: &Program| {
            let f = &p.functions[0];
            refs::Staged::plan(p, f, &Analysis::plain(f))
        };
        let facts = plan(&p);
        assert!(!facts.redundant(4)); // selector, effects and charge still run
        assert!(facts.redundant(5)); // either returned owner agrees with r3
        let mut other = p.clone();
        other.functions[0].blocks[2].operation = op(3, 5, 1, 0);
        assert!(!plan(&other).redundant(5)); // two possible inputs
        let mut other = p.clone();
        other.functions[0].blocks[4].catch = Some(CatchTarget { block: 5, register: 7 });
        assert!(!plan(&other).redundant(5)); // no result on unwind
        let mut other = p.clone();
        other.functions[0].releases.push(SuspendMask { pc: 5, first: 0, dead: 1 << 3 });
        assert!(!plan(&other).redundant(5));
        let mut other = p.clone();
        other.functions[1].blocks[1].catch = Some(CatchTarget { block: 2, register: 3 });
        assert!(!plan(&other).redundant(5)); // a caught error can replace the local
        let mut other = p.clone();
        other.functions[1].blocks[1].operation = op(0, 3, 3, 0);
        assert!(!plan(&other).redundant(5)); // mutable local
        let mut other = p.clone();
        other.functions[1].is_async = true;
        assert!(!plan(&other).redundant(5));
    }

    #[test]
    fn borrowed_copies_keep_consuming_moves_and_relabel_only_live_survivors() {
        use uvm_runtime::aot::{MOVE_LAST_LEAF, MOVE_LAST_STRING, MOVE_OWNED, TYPED_ABI_VERSION};
        for hint in [MOVE_LAST_LEAF, MOVE_LAST_STRING, MOVE_OWNED] {
            let mut p = guard_program(vec![
                op(3, 2, 0, 0), op(3, 3, 0, hint), op(3, 2, 3, 0),
                op(0, 4, 3, 0), op(3, 5, 4, hint), op(0, 5, 3, 0), op(0, 4, 3, 0),
                Operation::Return { register: 2 },
            ], 6, 2);
            p.abi_version = TYPED_ABI_VERSION;
            let tag = (hint == MOVE_LAST_STRING).then_some(3);
            p.functions[0].verified_tags = vec![tag; 6];
            let f = &p.functions[0];
            let facts = refs::Staged::plan(&p, f, &Analysis::plain(f));
            for pc in [0, 1, 3, 4, 6] {
                assert!(!facts.redundant(pc), "hint {hint}, pc {pc}");
            }
            assert!(facts.redundant(2)); // the original r0 may now be empty
            assert!(facts.redundant(5)); // the new owner retains the pool identity
        }
    }

    #[test]
    fn borrowed_copies_relabel_surviving_owners_after_a_root_is_reused() {
        let mut p = guard_program(vec![
            op(3, 2, 0, 0), op(3, 3, 0, 0),
            op(3, 0, 1, 0), // r0 no longer owns the same reference
            op(3, 2, 3, 0), // r2 and r3 still agree
            op(3, 3, 0, 0), // the new r0 must be copied
            Operation::Return { register: 3 },
        ], 4, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![None; 4];
        let f = &p.functions[0];
        let stage = refs::Staged::plan(&p, f, &Analysis::plain(f));
        assert!(stage.redundant(3));
        assert!(!stage.redundant(4));
    }

    #[test]
    fn borrowed_copies_include_loop_entry_and_exceptional_predecessors() {
        let mut p = guard_program(vec![
            op(3, 2, 0, 0),
            Operation::Poll,
            op(3, 2, 0, 0),
            Operation::Call { target: 1, destination: 3, arguments: (1 << 16) | 2 },
            Operation::Branch { register: 1, when_false: 1 },
            op(3, 2, 0, 0),
            Operation::Return { register: 2 },
        ], 4, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![None, Some(2), None, None];
        let plan = |p: &Program| {
            let f = &p.functions[0];
            refs::Staged::plan(p, f, &Analysis::plain(f))
        };
        assert!(plan(&p).redundant(2));
        assert!(plan(&p).redundant(5));
        let mut changed = p.clone();
        changed.functions[0].blocks[0].operation = Operation::Poll;
        assert!(!plan(&changed).redundant(2)); // back edge alone cannot prove the first pass
        changed.functions[0].blocks[3].catch = Some(CatchTarget { block: 5, register: 3 });
        assert!(plan(&changed).redundant(5)); // unrelated catch keeps both slots
        for root in [0, 2] {
            let mut changed = p.clone();
            changed.functions[0].blocks[3].catch = Some(CatchTarget { block: 5, register: root });
            assert!(!plan(&changed).redundant(5));
            changed.functions[0].blocks[3].catch = Some(CatchTarget { block: 1, register: root });
            assert!(!plan(&changed).redundant(2));
            changed.functions[0].blocks[3].catch = None;
            changed.functions[0].blocks[3].operation = op(3, root, 3, 0);
            assert!(!plan(&changed).redundant(2));
            assert!(!plan(&changed).redundant(5));
        }
    }

    #[test]
    fn borrowed_loop_staging_requires_stable_input_and_unchanged_root() {
        let mut p = guard_program(vec![
            Operation::Poll,
            op(3, 2, 0, 0),
            op(0, 3, 3, 0),
            Operation::Call { target: 1, destination: 4, arguments: (2 << 16) | 2 },
            Operation::Branch { register: 1, when_false: 0 },
            Operation::Return { register: 4 },
        ], 5, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(3), Some(2), Some(3), Some(3), Some(3)];
        let mut reader = function(vec![Operation::Return { register: 1 }], 2);
        reader.arity = 2;
        reader.verified_tags = vec![Some(3); 2];
        p.functions.push(reader);
        let fast = fast_body(&p);
        assert!(fast.contains("br i1 %already_1, label %pc_2, label %stage_1"), "{fast}");
        assert!(fast.contains("br i1 %already_2, label %pc_3, label %stage_2"), "{fast}");
        // Overwriting an input, including via a handler, invalidates reuse.
        for register in [0, 2] {
            let mut changed = p.clone();
            changed.functions[0].blocks[3].operation = Operation::Call {
                target: 1, destination: register, arguments: (2 << 16) | 2,
            };
            assert!(!fast_body(&changed).contains("%already_1"));
        }
        p.functions[0].releases.push(uvm_runtime::aot::SuspendMask { pc: 0, first: 0, dead: 1 << 2 });
        let staged = refs::Staged::plan(&p, &p.functions[0], &Analysis::plain(&p.functions[0]));
        let mut code = String::new();
        staged.entry(&mut code);
        assert!(!code.contains("%staged_1"));
    }

    #[test]
    fn borrowed_storage_scan_uses_only_verified_physical_facts() {
        use uvm_runtime::aot::{BORROW_SUFFIX, CALL_STORAGE_PROOF, CALL_STORAGE_SHIFT, FORWARD_PREFIX_SHIFT};
        let mut f = function(vec![Operation::Return { register: 0 }], 32);
        let args = (8 << 16) | 1;
        assert_eq!(f.storage_window(args), args);
        f.verified_tags = vec![Some(1); 32];
        assert_eq!(f.storage_window(32 << 16), (32 << 16) | CALL_STORAGE_PROOF);
        f.verified_tags[1..=8].copy_from_slice(&[
            Some(1), Some(2), Some(3), None, Some(4), Some(5), Some(6), Some(15),
        ]);
        for flags in [0, BORROW_SUFFIX, 3 << FORWARD_PREFIX_SHIFT] {
            assert_eq!(f.storage_window(args | flags), args | flags | CALL_STORAGE_PROOF | (12 << CALL_STORAGE_SHIFT));
        }
        f.verified_tags[9] = None; // ninth argument cannot be represented by the mask
        assert_eq!(f.storage_window((9 << 16) | 1), (9 << 16) | 1);
        f.verified_tags.fill(None);
        assert_eq!(f.storage_window(args), args);
    }

    #[test]
    fn borrowed_selectors_merge_only_live_boolean_shadows() {
        let args = 5 << 16;
        let mut p = guard_program(vec![
            Operation::Call { target: 1, destination: 5, arguments: args },
            Operation::Return { register: 5 },
        ], 6, 5);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(2), Some(2), Some(2), None, None, None];
        let mut reader = function(vec![
            Operation::Branch { register: 0, when_false: 3 },
            op(3, 5, 1, 0),
            Operation::Jump { target: 4 },
            op(3, 5, 2, 0),
            Operation::Branch { register: 5, when_false: 6 },
            Operation::Return { register: 3 },
            Operation::Return { register: 4 },
        ], 6);
        reader.arity = 5;
        reader.verified_tags = vec![Some(2), Some(2), Some(2), None, None, Some(2)];
        p.functions.push(reader);
        let mut analysis = Analysis::plain(&p.functions[0]);
        analysis.kinds[..3].fill(Kind::Bool);
        let emit = |analysis: &Analysis| {
            let mut ir = String::new();
            let live = NativeUses::new(&p.functions[0], &analysis.pure).unwrap();
            aliases::project(&mut ir, &p, &p.functions[0], analysis, 0, 1, 5, args,
                Some(&live), None, &mut 256).unwrap();
            ir
        };
        let ir = emit(&analysis);
        assert!(ir.contains("%alias_0_4_bool5 = phi i1"), "{ir}");
        assert!(ir.contains("br i1 %alias_0_4_bool5"));
        assert!(!ir.contains("@uvm_aot_condition"));
        analysis.suspends = true;
        assert!(emit(&analysis).contains("@uvm_aot_condition"));
        analysis.suspends = false;
        analysis.kinds[2] = Kind::Dynamic;
        let ir = emit(&analysis);
        assert!(ir.contains("@uvm_aot_condition"));
        assert!(!ir.contains("%alias_input_0_2 = load i1"));
    }

    #[test]
    fn borrowed_aliases_merge_live_roots_and_decline_on_unproven_edges() {
        use uvm_runtime::aot::{TYPED_ABI_VERSION, SuspendMask};
        let mut p = guard_program(vec![
            Operation::Call { target: 1, destination: 3, arguments: 3 << 16 },
            Operation::Return { register: 3 },
        ], 4, 3);
        p.abi_version = TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(2), None, Some(3), None];
        let mut reader = function(vec![
            Operation::Branch { register: 0, when_false: 3 },
            op(3, 3, 1, 0),
            Operation::Jump { target: 4 },
            op(3, 3, 2, 0),
            Operation::Return { register: 3 },
        ], 4);
        reader.arity = 3;
        reader.verified_tags = vec![Some(2), None, Some(3), None];
        p.functions.push(reader);
        let fast = fast_body(&p);
        assert!(fast.contains("%alias_0_4_r3 = phi i32 [ 1, %alias_0_2 ], [ 2, %alias_0_3 ]"), "{fast}");
        assert!(fast.contains("%alias_0_4_work = phi i32"));
        assert!(fast.contains("i32 %alias_quota_0)"));
        // Exactly one arm copies an operand, even when both may charge.
        let scratch = 1usize << uvm_runtime::aot::FORWARD_SCRATCH_SHIFT;
        assert!(fast.contains(&format!("%alias_quota_0 = or i32 %alias_selected_0, {scratch}\n")));
        let mut sentinels = p.clone();
        sentinels.functions[0].verified_tags[1..3].copy_from_slice(&[Some(4), Some(5)]);
        sentinels.functions[1].verified_tags[1..3].copy_from_slice(&[Some(4), Some(5)]);
        let cheap = fast_body(&sentinels);
        assert!(cheap.contains("call i32 @uvm_aot_forward_ref("));
        assert!(!cheap.contains("%alias_quota_") && !cheap.contains("ref_cold_0:"));
        sentinels.functions[0].verified_tags[2] = None;
        assert!(fast_body(&sentinels).contains("%alias_quota_0"));
        assert!(fast.contains("ref_cold_0:"));
        assert!(fast.contains("call i32 @uvm_aot_prepare_call("));
        let decline = |p: &Program| {
            let mut ir = String::new();
            let mut budget = 256;
            let result = aliases::project(&mut ir, p, &p.functions[0], &Analysis::plain(&p.functions[0]),
                0, 1, 3, 3 << 16, None, None, &mut budget);
            assert!(result.is_none() && ir.is_empty());
            assert_eq!(budget, 256);
        };
        let mut unproven = p.clone();
        unproven.functions[0].verified_tags[0] = None;
        decline(&unproven);
        let mut changed = p.clone();
        changed.functions[1].blocks[3].operation = Operation::Jump { target: 4 };
        decline(&changed); // missing operand on one incoming edge
        for op in [Operation::Jump { target: 0 }, Operation::Throw { register: 2 }] {
            let mut mixed = p.clone();
            mixed.functions[1].blocks[3].operation = op;
            let fast = fast_body(&mixed);
            assert!(fast.contains("alias_0_3:\n  br label %ref_cold_0"));
            assert!(fast.contains("call i32 @uvm_aot_forward_ref("));
            assert!(fast.contains("call i32 @uvm_aot_prepare_call("));
        }
        p.functions[1].releases.push(SuspendMask { pc: 3, first: 0, dead: 1 << 2 });
        decline(&p);
    }

    #[test]
    fn borrowed_terminal_wrappers_remap_aliases_and_preserve_real_retries() {
        let mut p = guard_program(vec![
            op(3, 2, 1, 0), op(3, 3, 0, 0),
            op(3, 4, 2, 0), op(3, 5, 3, 0),
            Operation::Call { target: 1, destination: 6, arguments: (2 << 16) | 4 },
            Operation::Return { register: 6 },
        ], 7, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(3); 7];
        let mut target = function(vec![Operation::Return { register: 0 }], 2);
        target.arity = 2;
        target.verified_tags = vec![Some(3); 2];
        p.functions.push(target);
        let window = (5usize << uvm_runtime::aot::FORWARD_PREFIX_SHIFT) | (2 << 16);
        let fast = fast_body(&p);
        assert!(fast.contains("%terminal_owner = and i32 1, 255"));
        assert!(fast.contains(&format!("%terminal_status = call i32 @uvm_aot_forward_ref(ptr %ctx, i32 1, i32 %terminal_owner, i32 {window}, i32 1)")), "{fast}");
        assert!(fast.contains("terminal_done:\n  store i32 5, ptr %pending"));
        assert!(fast.contains("call i32 @uvm_aot_return_counted(ptr %ctx, i32 %terminal_owner, i32 6)"));
        assert!(fast.contains("ref_cold_0:\n  ; silicts-pc 0\n  store i32 0, ptr %position_pc, !alias.scope !2"));
        assert!(fast.contains("call i32 @uvm_aot_move("));
        p.functions[0].blocks[5].operation = Operation::Return { register: 2 };
        assert!(!fast_body(&p).contains("%terminal_status"));
    }

    #[test]
    fn borrowed_named_result_charges_only_successful_tail_copies() {
        let mut p = guard_program(vec![
            op(3, 2, 1, 0), op(3, 3, 0, 0),
            Operation::Call { target: 1, destination: 4, arguments: (2 << 16) | 2 },
            op(3, 5, 4, 0), op(3, 6, 5, 0),
            Operation::Return { register: 6 },
        ], 7, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.verified_tags = vec![Some(3); 7];
        let mut target = function(vec![Operation::Return { register: 0 }], 2);
        target.arity = 2;
        target.verified_tags = vec![Some(3); 2];
        p.functions.push(target);
        let window = (5usize << uvm_runtime::aot::FORWARD_PREFIX_SHIFT) | (2 << 16);
        let fast = fast_body(&p);
        assert!(fast.contains("%terminal_owner = and i32 1, 255"));
        assert!(fast.contains(&format!("%terminal_status = call i32 @uvm_aot_forward_ref(ptr %ctx, i32 1, i32 %terminal_owner, i32 {window}, i32 1)")), "{fast}");
        assert!(fast.contains("terminal_done:\n  store i32 3, ptr %pending"));
        assert!(fast.contains("br i1 %ok_terminal_status, label %terminal_join, label %fail_terminal_status"));
        assert!(fast.contains("terminal_join:\n  store i32 5, ptr %position_pc, !alias.scope !2\n  %joined_return = call i32 @uvm_aot_return_counted(ptr %ctx, i32 %terminal_owner, i32 6)"));
        for other in [op(3, 6, 2, 0), op(3, 0, 5, 0), Operation::Poll] {
            p.functions[0].blocks[4].operation = other;
            assert!(!fast_body(&p).contains("%terminal_status"));
        }
    }

    #[test]
    fn borrowed_entry_retries_a_wider_physical_scan_before_charging_any_calls() {
        use uvm_runtime::aot::{FORWARD_PREFIX_SHIFT, TYPED_ABI_VERSION};
        let mut p = guard_program(vec![
            call(1, 2, 0, 1),
            op(84, 3, 2, 0),
            Operation::Return { register: 3 },
        ], 4, 2);
        p.abi_version = TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(3), Some(3), Some(3), Some(1)];
        let mut target = function(vec![Operation::Return { register: 0 }], 2);
        target.arity = 1;
        target.verified_tags = vec![Some(3), None];
        p.functions.push(target);
        // The second input may carry string bytes even though the real
        // call never receives it. A wider scan is only an upper bound.
        let ir = fast_body(&p);
        let window = (1usize << FORWARD_PREFIX_SHIFT) | (2 << 16);
        assert!(ir.contains(&format!("i32 %terminal_owner, i32 {window}, i32 0)")), "{ir}");
        assert!(ir.contains("br i1 %terminal_retry, label %terminal_cold, label %terminal_done"));
        assert!(ir.contains("terminal_done:\n  store i32 1, ptr %pending"));
        assert!(ir.contains("terminal_cold:\n  ; silicts-pc 0"));
    }

    #[test]
    fn borrowed_chain_commits_only_a_complete_plan_and_bounds_the_largest_scratch() {
        use uvm_runtime::aot::{FORWARD_CHAIN, FORWARD_PREFIX_SHIFT, TYPED_ABI_VERSION};
        let mut p = guard_program(vec![
            call(1, 2, 0, 2),
            op(3, 3, 2, 0),
            op(3, 4, 1, 0),
            call(1, 2, 3, 2),
            Operation::Return { register: 2 },
        ], 5, 2);
        p.abi_version = TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(3); 5];
        let mut target = function(vec![op(3, 2, 0, 0), Operation::Return { register: 2 }], 3);
        target.arity = 2;
        target.verified_tags = vec![Some(3); 3];
        p.functions.push(target);
        let emit = |p: &Program, budget: &mut usize| {
            let f = &p.functions[0];
            let mut ir = String::new();
            let _ = aliases::terminal(&mut ir, p, f, &Analysis::plain(f), &[None; 5], None, budget);
            ir
        };
        let mut remaining = 4;
        let ir = emit(&p, &mut remaining);
        assert_eq!(remaining, 0);
        // At the second call three prior logical values may still be
        // live, plus two arguments and one callee copy. Reserve once.
        let roots = FORWARD_CHAIN | (2 << 16);
        let first = roots | (5 << FORWARD_PREFIX_SHIFT);
        assert!(ir.contains(&format!("i32 %terminal_owner, i32 {first},")), "{ir}");
        assert!(ir.contains(&format!("i32 %terminal_owner_1, i32 {roots},")));
        assert!(ir.contains("store i32 4, ptr %pending"));
        assert!(ir.contains("%terminal_owner_1, i32 5)"));
        assert_eq!(ir.matches("%terminal_retry =").count(), 1);
        let mut remaining = 3;
        assert!(emit(&p, &mut remaining).is_empty());
        assert_eq!(remaining, 3);
        p.functions[0].blocks[2].operation = Operation::Poll;
        assert!(emit(&p, &mut 256).is_empty());
    }

    #[test]
    fn borrowed_length_retries_cold_selectors_before_entering_either_frame() {
        let mut p = guard_program(vec![call(1, 4, 1, 3), Operation::Return { register: 4 }], 5, 4);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![None, Some(2), Some(3), Some(3), None];
        let mut wrapper = function(vec![
            call(2, 3, 0, 3), op(84, 4, 3, 0), Operation::Return { register: 4 },
        ], 5);
        wrapper.arity = 3;
        wrapper.verified_tags = vec![Some(2), Some(3), Some(3), Some(3), None];
        let mut selector = function(vec![
            Operation::Branch { register: 0, when_false: 2 },
            Operation::Return { register: 1 },
            Operation::Return { register: 2 },
        ], 3);
        selector.arity = 3;
        selector.verified_tags = vec![Some(2), Some(3), Some(3)];
        p.functions.extend([wrapper, selector]);
        let emit = |p: &Program, budget: &mut usize| {
            let f = &p.functions[0];
            let mut ir = String::new();
            let _ = aliases::read_call(&mut ir, p, f, &Analysis::plain(f), 0, 1, 4,
                (3 << 16) | 1, None, budget, "pc_1");
            ir
        };
        let mut budget = 6;
        let fast = emit(&p, &mut budget);
        assert_eq!(budget, 0);
        assert!(fast.contains("call i32 @uvm_aot_try_length_call("));
        assert!(fast.contains("%alias_0_0_arg = add i32 %alias_0_0_offset, 1"));
        let mut budget = 5;
        assert!(emit(&p, &mut budget).is_empty());
        assert_eq!(budget, 5);
        for (target, pc, changed) in [
            (1, 1, op(84, 4, 3, 2)), // mutates the sequence
            (1, 2, Operation::Return { register: 3 }), // returns an owner
            (2, 0, Operation::Throw { register: 2 }), // effect before any pure arm
        ] {
            let mut other = p.clone();
            other.functions[target].blocks[pc].operation = changed;
            let mut budget = 256;
            assert!(emit(&other, &mut budget).is_empty());
            assert_eq!(budget, 256);
        }
        let selector = &mut p.functions[2];
        selector.blocks[2].operation = Operation::Throw { register: 2 };
        selector.blocks[2].catch = Some(crate::ir::CatchTarget { block: 3, register: 2 });
        selector.handlers.push(uvm_runtime::aot::Handler { start: 2, end: 3, catch_pc: 3, register: 2 });
        selector.blocks.push(crate::ir::Block {
            pc: 3, operation: Operation::Return { register: 2 }, catch: None,
        });
        let ir = emit(&p, &mut 256);
        assert!(ir.contains("alias_0_2:\n  br label %length_slow_0"), "{ir}");
        assert!(!ir.contains("alias_0_3:"));
        assert!(ir.contains("call i32 @uvm_aot_try_length_call("));
        assert!(ir.ends_with("length_slow_0:\n"));
        p.functions[0].verified_tags[1] = None;
        assert!(emit(&p, &mut 256).is_empty());
    }

    #[test]
    fn borrowed_read_requires_live_inputs_on_both_edges_and_an_unchanged_quota() {
        let mut p = guard_program(vec![
            op(3, 3, 1, 0), op(3, 4, 2, 0),
            Operation::Call { target: 1, destination: 5, arguments: (2 << 16) | 3 },
            op(3, 6, 1, 0),
            Operation::Branch { register: 0, when_false: 6 },
            op(3, 6, 5, 0),
            op(84, 7, 6, 0),
            Operation::Return { register: 7 },
        ], 8, 3);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(3); 8];
        p.functions[0].verified_tags[0] = Some(2);
        p.functions[0].verified_tags[7] = Some(1);
        let mut target = function(vec![Operation::Return { register: 1 }], 2);
        target.arity = 2;
        target.verified_tags = vec![Some(3); 2];
        p.functions.push(target);
        let emit = |p: &Program| {
            let f = &p.functions[0];
            let mut ir = String::new();
            let mut facts = Analysis::plain(f);
            facts.kinds[0] = Kind::Bool;
            let mut budget = 256;
            let _ = aliases::terminal(&mut ir, p, f, &facts, &[None; 8], None, &mut budget);
            ir
        };
        let fast = emit(&p);
        let window = (5usize << uvm_runtime::aot::FORWARD_PREFIX_SHIFT) | (2 << 16) | 1;
        assert!(fast.contains(&format!("i32 %terminal_owner, i32 {window}, i32 %terminal_operand")), "{fast}");
        assert!(fast.contains("%terminal_operand = sub i32 2, 1"));
        assert!(fast.contains("%joined_cost = select i1 %joined_flag, i32 7, i32 6"));
        assert!(fast.contains("store i32 6, ptr %position_pc, !alias.scope !2"));
        assert!(fast.contains("store i32 %joined_cost, ptr %pending\n  %joined_read"));
        assert!(fast.contains("%joined_total = add i32 %joined_cost, 1"));
        for (pc, changed) in [
            (3, op(3, 4, 1, 0)), // no owner for slot 6 on the short arm
            (5, Operation::Throw { register: 5 }),
            (5, Operation::Jump { target: 4 }),
            (5, Operation::Poll),
            (6, op(84, 7, 6, 2)), // length write, not a read
            (6, op(81, 7, 6, 0)), // may return a string
        ] {
            let mut other = p.clone();
            other.functions[0].blocks[pc].operation = changed;
            assert!(emit(&other).is_empty(), "{changed:?}");
        }
        p.functions[0].releases.push(uvm_runtime::aot::SuspendMask { pc: 5, first: 0, dead: 1 << 6 });
        assert!(emit(&p).is_empty());
    }

    #[test]
    fn borrowed_argument_chain_invalidates_only_when_a_copy_runs() {
        let mut p = guard_program(vec![
            Operation::Poll,
            op(3, 2, 0, 0),
            op(3, 3, 2, 0),
            Operation::Branch { register: 1, when_false: 0 },
            Operation::Return { register: 3 },
        ], 4, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![None, Some(2), None, None];
        let f = &p.functions[0];
        let stage = refs::Staged::plan(&p, f, &Analysis::plain(f));
        let mut code = String::new();
        stage.invalidate(&mut code, 1, 2);
        assert!(code.is_empty());
        stage.skip_repeat(&mut code, 1, "pc_2", false);
        assert!(code.contains("label %pc_2, label %stage_1"));
        assert!(code.ends_with("store i1 false, ptr %staged_2\n"));
        stage.skip_repeat(&mut code, 2, "pc_3", false);
        assert!(code.contains("label %pc_3, label %stage_2"));
        code.clear();
        stage.skip_repeat(&mut code, 1, "pc_2", true);
        assert_eq!(code, "  store i1 false, ptr %staged_2\n");
    }

    #[test]
    fn borrowed_mutator_result_preserves_only_the_actual_receiver() {
        for (selector, count) in [(162, 3), (168, 2)] {
            let mut p = guard_program(vec![
                op(3, 2, 0, 0),
                Operation::Poll,
                op(3, 2, 0, 0),
                op(3, 3, 2, 0),
                op(55, 2, selector, (count << 16) | 3),
                Operation::Branch { register: 1, when_false: 1 },
                Operation::Return { register: 2 },
            ], 9, 2);
            p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
            p.functions[0].verified_tags = vec![None; 9];
            let plan = |p: &Program| {
                let f = &p.functions[0];
                refs::Staged::plan(p, f, &Analysis::plain(f))
            };
            let stage = plan(&p);
            assert!(stage.redundant(2));
            assert!(!stage.redundant(3));
            let mut code = String::new();
            stage.skip_repeat(&mut code, 3, "pc_4", false);
            assert!(code.contains("label %pc_4, label %stage_3"));

            // A shared result slot (e.g. after Set construction) differs
            // on entry. Keep both first copies, then reuse both owners.
            p.functions[0].blocks[0].operation = op(3, 2, 8, 0);
            let shared = plan(&p);
            let slot = 2 | uvm_runtime::aot::GC_FRESH;
            assert_eq!(shared.insertion_slot(4, slot), slot | uvm_runtime::aot::SAME_RECEIVER);
            assert!(!shared.redundant(2));
            code.clear();
            shared.skip_repeat(&mut code, 2, "pc_3", false);
            shared.skip_repeat(&mut code, 3, "pc_4", false);
            assert!(code.contains("label %pc_3, label %stage_2"));
            assert!(code.contains("label %pc_4, label %stage_3"));
            p.functions[0].blocks[0].operation = op(3, 2, 0, 0);

            // A separate mutation receiver must kill both copy facts.
            p.functions[0].blocks[4].operation = op(55, 2, selector, (count << 16) | 6);
            let other = plan(&p);
            assert_eq!(other.insertion_slot(4, slot), slot);
            assert!(!other.redundant(2));
            code.clear();
            other.skip_repeat(&mut code, 3, "pc_4", false);
            assert!(code.is_empty());
        }
    }

    #[test]
    fn borrowed_loop_reuses_only_while_both_owners_survive() {
        let mut p = guard_program(vec![
            Operation::Poll,
            op(3, 2, 0, 0),
            Operation::Branch { register: 1, when_false: 0 },
            op(3, 0, 3, 0),
            Operation::Jump { target: 0 },
        ], 4, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![None, Some(2), None, None];
        let check = |p: &Program| {
            let f = &p.functions[0];
            let stage = refs::Staged::plan(p, f, &Analysis::plain(f));
            let mut code = String::new();
            stage.invalidate(&mut code, 0, 3);
            assert!(code.is_empty());
            stage.invalidate(&mut code, 3, 4);
            assert!(code.contains("store i1 false, ptr %staged_1"));
        };
        check(&p);
        p.functions[0].blocks[3].operation = Operation::Poll;
        p.functions[0].blocks[2].catch = Some(CatchTarget { block: 3, register: 0 });
        check(&p);
        p.functions[0].blocks[2].catch = None;
        p.functions[0].releases.push(uvm_runtime::aot::SuspendMask { pc: 3, first: 0, dead: 1 << 2 });
        check(&p);
    }

    #[test]
    fn borrowed_reference_projection_retains_strict_budget_and_real_effects() {
        let mut p = guard_program(vec![
            Operation::Call { target: 1, destination: 2, arguments: 2 << 16 },
            Operation::Return { register: 2 },
        ], 3, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].verified_tags = vec![Some(3); 3];
        let mut reader = function(vec![Operation::Return { register: 1 }], 2);
        reader.arity = 2;
        reader.verified_tags = vec![Some(3); 2];
        p.functions.push(reader);
        let fast = fast_body(&p);
        assert!(fast.contains("call i32 @uvm_aot_forward_ref(ptr %ctx, i32 1, i32 2, i32 131072, i32 1)"), "{fast}");
        assert!(!fast.contains("call i32 @uvm_aot_prepare_call("));
        let dual = crate::emit_llvm(&p, "x86_64-pc-windows-msvc").unwrap();
        assert!(dual.contains("call i32 @uvm_aot_prepare_call("));
        p.functions[1].is_async = true;
        assert_eq!(p.reference_result(&p.functions[0], 1, 2 << 16), None);
        p.functions[1].is_async = false;
        p.functions[1].blocks[0].operation = Operation::Throw { register: 1 };
        assert!(!fast_body(&p).contains("call i32 @uvm_aot_forward_ref("));
    }

    #[test]
    fn a_borrowed_call_suffix_survives_both_return_and_unwind() {
        use uvm_runtime::aot::{BORROW_SUFFIX, MOVE_OWNED, SuspendMask, TYPED_ABI_VERSION};
        let args = (1 << 16) | 1;
        let mut program = guard_program(vec![Operation::Return { register: 0 }], 2, 0);
        program.abi_version = TYPED_ABI_VERSION;
        program.functions[0].verified_tags = vec![None; 2];
        let mut reader = function(vec![op(3, 1, 0, 0), Operation::Return { register: 1 }], 2);
        reader.arity = 1;
        reader.verified_tags = vec![None; 2];
        program.functions.push(reader.clone());
        let check = |p: &Program| p.call_window(&p.functions[0], 1, args);
        assert_eq!(check(&program), args | BORROW_SUFFIX);
        assert_eq!(program.call_window(&program.functions[0], 1, 1 << 16), (1 << 16) | BORROW_SUFFIX);
        program.functions[0].verified_tags[0] = Some(1);
        assert_eq!(program.call_window(&program.functions[0], 1, 1 << 16), 1 << 16);
        for op in [op(3, 1, 0, uvm_runtime::aot::MOVE_LAST_LEAF), Operation::Return { register: 0 }] {
            program.functions[1].blocks[0].operation = op;
            assert_eq!(check(&program), args | BORROW_SUFFIX);
        }
        for op in [op(3, 1, 0, MOVE_OWNED), op(0, 0, 1, 0)] {
            program.functions[1].blocks[0].operation = op;
            assert_eq!(check(&program), args);
        }
        program.functions[1] = reader.clone();
        program.functions[1].blocks[0].catch = Some(crate::ir::CatchTarget { register: 0, block: 1 });
        assert_eq!(check(&program), args);
        program.functions[1] = reader;
        program.functions[1].releases.push(SuspendMask { pc: 1, first: 0, dead: 1 });
        assert_eq!(check(&program), args);
    }

    #[test]
    fn verified_forwarding_calls_use_the_direct_native_scalar_body() {
        let mut program = guard_program(
            vec![
                constant(0),
                Operation::Call { target: 1, destination: 1, arguments: 1 << 16 },
                Operation::Return { register: 1 },
            ], 2, 0,
        );
        let mut forward = function(vec![Operation::Poll, Operation::Return { register: 0 }], 1);
        forward.arity = 1;
        program.functions.push(forward);
        // The source does not constrain an identity function's argument.
        assert!(kernels(&program)[1].is_none());
        for (tag, kind, value) in [
            (1, Kind::Number, Constant::Number(5.0)),
            (2, Kind::Bool, Constant::Bool(false)),
            (6, Kind::Primitive(1), Constant::Primitive { kind: 1, bits: 8 }),
            (15, Kind::Primitive(10), Constant::Primitive { kind: 10, bits: 0 }),
        ] {
            program.functions[1].verified_tags = vec![Some(tag)];
            program.constants[0] = value;
            let proof = kernels(&program);
            let callee = proof[1].as_ref().unwrap();
            assert_eq!(callee.parameters, [kind]);
            assert_eq!(callee.result, kind);
            assert_eq!(callee.instructions, 2);
            let body = fast_body(&program);
            assert!(body.contains(&format!("call {} @uvm_aot_scalar_kernel_1(", kind.llvm())), "{body}");
            assert!(!body.contains("@uvm_aot_prepare_call"));
            assert!(body.contains("add i32 %old_count_1, 3"));
        }
    }

    #[test]
    fn fixed_leaf_depth_trap_settles_charges_without_strict_replay() {
        let call = Operation::Call { target: 1, destination: 1, arguments: 1 << 16 };
        let mut program = guard_program(vec![constant(0), call, Operation::Return { register: 1 }], 2, 0);
        let mut leaf = function(vec![op(13, 1, 0, 0), Operation::Return { register: 1 }], 2);
        leaf.arity = 1;
        program.functions.push(leaf);
        let emit = |program: &Program| crate::emit_fixed_llvm(program, "xtensa-esp-elf").unwrap();
        // Legacy/raw and budgeted bodies keep their original continuation.
        assert!(emit(&program).contains("call i32 @uvm_aot_fn_0_strict("));
        program.functions[0].verified_tags = vec![Some(1), Some(1)];
        assert!(fast_body(&program).contains("call i32 @uvm_aot_fn_0_strict("));
        let fixed = emit(&program);
        assert!(fixed.contains("call void @uvm_aot_account(ptr %ctx, i32 %depth_pending_1)"));
        assert!(fixed.contains("call i32 @uvm_aot_call_depth_trap(ptr %ctx, i32 0, i32 1)"));
        assert!(!fixed.contains("@uvm_aot_fn_0_strict("));
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        program.functions[1].verified_tags = vec![Some(1), Some(1)];
        program.functions[0].bindings.depth_bound = Some(uvm_runtime::MAX_CALL_DEPTH - 1);
        let proven = emit(&program);
        assert!(!proven.contains("call i32 @uvm_aot_call_depth("));
        assert!(!proven.contains("call i32 @uvm_aot_call_depth_trap("));
        assert!(proven.contains("@uvm_aot_scalar_kernel_1("));
        program.functions[0].bindings.depth_bound = Some(uvm_runtime::MAX_CALL_DEPTH);
        assert!(emit(&program).contains("call i32 @uvm_aot_call_depth("));
        program.abi_version = uvm_runtime::aot::ABI_VERSION;
        // A nested failure can instead originate at a call inside the callee.
        let mut middle = function(vec![call, Operation::Return { register: 1 }], 2);
        middle.arity = 1;
        program.functions.push(middle);
        program.functions[0].blocks[1].operation =
            Operation::Call { target: 2, destination: 1, arguments: 1 << 16 };
        assert!(emit(&program).contains("call i32 @uvm_aot_fn_0_strict("));
        // The typed path prepares an ordinary frame, which can trap. It stores
        // its own PC after the checkpoint, whose helper a poll may skip.
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        program.functions[2].verified_tags = vec![Some(1), Some(1)];
        let typed = emit(&program);
        let limit = typed.split("\nkernel_depth_1:").nth(1).unwrap()
            .split("@uvm_aot_prepare_call(").next().unwrap();
        let position = limit.find("  store i32 1, ptr %position_pc, !alias.scope !2\n").unwrap();
        assert!(limit.find("after_checkpoint_depth_1:").unwrap() < position);
        assert!(limit.find("call i32 @uvm_aot_set_").is_none_or(|flush| position < flush));
    }

    #[test]
    fn saved_owners_must_survive_the_await_result_and_rejection_edges() {
        let mut p = guard_program(vec![
            op(3, 2, 0, 0), op(42, 3, 1, 0), op(3, 2, 0, 0),
            Operation::Return { register: 2 },
            op(3, 2, 0, 0), Operation::Return { register: 2 },
        ], 5, 2);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.is_async = true;
        f.verified_tags = vec![None; 5];
        f.blocks[1].catch = Some(CatchTarget { block: 4, register: 4 });
        f.suspensions.push(uvm_runtime::aot::SuspendMask { pc: 1, first: 0, dead: 0b11010 });
        let check = |p: &Program, normal: bool, handler: bool| {
            let f = &p.functions[0];
            let plan = refs::Staged::plan(p, f, &Analysis::plain(f));
            assert!(!plan.redundant(0));
            assert_eq!(plan.redundant(2), normal);
            assert_eq!(plan.redundant(4), handler);
        };
        check(&p, true, true);
        let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert!(ir.contains("%value_0 = call i32 @uvm_aot_move("));
        assert!(!ir.contains("%value_2 = call i32 @uvm_aot_move("));
        assert!(!ir.contains("%value_4 = call i32 @uvm_aot_move("));
        for slot in [0, 2] {
            let mut other = p.clone();
            other.functions[0].suspensions[0].dead |= 1 << slot;
            check(&other, false, false);
            other.functions[0].suspensions.clear();
            other.functions[0].blocks[1].catch = Some(CatchTarget { block: 4, register: slot });
            check(&other, true, false);
            other.functions[0].blocks[1].operation = op(42, slot, 1, 0);
            check(&other, false, false);
        }
    }

    #[test]
    fn saved_owners_respect_generator_send_kind_and_cross_word_drops() {
        let mut p = guard_program(vec![
            op(62, 0, 0, 0), op(3, 33, 0, 0), op(63, 1, 0, 2),
            op(3, 33, 0, 0), Operation::Return { register: 33 },
        ], 34, 1);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].is_generator = true;
        p.functions[0].verified_tags = vec![None; 34];
        let copies = |p: &Program| {
            let f = &p.functions[0];
            let plan = refs::Staged::plan(p, f, &Analysis::plain(f));
            assert!(!plan.redundant(1));
            plan.redundant(3)
        };
        assert!(copies(&p));
        for op in [op(63, 1, 0, 33), op(63, 33, 0, 2), op(63, 1, 0, 0)] {
            let mut other = p.clone();
            other.functions[0].blocks[2].operation = op;
            assert!(!copies(&other));
        }
        p.functions[0].suspensions.push(uvm_runtime::aot::SuspendMask { pc: 2, first: 32, dead: 2 });
        assert!(!copies(&p));
    }

    #[test]
    fn await_flush_keeps_the_operand_and_values_live_on_either_edge() {
        let mut program = guard_program(vec![
            constant(0), constant(1), constant(2), constant(3), op(42, 4, 0, 0),
            Operation::Return { register: 1 }, Operation::Return { register: 2 },
        ], 5, 0);
        let function = &mut program.functions[0];
        function.is_async = true;
        function.blocks[4].catch = Some(CatchTarget { block: 6, register: 4 });
        function.verified_tags = vec![Some(1), Some(1), Some(1), Some(1), None];
        let full = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        // Nothing reads r3, with or without a mask that says so.
        assert!(!full.contains("%flushed_status_4_3"));
        program.functions[0].suspensions.push(uvm_runtime::aot::SuspendMask {
            pc: 4, first: 0, dead: 0b11001,
        });
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        for reg in [0, 1, 2] {
            assert!(fixed.contains(&format!("%flushed_status_4_{reg}")), "missing r{reg}");
        }
        assert!(!fixed.contains("%flushed_status_4_3"));
    }

    #[test]
    fn a_writeback_waits_for_its_reader_or_an_await_with_a_mask() {
        let mut program = guard_program(vec![
            constant(0), constant(1), constant(2), constant(3),
            effect(0), op(42, 4, 0, 0), op(42, 4, 3, 0),
            Operation::Return { register: 1 }, Operation::Return { register: 2 },
        ], 5, 0);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_async = true;
        f.blocks[6].catch = Some(CatchTarget { block: 8, register: 4 });
        f.verified_tags = vec![Some(1), Some(1), Some(1), Some(1), None];
        // r0 is consumed by the effect and first await. r1 survives on
        // success, r2 through the catch and r3 feeds the second wait.
        f.suspensions = vec![
            uvm_runtime::aot::SuspendMask { pc: 5, first: 0, dead: 0b10001 },
            uvm_runtime::aot::SuspendMask { pc: 6, first: 0, dead: 0b11001 },
        ];
        let mut analysis = Analysis::with_kernels(&program, &program.functions[0], &[]).unwrap();
        analysis.keep_native_locals(&program, &program.functions[0], None, &[]);
        assert_eq!(analysis.dirty_at[4], [0]);
        assert_eq!(analysis.dirty_at[5], [1, 2, 3]);

        // Now r0 has no consumer after its definition. A missing row at
        // either suspension must still prevent the new proof.
        program.functions[0].blocks[4].operation = effect(1);
        program.functions[0].blocks[5].operation = op(42, 4, 1, 0);
        for missing in [false, true] {
            if missing { program.functions[0].suspensions.pop(); }
            let f = &program.functions[0];
            let mut analysis = Analysis::with_kernels(&program, f, &[]).unwrap();
            assert_eq!(analysis.dirty_at[4], [1, 2, 3]);
            analysis.keep_native_locals(&program, f, None, &[]);
            assert_eq!(analysis.dirty_at[4], if missing { vec![1, 2, 3] } else { vec![1] });
            if !missing { assert_eq!(analysis.dirty_at[5], [2, 3]); }
        }
    }

    #[test]
    fn a_live_async_local_is_written_back_at_the_await_itself() {
        // Only the fallthrough observes the effect. The await saves r0
        // for both edges, even if no earlier plan had it there.
        let mut program = guard_program(vec![
            constant(0), op(0, 1, 5, 0), Operation::Branch { register: 1, when_false: 4 },
            effect(1), op(42, 2, 1, 0), op(4, 3, 0, 0), Operation::Return { register: 3 },
        ], 4, 0);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_async = true;
        f.verified_tags = vec![Some(1), Some(2), None, Some(1)];
        f.suspensions = vec![uvm_runtime::aot::SuspendMask { pc: 4, first: 0, dead: 0b1110 }];
        let f = &program.functions[0];
        for covered in [true, false] {
            let mut analysis = Analysis::with_kernels(&program, f, &[]).unwrap();
            assert!(analysis.dirty_at[3].contains(&0));
            assert!(analysis.dirty_at[4].contains(&0));
            if !covered { analysis.dirty_at[4].retain(|&r| r != 0); }
            analysis.keep_native_locals(&program, f, None, &[]);
            assert!(!analysis.dirty_at[3].contains(&0));
            assert!(analysis.dirty_at[4].contains(&0));
        }
    }

    #[test]
    fn generator_resume_restores_numeric_state_and_keeps_the_injected_value_managed() {
        let mut program = guard_program(vec![
            op(62, 0, 0, 0), constant(1), op(4, 2, 0, 1), op(63, 3, 2, 4),
            constant(5), op(9, 6, 4, 5), Operation::Branch { register: 6, when_false: 8 },
            Operation::Return { register: 3 }, op(4, 7, 2, 1), Operation::Return { register: 7 },
        ], 8, 1);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_generator = true;
        f.verified_tags = vec![Some(1), Some(1), Some(1), None, None, Some(1), Some(2), Some(1)];
        f.suspensions.extend([
            uvm_runtime::aot::SuspendMask { pc: 0, first: 0, dead: 0xfe },
            uvm_runtime::aot::SuspendMask { pc: 3, first: 0, dead: 0xf9 },
        ]);
        let a = Analysis::with_kernels(&program, &program.functions[0], &[]).unwrap();
        assert!(a.suspends);
        assert_eq!(a.resumes, [0, 1, 4]);
        assert_eq!(a.kinds[3], Kind::Dynamic);
        assert_eq!(a.kinds[4], Kind::Number);
        assert!(a.pure[2] && a.pure[5] && a.pure[8]);
        assert_eq!(a.dirty_at[3], [1, 2]);
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("call i32 @uvm_aot_generator_start("));
        assert!(fixed.contains("call i32 @uvm_aot_generator_yield("));
        // The native add rematerializes r1, but the yield consumes r2.
        assert!(!fixed.contains("%flushed_status_3_1"));
        assert!(fixed.contains("%flushed_status_3_2"));
        assert!(fixed.contains("%restore_2_") && fixed.contains("%restore_4_"));
        assert!(!fixed.contains("%restore_3_"));
        assert!(fixed.contains("%scalar_5 = fcmp oeq double"));
        assert!(!fixed.contains("call i32 @uvm_aot_add("));

        // A shared catch binding or arbitrary next() payload revokes a
        // numeric reason register even if a different yield wrote it.
        program.functions[0].blocks[3].catch = Some(CatchTarget { block: 8, register: 4 });
        let caught = Analysis::with_kernels(&program, &program.functions[0], &[]).unwrap();
        assert_eq!(caught.kinds[4], Kind::Dynamic);
        assert!(!caught.pure[5]);
        program.functions[0].verified_tags.clear();
        assert!(Analysis::with_kernels(&program, &program.functions[0], &[]).is_none());
    }

    #[test]
    fn generator_resume_reason_invalidates_an_earlier_unsigned_range() {
        let mut program = guard_program(vec![
            op(62, 0, 0, 0), op(0, 1, 4, 0), op(63, 2, 1, 1),
            constant(3), op(5, 4, 1, 3), Operation::Return { register: 4 },
        ], 5, 0);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_generator = true;
        f.verified_tags = vec![None, None, None, Some(1), None];
        let a = Analysis::with_kernels(&program, &program.functions[0], &[]).unwrap();
        // The old value was 2, but next() resumes with 0. 0 - 1 is -1.
        assert_eq!(a.kinds[1], Kind::Number);
        assert_eq!(a.kinds[4], Kind::Number);
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("%scalar_4 = fsub double"));
    }

    #[test]
    fn generator_resume_spills_a_dead_yield_operand_and_never_reuses_a_payload_as_a_scalar() {
        let mut program = guard_program(vec![
            op(62, 0, 0, 0), constant(0), op(63, 1, 0, 2),
            constant(3), op(4, 4, 3, 2), op(63, 2, 4, (1 << 16) | 1),
            Operation::Return { register: 2 },
        ], 5, 0);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_generator = true;
        f.verified_tags = vec![Some(1), None, None, Some(1), None];
        f.suspensions.push(uvm_runtime::aot::SuspendMask { pc: 2, first: 0, dead: 31 });
        let a = Analysis::with_kernels(&program, &program.functions[0], &[]).unwrap();
        assert_eq!(a.resumes, [0, 1, 3, 6]);
        assert_eq!(a.dirty_at[2], [0]);
        assert_eq!(a.kinds[1], Kind::Dynamic);
        assert_eq!(a.kinds[2], Kind::Dynamic);
        assert!(!a.pure[4]);
    }

    #[test]
    fn immediate_loop_await_forwards_live_verified_scalars_on_success_only() {
        let mut program = guard_program(vec![
            op(0, 0, 5, 0), op(42, 1, 0, 0), op(12, 2, 1, 0),
            Operation::Branch { register: 2, when_false: 1 },
            Operation::Return { register: 1 },
        ], 3, 0);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_async = true;
        f.verified_tags = vec![Some(2), None, None];
        f.suspensions.push(uvm_runtime::aot::SuspendMask { pc: 1, first: 0, dead: 4 });
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        let probe = fixed.find("%ready_1 = call i32 @uvm_aot_await(ptr %ctx, i32 1, i32 0, i32 4)").unwrap();
        let slow = fixed.find("spill_1:").unwrap();
        assert!(probe < slow && slow < fixed.find("%flushed_status_1_0").unwrap());
        assert_eq!(fixed.matches("label %await_copy_1,").count(), 2);
        assert!(fixed.contains("%await_bits_1 = load i1, ptr %r0"));
        assert!(fixed.contains("store i1 %await_bits_1, ptr %r1\n  store i1 true, ptr %dirty_1"));
        assert!(fixed.contains("%flushed_status_4_1"));
        assert!(fixed.contains("%scalar_2 = xor i1"));
        // A Promise or unknown operand may resume with an entirely different
        // type. A handler may write a different register on the exceptional edge.
        program.functions[0].verified_tags[0] = None;
        let unknown = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(!unknown.contains("await_copy_1"));
        program.functions[0].verified_tags[0] = Some(2);
        program.functions[0].blocks[1].catch = Some(CatchTarget { block: 4, register: 1 });
        let caught = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(!caught.contains("await_copy_1"));
    }

    #[test]
    fn await_release_window_covers_both_mask_words_and_declines_wide_owners() {
        use uvm_runtime::aot::{AWAIT_READY_WINDOW, SuspendMask};
        let mut f = function(vec![op(42, 2, 5, 0), Operation::Return { register: 2 }], 56);
        f.arity = 56;
        f.is_async = true;
        f.verified_tags = vec![Some(2); f.registers];
        for i in [5, 35, 36, 51] {
            f.verified_tags[i] = None;
        }
        f.suspensions = vec![
            SuspendMask { pc: 0, first: 0, dead: u32::MAX },
            SuspendMask { pc: 0, first: 32, dead: 0x00ff_ffff },
        ];
        // Leading scalars don't count. Offsets 0, 30, 31 and 46 cover the
        // boundary bits in both words, even when the operand is also dead.
        let plan = await_releases(&f);
        assert_eq!(plan[0].window,
            Some((5 | (5 << 8) | (1 << 31) | (1 << 16), AWAIT_READY_WINDOW | (1 << 30) | 1)));
        assert_eq!(plan[0].discard_operands(2, 5),
            (2 | (5 << 8) | (1 << 31) | (1 << 16), AWAIT_READY_WINDOW | (1 << 30) | 1));
        f.verified_tags[52] = None;
        assert_eq!(await_releases(&f)[0].window, None);
        // The runtime then reads the owners from a list of the function.
        // Every form of the await names it in the word that it has left.
        let plan = await_releases(&f)[0];
        let list = uvm_runtime::aot::AWAIT_READY_OWNERS | 5 << 16;
        assert_eq!((plan.owners, plan.spilled_operands(5)), (Some((0, 5)), (5, list)));
        assert_eq!(plan.discard_operands(2, 5), (2, list));
        assert_eq!(plan.probe_operand(6), 6 | 1 << 8 | 5 << 24);
        assert_eq!(await_owners(&f), [5, 35, 36, 51, 52]);
        let mut twice = f.clone();
        twice.blocks.insert(1, Block { pc: 1, ..f.blocks[0].clone() });
        twice.blocks[2].pc = 2;
        twice.suspensions.extend(f.suspensions.iter().map(|row| SuspendMask { pc: 1, ..*row }));
        // The first await leaves only its own result for the second one.
        twice.verified_tags[2] = None;
        assert_eq!(await_owners(&twice), [2, 5, 35, 36, 51, 52]);
        assert_eq!(await_releases(&twice)[1].owners, None);
        f.suspensions[1].dead = 0;
        assert_eq!(await_releases(&f)[0].owners, None);
        assert_eq!(await_releases(&f)[0].window, Some((5 | (5 << 8), AWAIT_READY_WINDOW | (1 << 30))));
        // A probe reads a scalar operand. It cannot carry the window, so it
        // needs the list as well. Without any owner that list is empty.
        f.blocks[0].operation = op(42, 2, 6, 0);
        let plan = await_releases(&f)[0];
        assert!(plan.window.is_some() && plan.owners == Some((0, 1)));
        f.verified_tags[5] = Some(2);
        let plan = await_releases(&f)[0];
        assert_eq!((plan.owners, plan.probe_operand(6), plan.keep_roots), (Some((0, 0)), 6 | 1 << 8, true));
        // A scalar never brings back a handler with its error. A Promise can.
        f.verified_tags[5] = None;
        f.arity = 5;
        f.blocks[0].catch = Some(CatchTarget { block: 0, register: 5 });
        assert_eq!(await_releases(&f)[0].owners, Some((0, 0)));
        f.verified_tags[6] = None;
        assert_eq!(await_releases(&f)[0].window, Some((6 | (5 << 8), AWAIT_READY_WINDOW | (1 << 30))));
    }

    #[test]
    fn private_await_flag_needs_a_fast_body_and_ignores_the_child_shape() {
        use uvm_runtime::aot::{PLAIN_ASYNC_CALL, PRIVATE_ASYNC_CALL, SuspendMask, TYPED_ABI_VERSION};
        let mut p = guard_program(vec![op(41, 1, 1, 0), op(42, 2, 1, 0),
            Operation::Return { register: 2 }], 3, 0);
        p.abi_version = TYPED_ABI_VERSION;
        let caller = &mut p.functions[0];
        caller.is_async = true;
        caller.verified_tags = vec![None; 3];
        caller.suspensions.push(SuspendMask { pc: 1, first: 0, dead: 2 });
        let mut child = function(vec![constant(0), op(42, 1, 0, 0), Operation::Return { register: 1 }], 47);
        child.is_async = true;
        child.verified_tags = vec![None; 47];
        p.functions.push(child);
        let operand = |flags: usize| format!("@uvm_aot_async_call(ptr %ctx, i32 1, i32 {},", flags | 1);
        let fixed = |p: &Program| crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap();
        assert!(fixed(&p).contains(&operand(PRIVATE_ASYNC_CALL)));
        // The budgeted copy in a dual image keeps the ordinary call.
        let dual = crate::emit_llvm(&p, "x86_64-pc-windows-msvc").unwrap();
        assert!(dual.contains(&operand(0)) && dual.contains(&operand(PRIVATE_ASYNC_CALL)));
        assert!(!fixed(&p).contains(&operand(0)));
        p.functions[1].registers = 32;
        p.functions[1].verified_tags.truncate(32);
        assert!(fixed(&p).contains(&operand(PRIVATE_ASYNC_CALL)));
        // The caller's mask is enough for a child that never awaits. Its
        // body runs in an ordinary frame, with or without a private result.
        p.functions[1].blocks[1].operation = Operation::Return { register: 0 };
        assert!(fixed(&p).contains(&operand(PRIVATE_ASYNC_CALL | PLAIN_ASYNC_CALL)));
        p.functions[0].suspensions.clear();
        assert!(fixed(&p).contains(&operand(PLAIN_ASYNC_CALL)));
        let dual = crate::emit_llvm(&p, "x86_64-pc-windows-msvc").unwrap();
        assert!(dual.contains(&operand(0)) && dual.contains(&operand(PLAIN_ASYNC_CALL)));
    }

    #[test]
    fn private_await_requires_an_exclusive_use_and_a_verified_drop() {
        let mut f = function(vec![op(41, 1, 0, 0), op(42, 2, 1, 0), Operation::Return { register: 2 }], 3);
        f.is_async = true;
        f.verified_tags = vec![None; 3];
        assert!(!private_async_call(&f, 0, 1));
        f.suspensions.push(uvm_runtime::aot::SuspendMask { pc: 1, first: 0, dead: 2 });
        assert!(private_async_call(&f, 0, 1));
        f.suspensions[0].dead = 4;
        assert!(!private_async_call(&f, 0, 1));
        f.suspensions[0].dead = 2;
        // The handler receives the error of the wait. The call never throws.
        for pc in [0, 1] { f.blocks[pc].catch = Some(CatchTarget { block: 2, register: 2 }); }
        assert!(private_async_call(&f, 0, 1));
        f.blocks[1].operation = op(42, 2, 0, 0);
        assert!(!private_async_call(&f, 0, 1));
    }

    #[test]
    fn discard_await_scans_through_the_last_possible_live_owner_only() {
        use uvm_runtime::aot::{AWAIT_READY_WINDOW, SuspendMask};
        let mut f = function(vec![op(42, 48, 0, 0), Operation::Return { register: 1 }], 64);
        f.arity = 64;
        f.is_async = true;
        f.verified_tags = vec![Some(2); f.registers];
        for i in [1, 32, 48, 62] { f.verified_tags[i] = None; }
        f.suspensions = vec![SuspendMask { pc: 0, first: 32, dead: 1 | (1 << 30) }];
        let operands = |f: &Function| await_releases(f)[0].discard_operands(48, 0);
        // Old r48 is overwritten. The single low owner r1 survives.
        let window = 48 | (32 << 8);
        assert_eq!(operands(&f), (window | (3 << 16), AWAIT_READY_WINDOW | 1));
        f.verified_tags[1] = Some(2);
        assert_eq!(operands(&f), (window | (1 << 16), AWAIT_READY_WINDOW | 1));
        f.verified_tags[63] = None;
        assert_eq!(operands(&f), (window, AWAIT_READY_WINDOW | (1 << 30) | 1));
        f.suspensions[0].dead = 0;
        assert_eq!(operands(&f), (48, AWAIT_READY_WINDOW));
    }

    #[test]
    fn paired_await_needs_identical_releases_and_every_path_clean() {
        use uvm_runtime::aot::{AWAIT_READY_DISCARD, AWAIT_READY_WINDOW};
        let mut f = function(vec![
            op(42, 2, 0, 0),
            Operation::Branch { register: 0, when_false: 3 },
            op(3, 3, 0, 0),
            op(42, 3, 0, 0),
            Operation::Branch { register: 0, when_false: 0 },
            Operation::Return { register: 1 },
        ], 4);
        f.verified_tags = vec![Some(2), None, Some(2), Some(2)];
        let ready = [AWAIT_READY_DISCARD, 0, 0, NATIVE_AWAIT, 0, 0];
        let kinds = [Kind::Bool, Kind::Dynamic, Kind::Bool, Kind::Bool];
        let mut pure = [true; 6];
        let mut releases = [AwaitRelease::default(); 6];
        releases[0].window = Some((256, AWAIT_READY_WINDOW | (1 << 30)));
        releases[3].window = releases[0].window;
        let check = |f: &Function, pure: &[bool], releases: &[AwaitRelease]| {
            let pred = await_predecessors(f, pure, &kinds, &ready, releases);
            let only = |site: usize| pred[site].first().copied().unwrap_or(0);
            (only(0), only(3))
        };
        assert_eq!(check(&f, &pure, &releases), (4, 1));
        pure[2] = false;
        assert_eq!(check(&f, &pure, &releases), (4, 0));
        pure[2] = true;
        releases[0].window = Some((0, AWAIT_READY_WINDOW));
        assert_eq!(check(&f, &pure, &releases), (0, 0));
        releases[0].window = releases[3].window;
        f.verified_tags[2] = Some(2);
        // A copy in a try block cannot throw. An error is no clean path.
        f.blocks[2].catch = Some(CatchTarget { block: 3, register: 1 });
        assert_eq!(check(&f, &pure, &releases), (4, 1));
        let mut thrown = f.clone();
        thrown.blocks[2].operation = Operation::Throw { register: 1 };
        assert_eq!(check(&thrown, &pure, &releases), (4, 0));
        thrown.blocks[2].catch = None;
        assert_eq!(check(&thrown, &pure, &releases), (4, 1));
        // A rejection that resumes behind the first site hides its success.
        thrown.blocks[5].operation = op(42, 3, 1, 0);
        thrown.blocks[5].catch = Some(CatchTarget { block: 1, register: 1 });
        assert_eq!(check(&thrown, &pure, &releases), (4, 0));
        f.blocks[2].catch = None;
        f.verified_tags[2] = None;
        assert_eq!(check(&f, &pure, &releases), (0, 0));
    }

    #[test]
    fn an_await_after_two_others_names_the_one_that_ran() {
        use uvm_runtime::aot::{AWAIT_READY_DISCARD, AWAIT_READY_PAIR, SuspendMask};
        // while (true) { await r0; if (r0) await r0; await r0; } with a managed r1.
        let mut program = guard_program(vec![
            op(42, 2, 0, 0),
            Operation::Branch { register: 0, when_false: 3 },
            op(42, 2, 0, 0),
            op(42, 2, 0, 0),
            Operation::Branch { register: 0, when_false: 0 },
            Operation::Return { register: 1 },
        ], 3, 2);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_async = true;
        f.verified_tags = vec![Some(2), None, Some(2)];
        for pc in [0, 2, 3] { f.suspensions.push(SuspendMask { pc, first: 0, dead: 4 }); }
        let a = Analysis::with_kernels(&program, &program.functions[0], &[]).unwrap();
        assert_eq!([0, 2, 3].map(|pc| a.ready_awaits[pc]), [AWAIT_READY_DISCARD; 3]);
        assert!(a.awaits_after_work.is_empty());
        let ir = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        let probe = |pc: usize, prior: usize| format!(
            "%ready_{pc} = call i32 @uvm_aot_await(ptr %ctx, i32 2, i32 2147483648, i32 {})", AWAIT_READY_PAIR | prior);
        assert!(ir.contains(&probe(0, 4)) && ir.contains(&probe(2, 1)));
        assert!(ir.contains("  store i32 1, ptr %prior_3\n"));
        assert!(ir.contains("continued_0:\n  store i32 1, ptr %prior_3\n"));
        assert!(ir.contains("continued_2:\n  store i32 3, ptr %prior_3\n"));
        assert!(ir.contains(&format!("%follow_3 = or i32 %last_3, {AWAIT_READY_PAIR}\n")));
        assert!(ir.contains("%ready_3 = call i32 @uvm_aot_await(ptr %ctx, i32 2, i32 2147483648, i32 %follow_3)"));
    }

    #[test]
    fn mixed_await_skips_only_root_free_dead_sets_including_the_old_result() {
        use uvm_runtime::aot::SuspendMask;
        let mut f = function(vec![
            op(42, 2, 0, 0),
            Operation::Branch { register: 0, when_false: 3 },
            op(3, 3, 1, 0),
            op(42, 2, 0, 0),
            Operation::Branch { register: 0, when_false: 0 },
            Operation::Return { register: 1 },
        ], 4);
        f.arity = 2;
        f.is_async = true;
        f.verified_tags = vec![Some(2), None, None, None];
        f.suspensions = vec![
            SuspendMask { pc: 0, first: 0, dead: 12 },
            SuspendMask { pc: 3, first: 0, dead: 12 },
        ];
        // r1 stays live. r3 dies at the second await, so its backedge
        // cannot contaminate the first site.
        let check = |f: &Function| {
            let sites = await_releases(f);
            (sites[0].keep_roots, sites[3].keep_roots)
        };
        assert_eq!(check(&f), (true, false));
        f.suspensions[1].dead = 4;
        assert_eq!(check(&f), (false, true));
        f.blocks[2].operation = op(3, 2, 1, 0);
        assert_eq!(check(&f), (true, false));
        f.verified_tags[0] = None;
        assert_eq!(check(&f), (false, false));
        // A copy cannot throw. A thrown error is an owner at the second await.
        f.verified_tags[0] = Some(2);
        assert_eq!(check(&f), (true, false));
        f.blocks[2].operation = op(3, 3, 1, 0);
        f.suspensions[1].dead = 4;
        assert_eq!(check(&f), (false, true));
        f.blocks[2].catch = Some(CatchTarget { block: 3, register: 2 });
        assert_eq!(check(&f), (false, true));
        f.blocks[2].operation = Operation::Throw { register: 1 };
        assert_eq!(check(&f), (true, false));
        f.blocks[2].catch = None;
        assert_eq!(check(&f), (true, true));
    }

    #[test]
    fn immediate_loop_await_scalar_prefix_preserves_the_clock_and_managed_exit() {
        let mut p = guard_program(vec![
            op(49, 0, 0, 0), op(0, 1, 5, 0), op(42, 2, 1, 0),
            Operation::Branch { register: 1, when_false: 2 },
            effect(0), Operation::Return { register: 0 },
        ], 3, 0);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.is_async = true;
        f.bindings.machine_numbers = true;
        f.verified_tags = vec![Some(13), Some(2), None];
        f.suspensions.push(uvm_runtime::aot::SuspendMask { pc: 2, first: 0, dead: 4 });
        let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert_eq!(ir.matches("call i32 @uvm_aot_clock_i64(").count(), 1);
        assert!(ir.contains("fail_clock_0:"));
        assert!(ir.contains("%ready_2 = call i32 @uvm_aot_await(ptr %ctx, i32 2, i32 1, i32 4)"));
        assert!(ir.contains("spill_2:"));
        assert!(ir.contains("%await_slow_2 = call i32 @uvm_aot_await(ptr %ctx, i32 2, i32 1, i32 6)"));
        assert!(ir.contains("%flushed_status_4_0"));
        // The opaque owner remains live at this site. Only dead scalars are skipped.
        p.functions[0].blocks[0].operation = op(35, 0, 7, 0);
        let mixed = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert!(mixed.contains("%ready_2 = call i32 @uvm_aot_await(ptr %ctx, i32 2, i32 1, i32 5)"));
        assert!(mixed.contains("spill_2:"));
        assert!(mixed.contains("%await_slow_2 = call i32 @uvm_aot_await(ptr %ctx, i32 2, i32 1, i32 6)"));
    }

    #[test]
    fn immediate_loop_await_scalar_prefix_checks_every_path_before_skipping_releases() {
        let mut f = function(vec![
            op(35, 1, 7, 0), op(42, 2, 0, 0),
            Operation::Branch { register: 0, when_false: 1 },
            Operation::Branch { register: 0, when_false: 5 },
            effect(1), op(42, 2, 0, 0),
            Operation::Branch { register: 0, when_false: 5 },
            Operation::Return { register: 1 },
        ], 3);
        f.arity = 1;
        f.is_async = true;
        f.bindings.clock = Some(7);
        f.verified_tags = vec![Some(2), Some(1), None];
        let pure = [false, false, true, true, false, false, true, false];
        let kinds = [Kind::Bool, Kind::Number, Kind::Dynamic];
        let eligible = |f: &Function, pc| scalar_await_sites(f, &pure, &kinds).get(pc) == Some(&true);
        assert!(eligible(&f, 1));
        assert!(!eligible(&f, 5)); // one managed predecessor at a join
        let mut backedge = f.clone();
        backedge.blocks[6].operation = Operation::Branch { register: 0, when_false: 1 };
        assert!(!eligible(&backedge, 1));
        let mut caught = f.clone();
        caught.blocks[5].catch = Some(CatchTarget { block: 1, register: 1 });
        assert!(eligible(&caught, 1)); // a scalar cannot reject
        caught.blocks[4].operation = Operation::Throw { register: 1 };
        assert!(eligible(&caught, 1));
        caught.blocks[4].catch = Some(CatchTarget { block: 1, register: 1 });
        assert!(!eligible(&caught, 1));
        let mut opaque = f.clone();
        opaque.verified_tags[0] = None;
        assert!(!eligible(&opaque, 1));
        let mut rest = f.clone();
        rest.rest_index = Some(0);
        assert!(!eligible(&rest, 1));
        let mut wrong = kinds;
        wrong[1] = Kind::Bool;
        assert!(!scalar_await_sites(&f, &pure, &wrong)[1]);
        f.bindings.clock = None;
        assert!(!eligible(&f, 1));
        // A nullish placeholder has no native local, yet both its verified
        // definition and a copy are safe. A string or opaque slot is not.
        f.blocks[0].operation = op(0, 1, 1, 0);
        f.blocks[1].operation = op(3, 2, 1, 0);
        f.blocks[4].operation = Operation::Poll;
        f.verified_tags = vec![Some(2), Some(5), Some(5)];
        assert!(eligible(&f, 5));
        f.verified_tags[2] = None;
        assert!(!eligible(&f, 5));
        f.verified_tags[1] = Some(3);
        f.verified_tags[2] = Some(3);
        assert!(!eligible(&f, 5));
    }

    #[test]
    fn immediate_chain_await_keeps_scalars_after_the_first_suspension() {
        use uvm_runtime::aot::{AWAIT_READY_DISCARD, SuspendMask};
        let mut program = guard_program(vec![
            op(0, 0, 5, 0), op(42, 1, 0, 0), op(42, 1, 0, 0),
            op(42, 2, 0, 0), op(12, 1, 2, 0), Operation::Return { register: 1 },
        ], 3, 0);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_async = true;
        f.verified_tags = vec![Some(2); 3];
        for pc in 1..=3 { f.suspensions.push(SuspendMask { pc, first: 0, dead: 6 }); }
        let pure = [true, false, false, false, true, false];
        let kinds = [Kind::Bool; 3];
        let sites = ready_awaits(f, &pure, &kinds).0;
        assert_eq!(&sites[1..=3], &[0, AWAIT_READY_DISCARD, NATIVE_AWAIT]);
        let mut mixed = f.clone();
        mixed.blocks[2].operation = op(18, 0, 0, 0);
        assert!(ready_awaits(&mixed, &pure, &kinds).0.iter().all(|&mode| mode == 0));
        let ir = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(!ir.contains("%ready_1 = call"));
        assert!(ir.contains("%ready_2 = call i32 @uvm_aot_await(ptr %ctx, i32 1, i32 0, i32 4)"));
        assert!(ir.contains("%ready_3 = call i32 @uvm_aot_await(ptr %ctx, i32 2, i32 0, i32 4)"));
    }

    #[test]
    fn immediate_loop_await_preserves_an_aliased_result_across_an_old_slot_release() {
        let mut program = guard_program(vec![
            op(0, 0, 5, 0), op(42, 0, 0, 0), op(12, 1, 0, 0),
            Operation::Branch { register: 1, when_false: 1 },
            Operation::Return { register: 0 },
        ], 2, 0);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_async = true;
        f.verified_tags = vec![Some(2), Some(2)];
        f.suspensions.push(uvm_runtime::aot::SuspendMask { pc: 1, first: 0, dead: 3 });
        let a = Analysis::with_kernels(&program, &program.functions[0], &[]).unwrap();
        assert_eq!(a.ready_awaits[1], NATIVE_AWAIT);
        assert!(a.dirty_at[1].contains(&0));
        assert!(a.dirty_at[4].contains(&0));
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("store i1 %await_bits_1, ptr %r0\n  store i1 true, ptr %dirty_0"));
        assert!(fixed.contains("%flushed_status_4_0"));
    }

    #[test]
    fn immediate_loop_await_spills_only_on_decline_and_before_a_later_managed_read() {
        let mut program = guard_program(vec![
            constant(0), constant(1), op(42, 2, 0, 0),
            Operation::Branch { register: 0, when_false: 5 }, Operation::Jump { target: 1 },
            Operation::Return { register: 1 },
        ], 3, 0);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_async = true;
        f.blocks[0].operation = op(0, 0, 5, 0);
        f.verified_tags = vec![Some(2), Some(1), None];
        f.suspensions.push(uvm_runtime::aot::SuspendMask { pc: 2, first: 0, dead: 4 });
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        let probe = fixed.find("%ready_2 = call i32 @uvm_aot_await").unwrap();
        assert!(fixed[probe..].starts_with("%ready_2 = call i32 @uvm_aot_await(ptr %ctx, i32 2, i32 0, i32 4)"));
        let decline = fixed.find("spill_2:").unwrap();
        assert!(fixed.find("%flushed_status_2_0").unwrap() > decline);
        assert!(fixed.find("%flushed_status_2_1").unwrap() > decline);
        assert!(fixed.contains("%flushed_status_5_1"));
        assert!(fixed.contains("%await_slow_2 = call i32 @uvm_aot_await"));
        let mut used = program.functions[0].clone();
        used.blocks[5].operation = Operation::Return { register: 2 };
        let dynamic = [Kind::Dynamic; 3];
        assert_eq!(ready_awaits(&used, &[true; 6], &dynamic).0[2], uvm_runtime::aot::AWAIT_READY_REPEAT);
        let mut shared = used.clone();
        shared.blocks[0].operation = op(42, 2, 1, 0);
        shared.blocks[0].catch = Some(CatchTarget { block: 3, register: 2 });
        assert_eq!(ready_awaits(&shared, &[true; 6], &dynamic).0[2], uvm_runtime::aot::AWAIT_READY_REPEAT);
        shared.verified_tags[1] = None; // this await can reject
        assert_eq!(ready_awaits(&shared, &[true; 6], &dynamic).0[2], uvm_runtime::aot::AWAIT_READY_ONLY);
        let mut pure = [true; 6];
        pure[1] = false;
        assert_eq!(ready_awaits(&used, &pure, &dynamic).0[2], uvm_runtime::aot::AWAIT_READY_ONLY);
        // Other work in every pass. The result needs no frame slot anyway.
        let (sites, after_work) = ready_awaits(&program.functions[0], &pure, &dynamic);
        assert_eq!(sites[2], uvm_runtime::aot::AWAIT_READY_DISCARD);
        assert_eq!(after_work, BTreeMap::from([(2, vec![])]));
        let mut effect = program.clone();
        effect.functions[0].blocks[1].operation = op(18, 1, 0, 0);
        let every = crate::emit_fixed_llvm(&effect, "xtensa-esp-elf").unwrap();
        assert!(every.contains(&format!("%ready_2 = call i32 @uvm_aot_await(ptr %ctx, i32 2, i32 0, i32 {})",
            uvm_runtime::aot::AWAIT_READY_KEEP_ROOTS | AWAIT_READY_FRESH)));
        pure[1] = true;
        pure[5] = false; // Effects on the exit path do not poison the loop.
        assert_eq!(ready_awaits(&program.functions[0], &pure, &dynamic).0[2], uvm_runtime::aot::AWAIT_READY_DISCARD);
        program.functions[0].blocks[2].catch = Some(CatchTarget { block: 5, register: 2 });
        let caught = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(caught.contains("%ready_2 = call i32 @uvm_aot_await"));
        program.functions[0].verified_tags[0] = None;
        let caught = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(!caught.contains("%ready_2 = call i32 @uvm_aot_await"));
    }

    #[test]
    fn async_checked_writeback_rejoins_native_loop_after_original_unbox() {
        let mut p = guard_program(vec![
            op(38, 1, 0, 0), op(70, 2, 1, 11), op(0, 3, 6, 0),
            Operation::Poll, op(60, 2, 2, 6 | 1 << 8 | 3 << 16),
            op(42, 4, 3, 0), Operation::Jump { target: 3 },
        ], 5, 1);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.constants.push(Constant::Primitive { kind: 6, bits: 1 });
        let f = &mut p.functions[0];
        f.bindings.machine_numbers = true;
        f.is_async = true;
        f.verified_tags = vec![None, None, Some(11), Some(11), Some(11)];
        f.suspensions.push(uvm_runtime::aot::SuspendMask { pc: 5, first: 0, dead: 0b10011 });
        let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert_eq!(ir.matches("call i32 @uvm_aot_unbox_scalar(ptr %ctx, i32 2, i32 1, i32 11, i32 6,").count(), 1);
        assert!(!ir.contains("call i32 @uvm_aot_try_get_primitive("));
        assert!(ir.contains("primitive_reload_1:"));
        assert!(ir.contains("%value_1 = select i1 %mixed_tag_1, i32 2, i32 %producer_1"));
        assert!(ir.contains("%ready_5 = call i32 @uvm_aot_await"));
        assert!(!ir.contains("call i32 @uvm_aot_primitive_op("));
        // An inconclusive verifier result must keep the dynamic slot.
        p.functions[0].verified_tags[2] = None;
        let generic = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert!(!generic.contains("primitive_reload_1:"));
    }

    #[test]
    fn immediate_loop_await_distinguishes_a_new_resume_from_a_dirty_shortcut() {
        use uvm_runtime::aot::{AWAIT_READY_DISCARD, AWAIT_READY_ONLY, SuspendMask};
        let mut f = function(vec![
            op(0, 0, 5, 0), op(42, 1, 0, 0), op(12, 2, 1, 0),
            Operation::Branch { register: 2, when_false: 6 },
            op(18, 0, 0, 0), op(42, 3, 2, 0),
            Operation::Jump { target: 1 },
        ], 4);
        f.is_async = true;
        f.verified_tags = vec![Some(2); 4];
        f.suspensions.push(SuspendMask { pc: 1, first: 0, dead: 0b1110 });
        f.suspensions.push(SuspendMask { pc: 5, first: 0, dead: 0b1110 });
        let pure = [true, false, true, true, false, false, true];
        let kinds = [Kind::Bool; 4];
        let modes = ready_awaits(&f, &pure, &kinds).0;
        assert_eq!(modes[1], NATIVE_AWAIT); // clean shortcut, full cleanup on the long path
        assert_eq!(modes[5], AWAIT_READY_DISCARD); // no shortcut to this site
        // A scalar kernel keeps the shortcut clean, a call of a frame does not.
        let mut call = f.clone();
        call.blocks[2].operation = Operation::Call { target: 0, destination: 2, arguments: 1 << 16 | 1 };
        assert_eq!(ready_awaits(&call, &pure, &kinds).0[1], NATIVE_AWAIT);
        assert!(scalar_frame_step(&call, 2, &pure, &kinds, false));
        let framed = [true, false, false, true, false, false, true];
        let (sites, after_work) = ready_awaits(&call, &framed, &kinds);
        assert_eq!((sites[1], after_work.len()), (AWAIT_READY_ONLY, 0)); // the call reads the frame
        assert!(!scalar_frame_step(&call, 2, &framed, &kinds, false));
        let mut dirty = f.clone();
        dirty.blocks[3].operation = Operation::Branch { register: 2, when_false: 5 };
        dirty.blocks[5].operation = Operation::Branch { register: 2, when_false: 1 };
        // The pass through instruction 4 ends the proof. The direct one keeps it.
        let direct = [true, false, true, true, false, true, true];
        let (sites, after_work) = ready_awaits(&dirty, &direct, &kinds);
        assert_eq!((sites[1], &after_work[&1]), (NATIVE_AWAIT, &vec![4]));
        f.blocks[5].catch = Some(CatchTarget { block: 2, register: 1 });
        assert_eq!(ready_awaits(&f, &pure, &kinds).0[1], NATIVE_AWAIT);
        f.verified_tags[2] = None; // now a rejection can resume there
        assert_eq!(ready_awaits(&f, &pure, &kinds).0[1], AWAIT_READY_ONLY);
    }

    #[test]
    fn fixed_restore_skips_dead_locals_but_keeps_both_await_edges() {
        let mut program = guard_program(vec![
            constant(1), constant(2), op(42, 3, 0, 0),
            constant(4), op(6, 5, 1, 4), Operation::Return { register: 5 },
            op(13, 5, 2, 0), Operation::Return { register: 5 },
        ], 6, 1);
        program.constants[0] = Constant::Number(0.5);
        let function = &mut program.functions[0];
        function.is_async = true;
        function.blocks[2].catch = Some(CatchTarget { block: 6, register: 3 });
        function.verified_tags = vec![None, Some(1), Some(1), None, Some(1), Some(1)];
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("%initialized_1 = icmp eq i32 %resume_pc, 3"));
        assert!(fixed.contains("%initialized_2 = icmp eq i32 %resume_pc, 6"));
        assert!(!fixed.contains("call i32 @uvm_aot_register_initialized"));
        assert!(!fixed.contains("%restore_4_status")); // written after await
        assert!(!fixed.contains("%restore_5_status"));
        assert!(fixed.contains("%resume_mask = select i1 %first_resume, i32 2, i32 4"));
        assert!(fixed.contains("icmp eq i8 %restore_1_tag, 11"));
        assert!(fixed.contains("icmp eq i8 %restore_2_tag, 11"));
        assert!(!fixed.contains("call i32 @uvm_aot_try_get_"));
        assert!(!fixed.contains("@uvm_aot_fn_0_strict("));
        assert!(fast_body(&program).contains("%present_4 = call"));
        program.functions[0].verified_tags.clear();
        let legacy = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(legacy.contains("%present_4 = call"));
        assert!(legacy.contains("@uvm_aot_fn_0_strict("));
    }

    #[test]
    fn fixed_resume_rematerializes_only_the_reaching_unsigned_constant() {
        let mut program = guard_program(vec![
            constant(1), op(42, 2, 0, 0), Operation::Jump { target: 4 },
            op(0, 1, 4, 0), op(13, 3, 1, 0), Operation::Return { register: 3 },
        ], 4, 1);
        let f = &mut program.functions[0];
        f.is_async = true;
        f.blocks[1].catch = Some(CatchTarget { block: 3, register: 2 });
        f.verified_tags = vec![None, Some(1), None, Some(1)];
        let fixed = |p: &Program| crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap();
        let ir = fixed(&program);
        // The handler defines 2 after resuming. Only the success edge
        // actually needs the value from before the await.
        assert!(ir.contains("restore_entry:\n  store i32 1, ptr %r1"));
        assert!(!ir.contains("%guard_temp_1"));
        assert!(!ir.contains("@uvm_aot_fn_0_strict("));
        assert!(fast_body(&program).contains("call i32 @uvm_aot_try_get_number"));
        for number in [-0.0, 1.25, -1.0, 4294967296.0, f64::NAN] {
            program.constants[0] = Constant::Number(number);
            assert!(!fixed(&program).contains("restore_entry:\n  store i32 "));
        }
    }

    #[test]
    fn fixed_resume_rematerializes_exact_scalar_literals_without_a_frame_transfer() {
        let mut program = guard_program(vec![
            constant(1), op(42, 2, 0, 0), op(3, 3, 1, 0), Operation::Return { register: 3 },
        ], 4, 1);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        program.functions[0].is_async = true;
        for (tag, constant, expected) in [
            (1, Constant::Number(-0.0), "double 0x8000000000000000"),
            (1, Constant::Number(f64::from_bits(0x7ff8_0000_0000_1234)), "double 0x7FF8000000001234"),
            (2, Constant::Bool(false), "i1 false"),
            (6, Constant::Primitive { kind: 1, bits: 255 }, "i8 255"),
            (14, Constant::Primitive { kind: 9, bits: 0x8000_0000 }, "float bitcast (i32 2147483648 to float)"),
        ] {
            program.constants[0] = constant;
            program.functions[0].verified_tags = vec![None, Some(tag), None, Some(tag)];
            let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
            assert!(fixed.contains(&format!("restore_entry:\n  store {expected}, ptr %r1")));
            assert!(!fixed.contains("%restore_1"));
            assert!(!fixed.contains("%guard_temp_1"));
            assert!(!fixed.contains("call ptr @uvm_aot_enter_scalars("));
        }
    }

    #[test]
    fn fixed_resume_omits_literal_copy_spills_until_a_managed_edge_observes_them() {
        let mut program = guard_program(vec![
            constant(1), op(3, 2, 1, 0), op(42, 3, 0, 0),
            op(13, 4, 2, 0), Operation::Return { register: 4 },
            Operation::Return { register: 2 },
        ], 5, 1);
        program.constants[0] = Constant::Number(0.25);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_async = true;
        f.verified_tags = vec![None, Some(1), Some(1), None, Some(1)];
        let fixed = |p: &Program| crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap();
        let ir = fixed(&program);
        assert!(ir.contains("restore_entry:\n  store double 0x3FD0000000000000, ptr %r2"));
        assert!(!ir.contains("%flushed_status_2_1"));
        assert!(!ir.contains("%flushed_status_2_2"));
        assert!(!ir.contains("%restore_2_"));
        // The dual entry can resume through an instruction-budgeted body.
        assert!(fast_body(&program).contains("%flushed_status_2_2"));

        // A rejected await returns the original scalar directly. The
        // successful edge can still rematerialize its copy for arithmetic.
        program.functions[0].blocks[2].catch = Some(CatchTarget { block: 5, register: 3 });
        let caught = fixed(&program);
        assert!(caught.contains("%flushed_status_2_2"));
        assert!(!caught.contains("%flushed_status_2_1"));
    }

    #[test]
    fn resume_copy_sources_distinguish_different_locals_at_the_same_join() {
        let f = function(vec![
            constant(1), op(0, 2, 4, 0),
            Operation::Branch { register: 0, when_false: 5 },
            op(3, 3, 1, 0), Operation::Jump { target: 6 }, op(3, 3, 2, 0),
            op(42, 4, 0, 0), Operation::Return { register: 3 },
        ], 5);
        let uses = NativeUses::all(&f).unwrap();
        let mut defs = uses.resume_definitions(&f, &[0, 7], 3, |_| true).unwrap();
        defs.sort_unstable();
        assert_eq!(defs, [0, 1]);
        assert!(uses.resume_definitions(&f, &[0, 7], 3, |reg| reg != 2).is_none());
    }

    #[test]
    fn fixed_resume_keeps_opposite_signed_zeroes_distinct_across_branches() {
        let mut program = guard_program(vec![
            constant(1), Operation::Branch { register: 0, when_false: 3 },
            op(0, 1, 4, 0), op(42, 2, 0, 0), op(13, 3, 1, 0), Operation::Return { register: 3 },
        ], 4, 1);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        program.constants[0] = Constant::Number(-0.0);
        program.constants[4] = Constant::Number(0.);
        let f = &mut program.functions[0];
        f.is_async = true;
        f.verified_tags = vec![Some(2), Some(1), None, Some(1)];
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("%restore_1"));
        assert!(!fixed.contains("restore_entry:\n  store double"));
    }

    #[test]
    fn fixed_resume_keeps_the_saved_choice_when_literals_meet() {
        let mut program = guard_program(vec![
            constant(1), Operation::Branch { register: 0, when_false: 3 },
            op(0, 1, 4, 0), op(42, 2, 0, 0), op(13, 3, 1, 0), Operation::Return { register: 3 },
        ], 4, 1);
        let f = &mut program.functions[0];
        f.is_async = true;
        f.verified_tags = vec![Some(2), Some(1), None, Some(1)];
        let ir = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(ir.contains("%restore_1_integer = fptoui"));
        assert!(ir.contains("%restore_1_roundtrip"));
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let ir = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(ir.contains("%restore_1_integer = fptoui"));
        assert!(!ir.contains("%restore_1_roundtrip"));
        assert!(!ir.contains("@uvm_aot_fn_0_strict("));
        assert!(!ir.contains("restore_entry:\n  store i32 "));
        // A catch assignment is an independent source of values.
        let f = &mut program.functions[0];
        f.blocks[3].catch = Some(CatchTarget { block: 4, register: 1 });
        let uses = NativeUses::all(f).unwrap();
        assert!(uses.resume_definitions(f, &[0, 4], 1, |_| true).is_none());
    }

    #[test]
    fn shared_resume_value_can_have_different_packed_slots_on_each_edge() {
        let mut program = guard_program(vec![
            constant(1), constant(2), op(42, 3, 0, 0),
            op(6, 4, 1, 2), Operation::Return { register: 4 },
            op(13, 4, 2, 0), Operation::Return { register: 4 },
        ], 5, 1);
        program.constants[0] = Constant::Number(0.5);
        let f = &mut program.functions[0];
        f.is_async = true;
        f.blocks[2].catch = Some(CatchTarget { block: 5, register: 3 });
        f.verified_tags = vec![None, Some(1), Some(1), None, Some(1)];
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("%resume_mask = select i1 %first_resume, i32 6, i32 4"));
        assert!(fixed.contains("%restore_2_slot = select i1 %first_resume, i32 1, i32 0"));
        assert!(fixed.contains("getelementptr i64, ptr %input_bits, i32 %restore_2_slot"));
        assert!(fixed.contains("%input_bits = alloca i64, i32 2, align 8"));
        assert!(!fixed.contains("call i32 @uvm_aot_try_get_"));
    }

    #[test]
    fn compact_resume_slots_keep_each_await_edge_and_shared_scalar_exact() {
        // The same clock sample (r34) has a different scratch position
        // after fulfillment and rejection. All five exceed the mask width.
        let mut program = guard_program(vec![
            op(49, 32, 0, 0), op(49, 33, 0, 0), op(49, 34, 0, 0),
            op(49, 35, 0, 0), op(49, 36, 0, 0), op(42, 37, 0, 0),
            op(6, 38, 32, 33), op(6, 39, 38, 34), Operation::Return { register: 39 },
            op(6, 38, 34, 35), op(6, 39, 38, 36), Operation::Return { register: 39 },
        ], 40, 1);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut program.functions[0];
        f.is_async = true;
        f.blocks[5].catch = Some(CatchTarget { block: 9, register: 37 });
        f.verified_tags = vec![None; 40];
        for r in [32, 33, 34, 35, 36, 38, 39] { f.verified_tags[r] = Some(1); }
        let ir = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(ir.contains("@uvm_resume_6_0 = private unnamed_addr constant [3 x i8] [i8 32, i8 33, i8 34]"));
        assert!(ir.contains("@uvm_resume_9_0 = private unnamed_addr constant [3 x i8] [i8 34, i8 35, i8 36]"));
        assert!(ir.contains("%input_bits = alloca i64, i32 3, align 8"));
        assert!(ir.contains("%resume_6_r34_bits_ptr = getelementptr i64, ptr %input_bits, i32 2"));
        assert!(ir.contains("%resume_9_r34_bits_ptr = getelementptr i64, ptr %input_bits, i32 0"));
        assert_eq!(ir.matches("call ptr @uvm_aot_enter_slots(").count(), 1);
        assert!(ir.contains("i32 9, label %unpack_resume_9"));
        assert!(!ir.contains("%resume_6_r35"));
        assert!(!ir.contains("%resume_9_r33"));
    }

    #[test]
    fn compact_resumes_keep_empty_rows_and_bound_code_growth() {
        let f = function(vec![
            Operation::Return { register: 0 },
            effect(1), effect(2), Operation::Return { register: 0 },
            effect(3), effect(4), Operation::Return { register: 0 },
            Operation::Return { register: 0 },
        ], 5);
        let uses = NativeUses::all(&f).unwrap();
        let rows = compact_resumes(&[0, 1, 4, 7], &[1, 2, 3, 4], &uses);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].slots, [1, 2]);
        assert_eq!(rows[1].slots, [3, 4]);
        assert!(rows[2].slots.is_empty());
        // A common slot across the four continuations would make the
        // transfer bodies more than 50% larger than the original union.
        assert!(compact_resumes(&[0, 1, 4, 6, 7], &[0, 1, 2, 3, 4], &uses).is_empty());
        assert!(compact_resumes(&[0, 1, 3, 4, 6, 7], &[1, 2, 3, 4], &uses).is_empty());
    }

    #[test]
    fn async_clock_temporary_stays_local_but_its_live_copy_survives_resume() {
        // A clock read feeds a private scalar copy. Only the copy lives
        // across suspension. A managed observer of the original still
        // needs the exact pre-call writeback.
        let mut p = guard_program(vec![
            op(49, 1, 0, 0), op(3, 2, 1, 0), effect(0),
            op(42, 3, 0, 0), op(13, 4, 2, 0), Operation::Return { register: 4 },
        ], 5, 1);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.is_async = true;
        f.verified_tags = vec![None, Some(1), Some(1), None, Some(1)];
        f.suspensions = vec![uvm_runtime::aot::SuspendMask { pc: 3, first: 0, dead: 0b11011 }];
        let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert_eq!(ir.matches("call i32 @uvm_aot_clock_i64(").count(), 1);
        assert!(ir.contains("fail_clock_0:"));
        assert!(!ir.contains("%flushed_status_2_1 = "));
        assert!(ir.contains("call i32 @uvm_aot_set_number(ptr %ctx, i32 2,"));
        p.functions[0].blocks[2].operation = effect(1);
        let observed = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert!(observed.contains("%flushed_status_2_1 = "));
    }

    #[test]
    fn fixed_resume_packs_a_live_local_only_on_the_returning_path() {
        let mut program = guard_program(vec![
            constant(1), op(42, 2, 0, 0), op(13, 3, 1, 0), Operation::Return { register: 3 },
        ], 4, 1);
        program.constants[0] = Constant::Number(0.25);
        program.functions[0].is_async = true;
        program.functions[0].verified_tags = vec![None, Some(1), None, Some(1)];
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("%input_mask = select i1 %fresh, i32 0, i32 2"));
        assert!(fixed.contains("@uvm_aot_enter_scalars(ptr %ctx, i32 0, i32 %input_mask,"));
        assert!(fixed.contains("icmp eq i8 %restore_1_tag, 11"));
        assert!(!fixed.contains("call i32 @uvm_aot_register_initialized"));
        assert!(!fixed.contains("call i32 @uvm_aot_try_get_"));
        assert!(!fixed.contains("@uvm_aot_fn_0_strict("));
    }

    #[test]
    fn resume_loads_distinguish_shared_live_dead_and_irregular_subsets() {
        // Each entry reads its own values before returning. PC 0 is fresh.
        let f = function(vec![
            Operation::Return { register: 4 },
            effect(1), effect(2), effect(3), Operation::Return { register: 0 },
            effect(1), effect(3), Operation::Return { register: 0 },
            effect(1), Operation::Return { register: 0 },
            Operation::Return { register: 0 },
        ], 5);
        assert_eq!(
            NativeUses::all(&f).unwrap().resume_loads(&f, &[0, 1, 5, 8, 10]).unwrap(),
            vec![ResumeLoad::Always, ResumeLoad::Except(10), ResumeLoad::Only(1),
                ResumeLoad::Checked, ResumeLoad::Never],
        );
    }

    #[test]
    fn mixed_read_rejoins_when_no_stale_native_copy_can_be_used() {
        let mut program = guard_program(vec![
            op(81, 2, 0, 1), constant(3), op(4, 4, 2, 3), Operation::Return { register: 4 },
        ], 5, 2);
        let fixed = |p: &Program| crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap();
        assert!(fixed(&program).contains("@uvm_aot_fn_0_strict("));
        program.functions[0].verified_tags = vec![None; 5];
        let body = fixed(&program);
        assert!(body.contains("fadd double"));
        assert!(body.contains("%mixed_result_2 = call i32 @uvm_aot_add"));
        assert!(body.contains("store i1 false, ptr %dirty_4\n  br label %pc_3"));
        assert!(!body.contains("@uvm_aot_fn_0_strict("));
        assert!(fast_body(&program).contains("@uvm_aot_fn_0_strict("));
        program.functions[0].blocks[3].operation = Operation::Jump { target: 0 };
        assert!(fixed(&program).contains("@uvm_aot_fn_0_strict("));

        // The managed consumer sees the actual result. The next iteration
        // overwrites the source and the result before their next native use.
        program.functions[0].blocks[3].operation = effect(4);
        program.functions[0].blocks.push(Block {
            pc: 4, operation: Operation::Jump { target: 0 }, catch: None,
        });
        let body = fixed(&program);
        assert!(!body.contains("@uvm_aot_fn_0_strict("));
        assert_eq!(body.matches("call i32 @uvm_aot_seq_get_scalar(").count(), 1);
        assert!(body.contains("%mixed_result_2 = call i32 @uvm_aot_add"));

        // An accumulator that crosses the back edge must not reuse the
        // stale native copy after a mismatched managed addition.
        let mut carry = guard_program(vec![
            constant(4), Operation::Poll, op(81, 2, 0, 1),
            op(4, 4, 2, 4), effect(4), Operation::Jump { target: 1 },
        ], 5, 2);
        carry.functions[0].verified_tags = vec![None; 5];
        let ir = fixed(&carry);
        assert!(!ir.contains("%mixed_result_3"));
        assert!(ir.contains("@uvm_aot_fn_0_strict("));
    }

    #[test]
    fn nullable_read_requires_a_private_default_and_exact_present_check() {
        let mut program = guard_program(vec![
            op(83, 2, 0, 1), op(68, 3, 2, 48),
            Operation::Branch { register: 3, when_false: 5 },
            constant(4), Operation::Jump { target: 6 },
            op(70, 4, 2, 1), Operation::Return { register: 4 },
        ], 5, 2);
        let fixed = |p: &Program| crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap();
        assert!(!fixed(&program).contains("call i32 @uvm_aot_seq_at_scalar("));
        program.functions[0].verified_tags = vec![None, None, None, Some(2), Some(1)];
        let body = fixed(&program);
        assert!(body.contains("@uvm_aot_seq_at_scalar(ptr %ctx, i32 2, i32 0, i32 1, i32 267,"));
        assert!(body.contains("%optional_error_5 = call i32 @uvm_aot_unbox(ptr %ctx, i32 4, i32 2, i32 1)"));
        assert!(body.contains("%optional_charge_5 = add i32 %optional_pending_5, 1"));
        assert!(body.contains("%nullish_1 = icmp eq i32 %optional_kind_1, 5"));
        assert!(!body.contains("call i32 @uvm_aot_tag_test("));
        assert!(!body.contains("@uvm_aot_fn_0_strict("));
        assert!(fast_body(&program).contains("call i32 @uvm_aot_seq_at("));
        let mut waits = program.clone();
        waits.functions[0].suspensions.push(uvm_runtime::aot::SuspendMask { pc: 1, first: 0, dead: 0 });
        assert!(fixed(&waits).contains("call i32 @uvm_aot_seq_at_scalar("));
        for case in 0..6 {
            let mut p = program.clone();
            let f = &mut p.functions[0];
            match case {
                0 => f.blocks[1].operation = op(68, 3, 2, 16), // only null
                1 => f.blocks[3].operation = op(0, 4, 5, 0), // Boolean default
                2 => f.blocks[5].operation = op(70, 4, 2, 2), // Boolean contract
                3 => f.blocks[6].operation = Operation::Return { register: 2 }, // source still live
                4 => f.blocks[6].operation = Operation::Jump { target: 1 }, // alternate entry
                _ => f.is_generator = true,
            }
            assert!(!fixed(&p).contains("call i32 @uvm_aot_seq_at_scalar("), "{case}");
        }
    }

    #[test]
    fn mixed_loop_rejects_an_unflushed_managed_temporary() {
        let mut program = guard_program(vec![
            Operation::Poll, op(81, 2, 0, 1), op(3, 3, 2, 0), constant(4),
            op(9, 5, 3, 4), effect(5), Operation::Jump { target: 0 },
        ], 6, 2);
        program.functions[0].verified_tags = vec![None; 6];
        let ir = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(!ir.contains("%mixed_result_2"));
        assert!(ir.contains("@uvm_aot_fn_0_strict("));
    }

    #[test]
    fn byte_loop_dense_map_uses_the_checked_snapshot_for_native_comparisons() {
        let mut program = guard_program(vec![
            op(84, 1, 0, 0), op(55, 2, 212, (1 << 16) | 1), op(0, 3, 6, 0), constant(4),
            Operation::Poll, op(10, 5, 3, 1), Operation::Branch { register: 5, when_false: 13 },
            op(81, 6, 0, 3), op(70, 6, 6, 1), op(4, 7, 6, 3),
            op(82, 2, 3, 7), op(4, 3, 3, 4), Operation::Jump { target: 4 },
            Operation::Return { register: 2 },
        ], 8, 1);
        program.constants.push(Constant::Number(0.0));
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        program.functions[0].verified_tags = vec![None, Some(1), None, Some(1), Some(1), Some(2), None, Some(1)];
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert_eq!(fixed.matches("call i32 @uvm_aot_seq_op(").count(), 1);
        assert!(fixed.contains("icmp ult i32"));
        assert!(fixed.contains("%scalar_11 = add i32"));
        assert!(!fixed.contains("call i32 @uvm_aot_lt("));
        assert!(fixed.contains("%map_distinct_10"));
        assert!(fixed.contains("%list_value_7 = load double"));
        assert!(fixed.contains("store double %list_value_10, ptr %list_addr_10"));
        assert!(fixed.contains("call i32 @uvm_aot_seq_get_scalar("));
        assert!(fixed.contains("call i32 @uvm_aot_seq_set("));
        for case in 0..6 {
            let mut changed = program.clone();
            let blocks = &mut changed.functions[0].blocks;
            match case {
                0 => blocks[1].operation = op(3, 2, 0, 0), // alias instead of allocation
                1 => blocks[1].operation = op(55, 2, 212, 0), // growing destination
                2 => blocks[9].operation = Operation::Call { target: 0, destination: 7, arguments: 1 << 16 },
                3 => blocks[13].operation = Operation::Jump { target: 7 }, // alternate entry
                4 => blocks[13].operation = Operation::Return { register: 7 }, // managed consumer
                _ => blocks[10].operation = op(82, 0, 3, 7), // overwrite source
            }
            let fixed = crate::emit_fixed_llvm(&changed, "xtensa-esp-elf").unwrap();
            assert!(!fixed.contains("%map_distinct_"), "case {case}");
        }
        // An extra write to the snapshot invalidates the range proof.
        program.functions[0].blocks[9].operation = op(4, 1, 6, 3);
        let analysis = Analysis::with_kernels(&program, &program.functions[0], &[]).unwrap();
        assert_ne!(analysis.kinds[1], Kind::UInt32);
    }

    #[test]
    fn byte_loop_dense_for_of_retains_cold_length_and_index_checks() {
        let mut program = guard_program(vec![
            op(0, 1, 6, 0), Operation::Poll, op(3, 2, 0, 0), op(0, 3, 6, 0), constant(4),
            Operation::Poll, op(84, 5, 2, 0), op(10, 6, 3, 5),
            Operation::Branch { register: 6, when_false: 14 },
            op(81, 7, 2, 3), op(70, 7, 7, 1), op(4, 3, 3, 4), op(4, 1, 1, 7),
            Operation::Jump { target: 5 }, op(10, 8, 1, 4),
            Operation::Branch { register: 8, when_false: 17 }, Operation::Jump { target: 1 },
            op(3, 9, 1, 0), Operation::Return { register: 9 },
        ], 10, 1);
        program.constants.push(Constant::Number(0.0));
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        program.functions[0].verified_tags = vec![None, Some(1), None, Some(1), Some(1),
            Some(1), Some(2), None, Some(2), Some(1)];
        let emit = |program: &Program| crate::emit_fixed_llvm(program, "xtensa-esp-elf").unwrap();
        let fixed = emit(&program);
        assert!(fixed.contains("list_reuse_6:"));
        assert!(fixed.contains("call i32 @uvm_aot_seq_op("));
        assert!(fixed.contains("call i32 @uvm_aot_seq_get_scalar("));
        assert!(fixed.contains("read_trap_10:"));
        assert!(fixed.contains("%list_value_9 = load double"));
        assert!(fixed.contains("%byte_inside_9 = icmp ne i32 %byte_limit_9, 0"));
        assert!(fixed.contains("%scalar_11 = add i32"));
        let add = program.functions[0].blocks[12].operation;
        program.functions[0].blocks[12].operation = op(3, 5, 3, 0);
        assert!(!emit(&program).contains("list_reuse_6:"));
        program.functions[0].blocks[12].operation = add;
        // Skip the index reset. The previous iteration's counter is no
        // longer guaranteed to start at zero when the loop is entered.
        program.functions[0].blocks[16].operation = Operation::Jump { target: 4 };
        assert!(!emit(&program).contains("list_reuse_6:"));
    }

    #[test]
    fn byte_loop_dense_store_reacquires_after_checked_growth() {
        let mut program = guard_program(vec![
            op(0, 1, 6, 0), op(0, 2, 6, 0), op(3, 3, 2, 0),
            Operation::Poll, op(3, 4, 3, 0), op(0, 5, 4, 0), op(10, 6, 4, 5),
            Operation::Branch { register: 6, when_false: 18 },
            op(3, 7, 0, 0), op(3, 8, 3, 0), op(0, 9, 7, 0), op(82, 7, 8, 9), op(4, 1, 1, 3),
            op(3, 10, 3, 0), op(0, 11, 0, 0), op(4, 12, 10, 11), op(3, 3, 12, 0),
            Operation::Jump { target: 3 }, op(3, 13, 1, 0), Operation::Return { register: 13 },
        ], 14, 1);
        program.constants.extend([Constant::Number(0.0), Constant::Number(-1.5)]);
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        program.functions[0].verified_tags = vec![None, Some(1), Some(1), Some(1), Some(1), Some(1),
            Some(2), None, Some(1), Some(1), Some(1), Some(1), Some(1), Some(1)];
        let emit = |program: &Program| crate::emit_fixed_llvm(program, "xtensa-esp-elf").unwrap();
        let fixed = emit(&program);
        assert!(fixed.contains("store double %list_value_11, ptr %list_addr_11, align 4, !noalias !2"));
        assert!(fixed.contains("call i32 @uvm_aot_seq_set("));
        assert!(fixed.contains("call ptr @uvm_aot_number_window("));
        assert!(!fixed.contains("%byte_known_11"));
        program.functions[0].blocks[12].operation = op(3, 0, 1, 0);
        assert!(!emit(&program).contains("call ptr @uvm_aot_number_window("));
    }

    #[test]
    fn byte_loop_reuses_checked_number_only_for_invariant_arguments() {
        let mut program = guard_program(vec![
            op(0, 1, 0, 0), Operation::Poll, op(3, 2, 0, 0),
            op(0, 3, 4, 0), op(0, 4, 5, 0), op(0, 5, 6, 0),
            op(3, 6, 2, 0), op(3, 7, 5, 0), op(3, 8, 3, 0), op(3, 9, 4, 0),
            op(54, 10, 26, (4 << 16) | 6), op(4, 1, 1, 10),
            op(10, 11, 1, 3), Operation::Branch { register: 11, when_false: 15 },
            Operation::Jump { target: 1 }, op(3, 12, 1, 0), Operation::Return { register: 12 },
        ], 13, 1);
        program.constants.push(Constant::Number(3.0));
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        program.functions[0].verified_tags = vec![None, Some(1), None, Some(1), Some(2), Some(1),
            None, Some(1), Some(1), Some(2), None, Some(2), Some(1)];
        let emit = |program: &Program| crate::emit_fixed_llvm(program, "xtensa-esp-elf").unwrap();
        let fixed = emit(&program);
        assert!(fixed.contains("%fixed_cached_2 ="));
        assert!(fixed.contains("%fixed_cached_6 ="));
        assert!(fixed.contains("fixed_reuse_10:"));
        assert!(fixed.contains("%numeric_10 = call i32 @uvm_aot_dataview_get(ptr %ctx, i32 6, i64 %index_int_10,"));
        assert!(!fixed.contains("call i32 @uvm_aot_add("));
        for (pc, replacement) in [
            (3, op(3, 3, 1, 0)), // offset changes
            (12, op(54, 11, 37, 3 << 16)), // store through an alias
            (14, Operation::Jump { target: 6 }), // second entry into setup
        ] {
            let saved = program.functions[0].blocks[pc].operation;
            program.functions[0].blocks[pc].operation = replacement;
            let changed = emit(&program);
            if pc == 3 {
                assert!(changed.contains("%raw_limit_10 ="));
                assert!(!changed.contains("%fixed_ready_10 ="));
            } else {
                assert!(!changed.contains("fixed_reuse_10:"), "pc {pc}");
                if pc == 14 {
                    // The backedge can skip the kind/offset/endian literals.
                    // Keep the register form, even for a single writer.
                    assert!(changed.contains("call i32 @uvm_aot_dataview_get_register_scalar("));
                }
            }
            program.functions[0].blocks[pc].operation = saved;
        }
    }

    #[test]
    fn byte_loop_reuses_checked_length_only_for_the_same_view() {
        let mut program = guard_program(vec![
            op(0, 2, 6, 0), op(0, 3, 6, 0), op(3, 4, 3, 0),
            Operation::Poll, op(3, 5, 4, 0), op(3, 6, 0, 0), op(54, 7, 3, (1 << 16) | 6),
            op(10, 8, 5, 7), Operation::Branch { register: 8, when_false: 19 },
            op(3, 9, 0, 0), op(3, 10, 4, 0), op(54, 11, 36, (2 << 16) | 9),
            op(70, 11, 11, 1), op(4, 2, 2, 11),
            op(3, 12, 4, 0), op(0, 13, 0, 0), op(4, 14, 12, 13), op(3, 4, 14, 0),
            Operation::Jump { target: 3 }, op(3, 15, 2, 0), Operation::Return { register: 15 },
        ], 16, 2);
        program.constants.push(Constant::Number(0.0));
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        program.functions[0].verified_tags = vec![None, None, Some(1), Some(1), Some(1), Some(1),
            None, None, Some(2), None, Some(1), None, Some(1), Some(1), Some(1), Some(1)];
        let emit = |program: &Program| crate::emit_fixed_llvm(program, "xtensa-esp-elf").unwrap();
        let fixed = emit(&program);
        assert!(fixed.contains("%byte_cached_5 ="));
        assert!(fixed.contains("%byte_cached_6 ="));
        assert!(fixed.contains("%length_6 = call i32 @uvm_aot_view_length_scalar"));
        assert!(fixed.contains("%scalar_7 = icmp ult i32"));
        assert!(fixed.contains("%byte_11 = load i8"));
        assert!(fixed.contains("%byte_inside_11 = icmp ne i32 %byte_limit_11, 0"));
        // Replacing < with a different comparison, or reading another
        // index, must never make an unchecked access reachable.
        for (pc, op) in [(7, op(10, 8, 7, 5)), (10, op(3, 10, 3, 0))] {
            let old = program.functions[0].blocks[pc].operation;
            program.functions[0].blocks[pc].operation = op;
            assert!(!emit(&program).contains("%byte_inside_11 = icmp ne i32"));
            program.functions[0].blocks[pc].operation = old;
        }
        program.functions[0].blocks[5].operation = op(3, 6, 1, 0);
        let other = emit(&program);
        assert!(!other.contains("call ptr @uvm_aot_byte_window("));
        assert!(other.contains("%length_6 = call i32 @uvm_aot_view_length_scalar"));
    }

    #[test]
    fn byte_loop_lowers_checked_loads_in_nested_counted_loops_only() {
        let mut program = guard_program(vec![
            op(0, 1, 6, 0), Operation::Poll,
            op(0, 2, 6, 0), op(3, 3, 2, 0),
            Operation::Poll, op(3, 4, 3, 0), op(0, 5, 4, 0), op(10, 6, 4, 5),
            Operation::Branch { register: 6, when_false: 19 },
            op(3, 7, 0, 0), op(3, 8, 3, 0), op(54, 9, 36, (2 << 16) | 7),
            op(70, 9, 9, 1), op(4, 1, 1, 9),
            op(3, 10, 3, 0), op(0, 11, 0, 0), op(4, 12, 10, 11), op(3, 3, 12, 0),
            Operation::Jump { target: 4 },
            op(10, 13, 1, 5), Operation::Branch { register: 13, when_false: 22 },
            Operation::Jump { target: 1 }, Operation::Return { register: 1 },
        ], 14, 1);
        program.constants.push(Constant::Number(0.0));
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        program.functions[0].verified_tags = vec![None, Some(1), Some(1), Some(1), Some(1), Some(1),
            Some(2), None, Some(1), None, Some(1), Some(1), Some(1), Some(2)];
        // The binary64 lowering itself; integer loop versions (NG1) copy it.
        let emit = |program: &Program| {
            crate::emit_fixed_llvm_configured(program, "xtensa-esp-elf", false).unwrap()
        };
        let fixed = emit(&program);
        assert!(fixed.contains("%byte_inside_11 = icmp ult i32"));
        assert!(fixed.contains("%byte_11 = load i8"));
        assert!(fixed.contains("%scalar_16 = add i32"));
        assert_eq!(fixed.matches("call ptr @uvm_aot_byte_window(").count(), 1);
        // With them, the guard queries the window once per nest entry and
        // each version keeps its own cached load.
        let versioned = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(versioned.contains("ng1_pre_4:"));
        assert_eq!(
            versioned.matches("call ptr @uvm_aot_byte_window(").count(),
            3
        );
        assert_eq!(
            versioned
                .matches("call ptr @uvm_aot_byte_window(ptr %ctx, i32 0, ptr %ng1_len4_")
                .count(),
            1
        );
        let copy = versioned
            .split("ng1_init_4:")
            .nth(1)
            .unwrap()
            .split("\npc_4:")
            .next()
            .unwrap();
        assert!(copy.contains("%byte_11.i = load i8"));
        for ir in [&fixed, &versioned] {
            assert!(ir.contains(r#"!0 = distinct !{!0, !"silicts-position"}"#));
            assert!(ir.contains(r#"!1 = distinct !{!1, !0, !"position"}"#));
            assert!(ir.contains("!2 = !{!1}"));
            for line in ir.lines() {
                if line.contains("ptr %position_pc") && line.contains("store i32 ") {
                    assert!(line.ends_with(", !alias.scope !2"), "{line}");
                }
                if line.contains("load i8, ptr %byte_addr_") {
                    assert!(line.ends_with(", !noalias !2"), "{line}");
                }
            }
        }
        assert!(!copy.contains("uitofp i8"));
        assert!(!copy.contains("fadd double"));
        assert!(fixed.contains("call i32 @uvm_aot_view_read("));
        assert!(fixed.contains("read_trap_12:"));
        let hot = fixed.split("byte_load_11:").nth(1).unwrap().split("byte_checked_11:").next().unwrap();
        assert!(!hot.contains("call "));
        // No cache across an aliased store, a possibly new receiver, or
        // when a managed consumer observes the read register.
        for (pc, replacement) in [
            (19, op(54, 13, 37, 3 << 16)),
            (19, op(3, 0, 1, 0)),
            (22, Operation::Return { register: 9 }),
            (6, op(0, 5, 3, 0)),
            (3, op(3, 3, 0, 0)),
        ] {
            let saved = program.functions[0].blocks[pc].operation;
            program.functions[0].blocks[pc].operation = replacement;
            assert!(!emit(&program).contains("call ptr @uvm_aot_byte_window("), "pc {pc}");
            program.functions[0].blocks[pc].operation = saved;
        }
    }

    #[test]
    fn fixed_loop_keeps_accumulator_native_across_checked_reads() {
        let mut program = guard_program(vec![
            constant(2), constant(3), Operation::Poll,
            op(81, 4, 0, 3), op(70, 4, 4, 1), op(4, 2, 2, 4),
            op(4, 3, 3, 1), op(10, 5, 3, 1),
            Operation::Branch { register: 5, when_false: 10 },
            Operation::Jump { target: 2 }, Operation::Return { register: 2 },
        ], 6, 2);
        program.functions[0].verified_tags = vec![None, Some(1), Some(1), Some(1), None, Some(2)];
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("call i32 @uvm_aot_seq_get_scalar("));
        // The index is a managed operand. The sum is needed only at RETURN.
        assert!(fixed.contains("%flushed_status_3_3 ="));
        assert!(!fixed.contains("%flushed_status_3_2 ="));
        assert!(fixed.contains("%flushed_status_10_2 ="));
        assert!(!fixed.contains("%flushed_status_10_3 ="));
        assert!(fast_body(&program).contains("%flushed_status_3_2 ="));
    }

    #[test]
    fn fixed_spill_pruning_preserves_mixed_continuations_and_multiple_consumers() {
        let mut program = guard_program(vec![
            constant(2), constant(3), op(81, 4, 0, 3), op(13, 5, 4, 0),
            effect(2), Operation::Return { register: 2 },
        ], 6, 1);
        program.functions[0].verified_tags = vec![None; 6];
        let f = &program.functions[0];
        let mut analysis = Analysis::with_kernels(&program, f, &[]).unwrap();
        assert!(analysis.buffer_reads[2]);
        assert!(analysis.dirty_at[2].contains(&2));
        let original = analysis.dirty_at.clone();
        analysis.keep_native_locals(&program, f, None, &[]);
        assert_eq!(analysis.dirty_at, original);

        let mut program = guard_program(vec![
            constant(0), effect(0), constant(0), effect(0),
            Operation::Return { register: 0 },
        ], 1, 0);
        program.functions[0].verified_tags = vec![Some(1)];
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("%flushed_status_1_0 ="));
        assert!(fixed.contains("%flushed_status_3_0 ="));
    }

    #[test]
    fn selective_spill_keeps_native_widths_across_unrelated_effects() {
        for kind in 1..=10 {
            let mut p = guard_program(vec![
                constant(1), effect(0), effect(1), Operation::Return { register: 1 },
            ], 2, 1);
            p.constants[0] = Constant::Primitive { kind, bits: 1 };
            p.functions[0].verified_tags = vec![None, Some(kind + 5)];
            let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
            assert!(!ir.contains("%flushed_status_1_1 ="), "kind {kind}");
            assert!(ir.contains("%flushed_status_2_1 = call i32 @uvm_aot_set_primitive("), "kind {kind}");
        }
    }

    #[test]
    fn selective_spill_uses_the_body_for_async_entries_without_await() {
        let mut p = guard_program(vec![
            constant(1), effect(0), effect(1), Operation::Return { register: 1 },
        ], 2, 1);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        let f = &mut p.functions[0];
        f.is_async = true;
        f.verified_tags = vec![None, Some(1)];
        let f = &p.functions[0];
        let mut a = Analysis::with_kernels(&p, f, &[]).unwrap();
        assert!(!a.suspends);
        assert!(a.dirty_at[1].contains(&1));
        a.keep_native_locals(&p, f, None, &[]);
        assert!(a.dirty_at[1].is_empty());
        assert_eq!(a.dirty_at[2], [1]);

        // Even an async function with no dead slot masks must keep its
        // existing spill plan if there is a real suspension.
        p.functions[0].blocks[1].operation = op(42, 0, 0, 0);
        let f = &p.functions[0];
        let mut a = Analysis::with_kernels(&p, f, &[]).unwrap();
        assert!(a.suspends);
        let original = a.dirty_at.clone();
        a.keep_native_locals(&p, f, None, &[]);
        assert_eq!(a.dirty_at, original);
    }

    #[test]
    fn selective_spill_moves_past_unrelated_effects_to_the_first_reader() {
        let mut p = guard_program(vec![
            constant(1), effect(0), effect(1), effect(1), Operation::Return { register: 1 },
        ], 2, 1);
        p.functions[0].verified_tags = vec![None, Some(1)];
        let f = &p.functions[0];
        let mut a = Analysis::with_kernels(&p, f, &[]).unwrap();
        assert!(a.dirty_at[1].contains(&1));
        a.keep_native_locals(&p, f, None, &[]);
        assert_eq!(a.dirty_at, [vec![], vec![], vec![1], vec![], vec![]]);
        let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert!(ir.contains("%flushed_status_2_1 ="));
        assert!(!ir.contains("%flushed_status_1_1 ="));
    }

    #[test]
    fn selective_spill_carries_the_pre_call_local_through_a_handler_and_loop() {
        let mut p = guard_program(vec![
            constant(1), op(40, 2, 0, 0), effect(0), Operation::Return { register: 1 },
            op(4, 1, 1, 1), effect(1), Operation::Jump { target: 0 },
        ], 4, 1);
        p.functions[0].verified_tags = vec![None, Some(1), None, None];
        p.functions[0].blocks[1].catch = Some(CatchTarget { block: 4, register: 3 });
        let f = &p.functions[0];
        let mut a = Analysis::with_kernels(&p, f, &[]).unwrap();
        a.keep_native_locals(&p, f, None, &[]);
        assert!(!a.dirty_at[1].contains(&1));
        assert!(a.dirty_at[3].contains(&1));
        assert!(a.dirty_at[5].contains(&1));
    }

    #[test]
    fn selective_spill_preserves_capture_and_shared_argument_windows() {
        for operation in [op(36, 3, 0, 2 << 16 | 1), op(40, 3, 0, 2 << 16 | 1),
            op(54, 3, 19, 2 << 16 | 1), op(55, 3, 161, 2 << 16 | 1)] {
            let mut p = guard_program(vec![
                constant(1), constant(2), effect(0), operation, Operation::Return { register: 2 },
            ], 4, 1);
            p.functions[0].verified_tags = vec![None, Some(1), Some(1), None];
            let f = &p.functions[0];
            let mut a = Analysis::with_kernels(&p, f, &[]).unwrap();
            a.keep_native_locals(&p, f, None, &[]);
            assert!(a.dirty_at[2].is_empty(), "{operation:?}");
            assert_eq!(a.dirty_at[3], [1, 2], "{operation:?}");
        }
    }

    #[test]
    fn multiple_return_sites_do_not_force_a_spill_at_an_unrelated_effect() {
        let mut program = guard_program(vec![
            constant(1), op(0, 2, 5, 0), effect(0), op(4, 1, 1, 1),
            Operation::Branch { register: 2, when_false: 6 },
            Operation::Return { register: 1 }, Operation::Return { register: 1 },
        ], 3, 1);
        program.functions[0].verified_tags = vec![None, Some(1), Some(2)];
        let f = &program.functions[0];
        let mut analysis = Analysis::with_kernels(&program, f, &[]).unwrap();
        assert!(analysis.dirty_at[2].contains(&1));
        analysis.keep_native_locals(&program, f, None, &[]);
        assert!(!analysis.dirty_at[2].contains(&1));
        assert!(analysis.dirty_at[5].contains(&1));
        assert!(analysis.dirty_at[6].contains(&1));
    }

    #[test]
    fn catch_reader_without_a_writeback_requires_the_pre_throw_spill() {
        let mut program = guard_program(vec![
            constant(1), Operation::Throw { register: 0 },
            Operation::Return { register: 1 },
        ], 3, 1);
        program.functions[0].verified_tags = vec![None, Some(1), None];
        program.functions[0].blocks[1].catch = Some(CatchTarget { block: 2, register: 2 });
        let f = &program.functions[0];
        let mut analysis = Analysis::with_kernels(&program, f, &[]).unwrap();
        analysis.keep_native_locals(&program, f, None, &[]);
        assert!(analysis.dirty_at[1].contains(&1));
        assert!(!analysis.dirty_at[2].contains(&1));
    }

    #[test]
    fn checked_index_reload_fuses_only_the_exact_scalar_and_keeps_fault_pc() {
        for tag in [1, 2, 6, 15] {
            let consumer = match tag {
                1 => op(13, 3, 2, 0),
                2 => op(12, 3, 2, 0),
                _ => op(60, 3, 2, tag - 5),
            };
            let mut program = guard_program(vec![
                op(81, 2, 0, 1), op(70, 2, 2, tag), consumer, Operation::Return { register: 3 },
            ], 4, 2);
            assert!(!fast_body(&program).contains("read_trap_1"));
            program.functions[0].verified_tags = vec![None; 4];
            let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
            assert!(!fixed.contains("@uvm_aot_fn_0_strict("), "tag {tag}");
            assert_eq!(fixed.matches("call i32 @uvm_aot_seq_get_scalar(").count(), 1);
            assert!(!fixed.contains("call i32 @uvm_aot_seq_get("));
            assert!(!fixed.contains("%buffer_reload_0_2_status"));
            assert!(fixed.contains("br i1 %mixed_tag_0, label %read_trap_1, label %produced_0, !prof !4"));
            let fast = fast_body(&program);
            assert_eq!(fast.matches("call i32 @uvm_aot_seq_get(").count(), 1);
            for body in [&fixed, &fast] {
                assert_eq!(body.matches("call i32 @uvm_aot_unbox(").count(), 1);
                assert!(body.contains("label %read_trap_1"));
                assert!(body.contains("store i32 1, ptr %position_pc, !alias.scope !2"));
                assert!(body.contains("%read_charged_1 = add i32 %read_pending_1, 1"));
                assert!(body.contains(&format!(
                    "%read_error_1 = call i32 @uvm_aot_unbox(ptr %ctx, i32 2, i32 2, i32 {tag}) cold"
                )));
                if tag >= 6 {
                    assert!(fast.contains(&format!(
                        "call i32 @uvm_aot_try_get_primitive(ptr %ctx, i32 2, i32 {},", tag - 5
                    )));
                }
            }
        }
    }

    #[test]
    fn checked_property_reload_does_not_replay_a_completed_getter() {
        let mut program = guard_program(vec![
            Operation::Call { target: 1, destination: 2, arguments: 2 << 16 },
            op(70, 2, 2, 1), op(13, 3, 2, 0), Operation::Return { register: 3 },
        ], 4, 2);
        program.functions[0].verified_tags = vec![None; 4];
        let mut getter = function(vec![
            op(3, 2, 0, 0), op(3, 3, 1, 0), op(55, 4, 18, 131074),
            op(0, 6, 1, 0), op(9, 5, 4, 6), Operation::Branch { register: 5, when_false: 10 },
            op(3, 7, 0, 0), op(3, 8, 1, 0), op(55, 9, 1, 131079),
            Operation::Return { register: 9 }, op(3, 10, 0, 0), op(57, 11, 4, 65546),
            Operation::Return { register: 11 },
        ], 12);
        getter.arity = 2;
        program.functions.push(getter);
        let body = fast_body(&program);
        assert!(body.contains("@uvm_aot_try_property_scalar(ptr %ctx, i32 1, i32 2, i32 131072, i32 11"));
        assert!(body.contains("br label %pc_1\nproperty_generic_0:"));
        assert_eq!(body.matches("call i32 @uvm_aot_fn_1(").count(), 1);
        assert!(body.contains("label %property_reload_0_2_loaded, label %read_trap_1"));
        assert!(!body.contains("@uvm_aot_enter_strict"));
        let dual = crate::emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
        assert!(dual.contains("%value_1 = call i32 @uvm_aot_unbox(ptr %ctx, i32 2, i32 2, i32 1)"));
    }

    #[test]
    fn checked_reload_respects_the_checkpoint_before_the_assertion() {
        let mut operations = vec![effect(0); MAX_PENDING - 1];
        operations.extend([op(81, 2, 0, 1), op(70, 2, 2, 1), op(13, 3, 2, 0), Operation::Return { register: 3 }]);
        let mut program = guard_program(operations, 4, 2);
        program.functions[0].verified_tags = vec![None; 4];
        let body = fast_body(&program);
        assert!(body.contains(&format!("%needs_check_read_{MAX_PENDING} = icmp ugt")));
        assert!(body.contains(&format!("%needs_check_{MAX_PENDING} = icmp ugt")));
    }

    #[test]
    fn fixed_checked_conversion_reloads_only_for_a_native_consumer() {
        let mut program = guard_program(vec![
            constant(1), op(60, 2, 0, 5), Operation::Return { register: 2 },
        ], 3, 1);
        let f = &mut program.functions[0];
        f.verified_tags = vec![None, Some(1), Some(10)];
        let fixed = |p: &Program| crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap();
        let ir = fixed(&program);
        assert!(ir.contains("call i32 @uvm_aot_primitive_op"));
        assert!(!ir.contains("call i32 @uvm_aot_try_get_primitive"));
        assert!(ir.contains("primitive_reload_1:"));
        assert!(fast_body(&program).contains("call i32 @uvm_aot_try_get_primitive"));
        let f = &mut program.functions[0];
        f.blocks[2].operation = op(60, 2, 2, 5 | (1 << 8) | (2 << 16));
        f.blocks.push(Block { pc: 3, operation: Operation::Return { register: 2 }, catch: None });
        let ir = fixed(&program);
        assert!(ir.contains("call i32 @uvm_aot_primitive_scalar"));
        assert!(!ir.contains("call i32 @uvm_aot_try_get_primitive"));
        assert!(ir.contains("%primitive_2 = add i32"));
    }

    #[test]
    fn checked_reload_rejects_other_entries_and_nonmatching_loads() {
        for case in 0..7 {
            let mut program = guard_program(vec![
                op(81, 2, 0, 1), op(70, 2, 2, 1), op(13, 3, 2, 0), Operation::Return { register: 3 },
            ], 4, 2);
            let f = &mut program.functions[0];
            f.verified_tags = vec![None; 4];
            match case {
                0 => f.blocks[1].operation = op(70, 2, 2, 2),
                1 => f.blocks[1].operation = op(70, 3, 2, 1),
                2 => f.blocks[3].operation = Operation::Jump { target: 1 },
                3 => f.blocks[3].catch = Some(CatchTarget { block: 1, register: 0 }),
                4 => f.blocks[2].operation = op(3, 3, 2, 0),
                // A trap passes every handler, so a protected pair still fuses.
                5 => f.handlers.push(uvm_runtime::aot::Handler { start: 0, end: 2, catch_pc: 3, register: 0 }),
                _ => {}
            }
            assert_eq!(fast_body(&program).contains("read_trap_1"), case > 4, "{case}");
        }
    }

    #[test]
    fn entry_unboxes_fuse_exact_loads_and_charge_each_failure_at_its_pc() {
        let mut program = guard_program(vec![
            op(70, 0, 0, 1), op(70, 2, 2, 2), op(13, 3, 0, 0),
            Operation::Poll, Operation::Branch { register: 2, when_false: 7 },
            op(12, 2, 2, 0), Operation::Jump { target: 3 }, Operation::Return { register: 3 },
        ], 4, 3);
        // Raw IR receives no new assumptions, even for an identical prefix.
        assert!(!fast_body(&program).contains("entry_trap_"));
        program.functions[0].verified_tags = vec![None; 4];
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(!fixed.contains("@uvm_aot_fn_0_strict("));
        assert!(fixed.contains("@uvm_aot_enter_scalars(ptr %ctx, i32 0, i32 5, ptr %input_bits, ptr %input_tags)"));
        assert!(fixed.contains("icmp eq i8 %entry_0_tag, 11"));
        assert!(fixed.contains("icmp eq i8 %entry_2_tag, 12"));
        assert!(!fixed.contains("call i32 @uvm_aot_try_get_"));
        let fast = fast_body(&program);
        for body in [&fixed, &fast] {
            assert!(body.contains("add i32 %old_count_0, 3"));
            assert!(!body.contains("guard_fallback"));
            assert_eq!(body.matches("call i32 @uvm_aot_unbox(").count(), 2);
            for (pc, reg, tag, name) in [(0, 0, 1, "number"), (1, 2, 2, "bool")] {
                assert!(fast.contains(&format!("%entry_{reg}_status = call i32 @uvm_aot_try_get_{name}(")));
                assert!(body.contains(&format!("label %entry_{reg}_loaded, label %entry_trap_{pc}")));
                assert!(body.contains(&format!(
                    "entry_trap_{pc}:\n  ; silicts-pc {pc}\n  store i32 {pc}, ptr %position_pc, !alias.scope !2\n  store i32 {}, ptr %pending\n  %entry_error_{pc} = call i32 @uvm_aot_unbox(ptr %ctx, i32 {reg}, i32 {reg}, i32 {tag})", pc + 1
                )));
            }
        }
        let dual = crate::emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
        assert!(dual.contains("%tick_1 = call i32 @uvm_aot_tick(ptr %ctx, i32 0, i32 1)"));
        assert!(dual.contains("%value_1 = call i32 @uvm_aot_unbox(ptr %ctx, i32 2, i32 2, i32 2)"));
    }

    #[test]
    fn fixed_async_entry_contract_survives_only_unchanged_arguments() {
        let mut program = guard_program(vec![
            op(70, 0, 0, 1), op(70, 1, 1, 1), constant(2),
            op(42, 3, 2, 0), op(6, 2, 0, 1), Operation::Return { register: 2 },
        ], 4, 2);
        let f = &mut program.functions[0];
        f.is_async = true;
        f.verified_tags = vec![None, None, Some(1), None];
        let fixed = |p: &Program| crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap();
        let ir = fixed(&program);
        assert!(ir.contains("label %entry_trap_1"));
        assert!(ir.contains("store i32 2, ptr %pending"));
        assert!(ir.contains("icmp eq i8 %restore_1_tag, 11"));
        assert!(!ir.contains("label %guard_fallback"));
        assert!(!ir.contains("@uvm_aot_fn_0_strict("));
        assert!(prove_kernel(&program, 0, &[]).is_none());
        // Read the incoming value first, then replace it before suspension.
        program.functions[0].blocks[2].operation = op(13, 1, 1, 0);
        program.functions[0].blocks[3].operation = op(42, 3, 1, 0);
        let ir = fixed(&program);
        assert!(ir.contains("label %restore_1_loaded, label %guard_fallback"));
    }

    #[test]
    fn machine_entry_cast_requires_an_immutable_checked_argument() {
        let mut p = guard_program(vec![
            op(70, 0, 0, 8), op(3, 1, 0, 0),
            op(60, 2, 1, 6 | 16 << 8), Operation::Return { register: 2 },
        ], 3, 1);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].bindings.machine_numbers = true;
        p.functions[0].verified_tags = vec![None; 3];
        let k = prove_kernel(&p, 0, &[]).expect("convert guarded u16 to i32");
        assert_eq!(k.instructions, 4);
        assert_eq!(k.parameter_tags(), [3]);
        assert_eq!(k.call_kind(1 << 16, &[Kind::Primitive(3)]), Kind::Primitive(6));
        assert_eq!(k.call_kind(1 << 16, &[Kind::Primitive(4)]), Kind::Dynamic);
        assert_eq!(p.functions[0].verified_tags[0], None);
        p.functions[0].verified_tags[0] = Some(9);
        assert!(prove_kernel(&p, 0, &[]).is_none());
        p.functions[0].verified_tags[0] = None;
        p.functions[0].blocks[0].operation = Operation::Poll;
        assert!(prove_kernel(&p, 0, &[]).is_none());
    }

    #[test]
    fn machine_entry_unboxes_require_the_exact_kernel_and_caller_width() {
        for kind in 1..=9 {
            let tag = kind + 5;
            let mut p = guard_program(vec![
                op(70, 0, 0, tag), op(3, 1, 0, 0),
                op(60, 2, 1, kind | 1 << 8 | 1 << 16), Operation::Return { register: 2 },
            ], 3, 1);
            p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
            p.functions[0].bindings.machine_numbers = true;
            assert!(entry_checks(&p.functions[0]).is_none()); // Unverified IR.
            p.functions[0].verified_tags = vec![None; 3];
            let kernel = prove_kernel(&p, 0, &[]).expect("checked machine argument");
            assert_eq!(kernel.parameter_tags(), [kind as u32]);
            assert_eq!(kernel.instructions, 4);
            assert!(Analysis::fused_entry(&p, &p.functions[0], &[]).is_some());
            let other = if kind == 5 { 6 } else { 5 };
            assert_eq!(kernel.call_kind(1 << 16, &[Kind::Primitive(other)]), Kind::Dynamic);
            for bad in [usize::from(other) + 5, 3, 15] {
                p.functions[0].blocks[0].operation = op(70, 0, 0, bad);
                assert!(prove_kernel(&p, 0, &[]).is_none());
                assert!(Analysis::fused_entry(&p, &p.functions[0], &[]).is_none());
            }
        }
    }

    #[test]
    fn entry_unboxes_require_matching_kinds_and_an_exclusive_ordered_prefix() {
        for case in 0..8 {
            let mut program = guard_program(vec![
                op(70, 0, 0, 1), op(70, 1, 1, 1), op(6, 2, 0, 1), Operation::Return { register: 2 },
            ], 3, 2);
            let f = &mut program.functions[0];
            f.verified_tags = vec![None; 3];
            match case {
                0 => f.blocks[1].operation = op(70, 1, 1, 2), // Bool check, numeric use
                1 => f.blocks[0].operation = Operation::Poll, // non-entry check
                2 => f.blocks[3].operation = Operation::Jump { target: 1 },
                3 => f.blocks[2].catch = Some(CatchTarget { block: 0, register: 2 }),
                4 => f.blocks[1].operation = op(70, 1, 0, 1), // real copy
                5 => f.blocks[1].operation = op(70, 0, 0, 1), // duplicate
                6 => f.is_generator = true,
                _ => f.blocks[2].operation = op(3, 2, 0, 0), // no native requirement
            }
            assert!(Analysis::fused_entry(&program, &program.functions[0], &[]).is_none(), "{case}");
        }
    }

    #[test]
    fn entry_checks_into_fresh_locals_load_them_once_and_reject_other_shapes() {
        let checked = |edit: &dyn Fn(&mut Function)| {
            let mut program = guard_program(vec![
                op(70, 2, 0, 1), op(70, 3, 1, 1), op(6, 4, 2, 3), Operation::Return { register: 4 },
            ], 5, 2);
            program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
            let f = &mut program.functions[0];
            f.bindings.machine_numbers = true;
            f.verified_tags = vec![None, None, Some(1), Some(1), Some(1)];
            edit(f);
            program
        };
        let program = checked(&|_| {});
        let (fast, analysis) = Analysis::fused_entry(&program, &program.functions[0], &[]).expect("checked copies");
        assert_eq!(analysis.entry_checks, [(0, 1), (1, 1)]);
        assert_eq!(fast.blocks[0].operation, op(3, 2, 0, 0));
        assert_eq!(fast.blocks[1].operation, op(3, 3, 1, 0));
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("@uvm_aot_enter_scalars("));
        assert!(fixed.contains("fmul double"));
        // Only the cold replay of a failed check calls the helper.
        assert_eq!(fixed.matches("call i32 @uvm_aot_unbox(").count(), 2);
        assert_eq!(fixed.matches("@uvm_aot_unbox(ptr %ctx, i32 0, i32 0, i32 1) cold").count(), 1);
        assert_eq!(fixed.matches("@uvm_aot_unbox(ptr %ctx, i32 1, i32 1, i32 1) cold").count(), 1);

        for (name, edit) in [
            ("other argument", &(|f: &mut Function| f.blocks[0].operation = op(70, 1, 0, 1)) as &dyn Fn(&mut Function)),
            ("repeated argument", &|f| f.blocks[1].operation = op(70, 3, 0, 1)),
            ("descending order", &|f| {
                f.blocks[0].operation = op(70, 3, 1, 1);
                f.blocks[1].operation = op(70, 2, 0, 1);
            }),
            ("local input", &|f| f.blocks[1].operation = op(70, 3, 2, 1)),
            ("text", &|f| f.blocks[1].operation = op(70, 3, 1, 3)),
            ("re-entered prefix", &|f| f.blocks[3].operation = Operation::Jump { target: 1 }),
        ] {
            let program = checked(edit);
            assert!(Analysis::fused_entry(&program, &program.functions[0], &[]).is_none(), "{name}");
        }
    }

    #[test]
    fn kernels_keep_the_copy_of_a_discharged_entry_check() {
        let mut p = guard_program(vec![
            op(70, 1, 0, 11), op(60, 2, 1, 6 | 3 << 8 | 1 << 16), Operation::Return { register: 2 },
        ], 3, 1);
        p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        p.functions[0].bindings.machine_numbers = true;
        p.functions[0].verified_tags = vec![None, Some(11), Some(11)];
        let kernel = prove_kernel(&p, 0, &[]).expect("checked copy");
        assert_eq!(kernel.parameter_tags(), [6]);
        assert_eq!(kernel.instructions, 3);
        // The body reads only the local, so both kernel forms must store it.
        let body = |p: &Program| {
            let fixed = crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap();
            let body = fixed.split("define internal").find(|body| body.contains("@uvm_aot_scalar_kernel_0("))
                .expect("kernel body").split("\n}").next().unwrap().to_owned();
            let load = body.find("load i32, ptr %r0").unwrap_or_else(|| panic!("unread argument\n{body}"));
            let store = body.find("ptr %r1\n").unwrap_or_else(|| panic!("missing copy\n{body}"));
            let value = body.find("mul i32").expect("product");
            assert!(load < store && store < value, "{body}");
            body
        };
        assert!(!body(&p).contains("flow0:"));

        p.constants = vec![Constant::Bool(true)];
        p.functions[0].registers = 4;
        p.functions[0].verified_tags = vec![None, Some(11), Some(11), Some(2)];
        p.functions[0].blocks = guard_program(vec![
            op(70, 1, 0, 11), op(0, 3, 0, 0), Operation::Branch { register: 3, when_false: 5 },
            op(60, 2, 1, 6 | 3 << 8 | 1 << 16), Operation::Return { register: 2 },
            op(3, 2, 1, 0), Operation::Return { register: 2 },
        ], 4, 1).functions.remove(0).blocks;
        assert!(prove_kernel(&p, 0, &[]).expect("branching checked copy").branching);
        assert!(body(&p).contains("flow0:"));
    }

    #[test]
    fn proven_numeric_entry_loads_both_arguments_at_the_checkpoint() {
        let mut program = guard_program(
            vec![op(6, 2, 0, 1), Operation::Return { register: 2 }], 3, 2,
        );
        assert!(fast_body(&program).contains("label %guard_fallback"));
        program.functions[0].verified_tags = vec![Some(1), Some(1), Some(1)];
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("fmul double"));
        assert!(fixed.contains("@uvm_aot_enter_scalars(ptr %ctx, i32 0, i32 3,"));
        assert!(!fixed.contains("call i32 @uvm_aot_try_get_"));
        assert!(!fixed.contains("@uvm_aot_fn_0_strict("));
        assert!(!fixed.contains("label %guard_fallback"));
    }

    #[test]
    fn typed_fixed_body_trusts_proven_entries_and_keeps_dynamic_operations_local() {
        let mut program = guard_program(
            vec![op(6, 2, 0, 1), Operation::Return { register: 2 }], 3, 2,
        );
        program.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
        for input in [Some(1), None] {
            program.functions[0].verified_tags = vec![input, Some(1), Some(1)];
            let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
            for forbidden in ["_strict", "guard_fallback", "uvm_aot_try_get_", "uvm_aot_enter_strict", "entry_0_tag", "entry_1_tag"] {
                assert!(!fixed.contains(forbidden), "{forbidden}");
            }
            assert_eq!(fixed.matches("define i32 @uvm_aot_fn_0(").count(), 1);
            let body = fixed.split_once("define i32 @uvm_aot_fn_0(").unwrap().1.split_once("\n}").unwrap().0;
            assert_eq!(body.contains("fmul double"), input.is_some(), "{body}");
            assert_eq!(body.contains("call i32 @uvm_aot_mul("), input.is_none());
            let dual = crate::emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
            assert!(dual.contains("define internal i32 @uvm_aot_fn_0_budgeted("));
            assert!(!dual.contains("guard_fallback"));
        }
    }

    #[test]
    fn opaque_numeric_inputs_use_the_checkpoint_but_keep_checked_fallback() {
        let mut program = guard_program(
            vec![op(6, 2, 0, 1), Operation::Return { register: 2 }], 3, 2,
        );
        program.functions[0].verified_tags = vec![None, Some(1), Some(1)];
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("@uvm_aot_enter_scalars(ptr %ctx, i32 0, i32 3,"));
        assert!(!fixed.contains("call i32 @uvm_aot_try_get_"));
        assert!(fixed.contains("label %entry_0_loaded, label %guard_fallback"));
        assert!(fixed.contains("label %entry_1_loaded, label %primitive_reload_trap"));
        assert!(fixed.contains("call i32 @uvm_aot_fn_0_strict("));
    }

    #[test]
    fn verified_effectful_return_reloads_only_on_success_without_replaying_call() {
        let mut program = guard_program(
            vec![
                Operation::Call { target: 1, destination: 0, arguments: 0 },
                constant(1),
                op(6, 2, 0, 1),
                Operation::Return { register: 2 },
            ], 3, 0,
        );
        program.functions.push(function(
            vec![constant(0), effect(0), Operation::Return { register: 0 }], 1,
        ));
        assert!(!fast_body(&program).contains("return_reload_0:"));
        program.functions[0].verified_tags = vec![Some(1), Some(1), Some(1)];
        let body = fast_body(&program);
        assert_eq!(body.matches("call i32 @uvm_aot_fn_1(ptr %ctx)").count(), 1);
        assert!(body.contains("label %return_reload_0, label %exception_0"));
        assert!(body.contains("fmul double"));
        assert!(!body.contains("call i32 @uvm_aot_mul("));
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert_eq!(fixed.matches("call i32 @uvm_aot_fn_1(ptr %ctx)").count(), 1);
        assert_eq!(fixed.matches("call i32 @uvm_aot_finish_call_scalar(").count(), 1);
        assert!(!fixed.contains("call i32 @uvm_aot_try_get_"));
        assert!(fixed.contains("select i1 %mixed_tag_0, i32 2, i32 %producer_0"));
    }

    #[test]
    fn non_number_operands_impose_no_number_guard() {
        // 'x' + a, b === null, c === undefined and d < null: strings, null and
        // undefined never make the other operand a Number candidate.
        let program = guard_program(
            vec![
                op(0, 4, 3, 0),
                op(4, 5, 4, 0),
                op(0, 6, 2, 0),
                op(9, 7, 1, 6),
                op(0, 8, 1, 0),
                op(9, 9, 8, 2),
                op(10, 10, 3, 6),
                op(18, 5, 0, 0),
                op(18, 7, 0, 0),
                op(18, 9, 0, 0),
                op(18, 10, 0, 0),
                op(0, 11, 0, 0),
                op(5, 12, 11, 11),
                Operation::Return { register: 12 },
            ],
            13,
            4,
        );
        assert_eq!(parameter_kinds(&program), [Kind::Dynamic; 4]);
        let body = fast_body(&program);
        assert!(!body.contains("%guard_"), "{body}");
        assert!(!body.contains("label %guard_fallback"), "{body}");
    }

    #[test]
    fn string_operand_propagates_through_moves_and_concatenation() {
        // t = 'x'; u = t; v = u + a; w = v + b: every ADD has a never-number
        // operand, so neither parameter is speculated to be a Number.
        let program = guard_program(
            vec![
                op(0, 2, 3, 0),
                op(3, 3, 2, 0),
                op(4, 4, 3, 0),
                op(4, 5, 4, 1),
                op(18, 5, 0, 0),
                Operation::Return { register: 5 },
            ],
            6,
            2,
        );
        assert_eq!(parameter_kinds(&program), [Kind::Dynamic; 2]);
    }

    #[test]
    fn addition_and_equality_speculate_only_from_a_numeric_operand() {
        // a + b and a === b alone require nothing; c + 1, d === 1 and e < f
        // (number comparisons) and g - h (arithmetic) still guard as Number.
        let program = guard_program(
            vec![
                op(4, 8, 0, 1),
                op(9, 9, 0, 1),
                op(0, 10, 0, 0),
                op(4, 11, 2, 10),
                op(9, 12, 3, 10),
                op(10, 13, 4, 5),
                op(5, 14, 6, 7),
                op(18, 8, 0, 0),
                op(18, 9, 0, 0),
                op(18, 11, 0, 0),
                op(18, 12, 0, 0),
                op(18, 13, 0, 0),
                Operation::Return { register: 14 },
            ],
            15,
            8,
        );
        let mut expected = vec![Kind::Dynamic, Kind::Dynamic];
        expected.extend([Kind::Number; 6]);
        assert_eq!(parameter_kinds(&program), expected);
    }

    #[test]
    fn accumulated_addition_requires_a_number_operand_through_the_loop() {
        // sum = 0; i = 0; while (i < n) { sum = sum + x; i = i + 1 }: the
        // accumulator is speculated to be a Number, so x is guarded too.
        let program = guard_program(
            vec![
                op(0, 2, 0, 0),
                op(0, 3, 0, 0),
                op(10, 4, 3, 0),
                Operation::Branch {
                    register: 4,
                    when_false: 8,
                },
                op(4, 2, 2, 1),
                op(0, 5, 0, 0),
                op(4, 3, 3, 5),
                Operation::Jump { target: 2 },
                Operation::Return { register: 2 },
            ],
            6,
            2,
        );
        assert_eq!(parameter_kinds(&program), [Kind::Number; 2]);
    }

    #[test]
    fn reused_register_keeps_each_values_requirement() {
        // Class setup recycles temporaries: r2 first holds the loop increment
        // 1.0, then the receiver. The increment's Number requirement must not
        // reach the receiver parameter r0 (it used to guard on every call).
        let operations = vec![
            op(0, 2, 0, 0),
            op(0, 3, 0, 0),
            op(4, 3, 3, 2),
            op(3, 2, 0, 0),
            op(18, 2, 0, 0),
            op(18, 3, 0, 0),
            Operation::Return { register: 3 },
        ];
        let program = guard_program(operations, 4, 1);
        let function = &program.functions[0];
        let values = Values::new(function);
        assert_ne!(values.written(0, 0), values.written(3, 0));
        assert_eq!(values.read(2, 2), Some(values.written(0, 0)));
        assert_eq!(values.read(4, 2), Some(values.written(3, 0)));
        assert_eq!(values.read(3, 0), values.entry(0));
        assert_eq!(parameter_kinds(&program), [Kind::Dynamic]);
        let body = fast_body(&program);
        assert!(!body.contains("label %guard_fallback"), "{body}");
    }

    /// The compiler's default-parameter prologue for `p = 2`, then p * 1.
    fn default_prologue(literal: usize, tail: Vec<Operation>) -> Vec<Operation> {
        let mut operations = vec![
            op(3, 1, 0, 0),
            op(0, 2, 1, 0),
            op(9, 3, 0, 2),
            Operation::Branch {
                register: 3,
                when_false: 6,
            },
            op(0, 4, literal, 0),
            op(3, 1, 4, 0),
        ];
        operations.extend(tail);
        operations
    }

    fn scaled() -> Vec<Operation> {
        vec![
            op(0, 5, 0, 0),
            op(6, 6, 1, 5),
            Operation::Return { register: 6 },
        ]
    }

    #[test]
    fn default_parameter_guard_accepts_undefined_and_applies_the_literal_natively() {
        let program = guard_program(default_prologue(4, scaled()), 7, 1);
        let function = &program.functions[0];
        let analysis = Analysis::with_kernels(&program, function, &[]).unwrap();
        assert_eq!(
            analysis.defaults,
            [DefaultParameter {
                register: 0,
                pc: 0,
                constant: 4
            }]
        );
        assert_eq!(analysis.kinds[0], Kind::Number);
        assert_eq!(analysis.kinds[3], Kind::Bool);
        assert_eq!(analysis.omitted[2], Some(0));
        // The prologue, including `p === undefined`, runs natively; only the
        // managed `undefined` literal is stored in the frame.
        assert_eq!(analysis.pure[..6], [true, false, true, true, true, true]);
        let body = fast_body(&program);
        // A Number continues; undefined takes the literal (2.0); anything else
        // (a string, a primitive, null, an absent argument) restarts strictly.
        assert!(body.contains("br i1 %guard_0_ok, label %guard_0_loaded, label %guard_0_absent"));
        assert!(body.contains("@uvm_aot_is_undefined(ptr %ctx, i32 0)"));
        assert!(
            body.contains("br i1 %guard_0_omitted, label %guard_0_default, label %guard_fallback")
        );
        assert!(body.contains("store double 0x4000000000000000, ptr %r0"));
        assert!(body.contains("load i1, ptr %omitted_0"));
        // The managed argument is never replaced: no store to register 0.
        assert!(!body.contains("@uvm_aot_set_number(ptr %ctx, i32 0,"));
        // Scalar kernels (native arguments) never recognize the prologue.
        assert_eq!(
            infer(&program, function, Proof::Kernel, &[], &[])[3],
            Kind::Dynamic
        );
    }

    #[test]
    fn default_parameter_prologue_requires_an_unwritten_parameter_with_matching_literal() {
        // The parameter is read again after the prologue.
        let mut reread = scaled();
        reread.insert(2, op(18, 0, 0, 0));
        // The parameter register is reassigned after the prologue.
        let mut written = scaled();
        written.insert(2, op(3, 0, 5, 0));
        // A Boolean literal (constant 5) for a Number parameter.
        let mut cases = vec![
            default_prologue(4, reread),
            default_prologue(4, written),
            default_prologue(5, scaled()),
        ];
        // A string literal initializer (constant 3).
        cases.push(default_prologue(3, scaled()));
        for operations in cases {
            let program = guard_program(operations, 7, 1);
            let function = &program.functions[0];
            let analysis = Analysis::with_kernels(&program, function, &[]);
            if let Some(analysis) = &analysis {
                assert!(analysis.defaults.is_empty());
                assert!(analysis.omitted.iter().all(Option::is_none));
            }
            let ir = crate::emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
            assert!(!ir.contains("call i32 @uvm_aot_is_undefined"));
        }
    }

    #[test]
    fn default_parameter_flag_is_omitted_when_the_comparison_stays_managed() {
        // The comparison's register is reused for a dynamic value, so the EQ
        // stays a managed operation reading the unchanged frame argument; the
        // guard still accepts undefined but records no flag.
        let mut tail = scaled();
        tail.insert(2, op(0, 3, 3, 0));
        tail.insert(3, op(18, 3, 0, 0));
        let program = guard_program(default_prologue(4, tail), 7, 1);
        let analysis = Analysis::with_kernels(&program, &program.functions[0], &[]).unwrap();
        assert_eq!(analysis.defaults.len(), 1);
        assert_eq!(analysis.omitted[2], None);
        let body = fast_body(&program);
        assert!(body.contains("@uvm_aot_is_undefined(ptr %ctx, i32 0)"));
        assert!(!body.contains("%omitted_0"));
    }

    #[test]
    fn number_guards_still_fall_back_for_real_non_numbers() {
        // a - 1 requires a Number: a string or undefined argument must restart
        // in strict code, which reproduces the interpreter's trap or result.
        let program = guard_program(
            vec![
                op(0, 1, 0, 0),
                op(5, 2, 0, 1),
                Operation::Return { register: 2 },
            ],
            3,
            1,
        );
        assert_eq!(parameter_kinds(&program), [Kind::Number]);
        let body = fast_body(&program);
        assert!(body.contains("br i1 %guard_0_ok, label %guard_0_loaded, label %guard_fallback"));
        assert!(!body.contains("uvm_aot_is_undefined"));
    }

    #[test]
    fn values_join_definitions_that_reach_one_live_read() {
        // if (c) x = 1 else x = 2; read x: one value. A catch register defined
        // on the exceptional edge is its own value.
        let mut function = function(
            vec![
                Operation::Branch {
                    register: 0,
                    when_false: 3,
                },
                op(0, 1, 0, 0),
                Operation::Jump { target: 4 },
                op(0, 1, 4, 0),
                op(18, 1, 0, 0),
                Operation::Call {
                    target: 0,
                    destination: 2,
                    arguments: 0,
                },
                Operation::Return { register: 2 },
                Operation::Return { register: 3 },
            ],
            4,
        );
        function.arity = 1;
        function.blocks[5].catch = Some(CatchTarget {
            block: 7,
            register: 3,
        });
        let values = Values::new(&function);
        assert_eq!(values.written(1, 0), values.written(3, 0));
        assert_eq!(values.read(4, 1), Some(values.written(1, 0)));
        assert_eq!(values.read(0, 0), values.entry(0));
        let caught = values.read(7, 3).unwrap();
        assert_ne!(Some(caught), values.entry(3));
        assert_ne!(caught, values.written(5, 0));
        assert!(values
            .definitions(&function)
            .iter()
            .any(|&(definition, value)| definition == Definition::Catch(0) && value == caught));
    }

    #[test]
    fn values_ignore_handlers_beyond_a_truncated_kernel_prefix() {
        // prove_kernel analyzes the prefix up to the first RETURN; a handler
        // block past it must not be indexed.
        let mut function = function(
            vec![
                Operation::Call {
                    target: 0,
                    destination: 1,
                    arguments: 0,
                },
                Operation::Return { register: 1 },
            ],
            3,
        );
        function.blocks[0].catch = Some(CatchTarget {
            block: 9,
            register: 2,
        });
        let values = Values::new(&function);
        assert_eq!(values.read(1, 1), Some(values.written(0, 0)));
        assert!(values
            .definitions(&function)
            .iter()
            .all(|(definition, _)| !matches!(definition, Definition::Catch(_))));
    }

    fn call(target: usize, destination: usize, first: usize, count: usize) -> Operation {
        Operation::Call {
            target,
            destination,
            arguments: first | count << 16,
        }
    }

    /// Functions 0..=2 are add(a, b) = a + b, sum3(a, b, c) = a + b + c and
    /// same(a, b) = a === b; `callers` (operations, registers, arity) follow.
    fn kernel_program(callers: Vec<(Vec<Operation>, usize, usize)>) -> Program {
        let helpers = vec![
            (
                vec![op(4, 2, 0, 1), Operation::Return { register: 2 }],
                3,
                2,
            ),
            (
                vec![
                    op(4, 3, 0, 1),
                    op(4, 4, 3, 2),
                    Operation::Return { register: 4 },
                ],
                5,
                3,
            ),
            (
                vec![op(9, 2, 0, 1), Operation::Return { register: 2 }],
                3,
                2,
            ),
        ];
        let mut program = guard_program(Vec::new(), 0, 0);
        program.functions = helpers
            .into_iter()
            .chain(callers)
            .map(|(operations, registers, arity)| {
                let mut function = function(operations, registers);
                function.arity = arity;
                function
            })
            .collect();
        program
    }

    #[test]
    fn addition_and_equality_helpers_stay_scalar_kernels_inlined_by_numeric_callers() {
        // s = 1; i = 1; while (i < 2) { s = add(s, i); s = sum3(s, i, 1); i += 1 }
        let program = kernel_program(vec![(
            vec![
                op(0, 0, 0, 0),
                op(0, 1, 0, 0),
                op(0, 6, 4, 0),
                op(10, 2, 1, 6),
                Operation::Branch {
                    register: 2,
                    when_false: 14,
                },
                op(3, 3, 0, 0),
                op(3, 4, 1, 0),
                call(0, 0, 3, 2),
                op(3, 3, 0, 0),
                op(3, 4, 1, 0),
                op(0, 5, 0, 0),
                call(1, 0, 3, 3),
                op(4, 1, 1, 5),
                Operation::Jump { target: 3 },
                Operation::Return { register: 0 },
            ],
            7,
            0,
        )]);
        let proof = kernels(&program);
        for (id, parameters) in [(0, 2), (1, 3), (2, 2)] {
            let kernel = proof[id]
                .as_ref()
                .expect("ADD/EQ helper is a scalar kernel");
            assert_eq!(kernel.parameters, vec![Kind::Number; parameters]);
            // Only the kernel rule makes these Numbers; callers need evidence.
            assert_eq!(kernel.required, vec![false; parameters]);
        }
        assert_eq!(proof[2].as_ref().unwrap().result, Kind::Bool);
        let analysis = Analysis::with_kernels(&program, &program.functions[3], &proof).unwrap();
        assert!(analysis.pure[7] && analysis.pure[11]);
        let ir = crate::emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
        let body = ir
            .split("define internal i32 @uvm_aot_fn_3_fast")
            .nth(1)
            .unwrap()
            .split("\n}\n")
            .next()
            .unwrap();
        assert!(
            body.contains("= call double @uvm_aot_scalar_kernel_0("),
            "{body}"
        );
        assert!(
            body.contains("= call double @uvm_aot_scalar_kernel_1("),
            "{body}"
        );
        assert!(!body.contains("@uvm_aot_prepare_call("), "{body}");
        for id in 0..3 {
            assert!(ir.contains(&format!("define i32 @uvm_aot_scalar_adapter_{id}(")));
        }
    }

    #[test]
    fn kernel_calls_guard_arguments_only_with_numeric_evidence() {
        let program = kernel_program(vec![
            // equal(p) = same(p, 1): the literal is evidence, so p is guarded.
            (
                vec![
                    op(3, 1, 0, 0),
                    op(0, 2, 0, 0),
                    call(2, 3, 1, 2),
                    Operation::Return { register: 3 },
                ],
                4,
                1,
            ),
            // greet(name) = add('x', name): a string argument, no guard.
            (
                vec![
                    op(0, 1, 3, 0),
                    op(3, 2, 1, 0),
                    op(3, 3, 0, 0),
                    call(0, 4, 2, 2),
                    Operation::Return { register: 4 },
                ],
                5,
                1,
            ),
            // pass(x, y) = add(x, y): unknown arguments, a managed call.
            (
                vec![
                    op(3, 2, 0, 0),
                    op(3, 3, 1, 0),
                    call(0, 4, 2, 2),
                    Operation::Return { register: 4 },
                ],
                5,
                2,
            ),
            // doubled(x, y) = add(x, y) * 2: the Number result is evidence.
            (
                vec![
                    op(3, 2, 0, 0),
                    op(3, 3, 1, 0),
                    call(0, 4, 2, 2),
                    op(0, 5, 4, 0),
                    op(6, 6, 4, 5),
                    Operation::Return { register: 6 },
                ],
                7,
                2,
            ),
            // chain(x, y, z) = add(x, y) + z: a managed call's result is not
            // speculated, so it cannot require the arguments it came from.
            (
                vec![
                    op(3, 3, 0, 0),
                    op(3, 4, 1, 0),
                    call(0, 5, 3, 2),
                    op(4, 6, 5, 2),
                    Operation::Return { register: 6 },
                ],
                7,
                3,
            ),
        ]);
        let proof = kernels(&program);
        let parameters = |id: usize| {
            let function = &program.functions[id];
            infer(&program, function, Proof::Function, &proof, &[])[..function.arity].to_vec()
        };
        assert_eq!(parameters(3), [Kind::Number]);
        assert_eq!(parameters(4), [Kind::Dynamic]);
        assert_eq!(parameters(5), [Kind::Dynamic; 2]);
        assert_eq!(parameters(6), [Kind::Number; 2]);
        assert_eq!(parameters(7), [Kind::Dynamic; 3]);
        // A kernel proof still requires every ADD/EQ operand: pass is a kernel
        // whose arguments its native callers check exactly.
        assert!(proof[3].is_some() && proof[5].is_some() && proof[6].is_some());
        assert!(proof[4].is_none());
        let ir = crate::emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
        let fast = |id: usize| {
            ir.split(&format!("define internal i32 @uvm_aot_fn_{id}_fast"))
                .nth(1)
                .map(|body| body.split("\n}\n").next().unwrap().to_string())
        };
        let equal = fast(3).unwrap();
        assert!(equal.contains("label %guard_fallback"), "{equal}");
        assert!(
            equal.contains("= call i1 @uvm_aot_scalar_kernel_2("),
            "{equal}"
        );
        if let Some(greet) = fast(4) {
            assert!(!greet.contains("label %guard_fallback"), "{greet}");
        }
        if let Some(pass) = fast(5) {
            assert!(!pass.contains("label %guard_fallback"), "{pass}");
        }
    }
}
