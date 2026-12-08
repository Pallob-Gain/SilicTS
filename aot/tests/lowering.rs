// uVM AOT validation and LLVM syntax checks. Project license not yet selected.
use std::path::PathBuf;
use std::process::Command;
use uvm_aot::{
    emit_host, emit_llvm,
    ir::{Operation, Program},
};
use uvm_runtime::aot::{self, Function, Handler, Instruction};

fn source(code: &[(u8, usize, usize, usize)]) -> aot::Program {
    aot::Program {
        abi_version: aot::ABI_VERSION,
        fingerprint: 0x1234,
        constants: vec![aot::Constant::Null],
        functions: vec![Function {
            name: "fixture".into(),
            registers: 4,
            arity: 0,
            captures: 0,
            is_async: false,
            is_generator: false,
            receives_this: false,
            rest_index: None,
            modern_values: false,
            code: code
                .iter()
                .map(|&(opcode, a, b, c)| Instruction { opcode, a, b, c })
                .collect(),
            handlers: vec![],
            handler_at: vec![None; code.len()],
        }],
    }
}

#[test]
fn invalid_ir_cannot_reach_the_native_backend() {
    assert!(Program::lower(source(&[(255, 0, 0, 0)]))
        .unwrap_err()
        .contains("opcode"));
    assert!(Program::lower(source(&[(14, 0, 0, 1)]))
        .unwrap_err()
        .contains("branch target"));
    assert!(Program::lower(source(&[(33, 0, 1, 0)]))
        .unwrap_err()
        .contains("call target"));
    assert!(Program::lower(source(&[(16, 4, 0, 0)]))
        .unwrap_err()
        .contains("operand"));
    let mut wrong_abi = source(&[(16, 0, 0, 0)]);
    wrong_abi.abi_version += 1;
    assert!(Program::lower(wrong_abi).unwrap_err().contains("ABI"));
    let mut wrong_handler = source(&[(27, 0, 0, 0)]);
    wrong_handler.functions[0].handler_at[0] = Some(0);
    assert!(Program::lower(wrong_handler)
        .unwrap_err()
        .contains("handler index"));
}

#[test]
fn lowering_retains_exception_edges_and_original_instruction_positions() {
    let mut input = source(&[(33, 0, 0, 0), (27, 1, 0, 0), (16, 2, 0, 0)]);
    input.functions[0].handlers.push(Handler {
        start: 0,
        end: 2,
        catch_pc: 2,
        register: 2,
    });
    input.functions[0].handler_at = vec![Some(0), Some(0), None];
    let output = Program::lower(input).unwrap();
    assert_eq!(
        output.functions[0].blocks[0].operation,
        Operation::Call {
            target: 0,
            destination: 0,
            arguments: 0
        }
    );
    assert_eq!(
        output.functions[0].blocks[1].operation,
        Operation::Throw { register: 1 }
    );
    for (pc, block) in output.functions[0].blocks.iter().enumerate() {
        assert_eq!(block.pc, pc);
        if pc < 2 {
            let catch = block.catch.unwrap();
            assert_eq!((catch.block, catch.register), (2, 2));
        } else {
            assert!(block.catch.is_none());
        }
    }
}

#[test]
fn target_and_generated_host_paths_cannot_inject_source() {
    let program = Program::lower(source(&[(16, 0, 0, 0)])).unwrap();
    for triple in ["", "x86_64\"\ndefine", "x86_64 pc", "x86_64/unknown", "λ"] {
        assert!(emit_llvm(&program, triple).is_err());
    }
    let text = emit_host(
        &program,
        std::path::Path::new("C:\\path with spaces\\file\".uvm"),
        std::path::Path::new("host.rs"),
    )
    .unwrap();
    assert!(text.contains("include_bytes!(\"C:\\\\path with spaces\\\\file\\\".uvm\")"));
    assert!(text.contains("Package::from_reader"));
}

