// SilicTS borrowed list element tests. Project license not selected.
use super::*;
use crate::ir::Block;
use crate::scalar::tests::guard_program;
use uvm_runtime::aot::{Constant, SuspendMask, MOVE_OWNED, TYPED_ABI_VERSION};
use uvm_runtime::kernel::layout::abi10;

fn op(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
    Operation::Value { opcode, a, b, c }
}

fn i32_op(operation: usize, a: usize, b: usize, rhs: usize) -> Operation {
    op(60, a, b, 6 | operation << 8 | rhs << 16)
}

const LIST: usize = 3;
const ELEMENT: usize = 11;
/// The free instruction of `list` inside of the loop, and the one after it.
const INSIDE: usize = 14;
const AFTER: usize = 18;

/// for (let i = 0; i < n; i++) if (list[i] === null) total += i;
fn list() -> Program {
    let mut p = guard_program(vec![
        op(3, LIST, 0, 0), op(3, 4, 1, 0), op(0, 5, 0, 0), op(0, 6, 0, 0),
        Operation::Poll, op(3, 7, 6, 0), op(3, 8, 2, 0), i32_op(13, 9, 7, 8),
        Operation::Branch { register: 9, when_false: 18 },
        op(3, 10, LIST, 0), op(81, ELEMENT, 10, 6), op(68, 12, ELEMENT, 1 << 4),
        Operation::Branch { register: 12, when_false: 14 }, i32_op(1, 5, 5, 6),
        op(0, 13, 0, 0), op(0, 14, 1, 0), i32_op(1, 6, 6, 14), Operation::Jump { target: 4 },
        op(0, 15, 0, 0), Operation::Return { register: 5 },
    ], 18, 3);
    p.constants = [0, 1].map(|bits| Constant::Primitive { kind: 6, bits }).to_vec();
    p.abi_version = TYPED_ABI_VERSION;
    let f = &mut p.functions[0];
    f.bindings.machine_numbers = true;
    f.bindings.primitive_lists = true;
    f.verified_tags = vec![Some(11); 18];
    for register in [0, 1, LIST, 4, 10, ELEMENT, 16, 17] { f.verified_tags[register] = None; }
    f.verified_tags[9] = Some(2);
    f.verified_tags[12] = Some(2);
    p
}

fn changed(mut p: Program, pc: usize, operation: Operation) -> Program {
    p.functions[0].blocks[pc].operation = operation;
    p
}

fn body(p: &Program) -> String {
    let ir = crate::emit_linked_llvm(p, "xtensa-esp-elf", true, true, false, abi10(4, 0)).unwrap().0;
    ir.split("; native lowering").nth(1).unwrap().split("\n}").next().unwrap().into()
}

fn borrows(p: &Program) -> bool {
    let text = body(p);
    assert_eq!(text.contains("borrow_slot_10:"), text.contains("call ptr @uvm_aot_value_window(ptr %ctx, i32 10,"));
    text.contains("borrow_slot_10:")
}

/// The ordinary text of the group at `pc`.
fn group(text: &str, pc: usize) -> &str {
    text.split(&format!("\npc_{pc}:")).nth(1).unwrap().split("\npc_").next().unwrap()
}

fn holds(text: &str) -> bool {
    text.contains(&format!("@uvm_aot_hold(ptr %ctx, i32 {ELEMENT}, "))
}

const CLOSED: &str = "store i32 0, ptr %borrow_len_10\n  store i1 false, ptr %borrow_seen_10";

#[test]
fn a_test_reads_the_element_in_its_list() {
    let text = body(&list());
    assert!(borrows(&list()));
    let read = text.split("\nborrow_slot_10:").nth(1).unwrap().split("\nborrow_other_10:").next().unwrap();
    assert!(!read.contains("call i32") && !read.contains("@uvm_aot_hold"), "{read}");
    // Only values without a charge: numbers, booleans, null, undefined and objects, but no text and no buffer.
    assert!(read.contains("lshr i32 32630, "), "{read}");
    assert!(read.contains("store ptr %borrow_place_10, ptr %borrowed_11"), "{read}");
    let test = group(&text, 11);
    assert!(test.contains("load ptr, ptr %borrowed_11") && !test.contains("@uvm_aot_hold"), "{test}");
    // The strip leaves out every runtime call.
    let strip = text.split("\nstrip_start_4:").nth(1).unwrap().split("\nstrip_done_4:").next().unwrap();
    assert!(strip.contains("borrow_take_10.s:") && !strip.contains("call "), "{strip}");
    assert!(text.contains("%strip_flag_4_0 = load i1, ptr %bare_11"), "{text}");
}

