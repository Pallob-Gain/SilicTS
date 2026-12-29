// SilicTS direct call effect tests. Project license not selected.
use super::*;
use crate::scalar::tests::guard_program;

const fn op(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
    Operation::Value { opcode, a, b, c }
}

fn call(target: usize) -> Operation {
    Operation::Call { target, destination: 4, arguments: 1 << 16 }
}

const RETURN: Operation = Operation::Return { register: 0 };
const PUSH: Operation = op(84, 4, 0, 1 << 16 | 2);

/// One function for each list of operations, and what a call of each keeps.
fn effects(bodies: &[&[Operation]]) -> Vec<Keeps> {
    program(bodies).functions.iter().map(|f| f.bindings.keeps).collect()
}

fn program(bodies: &[&[Operation]]) -> Program {
    let mut result = guard_program(vec![RETURN], 8, 1);
    result.constants = ["at", "seen"].map(|key| Constant::String(key.into())).to_vec();
    let functions = bodies.iter().map(|operations| {
        let mut f = guard_program([operations, [RETURN].as_slice()].concat(), 8, 1).functions.remove(0);
        // Register 5 holds the cell of an i32, register 6 that of a reference.
        f.bindings.cell_tags = vec![None, None, None, None, None, Some(11), None, None];
        f
    }).collect();
    result.functions = functions;
    plan(&mut result);
    result
}

fn flags(keeps: Keeps) -> [bool; 3] {
    [keeps.lists, keeps.bodies, keeps.variables]
}

#[test]
fn an_unknown_function_keeps_nothing() {
    assert_eq!(flags(Keeps::default()), [false; 3]);
    let p = guard_program(vec![RETURN], 8, 1);
    assert_eq!(super::call(&p, call(0)), Keeps::default());
    assert_eq!(super::call(&p, call(9)), Keeps::default());
    // Reads, arithmetic and stores in typed arrays keep everything.
    let quiet = [op(38, 4, 5, 0), op(39, 5, 4, 0), op(81, 4, 0, 1), op(54, 4, 52, 3 << 16 | 1), op(60, 4, 1, 6 | 1 << 8 | 2 << 16)];
    assert_eq!(flags(effects(&[&quiet])[0]), [true; 3]);
    for (operation, expected) in [
        (PUSH, [false, true, true]),
        (op(82, 0, 1, 2), [false, true, true]),
        (op(39, 6, 4, 0), [true, true, false]),
        // A property store with a computed key, a call of a value, a native call and a wait.
        (op(55, 4, 2, 3 << 16 | 1), [false; 3]),
        (op(40, 4, 1, 0), [false; 3]),
        (op(35, 4, 0, 0), [false; 3]),
        (op(42, 4, 1, 0), [false; 3]),
    ] {
        assert_eq!(flags(effects(&[&[operation]])[0]), expected, "{operation:?}");
    }
}

#[test]
fn effects_reach_every_caller_through_any_number_of_calls() {
    // 0 -> 1 -> 2 pushes. 3 and 4 call each other, and 4 calls 0. 5 and 6 only call each other.
    let all = effects(&[&[call(1)], &[call(2)], &[PUSH], &[call(4)], &[call(3), call(0)], &[call(6)], &[call(5), call(6)]]);
    assert_eq!(all.iter().map(|keeps| keeps.lists).collect::<Vec<_>>(), [false, false, false, false, false, true, true]);
    assert!(all.iter().all(|keeps| keeps.bodies && keeps.variables));
    // A function that waits or yields can leave its work for later.
    let mut p = program(&[&[call(1)], &[]]);
    p.functions[1].is_async = true;
    plan(&mut p);
    assert_eq!(flags(p.functions[0].bindings.keeps), [false; 3]);
}

#[test]
fn a_field_store_only_counts_for_its_key() {
    let store = |key: usize| op(74, 4, 0, 1 << 24 | 13 << 16 | key);
    let p = program(&[&[call(1)], &[store(0)], &[op(55, 4, 2, 3 << 16 | 1)]]);
    let keeps = |id: usize, key: usize| p.functions[id].bindings.keeps.field(&p, key);
    assert!(!keeps(0, 0) && !keeps(1, 0));
    assert!(keeps(0, 1) && keeps(1, 1));
    assert!(!keeps(2, 0) && !keeps(2, 1));
    // An operand that names no key can be any of them.
    assert!(!keeps(0, 7));
}
