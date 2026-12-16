// SilicTS saved view length proofs. Project license not selected.
use super::*;
use crate::scalar::tests::guard_program;
use uvm_runtime::aot::{Constant, SuspendMask, TYPED_ABI_VERSION};

fn op(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
    Operation::Value { opcode, a, b, c }
}

// A checked length converted to u32, saved in r4, and a private receiver
// copy before the compiler's identity conversion of the index.
fn program() -> Program {
    let mut p = guard_program(
        vec![
            op(3, 1, 0, 0),
            op(54, 2, 3, (1 << 16) | 1),
            op(60, 3, 2, 5),
            op(3, 4, 3, 0),
            op(0, 5, 0, 0),
            op(0, 6, 1, 0),
            op(0, 7, 2, 0),
            Operation::Poll,
            op(3, 8, 5, 0),
            op(60, 9, 8, 5),
            op(3, 10, 4, 0),
            op(60, 11, 10, 5),
            op(60, 12, 9, (11 << 16) | (13 << 8) | 5),
            Operation::Branch {
                register: 12,
                when_false: 24,
            },
            op(3, 13, 0, 0),
            op(3, 14, 5, 0),
            op(60, 15, 14, 5),
            op(3, 16, 13, 0),
            op(3, 17, 15, 0),
            op(54, 18, 36, (2 << 16) | 16),
            op(70, 18, 18, 1),
            op(4, 7, 7, 18),
            op(60, 5, 5, (6 << 16) | (1 << 8) | 5),
            Operation::Jump { target: 7 },
            Operation::Return { register: 7 },
        ],
        19,
        1,
    );
    p.abi_version = TYPED_ABI_VERSION;
    p.constants = vec![
        Constant::Primitive { kind: 5, bits: 0 },
        Constant::Primitive { kind: 5, bits: 1 },
        Constant::Number(0.0),
    ];
    let tags = &mut p.functions[0].verified_tags;
    *tags = vec![Some(10); 19];
    for r in [0, 1, 2, 13, 16, 18] {
        tags[r] = None;
    }
    tags[7] = Some(1);
    tags[12] = Some(2);
    p
}

#[test]
fn saved_typed_view_snapshot_requires_same_source_and_dominating_less_than() {
    let p = program();
    p.validate().unwrap();
    let f = &p.functions[0];
    let a = Analysis::with_kernels(&p, f, &[]).unwrap();
    let proven = |f: &Function| saved_view_bound(f, &a, 7, 23, 19, 0, 17).is_some();
    assert!(proven(f));
    for (pc, change) in [
        (0, op(3, 1, 13, 0)),                            // another owner
        (3, op(3, 4, 6, 0)),                             // unrelated bound
        (5, op(3, 0, 1, 0)),                             // owner reassignment
        (6, Operation::Jump { target: 14 }),             // bypass comparison
        (12, op(60, 12, 9, (11 << 16) | (14 << 8) | 5)), // <=
        (
            13,
            Operation::Branch {
                register: 12,
                when_false: 14,
            },
        ),
        (15, op(3, 14, 6, 0)),                          // different index
        (16, op(60, 15, 14, (6 << 16) | (1 << 8) | 5)), // i + 1
        (21, op(3, 4, 6, 0)), // overwrite the next iteration's saved bound
        (24, Operation::Jump { target: 7 }), // stale entry
    ] {
        let mut changed = f.clone();
        changed.blocks[pc].operation = change;
        assert!(!proven(&changed), "pc {pc}");
    }
    let mut changed = f.clone();
    changed.releases.push(SuspendMask {
        pc: 19,
        first: 0,
        dead: 1 << 16,
    });
    assert!(!proven(&changed));
}

#[test]
fn saved_typed_view_snapshot_follows_verified_last_use_of_length() {
    let mut p = guard_program(
        vec![
            op(3, 1, 0, 0),
            op(3, 2, 1, 0),
            op(54, 3, 3, (1 << 16) | 2),
            op(3, 4, 3, uvm_runtime::aot::MOVE_LAST_LEAF),
            op(3, 5, 4, uvm_runtime::aot::MOVE_LAST_LEAF),
            op(3, 6, 5, uvm_runtime::aot::MOVE_LAST_LEAF),
            op(0, 7, 6, 0),
            op(3, 8, 7, 0),
            op(0, 9, 6, 0),
            op(3, 10, 9, 0),
            Operation::Poll,
            op(3, 11, 10, 0),
            op(3, 12, 6, 0),
            op(10, 13, 11, 12),
            Operation::Branch {
                register: 13,
                when_false: 27,
            },
            op(3, 14, 8, 0),
            op(3, 15, 1, 0),
            op(3, 16, 10, 0),
            op(54, 17, 36, (2 << 16) | 15),
            op(70, 17, 17, 1),
            op(4, 18, 14, 17),
            op(3, 8, 18, 0),
            op(3, 19, 10, 0),
            op(0, 20, 0, 0),
            op(4, 21, 19, 20),
            op(3, 10, 21, 0),
            Operation::Jump { target: 10 },
            op(3, 22, 8, 0),
            Operation::Return { register: 22 },
        ],
        23,
        1,
    );
    p.constants.push(Constant::Number(0.0));
    p.abi_version = TYPED_ABI_VERSION;
    let tags = &mut p.functions[0].verified_tags;
    *tags = vec![None; 23];
    for r in [7, 9, 10, 11, 16, 19, 20, 21] {
        tags[r] = Some(1);
    }
    tags[13] = Some(2);
    p.validate().unwrap();
    let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
    assert!(ir.contains("%byte_inside_18 = icmp ne i32 %byte_limit_18, 0"));
}
