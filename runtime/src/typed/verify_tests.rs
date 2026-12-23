// SilicTS independent verifier proof tests. Project license not selected.
use super::{state_rep, verify_program, verify_registers, Rep, Signature};
use crate::tests::{function, instruction};
use crate::{primitives::Primitive, Handler, Value};

#[test]
fn uvm40_record_provenance_crosses_direct_calls_and_rejects_forged_layouts() {
    use crate::record_layout::{Layout, LayoutRef};
    use Rep::{Dyn, Number, Null, Record};
    let record = |key: &str| Value::RecordLayout(LayoutRef::new(Layout::new(vec![
        (key.into(), 11),
    ]).unwrap()));
    let constants = [record("x"), record("other"), Value::Null, Value::Number(42.0),
        Value::String("x".into())];
    let mut caller = function(vec![
        instruction(0, 0, 2, 0), instruction(0, 1, 3, 0),
        instruction(72, 2, 0, 2 << 16), instruction(33, 3, 1, 1 << 16 | 2),
        instruction(73, 4, 3, 11 << 16 | 4), instruction(16, 4, 0, 0),
    ], 5);
    caller.register_reps = Some(Box::new([Null, Number, Record(0), Record(0), Number]));
    let mut echo = function(vec![instruction(3, 1, 0, 0), instruction(16, 1, 0, 0)], 2);
    echo.arity = 1;
    echo.register_reps = Some(Box::new([Record(0), Record(0)]));
    let mut functions = [caller, echo];
    let mut claims = [
        Signature { inputs: vec![], result: Dyn },
        Signature { inputs: vec![Record(0)], result: Record(0) },
    ];
    let check = |f: &[crate::Function], c: &[Signature]| verify_program(f, &constants, &[], [0], c);
    check(&functions, &claims).unwrap();
    for wrong in [Dyn, Record(1), Number] {
        claims[1].result = wrong;
        assert!(check(&functions, &claims).unwrap_err().contains("signature mismatch"));
        claims[1].result = Record(0);
        functions[0].register_reps.as_mut().unwrap()[3] = wrong;
        assert!(check(&functions, &claims).unwrap_err().contains("representation mismatch"));
        functions[0].register_reps.as_mut().unwrap()[3] = Record(0);
    }
    assert!(super::numeric_bytecode::decode(Record(0).wire_id()).is_err());

    // The join is allowed to return null. Even a self-consistent set of
    // forged present-object claims must fail the independent register proof.
    functions[0].code.insert(3, instruction(15, 1, 0, 5));
    functions[0].code.insert(4, instruction(0, 2, 2, 0));
    assert!(check(&functions, &claims).is_err());
    functions[0].register_reps.as_mut().unwrap()[2..4].fill(Dyn);
    functions[1].register_reps.as_mut().unwrap().fill(Dyn);
    claims[1] = Signature { inputs: vec![Dyn], result: Dyn };
    check(&functions, &claims).unwrap();
}

