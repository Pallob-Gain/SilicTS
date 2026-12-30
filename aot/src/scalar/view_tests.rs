// SilicTS record view lifetime tests. Project license not selected.
use super::{Context, Held, Views};
use crate::ir::{CatchTarget, Function, Operation, Program};
use crate::scalar::tests::guard_program;
use crate::scalar::{Analysis, Kind};
use uvm_runtime::aot::{Constant, SuspendMask, RECORD_VIEW_OPEN, RECORD_VIEW_ROOTS, TYPED_ABI_VERSION};
use uvm_runtime::kernel::layout::{abi10, Layout10};

const X: usize = 1 << 24 | 11 << 16 | 3;
const Y: usize = 2 << 24 | 11 << 16 | 6;
const LAYOUT: usize = 7;
const DONE: Operation = Operation::Return { register: 5 };

const fn op(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
    Operation::Value { opcode, a, b, c }
}

/// Records live in r0 and r1. The numbers in r2 and r3 are never boxed.
fn program(operations: Vec<Operation>) -> Program {
    let mut p = guard_program(operations, 6, 2);
    p.abi_version = TYPED_ABI_VERSION;
    p.constants.push(Constant::String("y".into()));
    p.constants.push(Constant::RecordLayout(vec![("x".into(), 11), ("y".into(), 11)], 0));
    p.functions[0].verified_tags = vec![None, None, Some(1), Some(1), Some(2), None];
    p
}

fn plan_with(p: &Program, fused: bool, taken: &dyn Fn(usize) -> bool) -> Views {
    plan_for(p, fused, taken, None)
}

fn plan_for(p: &Program, fused: bool, taken: &dyn Fn(usize) -> bool, layout: Option<Layout10>) -> Views {
    let f = &p.functions[0];
    let mut a = Analysis::plain(f);
    for r in [2, 3] { a.kinds[r] = Kind::Number; }
    a.kinds[4] = Kind::Bool;
    // Element reads with a native index use r3 in these programs.
    let opens = p.functions[0].blocks.iter().filter_map(|block| match block.operation {
        Operation::Value { opcode: 81, a, c: 3, .. } => Some((block.pc, a)),
        _ => None,
    }).collect();
    Views::plan(p, f, &a, Context { taken, restored: &|_| false, fused, layout, texts: layout.is_some(), opens, staged: &Default::default() })
}

fn held(p: &Program, pc: usize) -> Option<Held> {
    plan_with(p, false, &|_| false).sites.get(&pc).map(|site| site.held)
}

/// Read x, run one operation, then read y of the same register.
fn between(operation: Operation) -> Program {
    program(vec![op(73, 2, 0, X), operation, op(73, 3, 0, Y), DONE])
}

#[test]
fn an_element_read_supplies_the_view_of_every_access_it_reaches() {
    let read = op(81, 0, 5, 3);
    let views = plan_with(&program(vec![read, op(73, 2, 0, X), op(73, 3, 0, Y), DONE]), false, &|_| false);
    assert_eq!((views.sites[&1].held, views.sites[&2].held), (Held::Yes, Held::Yes));
    assert_eq!(views.opens(0), Some(LAYOUT | 2 << 16));

    // A read between two accesses replaces the record. Only the first asks.
    let views = plan_with(&between(read), false, &|_| false);
    assert_eq!((views.sites[&0].held, views.sites[&2].held), (Held::No, Held::Yes));
    assert_eq!((views.sites[&0].layout, views.opens(1)), (LAYOUT | 1 << 16, Some(LAYOUT | 2 << 16)));

    // Both arms compare the layout that the read asked for.
    let arms = program(vec![read, Operation::Branch { register: 4, when_false: 4 },
        op(73, 2, 0, X), Operation::Jump { target: 5 }, op(73, 3, 0, Y), DONE]);
    let views = plan_with(&arms, false, &|_| false);
    assert_eq!((views.sites[&2].held, views.sites[&4].held), (Held::Yes, Held::Yes));
    assert_eq!(views.opens(0), Some(LAYOUT | 2 << 16));

    // No single layout has the fields of both arms, so each arm asks itself.
    let mut p = arms;
    p.constants.truncate(LAYOUT);
    p.constants.push(Constant::RecordLayout(vec![("x".into(), 11)], 0));
    p.constants.push(Constant::RecordLayout(vec![("a".into(), 11), ("y".into(), 11)], 0));
    let views = plan_with(&p, false, &|_| false);
    assert_eq!((views.sites[&2].held, views.sites[&4].held), (Held::No, Held::No));
    assert_eq!(views.opens(0), None);

    // No access follows this one.
    assert_eq!(plan_with(&program(vec![op(73, 2, 0, X), op(81, 1, 5, 3), DONE]), false, &|_| false).opens(1), None);
}

