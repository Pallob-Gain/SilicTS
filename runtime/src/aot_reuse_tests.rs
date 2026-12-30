// SilicTS tests of record construction without a scan. Project license not yet selected.
//! The quick construction and the reuse of a dead record must reach every limit
//! at the same record as the checked construction, with the same error.
use super::aot_scalar_tests::with_function_machine;
use super::*;
use crate::aot::{NO_PROTOTYPE, PLACE_IN_VARIABLE};
use crate::primitives::Bits;
use crate::record_layout::{Layout, LayoutRef};
use crate::tests::{function, instruction};
use crate::variable::CellRef;

fn layout(names: &[&str], kind: u8) -> Value {
    Value::RecordLayout(LayoutRef::new(
        Layout::new(names.iter().map(|&n| (n.into(), kind)).collect()).unwrap(),
    ))
}

/// Constants 0 and 1 are scalar layouts, 2 has the managed fields `at` and `to`.
fn with_records(registers: Vec<Option<Value>>, test: impl FnOnce(&mut Machine<'_>)) {
    let constants: &'static [Value] = Box::leak(Box::new([
        layout(&["x", "y"], 11),
        layout(&["x"], 11),
        layout(&["at", "to"], 13),
        Value::String("at".into()),
        Value::String("x".into()),
    ]));
    let functions = [function(vec![instruction(16, 0, 0, 0)], registers.len())];
    with_function_machine(&functions, registers, 0, None, |m| {
        m.constants = constants;
        test(m);
    });
}

fn write(address: *mut u8, x: f64) {
    // SAFETY: Both scalar layouts start with one binary64 field.
    unsafe { address.cast::<Bits>().write(Bits(x.to_bits())) };
}

fn x(value: &Value) -> f64 {
    let Value::Heap(record) = value else {
        panic!("no scalar record")
    };
    let Value::Number(x) = record.access("x", 11, None).unwrap() else {
        panic!()
    };
    x
}

fn held(m: &Machine<'_>, register: usize) -> f64 {
    x(m.registers[register].as_ref().unwrap())
}

/// The field operand of `at`, with its position in the layout.
const AT: usize = 3 | 13 << 16 | 1 << 24;

/// How the two instructions run: as one step, or each through its checked path.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Path {
    Quick,
    Checked,
}

fn construct(m: &mut Machine<'_>, path: Path, dst: usize, id: usize) -> Result<*mut u8> {
    match path {
        Path::Quick => m.alloc_scalar(dst, id, false, false),
        Path::Checked => m.admit_scalar(dst, id, None),
    }
}

/// `STRUCT_NEW 0` and its store in the variable or field of register 1.
fn replace(m: &mut Machine<'_>, path: Path, id: usize, field: usize, value: f64) -> Result<bool> {
    if path == Path::Quick {
        if let Some(address) = m.place_scalar(0, id, 1, field) {
            write(address, value);
            assert!(m.registers[0].is_none());
            return Ok(true);
        }
    }
    write(construct(m, path, 0, id)?, value);
    if field == PLACE_IN_VARIABLE {
        let Some(Value::Cell(cell)) = &m.registers[1] else {
            panic!()
        };
        *cell.borrow_mut() = m.registers[0].clone().unwrap();
    } else {
        m.rooted_field(1, field, Some(0))?;
    }
    m.release_slots(0, 1);
    Ok(false)
}

fn variable(m: &Machine<'_>) -> f64 {
    let Some(Value::Cell(cell)) = &m.registers[1] else {
        panic!()
    };
    let value = x(&cell.borrow());
    value
}

#[test]
fn the_container_limit_stops_the_same_record() {
    let run = |path| {
        let mut trace = Vec::new();
        with_records(vec![None; 1100], |m| {
            for i in 0..1100 {
                let result = construct(m, path, i, usize::from(i % 7 == 3));
                trace.push((
                    m.native.values.container_slots(),
                    m.native.gc_quiet(),
                    result.is_ok(),
                ));
                match result {
                    Ok(address) => write(address, i as f64),
                    Err(error) => {
                        assert!(m.registers[i].is_none());
                        trace.push((i, error.contains("limit exceeded"), false));
                        break;
                    }
                }
            }
            for i in [0, 3, 500, 1000] {
                assert_eq!(held(m, i), i as f64);
            }
        });
        trace
    };
    let quick = run(Path::Quick);
    assert_eq!(quick, run(Path::Checked));
    assert_eq!(quick.last(), Some(&(1024, true, false)));
}