#[test]
fn public_edited_ir_is_rechecked_before_either_output_is_emitted() {
    let original = Program::lower(source(&[(0, 0, 0, 0), (16, 0, 0, 0)])).unwrap();
    let check = |program: &Program| {
        assert!(emit_llvm(program, "x86_64-pc-windows-msvc").is_err());
        assert!(emit_host(
            program,
            std::path::Path::new("input.uvm"),
            std::path::Path::new("host.rs")
        )
        .is_err());
    };
    let mut program = original.clone();
    program.functions[0].blocks[0].pc = usize::MAX;
    check(&program);
    let mut program = original.clone();
    program.functions[0].blocks[0].operation = Operation::Branch {
        register: 0,
        when_false: usize::MAX,
    };
    check(&program);
    let mut program = original.clone();
    program.functions[0].blocks[0].operation = Operation::Call {
        target: 0,
        destination: 0,
        arguments: usize::MAX,
    };
    check(&program);
    let mut program = original.clone();
    program.functions[0].blocks[0].operation = Operation::Value {
        opcode: 14,
        a: 0,
        b: 0,
        c: 0,
    };
    check(&program);
    let mut program = original.clone();
    program.functions[0].blocks[1].operation = Operation::Value {
        opcode: 0,
        a: 0,
        b: 0,
        c: 0,
    };
    check(&program);
    let mut program = original;
    program.functions[0].blocks.clear();
    check(&program);
}

#[test]
fn aggregate_instruction_limit_applies_to_public_views() {
    let mut program = source(&[(14, 0, 0, 0)]);
    program.functions[0].code = vec![
        Instruction {
            opcode: 14,
            a: 0,
            b: 0,
            c: 0
        };
        65536
    ];
    program.functions[0].handler_at = vec![None; 65536];
    program.functions.push(program.functions[0].clone());
    program
        .functions
        .push(source(&[(16, 0, 0, 0)]).functions.remove(0));
    assert!(Program::lower(program)
        .unwrap_err()
        .contains("executable package limit"));
}

#[test]
fn async_metadata_and_capture_windows_are_checked_before_emission() {
    assert!(Program::lower(source(&[(42, 0, 1, 0), (16, 0, 0, 0)]))
        .unwrap_err()
        .contains("async function"));
    let mut invalid = source(&[(36, 0, 0, 0), (16, 0, 0, 0)]);
    invalid.functions[0].arity = 1;
    invalid.functions[0].captures = 1;
    assert!(Program::lower(invalid)
        .unwrap_err()
        .contains("capture count"));
    assert!(Program::lower(source(&[(41, 0, 0, 0), (16, 0, 0, 0)]))
        .unwrap_err()
        .contains("async call"));
    assert!(
        Program::lower(source(&[(46, 0, 0, 3 << 16), (16, 0, 0, 0)]))
            .unwrap_err()
            .contains("timer mode")
    );
    assert!(Program::lower(source(&[(51, 0, 0, 12), (16, 0, 0, 0)]))
        .unwrap_err()
        .contains("Date accessor"));
}

#[test]
fn generator_yield_raw_flag_and_resume_registers_are_checked_before_emission() {
    let fixture = |c| {
        let mut input = source(&[(62, 0, 0, 0), (0, 0, 0, 0), (63, 1, 0, c), (16, 2, 0, 0)]);
        input.functions[0].is_generator = true;
        input
    };
    for c in [2, (1 << 16) | 2] {
        let program = Program::lower(fixture(c)).unwrap();
        let llvm = emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
        assert!(llvm.contains(&format!(
            "call i32 @uvm_aot_generator_yield(ptr %ctx, i32 1, i32 0, i32 {c})"
        )));
    }
    for c in [(2 << 16) | 2, 0x80000002, 0xffffffff, 4, (1 << 16) | 4, 1, (1 << 16) | 1] {
        assert!(Program::lower(fixture(c)).is_err(), "invalid yield operand {c:#x}");
    }
}