#[test]
fn an_operation_that_can_change_a_list_ends_the_loan() {
    // The element is dead there, so nothing needs its own reference.
    let push = changed(list(), INSIDE, op(84, 16, 4, 1 << 16 | 5));
    assert!(!borrows(&push), "a push in each pass leaves no window");
    // It runs only on some paths.
    for (what, change) in [("push", op(84, 16, 4, 1 << 16 | 5)), ("store", op(82, 4, 6, 5))] {
        let text = body(&changed(list(), 13, change));
        assert!(text.contains("borrow_slot_10:"), "{what}");
        assert!(group(&text, 13).contains(CLOSED), "{what} {}", group(&text, 13));
        assert!(!holds(group(&text, 13)), "{what}");
    }
    // A later test still needs the element.
    let text = body(&changed(changed(list(), 13, op(84, 16, 4, 1 << 16 | 5)), INSIDE, op(68, 12, ELEMENT, 1 << 5)));
    let change = group(&text, 13);
    let (hold, close, call) = (change.find("@uvm_aot_hold(ptr %ctx, i32 11,"), change.find(CLOSED), change.find("call i32 @"));
    assert!(hold.is_some() && hold < close && close < call, "{change}");
}

#[test]
fn a_search_or_a_class_test_keeps_the_loan() {
    // Both only read their operands: lastIndexOf in another list and the class of a value.
    for selector in [225, 218] {
        let c = if selector == 218 { 1 << 16 | 4 } else { 2 << 16 | 4 };
        let text = body(&changed(list(), 13, op(55, 16, selector, c)));
        assert!(text.contains("borrow_slot_10:") && !group(&text, 13).contains(CLOSED), "{selector}");
    }
    // A reversed list has other elements.
    let text = body(&changed(list(), 13, op(55, 16, 15, 1 << 16 | 4)));
    assert!(group(&text, 13).contains(CLOSED), "{}", group(&text, 13));
}

/// for (...) if (classOf(list[i]) === 7) total += i;
fn classes() -> Program {
    let mut p = list();
    let f = &mut p.functions[0];
    f.blocks[11].operation = op(55, 17, 218, 1 << 16 | ELEMENT);
    f.blocks[12].operation = op(0, 13, 2, 0);
    f.blocks[13].operation = op(9, 12, 17, 13);
    f.blocks[14].operation = Operation::Branch { register: 12, when_false: 16 };
    f.blocks[15].operation = i32_op(1, 5, 5, 6);
    f.blocks[16].operation = i32_op(1, 6, 6, 5);
    f.verified_tags[17] = Some(1);
    f.verified_tags[13] = Some(1);
    p.constants.push(Constant::Number(7.0));
    p
}

#[test]
fn a_class_test_reads_the_element_in_its_list() {
    let text = body(&classes());
    let test = group(&text, 11);
    let (own, hold, checked) = (test.find("@uvm_aot_slot_class("), test.find("@uvm_aot_hold("), test.find("@uvm_aot_class_id("));
    assert!(own.is_some() && own < hold && hold < checked, "{test}");
    // The strip has the first form only.
    let strip = text.split("\nstrip_start_4:").nth(1).unwrap().split("\nstrip_done_4:").next().unwrap();
    assert!(strip.contains("@uvm_aot_slot_class(") && !strip.contains("@uvm_aot_class_id("), "{strip}");
    // A result in the frame needs the ordinary operation.
    let text = body(&changed(classes(), 15, op(3, 16, 17, 0)));
    assert!(!text.contains("@uvm_aot_slot_class("), "{text}");
}

#[test]
fn a_change_of_the_register_of_the_list_ends_the_loan() {
    let later = || changed(list(), INSIDE, op(68, 12, ELEMENT, 1 << 5));
    for change in [op(3, LIST, 1, 0), op(3, 16, LIST, MOVE_OWNED)] {
        let text = body(&changed(later(), 13, change));
        let change = group(&text, 13);
        let (hold, close) = (change.find("@uvm_aot_hold(ptr %ctx, i32 11,"), change.find(CLOSED));
        assert!(hold.is_some() && hold < close, "{change}");
        assert!(close < change.find("@uvm_aot_move").or(change.find("@uvm_aot_take")), "{change}");
    }
    let mut p = later();
    p.functions[0].releases.push(SuspendMask { pc: 13, first: 0, dead: 1 << LIST });
    let text = body(&p);
    let release = group(&text, 13);
    assert!(release.find("@uvm_aot_hold") < release.find("@uvm_aot_release") && release.contains(CLOSED), "{release}");
}

#[test]
fn a_reader_of_the_frame_gets_a_reference_first() {
    // VALUE_OP reads its operand from the frame.
    let text = body(&changed(list(), INSIDE, op(55, 16, 5, 1 << 16 | ELEMENT)));
    let read = group(&text, INSIDE);
    let (hold, call) = (read.find("@uvm_aot_hold(ptr %ctx, i32 11,"), read.find("@uvm_aot_value_op("));
    assert!(hold.is_some() && hold < call, "{read}");
    // A copy takes its reference from the list. The element stays borrowed.
    let text = body(&changed(list(), INSIDE, op(3, 16, ELEMENT, 0)));
    let copy = group(&text, INSIDE);
    assert!(copy.contains("@uvm_aot_hold(ptr %ctx, i32 16, ptr %copy_from_14)") && !holds(copy), "{copy}");
    assert!(copy.contains("copy_frame_14:"), "{copy}");
}

