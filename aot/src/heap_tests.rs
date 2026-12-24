// SilicTS adversarial tests for typed field loop selection. Project license not selected.
use super::{Access, Loops};
use crate::ir::{Block, CatchTarget, Function, Operation};

const NUMBER: usize = 11 << 16;
const FLAG: usize = 1;
const READ: Operation = value(73, 2, 0, NUMBER);
const WRITE: Operation = value(74, 2, 0, NUMBER);
const INIT: Operation = value(0, 2, 0, 0);
const DONE: Operation = Operation::Return { register: 0 };

const fn value(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
    Operation::Value { opcode, a, b, c }
}

fn fixture(ops: &[Operation]) -> Function {
    Function {
        name: "field loop".into(),
        registers: 5,
        arity: 2,
        verified_tags: vec![None, Some(2), Some(1), None, None],
        suspensions: Vec::new(),
        releases: Vec::new(),
        bindings: Default::default(),
        captures: 0,
        is_async: false,
        is_generator: false,
        receives_this: false,
        rest_index: None,
        handlers: Vec::new(),
        blocks: ops
            .iter()
            .enumerate()
            .map(|(pc, &operation)| Block {
                pc,
                operation,
                catch: None,
            })
            .collect(),
    }
}

fn analyze(f: &Function) -> Loops {
    // Deliberately include scalar kernels in the pure set. Even an inlined
    // scalar kernel can take the depth-overflow path through real frames.
    let pure: Vec<_> = f
        .blocks
        .iter()
        .map(|b| {
            matches!(
                b.operation,
                Operation::Value {
                    opcode: 0 | 3 | 4,
                    ..
                } | Operation::Branch { .. }
                    | Operation::Jump { .. }
                    | Operation::Poll
                    | Operation::Call { .. }
            )
        })
        .collect();
    Loops::analyze(f, &pure, |_| false, |_, _, _, _| true)
}

fn plan(ops: &[Operation]) -> Loops {
    analyze(&fixture(ops))
}

#[test]
fn caches_are_per_site_and_resolved_only_after_entering_a_conditional_loop() {
    let selected = plan(&[
        // The two loops may each run zero times. The second reuses the
        // receiver, but has an independent first access after the first loop.
        Operation::Branch {
            register: FLAG,
            when_false: 3,
        },
        READ,
        Operation::Jump { target: 0 },
        INIT,
        Operation::Branch {
            register: FLAG,
            when_false: 8,
        },
        value(4, 2, 2, 2),
        WRITE,
        Operation::Jump { target: 4 },
        DONE,
    ]);
    // A managed write to r2 in the first loop makes r2 an ineligible source,
    // even though the store in the second loop has a new value.
    assert_eq!(selected.at(1), Some(Access::ReuseRead));
    assert_eq!(selected.at(6), None);

    let selected = plan(&[
        Operation::Branch {
            register: FLAG,
            when_false: 3,
        },
        value(73, 3, 0, NUMBER),
        Operation::Jump { target: 0 },
        INIT,
        Operation::Branch {
            register: FLAG,
            when_false: 8,
        },
        value(4, 2, 2, 2),
        WRITE,
        Operation::Jump { target: 4 },
        DONE,
    ]);
    assert_eq!(selected.at(1), Some(Access::ReuseRead));
    assert_eq!(selected.at(6), Some(Access::ScalarStore));
    let mut entry = String::new();
    selected.entry(&mut entry);
    assert!(entry.contains("store i1 false, ptr %field_loaded_1"));
    assert!(entry.contains("store ptr null, ptr %field_ptr_6"));
    assert!(!entry.contains("call "));
}

#[test]
fn cached_access_never_survives_an_alias_a_second_effect_or_a_kernel_call() {
    for field in [READ, WRITE] {
        for other in [
            value(3, 0, 3, 0),        // replaces the receiver
            value(74, 4, 3, NUMBER),  // r3 could alias r0
            value(72, 3, 0, 2 << 16), // materialization
            Operation::Call {
                target: 0,
                destination: 4,
                arguments: 0,
            },
        ] {
            let selected = plan(&[
                INIT,
                field,
                other,
                Operation::Branch {
                    register: FLAG,
                    when_false: 1,
                },
                DONE,
            ]);
            assert_eq!(selected.at(1), None, "{field:?} with {other:?}");
        }
    }
    // A later iteration must not see a value substituted for a cached read.
    assert_eq!(
        plan(&[READ, INIT, Operation::Jump { target: 0 }]).at(0),
        None
    );
    for op in [73, 74] {
        let alias = value(op, 2, 2, NUMBER);
        assert_eq!(
            plan(&[INIT, alias, Operation::Jump { target: 1 }]).at(1),
            None
        );
    }
}

