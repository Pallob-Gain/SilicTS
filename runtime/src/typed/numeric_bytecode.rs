// SilicTS N1 numeric bytecode verification. Project license not selected.
// These are host-derived representation facts, never range or receiver proofs.
use super::Rep;
use crate::Instruction;
use crate::{primitives, Result};

pub(crate) const VERSION: usize = 40;

pub(crate) fn constant(version: usize, kind: u8, bits: u64) -> Result<primitives::Primitive> {
    if version == VERSION && kind == 10 {
        return Err("UVM40 requires f64 constants to use Number".into());
    }
    primitives::Primitive::new(kind, bits)
}

pub(super) fn decode(version: usize, id: usize) -> Result<Rep> {
    if version == VERSION && id >= 15 {
        return Err(format!("invalid UVM40 representation {id}"));
    }
    Rep::decode(id)
}

// Callers of instruction_reads, including liveness and suspension, operate
// only on validated code. No older version admits these new selectors.
pub(crate) fn unary(selector: usize) -> bool {
    primitives::unary(selector) || matches!(selector, 16..=20 | 26..=36)
}

pub(crate) fn valid_primitive(version: usize, operand: usize, registers: usize) -> bool {
    let kind = (operand & 255) as u8;
    let op = (operand >> 8) & 255;
    let valid = if version == VERSION {
        // 0 designates Number (f64). 10 is a storage kind only.
        match op {
            7..=11 | 15..=19 => (1..=8).contains(&kind),
            26..=37 => matches!(kind, 0 | 9),
            _ => kind <= 9 && op <= 25,
        }
    } else {
        primitives::valid_operation(kind, op)
    };
    valid
        && if unary(op) {
            operand >> 16 == 0
        } else {
            operand >> 16 < registers
        }
}

pub(crate) fn valid_buffer(version: usize, selector: usize, argc: usize) -> bool {
    match (version, selector) {
        (VERSION, 58..=67) => argc == 2, // view[index]
        (VERSION, 68..=77) => argc == 3, // view[offset, little-endian]
        (VERSION, 78..=80) => matches!(argc, 2 | 3), // search with optional fromIndex
        _ => crate::valid_buffer_operation(selector, argc),
    }
}

fn machine(kind: usize) -> Rep {
    match kind {
        0 | 10 => Rep::Number,
        1..=9 => Rep::Primitive(kind as u8),
        _ => unreachable!("numeric kind validated before data flow"),
    }
}

// The receiver of a typed read is still opaque. Execution must check it
// before writing this result. In particular the older specialized hints
// (38..46) cannot establish a result kind.
pub(crate) fn result(op: Instruction) -> Option<Rep> {
    const I32: Rep = Rep::Primitive(6);
    Some(match op.opcode {
        30 | 84 => I32,
        31 => Rep::Primitive(1),        // serial byte
        46 => Rep::Primitive(5),        // timer ID
        48 | 49 => Rep::Primitive(8),   // clocks
        51 if op.c == 0 => Rep::Number, // getTime, including invalid dates
        51 if (2..=10).contains(&op.c) => I32,
        54 => match op.b {
            3..=5 | 19 => I32,
            58..=67 => machine(op.b - 57),
            68..=77 => machine(op.b - 67),
            78 => Rep::Bool,
            79 | 80 => I32,
            _ => return None,
        },
        55 => match op.b {
            6 | 9 | 12 | 64 | 69 | 110 | 111 | 166 | 172 | 201 | 225 => I32,
            13 => Rep::Bool,
            66 => Rep::Primitive(3), // charCodeAt
            _ => return None,
        },
        60 => match (op.c >> 8) & 255 {
            12..=14 | 19 | 23..=25 => Rep::Bool,
            _ => machine(op.c & 255),
        },
        _ => return None,
    })
}

