// uVM LLVM AOT backend. Project license not yet selected.
//! Compile verified uVM functions into LLVM functions and explicit control flow.
//! Dynamic value operations use shared runtime services through the AOT ABI;
//! generated code never fetches bytecode or enters an opcode dispatch loop.
mod integer;
pub mod ir;
mod primitive;
mod property;
mod scalar;

use ir::{CatchTarget, Operation, Program};
use std::fmt::Write;
use std::path::Path;

pub const MINIMUM_LLVM_MAJOR: u32 = 17;
pub const MAX_LLVM_BYTES: usize = 128 * 1024 * 1024;
const LLVM_SIZE_ERROR: &str = "generated LLVM IR exceeds 128 MiB";

fn operation_name(opcode: u8) -> Option<&'static str> {
    Some(match opcode {
        0 => "const",
        1 => "load_state",
        2 => "store_state",
        3 => "move",
        4 => "add",
        5 => "sub",
        6 => "mul",
        7 => "div",
        8 => "mod",
        9 => "eq",
        10 => "lt",
        11 => "le",
        12 => "not",
        13 => "neg",
        17 => "text",
        18 => "log",
        19 => "gpio_write",
        20 => "gpio_read",
        21 => "serial_read",
        22 => "serial_write",
        23 => "new_error",
        24 => "error_message",
        25 => "error_name",
        26 => "is_error",
        28 => "log_error",
        29 => "serial_data",
        30 => "buffer_length",
        31 => "buffer_get",
        32 => "buffer_text",
        34 => "gpio_handle",
        35 => "native_call",
        36 => "closure",
        37 => "cell",
        38 => "cell_get",
        39 => "cell_set",
        40 => "invoke",
        41 => "async_call",
        42 => "await",
        43 => "promise_new",
        44 => "promise_resolve",
        45 => "promise_reject",
        46 => "set_timer",
        47 => "clear_timer",
        48 => "date_now",
        49 => "monotonic_us",
        50 => "date_new",
        51 => "date_get",
        52 => "date_parse",
        53 => "date_utc",
        54 => "buffer_op",
        55 => "value_op",
        56 => "invoke_array",
        57 => "invoke_method",
        58 => "invoke_method_array",
        59 => "promise_op",
        60 => "primitive_op",
        61 => "generator_call",
        62 => "generator_start",
        63 => "generator_yield",
        64 => "generator_resume",
        _ => return None,
    })
}

fn checked_triple(triple: &str) -> Result<(), String> {
    if triple.is_empty()
        || triple.len() > 128
        || !triple
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-.".contains(&byte))
    {
        return Err(
            "target triple must contain only ASCII letters, digits, underscores, dots and hyphens"
                .into(),
        );
    }
    Ok(())
}

fn next_block(pc: usize, length: usize) -> String {
    if pc + 1 < length {
        format!("pc_{}", pc + 1)
    } else {
        "invalid_fallthrough".into()
    }
}

fn check_status(out: &mut String, status: &str, suffix: &str, next: &str) {
    writeln!(out, "  %ok_{suffix} = icmp eq i32 %{status}, 0\n  br i1 %ok_{suffix}, label %{next}, label %fail_{suffix}\nfail_{suffix}:\n  ret i32 %{status}").unwrap();
}

fn throw_status(
    out: &mut String,
    pc: usize,
    status: &str,
    catch: Option<CatchTarget>,
    next: Option<&str>,
) {
    let dispatch = format!("exception_{pc}");
    if let Some(next) = next {
        writeln!(out, "  %call_ok_{pc} = icmp eq i32 %{status}, 0\n  br i1 %call_ok_{pc}, label %{next}, label %{dispatch}\n{dispatch}:").unwrap();
    }
    if let Some(catch) = catch {
        writeln!(out, "  %thrown_{pc} = icmp eq i32 %{status}, 1\n  br i1 %thrown_{pc}, label %catch_{pc}, label %unhandled_{pc}\ncatch_{pc}:\n  %caught_{pc} = call i32 @uvm_aot_catch(ptr %ctx, i32 {})", catch.register).unwrap();
        check_status(
            out,
            &format!("caught_{pc}"),
            &format!("catch_{pc}"),
            &format!("pc_{}", catch.block),
        );
        writeln!(out, "unhandled_{pc}:\n  ret i32 %{status}").unwrap();
    } else {
        writeln!(out, "  ret i32 %{status}").unwrap();
    }
}

