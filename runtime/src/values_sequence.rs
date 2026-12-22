// SilicTS dense sequence operations. Project license not selected.
use super::{
    array, array_index, number, unit_at, unit_value, Array, RefCell, Registry, Result, Value, MAX_ITEMS,
    VALUE_BYTES,
};
use crate::typed::panic;

// Search keeps the needle in its original numeric domain. Prepare one
// exact key for a homogeneous view/list, then compare storage bits in-loop.
#[derive(Clone, Copy, Debug)]
pub(crate) enum SearchKey {
    Bits(u64),
    Zero32,
    Zero64,
    NaN32,
    NaN64,
}

impl SearchKey {
    #[inline]
    pub(crate) fn matches(self, bits: u64) -> bool {
        match self {
            Self::Bits(key) => bits == key,
            Self::Zero32 => bits as u32 & 0x7fff_ffff == 0,
            Self::Zero64 => bits & 0x7fff_ffff_ffff_ffff == 0,
            Self::NaN32 => f32::from_bits(bits as u32).is_nan(),
            Self::NaN64 => f64::from_bits(bits).is_nan(),
        }
    }
}

pub(crate) fn search_key(kind: u8, needle: &Value, includes: bool) -> Option<SearchKey> {
    use crate::primitives;
    let kind = if kind == 0 { 10 } else { kind };
    if kind <= 8 {
        return primitives::search_integer_bits(kind, needle).map(SearchKey::Bits);
    }
    if kind > 10 || !matches!(needle, Value::Number(_) | Value::Primitive(..)) {
        return None;
    }
    if primitives::is_nan(needle) {
        return match (includes, kind) {
            (true, 9) => Some(SearchKey::NaN32),
            (true, 10) => Some(SearchKey::NaN64),
            _ => None,
        };
    }
    let bits = match needle {
        Value::Primitive(k, bits) if *k == kind => bits.0,
        Value::Number(n) if kind == 10 => n.to_bits(),
        _ => {
            // Floating conversion can round, even for an integer needle,
            // so compare once in the original domains before scanning.
            let key = primitives::convert(kind, needle).ok()?;
            if &Value::primitive(key) != needle {
                return None;
            }
            key.bits
        }
    };
    Some(match kind {
        9 if bits as u32 & 0x7fff_ffff == 0 => SearchKey::Zero32,
        10 if bits & 0x7fff_ffff_ffff_ffff == 0 => SearchKey::Zero64,
        _ => SearchKey::Bits(bits),
    })
}

// Half-open range. lastIndexOf scans it in reverse and treats explicit
// undefined as zero, whereas omitting the index starts at the last item.
pub(crate) fn search_range(
    len: usize,
    from: Option<&Value>,
    reverse: bool,
) -> Result<std::ops::Range<usize>> {
    let Some(from) = from else { return Ok(0..len) };
    if len == 0 { return Ok(0..0); }
    let index = match from {
        Value::Primitive(6, bits) => bits.0 as i32 as isize,
        // All supported arrays are much smaller than 2^53. Any rounding
        // of wider integers is outside the array in the same direction.
        Value::Primitive(k, bits) => bits.unpack(*k).float() as isize,
        // Saturating casts truncate, map NaN to zero and clamp infinities.
        _ => number(from)? as isize,
    };
    let position = if index < 0 {
        let back = index.unsigned_abs();
        if reverse && back > len { return Ok(0..0); }
        len.saturating_sub(back)
    } else {
        index as usize
    };
    Ok(if reverse { 0..len.min(position + 1) } else { position.min(len)..len })
}