/// The name of a record in r0, which has a prototype.
const NAME: usize = 3 << 24 | 13 << 16 | 8;
const NAMED: usize = 9 | (RECORD_VIEW_OPEN as usize);

fn named(operations: Vec<Operation>) -> Program {
    let mut p = program(operations);
    p.constants.push(Constant::String("name".into()));
    p.constants.push(Constant::RecordLayout(vec![("x".into(), 11), ("y".into(), 11), ("name".into(), 13), ("more".into(), 13)], 0));
    p.functions[0].bindings.open_layouts = std::sync::Arc::new([9].into());
    p
}

#[test]
fn a_text_field_follows_the_scalar_words() {
    let native = Some(abi10(4, 0));
    let plan = |operations| plan_for(&named(operations), false, &|_| false, native);
    let views = plan(vec![op(73, 5, 0, NAME), op(73, 2, 0, X), DONE]);
    assert!(views.text(0) && !views.text(1));
    // Both accesses ask for the same view. It checks the field x alone.
    let want = NAMED | 1 << 16 | RECORD_VIEW_ROOTS as usize;
    assert_eq!((views.sites[&0].layout, views.sites[&1].layout, views.sites[&1].held), (want, want, Held::Yes));
    assert_eq!((views.sites[&0].offset, views.sites[&1].offset), (16, 0));
    // The second reference stands one value slot behind the first one.
    let second = 4 << 24 | 13 << 16 | 10;
    let mut p = named(vec![op(73, 5, 0, second), DONE]);
    p.constants.push(Constant::String("more".into()));
    assert_eq!(plan_for(&p, false, &|_| false, native).sites[&0].offset, 32);

    // A record, a missing layout and an operation that can change the form of an object.
    let views = plan(vec![op(73, 5, 0, NAME), op(73, 2, 5, X), op(73, 3, 0, Y), DONE]);
    assert!(!views.text(0) && !views.sites.contains_key(&0));
    assert_eq!(views.sites[&2].layout & RECORD_VIEW_ROOTS as usize, 0);
    assert!(plan_with(&named(vec![op(73, 5, 0, NAME), DONE]), false, &|_| false).sites.is_empty());
    let views = plan(vec![op(73, 2, 0, X), op(18, 4, 1, 5), op(73, 5, 0, NAME), DONE]);
    assert_eq!(views.sites[&2].held, Held::No);
}

#[test]
fn a_text_field_keeps_a_previous_owner_alive_for_the_quota_check() {
    let mut p = named(vec![op(73, 5, 0, NAME), DONE]);
    for tag in [None, Some(3)] {
        p.functions[0].verified_tags[5] = tag;
        let f = &p.functions[0];
        let native = Some(abi10(4, 0));
        let views = plan_for(&p, false, &|_| false, native);
        let mut ir = String::new();
        views.emit(&mut ir, f, &Analysis::plain(f), 0, native, &Default::default(), "next");
        let copy = ir.split_once("view_copy_0:").unwrap().1.split_once("view_checked_0:").unwrap().0;
        assert!(!copy.contains("@uvm_aot_release") && copy.contains("@uvm_str_store("), "{copy}");
        if tag.is_none() {
            let (guard, hit) = copy.split_once("br i1 %view_text_0_owns, label %view_checked_0, label %view_text_0_copy").unwrap();
            assert!(guard.contains("icmp ugt i8 %view_text_0_old, 6") && !guard.contains("store "), "{guard}");
            assert!(hit.contains("@uvm_str_store("), "{hit}");
        } else {
            assert!(!copy.contains("%view_text_0_owns"), "{copy}");
        }
    }
}