#[test]
fn the_storage_limit_stops_the_same_record() {
    // The last byte that fits, and one more.
    let run = |path, room: usize| {
        let mut trace = Vec::new();
        with_records(vec![None; 24], |m| {
            write(construct(m, path, 0, 0).unwrap(), 1.0);
            let used = m.native.retained_storage_bytes();
            *m.live_strings = MAX_STRING_STORAGE_BYTES - 4 * used - room;
            for i in 1..24 {
                let result = construct(m, path, i, 0);
                trace.push((
                    m.native.retained_storage_bytes(),
                    result.as_ref().err().cloned(),
                ));
                match result {
                    Ok(address) => write(address, i as f64),
                    Err(_) => break,
                }
            }
        });
        trace
    };
    for room in [0, 1, 7, 8, 23, 24, 25, 48] {
        let quick = run(Path::Quick, room);
        assert_eq!(quick, run(Path::Checked, room), "{room}");
        assert!(
            quick.last().unwrap().1.as_ref().unwrap().contains("4 MiB"),
            "{room}"
        );
    }
}

#[test]
fn a_dead_record_of_the_same_layout_gives_its_memory() {
    with_records(vec![None; 4], |m| {
        let first = construct(m, Path::Quick, 0, 0).unwrap();
        write(first, 1.0);
        let bytes = m.native.values.storage_bytes();
        for i in 0..200 {
            let next = construct(m, Path::Quick, 0, 0).unwrap();
            assert_eq!(next, first);
            write(next, i as f64);
        }
        assert_eq!(
            (
                m.native.values.container_slots(),
                m.native.values.storage_bytes()
            ),
            (1, bytes)
        );

        // Another name keeps the old record.
        m.registers[1] = m.registers[0].clone();
        let next = construct(m, Path::Quick, 0, 0).unwrap();
        assert_ne!(next, first);
        write(next, 7.0);
        assert_eq!((held(m, 0), held(m, 1)), (7.0, 199.0));

        // So does another layout, in both directions.
        write(construct(m, Path::Quick, 0, 1).unwrap(), 8.0);
        write(construct(m, Path::Quick, 0, 0).unwrap(), 9.0);
        write(construct(m, Path::Quick, 0, 1).unwrap(), 10.0);
        assert_eq!((held(m, 0), held(m, 1)), (10.0, 199.0));
        assert_eq!(m.native.values.container_slots(), 2);
        m.release_slots(0, 0b11);
        assert_eq!(
            (
                m.native.values.container_slots(),
                m.native.values.storage_bytes()
            ),
            (0, 0)
        );
    });
}

#[test]
fn a_dead_destination_is_released_before_a_check_that_can_fail() {
    for retired in [false, true] {
        with_records(vec![None; 3], |m| {
            // The text in the destination needs the checked path.
            m.registers[0] = Some(Value::String("a text".into()));
            m.invocation.register_strings = 6;
            write(m.alloc_scalar(0, 0, false, retired).unwrap(), 1.0);
            assert_eq!((m.invocation.register_strings, held(m, 0)), (0, 1.0));

            // Only one record fits. The dead one makes room if its release
            // comes first, as it does for the interpreter.
            m.registers[1] = m.registers[0].take();
            let used = m.native.retained_storage_bytes();
            *m.live_strings = MAX_STRING_STORAGE_BYTES - used;
            m.registers[0] = m.registers[1].take();
            assert_eq!(m.alloc_scalar(0, 0, false, retired).is_ok(), retired);
        });
    }
}

