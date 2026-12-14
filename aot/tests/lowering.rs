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
fn poll_is_a_counted_conditional_site_not_a_runtime_opcode() {
    let program = Program::lower(source(&[(65, 0, 0, 0), (14, 0, 0, 0)])).unwrap();
    assert_eq!(program.functions[0].blocks[0].operation, Operation::Poll);
    let dual = emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
    assert!(dual.contains("call i32 @uvm_aot_tick(ptr %ctx, i32 0, i32 0)"));
    let fixed = uvm_aot::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
    assert!(fixed.contains("icmp ugt i32 %before_0, 254"));
    assert!(fixed.contains("add i32 %old_count_0, 2"));
    assert_eq!(fixed.matches("call i32 @uvm_aot_checkpoint(").count(), 1);
    assert!(!fixed.contains("call i32 @uvm_aot_tick("));
    assert!(!fixed.contains("uvm_aot_poll"));
    for invalid in [(65, 1, 0, 0), (65, 0, 1, 0), (65, 0, 0, 1)] {
        assert!(Program::lower(source(&[invalid, (16, 0, 0, 0)])).is_err());
    }
}

#[test]
fn panic_is_terminal_and_not_an_exception_even_with_one_register() {
    let mut input = source(&[(66, 2, 0, 0)]);
    input.functions[0].registers = 1; // a is a kind, not a register.
    let program = Program::lower(input).unwrap();
    assert_eq!(program.functions[0].blocks[0].operation, Operation::Panic { kind: 2 });
    let llvm = emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
    assert!(llvm.contains("call i32 @uvm_aot_tick(ptr %ctx, i32 0, i32 0)"));
    assert!(llvm.contains("ret i32 %panic_0"));
    let fixed = uvm_aot::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
    assert!(fixed.contains("call i32 @uvm_aot_panic(ptr %ctx, i32 2, i32 0, i32 0)"));
    assert!(fixed.contains("store i32 %panic_0, ptr %exit_status"));
    assert!(fixed.contains("call void @uvm_aot_account"));
    assert!(!fixed.contains("call i32 @uvm_aot_catch"));
    assert!(Program::lower(source(&[(66, 3, 0, 0)])).is_ok());
    for bad in [(66, 0, 0, 0), (66, 4, 0, 0), (66, 1, 1, 0), (66, 2, 0, 1)] {
        assert!(Program::lower(source(&[bad])).is_err(), "{bad:?}");
    }
}

#[test]
fn non_null_checks_are_counted_and_only_verified_presence_skips_the_call() {
    let mut input = source(&[(0, 0, 0, 0), (67, 0, 0, 0), (16, 0, 0, 0)]);
    input.constants[0] = aot::Constant::Number(0.0);
    let mut program = Program::lower(input).unwrap();
    let triple = "x86_64-pc-windows-msvc";
    // A mutable inspection snapshot carries no presence proof.
    let fixed = uvm_aot::emit_fixed_llvm(&program, triple).unwrap();
    assert!(fixed.contains("store i32 1, ptr %position_pc"));
    assert!(fixed.contains("call i32 @uvm_aot_unwrap(ptr %ctx, i32 0, i32 0, i32 0)"));
    assert!(!fixed.contains("%thrown_1"));
    program.functions[0].blocks[1].operation = Operation::ProvenUnwrap;
    let fixed = uvm_aot::emit_fixed_llvm(&program, triple).unwrap();
    assert!(!fixed.contains("@uvm_aot_unwrap"));
    assert!(fixed.contains("add i32 %old_count_0, 2"));
    let strict = emit_llvm(&program, triple).unwrap();
    assert!(strict.contains("call i32 @uvm_aot_tick(ptr %ctx, i32 0, i32 1)"));
    assert!(!strict.contains("@uvm_aot_unwrap"));
    for bad in [(67, 4, 0, 0), (67, 0, 1, 0), (67, 0, 0, 1)] {
        assert!(Program::lower(source(&[bad, (16, 0, 0, 0)])).is_err(), "{bad:?}");
    }
}

