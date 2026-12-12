// SilicTS verified own-data property call specialization. No project license selected.
use crate::ir::{Function, Operation, Program};
use std::fmt::Write;
use uvm_runtime::aot::{self, Constant, PropertyKernel};

fn value(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
    Operation::Value { opcode, a, b, c }
}

// Match the entire generated helper, including its accessor fallback. Names and
// TypeScript interface assertions never establish these execution semantics.
fn recognize(program: &Program, function: &Function) -> Option<PropertyKernel> {
    if !function.modern_values
        || function.is_async
        || function.is_generator
        || function.captures != 0
        || function.receives_this
        || function.rest_index.is_some()
        || !function.handlers.is_empty()
        || function.blocks.iter().any(|block| block.catch.is_some())
    {
        return None;
    }
    let set = match (function.arity, function.registers, function.blocks.len()) {
        (2, 12, 13) => false,
        (3, 15, 15) => true,
        _ => return None,
    };
    let Operation::Value {
        opcode: 0,
        b: undefined,
        ..
    } = function.blocks[3].operation
    else {
        return None;
    };
    if program.constants.get(undefined) != Some(&Constant::Undefined) {
        return None;
    }
    let expected = if set {
        vec![
            value(3, 3, 0, 0),
            value(3, 4, 1, 0),
            value(55, 5, 19, (2 << 16) | 3),
            value(0, 7, undefined, 0),
            value(9, 6, 5, 7),
            Operation::Branch {
                register: 6,
                when_false: 11,
            },
            value(3, 8, 0, 0),
            value(3, 9, 1, 0),
            value(3, 10, 2, 0),
            value(55, 11, 2, (3 << 16) | 8),
            Operation::Return { register: 11 },
            value(3, 12, 0, 0),
            value(3, 13, 2, 0),
            value(57, 14, 5, (2 << 16) | 12),
            Operation::Return { register: 2 },
        ]
    } else {
        vec![
            value(3, 2, 0, 0),
            value(3, 3, 1, 0),
            value(55, 4, 18, (2 << 16) | 2),
            value(0, 6, undefined, 0),
            value(9, 5, 4, 6),
            Operation::Branch {
                register: 5,
                when_false: 10,
            },
            value(3, 7, 0, 0),
            value(3, 8, 1, 0),
            value(55, 9, 1, (2 << 16) | 7),
            Operation::Return { register: 9 },
            value(3, 10, 0, 0),
            value(57, 11, 4, (1 << 16) | 10),
            Operation::Return { register: 11 },
        ]
    };
    for (pc, (block, expected)) in function.blocks.iter().zip(expected).enumerate() {
        if block.pc != pc {
            return None;
        }
        if block.operation == expected {
            continue;
        }
        // The verified final-use MOVE transfers ownership but preserves the
        // source's byte charge through return. Only these branch-local copies
        // have no further source use and a unique destination. In particular
        // the setter's accessor arm still returns its original r2.
        let Operation::Value { opcode: 3, a, b, c } = block.operation else {
            return None;
        };
        if expected != value(3, a, b, 0)
            || !matches!((set, pc), (false, 6 | 7 | 10) | (true, 6..=8 | 11))
            || program.abi_version != aot::TYPED_ABI_VERSION
            || function.verified_tags.len() != function.registers
            || !matches!(
                (c, function.verified_tags[a], function.verified_tags[b]),
                (aot::MOVE_LAST_STRING, None | Some(3), Some(3))
                    | (aot::MOVE_LAST_LEAF, None, None)
            )
        {
            return None;
        }
    }
    Some(PropertyKernel {
        version: 1,
        operation: if set { 2 } else { 1 },
        instructions: if set { 11 } else { 10 },
        operation_pc: if set { 9 } else { 8 },
        return_pc: if set { 10 } else { 9 },
        key_copies: 3,
    })
}

pub(crate) fn kernels(program: &Program) -> Vec<Option<PropertyKernel>> {
    program
        .functions
        .iter()
        .map(|function| recognize(program, function))
        .collect()
}

