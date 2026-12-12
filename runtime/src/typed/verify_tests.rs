// SilicTS independent UVM38 proof tests. Project license not selected.
use super::{verify_registers, Rep};
use crate::tests::{function, instruction};
use crate::{primitives::Primitive, Handler, Value};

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
    for kind in 1u8..=10 {
        let mut f = function(
            vec![
                instruction(0, 0, 0, 0),
                instruction(60, 1, 0, 0x100 | kind as usize),
                instruction(60, 2, 1, 0xc00 | kind as usize),
                instruction(16, 2, 0, 0),
            ],
            3,
        );
        let constants = [Value::Primitive(Primitive::new(kind, 1).unwrap())];
        let rep = Rep::decode(5 + kind as usize).unwrap();
        f.register_reps = Some(Box::new([rep, rep, Rep::Bool]));
        verify_registers(&f, &constants).unwrap();
        f.check_register(1, &constants[0], 1).unwrap();
        let message = f.check_register(1, &Value::Number(1.0), 1).unwrap_err();
        assert!(message.contains("test@1: r1"), "{message}");
    }
}
