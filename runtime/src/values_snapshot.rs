// SilicTS bounded type-preserving SSR prop snapshots. Project license not selected.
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
// Retain the escaped string/key and punctuation charges for JSON-compatible
// data. Additional scalar cases have explicit token costs; no value is converted.
fn scalar_bytes(value: &Value) -> usize {
    match value {
        Value::Undefined => 9,
        Value::Null => 4,
        Value::Bool(value) => {
            if *value {
                4
            } else {
                5
            }
        }
        Value::Number(number) if *number == 0.0 && number.is_sign_negative() => 2,
        Value::Primitive(number)
            if number.kind >= 9 && number.float() == 0.0 && number.float().is_sign_negative() =>
        {
            2
        }
        Value::Number(_) | Value::Primitive(_) => value.display().len(),
        Value::String(text) => encoded_string_bytes(text),
        _ => unreachable!(),
    }
}
fn plain_object(object: &Object) -> Result<()> {
    if object.prototype.is_some()
        || !matches!(object.constructor, None | Some(Value::Undefined))
        || !object.private.is_empty()
    {
        return Err("SSR props require plain records without class or custom prototypes".into());
    }
    #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
    if object
        .symbols
        .as_ref()
        .is_some_and(|properties| !properties.is_empty())
    {
        return Err("SSR props do not support symbol properties".into());
    }
    Ok(())
}
fn plain_array(array: &Array) -> Result<()> {
    #[cfg(any(
        not(target_os = "espidf"),
        feature = "regexp",
        feature = "iterator-protocols"
    ))]
    if array.named_properties.is_some() {
        return Err("SSR props do not support named array properties".into());
    }
    let _ = array;
    Ok(())
}

#[derive(Default)]
struct Preflight {
    bytes: usize,
    values: usize,
    limit: Option<&'static str>,
    path: Vec<usize>,
}
impl Preflight {
    fn visit(&mut self, value: &Value, depth: usize) -> Result<()> {
        // Continue after a request limit to retain fatal unsupported-value/cycle
        // precedence. Hard traversal limits still bound hostile input.
        if depth > 32 {
            return Err("SSR snapshot nesting exceeds 32 levels".into());
        }
        if self.limit.is_none() {
            self.values += 1;
            if depth > MAX_DEPTH {
                self.limit = Some("SSR props: snapshot nesting limit exceeded");
            } else if self.values > MAX_VALUES {
                self.limit = Some("SSR props: snapshot value limit exceeded");
            }
        }
        match value {
            Value::Undefined
            | Value::Null
            | Value::Bool(_)
            | Value::Number(_)
            | Value::Primitive(_)
            | Value::String(_) => self.bytes += scalar_bytes(value),
            Value::Object(reference) => {
                let id = Rc::as_ptr(reference) as usize;
                if self.path.contains(&id) {
                    return Err("SSR snapshot cannot copy a cyclic value".into());
                }
                self.path.push(id);
                self.bytes += 2;
                let object = reference.borrow();
                plain_object(&object)?;
                for (index, property) in object.properties.iter().enumerate() {
                    if property.accessor
                        || !matches!(property.getter, Value::Undefined)
                        || !matches!(property.setter, Value::Undefined)
                    {
                        return Err("SSR props do not support accessors".into());
                    }
                    self.bytes += usize::from(index != 0) + encoded_string_bytes(property.key) + 1;
                    self.visit(&property.value, depth + 1)?;
                }
                self.path.pop();
            }
            Value::Array(reference) => {
                let id = Rc::as_ptr(reference) as usize;
                if self.path.contains(&id) {
                    return Err("SSR snapshot cannot copy a cyclic value".into());
                }
                self.path.push(id);
                self.bytes += 2;
                let array = reference.borrow();
                plain_array(&array)?;
                for (index, value) in array.items.iter().enumerate() {
                    self.bytes += usize::from(index != 0);
                    // Holes remain holes, but count as an undefined slot.
                    self.visit(value.as_ref().unwrap_or(&Value::Undefined), depth + 1)?;
                }
                self.path.pop();
            }
            _ => {
                return Err("SSR props support only plain records, arrays, and scalar data".into())
            }
        }
        if self.bytes > MAX_STRING_BYTES {
            return Err("SSR snapshot data cost exceeds 65536 bytes".into());
        }
        Ok(())
    }
}