#[test]
fn heap_requires_matching_feature_layout_key_and_initialized_registers() {
    use super::verify_heap_features;
    use crate::{record_layout::Layout, verify_binding, verify_function_with_hardware};
    let layout = Layout::new(vec![("x".into(), 11)]).unwrap();
    let constants = [
        Value::RecordLayout(crate::record_layout::LayoutRef::new(layout)),
        Value::String("x".into()),
        Value::String(String::new().into()),
        Value::String("é".repeat(2049).into()),
    ];
    let field = (11 << 16) | 1;
    let new = instruction(72, 2, 0, 2 << 16);
    let get = instruction(73, 3, 2, field);
    let set = instruction(74, 1, 2, field);
    let load = instruction(0, 0, 1, 0);
    let ret = instruction(16, 0, 0, 0);
    let verify = |op, flags| verify_heap_features(flags, &[function(vec![op], 4)], &constants);
    verify(load, 0x101).unwrap();
    assert!(verify(load, 0x103).is_err());
    for op in [new, get, set] {
        verify(op, 0x103).unwrap();
        assert!(verify(op, 0x101).is_err());
        assert!(verify(op, 0x107).is_err());
        let f = function(vec![load, op, ret], 4);
        assert!(verify_function_with_hardware(&f, 4, 0, None)
            .unwrap_err()
            .contains("uninitialized register"));
        assert_eq!(verify_binding(&f).is_ok(), op.opcode == 73);
    }
    for op in [
        instruction(72, 2, 1, 2 << 16),
        instruction(72, 2, 0, 3 << 16),
        instruction(73, 3, 2, 11 << 16),
        instruction(73, 3, 2, (11 << 16) | 2),
        instruction(74, 1, 2, (11 << 16) | 3),
        instruction(74, 1, 2, (11 << 16) | 4),
    ] {
        assert!(verify(op, 0x103).is_err());
    }
    let validate = |op| {
        let code = vec![load, instruction(3, 1, 0, 0), new, op, ret];
        verify_function_with_hardware(&function(code, 4), 4, 0, None)
    };
    validate(get).unwrap();
    validate(set).unwrap();
    validate(instruction(73, 3, 2, (13 << 16) | 1)).unwrap();
    validate(instruction(74, 1, 2, (13 << 16) | 1)).unwrap();
    for op in [
        instruction(72, 2, 0, (2 << 16) | 3),
        instruction(73, 3, 2, 1),
        instruction(74, 1, 2, (14 << 16) | 1),
        instruction(74, 3, 2, field), // the source, not a destination
        instruction(73, 4, 2, field),
    ] {
        assert!(validate(op).is_err());
    }
}

#[test]
fn heap_field_proofs_are_derived_from_checked_kinds() {
    for kind in 1..=12 {
        let operand = kind << 16;
        let mut f = function(
            vec![
                instruction(72, 2, 1, 2 << 16),
                instruction(73, 3, 2, operand),
                instruction(74, 3, 2, operand),
                instruction(16, 3, 0, 0),
            ],
            4,
        );
        f.arity = 2;
        let expected = match kind {
            10 | 11 => Rep::Number,
            12 => Rep::Bool,
            _ => Rep::Primitive(kind as u8),
        };
        f.register_reps = Some(Box::new([Rep::Dyn, Rep::Dyn, Rep::Dyn, expected]));
        verify_registers(&f, &[]).unwrap();
        f.register_reps.as_mut().unwrap()[3] = Rep::Dyn;
        assert!(verify_registers(&f, &[]).is_err());
        f.register_reps.as_mut().unwrap()[3] = expected;
        // Both binary64 kinds are stored from a Number.
        let other = if kind == 10 { 12 } else { (kind % 12) + 1 };
        f.code[2].c = other << 16;
        assert!(verify_registers(&f, &[])
            .unwrap_err()
            .contains("heap operand"));
    }
}

#[test]
fn contract_rounds_are_synchronous_and_bounded() {
    use Rep::{Dyn, Number};
    // The entry argument propagates right, the final constant propagates
    // left. The fourth round cannot use fresh evidence from the same round.
    let mut functions = Vec::new();
    let mut claims = Vec::new();
    for id in 0..=5 {
        let mut code = Vec::new();
        if id == 0 {
            code.push(instruction(0, 0, 0, 0));
        }
        code.push(if id == 5 {
            instruction(0, 1, 0, 0)
        } else {
            instruction(33, 1, id + 1, 1 << 16)
        });
        code.push(instruction(16, 1, 0, 0));
        let mut f = function(code, 2);
        f.arity = usize::from(id != 0);
        f.register_reps = Some(Box::new([
            if id == 5 { Dyn } else { Number },
            if id == 0 { Dyn } else { Number },
        ]));
        claims.push(Signature {
            inputs: vec![if id == 5 { Dyn } else { Number }; f.arity],
            result: if id < 2 { Dyn } else { Number },
        });
        functions.push(f);
    }
    let verify =
        |claims: &[Signature]| verify_program(&functions, &[Value::Number(1.0)], &[], [0], claims);
    verify(&claims).unwrap();
    claims[5].inputs[0] = Number;
    assert!(verify(&claims).unwrap_err().contains("signature mismatch"));
    claims[5].inputs[0] = Dyn;
    claims[1].result = Number;
    assert!(verify(&claims).unwrap_err().contains("signature mismatch"));
    claims[1].result = Dyn;
    functions[1].register_reps.as_mut().unwrap()[1] = Dyn;
    assert!(
        verify_program(&functions, &[Value::Number(1.0)], &[], [0], &claims)
            .unwrap_err()
            .contains("register representation mismatch")
    );
}

