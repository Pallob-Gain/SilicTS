// SilicTS release of nested values. Project license not selected.
//! The last owner of a container also releases what only the container owns.
//! The drop glue of Rust calls itself for every level of such a structure, and
//! a program can link a thousand records into one list. The stack of a thread
//! is planned for calls and not for data. Every container therefore hands its
//! values to `contents`, which goes LEVELS containers deep and keeps whatever
//! lies below them in a work list.
//!
//! A Promise needs no part in this. The scheduler owns each one as well and
//! lets go of them one by one.
use super::{variable::CellRef, Value};
use std::cell::{RefCell, RefMut};
use std::mem::replace;
use std::rc::Rc;

/// Most values are not this deep and need no work list. The stack of a thread
/// has room for a `release_container` and a `hand_over` for each level
/// (RELEASE_LEVELS in tools/firmware-thread-stacks.mjs).
const LEVELS: usize = 4;

pub(super) struct Release<'a> {
    levels: usize,
    later: &'a mut Vec<Value>,
}

/// Releases the contents of a dying container. `slots` shows it every value.
#[inline]
pub(super) fn contents(slots: impl FnOnce(&mut Release)) {
    let mut later = Vec::new();
    slots(&mut Release { levels: LEVELS, later: &mut later });
    while let Some(value) = later.pop() {
        Release { levels: LEVELS, later: &mut later }.release_container(value);
    }
}

#[inline(always)]
fn is_container(value: &Value) -> bool {
    match value {
        Value::Object(_) | Value::Array(_) | Value::Map(_) | Value::Set(_) | Value::Iterator(_)
        | Value::Cell(_) | Value::Callable(_) | Value::Error(_) => true,
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        Value::Generator(_) => true,
        _ => false,
    }
}

/// The body of a container without another owner.
#[inline(always)]
fn last<T>(owner: &Rc<RefCell<T>>) -> Option<RefMut<'_, T>> {
    if Rc::strong_count(owner) == 1 { owner.try_borrow_mut().ok() } else { None }
}

/// The same for a value that is immutable while a program can see it.
#[inline(always)]
fn last_fixed<T>(owner: &mut Rc<T>) -> Option<&mut T> {
    // SAFETY: Only this owner is left. The registries have weak references, but
    // a release runs no code that upgrades one of them.
    if Rc::strong_count(owner) == 1 { Some(unsafe { &mut *Rc::as_ptr(owner).cast_mut() }) } else { None }
}

impl Release<'_> {
    /// Any other value has nothing below it and stays for the drop glue.
    #[inline(always)]
    pub fn slot(&mut self, slot: &mut Value) {
        if is_container(slot) {
            self.release_container(replace(slot, Value::Undefined));
        }
    }

    #[inline(always)]
    pub fn value(&mut self, value: Value) {
        if is_container(&value) {
            self.release_container(value);
        }
    }

    /// For an owner that cannot give its variable away.
    #[inline(always)]
    pub fn variable(&mut self, cell: &CellRef) {
        if CellRef::strong_count(cell) == 1 {
            if let Ok(mut value) = cell.try_borrow_mut() { self.slot(&mut value); }
        }
    }

    /// Gives up one owner of a container. The last one empties it first, so the
    /// drop glue then finds nothing to follow.
    #[inline(never)]
    fn release_container(&mut self, mut value: Value) {
        // Without memory for the list only the native stack is left.
        if self.levels == 0 && self.later.try_reserve(1).is_ok() {
            return self.later.push(value);
        }
        let mut inner = Release { levels: self.levels.saturating_sub(1), later: &mut *self.later };
        match &mut value {
            Value::Object(owner) => if let Some(mut object) = last(owner) { object.hand_over(&mut inner); },
            Value::Array(owner) => if let Some(mut array) = last(owner) { array.hand_over(&mut inner); },
            Value::Map(owner) | Value::Set(owner) => {
                if let Some(mut table) = last(owner) { table.hand_over(&mut inner); }
            }
            Value::Iterator(owner) => if let Some(mut iterator) = last(owner) { iterator.hand_over(&mut inner); },
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            Value::Generator(owner) => {
                if let Some(mut generator) = last(owner) { generator.hand_over(&mut inner); }
            }
            Value::Cell(owner) => inner.variable(owner),
            Value::Callable(owner) => if let Some(callable) = last_fixed(owner) { callable.hand_over(&mut inner); },
            Value::Error(owner) => if let Some(error) = last_fixed(owner) { error.hand_over(&mut inner); },
            _ => {}
        }
    }
}

