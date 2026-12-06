// SilicTS packed primitive storage regressions. Project license not selected.
use super::*;
fn n(n: usize) -> Value {
    Value::Number(n as f64)
}
fn primitive(kind: u8, bits: u64) -> Value {
    Value::Primitive(crate::primitives::Primitive::new(kind, bits).unwrap())
}
fn call(registry: &mut Registry, op: usize, values: &[Value]) -> Result<Value> {
    registry.operation(op, &values.iter().collect::<Vec<_>>(), 0)
}
fn packed(registry: &mut Registry, kind: usize, length: usize) -> Value {
    call(
        registry,
        31,
        &[n(kind), n(length), Value::Null, Value::Null],
    )
    .unwrap()
}
fn assert_primitive(value: Value, kind: u8, bits: u64) {
    assert!(
        matches!(value, Value::Primitive(value) if value.kind == kind && value.bits == bits),
        "{value:?}"
    );
}
#[test]
fn packed_primitive_indexing_preserves_every_kind_and_ieee_bits() {
    let mut registry = Registry::default();
    for (kind, bits) in [
        (1, 255),
        (2, 255),
        (3, 65535),
        (4, 65535),
        (5, u32::MAX as u64),
        (6, u32::MAX as u64),
        (7, u64::MAX),
        (8, 1u64 << 63),
        (9, 0x7fc12345),
        (10, 0x7ff8000000000123),
    ] {
        let data = packed(&mut registry, kind as usize, 2);
        call(
            &mut registry,
            8,
            &[data.clone(), n(0), primitive(kind, bits)],
        )
        .unwrap();
        assert_primitive(
            call(&mut registry, 7, &[data.clone(), n(0)]).unwrap(),
            kind,
            bits,
        );
        assert_primitive(element(&data, 0).unwrap(), kind, bits);
        assert_eq!(
            call(&mut registry, 4, &[data.clone()]).unwrap(),
            n(WIDTHS[kind as usize + 10] * 2)
        );
        assert_eq!(
            call(&mut registry, 7, &[data.clone(), n(2)]).unwrap(),
            Value::Null
        );
        call(&mut registry, 8, &[data.clone(), n(20), primitive(kind, 0)]).unwrap();
        assert_primitive(
            call(&mut registry, 7, &[data.clone(), n(0)]).unwrap(),
            kind,
            bits,
        );
        assert_eq!(
            call(&mut registry, 29, &[data.clone(), n(11)]).unwrap(),
            Value::Bool(false)
        );
        assert_eq!(
            call(&mut registry, 29, &[data, n(12)]).unwrap(),
            Value::Bool(true)
        );
    }
    let narrow = packed(&mut registry, 1, 1);
    assert!(call(&mut registry, 8, &[narrow.clone(), n(0), n(256)]).is_err());
    assert!(call(&mut registry, 8, &[narrow, n(0), Value::Number(1.5)]).is_err());
}
#[test]
fn packed_aliases_slices_overlap_fill_and_reverse_remain_exact() {
    let mut registry = Registry::default();
    let data = packed(&mut registry, 7, 4);
    for index in 0..4 {
        call(
            &mut registry,
            8,
            &[
                data.clone(),
                n(index),
                primitive(7, u64::MAX - index as u64),
            ],
        )
        .unwrap();
    }
    let alias = call(&mut registry, 10, &[data.clone(), n(0), n(3)]).unwrap();
    call(&mut registry, 12, &[data.clone(), alias, n(1)]).unwrap();
    assert_primitive(
        call(&mut registry, 7, &[data.clone(), n(3)]).unwrap(),
        7,
        u64::MAX - 2,
    );
    let copy = call(&mut registry, 9, &[data.clone(), n(1), n(4)]).unwrap();
    let bytes_before = bytes(&copy).unwrap().as_ref().to_vec();
    call(
        &mut registry,
        11,
        &[data.clone(), primitive(7, 42), n(0), n(4), Value::Null],
    )
    .unwrap();
    assert_eq!(bytes(&copy).unwrap().as_ref(), bytes_before);
    call(&mut registry, 14, &[copy.clone()]).unwrap();
    assert_primitive(
        call(&mut registry, 7, &[copy.clone(), n(0)]).unwrap(),
        7,
        u64::MAX - 2,
    );
    call(&mut registry, 13, &[copy.clone(), n(1), n(0), n(2)]).unwrap();
    assert_primitive(
        call(&mut registry, 7, &[copy.clone(), n(2)]).unwrap(),
        7,
        u64::MAX - 1,
    );
    assert_eq!(
        call(&mut registry, 28, &[copy, Value::String("|".into())])
            .unwrap()
            .display(),
        "18446744073709551613|18446744073709551613|18446744073709551614"
    );
}
#[test]
fn packed_different_width_alias_set_snapshots_original_bytes() {
    let mut registry = Registry::default();
    let backing = call(&mut registry, 0, &[n(16)]).unwrap();
    let source = call(&mut registry, 31, &[n(1), backing.clone(), n(0), n(3)]).unwrap();
    for index in 0..3 {
        call(&mut registry, 8, &[source.clone(), n(index), n(index + 1)]).unwrap();
    }
    let target = call(&mut registry, 31, &[n(3), backing, n(0), n(8)]).unwrap();
    call(&mut registry, 12, &[target.clone(), source, n(0)]).unwrap();
    for index in 0..3 {
        assert_primitive(
            call(&mut registry, 7, &[target.clone(), n(index)]).unwrap(),
            3,
            (index + 1) as u64,
        );
    }
    let huge = packed(&mut registry, 7, 1);
    call(
        &mut registry,
        8,
        &[huge.clone(), n(0), primitive(7, u64::MAX)],
    )
    .unwrap();
    assert!(call(&mut registry, 12, &[target, huge, n(0)]).is_err());
}
#[test]
fn packed_sources_accept_managed_arrays_without_float_staging() {
    let mut registry = Registry::default();
    let source = Value::Array(Rc::new(RefCell::new(crate::values::Array {
        items: vec![
            Some(primitive(7, u64::MAX)),
            Some(primitive(7, u64::MAX - 1)),
        ],
        ..Default::default()
    })));
    let data = call(
        &mut registry,
        31,
        &[n(7), source.clone(), Value::Null, Value::Null],
    )
    .unwrap();
    assert_primitive(
        call(&mut registry, 7, &[data.clone(), n(1)]).unwrap(),
        7,
        u64::MAX - 1,
    );
    call(&mut registry, 12, &[data.clone(), source.clone(), n(0)]).unwrap();
    assert!(call(&mut registry, 2, &[n(1), source, Value::Null, Value::Null]).is_err());
    let holes = Value::Array(Rc::new(RefCell::new(crate::values::Array {
        items: vec![None],
        ..Default::default()
    })));
    assert!(call(&mut registry, 31, &[n(7), holes, Value::Null, Value::Null]).is_err());
    let copy = call(&mut registry, 31, &[n(7), data, Value::Null, Value::Null]).unwrap();
    assert_primitive(call(&mut registry, 7, &[copy, n(0)]).unwrap(), 7, u64::MAX);
}
#[test]
fn primitive_byte_access_handles_exact_bits_endianness_and_bounds() {
    let mut registry = Registry::default();
    let backing = call(&mut registry, 0, &[n(10)]).unwrap();
    let data = call(&mut registry, 2, &[n(9), backing, n(0), n(10)]).unwrap();
    let bits = 0xfedcba9876543210u64;
    assert_eq!(
        call(
            &mut registry,
            33,
            &[
                data.clone(),
                n(7),
                n(1),
                primitive(7, bits),
                Value::Bool(false)
            ]
        )
        .unwrap(),
        Value::Undefined
    );
    assert_eq!(&bytes(&data).unwrap().as_ref()[1..9], &bits.to_be_bytes());
    assert_primitive(
        call(
            &mut registry,
            32,
            &[data.clone(), n(7), n(1), Value::Bool(false)],
        )
        .unwrap(),
        7,
        bits,
    );
    assert_primitive(
        call(
            &mut registry,
            32,
            &[data.clone(), n(7), n(1), Value::Bool(true)],
        )
        .unwrap(),
        7,
        bits.swap_bytes(),
    );
    assert!(call(
        &mut registry,
        32,
        &[data.clone(), n(7), n(3), Value::Bool(false)]
    )
    .is_err());
    assert!(call(&mut registry, 32, &[data, n(0), n(0), Value::Bool(false)]).is_err());
    let buffer = call(&mut registry, 17, &[n(8), Value::Null, Value::Null]).unwrap();
    assert_eq!(
        call(
            &mut registry,
            33,
            &[
                buffer.clone(),
                n(8),
                n(0),
                primitive(8, 1 << 63),
                Value::Bool(true)
            ]
        )
        .unwrap(),
        n(8)
    );
    assert_primitive(
        call(
            &mut registry,
            32,
            &[buffer.clone(), n(8), n(0), Value::Bool(true)],
        )
        .unwrap(),
        8,
        1 << 63,
    );
    assert!(call(
        &mut registry,
        32,
        &[buffer, n(8), Value::Number(0.5), Value::Bool(true)]
    )
    .is_err());
}
#[test]
fn packed_operations_are_versioned_and_legacy_constructor_cannot_forge_them() {
    use crate::tests::{function, instruction};
    for (operation, count) in [(31, 4), (32, 4), (33, 5)] {
        let mut code = (0..count)
            .map(|reg| instruction(0, reg, 0, 0))
            .collect::<Vec<_>>();
        code.push(instruction(54, count, operation, count << 16));
        code.push(instruction(16, count, 0, 0));
        let function = function(code, count + 1);
        assert!(crate::verify_function_full(&function, 1, 0, None, 25, 0, &[], &[]).is_ok());
        assert!(crate::verify_function_full(&function, 1, 0, None, 24, 0, &[], &[]).is_err());
    }
    let mut registry = Registry::default();
    for kind in 11..=20 {
        assert!(call(&mut registry, 2, &[n(kind), n(1), Value::Null, Value::Null]).is_err());
    }
    assert!(call(&mut registry, 31, &[n(11), n(1), Value::Null, Value::Null]).is_err());
    let backing = call(&mut registry, 0, &[n(17)]).unwrap();
    assert!(call(&mut registry, 31, &[n(7), backing.clone(), n(1), n(1)]).is_err());
    assert!(call(&mut registry, 31, &[n(7), backing, n(0), Value::Null]).is_err());
    assert!(registry.copy_bytes(&[0; 7], 17, 0).is_err());
}