#[test]
fn a_variable_gives_the_memory_of_its_last_record() {
    let cell = || Some(Value::Cell(CellRef::new(Value::Null)));
    for field in [PLACE_IN_VARIABLE, AT] {
        with_records(vec![None, cell(), None, None], |m| {
            if field == AT {
                let Some(Value::RecordLayout(owner)) = m.constants.get(2) else {
                    panic!()
                };
                m.registers[1] = Some(
                    m.native
                        .values
                        .new_struct(
                            owner,
                            &Value::Null,
                            &[Some(Value::Null), Some(Value::Null)],
                            0,
                        )
                        .unwrap(),
                );
            }
            let value = |m: &mut Machine<'_>| {
                if field == PLACE_IN_VARIABLE {
                    return variable(m);
                }
                x(&m.rooted_field(1, field, None).unwrap())
            };
            // Null has no memory to give.
            assert!(!replace(m, Path::Quick, 0, field, 1.0).unwrap());
            let slots = m.native.values.container_slots();
            for i in 0..100 {
                assert!(replace(m, Path::Quick, 0, field, i as f64).unwrap());
                assert_eq!(value(m), i as f64);
                assert_eq!(m.native.values.container_slots(), slots);
            }
            // A second owner keeps the old record, and gets no other one.
            let old = match &m.registers[1] {
                Some(Value::Cell(cell)) => cell.borrow().clone(),
                _ => m.rooted_field(1, field, None).unwrap(),
            };
            m.registers[2] = Some(old);
            assert!(replace(m, Path::Quick, 0, field, 200.0).unwrap());
            assert_eq!((held(m, 2), value(m)), (99.0, 200.0));
            assert_eq!(m.native.values.container_slots(), slots + 1);

            // The dead temporary is no second owner, even if it is the same record.
            m.release_slots(2, 1);
            m.registers[0] = Some(match &m.registers[1] {
                Some(Value::Cell(cell)) => cell.borrow().clone(),
                _ => m.rooted_field(1, field, None).unwrap(),
            });
            assert!(replace(m, Path::Quick, 0, field, 201.0).unwrap());
            assert_eq!(
                (value(m), m.native.values.container_slots()),
                (201.0, slots)
            );

            // Another layout takes a new record.
            assert!(!replace(m, Path::Quick, 1, field, 3.0).unwrap());
            assert!(replace(m, Path::Quick, 1, field, 4.0).unwrap());
            assert_eq!(value(m), 4.0);

            // A text in the temporary has a charge of its own.
            m.registers[0] = Some(Value::String("abc".into()));
            m.invocation.register_strings = 3;
            assert!(m.place_scalar(0, 1, 1, field).is_none());
            assert!(matches!(&m.registers[0], Some(Value::String(_))));
            assert!(!replace(m, Path::Quick, 1, field, 5.0).unwrap());
            assert_eq!((value(m), m.invocation.register_strings), (5.0, 0));
        });
    }
}

#[test]
fn a_place_of_another_kind_declines() {
    with_records(vec![None; 3], |m| {
        write(construct(m, Path::Quick, 2, 0).unwrap(), 1.0);
        for (owner, field) in [
            (None, PLACE_IN_VARIABLE),
            (None, AT),
            (Some(Value::Number(1.0)), PLACE_IN_VARIABLE),
            (Some(Value::Null), AT),
            (
                Some(Value::Cell(CellRef::new(Value::Number(2.0)))),
                PLACE_IN_VARIABLE,
            ),
            (
                Some(Value::Cell(CellRef::new(Value::Uninitialized))),
                PLACE_IN_VARIABLE,
            ),
            (Some(Value::Cell(CellRef::new(Value::Null))), AT),
        ] {
            m.registers[1] = owner;
            assert!(m.place_scalar(0, 0, 1, field).is_none());
        }
        // A record without managed fields, a wrong name and a register out of range.
        let Some(Value::RecordLayout(plain)) = m.constants.first() else {
            panic!()
        };
        let number = || Some(Value::Number(1.0));
        m.registers[1] = Some(
            m.native
                .values
                .new_struct(plain, &Value::Null, &[number(), number()], 0)
                .unwrap(),
        );
        m.retained_storage = None;
        write(construct(m, Path::Quick, 2, 0).unwrap(), 1.0);
        assert!(m.place_scalar(0, 0, 1, AT).is_none());
        assert!(m.place_scalar(0, 0, 1, 4 | 13 << 16).is_none());
        assert!(m.place_scalar(0, 0, 9, AT).is_none());
        assert!(m.place_scalar(9, 0, 1, AT).is_none());
        assert_eq!(held(m, 2), 1.0);
    });
}