impl super::ErrorValue {
    fn hand_over(&mut self, release: &mut Release) {
        if let Some(errors) = &mut self.errors { release.slot(errors); }
    }
}

impl Drop for super::ErrorValue {
    fn drop(&mut self) { contents(|release| self.hand_over(release)); }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{async_state::{Callable, SavedRegisters}, generator_state, record_layout::{Layout, LayoutRef}};
    use crate::{values::{Array, Object, Property, Registry}, ErrorValue};

    /// Far more links than the stack of the test thread has room for.
    const LINKS: usize = 5000;

    fn array(items: Vec<Value>) -> Value {
        Value::Array(Rc::new(RefCell::new(Array::from(items.into_iter().map(Some).collect::<Vec<_>>()))))
    }

    fn object(change: impl FnOnce(&mut Object)) -> Value {
        let mut object = Object::default();
        change(&mut object);
        Value::Object(Rc::new(RefCell::new(object)))
    }

    /// Every kind of link. The second value counts the containers that are left.
    fn links() -> Vec<(&'static str, Box<dyn Fn(Value, Value) -> Value>)> {
        fn table(set: bool, arguments: &[&Value]) -> Value {
            let mut registry = Registry::default();
            let table = registry.operation(if set { 167 } else { 160 }, &[], 0).unwrap();
            let arguments: Vec<_> = std::iter::once(&table).chain(arguments.iter().copied()).collect();
            registry.operation(if set { 168 } else { 162 }, &arguments, 0).unwrap();
            // The registry clears what it still knows when it goes.
            std::mem::forget(registry);
            table
        }
        fn error(errors: Value) -> Value {
            Value::Error(Rc::new(ErrorValue { name: "AggregateError", message: String::new(), errors: Some(errors) }))
        }
        fn function(captures: Vec<Value>) -> Value {
            Value::Callable(Rc::new(Callable::Function { function: 0, captures: captures.into_iter().collect() }))
        }
        fn property(name: &str, value: Value) -> Property { Property::data(name.into(), value) }
        fn object_with(value: Value) -> Value {
            object(|object| object.properties = vec![property("value", value)].into())
        }
        fn generator(slots: Vec<Option<Value>>, yielded: Option<Value>) -> Value {
            let mut registry = generator_state::Registry::default();
            let generator = registry.allocate(0, slots.len(), 0).unwrap();
            generator.borrow_mut().registers = SavedRegisters::save(slots, true);
            generator.borrow_mut().yielded = yielded;
            registry.frames.clear();
            Value::Generator(generator)
        }
        let layout = LayoutRef::new(Layout::new(vec![("next".into(), 13), ("mark".into(), 13), ("n".into(), 6)]).unwrap());
        vec![
            ("array", Box::new(|next, mark| array(vec![mark, next]))),
            ("two references to one array", Box::new(|next, mark| array(vec![next.clone(), mark, next]))),
            ("record", Box::new(move |next, mark| {
                let mut fields = crate::record_layout::Mixed::new(layout.clone());
                assert!(fields.set(0, &next) && fields.set(1, &mark));
                object(|object| object.properties = crate::object_shapes::Properties::Mixed(fields))
            })),
            ("dictionary", Box::new(|next, mark| object_with(array(vec![mark, next])))),
            ("accessor", Box::new(|next, mark| object(|object| {
                object.properties = vec![Property { getter: next, setter: mark, accessor: true, ..property("next", Value::Undefined) }].into();
            }))),
            ("prototype", Box::new(|next, mark| object(|object| {
                object.constructor = Some(mark);
                let next = match next {
                    Value::Object(_) => next,
                    other => object_with(other),
                };
                if let Value::Object(next) = next { object.prototype = Some(next); }
            }))),
            ("private field", Box::new(|next, mark| object(|object| {
                object.private.push((Rc::default(), mark));
                object.private.push((Rc::default(), next));
            }))),
            ("symbol", Box::new(|next, mark| object(|object| {
                object.symbols = Some(Box::new(vec![(0, property("next", next)), (1, property("mark", mark))]));
            }))),
            ("map value", Box::new(|next, mark| table(false, &[&mark, &next]))),
            ("map key", Box::new(|next, mark| table(false, &[&next, &mark]))),
            ("set", Box::new(|next, mark| table(true, &[&array(vec![next, mark])]))),
            ("variable", Box::new(|next, mark| Value::Cell(CellRef::new(array(vec![next, mark]))))),
            ("closure", Box::new(|next, mark| function(vec![next, mark]))),
            ("closure over variables", Box::new(|next, mark| {
                let [next, mark] = [next, mark].map(CellRef::new);
                Value::Callable(Rc::new(Callable::Cells { function: 0, first: next, second: Some(mark) }))
            })),
            ("closure over one variable twice", Box::new(|next, mark| {
                let cell = CellRef::new(array(vec![next, mark]));
                Value::Callable(Rc::new(Callable::Cells { function: 0, first: cell.clone(), second: Some(cell) }))
            })),
            ("error", Box::new(|next, mark| error(array(vec![next, mark])))),
            ("generator", Box::new(|next, mark| generator(vec![Some(next), Some(mark)], None))),
            ("packed generator", Box::new(|next, mark| {
                let mut slots = vec![None; 64];
                slots[3] = Some(mark);
                // Two references of one type share a lane.
                slots[40] = Some(next.clone());
                slots[41] = Some(next);
                generator(slots, None)
            })),
            ("yielded value", Box::new(|next, mark| generator(vec![Some(mark)], Some(next)))),
        ]
    }

