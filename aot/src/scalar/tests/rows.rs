// SilicTS native Map and Set traversal tests. Project license not selected.
use super::*;
use crate::{ir::Program, scalar::tests::guard_program};
use uvm_runtime::aot::{Constant, SuspendMask, TYPED_ABI_VERSION};

const CURSOR: usize = 1 << 16 | 3;

fn op(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
    Operation::Value { opcode, a, b, c }
}

fn i32_op(operation: usize, a: usize, b: usize, rhs: usize) -> Operation {
    op(60, a, b, 6 | operation << 8 | rhs << 16)
}

/// for (const [k, v] of map) total += v
fn walk() -> Program {
    let mut p = guard_program(vec![
        op(0, 9, 0, 0), op(3, 1, 0, 0), op(0, 2, 1, 0), op(55, 3, 173, 2 << 16 | 1),
        Operation::Poll, op(55, 4, 216, CURSOR), op(55, 5, 215, CURSOR),
        Operation::Branch { register: 5, when_false: 9 }, Operation::Jump { target: 14 },
        op(55, 6, 217, CURSOR), op(70, 7, 4, 11), op(70, 8, 6, 11),
        i32_op(1, 9, 9, 8), Operation::Jump { target: 4 },
        Operation::Return { register: 9 },
    ], 10, 1);
    p.constants = vec![Constant::Primitive { kind: 6, bits: 0 }, Constant::Number(0.)];
    p.abi_version = TYPED_ABI_VERSION;
    let f = &mut p.functions[0];
    f.bindings.machine_numbers = true;
    f.verified_tags = vec![None; 10];
    f.verified_tags[2] = Some(1);
    f.verified_tags[5] = Some(2);
    for word in [7, 8, 9] { f.verified_tags[word] = Some(11); }
    p
}

fn emit(p: &Program) -> String { crate::emit_fixed_llvm(p, "xtensa-esp-elf").unwrap() }

fn lends(p: &Program) -> bool { emit(p).contains("call ptr @uvm_aot_table_rows(") }

/// The text from `label` to the next label that `end` names.
fn part<'a>(ir: &'a str, label: &str, end: &str) -> &'a str {
    ir.split(&format!("\n{label}:")).nth(1).unwrap_or_else(|| panic!("{label}")).split(&format!("\n{end}:")).next().unwrap()
}

#[test]
fn a_lent_traversal_reads_rows_without_calls_and_keeps_the_ordinary_loop() {
    let ir = emit(&walk());
    let body = part(&ir, "strip_start_4", "strip_done_4");
    for absent in ["%position", "call ", "%exit", "poll", "cursor"] {
        assert!(!body.contains(absent), "{absent}\n{body}");
    }
    // Both lanes are i32, the traversal is a pair and the argument is r1.
    assert!(ir.contains(&format!("@uvm_aot_table_rows(ptr %ctx, i32 {}, i64 {}, ", 1 << 16 | 0x166, 0x06_04_05_03_04u64)), "{ir}");
    for ordinary in ["uvm_aot_cursor_key", "uvm_aot_cursor_value", "\nrows_iterator_3:", "\nplain_4:"] {
        assert!(ir.contains(ordinary), "{ordinary}");
    }
    // The final empty step charges the poll, the step, the flag and its test.
    let end = part(&ir, "strip_end_4", "strip_range_4");
    assert!(end.contains(", 4\n") && end.contains("br label %pc_8"), "{end}");
}

#[test]
fn an_early_exit_ends_the_loan_before_ordinary_code_continues() {
    let mut p = walk();
    let f = &mut p.functions[0];
    f.blocks[12].operation = i32_op(13, 5, 7, 9);
    f.blocks[13].operation = Operation::Branch { register: 5, when_false: 4 };
    // The flag's slot has a second use, so the loop keeps its iterator.
    assert!(!lends(&p));
    let f = &mut p.functions[0];
    f.registers = 11;
    f.verified_tags.push(Some(2));
    f.blocks[12].operation = i32_op(13, 10, 7, 9);
    f.blocks[13].operation = Operation::Branch { register: 10, when_false: 4 };
    let ir = emit(&p);
    let leave = ir.split("\nleave_").nth(1).expect("early exit").split("\n  br label").next().unwrap();
    assert!(leave.contains("store i32 -1, ptr %rows_left_4"), "{leave}");
}

