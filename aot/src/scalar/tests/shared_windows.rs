// SilicTS shared value window tests. Project license not selected.
use super::*;
use crate::ir::Program;
use crate::scalar::tests::guard_program;
use uvm_runtime::aot::{Constant, SuspendMask, TYPED_ABI_VERSION};

fn op(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
    Operation::Value { opcode, a, b, c }
}

fn i32_op(operation: usize, a: usize, b: usize, rhs: usize) -> Operation {
    op(60, a, b, 6 | operation << 8 | rhs << 16)
}

fn typed(blocks: Vec<Operation>, registers: usize, managed: &[usize]) -> Program {
    let mut p = guard_program(blocks, registers, 3);
    p.constants = [0, 1].map(|bits| Constant::Primitive { kind: 6, bits }).to_vec();
    p.abi_version = TYPED_ABI_VERSION;
    let f = &mut p.functions[0];
    f.bindings.machine_numbers = true;
    f.bindings.primitive_lists = true;
    f.verified_tags = vec![Some(11); registers];
    for &register in managed { f.verified_tags[register] = None; }
    f.verified_tags[9] = Some(2);
    p
}

/// for (let i = 0; i < n; i++) total += a[i] + b[i]. PC 17 is spare.
fn lists() -> Program {
    typed(vec![
        op(3, 3, 0, 0), op(3, 4, 1, 0), op(0, 5, 0, 0), op(0, 6, 0, 0),
        Operation::Poll, op(3, 7, 6, 0), op(3, 8, 2, 0), i32_op(13, 9, 7, 8),
        Operation::Branch { register: 9, when_false: 21 },
        op(3, 10, 3, 0), op(81, 11, 10, 6), op(70, 11, 11, 11),
        op(3, 12, 4, 0), op(81, 13, 12, 6), op(70, 13, 13, 11),
        i32_op(1, 5, 5, 11), i32_op(1, 5, 5, 13), op(0, 14, 0, 0),
        op(0, 15, 1, 0), i32_op(1, 6, 6, 15), Operation::Jump { target: 4 },
        Operation::Return { register: 5 },
    ], 17, &[0, 1, 3, 4, 10, 12, 16])
}

/// The same loop over two Int32Array values.
fn views() -> Program {
    typed(vec![
        op(3, 3, 0, 0), op(3, 4, 1, 0), op(0, 5, 0, 0), op(0, 6, 0, 0),
        Operation::Poll, op(3, 7, 6, 0), op(3, 8, 2, 0), i32_op(13, 9, 7, 8),
        Operation::Branch { register: 9, when_false: 21 },
        op(3, 10, 3, 0), op(3, 11, 6, 0), op(54, 12, 63, 2 << 16 | 10),
        op(3, 13, 4, 0), op(3, 14, 6, 0), op(54, 15, 63, 2 << 16 | 13),
        i32_op(1, 5, 5, 12), i32_op(1, 5, 5, 15), op(0, 16, 0, 0),
        op(0, 17, 1, 0), i32_op(1, 6, 6, 17), Operation::Jump { target: 4 },
        Operation::Return { register: 5 },
    ], 19, &[0, 1, 3, 4, 10, 13, 18])
}

fn body(p: &Program) -> String {
    let ir = crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap();
    ir.split("; native lowering").nth(1).unwrap().split("\n}").next().unwrap().into()
}

/// PCs of the accesses that open a window.
fn windows(p: &Program) -> Vec<usize> {
    body(p).lines().filter_map(|line| line.strip_prefix("byte_resolve_")?.strip_suffix(':')?.parse().ok()).collect()
}

fn changed(mut p: Program, pc: usize, operation: Operation) -> Program {
    p.functions[0].blocks[pc].operation = operation;
    p
}

#[test]
fn every_access_uses_the_window_of_its_own_value() {
    let text = body(&lists());
    assert_eq!(windows(&lists()), [10, 13]);
    for pc in [10, 13] {
        assert!(text.contains(&format!("%byte_inside_{pc} = icmp ult i32 %byte_index_{pc}, %byte_limit_{pc}")));
        assert!(text.contains(&format!("@uvm_aot_lane_list_window(ptr %ctx, i32 {}, i32 6, ptr %window_len)", pc - (pc - 10) / 3)));
    }
    assert!(text.contains("strip_start_4:"), "{text}");
    // The second read of one owner uses the window that the first one opened.
    let same = changed(lists(), 12, op(3, 12, 3, 0));
    let text = body(&same);
    assert!(text.contains("%byte_limit_13 = load i32, ptr %byte_len_10"), "{text}");
    assert!(text.contains("store i1 true, ptr %byte_seen_10") && !text.contains("%byte_len_13"), "{text}");
}