fn copy(registry: &mut Registry, source: &Value, other: usize) -> Result<Value> {
    Ok(match source {
        Value::Undefined
        | Value::Null
        | Value::Bool(_)
        | Value::String(_)
        | Value::Number(_)
        | Value::Primitive(_) => source.clone(),
        Value::Object(reference) => {
            let output = registry.new_object(None, other)?;
            let source = reference.borrow();
            let target = object(&output)?;
            // Both accepted constructor markers contain no references.
            target.borrow_mut().constructor = source.constructor.clone();
            for property in source.properties.iter() {
                let value = copy(registry, &property.value, other)?;
                let descriptor = Property {
                    key: property.key.into(),
                    value,
                    getter: Value::Undefined,
                    setter: Value::Undefined,
                    accessor: false,
                    writable: property.writable,
                    enumerable: property.enumerable,
                    configurable: property.configurable,
                };
                registry.put(target, descriptor, other)?;
            }
            output
        }
        Value::Array(reference) => {
            let output = registry.new_array(Vec::new(), other)?;
            for item in &reference.borrow().items {
                let value = item
                    .as_ref()
                    .map(|item| copy(registry, item, other))
                    .transpose()?;
                registry.check_growth(
                    VALUE_BYTES + value.as_ref().map_or(0, Value::string_bytes),
                    other,
                )?;
                let Value::Array(array) = &output else {
                    unreachable!()
                };
                array.borrow_mut().items.push(value);
            }
            output
        }
        _ => return Err("invalid preflighted snapshot value".into()),
    })
}