#[test]
fn a_view_says_that_its_texts_have_another_place() {
    let mut text = String::new();
    super::keep(&mut text, "at", 7, RECORD_VIEW_ROOTS | 9, "%record");
    assert!(text.contains("store ptr %at_texts, ptr %texts_7") && text.contains("store ptr %at_words, ptr %view_7"), "{text}");
    text.clear();
    super::keep(&mut text, "at", 7, 9, "%record");
    assert_eq!(text, "  store ptr %record, ptr %view_7\n");
}

#[test]
fn further_fields_reuse_the_view_until_the_slot_can_change() {
    let p = between(Operation::Poll);
    let views = plan_with(&p, false, &|_| false);
    assert_eq!(views.sites[&0].held, Held::No);
    assert_eq!(views.sites[&2].held, Held::Yes);
    assert_eq!((views.sites[&0].offset, views.sites[&2].offset), (0, 8));
    // Both accesses compare the same two leading fields.
    assert_eq!(views.sites[&0].layout, LAYOUT | 2 << 16);
    assert_eq!(views.sites[&2].layout, LAYOUT | 2 << 16);
    assert!(views.resets.is_empty());

    assert_eq!(held(&between(op(3, 5, 0, 0)), 2), Some(Held::Yes)); // a copy
    assert_eq!(held(&between(op(74, 2, 0, X)), 2), Some(Held::Yes)); // a store
    assert_eq!(held(&between(op(74, 2, 1, X)), 2), Some(Held::Yes)); // another record
    for change in [
        op(3, 0, 1, 0),   // another record in the same register
        op(3, 5, 0, 1),   // an owned move empties it
        op(81, 0, 5, 2),  // a fetched element
        op(82, 5, 2, 0),  // storing the record can move it out
        op(42, 5, 5, 0),  // a suspension loses native locals
    ] {
        assert_eq!(held(&between(change), 2), Some(Held::No), "{change:?}");
    }
}

#[test]
fn an_explicit_release_ends_the_view() {
    let mut p = between(Operation::Poll);
    p.functions[0].releases = vec![SuspendMask { pc: 1, first: 0, dead: 1 }];
    assert_eq!(held(&p, 2), Some(Held::No));
    p.functions[0].releases = vec![SuspendMask { pc: 1, first: 0, dead: 2 }];
    assert_eq!(held(&p, 2), Some(Held::Yes));
}

#[test]
fn a_view_from_only_some_paths_is_tested_and_cleared() {
    let mut p = program(vec![
        Operation::Branch { register: 4, when_false: 2 },
        op(73, 2, 0, X),
        op(73, 3, 0, Y),
        op(3, 0, 1, 0),
        Operation::Jump { target: 0 },
    ]);
    let views = plan_with(&p, false, &|_| false);
    assert_eq!(views.sites[&2].held, Held::Maybe);
    // The replacement at 3 must clear the pointer before the next round.
    assert!(views.resets[&3].contains(&0));
    // A lowering which skips labels cannot rely on that store.
    assert_eq!(plan_with(&p, true, &|_| false).sites[&2].held, Held::No);
    // Without the replacement the back edge still leaves the first round.
    p.functions[0].blocks[3].operation = Operation::Poll;
    assert_eq!(held(&p, 2), Some(Held::Maybe));
}

#[test]
fn a_handler_sees_the_state_before_the_failed_access() {
    let mut p = program(vec![
        op(73, 2, 0, X),
        DONE,
        op(73, 3, 0, Y),
        DONE,
    ]);
    p.functions[0].blocks[0].catch = Some(CatchTarget { block: 2, register: 5 });
    assert_eq!(held(&p, 2), Some(Held::No));
}