#[test]
fn contracts_merge_calls_per_slot_and_exclude_dynamic_entries() {
    use Rep::{Bool, Dyn, Number};
    let mut caller = function(
        vec![
            instruction(0, 0, 0, 0),
            instruction(0, 1, 0, 0),
            instruction(0, 2, 1, 0),
            instruction(0, 3, 0, 0),
            instruction(33, 4, 1, 2 << 16),
            instruction(33, 4, 1, (2 << 16) | 2),
            instruction(16, 4, 0, 0),
        ],
        6,
    );
    let mut callee = function(vec![instruction(16, 1, 0, 0)], 2);
    callee.arity = 2;
    caller.register_reps = Some(Box::new([Number, Number, Bool, Number, Number, Dyn]));
    callee.register_reps = Some(Box::new([Dyn, Number]));
    let mut functions = [caller, callee];
    let constants = [Value::Number(42.0), Value::Bool(true)];
    let mut claims = [
        Signature {
            inputs: vec![],
            result: Dyn,
        },
        Signature {
            inputs: vec![Dyn, Number],
            result: Number,
        },
    ];
    verify_program(&functions, &constants, &[], [0], &claims).unwrap();
    assert!(verify_program(&functions, &constants, &[], [0, 1], &claims).is_err());
    claims[1] = Signature {
        inputs: vec![Dyn, Dyn],
        result: Dyn,
    };
    functions[0].register_reps.as_mut().unwrap()[4] = Dyn;
    functions[1].register_reps.as_mut().unwrap()[1] = Dyn;
    verify_program(&functions, &constants, &[], [0, 1], &claims).unwrap();
    functions[0].code.insert(0, instruction(36, 5, 1, 0));
    verify_program(&functions, &constants, &[], [0], &claims).unwrap();
}

#[test]
fn polls_bound_back_edges_handlers_and_longest_forward_paths() {
    use crate::verify_function_with_hardware;
    let poll = instruction(65, 0, 0, 0);
    let load = instruction(0, 0, 0, 0);
    let ret = instruction(16, 0, 0, 0);
    let verify = |code| verify_function_with_hardware(&function(code, 1), 1, 0, None);
    for op in [
        instruction(65, 1, 0, 0),
        instruction(65, 0, 1, 0),
        instruction(65, 0, 0, 1),
    ] {
        assert!(verify(vec![op, load, ret]).is_err());
    }
    let f = function(vec![poll, load, ret], 1);
    assert_eq!(
        run_boundary(&f, &Value::Number(4.0)).unwrap(),
        Value::Number(4.0)
    );
    for op in [14, 15] {
        let back = instruction(op, 0, 0, 0);
        assert!(verify(vec![load, back, ret]).unwrap_err().contains("POLL"));
        verify(vec![poll, load, back, ret]).unwrap();
    }
    let mut code = vec![load; 255];
    code.push(ret);
    verify(code.clone()).unwrap();
    code.insert(252, poll); // moves to 253 when the branch is inserted
    code.insert(252, instruction(15, 0, 0, 254)); // skip the only POLL
    assert!(verify(code.clone()).unwrap_err().contains("distance"));
    code[254] = poll;
    verify(code).unwrap();
    let mut unreachable = vec![load; 259];
    unreachable[1] = ret;
    assert!(verify(unreachable).unwrap_err().contains("distance"));

    let mut f = function(vec![load, load, instruction(27, 0, 0, 0)], 1);
    f.handlers.push(Handler {
        start: 2,
        end: 3,
        catch_pc: 0,
        register: 0,
    });
    crate::prepare_handlers(&mut f).unwrap();
    assert!(verify_function_with_hardware(&f, 1, 0, None)
        .unwrap_err()
        .contains("POLL"));
    f.code[0] = poll;
    verify_function_with_hardware(&f, 1, 0, None).unwrap();
}