// Consult only the converged proof. A Dyn operand still needs the operation's
// runtime check. A concrete incompatible one is a malformed typed program.
#[cfg(not(target_os = "espidf"))]
pub(super) fn compatible(op: Instruction, facts: &[Rep]) -> bool {
    let native = |value| matches!(value, Rep::Primitive(_));
    let integer = |value| matches!(value, Rep::Dyn | Rep::Primitive(1..=8));
    let numeric = |value| matches!(value, Rep::Dyn | Rep::Number | Rep::Primitive(1..=9));
    let accepts = |value, expected| value == Rep::Dyn || value == expected;
    match op.opcode {
        // Generic EQ remains legal for polymorphic code.
        // A proved string selects concatenation and its numeric peer prints
        // at its original width. A dynamic peer is insufficient evidence.
        4 if matches!((facts[op.b], facts[op.c]),
            (Rep::String, Rep::Primitive(1..=9)) | (Rep::Primitive(1..=9), Rep::String)) => true,
        4..=8 => !native(facts[op.b]) && !native(facts[op.c]),
        // BigInt occupies Dyn. A mixed order comparison checks the actual
        // operands at its PC. Concrete machine pairs still use PRIMITIVE.
        10 | 11 => facts[op.b] == Rep::Dyn || facts[op.c] == Rep::Dyn
            || (!native(facts[op.b]) && !native(facts[op.c])),
        13 => !native(facts[op.b]),
        54 if (78..=80).contains(&op.b) => {
            let start = op.c & 0xffff;
            facts[start] == Rep::Dyn
                && numeric(facts[start + 1])
                && (op.c >> 16 == 2 || matches!(facts[start + 2], Rep::Dyn | Rep::Primitive(6) | Rep::Undefined))
        }
        54 if (58..=77).contains(&op.b) => {
            let start = op.c & 0xffff;
            facts[start] == Rep::Dyn
                && if op.b <= 67 {
                    integer(facts[start + 1])
                } else {
                    accepts(facts[start + 1], Rep::Primitive(6))
                        && accepts(facts[start + 2], Rep::Bool)
                }
        }
        60 => {
            let kind = machine(op.c & 255);
            let selector = (op.c >> 8) & 255;
            let left = facts[op.b];
            match selector {
                0 => numeric(left) || left == Rep::String,
                16..=19 => numeric(left),
                _ if !accepts(left, kind) => false,
                _ if unary(selector) => true,
                10 | 11 => integer(facts[op.c >> 16]),
                23..=25 => numeric(facts[op.c >> 16]),
                _ => accepts(facts[op.c >> 16], kind),
            }
        }
        _ => true,
    }
}

// Use UNBOX to establish independently derived inputs, then check both the
// operand window and the serialized output claim, including unused slots.
#[cfg(all(test, not(target_os = "espidf")))]
mod tests {
    use super::*;
    use crate::{
        tests::{function, instruction as op},
        typed::{verify_program, Signature},
        verify_function_full, verify_function_with_hardware,
    };
    use Rep::{Bool, Dyn, Number, Primitive as P, String as Str};

    fn check(version: usize, operation: Instruction, args: &[Rep], output: Rep) -> Result<()> {
        let mut code = Vec::new();
        let mut reps = [Dyn; 5];
        for (index, &arg) in args.iter().enumerate() {
            let slot = index + 1;
            reps[slot] = arg;
            code.push(if arg == Dyn {
                op(3, slot, 0, 0)
            } else {
                op(70, slot, 0, arg.id() as usize)
            });
        }
        reps[4] = output;
        code.extend([operation, op(16, operation.a, 0, 0)]);
        let mut f = function(code, reps.len());
        f.arity = 1;
        f.register_reps = Some(Box::new(reps));
        let constants = [crate::Value::String("key".into())];
        verify_function_full(&f, constants.len(), 0, None, version, 1, &[], &[])?;
        verify_program(
            &[f],
            &constants,
            [0],
            &[Signature {
                inputs: vec![Dyn],
                result: Dyn,
            }],
            version,
        )
    }

