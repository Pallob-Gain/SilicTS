use crate::object_shapes::PropertyValue;
// SilicTS bounded in-memory SSR prop snapshots. Project license not selected.
use super::*;

const MAX_BYTES: usize = 16 * 1024;
const MAX_VALUES: usize = 256;
const MAX_DEPTH: usize = 8;

fn error(message: &str) -> Value {
    Value::Error(Rc::new(super::super::ErrorValue {
        name: "Error",
        message: message.into(),
        errors: None,
    }))
}
fn encoded_string_bytes(text: &str) -> usize {
    2 + text
        .bytes()
        .map(|byte| match byte {
            b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 8 | 12 => 2,
            0..=31 => 6,
            _ => 1,
        })
        .sum::<usize>()
}
fn numeric_text(value: &Value) -> Option<String> {
    match value {
        Value::Number(value) if value.is_finite() => Some(Value::Number(*value).display()),
        Value::Primitive(value) if value.kind <= 8 || value.float().is_finite() => {
            Some(value.display())
        }
        _ => None,
    }
}
fn indices(object: &Object) -> Vec<usize> {
    let mut indices: Vec<_> = object
        .properties
        .iter()
        .enumerate()
        .filter_map(|(index, property)| property.enumerable.then_some(index))
        .collect();
    indices.sort_by(|&a, &b| {
        match (
            array_index(object.properties.get(a).unwrap().key),
            array_index(object.properties.get(b).unwrap().key),
        ) {
            (Some(a), Some(b)) => a.cmp(&b),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            _ => std::cmp::Ordering::Equal,
        }
    });
    indices
}
fn data<'a>(property: &PropertyRef<'a>) -> Result<PropertyValue<'a>> {
    if property.accessor {
        if matches!(property.getter, Value::Undefined) {
            Ok(PropertyValue::Borrowed(&Value::Undefined))
        } else {
            Err("accessor read requires its getter invocation".into())
        }
    } else {
        Ok(property.value.clone())
    }
}
fn omitted(value: &Value) -> bool {
    #[cfg(any(not(target_os="espidf"),feature="iterator-protocols"))]
    if matches!(value,Value::Symbol(_)){return true;}
    matches!(value, Value::Undefined | Value::Callable(_))
}

#[derive(Default)]
struct Preflight {
    bytes: usize,
    values: usize,
    limit: Option<&'static str>,
    path: Vec<usize>,
}
impl Preflight {
    fn visit(&mut self, value: &Value, depth: usize) -> Result<bool> {
        // Keep global serialization failures fatal, before request-limit errors,
        // just as stringify followed by the former SDK preflight did.
        if depth > 32 {
            return Err("JSON nesting exceeds 32 levels".into());
        }
        if omitted(&value) {
            return Ok(false);
        }
        if self.limit.is_none() {
            self.values += 1;
            if depth > MAX_DEPTH {
                self.limit = Some("SSR props: JSON nesting limit exceeded");
            } else if self.values > MAX_VALUES {
                self.limit = Some("SSR props: JSON value limit exceeded");
            }
        }
        match value {
            Value::Null => self.bytes += 4,
            Value::Bool(value) => self.bytes += if *value { 4 } else { 5 },
            Value::Number(_) | Value::Primitive(_) => {
                self.bytes += numeric_text(value).map_or(4, |text| text.len())
            }
            Value::String(text) => self.bytes += encoded_string_bytes(text),
            Value::Object(reference) => {
                let id = Rc::as_ptr(reference) as usize;
                if self.path.contains(&id) {
                    return Err("JSON cannot serialize a cyclic value".into());
                }
                self.path.push(id);
                self.bytes += 2;
                let object = reference.borrow();
                let mut first = true;
                for index in indices(&object) {
                    let property = object.properties.get(index).unwrap();
                    let value = data(&property)?;
                    if omitted(&value) {
                        continue;
                    }
                    self.bytes += usize::from(!first) + encoded_string_bytes(property.key) + 1;
                    first = false;
                    self.visit(&value, depth + 1)?;
                }
                self.path.pop();
            }
            Value::Array(reference) => {
                let id = Rc::as_ptr(reference) as usize;
                if self.path.contains(&id) {
                    return Err("JSON cannot serialize a cyclic value".into());
                }
                self.path.push(id);
                self.bytes += 2;
                for (index, value) in reference.borrow().items.iter().enumerate() {
                    self.bytes += usize::from(index != 0);
                    let value = value
                        .as_ref()
                        .filter(|value| !omitted(value))
                        .unwrap_or(&Value::Null);
                    self.visit(&value, depth + 1)?;
                }
                self.path.pop();
            }
            _ => return Err("JSON supports ordinary objects, arrays, and primitive values".into()),
        }
        if self.bytes > MAX_STRING_BYTES {
            return Err("JSON result exceeds 65536 bytes".into());
        }
        Ok(true)
    }
}

