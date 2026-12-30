// SilicTS fixed-firmware C callback specialization. Project license not selected.
use crate::{bindings, ir::Function, scalar, Operation, Program};
use std::fmt::Write;
use uvm_runtime::{Package, MAX_CALL_DEPTH};

// Trace the exact argument, never a source-level hint. Only follow moves in
// the same straight run as the closure. At a merge or an effect, decline.
fn origin(function: &Function, entries: &[bool], pc: usize, mut reg: usize) -> Option<usize> {
    for at in (0..pc).rev() {
        if entries[at + 1] { break; }
        match function.blocks[at].operation {
            Operation::Value { opcode: 36, a, b, c } if a == reg && c >> 16 == 0 => return Some(b),
            Operation::Value { opcode: 3, a, b, .. } if a == reg => reg = b,
            Operation::Value { opcode: 0 | 3, .. } if !function.blocks[at].changes(reg) => {}
            _ => break,
        }
    }
    None
}

// A native wrapper has one function address. Every call of this import,
// including cold paths, must name exactly the same noncapturing leaf.
fn target(program: &Program, import: usize, arity: usize) -> Option<usize> {
    let mut selected = None;
    for caller in &program.functions {
        let mut entries = None;
        for (pc, block) in caller.blocks.iter().enumerate() {
            let Operation::Value { opcode: 35, b, c, .. } = block.operation else { continue };
            if b != import { continue; }
            if c >> 16 != arity || caller.bindings.depth_bound? >= MAX_CALL_DEPTH {
                return None;
            }
            let entry = entries.get_or_insert_with(|| bindings::jump_targets(caller));
            let id = origin(caller, entry, pc, (c & 0xffff) + arity - 1)?;
            if selected.replace(id).is_some_and(|previous| previous != id) {
                return None;
            }
        }
    }
    selected
}

/// Emit only in production firmware with no instruction counter, debugger or
/// profiler. The caller provides candidate imports, never a callback target.
/// All bodies and their parameter/result tags come from verified scalar IR.
pub fn emit_plain_callbacks(
    llvm: &mut String,
    package: &Package,
    program: &Program,
    candidates: &[usize],
) {
    if candidates.is_empty() || llvm.contains("; Native scalar specialization omitted") { return; }
    let kernels = scalar::kernels(program);
    for &import in candidates {
        let Some(arity) = package.aot_plain_callback_arity(import) else { continue };
        let Some(id) = target(program, import, arity) else { continue };
        let Some(Some(kernel)) = kernels.get(id) else { continue };
        let function = &program.functions[id];
        if function.captures != 0 || function.arity != 1 || kernel.depth != 1
            || kernel.branching || kernel.parameter_tags() != [6] || kernel.result_tag() != 6
        {
            continue;
        }
        let cc = kernel.convention();
        writeln!(llvm, "\n; Verified C callback for native import {import}, function {id}
define i32 @silicts_ffi_leaf_{import}(i32 %input) {{
entry:
  %output = call {cc}i32 @uvm_aot_scalar_kernel_{id}(i32 %input)
  ret i32 %output
}}").unwrap();
    }
}