#[test]
fn unproven_accesses_keep_their_checked_helper() {
    let sites = |p: &Program| plan_with(p, false, &|_| false).sites.len();
    let read = |c: usize| program(vec![op(73, 2, 0, c), DONE]);
    assert_eq!(sites(&read(X)), 1);
    assert_eq!(sites(&read(2 << 24 | 11 << 16 | 3)), 0); // wrong ordinal
    assert_eq!(sites(&read(1 << 24 | 12 << 16 | 3)), 0); // wrong kind
    assert_eq!(sites(&read(11 << 16 | 4)), 0); // not a field name
    assert_eq!(sites(&read(13 << 16 | 3)), 0); // a managed field
    // Loop leases keep their own lowering.
    assert!(plan_with(&read(X), false, &|_| true).sites.is_empty());
    // No scalar layout declares the field.
    let mut p = read(X);
    p.constants[LAYOUT] = Constant::RecordLayout(vec![("x".into(), 11), ("y".into(), 13)], 0);
    assert_eq!(sites(&p), 0);
    // The result can also hold another representation.
    let mut p = read(X);
    p.functions[0].verified_tags[2] = None;
    assert_eq!(sites(&p), 0);
    // A managed reader needs the frame copy, whose layout is unknown here.
    let mut p = read(X);
    p.functions[0].blocks[1].operation = Operation::Return { register: 2 };
    assert_eq!(sites(&p), 0);
    // A result which replaces its own receiver leaves no record behind.
    assert_eq!(sites(&program(vec![op(73, 0, 0, X), DONE])), 0);
}

/// Reads x of r0 and stores it as `total`, which only a record that also
/// has a string declares.
const TOTAL: usize = 2 << 24 | 11 << 16 | 8;

fn mixed(operations: Vec<Operation>) -> Program {
    let mut p = program(operations);
    p.constants.push(Constant::String("total".into()));
    p.constants.push(Constant::RecordLayout(vec![("y".into(), 13), ("total".into(), 11)], 0));
    p
}

#[test]
fn a_store_without_a_view_reads_the_frame() {
    let linked = |p: &Program| plan_for(p, false, &|_| false, Some(abi10(4, 0)));
    let p = mixed(vec![op(73, 2, 0, X), op(74, 2, 1, TOTAL), DONE]);
    let views = linked(&p);
    assert_eq!(views.sites.keys().copied().collect::<Vec<_>>(), [0]);
    assert!(views.sites[&0].publish);
    assert_eq!(views.input(1), None);
    // Without the frame layout the checked read has to write that slot.
    assert!(plan_with(&p, false, &|_| false).sites.is_empty());
    // A store which keeps its view still reads the native local.
    let p = mixed(vec![op(73, 2, 0, X), op(74, 2, 1, X), DONE]);
    let views = linked(&p);
    assert!(!views.sites[&0].publish && views.sites[&0].dirty);
    assert_eq!(views.input(1), Some(2));
    // Both kinds of store share one value, in either order.
    let p = mixed(vec![op(73, 2, 0, X), op(74, 2, 1, X), op(74, 2, 5, TOTAL), DONE]);
    let views = linked(&p);
    assert!(views.sites[&0].publish && views.sites[&1].publish);
    let p = mixed(vec![op(73, 2, 0, X), op(74, 2, 5, TOTAL), op(74, 2, 1, X), DONE]);
    let views = linked(&p);
    assert!(views.sites[&0].publish && !views.sites[&2].publish);
    // A later read replaces the stored value and stays native.
    let p = mixed(vec![op(73, 2, 0, X), op(74, 2, 1, TOTAL), op(73, 2, 0, Y), op(74, 2, 0, X), DONE]);
    let views = linked(&p);
    assert!(views.sites[&0].publish && !views.sites[&2].publish);
}