impl Registry {
    pub(crate) fn snapshot(&mut self, value: &Value, other: usize) -> Result<Value> {
        let mut preflight = Preflight::default();
        preflight.visit(value, 0)?;
        if preflight.bytes > MAX_BYTES {
            return Ok(error("SSR props: snapshot input length limit exceeded"));
        }
        if let Some(message) = preflight.limit {
            return Ok(error(message));
        }
        // All limits pass before destination allocation. No callbacks, getters,
        // native producer polling, serialization or deserialization occur.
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
    fn message(value: Value) -> String {
        let Value::Error(error) = value else {
            panic!("expected request limit Error")
        };
        error.message.clone()
    }
    #[test]
    fn ssr_snapshot_isolates_data_preserving_undefined_holes_and_null_prototype() {
        let mut registry = Registry::default();
        let input = JsonParser::new(
            r#"{"z":"😀漢字\n\"\\","2":2,"1":1,"__proto__":{"a":1},"nested":[true,null,"text"]}"#,
        )
        .parse(&mut registry, 0)
        .unwrap();
        registry
            .set(&input, "present".into(), Value::Undefined, 0)
            .unwrap();
        object(&input).unwrap().borrow_mut().constructor = Some(Value::Undefined);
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
        let first = get(&copy, "0").unwrap();
        let second = get(&copy, "1").unwrap();
        assert_ne!(
            first, second,
            "request snapshots retain the existing independent-copy alias policy"
        );
        assert_ne!(first, input);
        assert!(object(&first).unwrap().borrow().prototype.is_none());
        assert!(!object(&first).unwrap().borrow().has_implicit_prototype());
        registry
            .set(&input, "z".into(), text("mutated"), 0)
            .unwrap();
        assert_ne!(get(&first, "z").unwrap(), text("mutated"));
        let Value::Array(array) = &copy else {
            panic!("array")
        };
        assert!(array.borrow().items[2].is_none());
        assert_eq!(array.borrow().items[3], Some(Value::Undefined));
        assert!(keys(&first).unwrap().contains(&"present".into()));
        assert_eq!(get(&first, "present").unwrap(), Value::Undefined);
        assert_eq!(
            get(&get(&first, "__proto__").unwrap(), "a").unwrap(),
            number(1.)
        );
        let source_order: Vec<_> = object(&input)
            .unwrap()
            .borrow()
            .properties
            .iter()
            .map(|p| p.key.to_owned())
            .collect();
        let copy_order: Vec<_> = object(&first)
            .unwrap()
            .borrow()
            .properties
            .iter()
            .map(|p| p.key.to_owned())
            .collect();
        assert_eq!(copy_order, source_order);
        assert!(registry.json_storage_bound.get().is_none());
    }
    #[test]
    fn ssr_snapshot_preserves_numeric_types_bits_and_scalar_values() {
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
            match (copy, value) {
                (Value::Number(a), Value::Number(b)) => assert_eq!(a.to_bits(), b.to_bits()),
                (Value::Primitive(a), Value::Primitive(b)) => {
                    assert_eq!(a.kind, b.kind);
                    assert_eq!(a.bits, b.bits);
                }
                _ => panic!("snapshot changed numeric kind"),
            }
        }
        assert_eq!(
            registry.snapshot(&Value::Undefined, 0).unwrap(),
            Value::Undefined
        );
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
        assert!(registry
            .snapshot(&no_getter, 0)
            .unwrap_err()
            .contains("accessors"));
    }
    #[test]
    fn ssr_snapshot_preserves_exact_bits_across_primitive_kinds() {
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
                let copied = registry.snapshot(&source, 0).unwrap();
                let Value::Primitive(copied) = copied else {
                    panic!("numeric kind changed")
                };
                assert_eq!(copied.kind, kind);
                assert_eq!(copied.bits, raw, "kind={kind}");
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
        // No accessor is invoked, even when its backing value looks scalar.
        let mut descriptor = Property::data("getter".into(), Value::Undefined);
        descriptor.accessor = true;
        descriptor.getter = number(1.);
        registry
            .put(object(&getter).unwrap(), descriptor, 0)
            .unwrap();
        assert!(registry
            .snapshot(&getter, 0)
            .unwrap_err()
            .contains("accessors"));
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

    #[test]
    fn ssr_snapshot_preserves_data_descriptors_and_rejects_unsupported_metadata() {
        let mut registry = Registry::default();
        let source = registry.new_object(None, 0).unwrap();
        let mut hidden = Property::data("hidden".into(), Value::Undefined);
        hidden.enumerable = false;
        hidden.writable = false;
        hidden.configurable = false;
        registry.put(object(&source).unwrap(), hidden, 0).unwrap();
        let copied = registry.snapshot(&source, 0).unwrap();
        let object = object(&copied).unwrap().borrow();
        assert!(object.has_implicit_prototype());
        let hidden = object.properties.get(0).unwrap();
        assert_eq!(*hidden.value, Value::Undefined);
        assert!(!hidden.accessor);
        assert!(!hidden.writable);
        assert!(!hidden.enumerable);
        assert!(!hidden.configurable);
        drop(object);

        let proto = registry.new_object(None, 0).unwrap();
        let custom = registry
            .new_object(Some(super::object(&proto).unwrap().clone()), 0)
            .unwrap();
        assert!(registry
            .snapshot(&custom, 0)
            .unwrap_err()
            .contains("prototypes"));
        let marked = registry.new_object(None, 0).unwrap();
        super::object(&marked).unwrap().borrow_mut().constructor = Some(number(1.));
        assert!(registry
            .snapshot(&marked, 0)
            .unwrap_err()
            .contains("prototypes"));
        let private = registry.new_object(None, 0).unwrap();
        registry.operation(30, &[&private, &proto, &number(3.)], 0).unwrap();
        assert!(registry
            .snapshot(&private, 0)
            .unwrap_err()
            .contains("prototypes"));
        let symbols = registry.new_object(None, 0).unwrap();
        registry.operation(2, &[&symbols, &Value::Symbol(1), &number(1.)], 0).unwrap();
        assert!(registry
            .snapshot(&symbols, 0)
            .unwrap_err()
            .contains("symbol"));
        let array = registry.new_array(Vec::new(), 0).unwrap();
        registry.set(&array, "named".into(), number(1.), 0).unwrap();
        assert!(registry
            .snapshot(&array, 0)
            .unwrap_err()
            .contains("named array"));
        assert!(registry.snapshot(&Value::Date(Rc::new(0.)), 0).is_err());
        assert!(registry.snapshot(&Value::Symbol(1), 0).is_err());

        // Invalid values remain fatal even when a preceding field exceeded a
        // recoverable request bound, and no destination has been allocated.
        let mixed = registry.new_array(vec![Some(number(0.)); 256], 0).unwrap();
        registry.operation(6, &[&mixed, &Value::Date(Rc::new(0.))], 0).unwrap();
        let allocations = registry.allocations;
        assert!(registry.snapshot(&mixed, 0).is_err());
        assert_eq!(registry.allocations, allocations);
    }

    #[test]
    fn ssr_snapshot_import_requires_version_two() {
        use crate::{native, Reader};
        for version in [1u16, 2] {
            let name = b"silicts.ssr.snapshot";
            let mut bytes = 1u16.to_le_bytes().to_vec();
            bytes.extend_from_slice(&(name.len() as u32).to_le_bytes());
            bytes.extend_from_slice(name);
            bytes.extend_from_slice(&version.to_le_bytes());
            let mut cursor = std::io::Cursor::new(bytes.clone());
            let mut reader = Reader {
                source: &mut cursor,
                position: 0,
                limit: bytes.len(),
                boundary_error: "truncated test",
                indexed_pixels: false,
                fixed_image: false,
                checksum: 0,
            };
            let result = native::read_imports(&mut reader, &[], &[]);
            if version == 1 {
                assert!(
                    result.is_err(),
                    "old normalization semantics must not load as v2"
                );
            } else {
                let imports = result.unwrap();
                assert_eq!(imports, vec![native::Import::SsrSnapshot]);
                assert_eq!(imports[0].version(), 2);
            }
        }
    }
}