#[test]
fn a_store_in_place_needs_the_room_of_both_records() {
    // Fill the program up to the limit, then replace the record of a variable.
    // The checked path holds both records for a moment.
    let run = |path, others: usize, room: Option<usize>| {
        let mut trace = Vec::new();
        with_records(vec![None; 1100], |m| {
            m.registers[1] = Some(Value::Cell(CellRef::new(Value::Null)));
            replace(m, path, 0, PLACE_IN_VARIABLE, 0.5).unwrap();
            for i in 2..others + 2 {
                write(construct(m, path, i, 0).unwrap(), i as f64);
            }
            if let Some(room) = room {
                *m.live_strings =
                    MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes() - room;
            }
            for i in 0..4 {
                let result = replace(m, path, 0, PLACE_IN_VARIABLE, i as f64);
                let failed = result.is_err();
                trace.push((
                    result.err(),
                    m.native.values.container_slots(),
                    m.native.gc_quiet(),
                    variable(m),
                ));
                if failed {
                    break;
                }
            }
        });
        trace
    };
    let charge = {
        let mut charge = 0;
        with_records(vec![None], |m| {
            construct(m, Path::Checked, 0, 0).unwrap();
            charge = m.native.retained_storage_bytes();
        });
        charge
    };
    for (others, room) in [
        (3, None),
        (1005, None),
        (1006, None),
        (1007, None),
        (1008, None),
        (1022, None),
        (1023, None),
        (3, Some(charge - 1)),
        (3, Some(charge)),
        (3, Some(charge + 1)),
        (3, Some(2 * charge)),
        (3, Some(MAX_STRING_STORAGE_BYTES / 4)),
        (3, Some(MAX_STRING_STORAGE_BYTES / 4 + charge)),
    ] {
        let quick = run(Path::Quick, others, room);
        assert_eq!(quick, run(Path::Checked, others, room), "{others} {room:?}");
        let is_full = others == 1023 || room.is_some_and(|room| room < charge);
        assert_eq!(quick[0].0.is_some(), is_full, "{others} {room:?}");
        assert_eq!(quick[0].3, if is_full { 0.5 } else { 0.0 });
    }
}

fn numbers(fields: &[f64]) -> Vec<Option<Value>> {
    fields.iter().map(|&n| Some(Value::Number(n))).collect()
}

/// Registers 4 to 6 hold the inputs of a STRUCT_NEW with the prototype of register 3.
const INPUTS: usize = 4 | 3 << 16;

fn instance(m: &mut Machine<'_>, place: Option<(usize, usize)>, x: f64) -> bool {
    // The checked construction moves the point of the next collection.
    m.native.collect_cycles_if_needed();
    m.registers[4] = m.registers[3].clone();
    m.registers[5] = Some(Value::Number(x));
    m.registers[6] = Some(Value::Number(-x));
    let is_placed = m.renew_record(0, 0, INPUTS, place);
    for i in 4..7 {
        m.registers[i] = None;
    }
    is_placed
}