#[test]
fn stores_which_no_single_layout_declares_read_the_frame() {
    // Each field has a scalar layout, but one record cannot have both.
    let mut p = mixed(vec![op(73, 2, 0, X), op(74, 2, 1, X), op(74, 2, 1, 11 << 16 | 8), DONE]);
    p.constants[9] = Constant::RecordLayout(vec![("total".into(), 11)], 0);
    let views = plan_for(&p, false, &|_| false, Some(abi10(4, 0)));
    assert_eq!(views.sites.keys().copied().collect::<Vec<_>>(), [0]);
    assert!(views.sites[&0].publish);
    // Another owner in the register separates the two expectations.
    p.functions[0].blocks.insert(2, crate::ir::Block { pc: 2, operation: op(3, 1, 5, 0), catch: None });
    for (pc, block) in p.functions[0].blocks.iter_mut().enumerate() { block.pc = pc; }
    let views = plan_for(&p, false, &|_| false, Some(abi10(4, 0)));
    assert_eq!(views.sites.keys().copied().collect::<Vec<_>>(), [0, 1, 3]);
    assert!(!views.sites[&0].publish);
}

/// The layout in LAYOUT also describes ordinary objects.
fn opened(mut p: Program) -> Program {
    for function in &mut p.functions {
        function.bindings.record_layouts = vec![None; function.registers];
        function.bindings.record_layouts[0] = Some(LAYOUT);
        function.bindings.open_layouts = std::sync::Arc::new([LAYOUT].into());
    }
    p
}

#[test]
fn an_open_view_ends_where_an_object_can_change_its_form() {
    let views = plan_with(&opened(between(Operation::Poll)), false, &|_| false);
    assert_eq!(views.sites[&2].held, Held::Yes);
    assert_eq!(views.sites[&0].layout, LAYOUT | 2 << 16 | RECORD_VIEW_OPEN as usize);
    // An argument window which holds only the other record.
    const ALIAS: usize = 1 << 16 | 1;
    for quiet in [
        op(74, 5, 1, 1 << 24 | 13 << 16 | 3), // a reference in a declared field
        op(39, 5, 1, 0),                      // a captured variable
        op(55, 5, 1, ALIAS),           // a property read
        op(81, 5, 1, 4),                      // an array element
    ] {
        assert_eq!(held(&opened(between(quiet)), 2), Some(Held::Yes), "{quiet:?}");
    }
    // None of these names the receiver. An alias can.
    for change in [
        op(55, 5, 2, ALIAS),  // a property write
        op(55, 5, 25, ALIAS), // a deletion
        op(40, 5, 1, 0),             // application code
        op(35, 5, 1, 0),             // a native library
        Operation::Call { target: 0, destination: 5, arguments: 0 },
    ] {
        assert_eq!(held(&opened(between(change)), 2), Some(Held::No), "{change:?}");
        assert_eq!(held(&between(change), 2), Some(Held::Yes), "sealed {change:?}");
    }
    // A call of a function that leaves the form of every object alone.
    let mut p = opened(between(Operation::Call { target: 0, destination: 5, arguments: 0 }));
    p.functions[0].bindings.keeps.bodies = true;
    assert_eq!(held(&p, 2), Some(Held::Yes));
}

#[test]
fn an_element_read_opens_an_ordinary_object() {
    let layout = LAYOUT | 2 << 16 | RECORD_VIEW_OPEN as usize;
    let read = |between: Vec<Operation>| {
        let accesses = [op(73, 2, 0, X), op(73, 3, 0, Y), DONE];
        opened(program([vec![op(81, 0, 5, 3), accesses[0]], between, accesses[1..].to_vec()].concat()))
    };
    let views = plan_with(&read(vec![]), false, &|_| false);
    assert_eq!((views.sites[&1].held, views.sites[&2].held), (Held::Yes, Held::Yes));
    assert_eq!((views.opens(0), views.sites[&2].layout), (Some(layout), layout));
    // Application code can change the form of the object, so the view ends.
    let views = plan_with(&read(vec![op(40, 5, 1, 0)]), false, &|_| false);
    assert_eq!((views.sites[&1].held, views.sites[&3].held), (Held::Yes, Held::No));
    assert_eq!(views.opens(0), Some(LAYOUT | 1 << 16 | RECORD_VIEW_OPEN as usize));
}