#[test]
fn fatal_guards_and_sequence_operands_are_verified_before_execution() {
    use crate::{verify_binding, verify_binding_for, verify_function_with_hardware, Property};
    let verify = |op| {
        let f = function(
            vec![
                instruction(0, 0, 0, 0),
                instruction(0, 1, 0, 0),
                op,
                instruction(16, 0, 0, 0),
            ],
            3,
        );
        verify_function_with_hardware(&f, 1, 0, None)
    };
    for op in [
        instruction(66, 3, 0, 0),
        instruction(67, 0, 0, 0),
        instruction(81, 2, 0, 1),
        instruction(82, 0, 1, 1),
        instruction(83, 2, 0, 1),
        instruction(84, 2, 0, 0),
        instruction(84, 2, 0, 2),
        instruction(84, 2, 0, 0x10002),
    ] {
        verify(op).unwrap();
    }
    for op in [
        instruction(66, 0, 0, 0),
        instruction(66, 1, 0, 1),
        instruction(67, 0, 1, 0),
        instruction(67, 3, 0, 0),
        instruction(81, 1, 0, 3),
        instruction(82, 0, 1, 3),
        instruction(83, 0, 3, 0),
        instruction(84, 0, 0, 4),
        instruction(84, 0, 0, 0x10000),
        instruction(84, 0, 0, 0x10004),
        instruction(84, 0, 0, 0x20001),
    ] {
        assert!(verify(op).unwrap_err().contains("invalid instruction"));
    }
    for op in [
        instruction(67, 2, 0, 0),
        instruction(81, 1, 0, 2),
        instruction(82, 0, 1, 2),
        instruction(83, 1, 2, 0),
        instruction(84, 0, 1, 3),
        instruction(84, 0, 1, 0x10003),
    ] {
        assert!(verify(op).unwrap_err().contains("uninitialized register"));
    }
    for op in [instruction(82, 0, 1, 1), instruction(84, 0, 1, 2)] {
        let f = function(vec![op, instruction(16, 0, 0, 0)], 2);
        assert!(verify_binding(&f).is_err());
        assert!(verify_binding_for(&f, Property::ChartData).is_err());
    }
    let terminal = function(vec![instruction(66, 2, 0, 0)], 1);
    verify_function_with_hardware(&terminal, 0, 0, None).unwrap();
}

#[test]
fn panic_claims_cannot_turn_dynamic_sequence_reads_into_verified_numbers() {
    let mut f = function(
        vec![
            instruction(81, 2, 0, 1),
            instruction(67, 2, 0, 0),
            instruction(83, 3, 0, 1),
            instruction(84, 4, 0, 0),
            instruction(16, 4, 0, 0),
        ],
        5,
    );
    f.arity = 2;
    f.register_reps = Some(Box::new([
        Rep::Dyn,
        Rep::Dyn,
        Rep::Dyn,
        Rep::Dyn,
        Rep::Primitive(6),
    ]));
    verify_registers(&f, &[]).unwrap();
    for id in 2..4 {
        f.register_reps.as_mut().unwrap()[id] = Rep::Number;
        assert!(verify_registers(&f, &[]).is_err());
        f.register_reps.as_mut().unwrap()[id] = Rep::Dyn;
    }
}