    /// The release of a list must not need stack for each link. An overflow
    /// ends the whole test program.
    fn on_a_small_stack(run: impl FnOnce() + Send + 'static) {
        std::thread::Builder::new().stack_size(128 * 1024).spawn(run).unwrap().join().unwrap();
    }

    #[test]
    fn a_long_list_of_any_container_needs_a_bounded_stack() {
        on_a_small_stack(|| {
            for (name, link) in links() {
                let mark = Rc::new(0.0);
                let mut list = object(|_| ());
                for _ in 0..LINKS { list = link(list, Value::Date(mark.clone())); }
                assert_eq!(Rc::strong_count(&mark), LINKS + 1, "{name}");
                drop(list);
                assert_eq!(Rc::strong_count(&mark), 1, "{name}");
            }
        });
    }

    #[test]
    fn lists_of_changing_containers_and_branches_release_everything_once() {
        on_a_small_stack(|| {
            let links = links();
            let mark = Rc::new(0.0);
            let mut list = object(|_| ());
            for i in 0..LINKS {
                // Each link also gets a branch deeper than one pass goes.
                let mut branch = Value::Null;
                if i % 7 == 0 {
                    for (_, link) in &links { branch = link(branch, Value::Date(mark.clone())); }
                }
                list = links[i % links.len()].1(array(vec![branch, list]), Value::Date(mark.clone()));
            }
            assert!(Rc::strong_count(&mark) > LINKS);
            drop(list);
            assert_eq!(Rc::strong_count(&mark), 1);
        });
    }

    #[test]
    fn another_owner_keeps_the_rest_of_a_list() {
        for (name, link) in links() {
            let mark = Rc::new(0.0);
            let list = |links: usize, mut list: Value| {
                for _ in 0..links { list = link(list, Value::Date(mark.clone())); }
                list
            };
            // Both sides of the shared part are longer than one pass.
            let shared = list(3 * LEVELS, object(|_| ()));
            let (first, second) = (list(2 * LEVELS, shared.clone()), list(LEVELS, shared.clone()));
            drop(shared);
            assert_eq!(Rc::strong_count(&mark), 1 + 6 * LEVELS, "{name}");
            drop(first);
            assert_eq!(Rc::strong_count(&mark), 1 + 4 * LEVELS, "{name}");
            drop(second);
            assert_eq!(Rc::strong_count(&mark), 1, "{name}");
        }
    }

    #[test]
    fn ordinary_records_need_no_work_list() {
        let mut later = Vec::new();
        let mut value = array(vec![Value::Null, object(|_| ())]);
        // The innermost record is on the last level.
        for _ in 2..LEVELS { value = array(vec![value, Value::Null, object(|_| ())]); }
        Release { levels: LEVELS, later: &mut later }.release_container(value);
        assert_eq!(later.capacity(), 0);
    }
}