#[test]
fn live_tag_checks_keep_their_pc_and_box_uses_move() {
    let mut input = source(&[
        (69, 1, 0, 0),
        (68, 2, 1, 1 << 15),
        (15, 2, 0, 5),
        (70, 3, 1, 15),
        (16, 3, 0, 0),
        (16, 0, 0, 0),
    ]);
    input.functions[0].arity = 1;
    let program = Program::lower(input).unwrap();
    // A raw inspection view cannot authorize elision, even with a guard.
    assert_eq!(program.functions[0].blocks[0].operation, Operation::Value { opcode: 3, a: 1, b: 0, c: 0 });
    let fixed = uvm_aot::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
    assert!(fixed.contains("call i32 @uvm_aot_move(ptr %ctx, i32 1, i32 0, i32 0)"));
    assert!(fixed.contains("call i32 @uvm_aot_tag_test(ptr %ctx, i32 2, i32 1, i32 32768)"));
    assert!(fixed.contains("store i32 3, ptr %position_pc"));
    assert!(fixed.contains("call i32 @uvm_aot_unbox(ptr %ctx, i32 3, i32 1, i32 15)"));
    assert!(!fixed.contains("@uvm_aot_box"));
    assert!(!fixed.contains("%thrown_3"));
    let dual = emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
    assert!(dual.contains("call i32 @uvm_aot_tick(ptr %ctx, i32 0, i32 3)"));
    let registration =
        uvm_aot::emit_registration(&program, std::path::Path::new("test.uvm"), None).unwrap();
    for op in ["tag_test", "unbox"] {
        assert!(registration.contains(&format!("uvm_runtime::aot::uvm_aot_{op};")));
    }
    for bad in [
        (68, 4, 0, 1), (68, 0, 4, 1), (68, 0, 0, 0), (68, 0, 0, 0x10000),
        (69, 0, 4, 0), (69, 0, 0, 1), (70, 0, 4, 1), (70, 0, 0, 0), (70, 0, 0, 16),
    ] {
        assert!(Program::lower(source(&[bad, (16, 0, 0, 0)])).is_err(), "{bad:?}");
    }
}

#[test]
fn proven_tag_literal_is_native_and_preserves_strict_charges() {
    let mut program = Program::lower(source(&[(68, 1, 0, 1), (16, 1, 0, 0)])).unwrap();
    for result in [true, false] {
        program.functions[0].blocks[0].operation = Operation::KnownTagTest { destination: 1, result };
        let fixed = uvm_aot::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains(&format!("store i1 {result}, ptr %r1")));
        assert!(!fixed.contains("@uvm_aot_tag_test"));
        let strict = emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
        assert!(strict.contains("call i32 @uvm_aot_tick(ptr %ctx, i32 0, i32 0)"));
        assert!(strict.contains(&format!("call i32 @uvm_aot_set_bool(ptr %ctx, i32 1, i32 {})", u32::from(result))));
    }
    program.functions[0].blocks[0].operation = Operation::KnownTagTest { destination: 4, result: true };
    assert!(program.validate().is_err());
}

