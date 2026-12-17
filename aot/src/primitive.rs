// SilicTS explicit primitive LLVM arithmetic. Project license not selected.
use std::fmt::Write;

pub(crate) fn decode(encoded: usize) -> (u8, u8, usize) {
    (
        (encoded & 255) as u8,
        ((encoded >> 8) & 255) as u8,
        encoded >> 16,
    )
}

pub(crate) fn width(kind: u8) -> u32 {
    match kind {
        1 | 2 => 8,
        3 | 4 => 16,
        5 | 6 | 9 => 32,
        7 | 8 | 10 => 64,
        _ => unreachable!("verified primitive kind"),
    }
}

pub(crate) fn integer(kind: u8) -> bool {
    kind <= 8
}
pub(crate) fn signed(kind: u8) -> bool {
    matches!(kind, 2 | 4 | 6 | 8)
}
pub(crate) fn unary(operation: u8) -> bool {
    matches!(operation, 0 | 6 | 15..=20 | 26..=36)
}
pub(crate) fn comparison(operation: u8) -> bool {
    matches!(operation, 12..=14 | 19 | 23..=25)
}

pub(crate) fn llvm(kind: u8) -> &'static str {
    match kind {
        1 | 2 => "i8",
        3 | 4 => "i16",
        5 | 6 => "i32",
        7 | 8 => "i64",
        9 => "float",
        10 => "double",
        _ => unreachable!("verified primitive kind"),
    }
}

pub(crate) fn valid_constant(kind: u8, bits: u64) -> bool {
    if !(1..=10).contains(&kind) {
        return false;
    }
    width(kind) == 64 || bits >> width(kind) == 0
}

pub(crate) fn literal(kind: u8, bits: u64) -> String {
    match kind {
        9 => format!("bitcast (i32 {bits} to float)"),
        10 => format!("bitcast (i64 {bits} to double)"),
        _ => bits.to_string(),
    }
}

pub(crate) fn declarations(out: &mut String) {
    for kind in [9, 10] {
        let ty = llvm(kind);
        let bits = width(kind);
        writeln!(out, "declare {ty} @llvm.arithmetic.fence.f{bits}({ty})").unwrap();
    }
}

/// Return canonical raw bits without passing floating ABI values across Rust/C.
pub(crate) fn to_bits(out: &mut String, kind: u8, value: &str, prefix: &str) -> String {
    if kind == 10 {
        writeln!(out, "  %{prefix}_bits = bitcast double {value} to i64").unwrap();
        format!("%{prefix}_bits")
    } else if width(kind) == 64 {
        value.into()
    } else {
        let raw = if kind == 9 {
            writeln!(out, "  %{prefix}_raw = bitcast float {value} to i32").unwrap();
            format!("%{prefix}_raw")
        } else {
            value.into()
        };
        writeln!(out, "  %{prefix}_bits = zext i{} {raw} to i64", width(kind)).unwrap();
        format!("%{prefix}_bits")
    }
}

pub(crate) fn from_bits(out: &mut String, kind: u8, value: &str, prefix: &str) -> String {
    let raw = if width(kind) < 64 {
        writeln!(
            out,
            "  %{prefix}_raw = trunc i64 {value} to i{}",
            width(kind)
        )
        .unwrap();
        format!("%{prefix}_raw")
    } else {
        value.into()
    };
    if kind >= 9 {
        writeln!(
            out,
            "  %{prefix}_typed = bitcast i{} {raw} to {}",
            width(kind),
            llvm(kind)
        )
        .unwrap();
        format!("%{prefix}_typed")
    } else {
        raw
    }
}

/// A proof applies only to the operation and operand that produced it.
/// The default always preserves both the shift and division protections.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum Proof {
    #[default]
    None,
    ShiftInRange,
    NoSignedOverflow,
    ExactFloat { integer: u8, float: u8 },
}

