// SilicTS UVM38 dense sequence operations. Project license not selected.
use super::{
    array, array_index, number, unit_at, unit_value, Array, RefCell, Registry, Result, Value, MAX_ITEMS,
    VALUE_BYTES,
};
use crate::typed::panic;

pub(crate) fn len(target: &Value) -> Result<usize> {
    match target {
        Value::Array(array) => Ok(array.borrow().items.len()),
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::List(list) => Ok(list.len()),
        #[cfg(not(target_os = "espidf"))]
        Value::PrimitiveList(list) => Ok(list.len()),
        Value::String(text) => Ok(text.utf16_len()),
        #[cfg(feature = "threading")]
        Value::Frozen(frozen) => frozen
            .len()
            .ok_or_else(|| "sequence requires an array or string".into()),
        _ => Err("sequence requires an array or string".into()),
    }
}

// Bracket syntax accepts only numeric indices or canonical decimal keys.
// A wide integer rounded to f64 remains outside every supported sequence.
fn numeric(index: &Value) -> Result<f64> {
    match index {
        Value::Number(n) => Ok(*n),
        Value::Primitive(k, bits) => Ok(bits.unpack(*k).float()),
        Value::String(key) => array_index(key)
            .map(|n| n as f64)
            .ok_or_else(|| "expected a canonical sequence index".into()),
        _ => Err("expected a numeric sequence index".into()),
    }
}

#[cold]
fn bounds_error(index: &Value, length: usize) -> String {
    if let Value::Primitive(k, bits) = index {
        let n = bits.unpack(*k);
        if matches!(n.kind, 7 | 8) {
            return panic::wide_index(n, length);
        }
    }
    match numeric(index) {
        Ok(n) => panic::index(n, length),
        Err(error) => error,
    }
}

fn position(target: &Value, index: &Value, optional: bool) -> Result<Option<usize>> {
    if let Value::Primitive(k, bits) = index {
        let n = bits.unpack(*k);
        if n.kind <= 8 {
            let position = n.integer_index();
            if position.is_some() || !optional {
                return Ok(position);
            }
        }
    }
    let n = if optional {
        // Match Number(index) and Math.trunc in the legacy at() lowering.
        let raw = match index {
            Value::Primitive(k, bits) => bits.unpack(*k).float(),
            _ => number(index)?,
        };
        let offset = if raw.is_nan() { 0.0 } else { raw.trunc() };
        if offset < 0.0 {
            offset + len(target)? as f64
        } else {
            offset
        }
    } else {
        numeric(index)?
    };
    // Converting back rejects negative, fractional, infinite and NaN indices.
    // Positive string reads require only a single pass up to the selected unit.
    let i = n as usize;
    Ok((i as f64 == n).then_some(i))
}

pub(crate) fn read(target: &Value, index: &Value, optional: bool) -> Result<Value> {
    let position = position(target, index, optional)?;
    let item = match target {
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::List(list) => position.and_then(|i| list.get(i)),
        #[cfg(not(target_os = "espidf"))]
        Value::PrimitiveList(list) => position.and_then(|i| list.get(i)),
        Value::Array(array) => position.and_then(|i| {
            array
                .borrow()
                .items
                .get(i)
                .and_then(Option::as_ref)
                .cloned()
        }),
        Value::String(text) => position
            .and_then(|i| unit_at(text, i))
            .map(unit_value)
            .transpose()?,
        #[cfg(feature = "threading")]
        Value::Frozen(frozen) if frozen.is_array() => position.and_then(|i| frozen.present_item(i)),
        _ => return Err("sequence requires an array or string".into()),
    };
    if let Some(value) = item {
        return Ok(value);
    }
    if optional {
        Ok(Value::Undefined)
    } else {
        Err(bounds_error(index, len(target)?))
    }
}

pub(crate) fn truncate(target: &Value, requested: &Value) -> Result<Value> {
    #[cfg(feature = "threading")]
    if matches!(target, Value::Frozen(_)) {
        return Err(crate::frozen::READ_ONLY.into());
    }
    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    if let Value::List(list) = target {
        let n = requested.number()?;
        let size = n as usize;
        if size as f64 != n || size > list.len() {
            return Err(panic::length(n, list.len()));
        }
        list.truncate(size);
        return Ok(Value::Number(size as f64));
    }
    #[cfg(not(target_os = "espidf"))]
    if let Value::PrimitiveList(list) = target {
        let n = requested.number()?;
        let size = n as usize;
        if size as f64 != n || size > list.len() {
            return Err(panic::length(n, list.len()));
        }
        list.truncate(size);
        return Ok(Value::Number(size as f64));
    }
    let array = array(target)?;
    let n = requested.number()?;
    let size = n as usize;
    let mut array = array.borrow_mut();
    if size as f64 != n || size > array.items.len() {
        return Err(panic::length(n, array.items.len()));
    }
    // Shrinking only releases payloads. Existing upper bounds stay conservative.
    array.items.truncate(size);
    Ok(Value::Number(size as f64))
}

