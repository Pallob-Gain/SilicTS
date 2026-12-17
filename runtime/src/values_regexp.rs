// SilicTS precompiled regular-expression operations. No project license selected.
use super::*;
use crate::regexp::{Instance, GLOBAL, STICKY};

impl Registry {
    pub(crate) fn regexp_operation(
        &mut self,
        op: usize,
        args: &[&Value],
        other: usize,
        mut checkpoint: impl FnMut() -> Result<()>,
    ) -> Result<Value> {
        if !matches!((op, args.len()), (192, 1) | (193..=196, 2)) {
            return Err("invalid RegExp operation".into());
        }
        if op == 192 {
            let Value::RegExpProgram(program) = args[0] else {
                return Err("RegExp requires a compiled pattern".into());
            };
            self.room(
                std::mem::size_of::<Instance>() + program.storage_bytes(),
                other,
            )?;
            let instance = Rc::new(RefCell::new(Instance::new(program.clone())));
            self.regexps.push(Rc::downgrade(&instance));
            self.allocations = self.allocations.saturating_add(1);
            return Ok(Value::RegExp(instance));
        }
        let Value::RegExp(instance) = args[0] else {
            return Err("operation requires a RegExp".into());
        };
        if op == 195 {
            return regexp_get(instance, &key_ref(args[1])?);
        }
        if op == 196 {
            if regexp_scalar(args[1]) {
                self.check_growth(
                    args[1]
                        .string_bytes()
                        .saturating_sub(instance.borrow().last_index.string_bytes()),
                    other,
                )?;
                instance.borrow_mut().last_index = args[1].clone();
                return Ok(args[1].clone());
            }
            return Err(
                "RegExp.lastIndex supports scalar values; object conversion is not implemented"
                    .into(),
            );
        }
        // ToString is explicit and callback-free for the supported primitive set.
        if !regexp_scalar(args[1]) {
            return Err(
                "RegExp input requires a scalar value; object conversion is not implemented".into(),
            );
        }
        let owned;
        let input = if let Value::String(input) = args[1] {
            input.as_str()
        } else {
            owned = args[1].display();
            &owned
        };
        let (program, last_index) = {
            let value = instance.borrow();
            (
                value.program.clone(),
                super::scalar_number(&value.last_index)?,
            )
        };
        let stateful = program.flags & (GLOBAL | STICKY) != 0;
        let start = if stateful && !last_index.is_nan() && last_index > 0.0 {
            last_index.floor().min(9007199254740991.0) as usize
        } else {
            0
        };
        self.check_growth(program.scratch_bytes(input, op == 194), other)?;
        checkpoint()?;
        let found = program.find(
            input,
            start,
            program.flags & STICKY != 0,
            op == 194,
            &mut checkpoint,
        )?;
        if stateful {
            instance.borrow_mut().last_index =
                Value::Number(found.as_ref().map_or(0, |value| value.end) as f64);
        }
        if op == 193 {
            return Ok(Value::Bool(found.is_some()));
        }
        let Some(found) = found else {
            return Ok(Value::Null);
        };
        // Resolve UTF-16 boundaries once, then copy UTF-8 slices directly.
        // This avoids per-capture UTF-16 vectors and charges all retained result
        // bytes before allocating capture/input strings.
        let ranges = std::iter::once(Some((found.start, found.end)))
            .chain(found.captures.iter().copied())
            .map(|range| {
                range
                    .map(|(start, end)| utf16_byte_range(input, start, end))
                    .transpose()
            })
            .collect::<Result<Vec<_>>>()?;
        let capture_bytes = ranges
            .iter()
            .flatten()
            .map(|(start, end)| end - start)
            .sum::<usize>();
        let result_bytes = std::mem::size_of::<Array>()
            + ranges.len() * VALUE_BYTES
            + capture_bytes
            + OBJECT_BYTES
            + 9 * VALUE_BYTES
            + "index".len()
            + "input".len()
            + "groups".len()
            + input.len();
        self.check_growth(result_bytes, other)?;
        let original = match args[1] {
            Value::String(_) => args[1].clone(),
            _ => Value::String(input.into()),
        };
        let items = ranges
            .into_iter()
            .map(|range| {
                Some(match range {
                    Some((0, end)) if end == input.len() => original.clone(),
                    Some((start, end)) => Value::String(input[start..end].into()),
                    None => Value::Undefined,
                })
            })
            .collect();
        self.with_storage_scope(|registry| {
            let array = registry.new_array(items, other)?;
            registry.set(
                &array,
                "index".into(),
                // UTF-16 offsets fit in i32 under the managed string limit.
                Value::from(found.start as i32),
                other,
            )?;
            registry.set(&array, "input".into(), original, other)?;
            registry.set(&array, "groups".into(), Value::Undefined, other)?;
            Ok(array)
        })
    }
}
pub(super) fn regexp_scalar(value: &Value) -> bool {
    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
    if matches!(value, Value::BigInt(_)) {
        return true;
    }
    matches!(
        value,
        Value::Undefined
            | Value::Null
            | Value::Number(_)
            | Value::Primitive(..)
            | Value::Bool(_)
            | Value::String(_)
    )
}
pub(super) fn regexp_get(instance: &Rc<RefCell<Instance>>, key: &str) -> Result<Value> {
    let instance = instance.borrow();
    let program = &instance.program;
    Ok(match key {
        "lastIndex" => instance.last_index.clone(),
        "source" => Value::String(program.source.as_ref().into()),
        "flags" => Value::String(
            [(1, 'g'), (2, 'i'), (4, 'm'), (8, 's'), (16, 'y')]
                .iter()
                .filter(|(bit, _)| program.flags & bit != 0)
                .map(|(_, flag)| flag)
                .collect::<String>()
                .into(),
        ),
        "global" => Value::Bool(program.flags & 1 != 0),
        "ignoreCase" => Value::Bool(program.flags & 2 != 0),
        "multiline" => Value::Bool(program.flags & 4 != 0),
        "dotAll" => Value::Bool(program.flags & 8 != 0),
        "sticky" => Value::Bool(program.flags & 16 != 0),
        "unicode" | "unicodeSets" | "hasIndices" => Value::Bool(false),
        _ => Value::Undefined,
    })
}