fn copy(registry: &mut Registry, source: &Value, other: usize) -> Result<Value> {
    Ok(match source {
        Value::Null | Value::Bool(_) | Value::String(_) => source.clone(),
        Value::Number(number) => {
            if number.is_finite() {
                Value::Number(if *number == 0.0 { 0.0 } else { *number })
            } else {
                Value::Null
            }
        }
        Value::Primitive(number) => {
            let value = number.float();
            if !value.is_finite() {
                Value::Null
            } else if number.kind == 9 && value != 0.0 {
                // f32's shortest decimal is parsed as a JS number by the old
                // roundtrip; widening the binary f32 would change that value.
                Value::Number(
                    number
                        .display()
                        .parse::<f64>()
                        .map_err(|_| "invalid normalized JSON number")?,
                )
            } else {
                Value::Number(if value == 0.0 { 0.0 } else { value })
            }
        }
        Value::Object(reference) => {
            let output = registry.new_object(None, other)?;
            let source = reference.borrow();
            for index in indices(&source) {
                let property = source.properties.get(index).unwrap();
                let value = data(&property)?;
                if omitted(&value) {
                    continue;
                }
                let value = copy(registry, &value, other)?;
                registry.put(
                    object(&output)?,
                    Property::data(property.key.into(), value),
                    other,
                )?;
            }
            output
        }
        Value::Array(reference) => {
            let output = registry.new_array(Vec::new(), other)?;
            for item in &reference.borrow().items {
                let source = item
                    .as_ref()
                    .filter(|value| !omitted(value))
                    .unwrap_or(&Value::Null);
                let value = copy(registry, source, other)?;
                registry.check_growth(VALUE_BYTES + value.string_bytes(), other)?;
                let Value::Array(array) = &output else {
                    unreachable!()
                };
                array.borrow_mut().items.push(Some(value));
            }
            output
        }
        _ => return Err("invalid preflighted snapshot value".into()),
    })
}

