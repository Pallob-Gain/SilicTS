// SilicTS staged reference load tests. Project license not selected.
use crate::ir::{Operation, Program};
use crate::scalar::tests::guard_program;
use uvm_runtime::aot::{Constant, SuspendMask, MOVE_OWNED, TYPED_ABI_VERSION};

const VIEW: usize = 1 << 24 | 13 << 16 | 2;
const OTHER: usize = 2 << 24 | 13 << 16 | 3;
const COUNT: usize = 3 << 24 | 6 << 16 | 4;
const LOAD: usize = 9;
const SPARE: usize = 13;
/// The loads of r16: captured variable r1, field of r0, element r2 of r0.
const VARIABLE: Operation = op(38, 16, 1, 0);
const FIELD: Operation = op(73, 16, 10, VIEW);
const ELEMENT: Operation = op(81, 16, 10, 11);

const fn op(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
    Operation::Value { opcode, a, b, c }
}

fn i32_op(operation: usize, a: usize, b: usize, rhs: usize) -> Operation {
    op(60, a, b, 6 | operation << 8 | rhs << 16)
}

/// for (let i = 0; i < n; i++) total += loaded[i], with another operation
/// behind the access. The load reads copies of r0 and r2.
fn program(load: Operation, spare: Operation) -> Program {
    let mut p = guard_program(vec![
        op(0, 5, 0, 0), op(0, 6, 0, 0),
        Operation::Poll, op(3, 7, 6, 0), op(3, 8, 4, 0), i32_op(13, 9, 7, 8),
        Operation::Branch { register: 9, when_false: 17 },
        op(3, 10, 0, 0), op(3, 11, 2, 0), load,
        op(3, 17, 16, 0), op(3, 18, 6, 0), op(54, 12, 63, 2 << 16 | 17),
        spare, op(0, 15, 1, 0), i32_op(1, 6, 6, 15), Operation::Jump { target: 2 },
        Operation::Return { register: 5 },
    ], 22, 5);
    p.constants = [0, 1].map(|bits| Constant::Primitive { kind: 6, bits }).to_vec();
    p.constants.extend(["view", "other", "count"].map(|key| Constant::String(key.into())));
    p.abi_version = TYPED_ABI_VERSION;
    let f = &mut p.functions[0];
    f.bindings.machine_numbers = true;
    f.bindings.primitive_lists = true;
    f.verified_tags = vec![Some(11); 22];
    for managed in [0, 1, 3, 10, 14, 16, 17, 19, 20, 21] { f.verified_tags[managed] = None; }
    f.verified_tags[9] = Some(2);
    // The cells in r1 and r3 can be one variable. The one in r21 holds an i32.
    f.bindings.cell_tags = vec![None; 22];
    f.bindings.cell_tags[21] = Some(11);
    p
}

fn body(p: &Program) -> String {
    let ir = crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap();
    ir.split("; native lowering").nth(1).unwrap().split("\n}").next().unwrap().into()
}

fn group(text: &str, pc: usize) -> &str {
    text.split(&format!("\npc_{pc}:")).nth(1).unwrap().split(&format!("\npc_{}:", pc + 1)).next().unwrap()
}

/// Whether the load is staged, and whether the spare operation ends that.
fn held(p: &Program) -> (bool, bool) {
    let text = body(p);
    let clear = format!("store i1 false, ptr %staged_{LOAD}");
    (text.contains(&format!("br i1 %already_{LOAD}, label %pc_{}", LOAD + 1)), group(&text, SPARE).contains(&clear))
}

const QUIET: Operation = op(0, 14, 0, 0);
const KEPT: (bool, bool) = (true, false);
// The load has to run in every iteration, so it gets no flag at all.
const ENDS: (bool, bool) = (false, false);

#[test]
fn a_repeated_load_leaves_its_register_and_the_window_alone() {
    for (load, name) in [(VARIABLE, "cell_get"), (FIELD, "field_get_open"), (ELEMENT, "seq_get_open")] {
        let text = body(&program(load, QUIET));
        let at = group(&text, LOAD);
        let (skip, run) = at.split_once(&format!("stage_{LOAD}:")).unwrap();
        // The skipped load charges its instruction and changes nothing.
        assert!(skip.contains("store i32 %counted_9, ptr %pending") && !skip.contains("byte_len") && !skip.contains("call i32"), "{at}");
        assert!(run.find("store i32 0, ptr %byte_len_12").unwrap() < run.find(&format!("@uvm_aot_{name}")).unwrap(), "{at}");
        assert!(text.contains("%byte_inside_12 = icmp ult"), "{text}");
        // The copy for the checked access is not needed either.
        assert!(!group(&text, 10).contains("@uvm_aot_move"), "{text}");
    }
}

