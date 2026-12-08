// SilicTS bounded Map, Set, and built-in iteration. No project license selected.
use super::{buffers, values, Result, Value};
use std::cell::RefCell;
use std::collections::BTreeSet;
use std::rc::Rc;

const MAX_ENTRIES: usize = 65536;
const MAX_PROTOTYPES: usize = 64;
const SEEN_ENTRY_BYTES: usize = std::mem::size_of::<String>() + 6 * std::mem::size_of::<usize>();

#[derive(Debug)]
struct Entry {
    sequence: u64,
    key: Value,
    value: Value,
}

#[derive(Debug, Default)]
pub(super) struct Table {
    entries: Vec<Entry>,
    next_sequence: u64,
}
impl Table {
    pub(super) fn visit_values<E>(
        &self,
        visitor: &mut impl FnMut(&Value) -> std::result::Result<(), E>,
    ) -> std::result::Result<(), E> {
        for entry in &self.entries {
            visitor(&entry.key)?;
            visitor(&entry.value)?;
        }
        Ok(())
    }
    pub fn storage_bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.entries.capacity() * std::mem::size_of::<Entry>()
            + self
                .entries
                .iter()
                .map(|entry| entry.key.string_bytes() + entry.value.string_bytes())
                .sum::<usize>()
    }
    pub fn clear_storage(&mut self) {
        self.entries = Vec::new();
    }
    fn find(&self, key: &Value) -> Option<usize> {
        self.entries
            .iter()
            .position(|entry| same_value_zero(&entry.key, key))
    }
}

#[derive(Debug, Default)]
struct Enumeration {
    keys: Option<Vec<String>>,
    visited: BTreeSet<String>,
    depth: usize,
}

#[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
#[derive(Debug, Clone, Copy)]
#[repr(u8)]
enum IteratorKind {
    Array,
    Map,
    Set,
    String,
    Enumeration,
}

#[derive(Debug)]
pub(super) struct Iterator {
    source: Option<Value>,
    mode: u8,
    #[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
    kind: IteratorKind,
    index: usize,
    next_sequence: u64,
    enumeration: Option<Enumeration>,
}
// Enforce the no-growth contract on every target, including 32-bit MCU builds.
const _: () = {
    #[allow(dead_code)]
    struct PreviousIterator {
        source: Option<Value>,
        mode: u8,
        index: usize,
        next_sequence: u64,
        enumeration: Option<Enumeration>,
    }
    assert!(std::mem::size_of::<Iterator>() == std::mem::size_of::<PreviousIterator>());
};
impl Iterator {
    // The source is released at exhaustion. Its tiny kind tag survives without
    // retaining that source or enlarging the iterator's existing padded layout.
    #[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
    pub(super) fn to_string_tag(&self) -> &'static str {
        match self.kind {
            IteratorKind::Array => "[object Array Iterator]",
            IteratorKind::Map => "[object Map Iterator]",
            IteratorKind::Set => "[object Set Iterator]",
            IteratorKind::String => "[object String Iterator]",
            IteratorKind::Enumeration => "[object Iterator]",
        }
    }
    pub(super) fn source_value(&self) -> Option<&Value> {
        self.source.as_ref()
    }
    pub fn storage_bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.source.as_ref().map_or(0, Value::string_bytes)
            + self.enumeration.as_ref().map_or(0, |state| {
                state.keys.as_ref().map_or(0, |keys| {
                    keys.capacity() * std::mem::size_of::<String>()
                        + keys.iter().map(String::len).sum::<usize>()
                }) + state.visited.len() * SEEN_ENTRY_BYTES
                    + state.visited.iter().map(String::len).sum::<usize>()
            })
    }
    pub fn finish(&mut self) {
        self.source = None;
        self.enumeration = None;
    }
}

pub(super) fn valid_operation(operation: usize, count: usize) -> bool {
    match operation {
        160 | 167 => count == 0,
        161 | 163 | 164 | 168 | 169 | 170 | 173 => count == 2,
        162 => count == 3,
        165 | 166 | 171 | 172 | 174..=179 => count == 1,
        _ => false,
    }
}

fn same_value_zero(left: &Value, right: &Value) -> bool {
    if super::primitives::is_numeric(left) && super::primitives::is_numeric(right) {
        return left == right
            || (super::primitives::is_nan(left) && super::primitives::is_nan(right));
    }
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => {
            left == right || (left.is_nan() && right.is_nan())
        }
        _ => left == right,
    }
}
fn canonical_key(value: &Value) -> Value {
    match value {
        Value::Number(value) if *value == 0.0 => Value::Number(0.0),
        Value::Primitive(value) if value.kind >= 9 && value.float() == 0.0 => {
            Value::Primitive(super::primitives::Primitive {
                kind: value.kind,
                bits: 0,
            })
        }
        value => value.clone(),
    }
}
fn map(value: &Value) -> Result<&Rc<RefCell<Table>>> {
    if let Value::Map(table) = value {
        Ok(table)
    } else {
        Err("Map operation requires a Map receiver".into())
    }
}
fn set(value: &Value) -> Result<&Rc<RefCell<Table>>> {
    if let Value::Set(table) = value {
        Ok(table)
    } else {
        Err("Set operation requires a Set receiver".into())
    }
}
fn iterator(value: &Value) -> Result<&Rc<RefCell<Iterator>>> {
    if let Value::Iterator(iterator) = value {
        Ok(iterator)
    } else {
        Err("next requires a built-in iterator receiver".into())
    }
}