/// Emit opaque-pointer LLVM IR (LLVM 17 or newer). The target compiler supplies
/// the data layout. All public ABI integers have explicit widths on every CPU.
/// This function emits source text only. Structural checks do not authenticate
/// a caller-mutated fingerprint or replace full package verification. Building
/// trusted executable code requires an unmodified `Program::from_package` result
/// and the matching package; native attachment has a separate unsafe contract.
pub fn emit_llvm(program: &Program, triple: &str) -> Result<String, String> {
    emit_with_size_limit(program, triple, MAX_LLVM_BYTES)
}

fn emit_with_size_limit(program: &Program, triple: &str, limit: usize) -> Result<String, String> {
    program.validate()?;
    checked_triple(triple)?;
    match emit_llvm_inner(program, triple, true, limit) {
        Err(error) if error == LLVM_SIZE_ERROR => {
            // Optional specialization must not make a supported package fail
            // solely because it expanded the generated text. Keep the same
            // hard cap and retry the existing strict native control flow.
            emit_llvm_inner(program, triple, false, limit)
        }
        result => result,
    }
}

#[cfg(test)]
mod size_tests {
    use super::*;

    #[test]
    fn optional_native_expansion_falls_back_without_increasing_module_limit() {
        let mut program = Program {
            fingerprint: 0,
            abi_version: uvm_runtime::aot::ABI_VERSION,
            constants: vec![uvm_runtime::aot::Constant::Number(1.0)],
            functions: vec![ir::Function {
                name: "size fixture".into(),
                registers: 1,
                arity: 0,
                captures: 0,
                is_async: false,
                is_generator: false,
                receives_this: false,
                rest_index: None,
                modern_values: true,
                handlers: Vec::new(),
                blocks: vec![
                    ir::Block {
                        pc: 0,
                        operation: Operation::Value {
                            opcode: 0,
                            a: 0,
                            b: 0,
                            c: 0,
                        },
                        catch: None,
                    },
                    ir::Block {
                        pc: 1,
                        operation: Operation::Return { register: 0 },
                        catch: None,
                    },
                ],
            }],
        };
        // Exercise inter-function references across a package, not just an
        // isolated function whose wrapper could accidentally remain behind.
        let template = program.functions[0].clone();
        for id in 0..32 {
            let mut function = template.clone();
            if id < 31 {
                function.registers = 2;
                function.blocks.insert(
                    1,
                    ir::Block {
                        pc: 1,
                        operation: Operation::Call {
                            target: id + 1,
                            destination: 1,
                            arguments: 0,
                        },
                        catch: None,
                    },
                );
                function.blocks[2].pc = 2;
                function.blocks[2].operation = Operation::Return { register: 1 };
            }
            if id == 0 {
                program.functions[0] = function;
            } else {
                program.functions.push(function);
            }
        }
        let triple = "x86_64-pc-windows-msvc";
        let strict = emit_llvm_inner(&program, triple, false, MAX_LLVM_BYTES).unwrap();
        let limited = emit_with_size_limit(&program, triple, strict.len()).unwrap();
        assert_eq!(limited, strict);
        assert!(!limited.contains("define internal i32 @uvm_aot_fn_0_fast"));
        assert!(limited.contains("Native scalar specialization omitted"));
        assert!(limited.contains("call i32 @uvm_aot_fn_31(ptr %ctx)"));
        assert!(limited.contains("define i32 @uvm_aot_fn_31(ptr %ctx)"));
        assert!(!limited.contains("_strict(ptr %ctx"));
        assert_eq!(
            emit_with_size_limit(&program, triple, strict.len() - 1).unwrap_err(),
            LLVM_SIZE_ERROR
        );
    }
}

