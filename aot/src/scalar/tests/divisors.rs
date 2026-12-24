// SilicTS integer divisor proof checks. Project license not selected.
use super::*;

fn choice(kind: u8, operation: usize) -> Program {
    // flag ? 3 : all-ones (including signed -1)
    let mut p = leaf_program(
        vec![
            Operation::Branch {
                register: 0,
                when_false: 3,
            },
            constant(2),
            Operation::Jump { target: 4 },
            op(0, 2, 1, 0),
            op(60, 3, 1, kind as usize | (operation << 8) | (2 << 16)),
            Operation::Return { register: 3 },
        ],
        2,
    );
    p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
    p.functions[0].verified_tags = vec![Some(2), Some(kind + 5), Some(kind + 5), Some(kind + 5)];
    p.constants = vec![
        Constant::Primitive { kind, bits: 3 },
        Constant::Primitive {
            kind,
            bits: u64::MAX >> (64 - primitive::width(kind)),
        },
    ];
    p
}

fn emitted_ternary() -> Program {
    // UVM38 emitted for function choose(flag:boolean,x:u32):u32 {
    //     const n=flag?u32(3):u32(5); return x/n; }
    // Only the constant pool indices have been remapped.
    let mut p = choice(5, 4);
    p.constants[1] = Constant::Primitive { kind: 5, bits: 5 };
    let mut f = function(
        vec![
            op(3, 2, 0, 0),
            op(60, 3, 1, 5),
            op(3, 4, 3, 0),
            op(3, 5, 2, 0),
            Operation::Branch {
                register: 5,
                when_false: 8,
            },
            constant(7),
            op(3, 6, 7, 0),
            Operation::Jump { target: 10 },
            op(0, 8, 1, 0),
            op(3, 6, 8, 0),
            op(3, 9, 6, 0),
            op(3, 10, 4, 0),
            op(60, 11, 10, 5),
            op(3, 12, 9, 0),
            op(60, 13, 12, 5),
            op(60, 14, 11, 5 | (4 << 8) | (13 << 16)),
            op(60, 15, 14, 5),
            Operation::Return { register: 15 },
        ],
        16,
    );
    f.arity = 2;
    f.verified_tags = vec![Some(10); 16];
    for reg in [0, 2, 5] {
        f.verified_tags[reg] = Some(2);
    }
    p.functions[0] = f;
    p
}

#[test]
fn emitted_ternary_preserves_nonzero_through_join_and_identity_casts() {
    let mut p = emitted_ternary();
    p.validate().unwrap();
    assert!(nonzero_constants(&p, &p.functions[0])[13]);
    assert!(kernels(&p)[0].is_some());
    p.constants[0] = Constant::Primitive { kind: 5, bits: 0 };
    assert!(!nonzero_constants(&p, &p.functions[0])[13]);
    assert!(kernels(&p)[0].is_none());
}

#[test]
fn divisor_copy_cannot_hide_narrowing_or_circular_dependencies() {
    let mut p = emitted_ternary();
    p.constants[1] = Constant::Primitive {
        kind: 7,
        bits: 1 << 32,
    };
    // Even stale tags on the input must not let a zero through.
    assert!(!nonzero_constants(&p, &p.functions[0])[13]);
    p.functions[0].verified_tags[8] = Some(12);
    p.functions[0].blocks[9].operation = op(60, 6, 8, 5);
    assert!(!nonzero_constants(&p, &p.functions[0])[13]);
    let mut p = emitted_ternary();
    p.functions[0].blocks[9].operation = op(3, 6, 6, 0);
    assert!(!nonzero_constants(&p, &p.functions[0])[13]);
    let mut p = emitted_ternary();
    p.functions[0].blocks[9].operation = op(3, 6, 1, 0);
    assert!(!nonzero_constants(&p, &p.functions[0])[13]);
}

fn proven(p: &Program) -> bool {
    nonzero_constants(p, &p.functions[0])[2]
}