impl values::Registry {
    fn new_table(&mut self, is_set: bool, other: usize) -> Result<Value> {
        self.room(std::mem::size_of::<Table>(), other)?;
        let table = Rc::new(RefCell::new(Table::default()));
        self.tables.push(Rc::downgrade(&table));
        self.allocations = self.allocations.saturating_add(1);
        Ok(if is_set {
            Value::Set(table)
        } else {
            Value::Map(table)
        })
    }
    fn table_set(
        &mut self,
        table: &Rc<RefCell<Table>>,
        key: &Value,
        value: &Value,
        other: usize,
    ) -> Result<()> {
        let existing = table.borrow().find(key);
        if let Some(index) = existing {
            let previous = table.borrow().entries[index].value.string_bytes();
            self.check_growth(value.string_bytes().saturating_sub(previous), other)?;
            table.borrow_mut().entries[index].value = value.clone();
            return Ok(());
        }
        let growth = {
            let table = table.borrow();
            if table.entries.len() >= MAX_ENTRIES {
                return Err("Map/Set exceeds 65536 live entries".into());
            }
            if table.next_sequence == u64::MAX {
                return Err("Map/Set insertion identity limit exceeded".into());
            }
            usize::from(table.entries.len() == table.entries.capacity())
                * std::mem::size_of::<Entry>()
                + key.string_bytes()
                + value.string_bytes()
        };
        self.check_growth(growth, other)?;
        let mut table = table.borrow_mut();
        table
            .entries
            .try_reserve_exact(1)
            .map_err(|_| "Map/Set entry allocation failed")?;
        let sequence = table.next_sequence;
        table.next_sequence += 1;
        table.entries.push(Entry {
            sequence,
            key: canonical_key(key),
            value: value.clone(),
        });
        Ok(())
    }
    fn new_iterator(&mut self, value: &Value, mode: &Value, other: usize) -> Result<Value> {
        let Value::Number(mode) = mode else {
            return Err("iterator mode must be an integer from 0 through 4".into());
        };
        if !mode.is_finite() || mode.fract() != 0.0 || !(0.0..=4.0).contains(mode) {
            return Err("iterator mode must be an integer from 0 through 4".into());
        }
        let mode = *mode as u8;
        if matches!(value, Value::Iterator(_)) && matches!(mode, 0 | 2) {
            return Ok(value.clone());
        }
        if mode != 4 {
            match value {
                Value::Map(_) | Value::Set(_) | Value::Array(_) => {}
                #[cfg(feature = "threading")]
                Value::Frozen(frozen) if frozen.is_array() => {}
                Value::String(_) if matches!(mode, 0 | 2) => {}
                Value::ByteView(_) | Value::Buffer(_) => {
                    buffers::element_length(value)?;
                }
                _ => return Err("value is not a supported built-in iterable".into()),
            }
        }
        self.room(
            std::mem::size_of::<Iterator>() + value.string_bytes(),
            other,
        )?;
        let result = Rc::new(RefCell::new(Iterator {
            source: Some(value.clone()),
            mode,
            #[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
            kind: if mode == 4 {
                IteratorKind::Enumeration
            } else {
                match value {
                    Value::Map(_) => IteratorKind::Map,
                    Value::Set(_) => IteratorKind::Set,
                    Value::String(_) => IteratorKind::String,
                    _ => IteratorKind::Array,
                }
            },
            index: 0,
            next_sequence: 0,
            enumeration: (mode == 4).then(Enumeration::default),
        }));
        self.iterators.push(Rc::downgrade(&result));
        self.allocations = self.allocations.saturating_add(1);
        Ok(Value::Iterator(result))
    }
    fn iterator_result(&mut self, value: Option<Value>, other: usize) -> Result<Value> {
        let result = self.new_object(None, other)?;
        let Value::Object(object) = &result else {
            unreachable!()
        };
        let done = value.is_none();
        self.put(
            object,
            values::Property::data("value".into(), value.unwrap_or(Value::Undefined)),
            other,
        )?;
        self.put(
            object,
            values::Property::data("done".into(), Value::Bool(done)),
            other,
        )?;
        Ok(result)
    }
    fn iterator_next(&mut self, iterator: &Rc<RefCell<Iterator>>, other: usize) -> Result<Value> {
        if iterator.borrow().mode == 4 {
            let value = self.enumerate_next(iterator, other)?.map(Value::String);
            return self.iterator_result(value, other);
        }
        let state = iterator.borrow();
        let Some(source) = &state.source else {
            drop(state);
            return self.iterator_result(None, other);
        };
        let mode = state.mode;
        let index = state.index;
        let (value, next_index, next_sequence) = match source {
            Value::Map(table) | Value::Set(table) => {
                let table = table.borrow();
                // Updates retain sequence IDs; deletion/clear preserve sorted
                // order and reinsertions append fresh IDs. Search by identity,
                // not a cached vector index that deletion could invalidate.
                let next = table
                    .entries
                    .partition_point(|entry| entry.sequence < state.next_sequence);
                if let Some(entry) = table.entries.get(next) {
                    let is_set = matches!(source, Value::Set(_));
                    let growth = if mode == 3 || (!is_set && mode == 0) {
                        entry.key.string_bytes()
                            + if is_set {
                                entry.key.string_bytes()
                            } else {
                                entry.value.string_bytes()
                            }
                    } else if mode == 1 || is_set {
                        entry.key.string_bytes()
                    } else {
                        entry.value.string_bytes()
                    };
                    self.check_growth(growth, other)?;
                    let value = if mode == 3 || (!is_set && mode == 0) {
                        let second = if is_set { &entry.key } else { &entry.value };
                        self.new_array(vec![Some(entry.key.clone()), Some(second.clone())], other)?
                    } else if mode == 1 || is_set {
                        entry.key.clone()
                    } else {
                        entry.value.clone()
                    };
                    (Some(value), index, entry.sequence + 1)
                } else {
                    (None, index, state.next_sequence)
                }
            }
            Value::Array(array) => {
                let array = array.borrow();
                if index < array.items.len() {
                    let value = array.items[index].as_ref().unwrap_or(&Value::Undefined);
                    self.check_growth(if mode == 1 { 0 } else { value.string_bytes() }, other)?;
                    let value = if mode == 1 {
                        Value::Number(index as f64)
                    } else if mode == 3 {
                        self.new_array(
                            vec![Some(Value::Number(index as f64)), Some(value.clone())],
                            other,
                        )?
                    } else {
                        value.clone()
                    };
                    (Some(value), index + 1, state.next_sequence)
                } else {
                    (None, index, state.next_sequence)
                }
            }
            // Elements are read in place; nested containers stay shared.
            #[cfg(feature = "threading")]
            Value::Frozen(frozen) => {
                if index < frozen.len().unwrap_or(0) {
                    let value = if mode == 1 {
                        Value::Number(index as f64)
                    } else {
                        let item = frozen.item(index);
                        self.check_growth(item.string_bytes(), other)?;
                        if mode == 3 {
                            self.new_array(vec![Some(Value::Number(index as f64)), Some(item)], other)?
                        } else {
                            item
                        }
                    };
                    (Some(value), index + 1, state.next_sequence)
                } else {
                    (None, index, state.next_sequence)
                }
            }
            Value::String(string) => {
                if let Some(character) = string[index..].chars().next() {
                    self.check_growth(character.len_utf8(), other)?;
                    (
                        Some(Value::String(character.to_string())),
                        index + character.len_utf8(),
                        state.next_sequence,
                    )
                } else {
                    (None, index, state.next_sequence)
                }
            }
            Value::ByteView(_) | Value::Buffer(_) => {
                if index < buffers::element_length(source)? {
                    let value = buffers::element(source, index)?;
                    let value = if mode == 1 {
                        Value::Number(index as f64)
                    } else if mode == 3 {
                        self.new_array(vec![Some(Value::Number(index as f64)), Some(value)], other)?
                    } else {
                        value
                    };
                    (Some(value), index + 1, state.next_sequence)
                } else {
                    (None, index, state.next_sequence)
                }
            }
            _ => return Err("invalid built-in iterator source".into()),
        };
        drop(state);
        let mut state = iterator.borrow_mut();
        state.index = next_index;
        state.next_sequence = next_sequence;
        if value.is_none() {
            state.finish();
        }
        drop(state);
        self.iterator_result(value, other)
    }
    fn enumeration_keys(&self, value: &Value, other: usize) -> Result<Vec<String>> {
        let size = match value {
            Value::Object(object) => {
                let object = object.borrow();
                object.properties.len()
                    * (std::mem::size_of::<String>() + std::mem::size_of::<usize>())
                    + object
                        .properties
                        .iter()
                        .map(|property| property.key.len())
                        .sum::<usize>()
            }
            Value::Array(array) => {
                (array
                    .borrow()
                    .items
                    .iter()
                    .filter(|item| item.is_some())
                    .count()
                    + 1)
                    * (std::mem::size_of::<String>() + 10)
            }
            Value::String(string) => {
                (string.encode_utf16().count() + 1) * (std::mem::size_of::<String>() + 10)
            }
            Value::ByteView(_) | Value::Buffer(_) => {
                buffers::element_length(value).unwrap_or(0) * (std::mem::size_of::<String>() + 10)
            }
            #[cfg(feature = "threading")]
            Value::Frozen(frozen) => {
                frozen.key_count() * (std::mem::size_of::<String>() + std::mem::size_of::<usize>())
                    + frozen.bytes()
            }
            _ => 0,
        };
        self.check_growth(size, other)?;
        let keys = match value {
            Value::Object(object) => {
                let object = object.borrow();
                // Sort bounded indices without an uncharged stable-sort scratch
                // allocation, retaining insertion order for non-index names.
                let mut order: Vec<usize> = (0..object.properties.len()).collect();
                order.sort_unstable_by(|left, right| {
                    match (
                        numeric_key(object.properties.get(*left).unwrap().key),
                        numeric_key(object.properties.get(*right).unwrap().key),
                    ) {
                        (Some(left), Some(right)) => left.cmp(&right),
                        (Some(_), None) => std::cmp::Ordering::Less,
                        (None, Some(_)) => std::cmp::Ordering::Greater,
                        _ => left.cmp(right),
                    }
                });
                order
                    .iter()
                    .map(|index| object.properties.get(*index).unwrap().key.to_string())
                    .collect::<Vec<_>>()
            }
            Value::Array(array) => {
                let array = array.borrow();
                let mut keys = Vec::with_capacity(
                    array.items.iter().filter(|item| item.is_some()).count() + 1,
                );
                keys.extend(
                    array
                        .items
                        .iter()
                        .enumerate()
                        .filter(|(_, item)| item.is_some())
                        .map(|(index, _)| index.to_string()),
                );
                keys.push("length".into());
                keys
            }
            Value::String(string) => {
                let count = string.encode_utf16().count();
                let mut keys = Vec::with_capacity(count + 1);
                keys.extend((0..count).map(|index| index.to_string()));
                keys.push("length".into());
                keys
            }
            Value::ByteView(_) | Value::Buffer(_) => (0..buffers::element_length(value)
                .unwrap_or(0))
                .map(|index| index.to_string())
                .collect(),
            #[cfg(feature = "threading")]
            Value::Frozen(frozen) => frozen.keys(),
            _ => Vec::new(),
        };
        Ok(keys)
    }
    fn enumerate_next(
        &mut self,
        iterator: &Rc<RefCell<Iterator>>,
        other: usize,
    ) -> Result<Option<String>> {
        loop {
            let state = iterator.borrow();
            let Some(source) = &state.source else {
                return Ok(None);
            };
            let enumeration = state
                .enumeration
                .as_ref()
                .ok_or("invalid enumeration state")?;
            let Some(keys) = &enumeration.keys else {
                let keys = self.enumeration_keys(source, other)?;
                drop(state);
                iterator.borrow_mut().enumeration.as_mut().unwrap().keys = Some(keys);
                continue;
            };
            if let Some(key) = keys.get(state.index) {
                if enumeration.visited.contains(key) {
                    drop(state);
                    iterator.borrow_mut().index += 1;
                    continue;
                }
                let enumerable = own_enumerable(source, key)?;
                if enumerable.is_none() {
                    drop(state);
                    iterator.borrow_mut().index += 1;
                    continue;
                }
                self.check_growth(key.len() * 2 + SEEN_ENTRY_BYTES, other)?;
                let key = key.clone();
                drop(state);
                let mut state = iterator.borrow_mut();
                state.index += 1;
                if enumerable.is_some() {
                    state
                        .enumeration
                        .as_mut()
                        .unwrap()
                        .visited
                        .insert(key.clone());
                }
                drop(state);
                if enumerable == Some(true) {
                    return Ok(Some(key));
                }
                continue;
            }
            let prototype = match source {
                Value::Object(object) => object
                    .borrow()
                    .prototype
                    .as_ref()
                    .map(|object| Value::Object(object.clone())),
                _ => None,
            };
            if prototype.is_some() && enumeration.depth + 1 >= MAX_PROTOTYPES {
                return Err("for...in prototype chain exceeds 64 levels".into());
            }
            drop(state);
            let mut state = iterator.borrow_mut();
            if prototype.is_none() {
                state.finish();
                return Ok(None);
            }
            state.source = prototype;
            state.index = 0;
            let enumeration = state.enumeration.as_mut().unwrap();
            enumeration.keys = None;
            enumeration.depth += 1;
        }
    }
    pub(super) fn collection_operation(
        &mut self,
        operation: usize,
        args: &[&Value],
        other: usize,
    ) -> Result<Value> {
        match operation {
            160 | 167 => self.new_table(operation == 167, other),
            161 => {
                let table = map(args[0])?.borrow();
                Ok(table
                    .find(args[1])
                    .map_or(Value::Undefined, |index| table.entries[index].value.clone()))
            }
            162 | 168 => {
                let table = if operation == 162 {
                    map(args[0])?
                } else {
                    set(args[0])?
                };
                self.table_set(
                    table,
                    args[1],
                    if operation == 162 {
                        args[2]
                    } else {
                        &Value::Undefined
                    },
                    other,
                )?;
                Ok(args[0].clone())
            }
            163 | 169 => {
                let table = if operation == 163 {
                    map(args[0])?
                } else {
                    set(args[0])?
                };
                Ok(Value::Bool(table.borrow().find(args[1]).is_some()))
            }
            164 | 170 => {
                let table = if operation == 164 {
                    map(args[0])?
                } else {
                    set(args[0])?
                };
                let index = table.borrow().find(args[1]);
                if let Some(index) = index {
                    table.borrow_mut().entries.remove(index);
                }
                Ok(Value::Bool(index.is_some()))
            }
            165 | 171 => {
                let table = if operation == 165 {
                    map(args[0])?
                } else {
                    set(args[0])?
                };
                table.borrow_mut().entries.clear();
                Ok(Value::Undefined)
            }
            166 | 172 => {
                let table = if operation == 166 {
                    map(args[0])?
                } else {
                    set(args[0])?
                };
                Ok(Value::Number(table.borrow().entries.len() as f64))
            }
            173 => self.new_iterator(args[0], args[1], other),
            174 => self.iterator_next(iterator(args[0])?, other),
            175 => Ok(Value::Bool(matches!(args[0], Value::Map(_)))),
            176 => Ok(Value::Bool(matches!(args[0], Value::Set(_)))),
            177 => Ok(Value::Bool(matches!(args[0], Value::Iterator(_)))),
            178 => {
                if matches!(args[0], Value::Object(_) | Value::Array(_)) {
                    Ok(args[0].clone())
                } else if cfg!(feature = "threading") && args[0].is_frozen() {
                    Ok(args[0].clone())
                } else {
                    Err("Map constructor entries must be ordinary objects or arrays".into())
                }
            }
            179 => {
                if matches!(args[0], Value::Callable(_))
                    || matches!(args[0], Value::Object(object) if object.borrow().is_class())
                {
                    Ok(args[0].clone())
                } else {
                    Err("collection callback must be a function".into())
                }
            }
            _ => Err("unsupported collection operation".into()),
        }
    }
}