#[test]
fn store_source_must_have_no_other_managed_consumer_on_any_exit() {
    let after = |consumer| {
        plan(&[
            INIT,
            WRITE,
            Operation::Branch {
                register: FLAG,
                when_false: 1,
            },
            consumer,
            DONE,
        ])
        .at(1)
    };
    assert_eq!(after(Operation::Poll), Some(Access::ScalarStore));
    for consumer in [
        Operation::Return { register: 2 },
        Operation::Throw { register: 2 },
        value(72, 3, 0, 2 << 16 | 1), // r2 is in the argument window
        value(74, 2, 3, NUMBER),      // another setter uses the same source
        value(74, 4, 2, NUMBER),      // the same register as a later receiver
        value(73, 4, 2, NUMBER),
    ] {
        assert_eq!(after(consumer), None, "{consumer:?}");
    }

    let mut captured = fixture(&[WRITE, Operation::Jump { target: 0 }]);
    captured.arity = 3;
    captured.captures = 3;
    assert_eq!(analyze(&captured).at(0), None);
    for kind in [0, 13] {
        let field = value(74, 2, 0, kind << 16);
        assert_eq!(
            plan(&[INIT, field, Operation::Jump { target: 1 }]).at(1),
            None
        );
    }
}

#[test]
fn independent_reads_can_share_a_receiver_but_not_a_destination_or_a_write() {
    let second = value(73, 3, 0, NUMBER | 1);
    let choose = |op| {
        plan(&[
            READ,
            Operation::Branch {
                register: FLAG,
                when_false: 3,
            },
            op,
            Operation::Branch {
                register: FLAG,
                when_false: 0,
            },
            DONE,
        ])
    };
    let reads = choose(second);
    assert_eq!(reads.at(0), Some(Access::ReuseRead));
    assert_eq!(reads.at(2), Some(Access::ReuseRead));
    let shared = choose(value(73, 2, 0, NUMBER | 1));
    assert_eq!(shared.at(0), None);
    assert_eq!(shared.at(2), None);
    let changed = choose(value(73, 0, 3, NUMBER));
    assert_eq!(changed.at(0), None);
    let write = plan(&[INIT, WRITE, second, Operation::Jump { target: 1 }]);
    assert_eq!(write.at(1), None);
    assert_eq!(write.at(2), None);
}

#[test]
fn field_only_image_does_not_require_the_packed_allocator() {
    let program = crate::ir::Program {
        abi_version: uvm_runtime::aot::TYPED_ABI_VERSION,
        fingerprint: 0,
        constants: vec![uvm_runtime::aot::Constant::String("field".into())],
        functions: vec![fixture(&[value(73, 2, 0, NUMBER), DONE])],
    };
    let registration = crate::emit_registration(&program, std::path::Path::new("field.uvm"), None).unwrap();
    assert!(registration.contains("FEATURE_HEAP"));
    assert!(!registration.contains("uvm_aot_alloc_scalar"));
    let ir = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
    assert!(ir.contains("uvm_aot_field_get_scalar"));
    assert!(!ir.contains("uvm_aot_alloc_scalar"));
}

#[test]
fn native_stores_preserve_field_width_and_use_the_managed_path_for_mixed_inputs() {
    use crate::ir::Program;
    use uvm_runtime::aot::{Constant, TYPED_ABI_VERSION};
    let emit = |source, tag, kind: usize| {
        let mut function = fixture(&[
            value(0, 2, 1, 0),
            value(74, 2, 0, kind << 16),
            Operation::Branch {
                register: FLAG,
                when_false: 1,
            },
            DONE,
        ]);
        function.verified_tags[2] = tag;
        let program = Program {
            abi_version: TYPED_ABI_VERSION,
            fingerprint: 0,
            constants: vec![Constant::String("field".into()), source],
            functions: vec![function],
        };
        crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap()
    };
    for (kind, ty, align) in [
        (1, "i8", 1),
        (2, "i8", 1),
        (3, "i16", 2),
        (4, "i16", 2),
        (5, "i32", 4),
        (6, "i32", 4),
        (7, "i64", 4),
        (8, "i64", 4),
        (9, "float", 4),
        (10, "double", 4),
        (11, "double", 4),
        (12, "i8", 1),
    ] {
        let (source, tag) = match kind {
            11 => (Constant::Number(0.5), 1),
            12 => (Constant::Bool(true), 2),
            _ => (
                Constant::Primitive {
                    kind: kind as u8,
                    bits: 1,
                },
                kind as u8 + 5,
            ),
        };
        let ir = emit(source, Some(tag), kind);
        assert_eq!(
            ir.matches("call ptr @uvm_aot_scalar_field_slot(").count(),
            1
        );
        assert!(
            ir.contains(&format!(
                "store {ty} %stored_1, ptr %destination_1, align {align}"
            )),
            "{kind}"
        );
        assert!(!ir.contains("call i32 @uvm_aot_field_set("));
        if kind == 12 {
            assert!(ir.contains("zext i1 %flag_1 to i8"));
        }
    }
    // Unboxed Number and primitive f64 have the same LLVM storage width,
    // but the type mismatch must still be reported by the checked setter.
    let ir = emit(Constant::Number(0.5), None, 10);
    assert!(!ir.contains("call ptr @uvm_aot_scalar_field_slot("));
    assert!(ir.contains("call i32 @uvm_aot_field_set("));
}

