// SilicTS direct fixed-width loop calls. Project license not selected.
use super::*;

fn counted(kind: u8, start: u64, limit: u64, step: u64) -> Program {
    // f(x) { let i = start; while (i < limit) { x += i; i += step; } return x; }
    let k = kind as usize;
    let mut p = guard_program(
        vec![
            constant(1),
            op(0, 2, 1, 0),
            op(0, 3, 2, 0),
            Operation::Poll,
            op(3, 4, 1, 0),
            op(60, 5, 4, k),
            op(60, 6, 5, k | 13 << 8 | 2 << 16),
            Operation::Branch {
                register: 6,
                when_false: 11,
            },
            op(60, 0, 0, k | 1 << 8 | 1 << 16),
            op(60, 1, 1, k | 1 << 8 | 3 << 16),
            Operation::Jump { target: 3 },
            Operation::Return { register: 0 },
        ],
        7,
        1,
    );
    p.abi_version = uvm_runtime::aot::TYPED_ABI_VERSION;
    p.constants = [start, limit, step]
        .map(|bits| Constant::Primitive { kind, bits })
        .to_vec();
    p.functions[0].verified_tags = vec![Some(kind + 5); 7];
    p.functions[0].verified_tags[6] = Some(2);
    p
}

#[test]
fn primitive_loop_keeps_data_native_and_charges_final_test() {
    for kind in 1..=8 {
        let p = counted(kind, 0, 3, 1);
        let proof = kernels(&p);
        let k = proof[0].as_ref().unwrap();
        assert_eq!(k.instructions, 3 + 3 * 8 + 5 + 1);
        assert!(k.branching);
        let mut ir = String::new();
        emit_kernels(&mut ir, &p, &proof, true, usize::MAX).unwrap();
        assert!(ir.contains("br label %flow3"));
        assert!(ir.contains("store i32 %total11, ptr %pending"));
        assert!(!ir.contains("@uvm_aot_set_primitive"));
    }
}

#[test]
fn primitive_loop_respects_signed_order_wrap_and_budget() {
    // Signed -2, -1, 0 then 1. Unsigned 254 is already above the bound.
    assert_eq!(
        kernels(&counted(2, 254, 1, 1))[0]
            .as_ref()
            .unwrap()
            .instructions,
        33
    );
    assert_eq!(
        kernels(&counted(1, 254, 1, 1))[0]
            .as_ref()
            .unwrap()
            .instructions,
        12 // Whole-body size is the minimum static budget, including the skipped body.
    );
    // 254 + 2 never reaches 255 in u8. Never infer a single turn from 256.
    assert!(kernels(&counted(1, 254, 255, 2))[0].is_none());
    assert!(kernels(&counted(5, 0, 100, 1))[0].is_none());
    assert!(kernels(&counted(5, 0, 1, 0))[0].is_none());
}

#[test]
fn primitive_loop_rejects_input_dependent_paths_and_overwrites() {
    for pc in [0, 1, 2, 9] {
        let mut p = counted(5, 0, 3, 1);
        let destination = [1, 2, 3].get(pc).copied().unwrap_or(1);
        p.functions[0].blocks[pc].operation = op(3, destination, 0, 0);
        assert!(kernels(&p)[0].is_none());
    }
}