fn emit_llvm_inner(
    program: &Program,
    triple: &str,
    optimize: bool,
    limit: usize,
) -> Result<String, String> {
    let mut out = format!("; uVM LLVM AOT output. Project license not yet selected.\n; AOT ABI {}, program fingerprint {:016x}.\nsource_filename = \"uvm-aot\"\ntarget triple = \"{triple}\"\n\n", program.abi_version, program.fingerprint);
    if !optimize {
        out.push_str(
            "; Native scalar specialization omitted to preserve the LLVM module size limit.\n",
        );
    }
    out.push_str("declare i32 @uvm_aot_tick(ptr, i32, i32)\ndeclare i32 @uvm_aot_condition(ptr, i32)\ndeclare i32 @uvm_aot_return(ptr, i32)\ndeclare i32 @uvm_aot_throw(ptr, i32)\ndeclare i32 @uvm_aot_catch(ptr, i32)\ndeclare i32 @uvm_aot_prepare_call(ptr, i32, i32, i32)\ndeclare i32 @uvm_aot_finish_call(ptr, i32)\n");
    out.push_str("declare i32 @uvm_aot_resume_pc(ptr)\ndeclare i32 @uvm_aot_register_initialized(ptr, i32)\n");
    out.push_str("declare i32 @uvm_aot_fast_enabled(ptr)\ndeclare i32 @uvm_aot_enter_strict(ptr, i32)\ndeclare i32 @uvm_aot_checkpoint(ptr, i32, i32, i32)\ndeclare i32 @uvm_aot_set_number(ptr, i32, double)\ndeclare i32 @uvm_aot_set_bool(ptr, i32, i32)\ndeclare i32 @uvm_aot_try_get_number(ptr, i32, ptr)\ndeclare i32 @uvm_aot_try_get_bool(ptr, i32, ptr)\n");
    out.push_str("declare i32 @uvm_aot_set_primitive(ptr, i32, i32, i64)\ndeclare i32 @uvm_aot_try_get_primitive(ptr, i32, i32, ptr)\n");
    out.push_str("declare i32 @uvm_aot_call_depth(ptr)\ndeclare i32 @uvm_aot_call_depth_trap(ptr, i32, i32)\n");
    let property_kernels = property::kernels(program);
    if optimize && property_kernels.iter().any(Option::is_some) {
        writeln!(out, "; Verified own-data property kernels: {}\ndeclare i32 @uvm_aot_try_property_call(ptr, i32, i32, i32)\ndeclare i32 @uvm_aot_try_property_scalar(ptr, i32, i32, i32, i32, ptr)", property_kernels.iter().filter(|kernel| kernel.is_some()).count()).unwrap();
    }
    primitive::declarations(&mut out);
    for opcode in 0..=64 {
        if let Some(name) = operation_name(opcode) {
            writeln!(out, "declare i32 @uvm_aot_{name}(ptr, i32, i32, i32)").unwrap();
        }
    }
    let kernels = scalar::kernels(program);
    scalar::emit_kernels(&mut out, program, &kernels, optimize, limit)?;
    for (id, function) in program.functions.iter().enumerate() {
        let scalar = if optimize {
            scalar::Analysis::with_kernels(program, function, &kernels)
        } else {
            None
        };
        let name = if scalar.is_some() {
            writeln!(out, "\ndefine i32 @uvm_aot_fn_{id}(ptr %ctx) {{\nentry:\n  %fast = call i32 @uvm_aot_fast_enabled(ptr %ctx)\n  %enabled = icmp eq i32 %fast, 1\n  br i1 %enabled, label %fast_path, label %strict_path\nfast_path:\n  %native = call i32 @uvm_aot_fn_{id}_fast(ptr %ctx)\n  ret i32 %native\nstrict_path:\n  %strict = call i32 @uvm_aot_fn_{id}_strict(ptr %ctx)\n  ret i32 %strict\n}}").unwrap();
            format!("internal i32 @uvm_aot_fn_{id}_strict")
        } else {
            format!("i32 @uvm_aot_fn_{id}")
        };
        writeln!(
            out,
            "\ndefine {name}(ptr %ctx) {{\nentry:\n  %resume_pc = call i32 @uvm_aot_resume_pc(ptr %ctx)\n  switch i32 %resume_pc, label %invalid_resume ["
        )
        .unwrap();
        // A continuation re-enters native control flow directly. There is no
        // bytecode fetch, and the already-completed await is not charged again.
        for block in &function.blocks {
            writeln!(out, "    i32 {}, label %pc_{}", block.pc, block.pc).unwrap();
        }
        out.push_str("  ]\n");
        for block in &function.blocks {
            let pc = block.pc;
            let next = next_block(pc, function.blocks.len());
            writeln!(
                out,
                "pc_{pc}:\n  %tick_{pc} = call i32 @uvm_aot_tick(ptr %ctx, i32 {id}, i32 {pc})"
            )
            .unwrap();
            check_status(
                &mut out,
                &format!("tick_{pc}"),
                &format!("tick_{pc}"),
                &format!("op_{pc}"),
            );
            writeln!(out, "op_{pc}:").unwrap();
            match block.operation {
                Operation::Value { opcode, a, b, c } => {
                    let name =
                        operation_name(opcode).ok_or("control opcode in AOT value operation")?;
                    writeln!(out, "  %value_{pc} = call i32 @uvm_aot_{name}(ptr %ctx, i32 {a}, i32 {b}, i32 {c})").unwrap();
                    if matches!(opcode, 40..=43 | 56..=58 | 61..=64) {
                        // Application throws use the same catch/finally edge as
                        // ordinary calls. Suspension status 3 returns intact to
                        // the scheduler and never enters an exception handler.
                        throw_status(
                            &mut out,
                            pc,
                            &format!("value_{pc}"),
                            block.catch,
                            Some(&next),
                        );
                    } else {
                        check_status(
                            &mut out,
                            &format!("value_{pc}"),
                            &format!("value_{pc}"),
                            &next,
                        );
                    }
                }
                Operation::Jump { target } => {
                    writeln!(out, "  br label %pc_{target}").unwrap();
                }
                Operation::Branch {
                    register,
                    when_false,
                } => {
                    writeln!(out, "  %condition_{pc} = call i32 @uvm_aot_condition(ptr %ctx, i32 {register})\n  switch i32 %condition_{pc}, label %condition_trap_{pc} [\n    i32 0, label %pc_{when_false}\n    i32 1, label %{next}\n  ]\ncondition_trap_{pc}:\n  ret i32 2").unwrap();
                }
                Operation::Return { register } => {
                    writeln!(out, "  %return_{pc} = call i32 @uvm_aot_return(ptr %ctx, i32 {register})\n  ret i32 %return_{pc}").unwrap();
                }
                Operation::Throw { register } => {
                    writeln!(
                        out,
                        "  %throw_{pc} = call i32 @uvm_aot_throw(ptr %ctx, i32 {register})"
                    )
                    .unwrap();
                    throw_status(&mut out, pc, &format!("throw_{pc}"), block.catch, None);
                }
                Operation::Call {
                    target,
                    destination,
                    arguments,
                } => {
                    if optimize && property_kernels[target].is_some() {
                        property::emit_try(&mut out, pc, target, destination, arguments, &next);
                    }
                    writeln!(out, "  %prepare_{pc} = call i32 @uvm_aot_prepare_call(ptr %ctx, i32 {target}, i32 {destination}, i32 {arguments})").unwrap();
                    check_status(
                        &mut out,
                        &format!("prepare_{pc}"),
                        &format!("prepare_{pc}"),
                        &format!("call_{pc}"),
                    );
                    writeln!(out, "call_{pc}:\n  %callee_result_{pc} = call i32 @uvm_aot_fn_{target}(ptr %ctx)\n  %finish_{pc} = call i32 @uvm_aot_finish_call(ptr %ctx, i32 %callee_result_{pc})").unwrap();
                    throw_status(
                        &mut out,
                        pc,
                        &format!("finish_{pc}"),
                        block.catch,
                        Some(&next),
                    );
                }
            }
            if out.len() > limit {
                return Err(LLVM_SIZE_ERROR.into());
            }
        }
        // The verifier prohibits reachable fallthrough. Retaining an explicit
        // terminator also makes unreachable trailing bytecode well-formed IR.
        out.push_str("invalid_resume:\n  ret i32 2\ninvalid_fallthrough:\n  unreachable\n}\n");
        if let Some(analysis) = scalar {
            scalar::emit(
                &mut out,
                program,
                function,
                id,
                &analysis,
                &kernels,
                &property_kernels,
            );
        }
        if out.len() > limit {
            return Err(LLVM_SIZE_ERROR.into());
        }
    }
    Ok(out)
}