fn numeric_key(key: &str) -> Option<u32> {
    if key.is_empty()
        || (key.len() > 1 && key.starts_with('0'))
        || !key.bytes().all(|value| value.is_ascii_digit())
    {
        return None;
    }
    let index = key.parse::<u32>().ok()?;
    (index != u32::MAX).then_some(index)
}
fn own_enumerable(value: &Value, key: &str) -> Result<Option<bool>> {
    Ok(match value {
        Value::Object(object) => object
            .borrow()
            .properties
            .iter()
            .find(|property| property.key == key)
            .map(|property| property.enumerable),
        Value::Array(array) => {
            if key == "length" {
                Some(false)
            } else {
                numeric_key(key).and_then(|index| {
                    array
                        .borrow()
                        .items
                        .get(index as usize)
                        .filter(|item| item.is_some())
                        .map(|_| true)
                })
            }
        }
        Value::String(string) => {
            if key == "length" {
                Some(false)
            } else {
                numeric_key(key)
                    .filter(|index| (*index as usize) < string.encode_utf16().count())
                    .map(|_| true)
            }
        }
        Value::ByteView(_) | Value::Buffer(_) => numeric_key(key)
            .filter(|index| (*index as usize) < buffers::element_length(value).unwrap_or(0))
            .map(|_| true),
        // Every stored key is an enumerable data property; length is not.
        #[cfg(feature = "threading")]
        Value::Frozen(frozen) if frozen.is_array() && key == "length" => Some(false),
        #[cfg(feature = "threading")]
        Value::Frozen(frozen) => frozen.has(key).then_some(true),
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::rc::Weak;
    fn number(value: f64) -> Value {
        Value::Number(value)
    }
    fn text(value: &str) -> Value {
        Value::String(value.into())
    }
    fn run(registry: &mut values::Registry, op: usize, args: &[Value]) -> Value {
        registry
            .operation(op, &args.iter().collect::<Vec<_>>(), 0)
            .unwrap()
    }
    fn next(registry: &mut values::Registry, iterator: &Value) -> (Value, bool) {
        let result = run(registry, 174, &[iterator.clone()]);
        let value = run(registry, 1, &[result.clone(), text("value")]);
        let done = run(registry, 1, &[result, text("done")]) == Value::Bool(true);
        (value, done)
    }
    #[test]
    fn map_keys_use_same_value_zero_and_identity_while_updates_keep_insertion_order() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        let object = run(&mut registry, 0, &[Value::Null]);
        let different = run(&mut registry, 0, &[Value::Null]);
        run(
            &mut registry,
            162,
            &[map.clone(), number(f64::NAN), text("nan")],
        );
        run(
            &mut registry,
            162,
            &[map.clone(), number(-0.0), text("zero")],
        );
        run(
            &mut registry,
            162,
            &[map.clone(), object.clone(), text("object")],
        );
        run(
            &mut registry,
            162,
            &[map.clone(), number(f64::NAN), text("updated")],
        );
        assert_eq!(run(&mut registry, 166, &[map.clone()]), number(3.0));
        assert_eq!(
            run(&mut registry, 161, &[map.clone(), number(f64::NAN)]),
            text("updated")
        );
        assert_eq!(
            run(&mut registry, 161, &[map.clone(), number(0.0)]),
            text("zero")
        );
        assert_eq!(
            run(&mut registry, 161, &[map.clone(), different]),
            Value::Undefined
        );
        let keys = run(&mut registry, 173, &[map.clone(), number(1.0)]);
        assert!(matches!(next(&mut registry, &keys).0, Value::Number(value) if value.is_nan()));
        assert!(
            matches!(next(&mut registry, &keys).0, Value::Number(value) if value.to_bits() == 0)
        );
        assert_eq!(next(&mut registry, &keys), (object, false));
        assert_eq!(next(&mut registry, &keys), (Value::Undefined, true));
    }
    #[test]
    fn map_iteration_observes_deletions_reinsertions_clear_and_additions_until_exhausted() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        for key in [1.0, 2.0, 3.0] {
            run(
                &mut registry,
                162,
                &[map.clone(), number(key), number(key * 10.0)],
            );
        }
        let keys = run(&mut registry, 173, &[map.clone(), number(1.0)]);
        assert_eq!(next(&mut registry, &keys), (number(1.0), false));
        run(&mut registry, 164, &[map.clone(), number(2.0)]);
        run(&mut registry, 164, &[map.clone(), number(1.0)]);
        run(
            &mut registry,
            162,
            &[map.clone(), number(1.0), number(11.0)],
        );
        assert_eq!(next(&mut registry, &keys), (number(3.0), false));
        assert_eq!(next(&mut registry, &keys), (number(1.0), false));
        run(&mut registry, 165, &[map.clone()]);
        run(
            &mut registry,
            162,
            &[map.clone(), number(4.0), number(40.0)],
        );
        assert_eq!(next(&mut registry, &keys), (number(4.0), false));
        assert_eq!(next(&mut registry, &keys), (Value::Undefined, true));
        run(&mut registry, 162, &[map, number(5.0), number(50.0)]);
        assert_eq!(next(&mut registry, &keys), (Value::Undefined, true));
    }
    #[test]
    fn sets_keep_unique_values_and_entry_pairs_share_identity() {
        let mut registry = values::Registry::default();
        let set = run(&mut registry, 167, &[]);
        let object = run(&mut registry, 0, &[Value::Null]);
        run(&mut registry, 168, &[set.clone(), object.clone()]);
        run(&mut registry, 168, &[set.clone(), object.clone()]);
        run(&mut registry, 168, &[set.clone(), number(-0.0)]);
        run(&mut registry, 168, &[set.clone(), number(0.0)]);
        assert_eq!(run(&mut registry, 172, &[set.clone()]), number(2.0));
        let entries = run(&mut registry, 173, &[set.clone(), number(3.0)]);
        let pair = next(&mut registry, &entries).0;
        assert_eq!(run(&mut registry, 1, &[pair.clone(), number(0.0)]), object);
        assert_eq!(run(&mut registry, 1, &[pair, number(1.0)]), object);
        assert_eq!(
            run(&mut registry, 170, &[set.clone(), object.clone()]),
            Value::Bool(true)
        );
        assert_eq!(run(&mut registry, 170, &[set, object]), Value::Bool(false));
    }
    #[test]
    fn array_iterators_are_live_holes_are_undefined_and_string_iteration_uses_codepoints() {
        let mut registry = values::Registry::default();
        let array = run(&mut registry, 5, &[number(1.0)]);
        run(
            &mut registry,
            2,
            &[array.clone(), text("length"), number(3.0)],
        );
        let iterator = run(&mut registry, 173, &[array.clone(), number(0.0)]);
        assert_eq!(
            run(&mut registry, 173, &[iterator.clone(), number(0.0)]),
            iterator
        );
        assert_eq!(next(&mut registry, &iterator), (number(1.0), false));
        assert_eq!(next(&mut registry, &iterator), (Value::Undefined, false));
        run(&mut registry, 2, &[array.clone(), number(2.0), number(9.0)]);
        assert_eq!(next(&mut registry, &iterator), (number(9.0), false));
        run(&mut registry, 6, &[array.clone(), number(4.0)]);
        assert_eq!(next(&mut registry, &iterator), (number(4.0), false));
        run(
            &mut registry,
            2,
            &[array.clone(), text("length"), number(0.0)],
        );
        assert_eq!(next(&mut registry, &iterator), (Value::Undefined, true));
        run(&mut registry, 6, &[array, number(7.0)]);
        assert_eq!(next(&mut registry, &iterator), (Value::Undefined, true));
        let string = run(&mut registry, 173, &[text("A😀é"), number(0.0)]);
        for expected in ["A", "😀", "é"] {
            assert_eq!(next(&mut registry, &string), (text(expected), false));
        }
        assert_eq!(next(&mut registry, &string), (Value::Undefined, true));
    }
    #[test]
    fn buffer_iterators_read_current_values_and_reject_dataview_iteration() {
        let mut registry = values::Registry::default();
        let mut buffers = buffers::Registry::default();
        let view = buffers
            .operation(
                2,
                &[&number(1.0), &number(2.0), &Value::Null, &Value::Null],
                0,
            )
            .unwrap();
        let iterator = run(&mut registry, 173, &[view.clone(), number(0.0)]);
        buffers
            .operation(8, &[&view, &number(0.0), &number(7.0)], 0)
            .unwrap();
        assert_eq!(next(&mut registry, &iterator), (number(7.0), false));
        buffers
            .operation(8, &[&view, &number(1.0), &number(9.0)], 0)
            .unwrap();
        assert_eq!(next(&mut registry, &iterator), (number(9.0), false));
        assert_eq!(next(&mut registry, &iterator), (Value::Undefined, true));
        let bytes = Value::Buffer(Rc::from([2u8, 4]));
        let iterator = run(&mut registry, 173, &[bytes, number(1.0)]);
        assert_eq!(next(&mut registry, &iterator), (number(0.0), false));
        let backing = buffers.operation(0, &[&number(2.0)], 0).unwrap();
        let view = buffers
            .operation(2, &[&number(9.0), &backing, &Value::Null, &Value::Null], 0)
            .unwrap();
        assert!(registry.operation(173, &[&view, &number(0.0)], 0).is_err());
        let properties = run(&mut registry, 173, &[view, number(4.0)]);
        assert_eq!(next(&mut registry, &properties), (Value::Undefined, true));
        assert!(registry
            .operation(173, &[&Value::Null, &number(0.0)], 0)
            .is_err());
    }
    #[test]
    fn for_in_orders_keys_skips_deletions_and_masks_inherited_non_enumerable_shadows() {
        let mut registry = values::Registry::default();
        let prototype = run(&mut registry, 0, &[Value::Null]);
        run(
            &mut registry,
            2,
            &[prototype.clone(), text("hidden"), number(1.0)],
        );
        run(
            &mut registry,
            2,
            &[prototype.clone(), text("base"), number(2.0)],
        );
        let object = run(&mut registry, 0, &[prototype]);
        for key in ["z", "10", "2", "gone"] {
            run(&mut registry, 2, &[object.clone(), text(key), number(0.0)]);
        }
        run(
            &mut registry,
            24,
            &[
                object.clone(),
                text("hidden"),
                number(3.0),
                Value::Bool(true),
                Value::Bool(false),
                Value::Bool(true),
            ],
        );
        let iterator = run(&mut registry, 173, &[object.clone(), number(4.0)]);
        assert_eq!(next(&mut registry, &iterator), (text("2"), false));
        run(&mut registry, 25, &[object, text("gone")]);
        for expected in ["10", "z", "base"] {
            assert_eq!(next(&mut registry, &iterator), (text(expected), false));
        }
        assert_eq!(next(&mut registry, &iterator), (Value::Undefined, true));
        let null = run(&mut registry, 173, &[Value::Null, number(4.0)]);
        assert_eq!(next(&mut registry, &null), (Value::Undefined, true));
    }
    #[test]
    fn collection_aliases_share_quota_and_teardown_breaks_cross_container_cycles() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        let alias = map.clone();
        let bytes = registry.storage_bytes();
        assert_eq!(registry.storage_bytes(), bytes);
        let iterator = run(&mut registry, 173, &[map.clone(), number(0.0)]);
        let object = run(&mut registry, 0, &[Value::Null]);
        run(
            &mut registry,
            162,
            &[map.clone(), object.clone(), iterator.clone()],
        );
        run(
            &mut registry,
            2,
            &[object.clone(), text("map"), map.clone()],
        );
        let Value::Map(table) = &map else {
            unreachable!()
        };
        let weak: Weak<RefCell<Table>> = Rc::downgrade(table);
        drop(alias);
        drop(map);
        drop(object);
        drop(iterator);
        assert!(weak.upgrade().is_some());
        registry.clear();
        assert!(weak.upgrade().is_none());
        assert_eq!(registry.storage_bytes(), 0);
    }
    #[test]
    fn collection_type_checks_and_combined_limits_precede_mutation() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        assert!(registry.operation(168, &[&map, &number(1.0)], 0).is_err());
        assert!(registry.operation(173, &[&map, &number(9.0)], 0).is_err());
        assert!(registry.operation(178, &[&text("ab")], 0).is_err());
        assert!(registry
            .operation(
                162,
                &[&map, &text("key"), &text("value")],
                super::super::MAX_STRING_STORAGE_BYTES
            )
            .is_err());
        assert_eq!(run(&mut registry, 166, &[map.clone()]), number(0.0));
        let mut held = vec![map];
        for _ in 1..1024 {
            held.push(run(&mut registry, 167, &[]));
        }
        assert!(registry
            .operation(0, &[&Value::Null], 0)
            .unwrap_err()
            .contains("1024"));
        assert!(registry
            .operation(173, &[&held[0], &number(0.0)], 0)
            .unwrap_err()
            .contains("1024"));
    }

    #[test]
    fn key_iteration_does_not_reserve_a_copy_of_large_unread_values() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        let payload = Value::String("x".repeat(65536));
        run(
            &mut registry,
            162,
            &[map.clone(), number(1.0), payload.clone()],
        );
        let array = run(&mut registry, 5, &[payload]);
        for source in [map, array] {
            let iterator = run(&mut registry, 173, &[source, number(1.0)]);
            let other = super::super::MAX_STRING_STORAGE_BYTES - registry.storage_bytes() - 1024;
            let result = registry.operation(174, &[&iterator], other).unwrap();
            assert_eq!(
                run(&mut registry, 1, &[result, text("done")]),
                Value::Bool(false)
            );
        }
    }

    #[test]
    fn iterator_results_are_independent_and_map_value_updates_are_observed_when_visited() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        run(&mut registry, 162, &[map.clone(), text("a"), number(1.0)]);
        run(&mut registry, 162, &[map.clone(), text("b"), number(2.0)]);
        let iterator = run(&mut registry, 173, &[map.clone(), number(0.0)]);
        let first = next(&mut registry, &iterator).0;
        run(&mut registry, 162, &[map.clone(), text("a"), number(10.0)]);
        run(&mut registry, 162, &[map, text("b"), number(20.0)]);
        let second = next(&mut registry, &iterator).0;
        assert_ne!(first, second);
        assert_eq!(run(&mut registry, 1, &[first, number(1.0)]), number(1.0));
        assert_eq!(run(&mut registry, 1, &[second, number(1.0)]), number(20.0));
    }

    #[test]
    fn callbacks_are_validated_before_empty_iteration_without_running_them() {
        let mut registry = values::Registry::default();
        for value in [Value::Null, Value::Undefined, number(1.0), text("function")] {
            assert!(registry
                .operation(179, &[&value], 0)
                .unwrap_err()
                .contains("callback"));
        }
        let callback = Value::Callable(Rc::new(super::super::async_state::Callable::Function {
            function: 0,
            captures: Vec::new(),
        }));
        assert_eq!(run(&mut registry, 179, &[callback.clone()]), callback);
        let prototype = run(&mut registry, 0, &[Value::Null]);
        let class = run(&mut registry, 26, &[callback, prototype, Value::Null]);
        // JavaScript validates class [[Call]] here; invoking it later throws.
        assert_eq!(run(&mut registry, 179, &[class.clone()]), class);
        assert!(registry.operation(179, &[], 0).is_err());
    }
    #[test]
    fn iterator_string_tags_survive_exhaustion_without_growing_storage() {
        #[allow(dead_code)]
        struct PreviousIterator {
            source: Option<Value>,
            mode: u8,
            index: usize,
            next_sequence: u64,
            enumeration: Option<Enumeration>,
        }
        assert_eq!(
            std::mem::size_of::<Iterator>(),
            std::mem::size_of::<PreviousIterator>()
        );
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        let set = run(&mut registry, 167, &[]);
        let array = run(&mut registry, 5, &[]);
        let bytes = Value::Buffer(Rc::from([]));
        for (source, expected) in [
            (map, "[object Map Iterator]"),
            (set, "[object Set Iterator]"),
            (array, "[object Array Iterator]"),
            (bytes, "[object Array Iterator]"),
            (text(""), "[object String Iterator]"),
        ] {
            let iterator = run(&mut registry, 173, &[source, number(0.0)]);
            assert_eq!(run(&mut registry, 131, &[iterator.clone(), number(0.0)]), text(expected));
            assert_eq!(next(&mut registry, &iterator), (Value::Undefined, true));
            assert_eq!(run(&mut registry, 131, &[iterator.clone(), number(0.0)]), text(expected));
            let Value::Iterator(iterator) = iterator else { unreachable!() };
            assert!(iterator.borrow().source_value().is_none());
        }
    }

}