    #[test]
    fn new_selectors_have_exact_results_and_versioned_arity() {
        let shape = |version, kind: usize, selector: usize, rhs: usize| {
            let f = function(
                vec![
                    op(0, 1, 0, 0), // r0 deliberately uninitialized
                    op(60, 2, 1, kind | (selector << 8) | (rhs << 16)),
                    op(16, 2, 0, 0),
                ],
                3,
            );
            verify_function_with_hardware(&f, 1, 0, None, version)
        };
        for selector in 16..=25 {
            let unary = selector <= 20;
            let rhs = usize::from(!unary);
            shape(VERSION, 6, selector, rhs).unwrap();
            assert!(shape(38, 6, selector, rhs).is_err());
            assert!(shape(VERSION, 6, selector, 3).is_err());
            if unary {
                assert!(shape(VERSION, 6, selector, 1).is_err());
            } else {
                assert!(shape(VERSION, 6, selector, 0)
                    .unwrap_err()
                    .contains("uninitialized"));
            }
            let expected = if matches!(selector, 19 | 23..=25) {
                Bool
            } else {
                P(6)
            };
            let inst = op(60, 4, 1, 6 | (selector << 8) | ((2 * rhs) << 16));
            check(VERSION, inst, &[P(6), P(6)], expected).unwrap();
            assert!(check(VERSION, inst, &[P(6), P(6)], Dyn).is_err());
        }
        for kind in [0, 9] {
            for selector in (7..=11).chain(15..=19) {
                assert!(!valid_primitive(VERSION, kind | (selector << 8), 1));
            }
        }
        for selector in 26..=36 {
            for (kind, expected, wrong) in [(0, Number, P(9)), (9, P(9), Number)] {
                shape(VERSION, kind, selector, 0).unwrap();
                assert!(shape(VERSION, kind, selector, 1).is_err());
                assert!(shape(38, kind, selector, 0).is_err());
                let inst = op(60, 4, 1, kind | (selector << 8));
                check(VERSION, inst, &[expected], expected).unwrap();
                check(VERSION, inst, &[Dyn], expected).unwrap();
                assert!(check(VERSION, inst, &[wrong], expected).is_err());
                assert!(check(VERSION, inst, &[expected], wrong).is_err());
            }
            assert!(!valid_primitive(VERSION, 6 | (selector << 8), 1));
        }
        for (kind, expected, wrong) in [(0, Number, P(9)), (9, P(9), Number)] {
            // pow requires both registers, including a right operand at r0.
            shape(VERSION, kind, 37, 1).unwrap();
            assert!(shape(38, kind, 37, 1).is_err());
            assert!(shape(VERSION, kind, 37, 0)
                .unwrap_err()
                .contains("uninitialized"));
            assert!(shape(VERSION, kind, 37, 3).is_err());
            let inst = op(60, 4, 1, kind | (37 << 8) | (2 << 16));
            check(VERSION, inst, &[expected, expected], expected).unwrap();
            check(VERSION, inst, &[Dyn, Dyn], expected).unwrap();
            assert!(check(VERSION, inst, &[expected, wrong], expected).is_err());
            assert!(check(VERSION, inst, &[wrong, expected], expected).is_err());
            assert!(check(VERSION, inst, &[expected, expected], wrong).is_err());
        }
        assert!(!valid_primitive(VERSION, 6 | (37 << 8), 1));
        assert!(!valid_primitive(VERSION, 9 | (38 << 8), 1));
    }