/// Emit the trusted host source for the same unmodified package-derived program
/// supplied to `emit_llvm`. This API cannot establish that an arbitrary path or
/// a caller-edited IR belongs to its copied fingerprint. The CLI validates the
/// package and derives both outputs together; other callers must do likewise.
pub fn emit_host(
    program: &Program,
    package_path: &Path,
    host_module: &Path,
) -> Result<String, String> {
    emit_host_with_registry(program, package_path, host_module, None)
}

pub fn emit_host_with_registry(
    program: &Program,
    package_path: &Path,
    host_module: &Path,
    registry_module: Option<&Path>,
) -> Result<String, String> {
    emit_host_with_registries(program, package_path, host_module, registry_module, None)
}

/// Emit a host with independent synchronous and asynchronous trusted registries.
pub fn emit_host_with_registries(
    program: &Program,
    package_path: &Path,
    host_module: &Path,
    registry_module: Option<&Path>,
    async_registry_module: Option<&Path>,
) -> Result<String, String> {
    let mut out = emit_registration_with_registries(
        program,
        package_path,
        registry_module,
        async_registry_module,
    )?;
    let host_module = host_module
        .to_str()
        .ok_or("host module path is not UTF-8")?;
    writeln!(out, "#[path = {host_module:?}]\nmod headless;\nfn main() {{ headless::embedded_main(compiled_package); }}").unwrap();
    Ok(out)
}