#[test]
fn an_open_view_admits_references_beside_the_scalars() {
    let mut p = opened(program(vec![op(73, 2, 0, X), op(73, 3, 0, 3 << 24 | 11 << 16 | 6), DONE]));
    let fields = vec![("x".into(), 11), ("x2".into(), 13), ("y".into(), 11)];
    p.constants[LAYOUT] = Constant::RecordLayout(fields, 0);
    let views = plan_with(&p, false, &|_| false);
    // The reference has no place among the scalar words.
    assert_eq!((views.sites[&0].offset, views.sites[&1].offset), (0, 8));
    assert_eq!(views.sites[&1].layout, LAYOUT | 3 << 16 | RECORD_VIEW_OPEN as usize);
}

#[test]
fn an_unknown_record_prefers_the_view_of_a_sealed_one() {
    let mut p = opened(between(op(40, 5, 1, 0)));
    p.functions[0].bindings.record_layouts[0] = None;
    // Only an open view admits the ordinary objects with this layout.
    assert_eq!(held(&p, 2), Some(Held::No));
    // A sealed record can declare the same fields.
    p.constants.push(p.constants[LAYOUT].clone());
    assert_eq!(held(&p, 2), Some(Held::Yes));
    p.constants.pop();
    p.constants[LAYOUT] = Constant::RecordLayout(vec![("x".into(), 11), ("y".into(), 11), ("z".into(), 13)], 0);
    assert_eq!(held(&p, 2), Some(Held::No));
}

#[test]
fn each_arm_of_a_class_test_expects_its_own_layout() {
    const OPEN: usize = RECORD_VIEW_OPEN as usize;
    const OTHER: usize = LAYOUT + 2;
    const LEFT: usize = LAYOUT | 1 << 16;
    const RIGHT: usize = OTHER | 1 << 16;
    let arms = |between: Vec<Operation>, open: &[usize]| {
        let target = 6 + between.len();
        let mut p = opened(program([vec![op(81, 0, 5, 3), Operation::Branch { register: 4, when_false: 4 },
            op(73, 2, 0, X), Operation::Jump { target }], between, vec![op(73, 3, 0, 1 << 24 | 11 << 16 | 8),
            op(73, 3, 0, 1 << 24 | 11 << 16 | 8), DONE]].concat()));
        p.constants.push(Constant::String("total".into()));
        p.constants.push(Constant::RecordLayout(vec![("total".into(), 11)], 0));
        p.functions[0].bindings.record_layouts[0] = None;
        p.functions[0].bindings.open_layouts = std::sync::Arc::new(open.iter().copied().collect());
        plan_with(&p, false, &|_| false)
    };
    let layouts = |views: &Views| views.sites.values().map(|site| (site.layout, site.held)).collect::<Vec<_>>();
    // No layout has both fields, so the element read opens no view.
    let views = arms(vec![], &[LAYOUT, OTHER]);
    assert_eq!(views.opens(0), None);
    assert_eq!(layouts(&views), [(LEFT | OPEN, Held::No), (RIGHT | OPEN, Held::No), (RIGHT | OPEN, Held::Yes)]);
    // One class can have sealed instances only.
    let views = arms(vec![], &[LAYOUT]);
    assert_eq!(layouts(&views), [(LEFT | OPEN, Held::No), (RIGHT, Held::No), (RIGHT, Held::Yes)]);
    // Both kinds of view end where an object can change its form.
    let changed = |open: &[usize]| {
        let mut p = opened(program(vec![op(73, 2, 0, X), op(73, 3, 0, 1 << 24 | 11 << 16 | 8), op(40, 5, 1, 0),
            op(73, 2, 0, X), op(73, 3, 0, 1 << 24 | 11 << 16 | 8), DONE]));
        p.constants.push(Constant::String("total".into()));
        p.constants.push(Constant::RecordLayout(vec![("total".into(), 11)], 0));
        p.functions[0].bindings.record_layouts[0] = None;
        p.functions[0].bindings.open_layouts = std::sync::Arc::new(open.iter().copied().collect());
        plan_with(&p, false, &|_| false)
    };
    // These two reads share one pointer, and no layout has both fields.
    assert!(changed(&[LAYOUT, OTHER]).sites.is_empty());
}

