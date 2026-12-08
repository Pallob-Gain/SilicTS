// uVM AOT control-flow representation. Project license not yet selected.
// This representation contains language operations and verified register IDs;
// no target register, machine instruction, LLVM value, or SDK API name occurs.
use uvm_runtime::{aot, Package};

pub const MAX_INSTRUCTIONS: usize = uvm_runtime::MAX_EXECUTABLE_BYTES / 8;

fn argument_window(window: usize, registers: usize) -> Result<usize, String> {
    if window > u32::MAX as usize {
        return Err("invalid AOT argument window".into());
    }
    let count = window >> 16;
    let first = window & 0xffff;
    if count > uvm_runtime::MAX_CALL_ARGUMENTS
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

#[derive(Clone, Debug)]
pub struct Function {
    pub name: String,
    pub registers: usize,
    pub arity: usize,
    pub captures: usize,
    pub is_async: bool,
    pub is_generator: bool,
    pub receives_this: bool,
    pub rest_index: Option<usize>,
    pub modern_values: bool,
    pub blocks: Vec<Block>,
    /// Original verified handlers; fixed firmware emits these as shared flash
    /// metadata, with a sparse map derived from each block's proven catch edge.
    pub handlers: Vec<aot::Handler>,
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
    pub fn from_package(package: &Package) -> Result<Self, String> {
        Self::lower(package.aot_ir())
    }

    /// Construct target-independent control flow from an owned inspection view.
    /// Structural checks do not reproduce package validation or authenticate the
    /// fingerprint. Executable builds must use an unmodified `from_package`
    /// result with the identical package used to create that result.
    pub fn lower(program: aot::Program) -> Result<Self, String> {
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
                if a >= function.registers || b > u16::MAX as usize || c > u32::MAX as usize {
                    return Err("invalid AOT instruction operand".into());
                }
                let operation = match opcode {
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
                    0..=64 => Operation::Value { opcode, a, b, c },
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
                captures: function.captures,
                is_async: function.is_async,
                    is_generator: function.is_generator,
                receives_this: function.receives_this,
                rest_index: function.rest_index,
                modern_values: function.modern_values,
                handlers: function.handlers.clone(),
                blocks,
            });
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
        if self.abi_version != aot::ABI_VERSION {
            return Err("unsupported uVM AOT runtime ABI".into());
        }
        if self.functions.len() > 4096 {
            return Err("AOT program exceeds 4096 functions".into());
        }
        for constant in &self.constants {
            if let aot::Constant::Primitive { kind, bits } = constant {
                if !crate::primitive::valid_constant(*kind, *bits) {
                    return Err("invalid AOT primitive constant".into());
                }
            }
        }
        let mut instructions = 0;
        let mut names = 0;
        for function in &self.functions {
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
                || (!function.modern_values
                    && (function.receives_this || function.rest_index.is_some()))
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
                        if !matches!(opcode, 0..=13 | 17..=26 | 28..=32 | 34..=64) {
                            return Err("unsupported AOT value operation".into());
                        }
                        register(a)?;
                        if b > u16::MAX as usize || c > u32::MAX as usize {
                            return Err("invalid AOT instruction operand".into());
                        }
                        if matches!(opcode, 3..=13 | 17 | 23..=26 | 30..=32 | 37..=40 | 42..=46 | 50..=52)
                            && !(opcode == 37 && b == u16::MAX as usize)
                        {
                            register(b)?;
                        }
                        if matches!(opcode, 4..=11 | 31) {
                            register(c)?;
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
                            if opcode == 41
                                && (!callee.is_async
                                    || callee.captures != 0
                                    || count != callee.arity)
                            {
                                return Err("invalid AOT async call target or arguments".into());
                            }
                        }
                        if opcode == 42 && !function.is_async {
                            return Err("AOT await requires an async function".into());
                        }
                        if matches!(opcode, 37..=39 | 42..=45 | 50 | 52) && c != 0 {
                            return Err("invalid AOT reserved operand".into());
                        }
                        if matches!(opcode, 47..=49) && (b != 0 || c != 0) {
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
                            if !uvm_runtime::valid_buffer_operation(b, count) {
                                return Err("invalid AOT buffer operation or argument count".into());
                            }
                        }
                        if opcode == 55 {
                            let count = argument_window(c, function.registers)?;
                            if !function.modern_values
                                || !uvm_runtime::valid_value_operation(b, count)
                            {
                                return Err(
                                    "invalid AOT ordinary value operation or argument count".into(),
                                );
                            }
                        }
                        if matches!(opcode, 56..=58) {
                            if !function.modern_values {
                                return Err("library calls require UVM13".into());
                            }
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
                            if !function.modern_values
                                || !uvm_runtime::valid_promise_operation(b, count)
                            {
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
                        if opcode == 64 && (b > 2 || argument_window(c, function.registers)? != 2) { return Err("invalid generator resume".into()); }
                        if opcode == 60 {
                            register(b)?;
                            let (kind, operation, right) = crate::primitive::decode(c);
                            if !(1..=10).contains(&kind)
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
                        if callee.is_async || callee.is_generator || callee.captures != 0 || count != callee.arity {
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
                    Operation::Return { .. } => {}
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