/// Emit a reusable package/native table factory for desktop or device hosts.
pub fn emit_registration(
    program: &Program,
    package_path: &Path,
    registry_module: Option<&Path>,
) -> Result<String, String> {
    emit_registration_with_registries(program, package_path, registry_module, None)
}

pub fn emit_registration_with_registries(
    program: &Program,
    package_path: &Path,
    registry_module: Option<&Path>,
    async_registry_module: Option<&Path>,
) -> Result<String, String> {
    emit_registration_impl(
        program,
        package_path,
        registry_module,
        async_registry_module,
        None,
    )
}

/// Emit a fixed MCU registration whose static hardware was checked on the host.
///
/// This emits text, not a proof that `program` and `package_path` match. A trusted
/// executable build must derive the unmodified program and full-byte identity
/// from the same snapshot loaded by the normal checked package reader, and link
/// that snapshot with its matching native object. The CLI's --fixed-firmware
/// path performs this validation. CRC32 detects accidental changes; it does not
/// authenticate untrusted input or permit bypassing the checked host loader.
pub fn emit_fixed_registration_with_registries(
    program: &Program,
    package_path: &Path,
    registry_module: Option<&Path>,
    async_registry_module: Option<&Path>,
    expected_length: usize,
    expected_crc32: u32,
) -> Result<String, String> {
    if !(16..=uvm_runtime::MAX_PACKAGE_BYTES).contains(&expected_length) {
        return Err("fixed firmware package length must be 16 bytes..8 MiB".into());
    }
    emit_registration_impl(
        program,
        package_path,
        registry_module,
        async_registry_module,
        Some((expected_length, expected_crc32)),
    )
}