#[test]
fn generator_throw_edges_cannot_hide_reachable_catch_fallthrough() {
    for (opcode, b, c) in [(61, 1, 0), (64, 0, 2 << 16)] {
        let mut input = source(&[(opcode, 0, b, c), (16, 0, 0, 0), (0, 1, 0, 0)]);
        input.functions[0].handlers.push(Handler {
            start: 0,
            end: 1,
            catch_pc: 2,
            register: 2,
        });
        input.functions[0].handler_at[0] = Some(0);
        let mut generator = source(&[(62, 0, 0, 0), (16, 0, 0, 0)]).functions.remove(0);
        generator.is_generator = true;
        input.functions.push(generator);
        assert!(
            Program::lower(input).unwrap_err().contains("reachable AOT function fallthrough"),
            "generator opcode {opcode} must retain its exception successor"
        );
    }
}

#[test]
fn native_continuations_resume_in_compiled_blocks_and_preserve_throw_edges() {
    let mut input = source(&[(42, 0, 1, 0), (16, 0, 0, 0), (16, 2, 0, 0)]);
    input.functions[0].is_async = true;
    input.functions[0].handlers.push(Handler {
        start: 0,
        end: 1,
        catch_pc: 2,
        register: 2,
    });
    input.functions[0].handler_at[0] = Some(0);
    let program = Program::lower(input).unwrap();
    let text = emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
    assert!(text.contains("%resume_pc = call i32 @uvm_aot_resume_pc(ptr %ctx)"));
    assert!(text.contains("i32 1, label %pc_1"));
    assert!(text.contains("call i32 @uvm_aot_await(ptr %ctx, i32 0, i32 1, i32 0)"));
    assert!(text.contains("%thrown_0 = icmp eq i32 %value_0, 1"));
    assert!(text.contains("ret i32 %value_0"));
    assert!(!text.contains("interpret"));
}

#[test]
fn buffer_operation_windows_are_validated_and_use_the_fixed_runtime_export() {
    let program = Program::lower(source(&[(54, 1, 0, 1 << 16), (16, 1, 0, 0)])).unwrap();
    let llvm = emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
    assert!(llvm.contains("call i32 @uvm_aot_buffer_op(ptr %ctx, i32 1, i32 0, i32 65536)"));
    assert!(!llvm.contains("interpret"));
    assert!(!llvm.contains("%thrown_0"));

    for (operation, window) in [
        (31, 1 << 16),      // Unknown suboperation.
        (0, 0),             // ArrayBuffer allocation requires one argument.
        (0, 2 << 16),       // Reject excessive arguments as well as missing ones.
        (0, (1 << 16) | 4), // Argument window exceeds the four registers.
        (18, 0),            // Concatenation always includes the optional length slot.
        (18, 33 << 16),     // Call-window bound also applies to concatenation.
    ] {
        let error = Program::lower(source(&[(54, 0, operation, window), (16, 0, 0, 0)]));
        assert!(
            error.is_err(),
            "accepted buffer operation {operation}, window {window}"
        );
    }

    // Public IR is mutable; validation must run again at the emission boundary.
    let mut edited = program;
    edited.functions[0].blocks[0].operation = Operation::Value {
        opcode: 54,
        a: 1,
        b: 0,
        c: 0,
    };
    assert!(emit_llvm(&edited, "x86_64-pc-windows-msvc").is_err());
}

#[test]
fn ordinary_values_and_method_metadata_are_verified_and_use_native_helpers() {
    let mut input = source(&[
        (55, 0, 40, 1 << 16),
        (57, 1, 0, 1 << 16),
        (58, 2, 0, 2 << 16),
        (16, 2, 0, 0),
        (16, 3, 0, 0),
    ]);
    input.functions[0].modern_values = true;
    input.functions[0].handlers.push(Handler {
        start: 1,
        end: 3,
        catch_pc: 4,
        register: 3,
    });
    input.functions[0].handler_at[1] = Some(0);
    input.functions[0].handler_at[2] = Some(0);
    let program = Program::lower(input.clone()).unwrap();
    let llvm = emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
    assert!(llvm.contains("@uvm_aot_value_op"));
    assert!(llvm.contains("@uvm_aot_invoke_method_array"));
    assert!(llvm.contains("%thrown_1"));
    assert!(llvm.contains("%thrown_2"));
    assert!(!llvm.contains("interpret"));
    let mut invalid = input.clone();
    invalid.functions[0].modern_values = false;
    assert!(Program::lower(invalid).is_err());
    for (opcode, b, c) in [
        (55, 999, 1 << 16),
        (55, 40, 2 << 16),
        (56, 0, 4),
        (57, 0, 0),
        (58, 0, 1 << 16),
    ] {
        let mut invalid = input.clone();
        invalid.functions[0].code[0] = Instruction { opcode, a: 0, b, c };
        assert!(Program::lower(invalid).is_err());
    }
    let mut invalid = input.clone();
    invalid.functions[0].receives_this = true;
    assert!(Program::lower(invalid).is_err());
    let mut invalid = input;
    invalid.functions[0].rest_index = Some(0);
    assert!(Program::lower(invalid).is_err());
}