#[test]
fn a_shared_index_is_written_back_by_each_checked_operation() {
    let text = body(&lists());
    for pc in [10, 13] {
        let hit = text.split(&format!("byte_load_{pc}:")).nth(1).unwrap().split("br label").next().unwrap();
        assert!(hit.trim_end().contains("store i1 true, ptr %dirty_6"), "{hit}");
        let miss = text.split(&format!("byte_checked_{pc}:")).nth(1).unwrap().split(&format!("pc_{}:", pc + 1)).next().unwrap();
        let (flush, read) = (miss.find("%dirty_6").unwrap(), miss.find("call i32 @uvm_aot_seq").or(miss.find("@uvm_aot_sequence")).unwrap());
        assert!(flush < read, "{miss}");
    }
    // VALUE_OP reads the frame, and the ordinary plan wrote it back before.
    let observed = changed(lists(), 17, op(55, 16, 6, 1 << 16 | 6));
    assert!(windows(&observed).is_empty());
}

#[test]
fn an_owner_closes_its_window_when_it_changes() {
    for owner in [3, 4] {
        let kept = [10, 13][usize::from(owner == 3)];
        assert_eq!(windows(&changed(lists(), 17, op(3, owner, 0, 0))), [kept], "assignment");
        assert_eq!(windows(&changed(lists(), 17, op(3, 16, owner, uvm_runtime::aot::MOVE_OWNED))), [kept], "move");
        let mut p = lists();
        p.functions[0].releases.push(SuspendMask { pc: 17, first: 0, dead: 1 << owner });
        assert_eq!(windows(&p), [kept], "release");
    }
    // After the loop the owner may change. The window closes first.
    let mut p = lists();
    let f = &mut p.functions[0];
    f.blocks[3].operation = op(3, 3, 1, 0);
    f.blocks[2].operation = op(0, 6, 0, 0);
    let text = body(&p);
    let group = text.split("\npc_3:").nth(1).unwrap().split("call i32").next().unwrap();
    assert!(group.contains("store i32 0, ptr %byte_len_10") && group.contains("store i1 false, ptr %byte_seen_10"), "{group}");
}

#[test]
fn only_a_change_that_an_access_can_follow_closes_a_window() {
    // The owner changes after the loop. The second program comes back to the loop then.
    for back in [false, true] {
        let mut p = lists();
        let f = &mut p.functions[0];
        let end = f.blocks.pop().unwrap();
        let mut add = |operation| {
            let pc = f.blocks.len();
            f.blocks.push(crate::ir::Block { pc, operation, catch: None });
        };
        add(op(3, 3, 1, 0));
        if back { add(Operation::Branch { register: 9, when_false: 4 }); }
        add(end.operation);
        let text = body(&p);
        assert_eq!(windows(&p), [10, 13]);
        let group = text.split("\npc_21:").nth(1).unwrap().split("\npc_").next().unwrap();
        assert_eq!(group.contains("store i32 0, ptr %byte_len_10"), back, "{group}");
        assert!(!group.contains("%byte_len_13"), "{group}");
    }
}

#[test]
fn list_windows_close_at_anything_that_may_move_a_list() {
    for (name, change) in [
        ("push", op(84, 14, 16, 1 << 16 | 6)),
        ("call", Operation::Call { target: 0, destination: 16, arguments: 3 << 16 }),
        ("value operation", op(55, 16, 6, 1 << 16)),
        ("store of a managed value", op(82, 3, 6, 16)),
    ] {
        assert!(windows(&changed(lists(), 17, change)).is_empty(), "{name}");
    }
    // These store or read references to lists and run no application code.
    for (name, change) in [
        ("Map lookup", op(55, 16, 161, 2 << 16)),
        ("Map insertion", op(55, 16, 162, 3 << 16)),
        ("Set insertion", op(55, 16, 168, 2 << 16)),
        ("deletion", op(55, 16, 164, 2 << 16)),
        ("cursor step", op(55, 16, 214, 1 << 16)),
        ("cell read", op(38, 16, 0, 0)),
        ("cell write", op(39, 0, 1, 0)),
        ("clock", op(49, 16, 0, 0)),
    ] {
        assert_eq!(windows(&changed(lists(), 17, change)), [10, 13], "{name}");
    }
    // A call of a function that leaves every list alone, here the caller itself.
    let mut p = changed(lists(), 17, Operation::Call { target: 0, destination: 16, arguments: 3 << 16 });
    p.functions[0].bindings.keeps.lists = true;
    assert_eq!(windows(&p), [10, 13]);
    for selector in [174, 178, 179] {
        assert!(windows(&changed(lists(), 17, op(55, 16, selector, 1 << 16))).is_empty(), "{selector}");
    }
    // A scalar store through its own window stays in place on a hit. Its
    // checked form can append, so it closes every list window first.
    let p = changed(lists(), 17, op(82, 4, 6, 5));
    assert_eq!(windows(&p), [10, 13, 17]);
    let text = body(&p);
    let miss = text.split("byte_checked_17:").nth(1).unwrap().split("call i32 @uvm_aot_seq_set").next().unwrap();
    for name in [10, 13] {
        assert!(miss.contains(&format!("store i32 0, ptr %byte_len_{name}")), "{miss}");
    }
}