#[test]
fn sequence_operands_and_registration_signatures_are_checked() {
    let program = Program::lower(source(&[
        (81, 2, 0, 1),
        (82, 0, 1, 2),
        (83, 2, 0, 1),
        (84, 3, 0, 0),
        (84, 1, 0, 4), // c = register 3 + 1
        (16, 1, 0, 0),
    ])).unwrap();
    let fixed = uvm_aot::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
    let registration =
        uvm_aot::emit_registration(&program, std::path::Path::new("test.uvm"), None).unwrap();
    for op in ["seq_get", "seq_set", "seq_at", "seq_op"] {
        assert!(fixed.contains(&format!("call i32 @uvm_aot_{op}(")));
        assert!(registration.contains(&format!("uvm_runtime::aot::uvm_aot_{op};")));
    }
    assert!(!fixed.contains("%thrown_"));
    assert!(!registration.contains("uvm_runtime::aot::uvm_aot_unwrap"));
    for bad in [
        (81, 0, 4, 0), (81, 0, 0, 4), (82, 4, 0, 0), (82, 0, 4, 0),
        (82, 0, 0, 4), (83, 0, 4, 0), (83, 0, 0, 4), (84, 0, 4, 0), (84, 0, 0, 5),
    ] {
        assert!(Program::lower(source(&[bad, (16, 0, 0, 0)])).is_err(), "{bad:?}");
    }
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

// -- Integer loop versions (NG1) --------------------------------------------

/// Compile TypeScript to a verified UVM38 package (typed ABI v9).
fn typed_program(name: &str, source: Option<&str>) -> Program {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let directory = std::env::temp_dir().join(format!("uvm-aot-ng1-{}", std::process::id()));
    std::fs::create_dir_all(&directory).unwrap();
    let input = match source {
        Some(text) => {
            let path = directory.join(format!("{name}.ts"));
            std::fs::write(&path, text).unwrap();
            path
        }
        None => root.join(name),
    };
    let output = directory.join(format!("{}.uvm", name.replace(['/', '\\'], "_")));
    let mut command = Command::new("node");
    command
        .current_dir(&root)
        .args([
            "--input-type=module",
            "-e",
            r#"
            import fs from 'node:fs';
            import {compileSource} from './compiler/index.mjs';
            const [input, output] = process.argv.slice(1);
            fs.writeFileSync(output, compileSource(fs.readFileSync(input, 'utf8'),
                {fileName: input, target: 'uvm-esp32s3-reference', packageVersion: 38}));
        "#,
        ])
        .arg(&input)
        .arg(&output);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let compiled = command.output().unwrap();
    assert!(
        compiled.status.success(),
        "{}",
        String::from_utf8_lossy(&compiled.stderr)
    );
    let bytes = std::fs::read(&output).unwrap();
    let package = uvm_runtime::Package::from_bytes(&bytes).unwrap();
    let program = Program::from_package(&package).unwrap();
    assert_eq!(program.abi_version, aot::TYPED_ABI_VERSION);
    program
}

/// (id, class, header, end) of each versioned nest of a named function in a
/// `silicts-loop-coverage-v1` report.
fn versions(report: &str, name: &str) -> (usize, Vec<(String, usize, usize)>) {
    let at = report
        .find(&format!("\"name\": \"{name}\", \"nests\": ["))
        .unwrap_or_else(|| panic!("{name} is not in the report"));
    let id: usize = report[..at]
        .rsplit("\"id\": ")
        .next()
        .unwrap()
        .split(',')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    let nests = &report[at..at + report[at..].find("]}").unwrap()];
    let number = |nest: &str, key: &str| -> usize {
        nest.split(&format!("\"{key}\": "))
            .nth(1)
            .unwrap()
            .split(',')
            .next()
            .unwrap()
            .parse()
            .unwrap()
    };
    let mut found = Vec::new();
    for nest in nests.split("\n\t\t\t{").skip(1) {
        let class = nest
            .split("\"class\": \"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap();
        if class != "rejected" {
            found.push((
                class.to_string(),
                number(nest, "header"),
                number(nest, "end"),
            ));
        }
    }
    (id, found)
}

fn function_body<'a>(llvm: &'a str, id: usize) -> &'a str {
    let start = llvm
        .find(&format!("define i32 @uvm_aot_fn_{id}(ptr %ctx)"))
        .unwrap_or_else(|| panic!("fn {id} missing"));
    &llvm[start..start + llvm[start..].find("\n}\n").unwrap() + 3]
}

/// The binary64 nest text of the control build: from the header label to
/// the first block of the next group.
fn control_nest(body: &str, header: usize, end: usize) -> &str {
    let start = body.find(&format!("\npc_{header}:\n")).unwrap() + 1;
    let mut stop = body.len();
    for (offset, _) in body[start..].match_indices('\n') {
        let label = body[start + offset + 1..].split(":\n").next().unwrap_or("");
        let pc = label
            .strip_prefix("pc_")
            .or_else(|| label.strip_prefix("read_trap_"))
            .and_then(|pc| pc.parse::<usize>().ok());
        if pc.is_some_and(|pc| pc > end) {
            stop = start + offset + 1;
            break;
        }
    }
    &body[start..stop]
}