#[test]
fn an_instance_gives_its_memory_to_the_next_one_of_its_class() {
    let read = |value: &Value| {
        let Value::Object(object) = value else {
            panic!()
        };
        let object = object.borrow();
        let number = |i| match object.properties.get(i).unwrap().value.into_owned() {
            Value::Number(n) => n,
            _ => panic!(),
        };
        (number(0), number(1))
    };
    with_records(vec![None; 8], |m| {
        let prototype = |m: &mut Machine<'_>| m.native.values.new_object(None, 0).unwrap();
        let (class, other) = (prototype(m), prototype(m));
        let Some(Value::RecordLayout(plain)) = m.constants.first() else {
            panic!()
        };
        let first = m
            .native
            .values
            .new_struct(plain, &class, &numbers(&[1.0, 2.0]), 0)
            .unwrap();
        let bytes = m.native.values.storage_bytes();
        let slots = m.native.values.container_slots();
        m.registers[3] = Some(class.clone());

        // In the destination itself.
        m.registers[0] = Some(first);
        let allocations = m.native.values.allocations;
        assert!(instance(m, None, 5.0));
        assert_eq!(read(m.registers[0].as_ref().unwrap()), (5.0, -5.0));
        assert_eq!(m.native.values.allocations, allocations + 1);

        // In a variable, also if the dead temporary holds the same instance.
        let held = m.registers[0].clone().unwrap();
        m.registers[1] = Some(Value::Cell(CellRef::new(held)));
        let place = Some((1, PLACE_IN_VARIABLE));
        let current = |m: &Machine<'_>| match &m.registers[1] {
            Some(Value::Cell(cell)) => cell.borrow().clone(),
            _ => panic!(),
        };
        assert!(instance(m, place, 6.0) && m.registers[0].is_none());
        assert_eq!(read(&current(m)), (6.0, -6.0));
        assert_eq!(
            (
                m.native.values.container_slots(),
                m.native.values.storage_bytes()
            ),
            (slots, bytes)
        );

        // Every other owner keeps it: a name, a weak reference and a borrow.
        m.registers[2] = Some(current(m));
        assert!(!instance(m, place, 7.0));
        let Some(Value::Object(object)) = m.registers[2].take() else {
            panic!()
        };
        let weak = Rc::downgrade(&object);
        drop(object);
        assert!(!instance(m, place, 7.0));
        drop(weak);
        assert!(instance(m, place, 7.0));

        // Another class, a wrong kind and an input in the destination decline.
        m.registers[3] = Some(other.clone());
        assert!(!instance(m, place, 8.0));
        m.registers[3] = Some(Value::Null);
        assert!(!instance(m, place, 8.0));
        m.registers[3] = Some(class.clone());
        assert!(!m.renew_record(0, 0, INPUTS, place));
        assert!(!m.renew_record(4, 0, INPUTS, place));
        assert!(!m.renew_record(0, 1, INPUTS, place));
        assert_eq!(read(&current(m)), (7.0, -7.0));

        // An instance with one more field is no plain record any more.
        let value = current(m);
        m.native
            .values
            .set_key(&value, "z", Value::Number(1.0), 0)
            .unwrap();
        drop(value);
        assert!(!instance(m, place, 9.0));
        assert_eq!(read(&current(m)), (7.0, -7.0));
    });
}

#[test]
fn an_instance_in_place_needs_the_room_of_both() {
    for (live, is_placed) in [(1000, true), (1006, true), (1007, false), (1023, false)] {
        with_records(vec![None; 1100], |m| {
            let class = m.native.values.new_object(None, 0).unwrap();
            let Some(Value::RecordLayout(plain)) = m.constants.first() else {
                panic!()
            };
            let first = m
                .native
                .values
                .new_struct(plain, &class, &numbers(&[1.0, 2.0]), 0)
                .unwrap();
            m.registers[3] = Some(class);
            m.registers[0] = Some(first);
            for i in 0..live - 2 {
                construct(m, Path::Checked, 10 + i, 0).unwrap();
            }
            assert_eq!(m.native.values.container_slots(), live);
            assert_eq!(instance(m, None, 2.0), is_placed, "{live}");
        });
    }
    // The storage limit, with a quarter of it kept for the checked path.
    for (room, is_placed) in [(1 << 20, false), ((1 << 20) + 4096, true)] {
        with_records(vec![None; 8], |m| {
            let class = m.native.values.new_object(None, 0).unwrap();
            let Some(Value::RecordLayout(plain)) = m.constants.first() else {
                panic!()
            };
            let first = m
                .native
                .values
                .new_struct(plain, &class, &numbers(&[1.0, 2.0]), 0)
                .unwrap();
            m.registers[3] = Some(class);
            m.registers[0] = Some(first);
            *m.live_strings = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes() - room;
            assert_eq!(instance(m, None, 2.0), is_placed, "{room}");
        });
    }
}

