// SilicTS RegExp string-method owner bridge. Project license not selected.
use super::*;
use crate::{
    regexp::{GLOBAL, STICKY},
    regexp_strings::{self, Range, RangeResult, PLAN_ARGUMENTS},
};
use std::borrow::Cow;

impl Registry {
    pub(crate) fn regexp_string_operation(
        &mut self,
        op: usize,
        args: &[&Value],
        other: usize,
        mut checkpoint: impl FnMut() -> Result<()>,
    ) -> Result<Value> {
        if !matches!(
            (op, args.len()),
            (200 | 201 | 204 | 205 | 206, 2) | (202 | 203, 3) | (207, 1)
        ) {
            return Err("invalid RegExp string operation".into());
        }
        checkpoint()?;
        let available = MAX_STRING_STORAGE_BYTES
            .checked_sub(other.saturating_add(self.storage_bytes()))
            .ok_or("managed value storage exceeds 4 MiB")?;
        if op >= 205 {
            return self.regexp_plan_operation(op, args, other, available, &mut checkpoint);
        }
        let Value::RegExp(instance) = args[0] else {
            return Err("string operation requires a compiled RegExp".into());
        };
        let input = regexp_string(args[1])?;
        let input_temporary = if matches!(input, Cow::Owned(_)) {
            input.len()
        } else {
            0
        };
        let available = available
            .checked_sub(input_temporary)
            .ok_or("managed value storage exceeds 4 MiB")?;
        let other = other.saturating_add(input_temporary);
        let program = instance.borrow().program.clone();
        if op == 200 && program.flags & GLOBAL == 0 {
            return self.regexp_operation(194, args, other, checkpoint);
        }
        if op == 201 {
            self.check_growth(program.scratch_bytes(&input, false), other)?;
            let found = program.find(&input, 0, program.flags & STICKY != 0, false, checkpoint)?;
            return Ok(Value::from(found.map_or(-1, |found| found.start as i32)));
        }
        if op == 200 || op == 203 {
            let ranges = if op == 200 {
                instance.borrow_mut().last_index = Value::Number(0.0);
                regexp_strings::global_matches(&program, &input, available, &mut checkpoint)?
            } else {
                let limit = split_limit(args[2])?;
                regexp_strings::split(&program, &input, limit as usize, available, &mut checkpoint)?
            };
            if op == 200 && ranges.ranges.is_empty() {
                return Ok(Value::Null);
            }
            return self.regexp_range_array(&input, ranges, other, &mut checkpoint);
        }
        let replacement = if op == 202 {
            Some(regexp_string(args[2])?)
        } else {
            None
        };
        let replacement_temporary = replacement.as_ref().map_or(0, |text| {
            if matches!(text, Cow::Owned(_)) {
                text.len()
            } else {
                0
            }
        });
        let available = available
            .checked_sub(replacement_temporary)
            .ok_or("managed value storage exceeds 4 MiB")?;
        let start = if program.flags & GLOBAL != 0 {
            0
        } else {
            regexp_start(&instance.borrow().last_index)?
        };
        if program.flags & GLOBAL != 0 {
            instance.borrow_mut().last_index = Value::Number(0.0);
        }
        let (text, plan, last_index) = regexp_strings::replacement(
            &program,
            &input,
            start,
            replacement.as_deref(),
            available,
            &mut checkpoint,
        )?;
        if let Some(last_index) = last_index {
            instance.borrow_mut().last_index = Value::Number(last_index as f64);
        }
        if let Some(plan) = plan {
            self.room(plan.storage_bytes(), other)?;
            let plan = Rc::new(RefCell::new(plan));
            self.regexp_plans.push(Rc::downgrade(&plan));
            self.allocations = self.allocations.saturating_add(1);
            Ok(Value::RegExpReplacePlan(plan))
        } else {
            Ok(Value::String(text.into()))
        }
    }
    fn regexp_range_array(
        &mut self,
        input: &str,
        result: RangeResult,
        other: usize,
        checkpoint: &mut impl FnMut() -> Result<()>,
    ) -> Result<Value> {
        let RangeResult {
            ranges,
            mut remaining,
        } = result;
        let mut until_check = 1;
        let bytes = std::mem::size_of::<Array>()
            + ranges.len() * VALUE_BYTES
            + ranges
                .iter()
                .filter_map(|range| regexp_strings::range_text(input, *range))
                .map(str::len)
                .sum::<usize>();
        self.check_growth(
            bytes + ranges.capacity() * std::mem::size_of::<Range>(),
            other,
        )?;
        let mut items = Vec::with_capacity(ranges.len());
        for (index, range) in ranges.into_iter().enumerate() {
            if index % 64 == 0 {
                checkpoint()?;
            }
            let value = match regexp_strings::range_text(input, range) {
                Some(text) => {
                    crate::regexp::charge_work(
                        &mut remaining,
                        &mut until_check,
                        text.len() + 1,
                        checkpoint,
                    )?;
                    Value::String(text.into())
                }
                None => Value::Undefined,
            };
            items.push(Some(value));
        }
        self.new_array(items, other)
    }
    fn regexp_plan_operation(
        &mut self,
        op: usize,
        args: &[&Value],
        other: usize,
        available: usize,
        checkpoint: &mut impl FnMut() -> Result<()>,
    ) -> Result<Value> {
        let Value::RegExpReplacePlan(plan) = args[0] else {
            return Err("operation requires an owner-local RegExp replacement plan".into());
        };
        if op == 205 {
            let count = number(args[1])?;
            if count.fract() != 0.0 || !(0.0..=PLAN_ARGUMENTS as f64).contains(&count) {
                return Err("invalid RegExp callback argument limit".into());
            }
            let borrowed = plan.borrow();
            if borrowed.finished {
                return Err("RegExp replacement plan is closed".into());
            }
            let Some(_) = borrowed.current() else {
                return Ok(Value::Null);
            };
            let count = (count as usize).min(borrowed.captures + 3);
            let mut bytes = std::mem::size_of::<Array>() + count * VALUE_BYTES;
            for index in 0..count.min(borrowed.captures + 1) {
                if let Some(text) =
                    regexp_strings::range_text(&borrowed.input, borrowed.argument_range(index))
                {
                    bytes += text.len();
                }
            }
            if count > borrowed.captures + 2 {
                bytes += borrowed.input.len();
            }
            self.check_growth(bytes, other)?;
            drop(borrowed);
            let mut plan = plan.borrow_mut();
            let offset = plan.current().unwrap()[2];
            let used_work = bytes - std::mem::size_of::<Array>() - count * VALUE_BYTES + count;
            let crate::regexp_strings::ReplacePlan {
                remaining,
                until_check,
                ..
            } = &mut *plan;
            crate::regexp::charge_work(remaining, until_check, used_work, checkpoint)?;
            let mut items = Vec::with_capacity(count);
            for index in 0..count {
                let value = if index <= plan.captures {
                    match regexp_strings::range_text(&plan.input, plan.argument_range(index)) {
                        Some(text) => Value::String(text.into()),
                        None => Value::Undefined,
                    }
                } else if index == plan.captures + 1 {
                    Value::from(offset as i32)
                } else {
                    Value::String(plan.input.as_str().into())
                };
                items.push(Some(value));
            }
            drop(plan);
            return self.new_array(items, other);
        }
        if op == 206 {
            let replacement = regexp_string(args[1])?;
            let temporary = if matches!(replacement, Cow::Owned(_)) {
                replacement.len()
            } else {
                0
            };
            let available = available
                .checked_sub(temporary)
                .ok_or("managed value storage exceeds 4 MiB")?;
            let before = plan.borrow().storage_bytes();
            plan.borrow_mut()
                .append(&replacement, available, checkpoint)?;
            let growth = plan.borrow().storage_bytes().saturating_sub(before);
            // Keep the maintained bound above the exact figure, as check_growth does.
            self.storage_bound
                .set(self.storage_bound.get().map(|bound| bound.saturating_add(growth)));
            if growth > 0
                && MAX_STRING_STORAGE_BYTES - available + growth >= MAX_STRING_STORAGE_BYTES * 3 / 4
            {
                self.gc_requested.set(true);
            }
            return Ok(Value::Undefined);
        }
        Ok(Value::String(
            plan.borrow_mut().finish(available, checkpoint)?.into(),
        ))
    }
}
// ToUint32 takes the low word. Sign-extend narrow signed lanes first and
// avoid binary64 rounding for integer limits beyond its exact range.
fn split_limit(value: &Value) -> Result<u32> {
    match value {
        Value::Undefined => Ok(u32::MAX),
        Value::Primitive(2, bits) => Ok(bits.0 as i8 as u32),
        Value::Primitive(4, bits) => Ok(bits.0 as i16 as u32),
        Value::Primitive(1 | 3 | 5..=8, bits) => Ok(bits.0 as u32),
        _ => uint32(value),
    }
}
fn regexp_start(value: &Value) -> Result<usize> {
    let number = scalar_number(value)?;
    Ok(if !number.is_nan() && number > 0.0 {
        number.floor().min(9007199254740991.0) as usize
    } else {
        0
    })
}
fn regexp_string(value: &Value) -> Result<Cow<'_, str>> {
    if !super::regular_expressions::regexp_scalar(value) {
        return Err(
            "RegExp string conversion requires a scalar; object conversion is not implemented"
                .into(),
        );
    }
    Ok(if let Value::String(value) = value {
        Cow::Borrowed(value)
    } else {
        Cow::Owned(value.display())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn expression(registry: &mut Registry) -> Value {
        let mut bytes = b"RXP1".to_vec();
        bytes.extend_from_slice(&[GLOBAL, 0, 0, 0, 1, 0, 0, 0, 0, 0]);
        bytes.extend_from_slice(&[0; 8]);
        let program =
            Value::RegExpProgram(crate::regexp::ProgramRef::local(crate::regexp::Program::decode(&bytes).unwrap()));
        registry
            .regexp_operation(192, &[&program], 0, || Ok(()))
            .unwrap()
    }
    #[test]
    fn regexp_split_limits_preserve_integer_low_words_and_signs() {
        use crate::primitives::Bits;
        assert_eq!(split_limit(&Value::Primitive(2, Bits(0xff))).unwrap(), u32::MAX);
        assert_eq!(split_limit(&Value::Primitive(4, Bits(0xfffe))).unwrap(), u32::MAX - 1);
        assert_eq!(split_limit(&Value::from((1u64 << 53) + 1)).unwrap(), 1);
        assert_eq!(split_limit(&Value::from(-(1i64 << 54) + 3)).unwrap(), 3);
        assert_eq!(split_limit(&Value::Number(f64::INFINITY)).unwrap(), 0);
        assert_eq!(split_limit(&Value::from(2.5f32)).unwrap(), 2);
    }
    #[test]
    fn search_returns_a_word_and_preserves_the_exact_cursor() {
        let mut registry = Registry::default();
        let expression = expression(&mut registry);
        for cursor in [-0.0, 1.75, f64::INFINITY, f64::NAN] {
            registry.regexp_operation(196, &[&expression, &Value::Number(cursor)], 0, || Ok(())).unwrap();
            let index = registry.regexp_string_operation(
                201, &[&expression, &Value::String("ab".into())], 0, || Ok(()),
            ).unwrap();
            assert_eq!(index, Value::from(0i32));
            let Value::Number(after) = registry.regexp_operation(
                195, &[&expression, &Value::String("lastIndex".into())], 0, || Ok(()),
            ).unwrap() else { panic!("search changed the cursor representation") };
            assert_eq!(after.to_bits(), cursor.to_bits());
        }
    }
    #[test]
    fn replacement_plans_charge_owned_capacity_once_and_release_with_last_alias() {
        let mut registry = Registry::default();
        let expression = expression(&mut registry);
        let before = registry.storage_bytes();
        let plan = registry
            .regexp_string_operation(204, &[&expression, &Value::String("ab".into())], 0, || {
                Ok(())
            })
            .unwrap();
        let after = registry.storage_bytes();
        assert!(after > before);
        assert_eq!(plan.string_bytes(), 0);
        let alias = plan.clone();
        assert_eq!(registry.storage_bytes(), after);
        let args = registry
            .regexp_string_operation(205, &[&plan, &Value::Number(1.0)], 0, || Ok(()))
            .unwrap();
        assert_eq!(get(&args, "length").unwrap(), Value::Number(1.0));
        drop(args);
        registry
            .regexp_string_operation(206, &[&plan, &Value::String("x".into())], 0, || Ok(()))
            .unwrap();
        assert!(registry.storage_bytes() > after);
        drop(plan);
        assert!(registry.storage_bytes() > before);
        drop(alias);
        assert_eq!(registry.storage_bytes(), before);
    }
    #[test]
    fn callback_argument_arrays_and_output_growth_respect_combined_quota() {
        let mut registry = Registry::default();
        let expression = expression(&mut registry);
        let plan = registry
            .regexp_string_operation(204, &[&expression, &Value::String("abc".into())], 0, || {
                Ok(())
            })
            .unwrap();
        let retained = registry.storage_bytes();
        assert!(registry
            .regexp_string_operation(
                205,
                &[&plan, &Value::Number(3.0)],
                MAX_STRING_STORAGE_BYTES - retained,
                || Ok(())
            )
            .is_err());
        assert!(registry
            .regexp_string_operation(
                206,
                &[&plan, &Value::String("abcd".into())],
                MAX_STRING_STORAGE_BYTES - retained,
                || Ok(())
            )
            .is_err());
        assert_eq!(registry.storage_bytes(), retained);
        let result = registry
            .regexp_string_operation(205, &[&plan, &Value::Number(3.0)], 0, || Ok(()))
            .unwrap();
        assert_eq!(get(&result, "1").unwrap(), Value::from(0i32));
        assert_eq!(get(&result, "2").unwrap(), Value::String("abc".into()));
    }
}