#[test]
fn a_consumed_step_value_can_give_its_slot_to_the_next_one() {
    // The register allocator joins the tested flag with the raw value.
    let shared = |raw: usize, flag: usize| {
        let mut p = walk();
        let f = &mut p.functions[0];
        f.verified_tags[5] = None;
        f.blocks[6].operation = op(55, flag, 215, CURSOR);
        f.blocks[7].operation = Operation::Branch { register: flag, when_false: 9 };
        f.blocks[9].operation = op(55, raw, 217, CURSOR);
        f.blocks[11].operation = op(70, 8, raw, 11);
        p
    };
    let ir = emit(&shared(5, 5));
    // One scratch slot less, and the ordinary step still fuses.
    assert!(ir.contains(&format!("@uvm_aot_table_rows(ptr %ctx, i32 {}, i64 {}, ", 1 << 16 | 0x166, 0x04_05_03_03u64)), "{ir}");
    let call = format!("@uvm_aot_cursor_row(ptr %ctx, i32 {}, i64 {}, ", 3 << 16 | 4 << 9 | 0x166, 0x04_05_08_07u64);
    assert_eq!(ir.matches(&call).count(), 1, "{ir}");
    // A key that is still wanted when the flag or the value replaces it.
    for (raw, flag) in [(6, 4), (4, 5), (4, 4)] { assert!(!lends(&shared(raw, flag)), "{raw} {flag}"); }
    // The same slots without that key. Its lane stays open.
    for (raw, flag, scratch) in [(6, 4, 0x06_04_03_03u64), (4, 5, 0x04_05_03_03), (4, 4, 0x04_03_02)] {
        let mut p = shared(raw, flag);
        p.functions[0].blocks[10].operation = op(70, 7, raw, 11);
        for pc in [11, 12] { p.functions[0].blocks[pc].operation = i32_op(1, 9, 9, 7); }
        let ir = emit(&p);
        assert!(ir.contains(&format!("@uvm_aot_table_rows(ptr %ctx, i32 {}, i64 {scratch}, ", 1 << 16 | 0x160)), "{raw} {flag}\n{ir}");
    }
}

#[test]
fn every_unproven_step_or_use_keeps_the_iterator() {
    type Edit = fn(&mut Function);
    let edits: [(&str, Edit); 14] = [
        ("control", |_| ()),
        ("cursor read in the body", |f| f.blocks[12].operation = op(55, 9, 215, CURSOR)),
        ("raw key read in the body", |f| f.blocks[12].operation = op(3, 6, 4, 0)),
        ("raw value returned", |f| f.blocks[14].operation = Operation::Return { register: 6 }),
        ("cursor returned", |f| f.blocks[14].operation = Operation::Return { register: 3 }),
        ("entry into the step", |f| f.blocks[0].operation = Operation::Jump { target: 6 }),
        ("second entry at the poll", |f| f.blocks[1].operation = Operation::Jump { target: 4 }),
        ("one argument", |f| f.blocks[3].operation = op(55, 3, 173, 1 << 16 | 1)),
        ("text key", |f| {
            f.blocks[10].operation = op(70, 7, 4, 3);
            f.verified_tags[7] = Some(3);
        }),
        ("write to the table", |f| f.blocks[12].operation = op(55, 6, 165, 1 << 16)),
        ("parameter as loop variable", |f| f.arity = 8),
        ("async without a pause", |f| f.is_async = true),
        ("suspension", |f| f.suspensions.push(uvm_runtime::aot::SuspendMask { pc: 1, first: 0, dead: 0 })),
        ("generator", |f| f.is_generator = true),
    ];
    for (name, edit) in edits {
        let mut p = walk();
        edit(&mut p.functions[0]);
        let f = &p.functions[0];
        // Some of these bodies have no scalar analysis at all.
        let proven = Analysis::with_kernels(&p, f, &[]).is_some_and(|analysis| {
            let sites = vec![None; analysis.groups.len()];
            assert!(plan(f, &analysis, &sites, false).iter().all(BTreeMap::is_empty));
            let [lent, steps] = plan(f, &analysis, &sites, true);
            // The body checks a text key itself, from the raw projection.
            assert_eq!(steps.len(), usize::from(name == "text key"), "{name}");
            lent.len() == 1
        });
        // The body itself is the strip planner's proof.
        assert_eq!(proven, matches!(name, "control" | "write to the table" | "async without a pause" | "suspension"), "{name}");
    }
    let mut p = walk();
    p.functions[0].blocks[12].operation = op(55, 6, 165, 1 << 16);
    assert!(!lends(&p));
}