/// Binary64 arithmetic, compares and integer-to-binary64 conversions. A
/// UInt32 local flushed to the frame before a helper call converts exactly
/// as in the binary64 loop; that is not binary64 work of the version.
fn binary64_lines(text: &str) -> Vec<&str> {
    text.lines()
        .filter(|line| {
            let code = line.split(';').next().unwrap();
            if code.trim_start().starts_with("%flush_number_") {
                return false;
            }
            [
                " fadd ",
                " fsub ",
                " fmul ",
                " fdiv ",
                " fcmp ",
                " sitofp ",
                " uitofp ",
                "constrained.f",
            ]
            .iter()
            .any(|op| code.contains(op))
        })
        .collect()
}

/// Checks one versioned function against its control body and returns the
/// integer copy's text (without exit blocks).
fn check_version(on: &str, off: &str, id: usize, class: &str, header: usize, end: usize) -> String {
    let body = function_body(on, id);
    let control = function_body(off, id);
    let pre = body
        .find(&format!("\nng1_pre_{header}:\n"))
        .expect("preheader")
        + 1;
    let exits = body[pre..]
        .find(&format!("\nng1_x{header}_"))
        .map_or(body.len(), |at| pre + at + 1);
    let original = control_nest(control, header, end);
    let integer = if class == "guarded" {
        // The binary64 loop is byte-identical to the control build's.
        let fallback = body.find(&format!("\npc_{header}:\n")).unwrap() + 1;
        assert!(fallback > exits, "fallback follows the integer copy");
        assert_eq!(&body[fallback..fallback + original.len()], original);
        let start = body
            .find(&format!("\nng1_init_{header}:\n"))
            .expect("guard selects a copy")
            + 1;
        assert!(body.contains(&format!("label %ng1_init_{header}, label %pc_{header}")));
        assert!(body.contains(&format!("\npc_{header}.i:\n")));
        body[start..exits].to_string()
    } else {
        // One copy only: no guard, no renamed blocks, no fallback.
        assert!(!body.contains(&format!("ng1_init_{header}")));
        assert!(!body.contains(&format!("pc_{header}.i")));
        assert_eq!(body.matches(&format!("\npc_{header}:\n")).count(), 1);
        let guard = &body[pre..body.find(&format!("\npc_{header}:\n")).unwrap()];
        assert!(
            !guard.contains(" icmp ") && !guard.contains("call "),
            "{guard}"
        );
        body[pre..exits].to_string()
    };
    // No binary64 add, subtract, compare or conversion inside the version.
    assert!(
        binary64_lines(&integer).is_empty(),
        "fn {id}: {:?}",
        binary64_lines(&integer)
    );
    assert!(!binary64_lines(original).is_empty());
    // Checkpoints and position stores keep their sites in every version.
    let sites = |text: &str, pattern: &str| text.matches(pattern).count();
    for pattern in ["call i32 @uvm_aot_checkpoint(", "ptr %position_pc"] {
        assert_eq!(
            sites(&integer, pattern),
            sites(original, pattern),
            "{pattern} in fn {id}"
        );
    }
    // Everything outside the nest is unchanged, except entry edges that now
    // reach the preheader and the shadow allocas in the entry block.
    // Each exit block ends with its branch to the original target.
    let mut after_exits = exits;
    while body[after_exits..].starts_with(&format!("ng1_x{header}_")) {
        after_exits += body[after_exits..].find("  br label %pc_").unwrap();
        after_exits += body[after_exits..].find('\n').unwrap() + 1;
    }
    let mut rebuilt = body[..pre].to_string();
    if class == "guarded" {
        rebuilt.push_str(&body[body.find(&format!("\npc_{header}:\n")).unwrap() + 1..]);
    } else {
        rebuilt.push_str(original);
        rebuilt.push_str(&body[after_exits..]);
    }
    let rebuilt: String = rebuilt
        .replace(&format!("%ng1_pre_{header}"), &format!("%pc_{header}"))
        .lines()
        .filter(|line| !line.starts_with("  %ng1_s") && !line.starts_with("  %ng1_len"))
        .map(|line| format!("{line}\n"))
        .collect();
    assert_eq!(
        rebuilt, control,
        "fn {id} changed outside nest {header}-{end}"
    );
    integer
}