/// for (let j = 0; j < n; j++) total += a[n][j] + a[j][n]. PC 17 is spare.
fn rows() -> Program {
    typed(vec![
        op(0, 5, 0, 0), op(0, 6, 0, 0),
        Operation::Poll, op(3, 7, 6, 0), op(3, 8, 2, 0), i32_op(13, 9, 7, 8),
        Operation::Branch { register: 9, when_false: 21 },
        op(3, 10, 2, 0), op(81, 16, 0, 10), op(3, 11, 6, 0), op(81, 12, 16, 11), op(70, 12, 12, 11),
        op(81, 16, 0, 11), op(81, 13, 16, 10), op(70, 13, 13, 11),
        i32_op(1, 5, 5, 12), i32_op(1, 5, 5, 13), op(0, 14, 0, 0),
        op(0, 15, 1, 0), i32_op(1, 6, 6, 15), Operation::Jump { target: 2 },
        Operation::Return { register: 5 },
    ], 18, &[0, 16, 17])
}

#[test]
fn an_element_read_opens_the_window_of_the_row_it_stores() {
    let text = body(&rows());
    let lanes = uvm_runtime::aot::OPEN_LANES | 6;
    for (pc, index, slot) in [(8, 10, 10), (12, 11, 10)] {
        let read = text.split(&format!("\npc_{pc}:")).nth(1).unwrap().split(&format!("br label %pc_{}", pc + 1)).next().unwrap();
        assert!(read.contains(&format!("%element_at_{pc} = load i32, ptr %r{index}
  %element_{pc} = call i32 @uvm_aot_seq_get_open(ptr %ctx, i32 16, i32 0, i32 %element_at_{pc}, i32 {lanes}, ptr %element)")), "{read}");
        assert!(!read.contains("uvm_aot_set_primitive"), "the index stays native: {read}");
        // The window closes before the call and opens after it.
        let (close, open) = (read.find(&format!("store i32 0, ptr %byte_len_{slot}")).unwrap(),
            read.find(&format!("store i32 %element_length_{pc}, ptr %byte_len_{slot}")).unwrap());
        assert!(close < read.find("call i32").unwrap() && read.find("call i32").unwrap() < open, "{read}");
    }
    for pc in [10, 13] {
        assert!(text.contains(&format!("%byte_inside_{pc} = icmp ult i32 %byte_index_{pc}, %byte_limit_{pc}")), "{text}");
    }
    // The checked fallback writes back the index that an element read used.
    let miss = text.split("byte_checked_13:").nth(1).unwrap().split("pc_14:").next().unwrap();
    assert!(miss.contains("%dirty_10") || miss.contains("i64 %index_int_13"), "{miss}");

    // A growing list or another row makes the window invalid. The next read of an
    // element closes and opens it before any access, so nothing else has to.
    for change in [op(84, 14, 0, 1 << 16 | 6), op(3, 16, 17, 0)] {
        let text = body(&changed(rows(), 17, change));
        let group = text.split("\npc_17:").nth(1).unwrap().split("pc_18:").next().unwrap();
        assert!(!group.contains("store i32 0, ptr %byte_len_10"), "{group}");
        assert!(text.contains(&format!("i32 %element_at_8, i32 {lanes}, ptr %element)")), "{text}");
        assert!(text.contains("byte_inside_10") && text.contains("byte_inside_13"), "{text}");
    }
    // Between the read and its access nothing opens the window again.
    let replaced = body(&changed(changed(rows(), 17, op(3, 11, 6, 0)), 9, op(38, 16, 0, 0)));
    assert!(!replaced.contains("byte_inside_10") && replaced.contains("byte_inside_13"), "{replaced}");
}

#[test]
fn a_borrowed_row_opens_its_numbers() {
    let body = |p: &Program| {
        let ir = crate::emit_linked_llvm(p, "xtensa-esp-elf", true, true, false, uvm_runtime::kernel::layout::abi10(4, 0)).unwrap().0;
        ir.split("; native lowering").nth(1).unwrap().split("\n}").next().unwrap().to_owned()
    };
    let text = body(&rows());
    let lanes = uvm_runtime::aot::OPEN_LANES | 6;
    // The list has more than one row, so its slots repay a window.
    let read = text.split("\nborrow_take_12:").nth(1).unwrap().split("\nborrow_checked_12:").next().unwrap();
    assert!(read.contains(&format!("call void @uvm_aot_slot_open(ptr %ctx, ptr %borrow_place_12, i32 {lanes}, ptr %element)")), "{read}");
    assert!(read.contains("store i32 %lent_length_12, ptr %byte_len_10") && !read.contains("call i32"), "{read}");
    // The hit reads the row in place. The checked read gets the row first.
    let access = text.split("\npc_13:").nth(1).unwrap().split("\npc_14:").next().unwrap();
    let (hit, hold, call) = (access.find("byte_load_13:"), access.find("@uvm_aot_hold(ptr %ctx, i32 16,"), access.find("call i32 @uvm_aot_seq_get"));
    assert!(hit.is_some() && hit < hold && hold < call, "{access}");
    // The access reads r16 through its copy in r10. The list goes in between,
    // although no later instruction reads r16.
    let mut p = typed(vec![
        op(0, 5, 0, 0), op(0, 6, 0, 0),
        Operation::Poll, op(3, 7, 6, 0), op(3, 8, 2, 0), i32_op(13, 9, 7, 8), Operation::Branch { register: 9, when_false: 17 },
        op(81, 16, 0, 6), Operation::Branch { register: 9, when_false: 13 },
        op(3, 10, 16, 0), op(3, 11, 6, 0), op(54, 12, 63, 2 << 16 | 10), i32_op(1, 5, 5, 12),
        op(0, 14, 0, 0), op(0, 15, 1, 0), i32_op(1, 6, 6, 15), Operation::Jump { target: 2 },
        Operation::Return { register: 5 },
    ], 18, &[0, 1, 10, 16, 17]);
    let copied = body(&p);
    assert!(copied.contains("@uvm_aot_slot_open("), "{copied}");
    p.functions[0].releases.push(SuspendMask { pc: 10, first: 0, dead: 1 });
    let text = body(&p);
    let release = text.split("\npc_10:").nth(1).unwrap().split("\npc_11:").next().unwrap();
    let (hold, free) = (release.find("@uvm_aot_hold(ptr %ctx, i32 16,"), release.find("@uvm_aot_release("));
    assert!(hold.is_some() && hold < free, "{release}");
}

/// for (let i = 0; i < n; i++) { total += row.view[i]; row.view[i] = total; }
/// with the view kind of the store. PCs 12 and 18 are spare.
fn fields(view: usize) -> Program {
    let mut p = typed(vec![
        op(0, 5, 0, 0), op(0, 6, 0, 0),
        Operation::Poll, op(3, 7, 6, 0), op(3, 8, 2, 0), i32_op(13, 9, 7, 8),
        Operation::Branch { register: 9, when_false: 21 },
        op(73, 16, 0, 1 << 24 | 13 << 16 | 2), op(3, 10, 16, 0), op(3, 11, 6, 0), op(54, 12, 63, 2 << 16 | 10),
        i32_op(1, 5, 5, 12), op(0, 14, 0, 0),
        op(3, 17, 16, 0), op(3, 18, 6, 0), op(3, 19, 5, 0), op(54, 20, 47 + view, 3 << 16 | 17),
        op(0, 15, 1, 0), op(0, 14, 0, 0), i32_op(1, 6, 6, 15), Operation::Jump { target: 2 },
        Operation::Return { register: 5 },
    ], 21, &[0, 1, 10, 16, 17, 20]);
    p.constants.push(Constant::String("view".into()));
    p
}

#[test]
fn a_field_read_opens_the_window_of_the_view_it_stores() {
    use uvm_runtime::aot::{OPEN_VIEW, OPEN_WRITE};
    let text = body(&fields(5));
    let read = text.split("\npc_7:").nth(1).unwrap().split("br label %pc_8").next().unwrap();
    assert!(read.contains(&format!("call i32 @uvm_aot_field_get_open(ptr %ctx, i32 16, i32 0, i32 {}, i32 {}, ptr %element)",
        1 << 24 | 13 << 16 | 2, OPEN_VIEW | OPEN_WRITE | 5)), "{read}");
    assert!(read.contains("store ptr %element_base_7, ptr %byte_base_10"), "{read}");
    // One window serves both accesses, and neither opens it a second time.
    assert!(text.contains("%byte_limit_16 = load i32, ptr %byte_len_10") && !text.contains("%byte_len_16"), "{text}");
    assert!(!text.contains("_view_window(ptr %ctx") && !text.contains("@uvm_aot_numeric_window(ptr %ctx"), "{text}");
    // Only a checked operation copies the view into its argument slot.
    for (pc, slot) in [(10, 10), (16, 17)] {
        let copy = format!("call i32 @uvm_aot_move(ptr %ctx, i32 {slot}, i32 16, i32 0)");
        assert_eq!(text.matches(&copy).count(), 1, "{text}");
        assert!(text.split(&format!("byte_checked_{pc}:")).nth(1).unwrap().split(&format!("pc_{}:", pc + 1)).next().unwrap().contains(&copy));
    }
    // A read between the copy and the access still needs it.
    let observed = body(&changed(fields(5), 12, op(39, 0, 10, 0)));
    assert!(!observed.split("byte_checked_10:").nth(1).unwrap().split("pc_11:").next().unwrap().contains("@uvm_aot_move"), "{observed}");
    // Another value in the register has no window, so the store behind it is no
    // access. The read at the start of the next pass closes the window in time.
    for pc in [12, 18] {
        let text = body(&changed(fields(5), pc, op(38, 16, 0, 0)));
        let group = text.split(&format!("\npc_{pc}:")).nth(1).unwrap().split("call i32").next().unwrap();
        assert!(!group.contains("store i32 0, ptr %byte_len_10"), "{group}");
        assert_eq!(text.contains("byte_inside_16"), pc == 18, "{text}");
    }
    // An element kind that the store does not have keeps the window of the read apart.
    assert!(body(&fields(6)).contains("byte_checked_10:"));
}

/// for (let i = 0; i < n; i++) total += a[k], where `load` reads k.
fn indexed(load: Operation, tag: u8) -> Program {
    let mut p = typed(vec![
        op(3, 3, 0, 0), op(3, 4, 1, 0), op(0, 5, 0, 0), op(0, 6, 0, 0),
        Operation::Poll, op(3, 7, 6, 0), op(3, 8, 2, 0), i32_op(13, 9, 7, 8),
        Operation::Branch { register: 9, when_false: 18 },
        op(3, 13, 4, 0), op(3, 14, 6, 0), load,
        op(3, 10, 3, 0), op(54, 12, 63, 2 << 16 | 10), i32_op(1, 5, 5, 12),
        op(0, 15, 1, 0), i32_op(1, 6, 6, 15), Operation::Jump { target: 4 },
        Operation::Return { register: 5 },
    ], 17, &[0, 1, 3, 4, 10, 13, 16]);
    p.constants.push(Constant::String("at".into()));
    p.functions[0].verified_tags[11] = Some(5 + tag);
    p
}

#[test]
fn a_narrow_index_is_extended_by_its_own_type() {
    for (tag, extend) in [(1, "zext i8"), (2, "sext i8"), (3, "zext i16"), (4, "sext i16")] {
        let p = indexed(op(54, 11, 57 + usize::from(tag), 2 << 16 | 13), tag);
        let text = body(&p);
        // A negative index is above every length, so the checked read reports it.
        assert!(text.contains(&format!("%byte_index_13 = {extend} %byte_index_narrow_13 to i32
  %byte_limit_13 = load i32, ptr %byte_len_13
  %byte_inside_13 = icmp ult i32 %byte_index_13, %byte_limit_13")), "{text}");
        assert_eq!(windows(&p), [11, 13]);
        // The checked read takes the index from the frame.
        let checked = text.split("byte_checked_13:").nth(1).unwrap();
        assert!(checked.find("flush_13_11:").unwrap() < checked.find("@uvm_aot_buffer").unwrap(), "{checked}");
    }
}

#[test]
fn a_list_takes_the_result_of_a_call_from_its_local() {
    // for (let i = 0; i < n; i++) a[i] = f(i)
    let mut p = typed(vec![
        op(0, 5, 0, 0), op(0, 6, 0, 0),
        Operation::Poll, op(3, 7, 6, 0), op(3, 8, 2, 0), i32_op(13, 9, 7, 8),
        Operation::Branch { register: 9, when_false: 13 },
        op(3, 10, 6, 0), Operation::Call { target: 1, destination: 11, arguments: 1 << 16 | 10 },
        op(82, 0, 6, 11), op(0, 12, 1, 0), i32_op(1, 6, 6, 12), Operation::Jump { target: 2 },
        Operation::Return { register: 5 },
    ], 14, &[0, 1, 13]);
    let mut callee = p.functions[0].clone();
    callee.arity = 1;
    callee.verified_tags[0] = Some(11);
    callee.blocks.truncate(2);
    // A clock read, so the call is no inline kernel.
    callee.blocks[0].operation = op(49, 1, 0, 0);
    callee.blocks[1].operation = Operation::Return { register: 0 };
    p.functions.push(callee);
    let access = |p: &Program| body(p).contains("byte_load_9:");
    assert!(!access(&p));
    p.functions[1].bindings.keeps.lists = true;
    assert!(access(&p), "{}", body(&p));
}

#[test]
fn a_field_can_be_the_index_of_an_access() {
    let p = indexed(op(73, 11, 1, 1 << 24 | 6 << 16 | 2), 6);
    let text = body(&p);
    assert_eq!(windows(&p), [13]);
    assert!(text.contains("%byte_index_13 = load i32, ptr %r11"), "{text}");
    // A field that can hold any number has no index in a local.
    assert!(windows(&indexed(op(73, 11, 1, 1 << 24 | 11 << 16 | 2), 6)).is_empty());
}

#[test]
fn an_element_moves_within_a_list_without_a_call() {
    // Store b[i] = a[i], whose value comes from the checked read before it.
    let p = changed(lists(), 17, op(82, 4, 6, 11));
    assert_eq!(windows(&p), [10, 13, 17]);
    let text = body(&p);
    let hit = text.split("byte_load_17:").nth(1).unwrap().split("br label").next().unwrap();
    assert!(hit.contains("load i32, ptr %r11"), "{hit}");
    // The hit of the read leaves the frame alone, so the checked store writes it.
    let read = text.split("byte_load_10:").nth(1).unwrap().split("br label").next().unwrap();
    assert!(read.trim_end().contains("store i1 true, ptr %dirty_11"), "{read}");
    let miss = text.split("byte_checked_17:").nth(1).unwrap().split("call i32 @uvm_aot_seq_set").next().unwrap();
    assert!(miss.contains("%dirty_11"), "{miss}");
}

/// The loop of `lists` with a push to a list that PC 4 makes in r16, or to
/// `receiver`. PC 5 is spare.
fn filled(receiver: usize, spare: Operation) -> Program {
    let mut p = typed(vec![
        op(3, 3, 0, 0), op(3, 4, 1, 0), op(0, 5, 0, 0), op(0, 6, 0, 0),
        op(55, 16, 219, 1 << 16 | 5), spare,
        Operation::Poll, op(3, 7, 6, 0), op(3, 8, 2, 0), i32_op(13, 9, 7, 8),
        Operation::Branch { register: 9, when_false: 23 },
        op(3, 10, 3, 0), op(81, 11, 10, 6), op(70, 11, 11, 11),
        op(3, 12, 4, 0), op(81, 13, 12, 6), op(70, 13, 13, 11),
        i32_op(1, 5, 5, 11), i32_op(1, 5, 5, 13), op(84, 14, receiver, 1 << 16 | 6),
        op(0, 15, 1, 0), i32_op(1, 6, 6, 15), Operation::Jump { target: 6 },
        Operation::Return { register: 5 },
    ], 17, &[0, 1, 3, 4, 10, 12, 16]);
    p.functions[0].bindings.compact_lists = true;
    p
}

#[test]
fn a_push_to_a_new_list_keeps_the_other_windows() {
    let spare = op(0, 14, 0, 0);
    // Neither parameter can be the list from PC 4.
    assert_eq!(windows(&filled(16, spare)), [12, 15]);
    // The pushed value may be the element itself.
    let mut copied = filled(16, spare);
    copied.functions[0].blocks[19].operation = op(84, 14, 16, 1 << 16 | 12);
    assert_eq!(windows(&copied), [12, 15]);
    // A push to one of the parameters may change both.
    assert!(windows(&filled(3, spare)).is_empty());
    // The second list may be the new one.
    assert_eq!(windows(&filled(16, op(3, 4, 16, 0))), [12]);
    // The first parameter may hold the new list, or a callee may return it.
    assert!(windows(&filled(16, op(82, 0, 6, 16))).is_empty());
    let mut stored = filled(16, spare);
    stored.functions[0].blocks[11].operation = op(55, 10, 215, 1 << 16 | 16);
    assert!(!windows(&stored).contains(&12));
}

#[test]
fn a_push_takes_its_value_without_the_frame() {
    // a.push(b[i]), where nothing reads the new length.
    let push = op(84, 14, 3, 1 << 16 | 14);
    let program = |change: Operation| {
        let mut p = changed(lists(), 17, change);
        p.functions[0].bindings.compact_lists = true;
        p
    };
    let text = body(&program(push));
    let at = text.split("; silicts-pc 17\n").nth(1).unwrap().split("pc_18:").next().unwrap();
    assert!(at.contains("call i32 @uvm_aot_seq_push_bits(ptr %ctx, i32 3, i32 6, i64 "), "{at}");
    assert!(!at.contains("@uvm_aot_set_primitive") && !at.contains("@uvm_aot_seq_op"), "{at}");
    // A length that something reads, a length write and a program without
    // compact lists keep the checked operation.
    let read = op(84, 10, 3, 1 << 16 | 14);
    let truncate = op(84, 14, 3, 14);
    for p in [program(read), program(truncate), changed(lists(), 17, push)] {
        assert!(!body(&p).contains("@uvm_aot_seq_push_bits(ptr %ctx"));
    }
}

#[test]
fn view_windows_survive_calls() {
    assert_eq!(windows(&views()), [11, 14]);
    let call = Operation::Call { target: 0, destination: 18, arguments: 3 << 16 };
    let p = changed(views(), 17, call);
    assert_eq!(windows(&p), [11, 14]);
    assert!(!body(&p).contains("strip_start_"), "a call needs the ordinary loop");
    assert_eq!(windows(&changed(views(), 17, op(3, 3, 0, 0))), [14]);
}

#[test]
fn accesses_that_cannot_repay_a_window_stay_checked() {
    // Outside a loop, three accesses are too few and four are enough.
    let straight = |count: usize| {
        let mut code = vec![op(3, 3, 0, 0), op(0, 4, 0, 0), op(3, 5, 4, 0), op(3, 6, 3, 0), op(3, 7, 4, 0)];
        for _ in 0..count { code.extend([op(54, 8, 63, 2 << 16 | 6), i32_op(1, 5, 5, 8)]); }
        code.push(Operation::Return { register: 5 });
        typed(code, 10, &[0, 1, 3, 6])
    };
    assert!(windows(&straight(3)).is_empty());
    assert_eq!(windows(&straight(4)), [5, 7, 9, 11]);
}

#[test]
fn a_length_is_kept_with_its_value() {
    let counted = |change: Operation| {
        let mut p = changed(views(), 5, op(3, 7, 3, 0));
        let f = &mut p.functions[0];
        f.verified_tags[7] = None;
        f.blocks[6].operation = op(54, 8, 3, 1 << 16 | 7);
        f.blocks[7].operation = i32_op(13, 9, 6, 8);
        f.blocks[17].operation = change;
        body(&p)
    };
    let text = counted(op(0, 16, 0, 0));
    assert!(text.contains("%byte_inside_6 = icmp ne i32 %byte_limit_6, 0") && text.contains("strip_start_4:"), "{text}");
    assert!(text.contains("byte_pin_6:\n  %window_len_6 = load i32, ptr %r8\n  store i32 %window_len_6, ptr %byte_len_6"), "{text}");
    let text = counted(op(3, 3, 0, 0));
    assert!(!text.contains("byte_pin_6:"), "{text}");
}

/// for (let i = 0; i < n; i++) view.setInt32(i, i, true).
fn writer() -> Program {
    let mut p = typed(vec![
        op(3, 3, 0, 0), op(0, 6, 0, 0),
        Operation::Poll, op(3, 7, 6, 0), op(3, 8, 2, 0), i32_op(13, 9, 7, 8),
        Operation::Branch { register: 9, when_false: 17 },
        op(0, 4, 2, 0), op(3, 10, 3, 0), op(0, 11, 3, 0), op(3, 12, 6, 0), op(3, 13, 6, 0), op(3, 14, 4, 0),
        op(54, 15, 27, 5 << 16 | 10),
        op(0, 16, 1, 0), i32_op(1, 6, 6, 16), Operation::Jump { target: 2 },
        Operation::Return { register: 6 },
    ], 17, &[0, 1, 3, 10, 15]);
    p.constants.push(Constant::Bool(true));
    p.constants.push(Constant::Primitive { kind: 6, bits: 5 });
    for register in [4, 14] { p.functions[0].verified_tags[register] = Some(2); }
    p
}

#[test]
fn a_literal_write_of_its_own_kind_stores_through_a_window() {
    let text = body(&writer());
    assert_eq!(windows(&writer()), [13]);
    assert!(text.contains("@uvm_aot_byte_store_window(ptr %ctx, i32 10, ptr %window_len)"), "{text}");
    assert!(text.contains("%offset_bound_13_3 = sub i32 %window_len_13, 3"));
    assert!(text.contains("store i32 %write_in_13, ptr %write_ptr_13, align 1"));
    assert!(text.contains("strip_start_2:"));
    let mut big = writer();
    big.constants[2] = Constant::Bool(false);
    assert!(body(&big).contains("%write_swap_13 = call i32 @llvm.bswap.i32(i32 %write_in_13)"));

    // Any other element kind converts or checks the value first.
    for kind in [0, 1, 2, 3, 4, 6, 7, 8, 9] {
        let mut p = writer();
        p.constants[3] = Constant::Primitive { kind: 6, bits: kind };
        assert!(windows(&p).is_empty(), "kind {kind}");
    }
    assert!(windows(&changed(writer(), 7, op(3, 4, 1, 0))).is_empty(), "unknown byte order");
    assert!(windows(&changed(writer(), 9, op(3, 11, 2, 0))).is_empty(), "unknown kind");
    assert!(windows(&changed(writer(), 17, Operation::Return { register: 15 })).is_empty(), "used result");
}

/// return i32(u8(n)), or another source and mode.
fn conversion(tag: u8, mode: usize) -> Program {
    let mut p = typed(vec![
        op(60, 5, 2, 1 | mode << 8), op(60, 6, 5, 6), Operation::Return { register: 6 },
    ], 10, &[0, 1]);
    p.functions[0].verified_tags[2] = Some(tag);
    p.functions[0].verified_tags[5] = Some(6);
    p
}

#[test]
fn a_checked_conversion_converts_in_range_values_in_place() {
    let text = body(&conversion(11, 0));
    assert!(text.contains("icmp sge i32 %left_0, 0"), "{text}");
    assert!(text.contains("icmp sle i32 %left_0, 255"));
    assert!(text.contains("= trunc i32 %left_0 to i8"));
    let (hit, checked) = text.split_once("byte_checked_0:").unwrap();
    assert!(!hit.contains("store i32 0, ptr %position_pc"));
    assert!(checked.contains("store i32 0, ptr %position_pc"));
    assert!(checked.contains("@uvm_aot_primitive"));

    // An exact conversion declines fractions, a truncating one does not.
    let exact = body(&conversion(14, 0));
    assert!(exact.contains("fcmp oge float %left_0, 0x0000000000000000"), "{exact}");
    assert!(exact.contains("fcmp olt float %left_0, 0x4070000000000000"));
    assert!(exact.contains("call float @llvm.trunc.f32(float %left_0)"));
    assert!(exact.contains("= fptoui float %left_0 to i8"));
    let truncating = body(&conversion(14, 17));
    assert!(truncating.contains("= fptoui float %left_0 to i8"));
    assert!(!truncating.contains("@llvm.trunc.f32"));

    // Another checked operation needs the frame copy of the result. Only the
    // general form in `checked.rs` writes one.
    let returned = changed(conversion(11, 0), 2, Operation::Return { register: 5 });
    assert!(!body(&returned).contains("byte_checked_0:"));
}

#[test]
fn a_division_by_a_variable_only_calls_for_zero() {
    let divide = |mode| typed(vec![
        i32_op(1, 3, 2, 2), i32_op(mode, 5, 2, 3), i32_op(1, 6, 5, 5), Operation::Return { register: 6 },
    ], 10, &[0, 1]);
    for (mode, code) in [(4, "sdiv"), (5, "srem")] {
        let text = body(&divide(mode));
        let (hit, checked) = text.split_once("byte_checked_1:").expect(&text);
        assert!(hit.contains("%divides_1 = icmp ne i32 %right_1, 0"), "{text}");
        // The lowest value and -1 divide by one instead.
        assert!(hit.contains(&format!("= {code} i32 %left_1, %primitive_divisor_1")));
        assert!(!hit.contains("store i32 1, ptr %position_pc") && !hit.contains("@uvm_aot_primitive"));
        assert!(checked.contains("store i32 1, ptr %position_pc") && checked.contains("@uvm_aot_primitive"));
    }
    // The next checked operation takes the quotient from its local and writes
    // it back only on its own checked path.
    let mut chain = divide(4);
    chain.functions[0].blocks = typed(vec![
        i32_op(1, 3, 2, 2), i32_op(4, 5, 2, 3), i32_op(5, 6, 5, 3), i32_op(1, 7, 6, 6), Operation::Return { register: 7 },
    ], 10, &[0, 1]).functions.remove(0).blocks;
    let text = body(&chain);
    let (first, rest) = text.split_once("byte_checked_1:").unwrap();
    assert!(first.contains("store i1 true, ptr %dirty_5"), "{text}");
    let (second, checked) = rest.split_once("byte_checked_2:").unwrap();
    assert!(!second.split_once("pc_2:").unwrap().1.contains("ptr %dirty_5") && checked.contains("ptr %dirty_5"), "{text}");
}