impl Registry {
    pub(crate) fn sequence_set(
        &mut self,
        target: &Value,
        index: &Value,
        value: &Value,
        other: usize,
    ) -> Result<()> {
        #[cfg(feature = "threading")]
        if matches!(target, Value::Frozen(_)) {
            return Err(crate::frozen::READ_ONLY.into());
        }
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        if let Value::List(list) = target {
            let i = position(target, index, false)?
                .filter(|&i| i <= list.len())
                .ok_or_else(|| bounds_error(index, list.len()))?;
            return list.store(i, value, self, other);
        }
        #[cfg(not(target_os = "espidf"))]
        if let Value::PrimitiveList(list) = target {
            let i = position(target, index, false)?
                .filter(|&i| i <= list.len())
                .ok_or_else(|| bounds_error(index, list.len()))?;
            return list.store(i, value, self, other);
        }
        let array = array(target)?;
        let current = array.borrow().items.len();
        let i = position(target, index, false)?
            .filter(|&i| i <= current)
            .ok_or_else(|| bounds_error(index, current))?;
        self.store_array_index(array, i, value, other)
    }

    // Shared with legacy property writes, which can still create holes.
    // Drop the borrow before check_growth, since it can scan this array.
    pub(super) fn store_array_index(
        &self,
        array: &RefCell<Array>,
        index: usize,
        value: &Value,
        other: usize,
    ) -> Result<()> {
        if index >= MAX_ITEMS {
            return Err("ordinary array exceeds 65536 elements".into());
        }
        let (old, old_bytes) = {
            let array = array.borrow();
            let previous = array.items.get(index).and_then(Option::as_ref);
            (array.items.len(), previous.map_or(0, Value::string_bytes))
        };
        self.check_growth(
            (index + 1).saturating_sub(old) * VALUE_BYTES
                + value.string_bytes().saturating_sub(old_bytes),
            other,
        )?;
        let mut array = array.borrow_mut();
        if index == old {
            array.items.push(Some(value.clone()));
        } else {
            if index > old {
                array.items.resize(index + 1, None);
            }
            array.items[index] = Some(value.clone());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::primitives::Primitive;
    use crate::MAX_STRING_STORAGE_BYTES;
    use Value::{Number as N, Undefined};

    fn text(s: &str) -> Value {
        Value::String(s.into())
    }

    #[test]
    fn bracket_reads_trap_while_at_uses_relative_integer_indices() {
        let mut registry = Registry::default();
        let list = registry
            .new_array(vec![Some(N(12.0)), Some(Undefined), None, Some(N(34.0))], 0)
            .unwrap();
        let last = Value::primitive(Primitive::new(1, 3).unwrap());
        for index in [N(3.0), text("3"), last] {
            assert_eq!(read(&list, &index, false).unwrap().number().unwrap(), 34.0);
        }
        let wide = Value::primitive(Primitive::new(7, u64::MAX).unwrap());
        assert_eq!(
            read(&list, &wide, false).unwrap_err(),
            "panic: index 18446744073709551615 outside sequence of length 4"
        );
        let last = Value::primitive(Primitive::new(6, u32::MAX as u64).unwrap());
        assert_eq!(read(&list, &last, true).unwrap().number().unwrap(), 34.0);
        assert!(matches!(read(&list, &N(1.0), false), Ok(Undefined)));
        assert!(matches!(read(&list, &N(2.0), true), Ok(Undefined)));
        for index in [
            -1.0,
            0.5,
            2.0,
            4.0,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
        ] {
            assert_eq!(
                read(&list, &N(index), false).unwrap_err(),
                panic::index(index, 4)
            );
        }
        for index in [N(-0.0), N(-4.0), N(-0.9), N(f64::NAN), Undefined] {
            assert_eq!(read(&list, &index, true).unwrap().number().unwrap(), 12.0);
        }
        for index in [-1.8, 3.8] {
            assert_eq!(
                read(&list, &N(index), true).unwrap().number().unwrap(),
                34.0
            );
        }
        for index in [-5.0, 4.0, f64::INFINITY, f64::NEG_INFINITY] {
            assert!(matches!(read(&list, &N(index), true), Ok(Undefined)));
        }
        for key in ["", "+1", "01", "-0", " 1", "1.0", "4294967295"] {
            assert!(read(&list, &text(key), false).is_err());
        }
        assert!(read(&N(1.0), &N(f64::INFINITY), true).is_err());
    }

    #[test]
    fn string_indices_are_utf16_offsets_without_lone_surrogates() {
        let s = text("a\u{1f680}\u{e9}");
        assert_eq!(len(&s).unwrap(), 4);
        for (index, optional) in [(3.0, false), (-1.0, true)] {
            assert!(matches!(read(&s, &N(index), optional), Ok(Value::String(v)) if v == "\u{e9}"));
        }
        assert_eq!(
            read(&s, &N(1.0), false).unwrap_err(),
            super::super::UNPAIRED_SURROGATE
        );
        assert_eq!(read(&s, &N(4.0), false).unwrap_err(), panic::index(4.0, 4));
        assert!(matches!(read(&s, &N(4.0), true), Ok(Undefined)));
    }

    #[test]
    fn set_can_append_or_replace_without_holes_and_length_can_only_shrink() {
        let mut registry = Registry::default();
        let list = registry.new_array(vec![], 0).unwrap();
        registry.sequence_set(&list, &N(0.0), &N(1.0), 0).unwrap();
        registry
            .sequence_set(&list, &text("0"), &N(2.0), 0)
            .unwrap();
        assert_eq!(read(&list, &N(0.0), false).unwrap().number().unwrap(), 2.0);
        for invalid in [2.0, -1.0, 0.1, f64::INFINITY, f64::NAN] {
            assert_eq!(
                registry
                    .sequence_set(&list, &N(invalid), &N(42.0), 0)
                    .unwrap_err(),
                panic::index(invalid, 1)
            );
            assert_eq!(
                truncate(&list, &N(invalid)).unwrap_err(),
                panic::length(invalid, 1)
            );
        }
        assert_eq!(truncate(&list, &N(1.0)).unwrap().number().unwrap(), 1.0);
        assert_eq!(truncate(&list, &N(0.0)).unwrap().number().unwrap(), 0.0);
        // Legacy helper writes continue to support sparse array initialization.
        registry.set_key(&list, "2", N(3.0), 0).unwrap();
        assert_eq!(len(&list).unwrap(), 3);
        assert!(read(&list, &N(0.0), false).is_err());
    }

    #[test]
    fn sequence_writes_check_exact_quota_before_mutation() {
        let mut registry = Registry::default();
        let list = registry.new_array(vec![Some(text("ab"))], 0).unwrap();
        let full = MAX_STRING_STORAGE_BYTES - registry.storage_bytes();
        registry
            .sequence_set(&list, &N(0.0), &text("cd"), full)
            .unwrap();
        assert!(registry
            .sequence_set(&list, &N(0.0), &text("xyz"), full)
            .is_err());
        assert!(registry
            .sequence_set(&list, &N(1.0), &Undefined, full)
            .is_err());
        assert_eq!(len(&list).unwrap(), 1);
        assert!(matches!(read(&list, &N(0.0), false), Ok(Value::String(v)) if v == "cd"));
        registry
            .sequence_set(&list, &N(1.0), &Undefined, full - VALUE_BYTES)
            .unwrap();
        assert!(registry.gc_requested.get());
        assert_eq!(
            registry.storage_bytes(),
            MAX_STRING_STORAGE_BYTES - full + VALUE_BYTES
        );
    }

    #[cfg(feature = "threading")]
    #[test]
    fn frozen_reads_preserve_presence_and_reject_mutation() {
        let mut registry = Registry::default();
        let list = registry
            .new_array(vec![None, Some(Undefined), Some(N(6.0))], 0)
            .unwrap();
        let frozen = Value::Frozen(crate::frozen::freeze(&list).unwrap().unwrap());
        assert_eq!(len(&frozen).unwrap(), 3);
        assert_eq!(
            read(&frozen, &N(0.0), false).unwrap_err(),
            panic::index(0.0, 3)
        );
        assert!(matches!(read(&frozen, &N(1.0), false), Ok(Undefined)));
        assert_eq!(
            read(&frozen, &N(-1.0), true).unwrap().number().unwrap(),
            6.0
        );
        assert_eq!(
            registry
                .sequence_set(&frozen, &N(0.0), &Undefined, 0)
                .unwrap_err(),
            crate::frozen::READ_ONLY
        );
        assert_eq!(
            truncate(&frozen, &N(0.0)).unwrap_err(),
            crate::frozen::READ_ONLY
        );
    }
}