#[test]
fn the_register_owns_a_value_that_does_not_come_from_the_list() {
    // The checked read, and any other write, fill the slot of the frame.
    let text = body(&list());
    let checked = text.split("\nborrow_checked_10:").nth(1).unwrap().split("borrow_pin_10:").next().unwrap();
    let own = "store ptr null, ptr %borrowed_11\n  store i1 false, ptr %bare_11";
    assert!(checked.find(own) < checked.find("@uvm_aot_seq_get_open"), "{checked}");
    let text = body(&changed(list(), 13, op(3, ELEMENT, 1, 0)));
    assert!(group(&text, 13).contains(own), "{}", group(&text, 13));
    // The next element releases that value first.
    assert!(text.contains("borrow_drop_10:\n  call void @uvm_aot_release(ptr %ctx, i32 11, i32 1)"));
}

#[test]
fn a_dead_element_is_dropped_with_its_register() {
    let mut p = list();
    p.functions[0].releases.push(SuspendMask { pc: INSIDE as u16, first: 0, dead: 1 << ELEMENT });
    let text = body(&p);
    let release = group(&text, INSIDE);
    assert!(release.contains("store ptr null, ptr %borrowed_11") && !release.contains("@uvm_aot_hold"), "{release}");
    assert!(release.contains("%free_bare_14_11 = load i1, ptr %bare_11"), "{release}");
}

#[test]
fn a_handler_finds_the_element_in_the_frame_or_in_the_list() {
    // The operation at 14 can throw, and its handler reads the element.
    let mut p = changed(list(), INSIDE, op(55, 16, 5, 1 << 16 | 5));
    let f = &mut p.functions[0];
    let end = f.blocks.pop().unwrap().operation;
    let handler = f.blocks.len();
    for operation in [op(3, 17, ELEMENT, 0), end] {
        let pc = f.blocks.len();
        f.blocks.push(Block { pc, operation, catch: None });
    }
    f.blocks[AFTER].operation = Operation::Return { register: 5 };
    f.blocks[INSIDE].catch = Some(crate::ir::CatchTarget { block: handler, register: 16 });
    let text = body(&p);
    let read = group(&text, handler);
    assert!(read.contains("@uvm_aot_hold(ptr %ctx, i32 17, ptr %copy_from_"), "{read}");
}

#[test]
fn a_loan_never_stands_on_another_loan() {
    // list[i][0]: the outer element is the owner of the inner window.
    let p = changed(list(), INSIDE, op(81, 16, ELEMENT, 6));
    let p = changed(p, AFTER, op(68, 12, 16, 1 << 4));
    let text = body(&p);
    assert!(!text.contains("%borrowed_11 = alloca") || !text.contains("%borrowed_16 = alloca"), "{text}");
}

#[test]
fn a_text_gets_its_own_place_in_the_register() {
    // Nothing says what the elements are. The tag selects the way.
    let text = body(&list());
    let other = text.split("\nborrow_other_10:").nth(1).unwrap().split("\nborrow_checked_10:").next().unwrap();
    let own = "store ptr null, ptr %borrowed_11\n  store i1 false, ptr %bare_11";
    assert!(other.contains("%borrow_is_text_10 = icmp eq i8 %borrow_tag_10, 3") && other.find(own) < other.find("@uvm_str_store("), "{other}");
    // A prior object (including a tag beyond the public layout) must stay
    // alive for the quota check. Decline before charging or clearing the loan.
    assert!(other.contains("%borrow_text_10_owns = icmp ugt i8 %borrow_text_10_old, 6"), "{other}");
    let (guard, hit) = other.split_once("br i1 %borrow_text_10_owns, label %borrow_checked_10, label %borrow_text_10_copy").unwrap();
    assert!(!other.contains("@uvm_aot_release") && !guard.contains("store ") && !guard.contains("@uvm_str_store("), "{other}");
    assert!(hit.contains(own) && hit.matches("ptr %pending").count() == 2 && hit.contains("@uvm_str_store("), "{hit}");
    let mut p = list();
    p.functions[0].verified_tags[ELEMENT] = Some(3);
    let text = body(&p);
    let read = text.split("\nborrow_slot_10:").nth(1).unwrap().split("\nborrow_checked_10:").next().unwrap();
    assert!(read.contains("@uvm_str_store(") && !read.contains("@uvm_aot_release") && !read.contains("%borrow_text_10_owns")
        && !read.contains("ptr %borrow_place_10, ptr %borrowed_11"), "{read}");
    // An operation that needs an object says that the element is no text.
    let mut p = changed(list(), INSIDE, op(73, 16, ELEMENT, 13 << 16 | 2));
    p.constants.push(Constant::String("name".into()));
    let text = body(&p);
    assert!(!text.contains("borrow_is_text_10"), "{text}");
}

#[test]
fn some_functions_keep_the_ordinary_read() {
    assert!(borrows(&list()));
    // Only one pass, and a generator.
    assert!(!borrows(&changed(list(), 17, Operation::Return { register: 5 })));
    let mut p = list();
    p.functions[0].is_generator = true;
    assert!(!borrows(&p));
}