/// Emit original exception records plus maximal protected PC segments. Native
/// synchronous throws branch directly to their compiled catch blocks; only an
/// asynchronous rejection consults this sparse flash table.
fn emit_fixed_execution(out: &mut String, program: &Program) -> Result<(), String> {
    out.push_str("static FIXED_EXECUTION: uvm_runtime::aot::FixedExecution = uvm_runtime::aot::FixedExecution {\n");
    writeln!(
        out,
        "    version: {}, abi_version: {}, fingerprint: {}u64, functions: &[",
        uvm_runtime::aot::FIXED_EXECUTION_VERSION,
        program.abi_version,
        program.fingerprint
    )
    .unwrap();
    let mut total_handlers = 0usize;
    for function in &program.functions {
        total_handlers += function.handlers.len();
        if total_handlers > 4096 {
            return Err("fixed AOT program exceeds 4096 handlers".into());
        }
        for handler in &function.handlers {
            if handler.start >= handler.end
                || handler.end > function.blocks.len()
                || handler.catch_pc >= function.blocks.len()
                || handler.register >= function.registers
                || (handler.start..handler.end).contains(&handler.catch_pc)
            {
                return Err("invalid fixed AOT exception handler".into());
            }
        }
        writeln!(
            out,
            "        uvm_runtime::aot::FixedFunction {{ instructions: {}, handlers: &[",
            function.blocks.len()
        )
        .unwrap();
        for handler in &function.handlers {
            writeln!(out, "            uvm_runtime::aot::Handler {{ start: {}, end: {}, catch_pc: {}, register: {} }},",
                handler.start, handler.end, handler.catch_pc, handler.register).unwrap();
        }
        out.push_str("        ], catches: &[\n");
        let mut segments: Vec<(usize, usize, usize)> = Vec::new();
        for block in &function.blocks {
            let Some(catch) = block.catch else { continue };
            let id = function
                .handlers
                .iter()
                .enumerate()
                .filter(|(_, handler)| handler.start <= block.pc && block.pc < handler.end)
                .min_by_key(|(_, handler)| handler.end - handler.start)
                .map(|(id, _)| id)
                .ok_or("fixed AOT catch has no verified handler")?;
            let handler = &function.handlers[id];
            if handler.catch_pc != catch.block || handler.register != catch.register {
                return Err("fixed AOT catch disagrees with verified handler".into());
            }
            if let Some(last) = segments
                .last_mut()
                .filter(|last| last.1 == block.pc && last.2 == id)
            {
                last.1 += 1;
            } else {
                segments.push((block.pc, block.pc + 1, id));
            }
        }
        if segments.len() > function.handlers.len().saturating_mul(2) {
            return Err("fixed AOT exception segments exceed the nesting bound".into());
        }
        for (start, end, handler) in segments {
            writeln!(out, "            uvm_runtime::aot::FixedCatch {{ start: {start}, end: {end}, handler: {handler} }},").unwrap();
        }
        out.push_str("        ] },\n");
    }
    out.push_str("    ],\n};\n");
    Ok(())
}