    #[test]
    fn comparisons_shifts_conversions_and_extrema_check_proven_kinds() {
        let verify = |kind: usize, selector: usize, lhs, rhs, expected| {
            let right = if matches!(selector, 0 | 16..=20) {
                0
            } else {
                2 << 16
            };
            check(
                VERSION,
                op(60, 4, 1, kind | (selector << 8) | right),
                &[lhs, rhs],
                expected,
            )
        };
        verify(0, 0usize, Str, Dyn, Number).unwrap();
        verify(0, 1, Number, Number, Number).unwrap();
        verify(6, 18, Number, Dyn, P(6)).unwrap();
        assert!(verify(6, 18, Str, Dyn, P(6)).is_err());
        for selector in [10, 11] {
            verify(6, selector, P(6), P(7), P(6)).unwrap();
            assert!(verify(6, selector, P(6), P(9), P(6)).is_err());
        }
        for selector in 23..=25 {
            verify(7, selector, P(7), P(8), Bool).unwrap();
            verify(7, selector, Dyn, Number, Bool).unwrap();
            assert!(verify(7, selector, P(8), P(7), Bool).is_err());
            assert!(verify(7, selector, P(7), Str, Bool).is_err());
        }
        for selector in [21, 22] {
            verify(9, selector, P(9), Dyn, P(9)).unwrap();
            assert!(verify(9, selector, P(9), Number, P(9)).is_err());
        }
        for code in [10, 11] {
            let inst = op(code, 4, 1, 2);
            for args in [[P(7), Dyn], [Dyn, P(9)]] {
                check(VERSION, inst, &args, Bool).unwrap();
                assert!(check(VERSION, inst, &args, P(9)).is_err());
            }
            for args in [[P(7), P(7)], [P(7), P(9)], [P(9), Number], [Bool, P(7)], [P(9), Str]] {
                assert!(check(VERSION, inst, &args, Bool).unwrap_err().contains("numeric operand"));
            }
        }
        for code in [4, 5, 6, 7, 8, 13] {
            let inst = op(code, 4, 1, if code == 13 { 0 } else { 2 });
            for args in [[P(1), Dyn], [Dyn, P(9)]] {
                if code == 13 && args[0] == Dyn {
                    continue;
                }
                assert!(check(VERSION, inst, &args, Dyn)
                    .unwrap_err()
                    .contains("numeric operand"));
            }
        }
        for kind in 1..=9 {
            for args in [[Str, P(kind)], [P(kind), Str]] {
                check(VERSION, op(4, 4, 1, 2), &args, Str).unwrap();
                assert!(check(VERSION, op(4, 4, 1, 2), &args, P(kind)).is_err());
                assert!(check(VERSION, op(5, 4, 1, 2), &args, Dyn).is_err());
            }
        }
        for args in [[P(9), Dyn], [P(9), Bool], [P(8), Dyn], [P(8), Bool]] {
            assert!(check(VERSION, op(4, 4, 1, 2), &args, Dyn).is_err());
        }
        check(VERSION, op(9, 4, 1, 2), &[P(1), Number], Bool).unwrap();
    }

    #[test]
    fn f64_is_a_storage_kind_not_a_second_runtime_tag() {
        assert!(constant(VERSION, 10, 0).is_err());
        constant(38, 10, 0).unwrap();
        assert!(decode(VERSION, 15).is_err());
        assert_eq!(decode(38, 15).unwrap(), P(10));
        for (inst, rep) in [
            (op(70, 4, 1, 15), P(10)),
            (op(68, 4, 1, 0x8001), Bool),
            (op(60, 4, 1, 10), P(10)),
        ] {
            check(38, inst, &[Dyn], rep).unwrap();
            assert!(check(VERSION, inst, &[Dyn], rep).is_err());
        }
        let read = op(73, 4, 1, 10 << 16);
        check(38, read, &[Dyn], P(10)).unwrap();
        check(VERSION, read, &[Dyn], Number).unwrap();
        assert!(check(VERSION, read, &[Dyn], P(10)).is_err());
        let write = op(74, 2, 1, 10 << 16);
        check(VERSION, write, &[Dyn, Number], Dyn).unwrap();
        assert!(check(VERSION, write, &[Dyn, P(9)], Dyn).is_err());
    }

    #[test]
    fn typed_reads_validate_the_entire_window_and_hints_stay_opaque() {
        for kind in 1..=10 {
            let expected = if kind == 10 { Number } else { P(kind as u8) };
            for (selector, args) in [
                (57 + kind, &[Dyn, P(7)][..]),
                (67 + kind, &[Dyn, P(6), Bool][..]),
            ] {
                let inst = op(54, 4, selector, 1 | (args.len() << 16));
                check(VERSION, inst, args, expected).unwrap();
                assert!(check(38, inst, args, expected).is_err());
                assert!(check(VERSION, inst, args, Dyn).is_err());
                assert!(!valid_buffer(VERSION, selector, 5 - args.len()));
                for slot in 0..args.len() {
                    let mut wrong = args.to_vec();
                    wrong[slot] = Number;
                    assert!(check(VERSION, inst, &wrong, expected).is_err());
                }
            }
        }
        let hinted = op(54, 4, 38, 1 | (2 << 16));
        check(VERSION, hinted, &[Dyn, P(6)], Dyn).unwrap();
        assert!(check(VERSION, hinted, &[Dyn, P(6)], P(1)).is_err());
    }