#[test]
fn branch_divisors_keep_native_division_and_signed_overflow_protection() {
    for kind in 1..=8 {
        for (operation, suffix) in [(4, "div"), (5, "rem")] {
            let p = choice(kind, operation);
            p.validate().unwrap();
            assert!(proven(&p));
            assert!(kernels(&p)[0].is_some(), "kind {kind}, op {operation}");
            let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
            let sign = if primitive::signed(kind) { 's' } else { 'u' };
            assert!(ir.contains(&format!(" = {sign}{suffix} {} ", primitive::llvm(kind))));
            if primitive::signed(kind) {
                assert!(ir.contains(" = select i1 %primitive_overflow_4"));
            }
        }
    }
}

#[test]
fn native_shifts_require_every_count_to_fit_the_declared_width() {
    for kind in 1..=8 {
        let width = u64::from(primitive::width(kind));
        for operation in [10, 11] {
            let mut p = choice(kind, operation);
            for (bits, masked) in [
                (0, false),
                (width - 1, false),
                (width, true),
                (u64::MAX >> (64 - width), true),
            ] {
                p.constants[1] = Constant::Primitive { kind, bits };
                p.validate().unwrap();
                let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
                let op = match (operation, primitive::signed(kind)) {
                    (10, _) => "shl",
                    (_, true) => "ashr",
                    _ => "lshr",
                };
                assert!(ir.contains(&format!(" = {op} {} ", primitive::llvm(kind))));
                assert_eq!(ir.contains("%primitive_shift_4 = and"), masked);
            }
        }
    }
}

#[test]
fn masked_argument_bounds_shifts_but_unknown_and_generator_counts_stay_checked() {
    let mut p = leaf_program(
        vec![
            constant(1),
            op(60, 2, 0, 6 | (7 << 8) | (1 << 16)),
            op(60, 3, 0, 6 | (10 << 8) | (2 << 16)),
            Operation::Return { register: 3 },
        ],
        1,
    );
    p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
    p.functions[0].verified_tags = vec![Some(11); 4];
    p.constants[0] = Constant::Primitive { kind: 6, bits: 31 };
    p.validate().unwrap();
    let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
    assert!(ir.contains(" = shl i32 "));
    assert!(!ir.contains("%primitive_shift_2 = and"));
    let keeps_check = |p: &Program| {
        arithmetic::plan(p, &p.functions[0])[2].integer == primitive::Proof::None
    };
    p.functions[0].is_async = true;
    assert!(!keeps_check(&p));
    p.functions[0].suspensions.push(uvm_runtime::aot::SuspendMask { pc: 1, first: 0, dead: 0 });
    assert!(!keeps_check(&p));
    p.functions[0].suspensions.clear();
    p.functions[0].is_async = false;
    p.functions[0].is_generator = true;
    assert!(keeps_check(&p));
    p.functions[0].is_generator = false;
    p.functions[0].verified_tags[0] = None;
    assert!(keeps_check(&p));
    p.functions[0].verified_tags[0] = Some(11);
    p.constants[0] = Constant::Primitive { kind: 6, bits: 63 };
    assert!(keeps_check(&p));
}

#[test]
fn signed_dividend_excluding_min_elides_only_the_overflow_check() {
    for kind in [2, 4, 6, 8] {
        for (operation, suffix) in [(4, "div"), (5, "rem")] {
            // (x & 3) / -1, or its remainder. Use the same mask and
            // all-ones constant as the two arms of choice().
            let mut p = choice(kind, operation);
            let k = usize::from(kind);
            let mut f = function(
                vec![
                    constant(1),
                    op(60, 2, 0, k | (7 << 8) | (1 << 16)),
                    op(0, 3, 1, 0),
                    op(60, 4, 2, k | (operation << 8) | (3 << 16)),
                    Operation::Return { register: 4 },
                ],
                5,
            );
            f.arity = 1;
            f.verified_tags = vec![Some(kind + 5); 5];
            p.functions[0] = f;
            p.validate().unwrap();
            let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
            assert!(ir.contains(&format!(" = s{suffix} {} ", primitive::llvm(kind))));
            assert!(!ir.contains("%primitive_overflow_3"));

            // A sign-bit mask restores MIN and must reinstate the guard.
            p.constants[0] = Constant::Primitive {
                kind,
                bits: 1u64 << (primitive::width(kind) - 1),
            };
            let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
            assert!(ir.contains(" = select i1 %primitive_overflow_3"));

            p.constants[0] = Constant::Primitive { kind, bits: 3 };
            p.constants[1] = Constant::Primitive { kind, bits: 0 };
            assert!(!nonzero_constants(&p, &p.functions[0])[3]);
            assert!(kernels(&p)[0].is_none());
        }
    }
}

