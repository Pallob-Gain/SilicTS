// SilicTS strip-mined native loop tests. Project license not selected.
use super::*;
use crate::scalar::tests::guard_program;
use uvm_runtime::aot::{SuspendMask, TYPED_ABI_VERSION};

fn op(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
    Operation::Value { opcode, a, b, c }
}

fn i32_op(operation: usize, a: usize, b: usize, rhs: usize) -> Operation {
    op(60, a, b, 6 | operation << 8 | rhs << 16)
}

/// for (let i = 0; i < n; i++) total += list[i]
fn walk() -> Program {
    let mut p = guard_program(vec![
        op(3, 2, 0, 0), op(0, 4, 0, 0), op(0, 5, 0, 0),
        Operation::Poll, op(3, 6, 5, 0), op(3, 7, 1, 0), i32_op(13, 8, 6, 7),
        Operation::Branch { register: 8, when_false: 17 },
        op(3, 9, 2, 0), op(3, 10, 5, 0), op(81, 11, 9, 10), op(70, 11, 11, 11),
        i32_op(1, 4, 4, 11),
        op(3, 12, 5, 0), op(0, 13, 1, 0), i32_op(1, 5, 12, 13), Operation::Jump { target: 3 },
        Operation::Return { register: 4 },
    ], 14, 2);
    p.constants = [0, 1, 70_000, 65_536].map(|bits| Constant::Primitive { kind: 6, bits }).to_vec();
    p.abi_version = TYPED_ABI_VERSION;
    let f = &mut p.functions[0];
    f.bindings.machine_numbers = true;
    f.bindings.primitive_lists = true;
    f.verified_tags = vec![Some(11); 14];
    for managed in [0, 2, 9] { f.verified_tags[managed] = None; }
    f.verified_tags[8] = Some(2);
    p
}

fn strip(p: &Program) -> Option<String> {
    let ir = crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap();
    let body = ir.split("strip_start_3:").nth(1)?;
    Some(body.split("\n}").next().unwrap().into())
}

fn gate(p: &Program) -> String {
    let ir = crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap();
    ir.split("\nstrip_3:").nth(1).unwrap().split("strip_start_3:").next().unwrap().into()
}

#[test]
fn a_counted_list_walk_runs_without_tests_positions_or_charges() {
    let p = walk();
    let strip = strip(&p).expect("strip");
    let hot = strip.split("strip_done_3:").next().unwrap();
    for absent in ["%position", "call ", "%branch_", "icmp ult", "%exit", "poll", "%pending"] {
        assert!(!hot.contains(absent), "{absent}\n{hot}");
    }
    assert_eq!(hot.matches("br i1").count(), 1, "{hot}");
    // One charge for all iterations, then the ordinary loop head.
    let done = strip.split("strip_done_3:").nth(1).unwrap();
    assert!(done.contains("%strip_cost_3") && done.contains("br label %pc_3"), "{done}");
    let gate = gate(&p);
    for needed in ["load i32, ptr %byte_len_10", "%strip_room_3 = sub i32", "icmp slt i32", "icmp ult i32", "udiv i32"] {
        assert!(gate.contains(needed), "{needed}\n{gate}");
    }
}

#[test]
fn a_strip_never_reaches_a_later_checkpoint_threshold() {
    let p = walk();
    let gate = gate(&p);
    let room: usize = gate.split("%strip_room_3 = sub i32 ").nth(1).unwrap().split(',').next().unwrap().parse().unwrap();
    // The head polls above `room`. One pass and the exit path fit behind it.
    assert!(room + 14 <= 256 && room > 200, "{room}");
    let most: usize = gate.split("udiv i32 %strip_room_3, ").nth(1).unwrap().lines().next().unwrap().parse().unwrap();
    assert_eq!(most, 14);
}

#[test]
fn anything_the_gate_cannot_prove_keeps_the_ordinary_loop() {
    assert!(strip(&walk()).is_some());
    for (name, pc, change) in [
        ("a call", 13, Operation::Call { target: 0, destination: 12, arguments: 2 << 16 }),
        ("a moving limit", 13, i32_op(1, 1, 1, 13)),
        ("another owner", 13, op(3, 2, 0, 0)),
        ("a managed copy", 13, op(3, 12, 0, 0)),
        ("a value of unknown step", 15, i32_op(3, 5, 12, 12)),
        ("a step of 70000", 14, op(0, 13, 2, 0)),
    ] {
        let mut p = walk();
        p.functions[0].blocks[2].operation = op(0, 5, 2, 0);
        assert!(strip(&p).is_some());
        p.functions[0].blocks[pc].operation = change;
        // A changed program can lose its window too. It must never strip.
        assert!(strip(&p).is_none(), "{name}\n{}", gate(&p));
    }
    let mut p = walk();
    p.functions[0].releases.push(SuspendMask { pc: 9, first: 0, dead: 1 << 9 });
    assert!(strip(&p).is_none(), "a release");
}