// UVM40 shares the two forward selectors with
// UVM38. Keep the latter's Number return and behavior in the legacy path.
pub(crate) fn machine_search(op: usize, args: &[&Value]) -> Result<Value> {
    let reverse = op == 225;
    let includes = op == 13;
    let (target, needle, from) = match args {
        [target, needle, from] if matches!(op, 12 | 13 | 225) => (*target, *needle, Some(*from)),
        [target, needle] if reverse => (*target, *needle, None),
        _ => return Err("invalid array search operation".into()),
    };
    let range = search_range(len(target)?, from, reverse)?;
    let nan = includes && crate::primitives::is_nan(needle);
    let matches = |item: Option<&Value>| match item {
        None => includes && matches!(needle, Value::Undefined),
        Some(value) => value == needle || (nan && crate::primitives::is_nan(value)),
    };
    let found = match target {
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::List(list) => list.search(range, reverse, needle, includes),
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::PrimitiveList(list) => list.search(range, reverse, needle, includes),
        Value::Array(array) => {
            let array = array.borrow();
            let mut range = range;
            let test = |i: &usize| matches(array.items[*i].as_ref());
            if reverse { range.rfind(test) } else { range.find(test) }
        }
        #[cfg(feature = "threading")]
        Value::Frozen(array) if array.is_array() => {
            if !reverse && !nan {
                array.find(needle, range.start, includes)
            } else {
                let mut range = range;
                let test = |i: &usize| matches(array.present_item(*i).as_ref());
                if reverse { range.rfind(test) } else { range.find(test) }
            }
        }
        _ => return Err("array search requires an array".into()),
    };
    Ok(if includes {
        Value::Bool(found.is_some())
    } else {
        // Every array length is bounded by MAX_ITEMS; -1 is the only sentinel.
        Value::Primitive(6, crate::primitives::Bits(found.map_or(u32::MAX as u64, |i| i as u64)))
    })
}