#[test]
fn a_record_from_the_frame_takes_the_same_memory() {
    with_records(vec![None; 8], |m| {
        m.registers[3] = Some(Value::Undefined);
        write(construct(m, Path::Quick, 0, 0).unwrap(), 1.0);
        let address = |m: &Machine<'_>| match &m.registers[1] {
            Some(Value::Cell(cell)) => match &*cell.borrow() {
                Value::Heap(record) => record.init_address(),
                _ => panic!(),
            },
            _ => panic!(),
        };
        let held_record = m.registers[0].take().unwrap();
        m.registers[1] = Some(Value::Cell(CellRef::new(held_record)));
        let first = address(m);
        let place = Some((1, PLACE_IN_VARIABLE));
        assert!(instance(m, place, 2.5));
        assert_eq!((address(m), variable(m)), (first, 2.5));

        // A second owner, another layout and a prototype decline.
        let Some(Value::Cell(cell)) = &m.registers[1] else {
            panic!()
        };
        let other = cell.borrow().clone();
        assert!(!instance(m, place, 3.0));
        drop(other);
        m.registers[4] = Some(Value::Undefined);
        m.registers[5] = Some(Value::Number(1.0));
        assert!(!m.renew_record(0, 1, 4 | 2 << 16, place));
        m.registers[3] = Some(Value::Null);
        assert!(!instance(m, place, 3.0));
        assert_eq!(variable(m), 2.5);

        // A field of another kind changes nothing.
        m.registers[4] = Some(Value::Undefined);
        m.registers[6] = Some(Value::Bool(true));
        assert!(!m.renew_record(0, 0, INPUTS, place));
        assert_eq!(variable(m), 2.5);
    });
}

#[test]
fn native_code_writes_the_fields_of_the_next_record_itself() {
    with_records(vec![None; 8], |m| {
        let class = m.native.values.new_object(None, 0).unwrap();
        let Some(Value::RecordLayout(plain)) = m.constants.first() else {
            panic!()
        };
        for prototype in [Value::Null, class] {
            let is_null = matches!(prototype, Value::Null);
            let first = m
                .native
                .values
                .new_struct(plain, &prototype, &numbers(&[1.0, 2.0]), 0)
                .unwrap();
            m.registers[3] = Some(prototype);
            let current = |m: &Machine<'_>| match &m.registers[1] {
                Some(Value::Cell(cell)) => cell.borrow().clone(),
                _ => panic!(),
            };
            let place = |m: &mut Machine<'_>, layout, prototype| {
                m.native.collect_cycles_if_needed();
                m.place_fields(0, layout, prototype, 1, PLACE_IN_VARIABLE)
            };
            // The dead temporary can hold the same record.
            m.registers[0] = Some(first.clone());
            m.registers[1] = Some(Value::Cell(CellRef::new(first)));
            let (slots, bytes) = (m.native.values.container_slots(), m.native.values.storage_bytes());
            let allocations = m.native.values.allocations;
            let address = place(m, 0, 3).unwrap();
            assert!(m.registers[0].is_none());
            write(address, 7.5);
            let open = 2 << 16 | crate::aot::RECORD_VIEW_OPEN;
            assert_eq!(m.cell_view(1, open), Some(address), "the same words as in a view");
            assert_eq!(m.cell_view(1, 2 << 16), None, "an ordinary object needs an open view");
            assert_eq!(place(m, 0, 3), Some(address));
            assert_eq!(m.native.values.allocations, allocations + if is_null { 0 } else { 2 });
            assert_eq!((m.native.values.container_slots(), m.native.values.storage_bytes()), (slots, bytes));

            // Another owner, a weak reference, layout, prototype and temporary decline.
            let other = current(m);
            assert_eq!(place(m, 0, 3), None);
            assert_eq!(m.cell_view(1, open), Some(address), "a reader can share the record");
            let Value::Object(object) = other else { panic!() };
            let weak = Rc::downgrade(&object);
            drop(object);
            assert_eq!(place(m, 0, 3), None);
            drop(weak);
            assert_eq!(place(m, 1, 3), None);
            m.registers[4] = Some(m.native.values.new_object(None, 0).unwrap());
            assert_eq!(place(m, 0, 4), None);
            m.registers[4] = Some(Value::Undefined);
            assert_eq!(place(m, 0, 4), None);
            m.registers[0] = Some(Value::Number(1.0));
            assert_eq!(place(m, 0, 3), None);
            m.registers[0] = None;
            assert_eq!(place(m, 0, 3), Some(address));

            // An object with one more field is no plain record any more.
            let value = current(m);
            m.native.values.set_key(&value, "z", Value::Number(1.0), 0).unwrap();
            drop(value);
            assert_eq!(place(m, 0, 3), None);
        }
        // No variable, and a variable without a record.
        m.registers[1] = Some(Value::Undefined);
        assert_eq!(m.cell_view(1, 2 << 16), None);
        m.registers[1] = Some(Value::Cell(CellRef::new(Value::Undefined)));
        assert_eq!(m.cell_view(1, 2 << 16), None);
        assert_eq!(m.place_fields(0, 0, 3, 1, PLACE_IN_VARIABLE), None);
        // A writer of the variable is active.
        let Some(Value::Cell(cell)) = m.registers[1].clone() else { panic!() };
        let _writer = cell.borrow_mut();
        assert_eq!(m.cell_view(1, 2 << 16), None);
    });
}