/// The caller already charged its CALL instruction and flushed native locals.
/// A declined guard has no effects. Only the generic path creates a callee frame.
/// `fast` selects the unlimited-budget lowering, whose failures leave through
/// the frame's `%exit` block so its deferred instruction charges are settled.
pub(crate) fn emit_try(
    out: &mut String,
    pc: usize,
    target: usize,
    destination: usize,
    arguments: usize,
    next: &str,
    fast: bool,
) {
    let failed = if fast {
        format!("store i32 %property_{pc}, ptr %exit_status\n  br label %exit")
    } else {
        format!("ret i32 %property_{pc}")
    };
    writeln!(out, "  %property_{pc} = call i32 @uvm_aot_try_property_call(ptr %ctx, i32 {target}, i32 {destination}, i32 {arguments})\n  switch i32 %property_{pc}, label %property_failed_{pc} [\n    i32 0, label %{next}\n    i32 4, label %property_generic_{pc}\n  ]\nproperty_failed_{pc}:\n  {failed}\nproperty_generic_{pc}:").unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::Block;

    fn fixture(set: bool) -> Program {
        let operations = if set {
            vec![
                value(3, 3, 0, 0),
                value(3, 4, 1, 0),
                value(55, 5, 19, 131075),
                value(0, 7, 0, 0),
                value(9, 6, 5, 7),
                Operation::Branch {
                    register: 6,
                    when_false: 11,
                },
                value(3, 8, 0, 0),
                value(3, 9, 1, 0),
                value(3, 10, 2, 0),
                value(55, 11, 2, 196616),
                Operation::Return { register: 11 },
                value(3, 12, 0, 0),
                value(3, 13, 2, 0),
                value(57, 14, 5, 131084),
                Operation::Return { register: 2 },
            ]
        } else {
            vec![
                value(3, 2, 0, 0),
                value(3, 3, 1, 0),
                value(55, 4, 18, 131074),
                value(0, 6, 0, 0),
                value(9, 5, 4, 6),
                Operation::Branch {
                    register: 5,
                    when_false: 10,
                },
                value(3, 7, 0, 0),
                value(3, 8, 1, 0),
                value(55, 9, 1, 131079),
                Operation::Return { register: 9 },
                value(3, 10, 0, 0),
                value(57, 11, 4, 65546),
                Operation::Return { register: 11 },
            ]
        };
        Program {
            fingerprint: 0,
            abi_version: uvm_runtime::aot::ABI_VERSION,
            constants: vec![Constant::Undefined],
            functions: vec![Function {
                name: "unrelated_name".into(),
                registers: if set { 15 } else { 12 },
                arity: if set { 3 } else { 2 },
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

    #[test]
    fn property_proof_checks_every_instruction_and_never_trusts_name() {
        for set in [false, true] {
            let program = fixture(set);
            let kernel = kernels(&program)[0].expect("canonical helper");
            assert_eq!(kernel.operation, if set { 2 } else { 1 });
            assert_eq!(kernel.instructions, if set { 11 } else { 10 });
            assert_eq!(kernel.key_copies, 3);
            for pc in 0..program.functions[0].blocks.len() {
                let mut changed = program.clone();
                changed.functions[0].name = "__get_property".into();
                changed.functions[0].blocks[pc].operation = Operation::Return { register: 0 };
                assert!(kernels(&changed)[0].is_none(), "changed pc {pc}");
            }
            for case in 0..9 {
                let mut changed = program.clone();
                match case {
                    0 => changed.functions[0].captures = 1,
                    1 => changed.functions[0].is_async = true,
                    2 => changed.functions[0].receives_this = true,
                    3 => changed.functions[0].rest_index = Some(0),
                    4 => changed.constants[0] = Constant::Null,
                    5 => changed.functions[0].modern_values = false,
                    6 => {
                        changed.functions[0].blocks[2].catch = Some(crate::ir::CatchTarget {
                            block: 3,
                            register: 0,
                        })
                    }
                    7 => changed.functions[0].blocks[3].pc = 0,
                    _ => changed.functions[0].blocks.push(Block {
                        pc: 15,
                        operation: Operation::Return { register: 0 },
                        catch: None,
                    }),
                }
                assert!(kernels(&changed)[0].is_none(), "changed metadata {case}");
            }
        }
    }

    #[test]
    fn property_proof_accepts_only_verified_final_use_moves_and_keeps_key_charges() {
        for set in [false, true] {
            let mut program = fixture(set);
            let original = kernels(&program)[0].unwrap();
            program.abi_version = aot::TYPED_ABI_VERSION;
            let f = &mut program.functions[0];
            f.verified_tags = vec![None; f.registers];
            f.verified_tags[1] = Some(3);
            let first = if set { 8 } else { 7 };
            f.verified_tags[first + 1] = Some(3);
            f.blocks[6].operation = value(3, first, 0, aot::MOVE_LAST_LEAF);
            f.blocks[7].operation = value(3, first + 1, 1, aot::MOVE_LAST_STRING);
            if set {
                f.blocks[8].operation = value(3, 10, 2, aot::MOVE_LAST_LEAF);
                f.blocks[11].operation = value(3, 12, 0, aot::MOVE_LAST_LEAF);
            } else {
                f.blocks[10].operation = value(3, 10, 0, aot::MOVE_LAST_LEAF);
            }
            assert_eq!(kernels(&program)[0], Some(original));
            for case in 0..8 {
                let mut changed = program.clone();
                let f = &mut changed.functions[0];
                match case {
                    0 => changed.abi_version = aot::ABI_VERSION,
                    1 => f.verified_tags.clear(),
                    2 => f.verified_tags[1] = None,
                    3 => f.verified_tags[first] = Some(3),
                    4 => f.blocks[6].operation = value(3, first, 0, 99),
                    5 => f.blocks[6].operation = value(3, first, 2, aot::MOVE_LAST_LEAF),
                    6 => f.blocks[0].operation = value(3, f.arity, 0, aot::MOVE_LAST_LEAF),
                    _ if set => f.blocks[12].operation = value(3, 13, 2, aot::MOVE_LAST_LEAF),
                    _ => f.blocks[7].operation = value(3, 8, 1, aot::MOVE_LAST_LEAF),
                }
                assert!(kernels(&changed)[0].is_none(), "setter={set}, case={case}");
            }
        }
    }

    #[test]
    fn scalar_property_result_uses_exact_bits_and_continues_after_completed_getter() {
        let mut program = fixture(false);
        program.constants.push(Constant::Number(1.0));
        program.functions.push(Function {
            name: "scalar user".into(),
            registers: 5,
            arity: 2,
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
            blocks: vec![
                Operation::Call {
                    target: 0,
                    destination: 2,
                    arguments: 2 << 16,
                },
                value(0, 3, 1, 0),
                value(4, 4, 2, 3),
                Operation::Return { register: 4 },
            ]
            .into_iter()
            .enumerate()
            .map(|(pc, operation)| Block {
                pc,
                operation,
                catch: None,
            })
            .collect(),
        });
        let text = crate::emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
        assert!(text
            .contains("@uvm_aot_try_property_scalar(ptr %ctx, i32 0, i32 2, i32 131072, i32 11"));
        assert!(text.contains("%property_0_number = bitcast i64 %property_raw_0 to double"));
        assert!(text.contains("%scalar_2 = fadd double"));
        assert!(text.contains("@uvm_aot_enter_strict(ptr %ctx, i32 1)"));
        let strict = crate::emit_llvm_inner(
            &program,
            "x86_64-pc-windows-msvc",
            false,
            crate::Dispatch::Dual,
            crate::MAX_LLVM_BYTES,
        )
        .unwrap();
        assert!(!strict.contains("call i32 @uvm_aot_try_property_scalar"));
        // An assertion/name cannot enable the result guard for another helper.
        program.functions[0].blocks[8].operation = value(55, 9, 3, 131079);
        let rejected = crate::emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
        assert!(!rejected.contains("call i32 @uvm_aot_try_property_scalar"));
    }

    #[test]
    fn property_emission_keeps_generic_fallback_and_omits_fast_calls_without_optimization() {
        let mut program = fixture(false);
        program.functions.push(Function {
            name: "caller".into(),
            registers: 3,
            arity: 2,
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
            blocks: vec![
                Block {
                    pc: 0,
                    operation: Operation::Call {
                        target: 0,
                        destination: 2,
                        arguments: 2 << 16,
                    },
                    catch: None,
                },
                Block {
                    pc: 1,
                    operation: Operation::Return { register: 2 },
                    catch: None,
                },
            ],
        });
        let optimized = crate::emit_llvm(&program, "x86_64-pc-windows-msvc").unwrap();
        assert!(optimized.contains("; Verified own-data property kernels: 1"));
        assert!(optimized.contains("call i32 @uvm_aot_try_property_call"));
        assert!(optimized.contains("i32 4, label %property_generic_0"));
        assert!(optimized.contains("call i32 @uvm_aot_prepare_call"));
        let strict = crate::emit_llvm_inner(
            &program,
            "x86_64-pc-windows-msvc",
            false,
            crate::Dispatch::Dual,
            crate::MAX_LLVM_BYTES,
        )
        .unwrap();
        assert!(!strict.contains("call i32 @uvm_aot_try_property_call"));
        let registration =
            crate::emit_registration(&program, std::path::Path::new("fixture.uvm"), None).unwrap();
        assert!(registration.contains("(0, PropertyKernel { version: 1, operation: 1, instructions: 10, operation_pc: 8, return_pc: 9, key_copies: 3 })"));
        assert!(registration.contains("property_kernels: &'static [(u32, PropertyKernel)] = &["));
        assert!(registration.contains("CompiledProgram::new_with_kernels"));
    }
}