#[test]
fn boundaries_require_valid_operands_and_initialized_sources() {
    use crate::{verify_binding, verify_function_with_hardware};
    let verify = |op| {
        let f = function(
            vec![instruction(0, 0, 0, 0), op, instruction(16, 1, 0, 0)],
            2,
        );
        verify_binding(&f).unwrap();
        verify_function_with_hardware(&f, 1, 0, None)
    };
    for (opcode, c) in [(68, 1), (68, 0x7fff), (69, 0), (70, 1), (70, 14)] {
        let op = instruction(opcode, 1, 0, c);
        assert_eq!(crate::writes(&op), Some(1));
        assert_eq!(crate::reads(&op), [Some(0), None]);
        verify(op).unwrap();
        assert!(verify(instruction(opcode, 2, 0, c)).is_err());
        assert!(verify(instruction(opcode, 1, 2, c)).is_err());
        assert!(verify(instruction(opcode, 1, 1, c))
            .unwrap_err()
            .contains("uninitialized register"));
    }
    for (opcode, c) in [(68, 0), (68, 0x8000), (69, 1), (70, 0), (70, 15), (70, 257)] {
        assert!(verify(instruction(opcode, 1, 0, c))
            .unwrap_err()
            .contains("invalid instruction"));
    }
}

#[test]
fn unchecked_profiling_drops_move_hints_with_their_register_types() {
    let mut package = crate::tests::fixture();
    let mut f = function(vec![instruction(3, 1, 0, 0), instruction(16, 1, 0, 0)], 2);
    f.arity = 1;
    f.register_reps = Some(Box::new([Rep::String, Rep::String]));
    f.prepare_final_moves();
    assert!(f.transfers_string(0));
    package.functions[0] = f;
    package.disable_register_checks_for_profiling();
    assert_eq!(package.functions[0].move_operand(0), 0);
}

#[test]
fn box_forgets_exact_facts_and_unbox_establishes_a_new_one() {
    let mut package = crate::tests::fixture();
    assert_eq!(package.aot_register_tag(0, 0), None);
    let mut f = function(
        vec![
            instruction(0, 0, 0, 0),
            instruction(69, 1, 0, 0),
            instruction(68, 2, 1, 2),
            instruction(70, 3, 1, 1),
            instruction(16, 3, 0, 0),
        ],
        4,
    );
    let reps = [Rep::Number, Rep::Dyn, Rep::Bool, Rep::Number];
    f.register_reps = Some(Box::new(reps));
    let constants = [Value::Number(4.0)];
    verify_registers(&f, &constants).unwrap();
    for (slot, wrong) in [(1, Rep::Number), (2, Rep::Dyn), (3, Rep::Primitive(10))] {
        f.register_reps.as_mut().unwrap()[slot] = wrong;
        assert!(verify_registers(&f, &constants).is_err());
        f.register_reps.as_mut().unwrap()[slot] = reps[slot];
    }
    package.functions[0] = f;
    for (i, tag) in [Some(1), None, Some(2), Some(1), None]
        .into_iter()
        .enumerate()
    {
        assert_eq!(package.aot_register_tag(0, i), tag);
    }
    package.disable_register_checks_for_profiling();
    assert_eq!(package.aot_register_tag(0, 0), None);
}

fn run_boundary(
    f: &crate::Function,
    value: &Value,
) -> std::result::Result<Value, crate::ExecutionFailure> {
    crate::execute(
        f,
        std::slice::from_ref(value),
        &mut [],
        &mut [],
        100,
        &mut crate::Metrics::default(),
        &mut 0,
        &mut crate::NativeState::default(),
    )
    .map(|(value, _, _)| value)
}