#[test]
fn arms_with_other_fields_have_pointers_of_their_own() {
    const OPEN: usize = RECORD_VIEW_OPEN as usize;
    const OTHER: usize = LAYOUT + 2;
    const TOTAL: usize = 2 << 24 | 11 << 16 | 8;
    // The element read supplies x. Behind the test each arm reads its field twice.
    let arms = |between: Operation| {
        let mut p = opened(program(vec![op(81, 0, 5, 3), op(73, 2, 0, X), Operation::Branch { register: 4, when_false: 7 },
            op(73, 3, 0, Y), between, op(73, 3, 0, Y), Operation::Jump { target: 9 },
            op(73, 3, 0, TOTAL), op(73, 3, 0, TOTAL), DONE]));
        p.constants.push(Constant::String("total".into()));
        p.constants.push(Constant::RecordLayout(vec![("x".into(), 11), ("total".into(), 11)], 0));
        p.functions[0].bindings.record_layouts[0] = None;
        p.functions[0].bindings.open_layouts = std::sync::Arc::new([LAYOUT, OTHER].into());
        let views = plan_with(&p, false, &|_| false);
        assert_eq!(views.opens(0), Some(LAYOUT | 1 << 16 | OPEN), "the read asks only for what both arms use");
        // Six registers. All sites still belong to the record in r0.
        assert!(views.sites.values().all(|site| site.receiver == 0));
        views.sites.values().map(|site| (site.layout & 0xffff, site.view, site.held)).collect::<Vec<_>>()
    };
    // The first access of an arm asks, and the second one knows.
    let sites = |view, again| [(LAYOUT, 0, Held::Yes), (LAYOUT, 6, Held::No), (LAYOUT, view, again),
        (OTHER, 7, Held::No), (OTHER, 7, Held::Yes)];
    assert_eq!(arms(Operation::Poll), sites(6, Held::Yes));
    // Another record ends all pointers and starts with the first one again.
    assert_eq!(arms(op(3, 0, 1, 0)), sites(0, Held::No));
}

#[test]
fn only_a_literal_undefined_marks_a_sealed_construction() {
    let build = |marker: Vec<Operation>| {
        let mut p = program([marker, vec![op(72, 5, LAYOUT, 3 << 16 | 1), DONE]].concat());
        p.constants.push(Constant::Undefined);
        crate::bindings::open_layouts(&p).contains(&LAYOUT)
    };
    let undefined = LAYOUT + 1;
    assert!(!build(vec![op(0, 1, undefined, 0)]));
    assert!(!build(vec![op(0, 4, undefined, 0), op(3, 1, 4, 0)]));
    assert!(build(vec![]));
    assert!(build(vec![op(0, 1, 3, 0)]));
    assert!(build(vec![op(0, 1, undefined, 0), op(3, 1, 4, 0)]));
    // Another path can bring a prototype.
    assert!(build(vec![op(0, 1, undefined, 0), Operation::Branch { register: 4, when_false: 2 }]));
}

#[test]
fn registers_beyond_the_tracked_window_are_declined() {
    let mut p = between(Operation::Poll);
    let f: &mut Function = &mut p.functions[0];
    f.registers = 257;
    f.verified_tags.resize(257, None);
    assert!(plan_with(&p, false, &|_| false).sites.is_empty());
}