#[test]
fn signed_division_needs_distinct_zero_and_overflow_proofs() {
    for kind in [2, 4, 6, 8] {
        for operation in [4, 5] {
            let mut p = choice(kind, operation);
            p.constants[1] = Constant::Primitive { kind, bits: 1 };
            p.validate().unwrap();
            let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
            assert!(ir.contains(if operation == 4 { " = sdiv " } else { " = srem " }));
            assert!(!ir.contains("%primitive_overflow_4"));
            p.constants[1] = Constant::Primitive { kind, bits: 0 };
            assert!(!proven(&p));
            assert!(kernels(&p)[0].is_none());
        }
    }
}

#[test]
fn loop_divisor_must_be_initialized_before_the_first_iteration() {
    let mut p = choice(5, 4);
    let division = p.functions[0].blocks[4].operation;
    p.functions[0].blocks = function(
        vec![
            Operation::Poll,
            constant(2),
            Operation::Poll,
            division,
            Operation::Branch {
                register: 0,
                when_false: 7,
            },
            op(0, 2, 1, 0),
            Operation::Jump { target: 2 },
            Operation::Return { register: 3 },
        ],
        4,
    )
    .blocks;
    p.validate().unwrap();
    assert!(proven(&p));
    let f = &p.functions[0];
    assert!(Analysis::with_kernels(&p, f, &[]).unwrap().pure[3]);
    // One entry path bypasses the first definition. A later literal on
    // the backedge cannot prove the safety of the initial division.
    p.functions[0].blocks[0].operation = Operation::Branch {
        register: 0,
        when_false: 2,
    };
    assert!(!proven(&p));
}

#[test]
fn caller_can_keep_the_joined_divisor_leaf_in_its_scalar_dag() {
    let mut p = choice(5, 4);
    let mut wrapper = function(
        vec![
            Operation::Call {
                target: 0,
                destination: 2,
                arguments: 2 << 16,
            },
            Operation::Return { register: 2 },
        ],
        3,
    );
    wrapper.arity = 2;
    wrapper.verified_tags = vec![Some(2), Some(10), Some(10)];
    p.functions.push(wrapper);
    p.validate().unwrap();
    assert_eq!(kernels(&p)[1].as_ref().unwrap().depth, 2);
    let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
    assert!(ir.contains(
        "i32 @uvm_aot_scalar_kernel_0(i1 %kernel_arg_0_0, i32 %kernel_arg_0_1, ptr %pending)"
    ));
}

#[test]
fn zero_literal_on_either_edge_preserves_the_division_trap() {
    for operation in [4, 5] {
        for slot in 0..=1 {
            let mut p = choice(6, operation);
            p.constants[slot] = Constant::Primitive { kind: 6, bits: 0 };
            assert!(!proven(&p));
            assert!(kernels(&p)[0].is_none());
        }
    }
}

#[test]
fn divisor_join_excludes_unknown_inputs_and_all_alternative_definitions() {
    for replacement in [op(3, 2, 1, 0), op(60, 2, 1, 5), op(0, 2, 42, 0)] {
        let mut p = choice(5, 4);
        p.functions[0].blocks[3].operation = replacement;
        assert!(!proven(&p));
    }
    let mut p = choice(5, 4);
    p.functions[0].blocks[1].catch = Some(CatchTarget {
        block: 4,
        register: 2,
    });
    assert!(!proven(&p));
    let mut p = choice(5, 4);
    p.functions[0].blocks[2].operation = op(63, 3, 1, 2);
    assert!(!proven(&p));
    let mut p = choice(5, 4);
    p.functions[0].arity = 3;
    assert!(!proven(&p));
    let mut p = choice(5, 4);
    p.functions[0].verified_tags[2] = None;
    assert!(!proven(&p));
    for (kind, bits) in [(6, 2), (5, 1 << 32)] {
        let mut p = choice(5, 4);
        p.constants[1] = Constant::Primitive { kind, bits };
        assert!(!proven(&p));
    }
}