#[test]
fn an_ordinary_iterator_advances_once_per_row_whatever_the_body_does() {
    let mut p = walk();
    p.functions[0].blocks[12].operation = op(55, 6, 165, 1 << 16);
    let ir = emit(&p);
    assert!(!ir.contains("call ptr @uvm_aot_table_rows("));
    // Destinations r7 and r8, then the flag and both raw projections. Each
    // projection has a checked copy, so its slot only ever holds a plain value.
    let call = format!("@uvm_aot_cursor_row(ptr %ctx, i32 {}, i64 {}, ", 3 << 16 | 5 << 9 | 0x166, 0x06_04_05_08_07u64);
    assert_eq!(ir.matches(&call).count(), 1, "{ir}");
    let step = part(&ir, "row_step_5", "ordinary_row_5");
    assert!(step.contains(", 6\n") && step.contains("br label %pc_12") && !step.contains("call "), "{step}");
    // The complete checked step still serves every refusal.
    let ordinary = part(&ir, "ordinary_row_5", "pc_12");
    for name in ["cursor_key", "cursor_done", "cursor_value", "unbox_scalar"] {
        assert!(ordinary.contains(name), "{name}");
    }
    // A raw projection that the body reads needs the ordinary writes.
    p.functions[0].blocks[12].operation = op(3, 6, 4, 0);
    assert!(!emit(&p).contains("call i32 @uvm_aot_cursor_row("));
}

#[test]
fn a_step_writes_a_value_that_the_body_reads_to_its_raw_slot() {
    // for (const [text, v] of map) { text; total += v }
    let mut p = walk();
    let f = &mut p.functions[0];
    f.blocks[10].operation = op(70, 8, 6, 11);
    f.blocks[11].operation = op(3, 5, 4, 0);
    let ir = emit(&p);
    assert!(!ir.contains("call ptr @uvm_aot_table_rows("));
    // The key keeps slot 4. The value is checked, and its raw slot 6 and the
    // flag stay plain.
    let call = format!("@uvm_aot_cursor_row(ptr %ctx, i32 {}, i64 {}, ", 3 << 16 | 4 << 9 | 0x16f, 0x06_05_08_04u64);
    assert_eq!(ir.matches(&call).count(), 1, "{ir}");
    let step = part(&ir, "row_step_5", "ordinary_row_5");
    assert!(step.contains(", 5\n") && step.contains("br label %pc_11") && !step.contains("call "), "{step}");
    // Only the word of the checked column has a local.
    assert_eq!(step.matches("%row_raw_").count(), 2, "{step}");
    // Nothing reads the key, but its slot 4 outlives the step.
    let mut unread = walk();
    let f = &mut unread.functions[0];
    f.blocks[10].operation = op(70, 8, 6, 11);
    f.blocks[11].operation = i32_op(1, 9, 9, 9);
    f.blocks[12].operation = i32_op(1, 9, 9, 9);
    let call = format!("@uvm_aot_cursor_row(ptr %ctx, i32 {}, i64 {}, ", 3 << 16 | 4 << 9 | 0x16e, 0x06_05_08_04u64);
    assert!(emit(&unread).contains(&call), "{}", emit(&unread));
    // The value takes the slot of the flag, which then can hold an owner.
    let f = &mut p.functions[0];
    f.verified_tags[5] = None;
    f.blocks[9].operation = op(55, 5, 217, CURSOR);
    f.blocks[10].operation = op(3, 6, 5, 0);
    f.blocks[11].operation = op(3, 6, 4, 0);
    f.blocks[12].operation = i32_op(1, 9, 9, 9);
    let call = format!("@uvm_aot_cursor_row(ptr %ctx, i32 {}, i64 {}, ", 3 << 16 | 2 << 9 | 0x1ff, 0x05_04u64);
    assert!(emit(&p).contains(&call), "{}", emit(&p));
}

#[test]
fn releases_inside_the_step_decline_and_a_release_at_the_poll_waits() {
    let set = |pc: u16| {
        let mut p = walk();
        p.functions[0].releases.push(SuspendMask { pc, first: 0, dead: 1 << 1 });
        p
    };
    let ir = emit(&set(4));
    assert!(ir.contains("call ptr @uvm_aot_table_rows("));
    assert!(!part(&ir, "strip_start_4", "strip_done_4").contains("release"));
    assert!(part(&ir, "strip_end_4", "strip_range_4").contains("release"));
    for pc in [3, 5, 6, 7, 9, 10] { assert!(!lends(&set(pc)), "{pc}"); }
}