fn emit_registration_impl(
    program: &Program,
    package_path: &Path,
    registry_module: Option<&Path>,
    async_registry_module: Option<&Path>,
    fixed_identity: Option<(usize, u32)>,
) -> Result<String, String> {
    program.validate()?;
    let package_path = package_path.to_str().ok_or("package path is not UTF-8")?;
    let kernels = scalar::kernels(program);
    let property_kernels = property::kernels(program);
    let mut out = String::from("// uVM generated AOT registration. Project license not yet selected.\nuse uvm_runtime::{Package, aot::{CompiledProgram, Context, NativeFunction, RawScalar, ScalarKernel, PropertyKernel}};\n");
    if let Some(registry_module) = registry_module {
        let path = registry_module
            .to_str()
            .ok_or("native module path is not UTF-8")?;
        writeln!(out, "#[path = {path:?}]\nmod native_bindings;").unwrap();
    }
    if let Some(module) = async_registry_module {
        let path = module
            .to_str()
            .ok_or("async native module path is not UTF-8")?;
        writeln!(out, "#[path = {path:?}]\nmod native_async_bindings;").unwrap();
    }
    out.push_str("extern \"C\" {\n");
    for id in 0..program.functions.len() {
        writeln!(out, "    fn uvm_aot_fn_{id}(context: *mut Context) -> i32;").unwrap();
        if kernels[id].is_some() {
            writeln!(out, "    fn uvm_aot_scalar_adapter_{id}(arguments: *const RawScalar, result: *mut RawScalar) -> i32;").unwrap();
        }
    }
    out.push_str("}\n");
    if fixed_identity.is_some() {
        emit_fixed_execution(&mut out, program)?;
    }
    out.push_str("pub fn compiled_package() -> Result<(Package, CompiledProgram), String> {\n");
    let loader = if let Some((length, checksum)) = fixed_identity {
        let registry = if registry_module.is_some() {
            "native_bindings::BINDINGS"
        } else {
            "&[]"
        };
        let async_registry = if async_registry_module.is_some() {
            "native_async_bindings::BINDINGS"
        } else {
            "&[]"
        };
        format!("unsafe {{ Package::from_fixed_aot_execution_with_registries(bytes, {length}usize, {checksum}u32, &FIXED_EXECUTION, {registry}, {async_registry}) }}?")
    } else {
        match (registry_module.is_some(), async_registry_module.is_some()) {
            (true, true) => "Package::from_reader_with_registries(std::io::Cursor::new(bytes), native_bindings::BINDINGS, native_async_bindings::BINDINGS)?",
            (false, true) => "Package::from_reader_with_registries(std::io::Cursor::new(bytes), &[], native_async_bindings::BINDINGS)?",
            (true, false) => "Package::from_reader_with_registry(std::io::Cursor::new(bytes), native_bindings::BINDINGS)?",
            (false, false) => "Package::from_reader(std::io::Cursor::new(bytes))?",
        }.into()
    };
    if fixed_identity.is_some() {
        out.push_str("    // SAFETY: the trusted firmware builder fully validated the same immutable\n    // package snapshot before emitting native code. The full-byte identity\n    // below guards include_bytes! input replacement; it is not authentication.\n    // Static hardware and bytecode proofs run on the host; exception tables\n    // and executable identity are emitted above from that same verified IR.\n    // Bounded parsing, live operation checks and native ABI checks remain active.\n");
    }
    writeln!(out, "    if uvm_runtime::aot::ABI_VERSION != {} {{ return Err(\"AOT runtime ABI mismatch\".into()); }}\n    let bytes: &'static [u8] = include_bytes!({package_path:?});\n    let package = {loader};\n    let functions: Vec<NativeFunction> = vec![", program.abi_version).unwrap();
    for id in 0..program.functions.len() {
        writeln!(out, "        uvm_aot_fn_{id},").unwrap();
    }
    out.push_str("    ];\n    // SAFETY: the trusted build must derive this table and native object from\n    // an unmodified Program::from_package result for these exact package bytes.\n    // It must link the matching generated functions and runtime ABI. The public\n    // text emitters and fingerprint alone do not prove this requirement.\n");
    out.push_str("    let scalar_kernels = vec![\n");
    for (id, kernel) in kernels.iter().enumerate() {
        if let Some(kernel) = kernel {
            writeln!(out, "        Some(ScalarKernel {{ version: 2, parameters: &{:?}, result: {}, instructions: {}, return_pc: {}, depth: {}, invoke: uvm_aot_scalar_adapter_{id} }}),", kernel.parameter_tags(), kernel.result_tag(), kernel.instructions, kernel.return_pc, kernel.depth).unwrap();
        } else {
            out.push_str("        None,\n");
        }
    }
    out.push_str("    ];\n    let property_kernels: &'static [(u32, PropertyKernel)] = &[\n");
    for (id, kernel) in property_kernels.into_iter().enumerate() {
        if let Some(kernel) = kernel {
            writeln!(out, "        ({id}, PropertyKernel {{ version: {}, operation: {}, instructions: {}, operation_pc: {}, return_pc: {}, key_copies: {} }}),", kernel.version, kernel.operation, kernel.instructions, kernel.operation_pc, kernel.return_pc, kernel.key_copies).unwrap();
        }
    }
    writeln!(out, "    ];\n    let compiled = unsafe {{ CompiledProgram::new_with_kernels({}u64, functions, scalar_kernels, property_kernels) }};\n    Ok((package, compiled))\n}}", program.fingerprint).unwrap();
    Ok(out)
}