#[test]
fn nested_access_requires_a_stable_outer_region_and_frame_free_calls() {
    let call = Operation::Call { target: 3, destination: 4, arguments: 0 };
    for (field, expected) in [(READ, Access::ReuseRead), (WRITE, Access::ScalarStore)] {
        let mut f = fixture(&[
            INIT, Operation::Poll, field, Operation::Branch { register: FLAG, when_false: 1 },
            call, Operation::Jump { target: 1 },
        ]);
        let mut pure = [true, true, false, true, true, true];
        let select = |f: &Function, pure: &[bool], kernel| {
            Loops::analyze(f, pure, |target| kernel && target == 3, |_, _, _, _| true).at(2)
        };
        assert_eq!(select(&f, &pure, true), Some(expected));
        assert_eq!(select(&f, &pure, false), None);
        pure[4] = false;
        assert_eq!(select(&f, &pure, true), None);
        pure[4] = true;
        f.blocks[4].operation = value(3, 0, 3, 0);
        assert_eq!(select(&f, &pure, true), None);
    }
}

#[test]
fn reject_enclosing_or_crossing_back_edges_even_with_a_pure_inner_loop() {
    for field in [READ, WRITE] {
        let mut f = fixture(&[
            INIT,
            Operation::Poll,
            field,
            Operation::Branch {
                register: FLAG,
                when_false: 1,
            },
            value(3, 0, 3, 0), // receiver replacement between inner invocations
            DONE,
        ]);
        assert!(analyze(&f).at(2).is_some());
        for target in [0, 1, 2, 3] {
            f.blocks[5].operation = Operation::Jump { target };
            assert_eq!(analyze(&f).at(2), None, "{field:?}, target {target}");
        }
    }
}

#[test]
fn avoid_suspension_inside_nested_loops_but_keep_separate_scalar_regions() {
    for opcode in [42, 63, 64] {
        let mut f = fixture(&[
            value(opcode, 3, 4, 0),
            READ,
            Operation::Branch { register: FLAG, when_false: 1 },
            DONE,
        ]);
        f.is_async = opcode == 42;
        f.is_generator = opcode != 42;
        assert_eq!(analyze(&f).at(1), Some(Access::ReuseRead));
        f.blocks[3].operation = Operation::Jump { target: 0 };
        assert_eq!(analyze(&f).at(1), None, "suspension {opcode}");
    }
}

#[test]
fn reuse_a_region_unless_an_error_can_leave_it_for_a_handler() {
    let mut f = fixture(&[
        READ,
        Operation::Branch {
            register: FLAG,
            when_false: 0,
        },
        DONE,
    ]);
    assert_eq!(analyze(&f).at(0), Some(Access::ReuseRead));
    f.is_async = true;
    assert_eq!(analyze(&f).at(0), Some(Access::ReuseRead));
    f.is_async = false;
    f.is_generator = true;
    assert_eq!(analyze(&f).at(0), Some(Access::ReuseRead));
    f.is_generator = false;
    // A protected range alone changes nothing. No error leaves these reads.
    f.handlers.push(uvm_runtime::aot::Handler {
        start: 0,
        end: 1,
        catch_pc: 2,
        register: 4,
    });
    assert_eq!(analyze(&f).at(0), Some(Access::ReuseRead));
    f.blocks[0].catch = Some(CatchTarget {
        block: 2,
        register: 4,
    });
    assert_eq!(analyze(&f).at(0), None);
}

#[test]
fn a_handler_before_its_range_closes_a_loop_and_its_register_is_a_write() {
    let throwing = Operation::Call { target: 0, destination: 4, arguments: 4 };
    let mut f = fixture(&[
        READ,
        Operation::Branch { register: FLAG, when_false: 0 },
        throwing,
        DONE,
    ]);
    assert_eq!(analyze(&f).at(0), Some(Access::ReuseRead));
    // The error runs the inner loop again with another receiver.
    f.blocks[2].catch = Some(CatchTarget { block: 0, register: 0 });
    assert_eq!(analyze(&f).at(0), None);
    f.blocks[2].catch = Some(CatchTarget { block: 3, register: 4 });
    assert_eq!(analyze(&f).at(0), Some(Access::ReuseRead));
}