pub(crate) fn len(target: &Value) -> Result<usize> {
    match target {
        Value::Array(array) => Ok(array.borrow().items.len()),
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::List(list) => Ok(list.len()),
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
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
            // A missing i32 position here is a negative at() offset.
            // Use the live length and keep i32::MIN in the unsigned domain.
            if n.kind == 6 {
                return Ok(len(target)?.checked_sub((n.bits as i32).unsigned_abs() as usize));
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
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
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
    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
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

/// The most that `sequence_set` adds for one value, whether it replaces an
/// element or appends one.
pub(crate) fn append_growth(value: &Value) -> usize {
    VALUE_BYTES + value.string_bytes()
}

/// Store into an existing element of a typed list. Returns None for another
/// receiver, an append and an invalid index.
#[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
pub(crate) fn overwrite_list_element(target: &Value, index: &Value, value: &Value) -> Option<Result<()>> {
    let len = match target {
        Value::List(list) => list.len(),
        Value::PrimitiveList(list) => list.len(),
        _ => return None,
    };
    let i = position(target, index, false).ok()?.filter(|&i| i < len)?;
    Some(match target {
        Value::List(list) => list.overwrite(i, value),
        Value::PrimitiveList(list) => list.overwrite(i, value),
        _ => unreachable!(),
    })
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
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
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
    fn a_list_element_is_replaced_without_a_storage_budget() {
        let mut r = Registry::default();
        let zero = p(6, 0);
        let list = r.operation(219, &[&zero, &p(6, 3)], 0).unwrap();
        let doubles = r.operation(212, &[&p(6, 2)], 0).unwrap();
        let before = r.storage_bytes();
        assert_eq!(overwrite_list_element(&list, &p(6, 2), &p(6, 9)), Some(Ok(())));
        assert_eq!(overwrite_list_element(&doubles, &p(6, 1), &N(0.5)), Some(Ok(())));
        assert_eq!(r.storage_bytes(), before);
        assert_eq!(read(&list, &p(6, 2), false).unwrap(), p(6, 9));
        assert_eq!(read(&doubles, &p(6, 1), false).unwrap(), N(0.5));
        // The checked store reports the same error for a value of another kind.
        for value in [N(1.), text("9"), Undefined] {
            let error = r.sequence_set(&list, &p(6, 0), &value, 0).unwrap_err();
            assert_eq!(overwrite_list_element(&list, &p(6, 0), &value), Some(Err(error)));
        }
        // Appends, invalid indices and other receivers take the checked store.
        for index in [p(6, 3), p(6, u64::from(-1i32 as u32)), N(0.5), text("x")] {
            assert_eq!(overwrite_list_element(&list, &index, &zero), None);
        }
        let array = r.new_array(vec![Some(N(1.))], 0).unwrap();
        assert_eq!(overwrite_list_element(&array, &p(6, 0), &N(2.)), None);
    }

    #[test]
    fn known_growth_covers_what_an_allocation_or_a_store_adds() {
        let mut r = Registry::default();
        let array = r.new_array(vec![Some(text("old"))], 0).unwrap();
        for value in [N(1.), text(""), text("a longer payload"), array.clone()] {
            for index in 0..2 {
                let before = r.storage_bytes();
                r.sequence_set(&array, &p(6, index), &value, 0).unwrap();
                assert!(r.storage_bytes() <= before + append_growth(&value));
            }
            let Value::Array(items) = &array else { unreachable!() };
            items.borrow_mut().items.truncate(1);
        }
        let payload = text("payload");
        let (zero, five) = (p(6, 0), p(6, 5));
        let null = Value::Null;
        let mut kept = Vec::new();
        for (op, args) in [(0, vec![&null]), (5, vec![]), (5, vec![&payload, &five]),
            (212, vec![]), (212, vec![&five]), (219, vec![&zero]), (219, vec![&zero, &five])]
        {
            let before = r.storage_bytes();
            kept.push(r.operation(op, &args, 0).unwrap());
            let grown = r.storage_bytes() - before;
            assert!(grown <= super::super::allocation_growth(op, &args).unwrap(), "operation {op}");
        }
        for (op, args) in [(1, vec![&array, &five]), (219, vec![&zero, &payload]), (212, vec![&null])] {
            assert_eq!(super::super::allocation_growth(op, &args), None);
        }
    }

    fn p(kind: u8, bits: u64) -> Value {
        Value::primitive(Primitive::new(kind, bits).unwrap())
    }

    fn index(value: Value) -> i32 {
        let Value::Primitive(6, bits) = value else { panic!("expected i32 search result") };
        bits.0 as i32
    }

    #[test]
    fn machine_search_numeric_values_never_wrap_or_round_the_needle() {
        let mut registry = Registry::default();
        let large = (1u64 << 53) + 1;
        for (kind, item, equal, different) in [
            (1, 44, N(44.0), p(6, 300)),
            (2, 255, p(8, u64::MAX), p(1, 255)),
            (3, 65535, N(65535.0), p(6, 65536)),
            (4, 0x8000, N(-32768.0), p(3, 0x8000)),
            (5, 0xffff_ffff, p(7, 0xffff_ffff), p(8, u64::MAX)),
            (6, 42, p(9, 42f32.to_bits() as u64), N(42.25)),
            (7, large, p(8, large), N(large as f64)),
            (7, u64::MAX, p(7, u64::MAX), N(u64::MAX as f64)),
            (8, 1 << 63, N(i64::MIN as f64), p(7, 1 << 63)),
            (9, 16_777_216f32.to_bits() as u64, N(16_777_216.0), p(6, 16_777_217)),
        ] {
            let element = p(kind, item);
            let dense = registry.operation(219, &[&p(kind, 0)], 0).unwrap();
            registry.operation(6, &[&dense, &element], 0).unwrap();
            let ordinary = registry.new_array(vec![Some(element)], 0).unwrap();
            for array in [dense, ordinary] {
                assert_eq!(index(machine_search(12, &[&array, &equal, &N(0.0)]).unwrap()), 0);
                assert_eq!(index(machine_search(225, &[&array, &different]).unwrap()), -1);
                assert_eq!(machine_search(13, &[&array, &different, &N(0.0)]).unwrap(), Value::Bool(false));
            }
        }
        let doubles = registry.operation(212, &[], 0).unwrap();
        registry.operation(6, &[&doubles, &N(large as f64)], 0).unwrap();
        assert_eq!(index(machine_search(225, &[&doubles, &p(7, large)]).unwrap()), -1);
        assert_eq!(index(machine_search(225, &[&doubles, &p(7, large - 1)]).unwrap()), 0);
    }

    #[test]
    fn machine_search_uses_same_value_zero_only_for_includes() {
        let mut registry = Registry::default();
        let single = registry.operation(219, &[&p(9, 0)], 0).unwrap();
        let nan = p(9, 0xffa0_0007);
        registry.operation(6, &[&single, &nan, &p(9, 0x8000_0000), &p(9, 0)], 0).unwrap();
        let double = registry.operation(212, &[], 0).unwrap();
        registry.operation(6, &[&double, &N(f64::NAN), &N(-0.0), &N(0.0)], 0).unwrap();
        let ordinary = registry.new_array(vec![Some(nan.clone()), Some(N(-0.0)), Some(p(1, 0))], 0).unwrap();
        let arrays = [single, double, ordinary.clone()];
        #[cfg(feature = "threading")]
        let arrays = arrays.into_iter().chain([Value::Frozen(crate::frozen::freeze(&ordinary).unwrap().unwrap())]);
        for array in arrays {
            for key in [&nan, &N(f64::NAN)] {
                assert_eq!(machine_search(13, &[&array, key, &N(0.0)]).unwrap(), Value::Bool(true));
                assert_eq!(index(machine_search(12, &[&array, key, &N(0.0)]).unwrap()), -1);
                assert_eq!(index(machine_search(225, &[&array, key]).unwrap()), -1);
            }
            assert_eq!(index(machine_search(12, &[&array, &N(0.0), &N(0.0)]).unwrap()), 1);
            assert_eq!(index(machine_search(225, &[&array, &N(-0.0)]).unwrap()), 2);
        }
    }

    #[test]
    fn machine_search_respects_reverse_bounds_holes_and_reference_identity() {
        let mut registry = Registry::default();
        let array = registry.new_array(vec![None, Some(N(3.0)), Some(Undefined), Some(N(3.0))], 0).unwrap();
        assert_eq!(index(machine_search(12, &[&array, &Undefined, &N(0.0)]).unwrap()), 2);
        assert_eq!(index(machine_search(225, &[&array, &Undefined, &N(1.0)]).unwrap()), -1);
        assert_eq!(index(machine_search(225, &[&array, &N(3.0)]).unwrap()), 3);
        for (from, first, last) in [
            (Undefined, 1, -1), (N(f64::NAN), 1, -1), (N(2.9), 3, 1),
            (p(6, u32::MAX as u64 - 1), 3, 1), (N(-4.9), 1, -1), (N(-5.0), 1, -1),
            (N(f64::INFINITY), -1, 3), (N(f64::NEG_INFINITY), 1, -1),
            (p(7, u64::MAX), -1, 3), (p(8, i64::MIN as u64), 1, -1),
        ] {
            assert_eq!(index(machine_search(12, &[&array, &N(3.0), &from]).unwrap()), first);
            assert_eq!(index(machine_search(225, &[&array, &N(3.0), &from]).unwrap()), last);
        }
        let item = registry.new_array(vec![], 0).unwrap();
        let holder = registry.new_array(vec![None, Some(item.clone())], 0).unwrap();
        assert_eq!(machine_search(13, &[&holder, &Undefined, &N(0.0)]).unwrap(), Value::Bool(true));
        assert_eq!(index(machine_search(225, &[&holder, &item]).unwrap()), 1);
        assert_eq!(index(machine_search(225, &[&holder, &array]).unwrap()), -1);
        assert_eq!(index(machine_search(225, &[&item, &Undefined]).unwrap()), -1);
        assert!(!super::super::valid_value_operation(225, 1));
        assert!(super::super::valid_value_operation(225, 2));
        assert!(super::super::valid_value_operation(225, 3));
        assert!(!super::super::valid_value_operation(225, 4));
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
    fn relative_i32_reads_follow_mixed_array_aliases_and_preserve_identity() {
        let mut registry = Registry::default();
        let item = registry.new_array(vec![], 0).unwrap();
        let list = registry
            .new_array(vec![Some(item.clone()), None, Some(Undefined), Some(N(4.0))], 0)
            .unwrap();
        let alias = list.clone();
        let at = |i: i32| read(&list, &p(6, i as u32 as u64), true).unwrap();
        assert_eq!(at(-4), item);
        assert_eq!(at(-1), N(4.0));
        for offset in [i32::MIN, -5, -3, -2, 4, i32::MAX] {
            assert_eq!(at(offset), Undefined);
        }
        let last = p(6, u32::MAX as u64);
        assert_eq!(read(&list, &last, false).unwrap_err(), panic::index(-1.0, 4));
        truncate(&alias, &N(1.0)).unwrap();
        assert_eq!(at(-1), item);
        assert_eq!(at(-2), Undefined);
        truncate(&alias, &N(0.0)).unwrap();
        assert_eq!(at(-1), Undefined);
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
