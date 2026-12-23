// SilicTS native call ownership tests. Project license not selected.
use super::accounting_tests::with_function;
use super::*;
use crate::tests::{function, instruction};

fn with_frames(test: impl FnOnce(&mut Machine<'_>)) {
    let mut child = function(vec![instruction(16, 0, 0, 0)], 256);
    child.arity = 3;
    let functions = [function(vec![instruction(16, 0, 0, 0)], 16), child];
    with_function(&mut NativeState::default(), &[], &[], &functions, test);
}

const ARGS: usize = 3 << 16;
const MIXED: usize = ARGS | (0b101 << aot::CALL_OWNER_SHIFT);
const TAKE: usize = ARGS | aot::BORROW_SUFFIX | (0b100 << aot::CALL_OWNER_SHIFT);
const TAKE_MIXED: usize = MIXED | aot::CALL_TAKE_MIXED;

#[test]
fn mixed_loans_keep_exact_owners_through_nested_return_throw_and_trap() {
    for first in [2, 13] {
        for status in [OK, THROWN, TRAP] {
            let lent = crate::variable::CellRef::new(Value::Null);
            let copied = crate::variable::CellRef::new(Value::Bool(true));
            with_frames(|m| {
                m.assign(first, Value::Cell(lent.clone())).unwrap();
                m.assign(first + 1, Value::Cell(copied.clone())).unwrap();
                m.assign(first + 2, Value::String("paid".into())).unwrap();
                m.push_frame(1, 0, MIXED | first).unwrap();
                assert_eq!((m.invocation.register_strings, m.suspended_strings), (4, 4));
                assert_eq!((crate::variable::CellRef::strong_count(&lent), crate::variable::CellRef::strong_count(&copied)), (2, 3));
                m.assign(1, Value::Null).unwrap();
                assert_eq!(crate::variable::CellRef::strong_count(&copied), 2);
                m.push_frame(1, 255, ARGS | aot::BORROW_SUFFIX).unwrap();
                assert_eq!(crate::variable::CellRef::strong_count(&lent), 2);
                assert_eq!(m.return_value(0), OK);
                assert_eq!(m.finish_call(OK), OK);
                assert_eq!(crate::variable::CellRef::strong_count(&lent), 3);
                assert_eq!(m.registers[255], m.registers[0]);
                let result = match status {
                    OK => m.return_value(2),
                    THROWN => m.throw_value(0),
                    _ => m.trap("interrupted"),
                };
                assert_eq!(m.finish_call(result), status);
                assert!(m.suspended.is_empty());
                assert_eq!(m.suspended_strings, 0);
                assert_eq!(m.invocation.register_strings, if status == OK { 8 } else { 4 });
                assert_eq!(crate::variable::CellRef::strong_count(&lent), if status == THROWN { 3 } else { 2 });
                assert!(matches!(&m.registers[first], Some(Value::Cell(c)) if crate::variable::CellRef::ptr_eq(c, &lent)));
                assert!(matches!(&m.registers[first + 1], Some(Value::Cell(c)) if crate::variable::CellRef::ptr_eq(c, &copied)));
                assert_eq!(m.registers[first + 2], Some(Value::String("paid".into())));
                if status == THROWN {
                    assert_eq!(m.catch_value(0), OK);
                    assert_eq!(m.registers[0], m.registers[first]);
                }
            });
            assert_eq!((crate::variable::CellRef::strong_count(&lent), crate::variable::CellRef::strong_count(&copied)), (1, 1));
        }
    }
}

#[test]
fn borrowed_return_takes_only_the_selected_owner_without_a_transient_retain() {
    for first in [2, 13] {
        for destination in [1, first + 2] {
            let bytes = Rc::<[u8]>::from(&b"bytes"[..]);
            with_frames(|m| {
                m.assign(first, Value::Null).unwrap();
                m.assign(first + 1, Value::Bool(true)).unwrap();
                m.assign(first + 2, Value::Buffer(bytes.clone())).unwrap();
                m.push_frame(1, destination, TAKE | first).unwrap();
                assert_eq!(m.return_value(2), OK);
                assert!(m.returned.is_none());
                assert_eq!(Rc::strong_count(&bytes), 2);
                let mut bits = 97;
                assert_eq!(m.finish_call_scalar(OK, 11, &mut bits), aot::SCALAR_MISMATCH);
                assert_eq!(bits, 97);
                assert!(matches!(&m.registers[destination], Some(Value::Buffer(b)) if Rc::ptr_eq(b, &bytes)));
                assert_eq!(m.registers[first + 2].is_some(), destination == first + 2);
                assert_eq!(Rc::strong_count(&bytes), 2);
                assert_eq!(m.invocation.register_strings, bytes.len());
            });
            assert_eq!(Rc::strong_count(&bytes), 1);
        }
    }
}

#[test]
fn mixed_take_only_moves_the_returned_loan_and_restores_both_on_unwind() {
    let sparse = TAKE_MIXED | aot::CALL_STORAGE_PROOF | (0b101 << aot::CALL_STORAGE_SHIFT);
    for status in [OK, THROWN, TRAP] {
        let root = Rc::<[u8]>::from(&b"abc"[..]);
        with_frames(|m| {
            m.assign(0, Value::String("left".into())).unwrap();
            m.assign(1, Value::Bool(false)).unwrap();
            m.assign(2, Value::Buffer(root.clone())).unwrap();
            m.push_frame(1, 3, sparse).unwrap();
            assert_eq!((m.invocation.register_strings, m.suspended_strings), (7, 7));
            assert_eq!(Rc::strong_count(&root), 2);
            m.assign(1, Value::Bool(true)).unwrap();
            let result = match status {
                OK => m.return_value(2),
                THROWN => m.throw_value(2 | aot::THROW_ESCAPE),
                _ => m.trap("interrupted"),
            };
            assert_eq!(m.finish_call(result), status);
            assert_eq!(m.registers[0], Some(Value::String("left".into())));
            assert_eq!(m.registers[1], Some(Value::Bool(false)));
            assert_eq!((m.invocation.register_strings, m.suspended_strings), (7, 0));
            assert_eq!(m.registers[2].is_none(), status == OK);
            assert_eq!(m.registers[3].is_some(), status == OK);
            let slot = if status == OK { 3 } else { 2 };
            assert!(matches!(&m.registers[slot], Some(Value::Buffer(b)) if Rc::ptr_eq(b, &root)));
            assert_eq!(Rc::strong_count(&root), if status == THROWN { 3 } else { 2 });
        });
        assert_eq!(Rc::strong_count(&root), 1);
    }
}

#[test]
fn mixed_take_with_an_overlapping_destination_consumes_only_a_distinct_source() {
    for slot in [0, 2] {
        with_frames(|m| {
            let left = Rc::<[u8]>::from(&b"left"[..]);
            let right = Rc::<[u8]>::from(&b"end"[..]);
            m.assign(0, Value::Buffer(left.clone())).unwrap();
            m.assign(1, Value::Bool(false)).unwrap();
            m.assign(2, Value::Buffer(right.clone())).unwrap();
            m.push_frame(1, 0, TAKE_MIXED).unwrap();
            m.assign(1, Value::Bool(true)).unwrap();
            assert_eq!(m.return_value(slot), OK);
            assert_eq!(m.finish_call(OK), OK);
            let owner = if slot == 0 { &left } else { &right };
            assert!(matches!(&m.registers[0], Some(Value::Buffer(b)) if Rc::ptr_eq(b, owner)));
            assert_eq!(m.registers[1], Some(Value::Bool(false)));
            assert_eq!(m.registers[2].is_none(), slot != 0);
            assert_eq!(Rc::strong_count(&left), if slot == 0 { 2 } else { 1 });
            assert_eq!(Rc::strong_count(&right), 2);
            assert_eq!((m.invocation.register_strings, m.suspended_strings), (if slot == 0 { 7 } else { 3 }, 0));
        });
    }
}

#[test]
fn borrowed_returns_keep_scalar_bits_and_restore_inputs_on_quota_failure() {
    with_frames(|m| {
        for slot in 0..3 { m.assign(slot, Value::Number(-0.0)).unwrap(); }
        m.push_frame(1, 2, ARGS | aot::BORROW_SUFFIX).unwrap();
        assert_eq!(m.return_value(2), OK);
        let mut bits = 0;
        assert_eq!(m.finish_call_scalar(OK, 11, &mut bits), OK);
        assert_eq!(bits, (-0.0f64).to_bits());
    });
    let check = |window| with_frames(|m| {
        m.assign(0, Value::Null).unwrap();
        m.assign(1, Value::Null).unwrap();
        m.assign(2, Value::String("held".into())).unwrap();
        m.assign(3, Value::String("x".into())).unwrap();
        let room = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes();
        *m.live_strings = room - 9;
        m.push_frame(1, 3, window).unwrap();
        // The callee's side effects have grown retained storage since entry.
        *m.live_strings += 2;
        m.set_failure(1, 0);
        assert_eq!(m.return_value(2), OK);
        assert_eq!(m.finish_call(OK), TRAP);
        assert_eq!(m.failure_function(), 1);
        assert_eq!(m.registers[2], Some(Value::String("held".into())));
        assert_eq!(m.registers[3], Some(Value::String("x".into())));
        assert_eq!((m.invocation.register_strings, m.suspended_strings), (5, 0));
        assert!(m.suspended.is_empty());
    });
    check(TAKE);
    check(TAKE_MIXED);
}

#[test]
fn sparse_window_validation_precedes_ownership_changes() {
    with_frames(|m| {
        for slot in 0..3 { m.assign(slot, Value::String("abc".into())).unwrap(); }
        let bad = ARGS | (8 << aot::CALL_OWNER_SHIFT);
        for window in [
            bad, bad | aot::BORROW_SUFFIX, bad | aot::CALL_TAKE_MIXED,
            ARGS | aot::CALL_TAKE_MIXED, TAKE | aot::CALL_TAKE_MIXED,
        ] {
            assert!(m.push_frame(1, 3, window).is_err());
            assert!(m.suspended.is_empty());
            assert_eq!(m.invocation.register_strings, 9);
            assert!(m.registers[..3].iter().all(Option::is_some));
        }
        *m.live_strings = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes() - 17;
        assert!(m.push_frame(1, 3, MIXED).is_err());
        assert!(m.registers[..3].iter().all(Option::is_some));
        assert_eq!(m.suspended_strings, 0);
    });
}

#[test]
fn escaping_throw_transfers_an_owned_root_but_preserves_loans_and_caught_sources() {
    for loan in [false, true] {
        for hint in [0, aot::THROW_ESCAPE] {
            let root = crate::variable::CellRef::new(Value::Null);
            with_frames(|m| {
                for slot in 0..2 { m.assign(slot, Value::Null).unwrap(); }
                m.assign(2, Value::Cell(root.clone())).unwrap();
                let window = if loan { TAKE } else { ARGS };
                m.push_frame(1, 3, window).unwrap();
                let owners = crate::variable::CellRef::strong_count(&root);
                assert_eq!(m.throw_value(2 | hint), THROWN);
                let must_copy = loan || hint == 0;
                assert_eq!(m.registers[2].is_some(), must_copy);
                assert_eq!(crate::variable::CellRef::strong_count(&root), owners + usize::from(must_copy));
                assert_eq!(m.finish_call(THROWN), THROWN);
                assert_eq!(m.catch_value(3), OK);
                assert_eq!(m.registers[2], m.registers[3]);
                assert_eq!(crate::variable::CellRef::strong_count(&root), 3);
                m.release_slots(0, 0b1100);
                assert_eq!(crate::variable::CellRef::strong_count(&root), 1);
            });
        }
    }
}

#[test]
fn same_owner_move_skips_a_retain_but_distinct_equal_cells_still_replace() {
    let root = crate::variable::CellRef::new(Value::Null);
    let other = crate::variable::CellRef::new(Value::Null);
    with_frames(|m| {
        m.assign(0, Value::Cell(root.clone())).unwrap();
        m.assign(1, Value::Cell(other.clone())).unwrap();
        assert_eq!(m.perform::<3>(1, 0, 0), OK);
        assert_eq!(crate::variable::CellRef::strong_count(&other), 1);
        assert_eq!(crate::variable::CellRef::strong_count(&root), 3);
        let value = m.registers[0].as_ref().unwrap();
        assert!(frame_arena::copy_owner(value, m.registers[1].as_ref()).is_none());
        assert_eq!(m.perform::<3>(1, 0, 0), OK);
        assert_eq!(m.perform::<3>(1, 0, aot::MOVE_OWNED), OK);
        assert!(m.registers[0].is_none());
        assert_eq!(crate::variable::CellRef::strong_count(&root), 2);
        m.release_slots(0, 3);
        assert_eq!(crate::variable::CellRef::strong_count(&root), 1);
    });
}

#[test]
fn nested_transfer_cannot_consume_an_ancestor_loan() {
    let check = |window| with_frames(|m| {
        m.assign(0, Value::Number(1.)).unwrap();
        m.assign(1, Value::Bool(true)).unwrap();
        m.assign(2, Value::String("hello".into())).unwrap();
        m.push_frame(1, 3, MIXED).unwrap();
        m.push_frame(1, 3, window).unwrap();
        assert_eq!(m.return_value(2), OK);
        assert_eq!(m.finish_call(OK), OK);
        assert_eq!(m.registers[2], m.registers[3]);
        assert_eq!(m.invocation.register_strings, 10);
        assert_eq!(m.return_value(3), OK);
        assert_eq!(m.finish_call(OK), OK);
        assert_eq!(m.registers[2], m.registers[3]);
        assert_eq!(m.invocation.register_strings, 10);
        assert!(m.suspended.is_empty());
    });
    check(TAKE);
    check(TAKE_MIXED);
}