#[test]
fn a_record_without_a_prototype_also_gives_native_code_its_fields() {
    with_records(vec![None; 8], |m| {
        write(construct(m, Path::Quick, 0, 0).unwrap(), 1.0);
        let record = m.registers[0].take().unwrap();
        let Value::Heap(body) = &record else { panic!() };
        let first = body.init_address();
        m.registers[0] = Some(record.clone());
        m.registers[1] = Some(Value::Cell(CellRef::new(record)));
        m.registers[3] = Some(Value::Null);
        let place = |m: &mut Machine<'_>, layout, prototype| m.place_fields(0, layout, prototype, 1, PLACE_IN_VARIABLE);
        let used = |m: &Machine<'_>| (m.native.values.container_slots(), m.native.values.storage_bytes(), m.native.values.allocations);
        let before = used(m);
        // The dead temporary holds the same record.
        for value in [2.5, 3.5] {
            let address = place(m, 0, NO_PROTOTYPE).unwrap();
            assert_eq!(address, first);
            write(address, value);
            assert_eq!(variable(m), value);
            assert_eq!(m.cell_view(1, 2 << 16), Some(first));
        }
        assert_eq!(used(m), before);

        // Another owner, a layout and a prototype decline.
        let Some(Value::Cell(cell)) = &m.registers[1] else { panic!() };
        let other = cell.borrow().clone();
        assert_eq!(place(m, 0, NO_PROTOTYPE), None);
        drop(other);
        assert_eq!(place(m, 1, NO_PROTOTYPE), None);
        assert_eq!(place(m, 0, 3), None);
        // The interpreter needs the room of both records.
        *m.live_strings = MAX_STRING_STORAGE_BYTES;
        assert_eq!(place(m, 0, NO_PROTOTYPE), None);
        *m.live_strings = 0;
        assert_eq!(place(m, 0, NO_PROTOTYPE), Some(first));
        m.native.values.gc_requested.set(true);
        assert_eq!(place(m, 0, NO_PROTOTYPE), None);
        assert_eq!(variable(m), 3.5);
    });
}

#[test]
fn a_replacement_without_a_prototype_waits_for_a_requested_collection() {
    with_records(vec![None; 8], |m| {
        let Some(Value::RecordLayout(plain)) = m.constants.first() else {
            panic!()
        };
        let first = m.native.values.new_struct(plain, &Value::Null, &numbers(&[1.0, 2.0]), 0).unwrap();
        m.registers[1] = Some(Value::Cell(CellRef::new(first)));
        m.registers[3] = Some(Value::Null);
        m.native.collect_cycles_if_needed();
        assert!(m.place_fields(0, 0, 3, 1, PLACE_IN_VARIABLE).is_some());
        m.native.values.gc_requested.set(true);
        assert!(m.place_fields(0, 0, 3, 1, PLACE_IN_VARIABLE).is_none());
    });
}