impl Registry {
    pub(crate) fn snapshot(&mut self, value: &Value, other: usize) -> Result<Value> {
        let mut preflight = Preflight::default();
        if !preflight.visit(value, 0)? {
            return Ok(error("SSR props must be plain JSON data"));
        }
        if preflight.bytes > MAX_BYTES {
            return Ok(error("SSR props: JSON input length limit exceeded"));
        }
        if let Some(message) = preflight.limit {
            return Ok(error(message));
        }
        // All limits pass before creating destination containers. Borrowed source
        // data cannot run callbacks, and the copy never polls native producers.
        if matches!(value, Value::Object(_) | Value::Array(_)) {
            self.with_storage_scope(|registry| copy(registry, value, other))
        } else {
            copy(self, value, other)
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn number(value: f64) -> Value {
        Value::Number(value)
    }
    fn text(value: &str) -> Value {
        Value::String(value.into())
    }
    fn serialized(registry: &mut Registry, value: &Value) -> Value {
        registry.operation(128, &[value], 0).unwrap()
    }
    fn roundtrip(registry: &mut Registry, value: &Value) -> Value {
        let encoded = serialized(registry, value);
        registry.operation(129, &[&encoded], 0).unwrap()
    }
    fn message(value: Value) -> String {
        let Value::Error(error) = value else {
            panic!("expected request limit Error")
        };
        error.message.clone()
    }
    #[test]
    fn ssr_snapshot_normalizes_like_json_without_aliases_or_prototypes() {
        let mut registry = Registry::default();
        let input = JsonParser::new(
            r#"{"z":"😀漢字\n\"\\","2":2,"1":1,"__proto__":{"a":1},"nested":[true,null,"text"]}"#,
        )
        .parse(&mut registry, 0)
        .unwrap();
        registry
            .set(&input, "omitted".into(), Value::Undefined, 0)
            .unwrap();
        let proto = registry.new_object(None, 0).unwrap();
        registry
            .set(&proto, "inherited".into(), number(7.), 0)
            .unwrap();
        registry.operation(22, &[&input, &proto], 0).unwrap();
        let repeated = registry
            .new_array(
                vec![
                    Some(input.clone()),
                    Some(input.clone()),
                    None,
                    Some(Value::Undefined),
                ],
                0,
            )
            .unwrap();
        let copy = registry.snapshot(&repeated, 0).unwrap();
        let expected = roundtrip(&mut registry, &repeated);
        assert_eq!(
            serialized(&mut registry, &copy),
            serialized(&mut registry, &expected)
        );
        let first = get(&copy, "0").unwrap();
        let second = get(&copy, "1").unwrap();
        assert_ne!(
            first, second,
            "JSON duplicates shared subobjects, rather than preserving aliases"
        );
        assert_ne!(first, input);
        assert!(object(&first).unwrap().borrow().prototype.is_none());
        registry
            .set(&input, "z".into(), text("mutated"), 0)
            .unwrap();
        assert_ne!(get(&first, "z").unwrap(), text("mutated"));
        assert_eq!(get(&copy, "2").unwrap(), Value::Null);
        assert_eq!(
            keys(&first).unwrap(),
            ["1", "2", "z", "__proto__", "nested"]
        );
        assert!(registry.json_storage_bound.get().is_none());
    }
    #[test]
    fn ssr_snapshot_preserves_json_numeric_conversion_and_undefined_rules() {
        let mut registry = Registry::default();
        for value in [
            number(-0.),
            number(0.),
            number(f64::NAN),
            number(f64::INFINITY),
            number(f64::NEG_INFINITY),
            number(f64::MAX),
            Value::Primitive(
                super::super::super::primitives::Primitive::new(9, u64::from(0.1f32.to_bits()))
                    .unwrap(),
            ),
            Value::Primitive(super::super::super::primitives::Primitive::new(7, u64::MAX).unwrap()),
            Value::Primitive(
                super::super::super::primitives::Primitive::new(8, i64::MIN as u64).unwrap(),
            ),
        ] {
            let copy = registry.snapshot(&value, 0).unwrap();
            let expected = roundtrip(&mut registry, &value);
            assert_eq!(copy, expected);
            if let (Value::Number(a), Value::Number(b)) = (copy, expected) {
                assert_eq!(a.to_bits(), b.to_bits());
            }
        }
        assert!(message(registry.snapshot(&Value::Undefined, 0).unwrap()).contains("plain JSON"));
        let no_getter = registry.new_object(None, 0).unwrap();
        registry
            .operation(
                20,
                &[
                    &no_getter,
                    &text("invisible"),
                    &Value::Undefined,
                    &Value::Undefined,
                ],
                0,
            )
            .unwrap();
        let copy = registry.snapshot(&no_getter, 0).unwrap();
        assert_eq!(keys(&copy).unwrap().len(), 0);
    }
    #[test]
    fn ssr_snapshot_numeric_bits_match_legacy_roundtrip_across_primitive_kinds() {
        let mut registry = Registry::default();
        let mut bits = 0x83d24769a0b1c5e7u64;
        for kind in 1..=10 {
            for _ in 0..256 {
                bits = bits.wrapping_mul(6364136223846793005).wrapping_add(1);
                let width = super::super::super::primitives::width(kind).unwrap();
                let raw = bits & (u64::MAX >> (64 - width));
                let source = Value::Primitive(
                    super::super::super::primitives::Primitive::new(kind, raw).unwrap(),
                );
                let expected = roundtrip(&mut registry, &source);
                let copied = registry.snapshot(&source, 0).unwrap();
                match (copied, expected) {
                    (Value::Number(a), Value::Number(b)) => {
                        assert_eq!(a.to_bits(), b.to_bits(), "kind={kind} bits={raw}")
                    }
                    (a, b) => assert_eq!(a, b),
                }
            }
        }
    }

    #[test]
    fn ssr_snapshot_limits_precede_destination_allocation_and_keep_global_failures_fatal() {
        let mut registry = Registry::default();
        let array = registry.new_array(vec![Some(number(0.)); 255], 0).unwrap();
        assert!(matches!(
            registry.snapshot(&array, 0).unwrap(),
            Value::Array(_)
        ));
        registry.operation(6, &[&array, &number(0.)], 0).unwrap();
        let allocations = registry.allocations;
        assert!(message(registry.snapshot(&array, 0).unwrap()).contains("value limit"));
        assert_eq!(registry.allocations, allocations);
        let mut nested = number(0.);
        for _ in 0..8 {
            nested = registry.new_array(vec![Some(nested)], 0).unwrap();
        }
        assert!(matches!(
            registry.snapshot(&nested, 0).unwrap(),
            Value::Array(_)
        ));
        nested = registry.new_array(vec![Some(nested)], 0).unwrap();
        assert!(message(registry.snapshot(&nested, 0).unwrap()).contains("nesting limit"));
        let unicode = format!("{}ab", "😀".repeat(4095));
        assert_eq!(
            registry.snapshot(&text(&unicode), 0).unwrap(),
            text(&unicode)
        );
        assert!(
            message(registry.snapshot(&text(&(unicode + "c")), 0).unwrap())
                .contains("length limit")
        );
        let escaped = "\u{0001}".repeat((MAX_BYTES - 2) / 6);
        assert!(matches!(
            registry.snapshot(&text(&escaped), 0).unwrap(),
            Value::String(_)
        ));
        assert!(message(
            registry
                .snapshot(&text(&(escaped + "\u{0001}")), 0)
                .unwrap()
        )
        .contains("length limit"));
        assert!(registry
            .snapshot(&text(&"x".repeat(MAX_STRING_BYTES)), 0)
            .unwrap_err()
            .contains("65536"));
        let cycle = registry.new_object(None, 0).unwrap();
        registry
            .set(&cycle, "self".into(), cycle.clone(), 0)
            .unwrap();
        assert!(registry.snapshot(&cycle, 0).unwrap_err().contains("cyclic"));
        let getter = registry.new_object(None, 0).unwrap();
        // Descriptors store callables in real programs; any non-undefined getter
        // must retain the existing serialization trap without invoking it.
        let mut descriptor = Property::data("getter".into(), Value::Undefined);
        descriptor.accessor = true;
        descriptor.getter = number(1.);
        registry
            .put(object(&getter).unwrap(), descriptor, 0)
            .unwrap();
        assert!(registry
            .snapshot(&getter, 0)
            .unwrap_err()
            .contains("getter invocation"));
        assert!(registry
            .snapshot(&Value::Buffer(Rc::from([1u8, 2])), 0)
            .is_err());
        assert!(registry.json_storage_bound.get().is_none());
    }
    #[test]
    fn ssr_snapshot_combined_quota_and_scope_cleanup_remain_exact() {
        let mut registry = Registry::default();
        let source = JsonParser::new(r#"{"child":{"text":"bounded"},"array":[1,2,3]}"#)
            .parse(&mut registry, 0)
            .unwrap();
        let expected = registry.snapshot(&source, 0).unwrap();
        let both = registry.storage_bytes();
        drop(expected);
        let before = registry.storage_bytes();
        let exact = MAX_STRING_STORAGE_BYTES - both;
        let copy = registry.snapshot(&source, exact).unwrap();
        assert_eq!(registry.storage_bytes(), both);
        drop(copy);
        assert!(registry
            .snapshot(&source, exact + 1)
            .unwrap_err()
            .contains("4 MiB"));
        assert_eq!(registry.storage_bytes(), before);
        assert!(registry.json_storage_bound.get().is_none());
        registry
            .with_storage_scope(|registry| {
                registry.with_storage_scope(|registry| {
                    registry.set(&source, "growth".into(), text("new"), 0)
                })
            })
            .unwrap();
        assert_eq!(get(&source, "growth").unwrap(), text("new"));
        assert!(registry.json_storage_bound.get().is_none());
    }
}