#[test]
fn a_value_of_other_code_is_written_back_before_the_first_strip() {
    // Register 14 crosses the loop, and the runtime reads it from the frame.
    // A checked read fills it later, so the loop is the place that writes it back.
    let mut p = walk();
    let f = &mut p.functions[0];
    f.registers = 16;
    f.verified_tags.extend([Some(11), None]);
    f.blocks[0].operation = op(0, 14, 1, 0);
    f.blocks[8].operation = op(3, 9, 0, 0);
    f.blocks[17].operation = op(55, 15, 6, 1 << 16 | 14);
    for operation in [op(81, 14, 0, 4), op(70, 14, 14, 11), Operation::Return { register: 14 }] {
        f.blocks.push(crate::ir::Block { pc: f.blocks.len(), operation, catch: None });
    }
    assert!(strip(&p).is_some());
    let gate = gate(&p);
    assert!(gate.contains("%strip_dirty_3_0 = load i1, ptr %dirty_14") && !gate.contains("%strip_dirty_3_1"), "{gate}");
    let ordinary = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
    assert!(ordinary.contains("flush_8_14:"), "{ordinary}");
    // The loop itself uses the value. Its strip would need the writeback.
    p.functions[0].blocks[12].operation = i32_op(1, 4, 11, 14);
    assert!(strip(&p).is_none());
}

#[test]
fn a_counter_that_never_moves_keeps_its_exit_test() {
    // i = i * i stays 0. The access is still proven once for the strip.
    let mut p = walk();
    p.functions[0].blocks[15].operation = i32_op(3, 5, 12, 12);
    let text = strip(&p).unwrap();
    let hot = text.split("strip_done_3:").next().unwrap();
    assert!(hot.contains("%branch_3.s = load i1") && !hot.contains("icmp ult"), "{hot}");
    assert!(text.contains("%strip_count_3") && !text.contains("strip_stop_3"), "{text}");
}

#[test]
fn sums_wrap_and_steps_need_unchanging_terms() {
    let (i, by) = (Sum::register(5), Sum::register(3));
    let next = i.plus(&by, 1).unwrap();
    let mut latch: Vec<_> = (0..6).map(|r| Fact::Word(Sum::register(r))).collect();
    latch[5] = Fact::Word(next.clone());
    assert_eq!(Step::of(&i, &latch), Some(Step::Up(by.clone())));
    // Twice the counter moves by twice the step.
    let twice = i.plus(&i, 1).unwrap();
    assert_eq!(Step::of(&twice, &latch), Some(Step::Up(by.plus(&by, 1).unwrap())));
    assert_eq!(Step::of(&Sum::register(1), &latch), Some(Step::Fixed));
    latch[3] = Fact::Word(Sum::register(3).plus(&Sum::constant(1), 1).unwrap());
    assert_eq!(Step::of(&i, &latch), None);
    latch[5] = Fact::Word(i.plus(&Sum::constant(3), u32::MAX).unwrap());
    assert_eq!(Step::of(&i, &latch), Some(Step::Down(3)));
    latch[5] = Fact::Other;
    assert_eq!(Step::of(&i, &latch), None);

    assert_eq!(i.plus(&i, u32::MAX), Some(Sum::default()));
    assert_eq!(Sum::constant(u32::MAX).plus(&Sum::constant(2), 1).unwrap().known(), Some(1));
    let mut long = Sum::default();
    for r in 0..MAX_TERMS { long = long.plus(&Sum::register(r), 1).unwrap(); }
    assert_eq!(long.plus(&Sum::register(9), 1), None);
    assert!(twice.plus(&Sum::constant(6), 1).unwrap().multiple_of(2));
    assert!(!i.multiple_of(2) && !twice.plus(&Sum::constant(1), 1).unwrap().multiple_of(2));
}

#[test]
fn strip_text_admits_native_operations_and_scalar_kernels_only() {
    assert!(native("  %a = add i32 1, 2 ; @uvm_aot_get\n  %b = call i32 @uvm_aot_scalar_kernel_3(ptr %pending, i32 %a)\n"));
    for text in [
        "  %b = call i32 @uvm_aot_seq_get(ptr %ctx)", "  store i32 4, ptr %position_pc", "  br label %exit",
        "  ret i32 0", "  %p = load i32, ptr %pending", "  store i32 1, ptr %exit_status",
    ] {
        assert!(!native(text), "{text}");
    }
}