#[test]
fn tag_test_uses_the_live_value_even_when_boxed_or_aliased() {
    let mut values = vec![
        Value::Buffer(std::rc::Rc::from([1u8, 2])),
        Value::Number(0.0),
        Value::Bool(false),
        Value::String(String::new().into()),
        Value::Null,
        Value::Undefined,
    ];
    for kind in 1..=9 {
        values.push(Value::primitive(Primitive::new(kind, 1).unwrap()));
    }
    for (tag, value) in values.iter().enumerate() {
        let bit = 1usize << tag;
        for mask in [bit, 0x7fff ^ bit, 0x7fff, 1] {
            let mut f = function(
                vec![
                    instruction(0, 0, 0, 0),
                    instruction(69, 1, 0, 0),
                    instruction(68, 1, 1, mask),
                    instruction(16, 1, 0, 0),
                ],
                2,
            );
            f.register_reps = Some(Box::new([Rep::decode(tag).unwrap(), Rep::Dyn]));
            verify_registers(&f, std::slice::from_ref(value)).unwrap();
            assert_eq!(
                run_boundary(&f, value).unwrap(),
                Value::Bool(mask & bit != 0)
            );
        }
        if tag != 0 {
            let mut f = function(
                vec![
                    instruction(0, 0, 0, 0),
                    instruction(69, 0, 0, 0),
                    instruction(70, 0, 0, tag),
                    instruction(70, 1, 0, tag),
                    instruction(16, 1, 0, 0),
                ],
                2,
            );
            f.register_reps = Some(Box::new([Rep::Dyn, Rep::decode(tag).unwrap()]));
            verify_registers(&f, std::slice::from_ref(value)).unwrap();
            let returned = run_boundary(&f, value).unwrap();
            assert_eq!(Rep::of(&returned).id() as usize, tag);
            assert!(returned.same_value(value));
        }
    }
}

#[test]
fn unbox_mismatch_is_fatal_at_the_original_pc_even_in_profiling_mode() {
    for (input, tag) in [
        (Value::Number(1.0), 14),
        (
            Value::primitive(Primitive::new(9, 1.0f32.to_bits().into()).unwrap()),
            1,
        ),
        (Value::Null, 5),
        (Value::Undefined, 4),
    ] {
        let mut f = function(
            vec![
                instruction(0, 0, 0, 0),
                instruction(69, 1, 0, 0),
                instruction(70, 1, 1, tag),
                instruction(16, 1, 0, 0),
                instruction(16, 2, 0, 0),
            ],
            3,
        );
        f.handlers.push(Handler {
            start: 2,
            end: 3,
            catch_pc: 4,
            register: 2,
        });
        f.handler_at[2] = Some(0);
        f.register_reps = Some(Box::new([Rep::of(&input), Rep::Dyn, Rep::Dyn]));
        verify_registers(&f, std::slice::from_ref(&input)).unwrap();
        for _ in 0..2 {
            let failure = run_boundary(&f, &input).unwrap_err();
            assert_eq!(failure.function, "test");
            assert_eq!(failure.pc, 2);
            assert!(
                matches!(failure.error, crate::ExecutionError::Trap(s) if s == "panic: typed violation")
            );
            f.register_reps = None;
        }
    }
}