#[test]
fn integer_loop_versions_keep_the_binary64_fallback_and_the_benchmark_loops() {
    let program = typed_program("examples/benchmark/main.ts", None);
    let triple = "xtensa-esp-elf";
    let (on, report) = uvm_aot::emit_fixed_llvm_with_loop_report(&program, triple, true).unwrap();
    let off = uvm_aot::emit_fixed_llvm_configured(&program, triple, false).unwrap();
    assert_eq!(on, uvm_aot::emit_fixed_llvm(&program, triple).unwrap());
    let (control, disabled) =
        uvm_aot::emit_fixed_llvm_with_loop_report(&program, triple, false).unwrap();
    assert_eq!(control, off);
    assert!(disabled.contains("\"integerLoops\": false"));
    assert!(!disabled.contains("\"class\": \"guarded\""));
    assert!(!off.contains("ng1_"));
    for name in ["emptyLoop", "directCall", "bufferIndexRead"] {
        let (id, nests) = versions(&report, name);
        assert_eq!(nests.len(), 1, "{name}: {nests:?}");
        let (class, header, end) = &nests[0];
        assert_eq!(class, "guarded", "{name}");
        let integer = check_version(&on, &off, id, class, *header, *end);
        assert!(
            integer.contains(" add nsw i64 ") || integer.contains(" add i64 "),
            "{name}"
        );
        assert!(integer.contains(" icmp slt i32 "), "{name}");
    }
    // Functions without a version are unchanged.
    for id in 0..program.functions.len() {
        let body = function_body(&on, id);
        if !body.contains("ng1_pre_") {
            assert_eq!(body, function_body(&off, id), "fn {id}");
        }
    }
    // LLVM accepts the versions (host triple; the firmware compiler takes
    // the same text for Xtensa).
    let Some(clang) = std::env::var_os("UVM_CLANG") else {
        return;
    };
    let host = if cfg!(windows) {
        "x86_64-pc-windows-msvc"
    } else if cfg!(target_os = "macos") {
        "aarch64-apple-darwin"
    } else {
        "x86_64-unknown-linux-gnu"
    };
    let llvm = uvm_aot::emit_fixed_llvm(&program, host).unwrap();
    assert!(llvm.contains("ng1_pre_"));
    let directory = std::env::temp_dir().join(format!("uvm-aot-ng1-{}", std::process::id()));
    std::fs::create_dir_all(&directory).unwrap();
    let source = directory.join("benchmark.ll");
    std::fs::write(&source, llvm).unwrap();
    let output = Command::new(clang)
        .args(["-Wno-override-module", "-x", "ir", "-O2", "-c"])
        .arg(&source)
        .arg("-o")
        .arg(directory.join("benchmark.o"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "LLVM rejected the module:\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn static_integer_loops_have_no_guard_and_no_duplicate() {
    // Literal bounds and a literal step: the trip count (500) and every
    // value are known at compile time.
    let source = "function fixed(): number {\n\tlet sum = 0;\n\tfor (let i = 0; i < 1000; i += 2) sum += i - 7;\n\treturn sum;\n}\nconsole.log('sum ' + fixed());\n";
    let program = typed_program("static-loop", Some(source));
    let triple = "xtensa-esp-elf";
    let (on, report) = uvm_aot::emit_fixed_llvm_with_loop_report(&program, triple, true).unwrap();
    let off = uvm_aot::emit_fixed_llvm_configured(&program, triple, false).unwrap();
    let (id, nests) = versions(&report, "fixed");
    assert_eq!(nests.len(), 1, "{report}");
    let (class, header, end) = &nests[0];
    assert_eq!(class, "static", "{report}");
    let integer = check_version(&on, &off, id, class, *header, *end);
    assert!(integer.contains(" add nsw i32 "), "{integer}");
    assert!(report.contains("\"trip\": 500"));
}