// Match offsets are UTF-16 code units, while managed strings are valid UTF-8.
// A supported match must begin/end on Unicode scalar boundaries; isolated
// surrogate results retain the runtime's explicit unsupported-string policy.
fn utf16_byte_range(input: &str, start: usize, end: usize) -> Result<(usize, usize)> {
    if start > end {
        return Err("invalid RegExp capture range".into());
    }
    if input.is_ascii() {
        return if end <= input.len() {
            Ok((start, end))
        } else {
            Err("RegExp capture exceeds input".into())
        };
    }
    unicode_range(input, start, end).ok_or_else(|| {
        "RegExp capture splits a UTF-16 surrogate pair or exceeds input".into()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn empty_program() -> Value {
        let mut bytes = b"RXP1".to_vec();
        bytes.extend_from_slice(&[0, 0, 0, 0, 1, 0, 0, 0, 0, 0]);
        bytes.extend_from_slice(&[0; 8]);
        Value::RegExpProgram(crate::regexp::ProgramRef::local(crate::regexp::Program::decode(&bytes).unwrap()))
    }
    #[test]
    fn regexp_mutable_storage_is_owned_once_and_released_with_last_alias() {
        let mut registry = Registry::default();
        let value = registry
            .regexp_operation(192, &[&empty_program()], 0, || Ok(()))
            .unwrap();
        let before = registry.storage_bytes();
        assert!(before > 0);
        assert_eq!(value.string_bytes(), 0);
        let alias = value.clone();
        assert_eq!(registry.storage_bytes(), before);
        registry
            .regexp_operation(196, &[&value, &Value::String("x".repeat(1000).into())], 0, || {
                Ok(())
            })
            .unwrap();
        assert_eq!(registry.storage_bytes(), before + 1000);
        assert!(registry
            .regexp_operation(
                196,
                &[&value, &Value::String("y".repeat(1001).into())],
                MAX_STRING_STORAGE_BYTES - before - 1000,
                || Ok(())
            )
            .is_err());
        assert_eq!(registry.storage_bytes(), before + 1000);
        drop(value);
        assert_eq!(registry.storage_bytes(), before + 1000);
        drop(alias);
        assert_eq!(registry.storage_bytes(), 0);
    }
    #[test]
    fn regexp_exec_checks_result_budget_and_retains_named_metadata() {
        let mut registry = Registry::default();
        let program = empty_program();
        let value = registry
            .regexp_operation(192, &[&program], 0, || Ok(()))
            .unwrap();
        let before = registry.storage_bytes();
        let allocations = registry.allocations;
        let Value::RegExpProgram(program) = &program else {
            unreachable!()
        };
        let input = Value::String("a".repeat(2048).into());
        let remaining = program.scratch_bytes(&"a".repeat(2048), true) + 100;
        assert!(registry
            .regexp_operation(
                194,
                &[&value, &input],
                MAX_STRING_STORAGE_BYTES - before - remaining,
                || Ok(())
            )
            .is_err());
        assert_eq!(registry.allocations, allocations);
        assert_eq!(registry.storage_bytes(), before);
        let source = Value::String("abc".into());
        let result = registry
            .regexp_operation(194, &[&value, &source], 0, || Ok(()))
            .unwrap();
        assert_eq!(get(&result, "index").unwrap(), Value::from(0i32));
        let retained = get(&result, "input").unwrap();
        assert_eq!(retained, Value::String("abc".into()));
        assert_eq!(
            string(&retained).unwrap().as_ptr(),
            string(&source).unwrap().as_ptr()
        );
        assert_eq!(keys(&result).unwrap(), ["0", "index", "input", "groups"]);
        assert!(has(&result, "groups").unwrap());
        assert!(registry.storage_bytes() > before);
        drop(result);
        drop(value);
        assert_eq!(registry.storage_bytes(), 0);
    }
    #[test]
    fn regexp_capture_slices_preserve_utf16_offsets_without_temporary_vectors() {
        assert_eq!(utf16_byte_range("a😀bc", 1, 3).unwrap(), (1, 5));
        assert_eq!(utf16_byte_range("a😀bc", 3, 5).unwrap(), (5, 7));
        assert_eq!(utf16_byte_range("a😀bc", 5, 5).unwrap(), (7, 7));
        assert!(utf16_byte_range("a😀bc", 1, 2).is_err());
        assert!(utf16_byte_range("a😀bc", 2, 3).is_err());
    }
}