#[test]
fn a_state_load_has_the_representation_of_the_initial_value() {
    use Rep::{Bool, Dyn, Number, String};
    let wide = Value::primitive(Primitive::new(10, 1).unwrap());
    let small = Value::primitive(Primitive::new(6, 0).unwrap());
    let initial = [Value::Number(0.0), Value::Bool(false), Value::String("a".into()), small, wide, Value::Null, Value::Undefined];
    let states: Vec<_> = initial.iter().map(state_rep).collect();
    let expected = [Number, Bool, String, Rep::Primitive(6), Rep::Primitive(10), Dyn, Dyn];
    assert_eq!(states, expected);
    for (state, rep) in expected.into_iter().enumerate() {
        let check = |claim, states: &[Rep]| {
            let mut f = function(vec![instruction(1, 0, state, 0), instruction(16, 0, 0, 0)], 1);
            f.register_reps = Some(Box::new([claim]));
            verify_program(&[f], &[], states, [0], &[Signature { inputs: vec![], result: Dyn }])
        };
        check(rep, &states).unwrap();
        for wrong in [Number, Bool, String, Rep::Primitive(5), Dyn].into_iter().filter(|&wrong| wrong != rep) {
            assert!(check(wrong, &states).unwrap_err().contains("mismatch"));
        }
        // Another state cannot vouch for this one.
        let mut other = states.clone();
        other[state] = Dyn;
        assert_eq!(check(rep, &other).is_ok(), rep == Dyn);
    }
    // One destination joins every state that it can hold.
    let mut f = function(vec![instruction(1, 0, 0, 0), instruction(1, 0, 1, 0), instruction(16, 0, 0, 0)], 1);
    f.register_reps = Some(Box::new([Dyn]));
    verify_program(&[f], &[], &states, [0], &[Signature { inputs: vec![], result: Dyn }]).unwrap();
}

// The proof lets native code read the payload without a check. Compare it with
// what the runtime returns for every kind of operand.
#[test]
fn conversions_and_math_results_are_numbers_or_failures() {
    let values = [Value::Number(-0.0), Value::Number(f64::NAN), Value::Number(37.5), Value::Bool(true), Value::Null,
        Value::Undefined, Value::String(" 12px".into()), Value::String("0x1f".into()), Value::String("".into()),
        Value::primitive(Primitive::new(8, u64::MAX).unwrap()), Value::primitive(Primitive::new(1, 200).unwrap()),
        Value::BigInt(crate::bigint::BigInt::parse("-7").unwrap())];
    let mut registry = crate::values::Registry::default();
    let mut results = 0;
    for selector in [35].into_iter().chain(96..=109).chain([114, 115]) {
        let operands = 1 + usize::from(matches!(selector, 101 | 102));
        for value in &values {
            let args = [value, &values[2]];
            if let Ok(result) = registry.operation(selector, &args[..operands], 0) {
                assert_eq!(Rep::of(&result), Rep::Number, "{selector} of {value:?}");
                results += 1;
            }
        }
        let mut f = function(vec![instruction(55, 1, selector, 1 << 16), instruction(16, 1, 0, 0)], 2);
        f.arity = 1;
        f.register_reps = Some(Box::new([Rep::Dyn, Rep::Number]));
        verify_registers(&f, &[]).unwrap();
        for wrong in [Rep::Dyn, Rep::Bool, Rep::Primitive(9)] {
            f.register_reps.as_mut().unwrap()[1] = wrong;
            assert!(verify_registers(&f, &[]).is_err(), "{selector}");
        }
    }
    assert!(results > 60, "{results}");
}

#[test]
fn typed_arithmetic_reaches_a_fixed_point_and_rejects_false_or_weakened_claims() {
    let mut f = function(
        vec![
            instruction(0, 0, 0, 0),
            instruction(3, 1, 0, 0),
            instruction(4, 2, 1, 0),
            instruction(3, 1, 2, 0),
            instruction(10, 3, 1, 0),
            instruction(15, 3, 2, 0),
            instruction(16, 1, 0, 0),
        ],
        4,
    );
    let constants = [Value::Number(1.0)];
    assert!(verify_registers(&f, &constants).is_err());
    f.register_reps = Some(Box::new([Rep::Number, Rep::Number, Rep::Number, Rep::Bool]));
    verify_registers(&f, &constants).unwrap();
    for incorrect in [Rep::String, Rep::Dyn, Rep::Primitive(10)] {
        f.register_reps.as_mut().unwrap()[1] = incorrect;
        let error = verify_registers(&f, &constants).unwrap_err();
        assert!(error.contains("test r1"), "{error}");
    }
}