#[test]
fn each_operation_that_can_change_the_place_reloads_it() {
    let call = Operation::Call { target: 0, destination: 20, arguments: 5 << 16 };
    let stores = [
        // operation, then what it does to a variable, a field and an element
        ("captured variable", op(39, 3, 19, 0), [ENDS, KEPT, KEPT]),
        ("scalar variable", op(39, 21, 6, 0), [KEPT; 3]),
        ("the same field", op(74, 19, 3, VIEW), [KEPT, ENDS, KEPT]),
        ("another field", op(74, 19, 3, OTHER), [KEPT; 3]),
        ("scalar field", op(74, 6, 3, COUNT), [KEPT; 3]),
        ("list element", op(82, 3, 6, 19), [KEPT, KEPT, ENDS]),
        ("push", op(84, 14, 3, 1 << 16 | 19), [KEPT, KEPT, ENDS]),
        ("list length", op(84, 14, 3, 6), [KEPT, KEPT, ENDS]),
        ("property with a computed key", op(55, 14, 2, 3 << 16 | 19), [ENDS; 3]),
        ("Map insertion", op(55, 14, 162, 3 << 16 | 19), [KEPT; 3]),
        ("call", call, [ENDS; 3]),
    ];
    for (name, operation, expected) in stores {
        for (load, expected) in [VARIABLE, FIELD, ELEMENT].into_iter().zip(expected) {
            assert_eq!(held(&program(load, operation)), expected, "{name} {load:?}");
        }
    }
    // A store of a number replaces a reference only if it finds no compact list.
    let text = body(&program(ELEMENT, op(82, 3, 6, 5)));
    let store = group(&text, SPARE);
    let clear = store.find("store i1 false, ptr %staged_9").unwrap();
    assert!(store.find("byte_checked_13:").is_none_or(|miss| miss < clear), "{store}");
    assert!(clear < store.find("call i32").unwrap(), "{store}");
}

#[test]
fn a_direct_call_reloads_only_what_its_function_can_change() {
    let call = Operation::Call { target: 1, destination: 20, arguments: 1 << 16 };
    for (operation, expected) in [
        (op(39, 3, 1, 0), [ENDS, KEPT, KEPT]),
        (op(74, 1, 2, VIEW), [KEPT, ENDS, KEPT]),
        (op(74, 1, 2, OTHER), [KEPT; 3]),
        (op(84, 4, 0, 1 << 16 | 2), [KEPT, KEPT, ENDS]),
        (op(55, 4, 2, 3 << 16 | 1), [ENDS; 3]),
        // The caller itself, which changes nothing.
        (Operation::Call { target: 0, destination: 4, arguments: 5 << 16 }, [KEPT; 3]),
    ] {
        for (load, expected) in [VARIABLE, FIELD, ELEMENT].into_iter().zip(expected) {
            let mut p = program(load, call);
            let mut callee = p.functions[0].clone();
            callee.blocks = guard_program(vec![operation, Operation::Return { register: 4 }], 22, 1).functions.remove(0).blocks;
            callee.arity = 1;
            p.functions.push(callee);
            crate::scalar::keeps::plan(&mut p);
            assert_eq!(held(&p), expected, "{operation:?} {load:?}");
        }
    }
}

#[test]
fn a_new_receiver_or_result_reloads() {
    for load in [VARIABLE, FIELD, ELEMENT] {
        // The register of the result.
        assert_eq!(held(&program(load, op(3, 16, 19, 0))), ENDS);
        assert_eq!(held(&program(load, op(3, 20, 16, MOVE_OWNED))), ENDS);
        let mut p = program(load, QUIET);
        p.functions[0].releases.push(SuspendMask { pc: SPARE as u16, first: 16, dead: 1 });
        assert_eq!(held(&p), ENDS);
        // The operand behind the copies in front of the load.
        let operand = if load == VARIABLE { 1 } else { 0 };
        assert_eq!(held(&program(load, op(3, operand, 19, 0))), ENDS);
    }
    // Every iteration reads another element.
    assert_eq!(held(&program(ELEMENT, i32_op(1, 2, 2, 15))), ENDS);
    // A load through its own result walks on.
    let mut p = program(op(73, 16, 16, VIEW), QUIET);
    p.functions[0].blocks[0].operation = op(3, 16, 0, 0);
    assert_eq!(held(&p), ENDS);
    // A text has its own form, and a generator can run other code at each yield.
    let mut p = program(VARIABLE, QUIET);
    p.functions[0].verified_tags[16] = Some(3);
    assert_eq!(held(&p), ENDS);
}

#[test]
fn a_change_on_one_path_only_reloads_there() {
    // if (i32) variable = r19, behind the access.
    let mut p = program(VARIABLE, Operation::Branch { register: 9, when_false: 15 });
    p.functions[0].blocks[14].operation = op(39, 1, 19, 0);
    let text = body(&p);
    assert!(text.contains("br i1 %already_9"), "{text}");
    assert!(group(&text, 14).contains("store i1 false, ptr %staged_9"), "{text}");
    assert!(!group(&text, 15).contains("%staged_9"), "{text}");
    // The window stays, because the store does not run in every iteration.
    assert!(text.contains("%byte_inside_12"), "{text}");
    // If it does, the load closes the window before each access.
    assert!(!body(&program(VARIABLE, op(39, 1, 19, 0))).contains("%byte_inside_12"));
}

#[test]
fn a_copy_of_a_staged_load_changes_only_with_it() {
    // PC 13 copies the loaded value once more, for a reader that is no access.
    let mut p = program(FIELD, op(3, 20, 16, 0));
    p.functions[0].blocks[14].operation = op(39, 3, 20, 0);
    let text = body(&p);
    assert!(text.contains("br i1 %already_13"), "{text}");
    let at = group(&text, LOAD).split_once("stage_9:").unwrap();
    assert!(!at.0.contains("%staged_13") && at.1.contains("store i1 false, ptr %staged_13"), "{text}");
}