#[test]
fn merging_two_native_definitions_is_safe_but_a_managed_definition_disqualifies_both() {
    let mut f = fixture(&[
        Operation::Branch {
            register: FLAG,
            when_false: 3,
        },
        INIT,
        Operation::Jump { target: 4 },
        INIT,
        WRITE,
        Operation::Branch {
            register: FLAG,
            when_false: 4,
        },
        DONE,
    ]);
    assert_eq!(analyze(&f).at(4), Some(Access::ScalarStore));
    f.blocks[3].operation = READ;
    assert_eq!(analyze(&f).at(4), None);
}

#[test]
fn paired_read_reload_requires_one_writable_field_and_no_managed_consumer() {
    let add = value(4, 3, 2, 2);
    let write = value(74, 3, 0, NUMBER);
    let repeat = Operation::Branch { register: FLAG, when_false: 0 };
    let selected = plan(&[READ, add, write, repeat, DONE]);
    assert_eq!(selected.at(0), Some(Access::ReloadAfterStore(2)));
    assert_eq!(selected.at(2), Some(Access::ScalarStore));
    for ops in [
        vec![READ, add, value(74, 3, 0, NUMBER | 1), repeat, DONE],
        vec![READ, add, value(74, 3, 4, NUMBER), repeat, DONE],
        vec![READ, add, write, repeat, Operation::Return { register: 2 }],
        vec![READ, add, write, repeat, Operation::Return { register: 3 }],
        vec![READ, add, write, value(3, 0, 4, 0), repeat, DONE],
        vec![READ, add, write, READ, repeat, DONE],
        vec![READ, add, write, write, repeat, DONE],
    ] {
        let rejected = plan(&ops);
        assert_eq!(rejected.at(0), None, "{ops:?}");
        assert_eq!(rejected.at(2), None, "{ops:?}");
    }
}

#[test]
fn either_branch_can_start_one_lease_and_reload_after_an_update() {
    let add = value(4, 3, 2, 2);
    let again = Operation::Branch { register: FLAG, when_false: 0 };
    let ops = [
        READ, add, Operation::Branch { register: FLAG, when_false: 5 },
        value(74, 3, 0, NUMBER), Operation::Jump { target: 7 },
        value(0, 4, 0, 0), value(74, 4, 0, NUMBER), again, DONE,
    ];
    let selected = plan(&ops);
    assert_eq!(selected.at(0), Some(Access::ReloadAfterStore(3)));
    assert_eq!(selected.at(3), Some(Access::ScalarStore));
    assert_eq!(selected.at(6), Some(Access::SharedStore(3)));
    let mut entry = String::new();
    selected.entry(&mut entry);
    assert_eq!(entry.matches("alloca ptr").count(), 1);

    let second = value(73, 4, 0, NUMBER);
    let selected = plan(&[READ, add, ops[3], second, again, DONE]);
    assert_eq!(selected.at(0), Some(Access::ReloadAfterStore(2)));
    assert_eq!(selected.at(3), Some(Access::ReloadAfterStore(2)));
    let mut f = fixture(&ops);
    f.releases.push(uvm_runtime::aot::SuspendMask { pc: 5, first: 0, dead: 1 });
    assert_eq!(analyze(&f).at(3), None);
    f.releases.clear();
    let mut pure = [true; 9];
    for i in [0, 3, 6, 8] { pure[i] = false; }
    let denied = Loops::analyze(&f, &pure, |_| false, |pc, _, _, _| pc != 6);
    assert!(denied.0.is_empty());
}

#[test]
fn a_later_depth_guard_and_an_explicit_release_end_reuse() {
    let add = value(4, 3, 2, 2);
    let write = value(74, 3, 0, NUMBER);
    let repeat = Operation::Branch { register: FLAG, when_false: 0 };
    for reg in [2, 3] {
        let guard = Operation::Call { target: 3, destination: 4, arguments: (1 << 16) | reg };
        let f = fixture(&[READ, add, write, repeat, guard, DONE]);
        assert!(analyze(&f).0.is_empty());
        let pure = [false, true, false, true, true, true];
        assert_eq!(Loops::analyze(&f, &pure, |_| true, |_, _, _, _| true).at(2), Some(Access::ScalarStore));
    }
    let mut f = fixture(&[READ, repeat, DONE]);
    f.releases.push(uvm_runtime::aot::SuspendMask { pc: 1, first: 0, dead: 1 << 2 });
    assert_eq!(analyze(&f).at(0), None);
}