/// Inputs have exact kinds, and integer division has a proven nonzero divisor.
/// Plain LLVM integer operations wrap. Do not add nsw/nuw or fast-math flags.
pub(crate) fn emit(
    out: &mut String,
    kind: u8,
    operation: u8,
    left: &str,
    right: &str,
    pc: usize,
    proof: Proof,
) -> String {
    let ty = llvm(kind);
    if !integer(kind) && matches!(operation, 1..=5) {
        let code = ["fadd", "fsub", "fmul", "fdiv", "frem"][usize::from(operation - 1)];
        writeln!(out, "  %primitive_{pc} = {code} {ty} {left}, {right}").unwrap();
        return format!("%primitive_{pc}");
    }
    let mut rhs = right.to_owned();
    if matches!(operation, 10 | 11) && proof != Proof::ShiftInRange {
        writeln!(
            out,
            "  %primitive_shift_{pc} = and {ty} {right}, {}",
            width(kind) - 1
        )
        .unwrap();
        rhs = format!("%primitive_shift_{pc}");
    }
    // LLVM sdiv/srem overflow is poison; the language defines this case to wrap.
    if matches!(operation, 4 | 5) && signed(kind) && proof != Proof::NoSignedOverflow {
        let min = 1u64 << (width(kind) - 1);
        writeln!(out, "  %primitive_min_{pc} = icmp eq {ty} {left}, {min}\n  %primitive_negone_{pc} = icmp eq {ty} {right}, -1\n  %primitive_overflow_{pc} = and i1 %primitive_min_{pc}, %primitive_negone_{pc}\n  %primitive_divisor_{pc} = select i1 %primitive_overflow_{pc}, {ty} 1, {ty} {right}").unwrap();
        rhs = format!("%primitive_divisor_{pc}");
    }
    let code = match (operation, integer(kind)) {
        (0, _) => return left.into(),
        (1, true) => "add",
        (2, true) => "sub",
        (3, true) => "mul",
        (4, true) if signed(kind) => "sdiv",
        (4, true) => "udiv",
        (5, true) if signed(kind) => "srem",
        (5, true) => "urem",
        (6, false) => "fneg",
        (6, true) => "sub",
        (7, _) => "and",
        (8, _) => "or",
        (9, _) | (15, _) => "xor",
        (10, _) => "shl",
        (11, _) if signed(kind) => "ashr",
        (11, _) => "lshr",
        (12, true) => "icmp eq",
        (12, false) => "fcmp oeq",
        (13, true) if signed(kind) => "icmp slt",
        (13, true) => "icmp ult",
        (14, true) if signed(kind) => "icmp sle",
        (14, true) => "icmp ule",
        (13, false) => "fcmp olt",
        (14, false) => "fcmp ole",
        _ => unreachable!("verified primitive operation"),
    };
    let operands = match (operation, integer(kind)) {
        (6, true) => format!("0, {left}"),
        (6, false) => left.into(),
        (15, _) => format!("{left}, -1"),
        _ => format!("{left}, {rhs}"),
    };
    writeln!(out, "  %primitive_{pc} = {code} {ty} {operands}").unwrap();
    // Replacing MIN/-1's divisor by 1 already returns MIN; remainder is zero.
    format!("%primitive_{pc}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::{Block, Function, Operation, Program};
    use uvm_runtime::aot::{Constant, ABI_VERSION};

    fn value(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
        Operation::Value { opcode, a, b, c }
    }
    fn typed(kind: u8, operation: u8, a: usize, left: usize, right: usize) -> Operation {
        value(
            60,
            a,
            left,
            usize::from(kind) | (usize::from(operation) << 8) | (right << 16),
        )
    }
    fn module(constants: Vec<Constant>, operations: Vec<Operation>) -> Program {
        Program {
            fingerprint: 0,
            abi_version: ABI_VERSION,
            constants,
            functions: vec![Function {
                name: "primitive fixture".into(),
                registers: 8,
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
            }],
        }
    }
    fn generate(program: &Program) -> String {
        crate::emit_llvm(program, "x86_64-pc-windows-msvc").unwrap()
    }
    fn arithmetic(kind: u8, operation: u8, left: u64, right: u64) -> Program {
        module(
            vec![
                Constant::Primitive { kind, bits: left },
                Constant::Primitive { kind, bits: right },
            ],
            vec![
                value(0, 0, 0, 0),
                value(0, 1, 1, 0),
                typed(kind, operation, 2, 0, 1),
                Operation::Return { register: 2 },
            ],
        )
    }

    #[test]
    fn all_primitive_widths_emit_native_arithmetic_and_raw_bit_bridges() {
        for kind in 1..=10 {
            let bits = match kind {
                9 => u64::from(1.25f32.to_bits()),
                10 => 1.25f64.to_bits(),
                _ => 1,
            };
            let text = generate(&arithmetic(kind, 1, bits, bits));
            let operation = if integer(kind) {
                format!("add {}", llvm(kind))
            } else {
                format!("fadd {}", llvm(kind))
            };
            assert!(text.contains(&operation), "kind {kind}");
            assert!(text.contains("call i32 @uvm_aot_set_primitive"));
            assert!(!text.contains("add nsw"));
            assert!(!text.contains("add nuw"));
            assert!(!text.contains("fadd fast"));
        }
    }

    #[test]
    fn checked_index_read_keeps_following_primitive_arithmetic_native() {
        for read in [
            value(54, 2, 7, 2 << 16),
            value(54, 2, 36, 2 << 16),
            value(81, 2, 0, 1),
        ] {
            let text = generate(&module(
                vec![
                    Constant::Number(0.0),
                    Constant::Primitive { kind: 5, bits: 3 },
                ],
                vec![
                    value(0, 1, 0, 0),
                    read,
                    value(0, 3, 1, 0),
                    typed(5, 1, 4, 2, 3),
                    Operation::Return { register: 4 },
                ],
            ));
            assert!(text.contains("buffer_reload_1:"));
            assert!(text.contains("@uvm_aot_try_get_primitive(ptr %ctx, i32 2, i32 5"));
            assert!(text.contains("%primitive_3 = add i32"));
            assert!(text.contains("@uvm_aot_enter_strict(ptr %ctx, i32 2)"));
        }
    }

    #[test]
    fn checked_conversion_reloads_the_native_local_before_next_arithmetic() {
        let text = generate(&module(
            vec![
                Constant::Number(1.25),
                Constant::Primitive {
                    kind: 9,
                    bits: u64::from(2.5f32.to_bits()),
                },
            ],
            vec![
                value(0, 0, 0, 0),
                typed(9, 0, 1, 0, 0),
                value(0, 2, 1, 0),
                typed(9, 1, 3, 1, 2),
                Operation::Return { register: 3 },
            ],
        ));
        assert!(text.contains("primitive_reload_1:"));
        assert!(text.contains("%primitive_reload_1_1_status = call i32 @uvm_aot_try_get_primitive"));
        assert!(text.contains("%primitive_reload_1_1_typed = bitcast i32"));
        assert!(text.contains("%primitive_3 = fadd float %fence_left_3, %fence_right_3"));
        assert!(text.contains("call float @llvm.arithmetic.fence.f32(float %left_3)"));
        assert!(text.contains("call float @llvm.arithmetic.fence.f32(float %right_3)"));
        assert!(!text.contains("llvm.experimental.constrained"));
        assert!(!text.contains("strictfp"));
    }

    #[test]
    fn integer_division_and_remainder_avoid_llvm_overflow_and_zero_poison() {
        for kind in [2, 4, 6, 8] {
            let min = 1u64 << (width(kind) - 1);
            let minus_one = if width(kind) == 64 {
                u64::MAX
            } else {
                (1u64 << width(kind)) - 1
            };
            for operation in [4, 5] {
                let text = generate(&arithmetic(kind, operation, min, minus_one));
                assert!(text.contains("%primitive_divisor_2 = select i1 %primitive_overflow_2"));
                assert!(text.contains(if operation == 4 { "= sdiv" } else { "= srem" }));
                assert!(!text.contains("sdiv exact"));
            }
        }
        let text = generate(&arithmetic(5, 4, 1, 0));
        let fast = text
            .split("define internal i32 @uvm_aot_fn_0_fast")
            .nth(1)
            .unwrap();
        assert!(!fast.contains("udiv"));
        assert!(fast.contains("call i32 @uvm_aot_primitive_op"));
    }

    #[test]
    fn primitive_shift_counts_are_masked_to_the_declared_width() {
        for kind in 1..=8 {
            let text = generate(&arithmetic(kind, 11, 1, 65));
            assert!(text.contains(&format!(
                "%primitive_shift_2 = and {} %right_2, {}",
                llvm(kind),
                width(kind) - 1
            )));
            assert!(text.contains(if signed(kind) { "= ashr" } else { "= lshr" }));
        }
    }

    #[test]
    fn malformed_primitive_ir_fails_before_native_generation() {
        let mut program = arithmetic(1, 1, 255, 1);
        program.constants[0] = Constant::Primitive { kind: 1, bits: 256 };
        assert!(program.validate().is_err());
        let mut program = arithmetic(9, 1, 0, 0);
        program.functions[0].blocks[2].operation = typed(9, 7, 2, 0, 1);
        assert!(program.validate().is_err());
        program.functions[0].blocks[2].operation = typed(9, 6, 2, 0, 1);
        assert!(program.validate().is_err());
        program.functions[0].blocks[2].operation = typed(9, 1, 2, 0, 9);
        assert!(program.validate().is_err());
    }

    #[test]
    fn llvm_verifies_primitive_operations_guards_and_nonfinite_constants() {
        let Some(clang) = std::env::var_os("UVM_CLANG") else {
            return;
        };
        let mut program = module(Vec::new(), Vec::new());
        program.functions.clear();
        let mut append = |mut fixture: Program| {
            let offset = program.constants.len();
            for function in &mut fixture.functions {
                for block in &mut function.blocks {
                    if let Operation::Value { opcode: 0, b, .. } = &mut block.operation {
                        *b += offset;
                    }
                }
            }
            program.constants.extend(fixture.constants);
            program.functions.extend(fixture.functions);
        };
        for kind in 1..=10 {
            let bits = match kind {
                9 => u64::from(f32::INFINITY.to_bits()),
                10 => f64::NAN.to_bits(),
                _ => 1,
            };
            for operation in 0..=15 {
                if !integer(kind) && matches!(operation, 7..=11 | 15) {
                    continue;
                }
                let mut fixture = arithmetic(kind, operation, bits, bits);
                if unary(operation) {
                    fixture.functions[0].blocks[2].operation = typed(kind, operation, 2, 0, 0);
                }
                append(fixture);
            }
            let mut guarded = arithmetic(kind, 1, bits, bits);
            guarded.functions[0].arity = 1;
            guarded.functions[0].blocks[0].operation = value(3, 0, 0, 0);
            append(guarded);
        }
        append(module(
            vec![Constant::Number(1.25)],
            vec![
                value(0, 0, 0, 0),
                typed(9, 0, 1, 0, 0),
                typed(9, 1, 2, 1, 1),
                Operation::Return { register: 2 },
            ],
        ));
        let directory = std::env::temp_dir().join(format!(
            "silicts-primitive-llvm-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let source = directory.join("primitive-operations.ll");
        let object = directory.join("primitive-operations.obj");
        std::fs::write(&source, generate(&program)).unwrap();
        let output = std::process::Command::new(clang)
            .args(["-c", "-x", "ir", "-O2"])
            .arg(&source)
            .arg("-o")
            .arg(&object)
            .output()
            .unwrap();
        let _ = std::fs::remove_file(&source);
        let _ = std::fs::remove_file(&object);
        assert!(
            output.status.success(),
            "LLVM rejected primitive lowering:\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn xtensa_keeps_intermediate_f32_rounding_without_software_arithmetic() {
        let Some(clang) = std::env::var_os("UVM_ESP_CLANG") else {
            return;
        };
        // Runtime arguments prevent constant folding of the discriminating
        // (1 + 2^-23) * (1 - 2^-23) - 1 expression. Separate rounding yields
        // zero; a fused MADD.S would incorrectly produce -2^-46.
        let mut program = module(
            Vec::new(),
            vec![
                typed(9, 3, 3, 0, 1),
                typed(9, 1, 4, 3, 2),
                Operation::Return { register: 4 },
            ],
        );
        program.functions[0].arity = 3;
        let directory = std::env::temp_dir().join(format!(
            "silicts-primitive-llvm-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&directory).unwrap();
        let source = directory.join("xtensa-rounding.ll");
        std::fs::write(
            &source,
            crate::emit_llvm(&program, "xtensa-esp-elf").unwrap(),
        )
        .unwrap();
        let output = std::process::Command::new(clang)
            .args([
                "--target=xtensa-esp-elf",
                "-mcpu=esp32s3",
                "-Wno-override-module",
                "-x",
                "ir",
                "-O2",
                "-S",
            ])
            .arg(&source)
            .args(["-o", "-"])
            .output()
            .unwrap();
        let _ = std::fs::remove_file(&source);
        assert!(
            output.status.success(),
            "Xtensa rejected primitive lowering:\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let assembly = String::from_utf8(output.stdout).unwrap();
        assert!(assembly.contains("mul.s"));
        assert!(assembly.contains("add.s"));
        assert!(!assembly.contains("madd.s"));
        assert!(!assembly.contains("msub.s"));
        assert!(!assembly.contains("__mulsf3"));
        assert!(!assembly.contains("__addsf3"));
    }
}