    #[test]
    fn numeric_search_checks_index_and_result_separately_from_the_needle() {
        for (selector, result) in [(78, Bool), (79, P(6)), (80, P(6))] {
            let inst = op(54, 4, selector, 1 | (3 << 16));
            for needle in [Number, P(7), P(9), Dyn] {
                check(VERSION, inst, &[Dyn, needle, P(6)], result).unwrap();
            }
            assert!(check(38, inst, &[Dyn, Number, P(6)], result).is_err());
            assert!(check(VERSION, inst, &[Dyn, Bool, P(6)], result).is_err());
            assert!(check(VERSION, inst, &[Dyn, Number, P(7)], result).is_err());
            assert!(check(VERSION, inst, &[Dyn, Number, P(6)], Number).is_err());
            assert!(valid_buffer(VERSION, selector, 2));
            assert!(!valid_buffer(VERSION, selector, 1));
        }
    }

    #[test]
    fn result_changes_reach_the_independent_proof_only_in_uvm40() {
        for (inst, prev, expected) in [
            (op(30, 4, 1, 0), Number, P(6)),
            (op(31, 4, 1, 2), Number, P(1)),
            (op(46, 4, 1, 2), Dyn, P(5)),
            (op(48, 4, 0, 0), Number, P(8)),
            (op(49, 4, 0, 0), Number, P(8)),
            (op(51, 4, 1, 0), Dyn, Number),
            (op(51, 4, 1, 2), Dyn, P(6)),
            (op(54, 4, 3, 1 | (1 << 16)), Dyn, P(6)),
            (op(55, 4, 64, 1 | (1 << 16)), Number, P(6)),
            (op(55, 4, 66, 1 | (2 << 16)), Dyn, P(3)),
            (op(84, 4, 1, 0), Number, P(6)),
        ] {
            check(38, inst, &[Dyn, Dyn], prev).unwrap();
            check(VERSION, inst, &[Dyn, Dyn], expected).unwrap();
            assert!(check(VERSION, inst, &[Dyn, Dyn], prev).is_err());
        }
    }

    #[test]
    fn typed_section_rejects_forged_results_and_propagates_caller_evidence() {
        // Opaque entry passes the i32 sequence length to a helper computing
        // fits<i32>. Signature headers pack arity and flags little-endian.
        let payload = [
            0x101u16, 0, 2, 3, 0, 11, 2, 2, 11, 2, 0x401, 0, 0, 0x401, 2, 11,
        ];
        let verify = |words: &[u16], operation| {
            let mut functions = [
                function(
                    vec![
                        op(84, 1, 0, 0),
                        op(33, 2, 1, 1 | (1 << 16)),
                        op(16, 2, 0, 0),
                    ],
                    3,
                ),
                function(vec![operation, op(16, 1, 0, 0)], 2),
            ];
            for f in &mut functions {
                f.arity = 1;
                verify_function_full(f, 0, 0, None, VERSION, 1, &[Some(1); 2], &[])?;
            }
            let bytes: Vec<_> = words.iter().flat_map(|w| w.to_le_bytes()).collect();
            let mut reader = crate::Reader {
                source: &mut std::io::Cursor::new(&bytes),
                position: 0,
                limit: bytes.len(),
                boundary_error: "truncated typed section",
                indexed_pixels: false,
                fixed_image: false,
                checksum: u32::MAX,
            };
            let claims = crate::typed::read(&mut reader, &mut functions, &[], VERSION)?;
            assert_eq!(reader.position, bytes.len());
            verify_program(&functions, &[], [0], &claims, VERSION)
        };
        let fits = op(60, 1, 0, 6 | (19 << 8));
        verify(&payload, fits).unwrap();
        for index in [5, 14, 15] {
            for forged in [0, 1, 15] {
                let mut invalid = payload;
                invalid[index] = forged;
                let error = verify(&invalid, fits).unwrap_err();
                assert!(error.contains(if forged == 15 {
                    "invalid UVM40 representation"
                } else {
                    "mismatch"
                }));
            }
        }
        // A mixed comparison still returns Bool but requires an i64 on
        // the left. Only the direct caller proves that operand is i32.
        let comparison = op(60, 1, 0, 8 | (23 << 8));
        assert!(verify(&payload, comparison)
            .unwrap_err()
            .contains("numeric operand"));
    }
}