#[test]
fn promise_operation_metadata_is_checked_before_native_emission() {
    let mut input = source(&[(59, 1, 2, 1 << 16), (16, 1, 0, 0)]);
    input.functions[0].modern_values = true;
    let program = Program::lower(input.clone()).unwrap();
    let llvm = emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
    assert!(llvm.contains("call i32 @uvm_aot_promise_op(ptr %ctx, i32 1, i32 2, i32 65536)"));
    assert!(!llvm.contains("%thrown_0")); // Handlers are scheduled, not invoked by registration.
    for (kind, args) in [(0, 1 << 16), (1, 1 << 16), (6, 1 << 16), (2, 0)] {
        let mut invalid = input.clone();
        invalid.functions[0].code[0].b = kind;
        invalid.functions[0].code[0].c = args;
        assert!(Program::lower(invalid).is_err());
    }
    input.functions[0].modern_values = false;
    assert!(Program::lower(input).is_err());
}

/// This test is enabled by the same pinned toolchain used by the CLI. Running
/// LLVM's parser and verifier catches malformed SSA, duplicate labels, and
/// invalid control flow rather than asserting only on generated text fragments.
#[test]
fn llvm_verifies_all_opcode_lowerings_and_exception_paths() {
    let Some(clang) = std::env::var_os("UVM_CLANG") else {
        return;
    };
    let operations: Vec<_> = (0..=54)
        .map(|opcode| {
            (
                opcode,
                0,
                usize::from(opcode == 33),
                if matches!(opcode, 53 | 54) {
                    1 << 16
                } else {
                    0
                },
            )
        })
        .collect();
    let mut input = source(&operations);
    input.functions[0].is_async = true;
    input
        .functions
        .push(source(&[(16, 0, 0, 0)]).functions.remove(0));
    input.functions[0].handlers.push(Handler {
        start: 0,
        end: 54,
        catch_pc: 16,
        register: 0,
    });
    input.functions[0].handler_at = vec![Some(0); 55];
    input.functions[0].handler_at[54] = None;
    let program = Program::lower(input).unwrap();
    let triple = if cfg!(windows) {
        "x86_64-pc-windows-msvc"
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            "aarch64-apple-darwin"
        } else {
            "x86_64-apple-darwin"
        }
    } else if cfg!(target_arch = "aarch64") {
        "aarch64-unknown-linux-gnu"
    } else {
        "x86_64-unknown-linux-gnu"
    };
    let directory: PathBuf =
        std::env::temp_dir().join(format!("uvm-aot-llvm-test-{}", std::process::id()));
    std::fs::create_dir_all(&directory).unwrap();
    let source = directory.join("all-operations.ll");
    let object = directory.join(if cfg!(windows) {
        "all-operations.obj"
    } else {
        "all-operations.o"
    });
    std::fs::write(&source, emit_llvm(&program, triple).unwrap()).unwrap();
    let output = Command::new(clang)
        .args(["-c", "-x", "ir", "-O2"])
        .arg(&source)
        .arg("-o")
        .arg(&object)
        .output()
        .unwrap();
    // Delete only this test's named files; leave the directory for parallel tests.
    let _ = std::fs::remove_file(&source);
    let _ = std::fs::remove_file(&object);
    assert!(
        output.status.success(),
        "LLVM rejected the module:\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}