#[test]
fn typed_evidence_includes_implicit_writes_and_propagates_conflicts() {
    let mut f = function(
        vec![
            instruction(0, 0, 0, 0),
            instruction(0, 1, 0, 0),
            instruction(0, 2, 0, 0),
            instruction(0, 3, 0, 0),
            instruction(63, 2, 0, 3),
            instruction(0, 4, 0, 0),
            instruction(3, 5, 4, 0),
            instruction(0, 4, 1, 0),
            instruction(3, 6, 7, 0),
            instruction(3, 7, 6, 0),
        ],
        8,
    );
    f.arity = 1;
    f.handlers.push(Handler {
        start: 0,
        end: 1,
        catch_pc: 1,
        register: 1,
    });
    let constants = [Value::Number(1.0), Value::String("conflict".into())];
    f.register_reps = Some(Box::new([Rep::Dyn; 8]));
    verify_registers(&f, &constants).unwrap();
    for id in 0..8 {
        f.register_reps.as_mut().unwrap()[id] = Rep::Number;
        assert!(verify_registers(&f, &constants).is_err(), "accepted r{id}");
        f.register_reps.as_mut().unwrap()[id] = Rep::Dyn;
    }
}

#[test]
fn typed_primitive_width_and_comparison_checks_are_exact() {
    for kind in 1u8..=9 {
        let mut f = function(
            vec![
                instruction(0, 0, 0, 0),
                instruction(60, 1, 0, 0x100 | kind as usize),
                instruction(60, 2, 1, 0xc00 | kind as usize),
                instruction(16, 2, 0, 0),
            ],
            3,
        );
        let constants = [Value::primitive(Primitive::new(kind, 1).unwrap())];
        let rep = Rep::decode(5 + kind as usize).unwrap();
        f.register_reps = Some(Box::new([rep, rep, Rep::Bool]));
        verify_registers(&f, &constants).unwrap();
        f.check_register(1, &constants[0], 1).unwrap();
        let message = f.check_register(1, &Value::Number(1.0), 1).unwrap_err();
        assert!(message.contains("test@1: r1"), "{message}");
    }
}

#[test]
fn call_discard_needs_a_dedicated_slot_and_an_immediate_contract() {
    use crate::{verify_function_full, CALL_DISCARD};
    use Rep::{Dyn, Number, String as Text};
    let mut caller = function(
        vec![
            instruction(0, 0, 0, 0),
            instruction(33, 1, 1, CALL_DISCARD | (1 << 16)),
            instruction(16, 0, 0, 0),
        ],
        2,
    );
    let operands =
        |f: &crate::Function| verify_function_full(f, 1, 0, None, 0, &[None, Some(1)], &[]);
    operands(&caller).unwrap();
    caller.code[2].a = 1;
    assert!(operands(&caller).unwrap_err().contains("discarded CALL"));
    caller.code[2].a = 0;
    caller.code[1].c |= 1;
    assert!(operands(&caller).unwrap_err().contains("discarded CALL"));
    caller.code[1].c ^= 1;
    let mut callee = function(vec![instruction(16, 0, 0, 0)], 1);
    callee.arity = 1;
    for (constant, rep, valid) in [
        (Value::Number(2.0), Number, true),
        (Value::String("live".into()), Text, false),
    ] {
        caller.register_reps = Some(Box::new([rep, rep]));
        callee.register_reps = Some(Box::new([rep]));
        let claims = [
            Signature { inputs: vec![], result: Dyn },
            Signature { inputs: vec![rep], result: rep },
        ];
        let result = verify_program(&[caller.clone(), callee.clone()], &[constant], &[], [0], &claims);
        if valid {
            result.unwrap();
        } else {
            assert!(result.unwrap_err().contains("discarded CALL"));
        }
    }
}
