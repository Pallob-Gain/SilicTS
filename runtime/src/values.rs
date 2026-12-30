// SilicTS bounded ordinary values and shared library operations. No project license selected.
use super::object_shapes::{Properties, PropertyRef, Shapes};
use super::{release, Result, Value, MAX_STRING_BYTES, MAX_STRING_STORAGE_BYTES};
use std::cell::RefCell;
use std::rc::{Rc, Weak};

// Built-in labels have the same compile-time UTF-16 length and fingerprint as
// package literals. Returning one needs neither a heap allocation nor a scan.
macro_rules! fixed_text {
    ($text:literal) => {{
        const LABEL: crate::text::FixedString = crate::text::FixedString::from_record(
            &crate::text::FixedText::<{ $text.len() }>::new($text)
        );
        crate::Value::String(crate::Str::fixed(&LABEL))
    }};
}

// Hot JSX text and explicit scalar conversions can share the same immutable
// labels. Common integer counters need no intermediate formatting allocation.
pub(super) fn display_text(value: &Value) -> Value {
    match value {
        Value::String(_) => value.clone(),
        Value::Undefined => fixed_text!("undefined"),
        Value::Null => fixed_text!("null"),
        Value::Bool(true) => fixed_text!("true"),
        Value::Bool(false) => fixed_text!("false"),
        Value::Number(number) if *number == 0.0 => fixed_text!("0"),
        Value::Number(_) | Value::Primitive(..) => Value::String(crate::kernel::strings::numeric_text(value)),
        _ => Value::String(value.display().into()),
    }
}

// The numeric parser is shared by Number and scalar coercions. Equality
// probes and object coercion still have independent firmware gates.
#[path = "values_equality.rs"]
mod equality;
#[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
#[path = "values_regexp.rs"]
mod regular_expressions;
#[cfg(any(not(target_os = "espidf"), feature = "regexp-strings"))]
#[path = "values_regexp_strings.rs"]
mod regexp_strings;
#[path = "values_sequence.rs"]
pub(crate) mod sequence;
pub(crate) use sequence::{append_growth, machine_search};
#[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
pub(crate) use sequence::overwrite_list_element;
#[cfg(any(not(target_os = "espidf"), feature = "ssr"))]
#[path = "values_snapshot.rs"]
mod snapshot;

#[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
#[path = "values_symbols.rs"]
mod symbols;

pub(super) const MAX_CONTAINERS: usize = 1024;
pub(super) const MAX_ITEMS: usize = 65536;
const MAX_PROTOTYPES: usize = 64;
pub(super) const VALUE_BYTES: usize = std::mem::size_of::<Value>();
/// Growths decided from the storage bound before an exact rescan. The bound
/// never understates, and a bound near the pressure threshold is refreshed at
/// once. This is only a net for a growth that no one declared, which debug
/// builds report. A scan visits every container and takes a millisecond with
/// a thousand of them, so a program must not meet it often.
const BOUND_REFRESH: u16 = 8192;

#[derive(Clone, Debug)]
pub(super) struct Property {
    pub key: String,
    pub value: Value,
    pub getter: Value,
    pub setter: Value,
    pub accessor: bool,
    pub writable: bool,
    pub enumerable: bool,
    pub configurable: bool,
}
impl Property {
    pub(super) fn data(key: String, value: Value) -> Self {
        Self {
            key,
            value,
            getter: Value::Undefined,
            setter: Value::Undefined,
            accessor: false,
            writable: true,
            enumerable: true,
            configurable: true,
        }
    }
    #[inline(always)]
    pub(super) fn hand_over(&mut self, release: &mut release::Release) {
        release.slot(&mut self.value);
        release.slot(&mut self.getter);
        release.slot(&mut self.setter);
    }
    fn bytes(&self) -> usize {
        self.key.len()
            + 3 * VALUE_BYTES
            + self.value.string_bytes()
            + self.getter.string_bytes()
            + self.setter.string_bytes()
    }
}
// Fixed images with no private operations and no thread imports can
// never acquire a private edge. Keep the collector's empty iteration and
// clearing interfaces, but omit the three-word Vec from every object.
type PrivateField = (Rc<RefCell<Object>>, Value);
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-private-slots", not(feature = "threading"))))]
type PrivateSlots = Vec<PrivateField>;
#[cfg(all(target_os = "espidf", feature = "fixed-no-private-slots", not(feature = "threading")))]
use no_private::PrivateSlots;
#[cfg(all(target_os = "espidf", feature = "fixed-no-private-slots", not(feature = "threading")))]
mod no_private {
    use super::PrivateField;

    #[derive(Debug, Default)]
    pub(crate) struct PrivateSlots;
    impl PrivateSlots {
        pub(crate) fn is_empty(&self) -> bool { true }
        pub(crate) fn clear(&mut self) {}
        pub(crate) fn iter(&self) -> std::iter::Empty<&PrivateField> { std::iter::empty() }
    }
    impl<'a> IntoIterator for &'a PrivateSlots {
        type Item = &'a PrivateField;
        type IntoIter = std::iter::Empty<Self::Item>;
        fn into_iter(self) -> Self::IntoIter { self.iter() }
    }
}

#[derive(Debug, Default)]
pub(super) struct Object {
    pub properties: Properties,
    pub prototype: Option<Rc<RefCell<Object>>>,
    pub constructor: Option<Value>,
    pub private: PrivateSlots,
    #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
    pub symbols: Option<Box<Vec<(u8, Property)>>>,
}
impl Drop for Object {
    fn drop(&mut self) { release::contents(|release| self.hand_over(release)); }
}
impl Object {
    fn new(properties: Properties, prototype: Option<Rc<RefCell<Object>>>) -> Self {
        Self {
            properties,
            prototype,
            constructor: None,
            private: PrivateSlots::default(),
            #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
            symbols: None,
        }
    }
    pub(super) fn hand_over(&mut self, release: &mut release::Release) {
        self.properties.hand_over(release);
        if let Some(prototype) = self.prototype.take() { release.value(Value::Object(prototype)); }
        if let Some(constructor) = &mut self.constructor { release.slot(constructor); }
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-private-slots", not(feature = "threading"))))]
        while let Some((brand, value)) = self.private.pop() {
            release.value(Value::Object(brand));
            release.value(value);
        }
        #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
        if let Some(symbols) = &mut self.symbols {
            for (_, property) in symbols.iter_mut() { property.hand_over(release); }
        }
    }
    // Packed words cannot own managed values. The hidden metadata still can.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn scalar_leaf(&self) -> bool {
        #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
        if self.symbols.is_some() {
            return false;
        }
        self.properties.is_packed() && self.prototype.is_none()
            && self.constructor.is_none() && self.private.is_empty()
    }
    #[cfg(not(any(not(target_os="espidf"),feature="iterator-protocols")))]
    pub(crate) fn symbol_storage_bytes(&self)->usize { 0 }
    pub(super) fn is_class(&self) -> bool {
        matches!(self.constructor, Some(Value::Callable(_) | Value::Null))
    }
    // Undefined marks an explicit null prototype. A class has a callable
    // initializer, or Null when only its static identity can be observed.
    // A u32 belongs to a prototype, never a constructor. It identifies
    // the defining class without adding any bytes to ordinary instances.
    pub(super) fn has_implicit_prototype(&self) -> bool {
        matches!(self.constructor, None | Some(Value::Primitive(..)))
    }
}
// Retain the pre-shape logical allocation charge independently of physical storage.
#[allow(dead_code)]
struct LegacyObjectCharge {
    properties: Vec<Property>,
    prototype: Option<Rc<RefCell<Object>>>,
    constructor: Option<Value>,
    private: Vec<(Rc<RefCell<Object>>, Value)>,
}
const OBJECT_BYTES: usize = std::mem::size_of::<LegacyObjectCharge>();

// Before inlining, the Packed variant alone required two more words
// than the Vec in LegacyObjectCharge. Do not grow ordinary MCU objects.
#[cfg(all(target_os = "espidf", feature = "rooted-fields",
    feature = "fixed-no-private-slots", not(any(feature = "threading", feature = "bigint"))))]
const _: () = {
    // LegacyObjectCharge also predates the optional symbol table.
    let words = 2 + (cfg!(feature = "iterator-protocols") as usize);
    assert!(std::mem::size_of::<Object>() <= OBJECT_BYTES + words * std::mem::size_of::<usize>());
};

#[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
pub(super) fn flat_json_charge(fields: usize, text_and_keys: usize) -> usize {
    OBJECT_BYTES + 3 * VALUE_BYTES * fields + text_and_keys
}
// Every parsed container consumes an opening delimiter. Every property
// has a distinct colon and every array item consumes at least one byte.
// Key and value text together cannot expand past their JSON spelling.
// Overcount all four categories, including overwritten duplicate keys,
// to cover transient growth on malformed input as well as retained data.
#[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
pub(super) fn raw_json_growth(input: usize) -> usize {
    input.saturating_mul(OBJECT_BYTES + std::mem::size_of::<Array>() + 4 * VALUE_BYTES + 1)
}

#[derive(Debug, Default)]
pub(super) struct Array {
    pub items: Vec<Option<Value>>,
    #[cfg(any(not(target_os = "espidf"), feature = "regexp", feature = "iterator-protocols"))]
    pub named_properties: Option<Rc<RefCell<Object>>>,
}
impl From<Vec<Option<Value>>> for Array {
    fn from(items: Vec<Option<Value>>) -> Self {
        Self {
            items,
            #[cfg(any(not(target_os = "espidf"), feature = "regexp", feature = "iterator-protocols"))]
            named_properties: None,
        }
    }
}
impl Drop for Array {
    fn drop(&mut self) { release::contents(|release| self.hand_over(release)); }
}
impl Array {
    pub(super) fn hand_over(&mut self, release: &mut release::Release) {
        for item in self.items.iter_mut().flatten() { release.slot(item); }
        #[cfg(any(not(target_os = "espidf"), feature = "regexp", feature = "iterator-protocols"))]
        if let Some(properties) = self.named_properties.take() { release.value(Value::Object(properties)); }
    }
}
// Flat shapes that recent untyped JSON produced, most recent first. Every key
// is literal text without an escape. Weak entries extend no shape's lifetime.
#[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
#[derive(Default)]
struct JsonShapes([Option<Weak<super::object_shapes::Shape>>; 4]);

#[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
impl JsonShapes {
    fn promote(&mut self, index: usize) {
        let entry = self.0[index].take();
        for i in (0..index).rev() { self.0[i + 1] = self.0[i].take(); }
        self.0[0] = entry;
    }

    // Replace the least recently used entry unless this shape is present.
    // Shapes from the incremental builder may still hold escaped names.
    fn remember(&mut self, shape: &Rc<super::object_shapes::Shape>, literal: bool) {
        let present = self.0.iter().position(|entry| entry.as_ref()
            .is_some_and(|weak| std::ptr::eq(weak.as_ptr(), Rc::as_ptr(shape))));
        if let Some(index) = present {
            if index != 0 { self.promote(index); }
            return;
        }
        if !literal && shape.keys().iter().any(|key| key.bytes().any(|b| matches!(b, 0..=31 | b'"' | b'\\'))) {
            return;
        }
        let last = self.0.len() - 1;
        self.0[last] = Some(Rc::downgrade(shape));
        self.promote(last);
    }
}

#[derive(Default)]
pub(super) struct Registry {
    pub(super) allocations: u64,
    #[cfg(any(not(target_os="espidf"),feature="iterator-protocols"))]
    iterator_methods: Vec<Option<Rc<super::async_state::Callable>>>,
    shapes: Shapes,
    #[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
    json_shapes: JsonShapes,
    #[cfg(feature = "reuse-json-block")]
    json_spare: Option<(Rc<RefCell<Object>>, Vec<Value>)>,
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    json_body: Option<crate::Str>,
    pub(super) gc_requested: super::gc::Request,
    // Enabled only during callback-free synchronous builders (JSON, SSR snapshots,
    // and typed native replies). Mutations charge growth before changing storage.
    json_storage_bound: std::cell::Cell<Option<usize>>,
    // An O(1) upper bound on storage_bytes() for the runtime's owner quota
    // bound. Each exact scan resets it and check_growth adds every declared
    // growth, so it can only overstate until the next scan. Growth that skipped
    // check_growth would already escape the quota itself.
    storage_bound: std::cell::Cell<Option<usize>>,
    // Growths decided from the bound since the last exact scan. A periodic
    // exact refresh keeps any undeclared growth path from going unnoticed.
    bound_growths: std::cell::Cell<u16>,
    #[cfg(test)]
    storage_scans: std::cell::Cell<usize>,
    // Tests compare bound decisions against an exact scan on every growth.
    #[cfg(test)]
    exact_growth: std::cell::Cell<bool>,
    // One weak list for exact quotas and reset. Only the prefix seeds the
    // cycle collector. The suffix is packed scalar records without any edges.
    pub(super) objects: Vec<Weak<RefCell<Object>>>,
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    scalar_tail: usize,
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    heap: super::typed::heap::Heap,
    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    lists: super::typed::list::Lists,
    pub(super) arrays: Vec<Weak<RefCell<Array>>>,
    pub(super) tables: Vec<Weak<RefCell<super::collections::Table>>>,
    pub(super) iterators: Vec<Weak<RefCell<super::collections::Iterator>>>,
    #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
    regexps: Vec<Weak<RefCell<super::regexp::Instance>>>,
    #[cfg(any(not(target_os = "espidf"), feature = "regexp-strings"))]
    regexp_plans: Vec<Weak<RefCell<super::regexp_strings::ReplacePlan>>>,
}

// The list and ordinary array arms share logic. Give LLVM a constant
// choice whenever only one of the operations exists in fixed firmware.
const ARRAY_PUSH: bool = !cfg!(all(target_os = "espidf", feature = "fixed-no-array-push"));
const ARRAY_POP: bool = !cfg!(all(target_os = "espidf", feature = "fixed-no-array-pop"));
const ARRAY_SHIFT: bool = !cfg!(all(target_os = "espidf", feature = "fixed-no-array-shift"));
const ARRAY_UNSHIFT: bool = !cfg!(all(target_os = "espidf", feature = "fixed-no-array-unshift"));

pub fn valid_value_operation(op: usize, count: usize) -> bool {
    // A checked package must not admit selectors whose implementation was omitted.
    // The same guard protects live fixed-AOT dispatch after trusted build validation.
    if cfg!(all(target_os = "espidf", feature = "fixed-no-object-new")) && op == 0
        || cfg!(all(target_os = "espidf", feature = "fixed-no-property-get")) && op == 1
        || cfg!(all(target_os = "espidf", feature = "fixed-no-property-set")) && op == 2
        || cfg!(all(target_os = "espidf", feature = "fixed-no-accessor-probes")) && (18..=19).contains(&op)
        || cfg!(all(target_os = "espidf", feature = "fixed-no-bitwise")) && (37..=43).contains(&op)
        || !ARRAY_PUSH && op == 6
        || !ARRAY_POP && op == 7
        || !ARRAY_SHIFT && op == 8
        || !ARRAY_UNSHIFT && op == 9
        || cfg!(all(target_os = "espidf", feature = "fixed-no-array-slice")) && op == 10
        || cfg!(all(target_os = "espidf", feature = "fixed-no-array-splice")) && op == 11
        || cfg!(all(target_os = "espidf", feature = "fixed-no-array-search")) && matches!(op, 12 | 13)
        || cfg!(all(target_os = "espidf", feature = "fixed-no-array-join")) && op == 14
        || cfg!(all(target_os = "espidf", feature = "fixed-no-array-reverse")) && op == 15
        || cfg!(all(target_os = "espidf", feature = "fixed-no-array-concat")) && op == 16
        || cfg!(all(target_os = "espidf", feature = "fixed-no-pow")) && op == 44
        || cfg!(all(target_os = "espidf", feature = "fixed-no-string-methods")) && (64..=79).contains(&op)
        || cfg!(all(target_os = "espidf", feature = "fixed-no-math")) && (96..=115).contains(&op)
        || cfg!(all(target_os = "espidf", feature = "fixed-no-math-rounding")) && (97..=100).contains(&op)
        || cfg!(all(target_os = "espidf", feature = "fixed-no-math-sqrt")) && op == 103
        || cfg!(all(target_os = "espidf", feature = "fixed-no-math-trig")) && matches!(op, 105 | 106)
        || cfg!(all(target_os = "espidf", feature = "fixed-no-math-tan")) && op == 107
        || cfg!(all(target_os = "espidf", feature = "fixed-no-math-log")) && op == 108
        || cfg!(all(target_os = "espidf", feature = "fixed-no-math-exp")) && op == 109
        || cfg!(all(target_os = "espidf", feature = "fixed-no-math-parse-int")) && op == 114
        || cfg!(all(target_os = "espidf", feature = "fixed-no-math-parse-float")) && op == 115
        || cfg!(all(target_os = "espidf", feature = "fixed-no-collections")) && matches!(op, 160..=179 | 214..=217)
        || (200..=207).contains(&op)
        && !cfg!(any(not(target_os = "espidf"), feature = "regexp-strings"))
        || matches!(op, 209 | 210) && !cfg!(any(not(target_os = "espidf"), feature = "json-decode"))
        || op == 128 && !cfg!(any(not(target_os = "espidf"), feature = "json-stringify"))
        || op == 129 && !cfg!(any(not(target_os = "espidf"), feature = "json-parse"))
        || matches!(op, 212 | 213 | 219) && !cfg!(any(not(target_os = "espidf"), feature = "number-lists"))
        || op == 211 && !cfg!(any(not(target_os = "espidf"), feature = "string-switch"))
        || op == 208 && !cfg!(any(not(target_os = "espidf"), feature = "packed-records"))
        || (220..=224).contains(&op)
            && !cfg!(any(not(target_os = "espidf"), feature = "iterator-protocols"))
    {
        return false;
    }
    match op {
        200 | 201 | 204..=206 | 209..=211 | 213 => count == 2,
        202 | 203 => count == 3,
        212 => count <= 1,
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        219 => matches!(count, 1 | 2),
        225 => matches!(count, 2 | 3),
        #[cfg(any(not(target_os = "espidf"), feature = "numeric-parse"))]
        226..=233 => matches!(count, 1 | 2),
        #[cfg(any(not(target_os = "espidf"), feature = "numeric-parse"))]
        234 | 235 => count == 1,
        #[cfg(any(not(target_os = "espidf"), feature = "text-cursor"))]
        236 => count == 1,
        #[cfg(any(not(target_os = "espidf"), feature = "text-cursor"))]
        237 => count == 2,
        207 => count == 1,
        208 | 220..=224 => count == 1,
        0
        | 7
        | 8
        | 15
        | 29
        | 32..=33
        | 40
        | 47
        | 96..=100
        | 103..=109
        | 111..=113
        | 115
        | 128..=129
        | 133 => count == 1,
        1
        | 14
        | 18
        | 19
        | 37..=39
        | 41..=44
        | 110
        | 114
        | 130..=131 => count == 2,
        2 | 10 | 12..=13 => count == 3,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-length")))]
        64 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-index")))]
        65..=66 => count == 2,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-slice")))]
        67..=68 => count == 3,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-search")))]
        69..=72 => count == 3,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-trim")))]
        73 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-lowercase")))]
        74 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-uppercase")))]
        75 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-split")))]
        76 => count == 3,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-replace")))]
        77 => count == 3,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-repeat")))]
        78 => count == 2,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-from-char-code")))]
        79 => count <= 32,
        // Match the fixed dispatcher arm for arm. No extra runtime check
        // is needed when just one selector in a family is omitted.
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-has")))]
        3 => count == 2,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-keys")))]
        4 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-assign")))]
        17 => (1..=32).contains(&count),
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-accessor-definition")))]
        20 => count == 4 || count == 6,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-prototype-get")))]
        21 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-prototype-set")))]
        22 => count == 2,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-prototype-test")))]
        23 => count == 2,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-define")))]
        24 => count == 6,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-delete")))]
        25 => count == 2,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-ops")))]
        26 => count == 3 || count == 4,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-ops")))]
        27 | 28 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id")))]
        218 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-private-slots")))]
        30 | 45 => count == 3,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-private-slots")))]
        31 | 46 => count == 2,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-typeof")))]
        34 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-to-number")))]
        35 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-to-string")))]
        36 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-has-own")))]
        48 => count == 2,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-object-create")))]
        132 => count == 1,
        5 | 101 | 102 => count <= 32,
        6 | 9 | 16 => (1..=32).contains(&count),
        11 => (3..=32).contains(&count),
        134 | 138 | 192 => count == 1,
        135..=137 | 139 => count == 2,
        193..=196 => count == 2,
        160..=179 | 214..=217 => super::collections::valid_operation(op, count),
        _ => false,
    }
}

/// Operations that can add retained container storage need the combined heap
/// budget before execution. Reads/scalar results do not: their returned string
/// payload is checked when assigned to a register. Default to requiring a budget
/// so new operations cannot silently bypass their allocation checks.
pub(super) fn needs_storage_budget(op: usize) -> bool {
    !matches!(
        op,
        1 | 3 | 7 | 8 | 12..=15 | 18 | 19 | 21..=23 | 25 | 27..=29
            | 31..=44 | 46..=48 | 64..=75 | 77..=79 | 96..=115 | 128
            | 130..=131 | 133..=139
            | 161 | 163..=166 | 169..=172 | 175..=179 | 211 | 213 | 215 | 217 | 218 | 226..=237
    )
}

/// The most that an operation with a size known in advance adds to ordinary
/// value storage. None for every other operation and for invalid operands.
pub(super) fn allocation_growth(op: usize, args: &[&Value]) -> Option<usize> {
    match op {
        0 => Some(OBJECT_BYTES),
        5 => Some(std::mem::size_of::<Array>()
            + args.iter().map(|value| VALUE_BYTES + value.string_bytes()).sum::<usize>()),
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        212 | 219 => match args.get(usize::from(op == 219)) {
            None => Some(super::typed::list::cost(0)),
            Some(Value::Primitive(6, bits)) if bits.0 <= MAX_ITEMS as u64 =>
                Some(super::typed::list::cost(bits.0 as usize)),
            _ => None,
        },
        _ => None,
    }
}

// Read the scalar or mixed layout, or the prototype's hidden slot, by reference.
// Neither ID depends on the writable "constructor" property.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id")))]
#[inline]
pub(super) fn class_id(value: &Value) -> Result<u32> {
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    if let Value::Heap(record) = value {
        let id = record.class_id();
        if id != 0 { return Ok(u32::from(id)); }
    }
    if let Value::Object(owner) = value {
        let object = owner.borrow();
        if let Some(proto) = &object.prototype {
            if let Some(Value::Primitive(5, tag)) = proto.borrow().constructor {
                if tag.0 != 0 { return Ok(tag.0 as u32); }
            }
        } else {
            let id = object.properties.class_id();
            if id != 0 { return Ok(u32::from(id)); }
        }
    }
    Err(super::typed::panic::typed_violation())
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id")))]
#[inline]
pub(super) fn class_tag(value: &Value) -> Result<Value> {
    class_id(value).map(|id| Value::Number(f64::from(id)))
}

#[test]
fn class_ids_are_checked_immutable_and_separate_from_ordinary_properties() {
    let mut registry = Registry::default();
    let prototype = registry.new_object(None, 0).unwrap();
    let child = registry.new_object(Some(object(&prototype).unwrap().clone()), 0).unwrap();
    assert!(class_tag(&child).is_err());
    for id in [0.0, -1.0, 0.5, f64::INFINITY, f64::NAN, u32::MAX as f64 + 1.0] {
        assert!(registry.operation(26, &[&Value::Null, &prototype, &Value::Null, &Value::Number(id)], 0).is_err());
    }
    let tag = Value::Number(u32::MAX as f64);
    let definition = [&Value::Null, &prototype, &Value::Null, &tag];
    registry.operation(26, &definition, 0).unwrap();
    assert!(registry.operation(26, &definition, 0).is_err());
    assert!(registry.operation(27, &[&prototype], 0).is_err());
    registry.set_key(&prototype, "constructor", Value::Number(7.0), 0).unwrap();
    registry.set_key(&child, "constructor", Value::Number(8.0), 0).unwrap();
    assert_eq!(class_id(&child).unwrap(), u32::MAX);
    assert!(matches!(class_tag(&child), Ok(Value::Number(n)) if n == u32::MAX as f64));
    assert!(!object(&prototype).unwrap().borrow().is_class());
    registry.operation(22, &[&prototype, &Value::Null], 0).unwrap();
    assert_eq!(class_id(&child).unwrap(), u32::MAX);
    assert!(registry.operation(26, &definition, 0).is_err());
}

pub(super) fn truthy(value: &Value) -> bool {
    match value {
        Value::Undefined | Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(v) => *v != 0.0 && !v.is_nan(),
        Value::Primitive(k, bits) => bits.unpack(*k).truthy(),
        #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
        Value::BigInt(v) => !v.is_zero(),
        Value::String(v) => !v.is_empty(),
        _ => true,
    }
}
fn string(value: &Value) -> Result<&str> {
    if let Value::String(value) = value {
        Ok(value)
    } else {
        Err("expected a string".into())
    }
}
#[cfg(any(
    not(target_os = "espidf"),
    feature = "bigint",
    feature = "regexp",
    feature = "numeric-updates"
))]
pub(super) use number as scalar_number;

pub(super) fn number(value: &Value) -> Result<f64> {
    Ok(match value {
        Value::Number(v) => *v,
        Value::Primitive(k, bits) => bits.unpack(*k).lossless_number()?,
        Value::Undefined => f64::NAN,
        Value::Null => 0.0,
        Value::Bool(v) => f64::from(*v),
        Value::String(v) => equality::string_number(v),
        _ => return Err("numeric conversion of objects is unsupported".into()),
    })
}
fn integer(value: &Value) -> Result<f64> {
    let n = number(value)?;
    Ok(if n.is_nan() || n == 0.0 {
        0.0
    } else {
        n.trunc()
    })
}
fn uint32(value: &Value) -> Result<u32> {
    let n = number(value)?;
    Ok(if !n.is_finite() || n == 0.0 {
        0
    } else {
        n.trunc().rem_euclid(4294967296.0) as u32
    })
}
fn key(value: &Value) -> Result<String> {
    key_ref(value).map(std::borrow::Cow::into_owned)
}
/// The key of a read: string keys are borrowed, which saves an allocation on
/// every ordinary property lookup.
fn key_ref(value: &Value) -> Result<std::borrow::Cow<'_, str>> {
    match value {
        Value::String(v) => Ok(std::borrow::Cow::Borrowed(v)),
        Value::Number(_) | Value::Primitive(..) => Ok(std::borrow::Cow::Owned(value.display())),
        _ => Err("property keys require strings or numbers".into()),
    }
}
fn array(value: &Value) -> Result<&Rc<RefCell<Array>>> {
    if let Value::Array(v) = value {
        Ok(v)
    } else {
        Err("operation requires an ordinary array".into())
    }
}
fn object(value: &Value) -> Result<&Rc<RefCell<Object>>> {
    if let Value::Object(v) = value {
        Ok(v)
    } else {
        Err("operation requires an object".into())
    }
}
pub(super) fn array_index(key: &str) -> Option<usize> {
    // Accept canonical decimal spellings without formatting a second string.
    if key == "0" {
        return Some(0);
    }
    if !matches!(key.as_bytes().first(), Some(b'1'..=b'9')) {
        return None;
    }
    key.parse::<u32>().ok().filter(|&n| n != u32::MAX).map(|n| n as usize)
}

// Canonical numeric array keys never need an allocated intermediate string.
// Keep non-indices on the ordinary path so its validation and errors remain
// identical (including fractional, negative and non-finite property keys).
pub(super) fn numeric_array_index(key: &Value) -> Option<usize> {
    let number = match key {
        Value::Number(number) => *number,
        Value::Primitive(k, bits) if *k <= 8 => {
            return bits.unpack(*k).integer_index().filter(|&i| i < u32::MAX as usize);
        }
        // Wide f32 integers can use a shorter decimal spelling that differs
        // from their exact integer value. Preserve the existing key spelling.
        Value::Primitive(k, bits) if *k != 9 => bits.unpack(*k).float(),
        _ => return None,
    };
    if !(0.0..u32::MAX as f64).contains(&number) {
        return None;
    }
    let index = number as u32;
    (index as f64 == number).then_some(index as usize)
}

/// A guarded replacement whose slot is already included in retained storage.
/// Committing it cannot add payload bytes or introduce a cycle. The Machine
/// must check its current combined storage bound before committing; this is not
/// a general allocation bypass and must not be used for growing array writes.
pub(super) struct ScalarArrayStore<'a> {
    array: &'a Rc<RefCell<Array>>,
    index: usize,
    value: &'a Value,
}

impl ScalarArrayStore<'_> {
    pub(super) fn commit(self) -> Value {
        let value = self.value;
        self.commit_no_result();
        value.clone()
    }

    pub(super) fn commit_no_result(self) {
        self.array.borrow_mut().items[self.index] = Some(self.value.clone());
    }
}

pub(super) fn scalar_array_store<'a>(args: &[&'a Value]) -> Option<ScalarArrayStore<'a>> {
    let [Value::Array(array), key, value] = args else {
        return None;
    };
    match value {
        Value::Undefined | Value::Null | Value::Bool(_) | Value::Number(_) | Value::Primitive(..) => {}
        // A sealed scalar body has no children. Construction already charged
        // the owner for its storage. This slot merely holds another alias.
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        Value::Heap(_) => {}
        _ => return None,
    }
    let index = if let Value::String(key) = key {
        array_index(key)?
    } else {
        numeric_array_index(key)?
    };
    if index >= array.borrow().items.len() {
        return None;
    }
    Some(ScalarArrayStore {
        array,
        index,
        value,
    })
}
/// A write to one existing own data slot whose direct payload cannot grow.
/// Descriptor flags and prototype/accessor semantics stay unchanged. The caller
/// must validate its combined live-storage bound before committing this guard.
pub(super) struct ExistingDataStore<'a> {
    object: &'a Rc<RefCell<Object>>,
    index: usize,
    value: &'a Value,
}
impl ExistingDataStore<'_> {
    pub(super) fn commit(self) -> Value {
        self.object.borrow_mut().properties.set_value(self.index, self.value.clone());
        self.value.clone()
    }
}
pub(super) fn existing_data_store<'a>(args: &[&'a Value]) -> Option<ExistingDataStore<'a>> {
    let [Value::Object(object), Value::String(key), value] = args else {
        return None;
    };
    if key.len() > MAX_STRING_BYTES
        || !matches!(
            value,
            Value::Undefined
                | Value::Null
                | Value::Bool(_)
                | Value::Number(_)
                | Value::Primitive(..)
                | Value::String(_)
        )
        || value.string_bytes() > MAX_STRING_BYTES
    {
        return None;
    }
    let borrowed = object.try_borrow().ok()?;
    let index = borrowed
        .properties
        .iter()
        .position(|property| property.key == *key)?;
    // This guard commits without the registry. A kind change can leave
    // packed storage, so let the registered mutation path handle it.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    if borrowed.properties.is_packed() {
        let kind = match value {
            Value::Primitive(k, _) => *k,
            Value::Number(_) => 11,
            Value::Bool(_) => 12,
            _ => return None,
        };
        if !borrowed.properties.scalar_kind_at(index, kind) {
            return None;
        }
    }
    if !borrowed.properties.permits_write(Some(index), value, None) {
        return None;
    }
    let property = borrowed.properties.get(index)?;
    if property.accessor
        || !property.writable
        || value.string_bytes() > property.value.string_bytes()
    {
        return None;
    }
    Some(ExistingDataStore {
        object,
        index,
        value,
    })
}

fn relative(value: &Value, len: usize, default: usize) -> Result<usize> {
    if matches!(value, Value::Undefined) {
        return Ok(default);
    }
    let n = offset(value)?;
    Ok(if n < 0 {
        (len as i64).saturating_add(n).max(0) as usize
    } else {
        n.min(len as i64) as usize
    })
}
/// `integer`, with values beyond every length limited to the range of i64.
fn offset(value: &Value) -> Result<i64> {
    if let Value::Primitive(k, bits) = value {
        if let Some(n) = bits.unpack(*k).narrow() {
            return Ok(n);
        }
    }
    let n = super::primitives::whole(number(value)?).0;
    Ok(n.clamp(i64::MIN.into(), i64::MAX.into()) as i64)
}
fn property<T>(
    value: &Rc<RefCell<Object>>,
    key: &str,
    read: impl FnOnce(PropertyRef<'_>) -> T,
) -> Result<Option<T>> {
    let mut current = Some(value.clone());
    for _ in 0..MAX_PROTOTYPES {
        let Some(node) = current else {
            return Ok(None);
        };
        let node = node
            .try_borrow()
            .map_err(|_| "object is already borrowed")?;
        if let Some(index) = node.properties.find(key) {
            let p = node.properties.get(index).unwrap();
            // Read only the requested field. Cloning a whole descriptor here
            // also copied its key and value during mere getter/existence checks.
            return Ok(Some(read(p)));
        }
        current = node.prototype.clone();
    }
    Err("prototype chain exceeds 64 levels".into())
}

impl Registry {
    #[cfg(all(target_os = "espidf", not(feature = "ssr")))]
    pub(super) fn snapshot(&mut self, _value: &Value, _other: usize) -> Result<Value> {
        Err("SSR snapshot is unavailable in this firmware".into())
    }

    /// A synchronous, callback-free builder may reuse a conservative heap bound,
    /// seeded from the registry's maintained bound without a scan. Pass the
    /// same external/active `other` budget to every nested mutation. Exact
    /// scans still precede pressure/limit decisions; no scoped bound escapes the
    /// operation, including errors. Do not poll/settle native jobs in this scope.
    pub(super) fn with_storage_scope<T>(
        &mut self,
        operation: impl FnOnce(&mut Self) -> Result<T>,
    ) -> Result<T> {
        if self.json_storage_bound.get().is_some() {
            // Nested builders share their enclosing synchronous budget scope.
            return operation(self);
        }
        let previous = self.json_storage_bound.replace(Some(self.storage_bound()));
        let result = operation(self);
        self.json_storage_bound.set(previous);
        result
    }

    pub(super) fn cached_property_slot(
        &mut self,
        object: &Object,
        key: &str,
        function: u32,
        pc: u32,
    ) -> Option<usize> {
        self.shapes
            .cached_slot(&object.properties, key, function, pc)
    }
    #[cfg(not(any(not(target_os="espidf"),feature="iterator-protocols")))]
    fn iterator_method_storage(&self)->usize {0}
    pub fn storage_bytes(&self) -> usize {
        #[cfg(test)]
        self.storage_scans.set(self.storage_scans.get() + 1);
        let bytes = self.scan_storage_bytes();
        self.storage_bound.set(Some(bytes));
        self.bound_growths.set(0);
        bytes
    }
    /// An upper bound on storage_bytes(), exact after a scan and raised by
    /// check_growth since. Quota decisions near a limit still need the exact
    /// figure; this one serves the runtime's conservative owner bound.
    pub(super) fn storage_bound(&self) -> usize {
        match self.storage_bound.get() {
            Some(bound) => {
                debug_assert!(
                    bound >= self.scan_storage_bytes(),
                    "ordinary value storage grew without check_growth"
                );
                bound
            }
            None => self.storage_bytes(),
        }
    }
    /// Drop the bound after storage was released wholesale, as by a collection.
    pub(super) fn forget_storage_bound(&self) {
        self.storage_bound.set(None);
    }
    fn scan_storage_bytes(&self) -> usize {
        let objects = self
            .objects
            .iter()
            .filter_map(Weak::upgrade)
            .map(|o| {
                let o = o.borrow();
                OBJECT_BYTES
                    + o.properties.storage_bytes()
                    + o.symbol_storage_bytes()
                    + o.private
                        .iter()
                        .map(|(_, value)| {
                            VALUE_BYTES
                                + std::mem::size_of::<Rc<RefCell<Object>>>()
                                + value.string_bytes()
                        })
                        .sum::<usize>()
            })
            .sum::<usize>();
        #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
        let regexps = self
            .regexps
            .iter()
            .filter_map(Weak::upgrade)
            .map(|value| value.borrow().storage_bytes())
            .sum::<usize>();
        #[cfg(not(any(not(target_os = "espidf"), feature = "regexp")))]
        let regexps = 0;
        #[cfg(any(not(target_os = "espidf"), feature = "regexp-strings"))]
        let plans = self.regexp_plans.iter().filter_map(Weak::upgrade)
            .map(|plan| plan.borrow().storage_bytes()).sum::<usize>();
        #[cfg(not(any(not(target_os = "espidf"), feature = "regexp-strings")))]
        let plans = 0;
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        let objects = objects + self.heap.bytes();
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        let objects = objects + self.lists.bytes();
        objects
            + self.iterator_method_storage()
            + plans
            + regexps
            + self
                .arrays
                .iter()
                .filter_map(Weak::upgrade)
                .map(|a| {
                    let a = a.borrow();
                    std::mem::size_of::<Array>()
                        + a.items.len() * VALUE_BYTES
                        + a.items
                            .iter()
                            .flatten()
                            .map(Value::string_bytes)
                            .sum::<usize>()
                })
                .sum::<usize>()
            + self
                .tables
                .iter()
                .filter_map(Weak::upgrade)
                .map(|table| table.borrow().storage_bytes())
                .sum::<usize>()
            + self
                .iterators
                .iter()
                .filter_map(Weak::upgrade)
                .map(|iterator| iterator.borrow().storage_bytes())
                .sum::<usize>()
    }
    #[cfg(test)]
    fn exact_growth(&self) -> bool {
        self.exact_growth.get()
    }
    #[cfg(not(test))]
    #[inline(always)]
    fn exact_growth(&self) -> bool {
        false
    }
    // The caller includes the registry, frame, suspended owners and fresh
    // external charges in used. Never scan here: a reserved table row is
    // borrowed mutably. A refusal precedes any accounting or table writes.
    #[inline]
    pub(super) fn charge_reserved_row(&self, used: usize, growth: usize) -> bool {
        self.charge_reserved_rows(used, growth, 1)
    }

    #[inline]
    pub(super) fn charge_reserved_rows(&self, used: usize, growth: usize, steps: u16) -> bool {
        if used.saturating_add(growth) >= MAX_STRING_STORAGE_BYTES * 3 / 4
            || self.exact_growth() || self.json_storage_bound.get().is_some()
        {
            return false;
        }
        if growth != 0 {
            self.storage_bound.set(self.storage_bound.get().map(|n| n.saturating_add(growth)));
            self.bound_growths.set(self.bound_growths.get().saturating_add(steps));
        }
        true
    }
    /// Charge `additional` retained bytes against the 4 MiB quota, with `other`
    /// bytes held outside this registry. Below the 3/4 pressure threshold an
    /// upper bound decides exactly as the exact total would: neither requests a
    /// collection nor fails. Only growth near the threshold, and one growth in
    /// BOUND_REFRESH, scans the heap.
    pub(super) fn check_growth(&self, additional: usize, other: usize) -> Result<()> {
        const PRESSURE: usize = MAX_STRING_STORAGE_BYTES * 3 / 4;
        // Duplicate JSON keys can release strings or entire subtrees, and other
        // releases are never subtracted, so both cached totals only overstate.
        // Refresh before either the pressure threshold or quota could change
        // observable behavior.
        let retained = match self.json_storage_bound.get().or(self.storage_bound.get()) {
            Some(bound)
                if self.bound_growths.get() < BOUND_REFRESH
                    && bound.saturating_add(other).saturating_add(additional) < PRESSURE
                    && !self.exact_growth() =>
            {
                self.bound_growths.set(self.bound_growths.get() + 1);
                // The exact total is no larger, so it would also stay below the
                // threshold: no collection request and no quota error.
                #[cfg(debug_assertions)]
                {
                    let exact = self.scan_storage_bytes();
                    debug_assert!(
                        bound >= exact,
                        "ordinary value storage grew without check_growth"
                    );
                    debug_assert!(
                        exact.saturating_add(other).saturating_add(additional) < PRESSURE
                    );
                }
                bound
            }
            _ => self.storage_bytes(),
        };
        let next_bound = retained.saturating_add(additional);
        self.storage_bound
            .set(self.storage_bound.get().map(|bound| bound.saturating_add(additional)));
        let total = next_bound.saturating_add(other);
        if self.json_storage_bound.get().is_some() {
            self.json_storage_bound.set(Some(next_bound));
        }
        // Rewriting existing storage does not add pressure. Keep the quota
        // check below unconditional, including for zero-growth mutations.
        if additional != 0 && total >= MAX_STRING_STORAGE_BYTES * 3 / 4 {
            self.gc_requested.set(true);
        }
        if additional > MAX_STRING_STORAGE_BYTES || total > MAX_STRING_STORAGE_BYTES {
            Err("managed value storage exceeds 4 MiB".into())
        } else {
            Ok(())
        }
    }
    #[cfg(not(target_os = "espidf"))]
    pub(super) fn disposal_probe(&self) -> impl Fn() -> Result<()> + 'static {
        let records = self.heap.disposal_probe();
        let lists = self.lists.disposal_probe();
        let objects = self.objects.clone();
        let arrays = self.arrays.clone();
        let tables = self.tables.clone();
        let iterators = self.iterators.clone();
        let patterns = self.regexps.clone();
        let replacements = self.regexp_plans.clone();
        move || {
            fn live<T>(entries: &[Weak<T>]) -> usize {
                entries.iter().filter(|entry| entry.strong_count() != 0).count()
            }
            let (rows, row_bytes) = records();
            let (vectors, list_bytes) = lists();
            let containers = live(&objects) + live(&arrays) + live(&tables)
                + live(&iterators) + live(&patterns) + live(&replacements);
            if (rows, row_bytes, vectors, list_bytes, containers) != (0, 0, 0, 0, 0) {
                return Err(format!("typed disposal retained {rows} scalar records ({row_bytes} B), \
                    {vectors} numeric lists ({list_bytes} B), {containers} registered containers"));
            }
            Ok(())
        }
    }

    pub(super) fn object_count(&self) -> usize {
        let count = self.objects.len();
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        let count = count + self.heap.live();
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        let count = count + self.lists.live();
        count
    }

    // Include weak leaf registries in quota headroom even though they cannot
    // close a cycle. The count is conservative until room() prunes dead slots.
    pub(super) fn container_slots(&self) -> usize {
        let slots = self.object_count() + self.arrays.len() + self.tables.len() + self.iterators.len();
        #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
        let slots = slots + self.regexps.len();
        #[cfg(any(not(target_os = "espidf"), feature = "regexp-strings"))]
        let slots = slots + self.regexp_plans.len();
        slots
    }

    // One more container changes no admission or collection decision.
    #[cfg(any(not(target_os = "espidf"), all(feature = "json-stringify", feature = "packed-records")))]
    pub(super) fn literal_room(&self) -> bool {
        let limit = super::gc::CONTAINER_PRESSURE - 1;
        self.container_slots() < limit
    }

    pub(super) fn tracked_objects(&self) -> &[Weak<RefCell<Object>>] {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if self.scalar_tail != 0 {
            return &self.objects[..self.objects.len() - self.scalar_tail];
        }
        &self.objects
    }

    pub(super) fn prune_objects(&mut self) {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if self.scalar_tail != 0 {
            // retain preserves relative order within both partitions.
            let start = self.objects.len() - self.scalar_tail;
            let mut index = 0;
            let mut kept = 0;
            self.objects.retain(|object| {
                let live = object.strong_count() != 0;
                kept += usize::from(live && index >= start);
                index += 1;
                live
            });
            self.scalar_tail = kept;
            return;
        }
        self.objects.retain(|v| v.strong_count() > 0);
    }

    fn register_object(&mut self, object: &Rc<RefCell<Object>>) {
        self.objects.push(Rc::downgrade(object));
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if self.scalar_tail != 0 {
            let last = self.objects.len() - 1;
            self.objects.swap(last - self.scalar_tail, last);
        }
        self.allocations = self.allocations.saturating_add(1);
    }

    // A deopt or the first hidden edge makes a record cycle-capable. This
    // cold transition happens at most once per leaf and never on a scalar
    // store. The quota list already owns the weak reference.
    #[cold]
    fn promote_record(&mut self, _owner: &Rc<RefCell<Object>>) {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if self.scalar_tail != 0 {
            let start = self.objects.len() - self.scalar_tail;
            let ptr = Rc::as_ptr(_owner);
            if let Some(i) = self.objects[start..].iter().position(|v| v.as_ptr() == ptr) {
                self.objects.swap(start, start + i);
                self.scalar_tail -= 1;
                self.allocations = self.allocations.saturating_add(1);
            }
        }
    }

    #[cfg(all(test, feature = "reuse-scalar-block"))]
    pub(super) fn request_collection(&self) {
        self.gc_requested.set(true);
    }

    // Scalar leaves consume container slots without advancing the collection
    // interval. Either a leaf or a tracked allocation can exhaust the headroom
    // estimated at the last GC boundary. Signal the next boundary in both cases.
    #[inline]
    fn note_container_pressure(&self, _slots: usize) {
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector",
            not(feature = "fixed-promise-pressure"))))]
        if _slots >= super::gc::CONTAINER_PRESSURE - 1 {
            self.gc_requested.set(true);
        }
    }

    // A live counter or an existing registry vacancy does not grow a weak
    // vector. Its unpruned length is an upper bound, so prune only when a
    // dead slot might change a GC request or quota decision. Always charge
    // payload bytes, even if we can reuse the registration slot.
    /// Whether another container needs neither a prune nor a collection.
    pub(super) fn spare_slot(&self) -> bool {
        let threshold = super::gc::CONTAINER_PRESSURE - 1;
        self.container_slots() < threshold
    }

    /// Create a list over constant image storage with its ordinary charge.
    /// None has no effect: any collection request or quota failure belongs to
    /// one exact instruction of the ordinary construction. The bound may only
    /// overstate, and that construction then refreshes it.
    /// # Safety
    /// See `PrimitiveList::new_table`.
    #[cfg(any(not(target_os = "espidf"), feature = "flash-lists"))]
    pub(super) unsafe fn list_table(&mut self, kind: u8, words: *const u8, len: usize, other: usize) -> Option<Value> {
        use super::typed::list;
        let used = self.storage_bound().saturating_add(other);
        (self.spare_slot() && self.charge_reserved_rows(used, list::cost(len), 1))
            .then(|| Value::PrimitiveList(list::PrimitiveList::new_table(&mut self.lists, kind, words, len)))
    }

    pub(super) fn room_without_new_slot(&mut self, additional: usize, other: usize) -> Result<()> {
        if self.spare_slot() {
            self.check_growth(additional, other)
        } else {
            self.room(additional, other)
        }
    }

    pub(super) fn room(&mut self, additional: usize, other: usize) -> Result<()> {
        self.prune_objects();
        self.arrays.retain(|v| v.strong_count() > 0);
        self.tables.retain(|v| v.strong_count() > 0);
        self.iterators.retain(|v| v.strong_count() > 0);
        #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
        self.regexps.retain(|v| v.strong_count() > 0);
        #[cfg(any(not(target_os = "espidf"), feature = "regexp-strings"))]
        self.regexp_plans.retain(|v| v.strong_count() > 0);
        let slots = self.container_slots();
        if slots >= MAX_CONTAINERS {
            return Err("ordinary object/array/collection/iterator limit exceeded (1024)".into());
        }
        self.check_growth(additional, other)?;
        self.note_container_pressure(slots);
        Ok(())
    }
    pub(super) fn new_object(
        &mut self,
        prototype: Option<Rc<RefCell<Object>>>,
        other: usize,
    ) -> Result<Value> {
        self.room(OBJECT_BYTES, other)?;
        // Class instances and Object.create results share shapes too: own
        // plain data slots shadow every prototype property, so a slot hit has
        // the same result as the prototype walk. Changing the prototype later
        // still deopts to a dictionary.
        let properties = self.shapes.empty();
        Ok(self.publish_object(properties, prototype))
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
    pub(super) fn new_json_dict(&mut self, other: usize) -> Result<Value> {
        self.room(OBJECT_BYTES, other)?;
        Ok(self.publish_object(Properties::Record(Default::default()), None))
    }

    // Only the schema decoder can hold this unpublished object. It has
    // already rejected duplicate keys and validated the key and item limits.
    #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
    pub(super) fn append_json_dict(
        &mut self, owner: &Rc<RefCell<Object>>, key: std::borrow::Cow<'_, str>, value: Value, other: usize,
    ) -> Result<()> {
        self.check_growth(key.len() + 3 * VALUE_BYTES + value.string_bytes(), other)?;
        let mut object = owner.borrow_mut();
        let Properties::Record(fields) = &mut object.properties else {
            return Err(super::typed::panic::typed_violation());
        };
        fields.append(key.into_owned().into_boxed_str(), value);
        Ok(())
    }

    fn publish_object(&mut self, properties: Properties, prototype: Option<Rc<RefCell<Object>>>) -> Value {
        let o = Rc::new(RefCell::new(Object::new(properties, prototype)));
        self.register_object(&o);
        Value::Object(o)
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    pub(super) fn schema_shape<'a>(
        &mut self, plan: &super::object_shapes::SchemaShape, keys: impl ExactSizeIterator<Item = &'a str> + Clone,
    ) -> Option<Rc<super::object_shapes::Shape>> {
        self.shapes.schema_shape(plan, keys)
    }

    // The last tracked object can donate an empty header only when the
    // registry holds its sole weak reference. Never revive a published weak
    // identity or retain user data between requests. Cap retained capacity
    // independently of input length, even after a very large document.
    //
    // One speed-profile spare only. Allow a complete 32-slot typed record on
    // 16-byte Value targets, even when optional keys were absent.
    // Raw-JSON-only firmware retains the smaller bound.
    #[cfg(feature = "reuse-json-block")]
    const JSON_SPARE_SLOTS: usize =
        if cfg!(any(not(target_os = "espidf"), feature = "json-decode")) { 512 } else { 256 } / VALUE_BYTES;
    #[cfg(all(test, feature = "reuse-json-block"))]
    pub(super) fn json_spare_ready(&self) -> bool { self.json_spare.is_some() }

    #[cfg(feature = "reuse-json-block")]
    pub(super) fn recycle_json(&mut self, mut object: Rc<RefCell<Object>>) {
        if self.json_spare.is_some()
            || Rc::strong_count(&object) != 1 || Rc::weak_count(&object) != 1
        { return; }
        let tracked = self.tracked_objects();
        // An assignment publishes the new record before dropping the old
        // one. Probe just that predecessor and the last allocation. A scan
        // would make each replacement proportional to the live heap.
        let Some(last) = tracked.len().checked_sub(1) else { return };
        let address = Rc::as_ptr(&object);
        let index = if tracked[last].as_ptr() == address {
            last
        } else if last > 0 && tracked[last - 1].as_ptr() == address {
            last - 1
        } else {
            return;
        };
        {
            let Ok(header) = object.try_borrow() else { return };
            let Properties::Shaped { slots, .. } = &header.properties else { return };
            if slots.capacity() > Self::JSON_SPARE_SLOTS
                || header.prototype.is_some() || header.constructor.is_some() || !header.private.is_empty()
            { return; }
            #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
            if header.symbols.is_some() { return; }
        }
        // Inverse of register_object: if there is a scalar-only suffix,
        // move its final leaf into the vacated slot, retaining its length.
        self.objects.swap(index, last);
        self.objects.swap_remove(last);
        let Some(header) = Rc::get_mut(&mut object) else { return };
        // Nothing else is in this object, so only the properties go.
        let properties = std::mem::take(&mut header.get_mut().properties);
        if let Properties::Shaped { mut slots, .. } = properties {
            slots.clear();
            self.json_spare = Some((object, slots));
        }
    }

    // One scan decides both the extent and the storage of a field. Only a
    // remembered long body skips it: equal bytes ahead of a closing quote at
    // the same length need no second validation.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    pub(super) fn json_field_text(
        &mut self, index: usize, input: &str, pos: &mut usize, limit: usize,
    ) -> Option<crate::Str> {
        if let Some(old) = &self.json_body {
            if old.json_repeats(input, pos, limit) { return Some(old.clone()); }
        }
        let (body, units) = crate::Str::json_span(input, pos, limit)?;
        if body.len() <= 6 { return Some(crate::Str::json_short(body, units)); }
        Some(self.json_field_body(index, body, units))
    }

    // The preceding row may have changed shape, been mutated or belong to
    // unrelated application code. Compare only immutable string bytes in
    // an own data slot. Keep no previous row or input alive. An early
    // release can retire that row before the next decode, so one immutable
    // long body can also survive the gap within this turn. Shorter fields
    // of the same row leave it in place.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    #[inline(never)]
    fn json_field_body(&mut self, index: usize, body: &str, units: u32) -> crate::Str {
        let previous = self.tracked_objects().last().and_then(|object| object.upgrade());
        let row = previous.as_ref().and_then(|object| object.try_borrow().ok());
        let repeated = row.as_ref().and_then(|row| {
            let Properties::Shaped { slots, .. } = &row.properties else { return None };
            let Value::String(text) = slots.get(index)? else { return None };
            (text.byte_len() == body.len() && text.as_str() == body).then(|| text.clone())
        });
        let value = repeated.unwrap_or_else(|| crate::Str::json_owned(body, units));
        if (64..=1024).contains(&body.len()) && value.plain_json_body() {
            self.json_body = Some(value.clone());
        }
        value
    }

    #[inline]
    pub(super) fn finish_json_turn(&mut self) {
        #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
        { self.json_body = None; }
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    pub(super) fn json_slots(&mut self, count: usize) -> Vec<Value> {
        #[cfg(feature = "reuse-json-block")]
        if let Some((_, spare)) = self.json_spare.as_mut() {
            if count <= spare.capacity() { return std::mem::take(spare); }
        }
        Vec::with_capacity(count)
    }

    // A speculative row that did not complete returns its reserved storage.
    #[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
    fn discard_json_slots(&mut self, mut slots: Vec<Value>) {
        slots.clear();
        #[cfg(feature = "reuse-json-block")]
        if let Some((_, spare)) = self.json_spare.as_mut() {
            if spare.capacity() == 0 && slots.capacity() <= Self::JSON_SPARE_SLOTS { *spare = slots; }
        }
    }

    // Only a complete flat record with validated, unique keys can be
    // published in one step. There are no children to allocate or callbacks
    // to run between growth checks. Retain the exact logical object charge.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    pub(super) fn new_json_slots(
        &mut self, shape: Rc<super::object_shapes::Shape>, slots: Vec<Value>,
        text_and_keys: usize, other: usize,
    ) -> Result<Value> {
        let properties = Properties::Shaped { shape, slots };
        let charge = 3 * VALUE_BYTES * properties.len() + text_and_keys;
        debug_assert_eq!(properties.storage_bytes(), charge);
        #[cfg(feature = "reuse-json-block")]
        if let Some((mut header, _)) = self.json_spare.take() {
            if let Some(value) = Rc::get_mut(&mut header) {
                self.room_without_new_slot(OBJECT_BYTES + charge, other)?;
                value.get_mut().properties = properties;
                self.register_object(&header);
                return Ok(Value::Object(header));
            }
        }
        self.room(OBJECT_BYTES + charge, other)?;
        Ok(self.publish_object(properties, None))
    }

    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn new_record(&mut self, layout: super::record_layout::LayoutRef, other: usize) -> Result<Value> {
        // Class IDs require an atomically initialized STRUCT_NEW body.
        if layout.class_id != 0 { return Err(super::typed::panic::typed_violation()); }
        // Incomplete legacy builders cannot publish managed slots.
        if layout.mixed() { return self.new_object(None, other); }
        self.allocate_record(Properties::packed(layout), None, other)
    }

    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline]
    pub(super) fn try_reserve_bounded_struct(
        &mut self, layout: &super::record_layout::LayoutRef, used: usize, batch: Option<usize>,
    ) -> Option<super::typed::heap::ObjRef> {
        // The owner supplies the full retained upper bound including this
        // registry, registers, and current external queues. One comparison
        // proves both budget and byte-pressure headroom. A sealed scalar
        // allocation cannot add any other payload or form a cycle.
        let charge = super::typed::heap::charge(layout);
        if used.saturating_add(charge) >= MAX_STRING_STORAGE_BYTES * 3 / 4
            || layout.mixed() || self.exact_growth() || self.json_storage_bound.get().is_some()
        {
            return None;
        }
        let slots = self.container_slots();
        if slots >= MAX_CONTAINERS { return None; }
        debug_assert!(used >= self.scan_storage_bytes());
        // A subsequent unrelated growth must see all published charges.
        // Keep the periodic refresh due for that growth even after a long
        // run of scalar stores whose owner bound already proved room.
        self.storage_bound.set(self.storage_bound.get().map(|n| n.saturating_add(charge)));
        self.bound_growths.set(self.bound_growths.get().saturating_add(1));
        self.note_container_pressure(slots);
        Some(self.heap.reserve_for(layout, batch))
    }

    /// Whether one more scalar record of `charge` bytes changes no admission
    /// or collection decision. `used` holds every charge outside and inside
    /// this registry. The checked path also requests a collection near the
    /// container limit, so that limit counts here as well.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline(always)]
    pub(super) fn admits_scalar(&self, used: usize, charge: usize) -> bool {
        let limit = super::gc::CONTAINER_PRESSURE - 1;
        let fits = used.saturating_add(charge) < MAX_STRING_STORAGE_BYTES * 3 / 4
            && self.container_slots() < limit
            && !self.exact_growth() && self.json_storage_bound.get().is_none();
        debug_assert!(!fits || used >= self.scan_storage_bytes());
        fits
    }

    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline(always)]
    fn charge_scalar(&self, charge: usize) {
        self.storage_bound.set(self.storage_bound.get().map(|n| n.saturating_add(charge)));
        self.bound_growths.set(self.bound_growths.get().saturating_add(1));
    }

    /// The charge of a record whose layout constant the last constructions have used.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline]
    pub(super) fn known_charge(&mut self, constant: usize) -> Option<usize> { self.heap.known_charge(constant) }

    /// The record for known_charge(), after admits_scalar().
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline]
    pub(super) fn take_known(&mut self, charge: usize) -> Option<super::typed::heap::ObjRef> {
        let record = self.heap.take_known()?;
        self.charge_scalar(charge);
        Some(record)
    }

    #[cfg(all(feature = "reuse-scalar-block", debug_assertions))]
    pub(super) fn record_page_open(&self, constant: usize) -> bool {
        self.heap.open_charge(constant).is_some()
    }

    #[cfg(all(feature = "reuse-scalar-block", debug_assertions))]
    pub(super) fn record_page_serves(&self, layout: &super::record_layout::LayoutRef) -> bool {
        self.heap.opened_for(layout)
    }

    // One more record from a page that is already open. This makes the same
    // decision as try_reserve_bounded_struct, but needs no layout, allocation
    // or descriptor. Every quota input is read again. An earlier record on
    // the page proves nothing about growth elsewhere since then.
    #[cfg(feature = "reuse-scalar-block")]
    #[inline(always)]
    pub(super) fn try_open_slot(
        &mut self, constant: usize, used: usize,
    ) -> Option<(super::typed::heap::ObjRef, usize)> {
        let charge = self.heap.open_charge(constant)?;
        if !self.admits_scalar(used, charge) { return None; }
        self.charge_scalar(charge);
        Some((self.heap.take_open()?, charge))
    }

    #[cfg(feature = "scalar-pages")]
    pub(super) fn try_emplace_run(
        &mut self, layout: &super::record_layout::LayoutRef, used: usize,
        owner: &RefCell<Array>, index: usize, stride: usize,
    ) -> Option<*mut u8> {
        use super::typed::heap::{charge, GROUP};
        // Keep every previous identity live for the entire quota proof.
        // Even eight escaping aliases cannot cross a collection boundary.
        let growth = GROUP * charge(layout);
        if used.saturating_add(growth) >= MAX_STRING_STORAGE_BYTES * 3 / 4
            || self.exact_growth() || self.json_storage_bound.get().is_some()
        {
            return None;
        }
        let slots = self.container_slots();
        if slots > MAX_CONTAINERS - GROUP { return None; }
        if slots + GROUP >= super::gc::CONTAINER_PRESSURE { return None; }
        debug_assert!(used >= self.scan_storage_bytes());
        let mut array = owner.try_borrow_mut().ok()?;
        let entries = array.items.get_mut(index..index.checked_add(GROUP)?)?;
        let address = self.heap.try_emplace_run(layout, stride, entries.try_into().ok()?)?;
        self.storage_bound.set(self.storage_bound.get().map(|n| n.saturating_add(growth)));
        self.bound_growths.set(self.bound_growths.get().saturating_add(GROUP as u16));
        Some(address)
    }

    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn reserve_native_struct(
        &mut self, layout: &super::record_layout::LayoutRef, other: usize, batch: Option<usize>,
    ) -> Result<super::typed::heap::ObjRef> {
        self.reserve_struct_quota(layout, other)?;
        Ok(self.heap.reserve_for(layout, batch))
    }

    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    fn reserve_struct_quota(
        &mut self, layout: &super::record_layout::Layout, other: usize,
    ) -> Result<()> {
        // A malformed sealed marker must never route roots to raw storage.
        if layout.mixed() { return Err(super::typed::panic::typed_violation()); }
        // No weak list or cycle scan for sealed scalar-only bodies. A
        // conservative slot count avoids pruning on every allocation.
        let slots = self.container_slots();
        let charge = super::typed::heap::charge(layout);
        if slots >= MAX_CONTAINERS {
            self.room(charge, other)?;
        } else {
            self.check_growth(charge, other)?;
            self.note_container_pressure(slots);
        }
        Ok(())
    }

    // STRUCT_NEW publishes a fully initialized object. The initializer window
    // is already evaluated, so falling back cannot repeat a user expression.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn new_struct(
        &mut self,
        layout: &super::record_layout::LayoutRef,
        prototype: &Value,
        fields: &[Option<Value>],
        other: usize,
    ) -> Result<Value> {
        if matches!(prototype, Value::Undefined) {
            self.reserve_struct_quota(layout, other)?;
            let record = self.heap.allocate(layout, fields)?;
            return Ok(Value::Heap(record));
        }
        // Scalar class bodies must take the sealed path above. A mixed
        // class needs a traced owner, with its sole ID in the layout.
        if layout.class_id != 0 && (!layout.mixed() || !matches!(prototype, Value::Null)) {
            return Err(super::typed::panic::typed_violation());
        }
        let prototype = match prototype {
            Value::Null => None,
            Value::Object(object) => Some(object.clone()),
            _ => return Err(super::typed::panic::typed_violation()),
        };
        if fields.len() != layout.len() {
            return Err(super::typed::panic::typed_violation());
        }
        if layout.mixed() {
            let mut mixed = super::record_layout::Mixed::new(layout.clone());
            if let Some(charge) = mixed.initialize(fields)? {
                // Mixed records always use the ordinary managed registry.
                // In particular, they never enter the scalar-only GC suffix.
                // Weak counts overestimate live slots. Below both limits
                // the exact count cannot change the admission decision.
                // Prune every 16 slots so temporary headers cannot pile up.
                let threshold = super::gc::CONTAINER_PRESSURE - 1;
                if cfg!(any(not(target_os = "espidf"), feature = "rooted-fields"))
                    && self.objects.len() & 15 != 0 && self.container_slots() < threshold
                {
                    self.check_growth(OBJECT_BYTES + charge, other)?;
                } else {
                    self.room(OBJECT_BYTES + charge, other)?;
                }
                return Ok(self.publish_object(Properties::Mixed(mixed), prototype));
            }
        } else {
            let mut packed = super::record_layout::Packed::new(layout.clone());
            for (field, value) in layout.fields().iter().zip(fields) {
                if !packed.push(&field.key, value.as_ref().ok_or(crate::typed::panic::UNASSIGNED_REGISTER)?) {
                    break;
                }
            }
            if packed.len() == fields.len() {
                return self.allocate_record(Properties::Packed(packed), prototype, other);
            }
        }
        // Storage hints must never coerce values. Define own data slots
        // directly, even when a prototype has a setter.
        let result = self.new_object(prototype, other)?;
        let receiver = object(&result)?;
        for (field, value) in layout.fields().iter().zip(fields) {
            let value = value.as_ref().ok_or(crate::typed::panic::UNASSIGNED_REGISTER)?;
            self.put_data(receiver, &field.key, value.clone(), other)?;
        }
        Ok(result)
    }

    /// The fields of a record that nothing else owns, if a new one with this
    /// prototype can have its memory. This needs the room of both, as
    /// new_struct() does.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline]
    fn spare_body<'a>(&self, old: &'a Rc<RefCell<Object>>, prototype: &Value, used: usize)
        -> Option<std::cell::RefMut<'a, super::record_layout::Packed>> {
        // The registry has one weak reference to every object.
        if Rc::strong_count(old) != 1 || Rc::weak_count(old) != 1 { return None; }
        let charge = {
            let object = old.try_borrow().ok()?;
            let is_same = match (&object.prototype, prototype) {
                (None, Value::Null) => true,
                (Some(own), Value::Object(new)) => Rc::ptr_eq(own, new),
                _ => false,
            };
            #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
            let is_same = is_same && object.symbols.is_none();
            if !is_same || object.constructor.is_some() || !object.private.is_empty() { return None; }
            let Properties::Packed(body) = &object.properties else { return None };
            OBJECT_BYTES + body.storage_bytes()
        };
        if !self.admits_scalar(used, charge) { return None; }
        std::cell::RefMut::filter_map(old.try_borrow_mut().ok()?, |object| match &mut object.properties {
            Properties::Packed(body) => Some(body),
            _ => None,
        }).ok()
    }

    /// The collector counts constructions, except those of plain leaves.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    fn count_renewal(&mut self, prototype: &Value) {
        if !matches!(prototype, Value::Null) { self.allocations = self.allocations.saturating_add(1); }
    }

    /// Construct a record with scalar fields in the memory of `old`, if the
    /// caller drops that one and nothing else owns it. False changes nothing.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn renew_record(
        &mut self,
        old: &Value,
        layout: &super::record_layout::LayoutRef,
        prototype: &Value,
        fields: &[Option<Value>],
        used: usize,
    ) -> bool {
        match old {
            Value::Object(old) => {
                if !self.spare_body(old, prototype, used).is_some_and(|mut body| body.renew(layout, fields)) { return false; }
                self.count_renewal(prototype);
                true
            }
            Value::Heap(old) => matches!(prototype, Value::Undefined)
                && old.renewable_as(layout).is_some_and(|charge| self.admits_scalar(used, charge))
                && old.renew(fields),
            _ => false,
        }
    }

    /// The same for a caller that writes every field itself. Null changes nothing.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn renewable_record(
        &mut self, old: &Value, layout: &super::record_layout::LayoutRef, prototype: &Value, used: usize,
    ) -> Option<*mut u8> {
        match old {
            Value::Object(old) => {
                let address = self.spare_body(old, prototype, used)?.renewable(layout)?;
                self.count_renewal(prototype);
                Some(address)
            }
            Value::Heap(old) if matches!(prototype, Value::Undefined) => {
                let charge = old.renewable_as(layout)?;
                self.admits_scalar(used, charge).then(|| old.init_address())
            }
            _ => None,
        }
    }

    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn allocate_record(
        &mut self,
        properties: Properties,
        prototype: Option<Rc<RefCell<Object>>>,
        other: usize,
    ) -> Result<Value> {
        self.room(OBJECT_BYTES + properties.storage_bytes(), other)?;
        let object = Rc::new(RefCell::new(Object::new(properties, prototype)));
        if object.borrow().scalar_leaf() {
            self.objects.push(Rc::downgrade(&object));
            self.scalar_tail += 1;
        } else {
            self.register_object(&object);
        }
        Ok(Value::Object(object))
    }
    pub(super) fn new_array(&mut self, items: Vec<Option<Value>>, other: usize) -> Result<Value> {
        if items.len() > MAX_ITEMS {
            return Err("ordinary array exceeds 65536 elements".into());
        }
        let bytes = std::mem::size_of::<Array>()
            + items.len() * VALUE_BYTES
            + items
                .iter()
                .flatten()
                .map(Value::string_bytes)
                .sum::<usize>();
        self.room(bytes, other)?;
        let a = Rc::new(RefCell::new(Array::from(items)));
        self.arrays.push(Rc::downgrade(&a));
        self.allocations = self.allocations.saturating_add(1);
        Ok(Value::Array(a))
    }
    fn copied_array(&mut self, items: &[Option<Value>], other: usize) -> Result<Value> {
        if items.len() > MAX_ITEMS {
            return Err("ordinary array exceeds 65536 elements".into());
        }
        self.room(
            std::mem::size_of::<Array>()
                + items.len() * VALUE_BYTES
                + items
                    .iter()
                    .flatten()
                    .map(Value::string_bytes)
                    .sum::<usize>(),
            other,
        )?;
        self.new_array(items.to_vec(), other)
    }
    pub(super) fn put(
        &mut self,
        object: &Rc<RefCell<Object>>,
        property: Property,
        other: usize,
    ) -> Result<()> {
        if property.key.len() > MAX_STRING_BYTES {
            return Err("property key exceeds 65536 bytes".into());
        }
        let previous = {
            let object = object.borrow();
            let index = object.properties.find(&property.key);
            if !object.properties.permits_write(index, &property.value, Some(&property)) {
                return Err(super::typed::panic::typed_violation());
            }
            index.and_then(|index| object.properties.get(index)).map_or(0, |property| property.bytes())
        };
        self.check_growth(property.bytes().saturating_sub(previous), other)?;
        let owner = object;
        let mut object = owner.borrow_mut();
        let packed = object.properties.is_packed();
        if let Some(index) = object.properties.find(&property.key) {
            object.properties.replace(index, property);
        } else {
            if object.properties.len() >= MAX_ITEMS {
                return Err("object exceeds 65536 properties".into());
            }
            self.shapes.push(&mut object.properties, property);
        }
        if packed && !object.properties.is_packed() {
            self.promote_record(owner);
        }
        Ok(())
    }
    // The schema has already checked uniqueness (a bit in the seen set)
    // and the field-count and key limits. Preserve input insertion order.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    pub(super) fn append_schema_field(
        &mut self,
        owner: &Rc<RefCell<Object>>,
        key: &str,
        value: Value,
        other: usize,
    ) -> Result<()> {
        self.check_growth(key.len() + 3 * VALUE_BYTES + value.string_bytes(), other)?;
        let mut object = owner.borrow_mut();
        if let Properties::Shaped { shape, slots } = &mut object.properties {
            // Only an unpublished, required-field decode may have a shape
            // larger than its populated prefix. Storage scans iterate slots.
            if let Some(expected) = shape.keys().get(slots.len()) {
                if &**expected == key {
                    slots.push(value);
                    return Ok(());
                }
                // Input order is observable. Rebuild just the accepted
                // prefix, moving values without replaying parsing or charges.
                let planned = shape.clone();
                let prefix = std::mem::take(slots);
                object.properties = self.shapes.empty();
                for (key, slot) in planned.keys().iter().zip(prefix) {
                    self.shapes.push_data(&mut object.properties, key, slot);
                }
            }
        }
        if object.properties.class_id() != 0 { return Err(super::typed::panic::typed_violation()); }
        debug_assert!(object.properties.find(key).is_none());
        let packed = object.properties.is_packed();
        self.shapes.push_data(&mut object.properties, key, value);
        if packed && !object.properties.is_packed() {
            self.promote_record(owner);
        }
        Ok(())
    }
    /// `put(object, Property::data(key.into(), value), other)`, allocating the
    /// key only when the object's layout does not already record it.
    pub(super) fn put_data(
        &mut self,
        object: &Rc<RefCell<Object>>,
        key: &str,
        value: Value,
        other: usize,
    ) -> Result<()> {
        if key.len() > MAX_STRING_BYTES {
            return Err("property key exceeds 65536 bytes".into());
        }
        let bytes = key.len() + 3 * VALUE_BYTES + value.string_bytes();
        let (index, previous) = {
            let view = object.borrow();
            if let Properties::Shaped { shape, .. } = &view.properties {
                if let Some(next) = self.shapes.cached_successor(shape, key) {
                    drop(view);
                    // Growth may scan the registry. It never runs user code
                    // and must see the original object until it succeeds.
                    self.check_growth(bytes, other)?;
                    let mut target = object.borrow_mut();
                    let Properties::Shaped { shape, slots } = &mut target.properties else { unreachable!() };
                    *shape = next;
                    slots.push(value);
                    return Ok(());
                }
            }
            let index = view.properties.find(key);
            if !view.properties.permits_write(index, &value, None) {
                return Err(super::typed::panic::typed_violation());
            }
            let previous = index
                .and_then(|index| view.properties.get(index))
                .map_or(0, |property| property.bytes());
            (index, previous)
        };
        self.check_growth(bytes.saturating_sub(previous), other)?;
        let owner = object;
        let mut object = owner.borrow_mut();
        let packed = object.properties.is_packed();
        if let Some(index) = index {
            object.properties.replace_data(index, key, value);
        } else {
            if object.properties.len() >= MAX_ITEMS {
                return Err("object exceeds 65536 properties".into());
            }
            self.shapes.push_data(&mut object.properties, key, value);
        }
        if packed && !object.properties.is_packed() {
            self.promote_record(owner);
        }
        Ok(())
    }
    pub(super) fn set(
        &mut self,
        target: &Value,
        key: String,
        value: Value,
        other: usize,
    ) -> Result<Value> {
        self.set_key(target, &key, value, other)
    }
    /// An ordinary assignment `target[key] = value`; returns the value.
    pub(super) fn set_key(
        &mut self,
        target: &Value,
        key: &str,
        value: Value,
        other: usize,
    ) -> Result<Value> {
        match target {
            Value::Object(o) => {
                // Packed construction/own stores are ordinary data properties.
                // A changed prototype or descriptor already deopts storage;
                // verify the owner markers before skipping descriptor copies.
                let direct = {
                    let object = o.borrow();
                    object.properties.has_fixed_layout() && object.prototype.is_none() && object.constructor.is_none()
                };
                if direct {
                    self.put_data(o, key, value.clone(), other)?;
                    return Ok(value);
                }
                if let Some((accessor, writable)) = property(o, key, |p| (p.accessor, p.writable))?
                {
                    if accessor {
                        return Err("accessor assignment requires its setter invocation".into());
                    }
                    if !writable {
                        return Err("cannot assign a read-only property".into());
                    }
                }
                // An own descriptor keeps its key and flags; only the value and
                // its string bytes change. Otherwise a new own data property
                // shadows whatever the prototype chain held.
                let own = {
                    let object = o.borrow();
                    object.properties.find(key).map(|index| {
                        let previous = object.properties.get(index).unwrap().value.string_bytes();
                        (index, previous)
                    })
                };
                match own {
                    Some((index, previous)) => {
                        if key.len() > MAX_STRING_BYTES {
                            return Err("property key exceeds 65536 bytes".into());
                        }
                        self.check_growth(value.string_bytes().saturating_sub(previous), other)?;
                        o.borrow_mut().properties.set_value(index, value.clone());
                    }
                    None => self.put_data(o, key, value.clone(), other)?,
                }
            }
            #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
            Value::RegExp(_) => {
                if key != "lastIndex" {
                    return Err("Only RegExp.lastIndex is writable".into());
                }
                return self.regexp_operation(196, &[target, &value], other, || Ok(()));
            }
            Value::Array(a) => {
                #[cfg(any(not(target_os = "espidf"), feature = "regexp", feature = "iterator-protocols"))]
                if key != "length" && array_index(key).is_none() {
                    let existing = a.borrow().named_properties.clone();
                    let properties = if let Some(properties) = existing {
                        properties
                    } else {
                        let Value::Object(properties) = self.new_object(None, other)? else {
                            unreachable!()
                        };
                        a.borrow_mut().named_properties = Some(properties.clone());
                        properties
                    };
                    return self.set_key(&Value::Object(properties), key, value, other);
                }
                if key == "length" {
                    let n = number(&value)?;
                    if !n.is_finite() || n.fract() != 0.0 || !(0.0..=MAX_ITEMS as f64).contains(&n)
                    {
                        return Err("array length must be an integer from 0 through 65536".into());
                    }
                    let old = a.borrow().items.len();
                    self.check_growth((n as usize).saturating_sub(old) * VALUE_BYTES, other)?;
                    a.borrow_mut().items.resize(n as usize, None);
                } else {
                    let index =
                        array_index(key).ok_or("arrays support indexed properties and length")?;
                    self.store_array_index(a, index, &value, other)?;
                }
            }
            _ => return Err("property assignment requires an object or array".into()),
        }
        Ok(value)
    }
    pub fn clear(&mut self) {
        // Reset/disposal remains the unconditional cleanup boundary, including
        // cycles a bounded automatic collection pass could not reclaim.
        self.forget_storage_bound();
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        { self.heap = Default::default(); }
        let objects: Vec<_> = self.objects.iter().filter_map(Weak::upgrade).collect();
        let arrays: Vec<_> = self.arrays.iter().filter_map(Weak::upgrade).collect();
        let tables: Vec<_> = self.tables.iter().filter_map(Weak::upgrade).collect();
        let iterators: Vec<_> = self.iterators.iter().filter_map(Weak::upgrade).collect();
        for object in objects {
            let mut o = object.borrow_mut();
            o.properties.clear();
            o.prototype = None;
            o.constructor = None;
            o.private.clear();
            #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
            { o.symbols = None; }
        }
        for array in arrays {
            let mut array = array.borrow_mut();
            array.items.clear();
            #[cfg(any(not(target_os = "espidf"), feature = "regexp", feature = "iterator-protocols"))]
            {
                array.named_properties = None;
            }
        }
        #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
        self.regexps.clear();
        #[cfg(any(not(target_os = "espidf"), feature = "regexp-strings"))]
        self.regexp_plans.clear();
        for table in tables {
            table.borrow_mut().clear_storage();
        }
        for iterator in iterators {
            iterator.borrow_mut().finish();
        }
        #[cfg(any(not(target_os="espidf"),feature="iterator-protocols"))]
        self.iterator_methods.clear();
        self.shapes.clear();
        self.finish_json_turn();
        #[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
        { self.json_shapes = Default::default(); }
        #[cfg(feature = "reuse-json-block")]
        { self.json_spare = None; }
        #[cfg(feature = "reuse-list-block")]
        self.lists.clear_spare();
        self.objects.clear();
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        { self.scalar_tail = 0; }
        self.arrays.clear();
        self.tables.clear();
        self.iterators.clear();
    }
    pub fn operation(&mut self, op: usize, args: &[&Value], other: usize) -> Result<Value> {
        let result = self.dispatch(op, args, other);
        // Frozen thread data takes its fast paths inside dispatch. Any other
        // operation on one reaches it only after failing, so ordinary values
        // pay nothing for it.
        #[cfg(feature = "threading")]
        if result.is_err() {
            if let Some(Value::Frozen(frozen)) = args.first() {
                return self.frozen_receiver(op, frozen, args, other);
            }
        }
        result
    }
    /// Writes to a frozen receiver fail; rare read-only operations without a
    /// frozen path run on a copy of its first level (nested values stay shared).
    #[cfg(feature = "threading")]
    fn frozen_receiver(
        &mut self,
        op: usize,
        frozen: &super::frozen::Frozen,
        args: &[&Value],
        other: usize,
    ) -> Result<Value> {
        if matches!(op, 2 | 6..=9 | 11 | 15 | 17..=20 | 22 | 24..=26 | 30 | 31 | 45 | 46 | 139) {
            return Err(super::frozen::READ_ONLY.into());
        }
        let copy = frozen.shallow_copy(self, other)?;
        let mut slots = args.to_vec();
        slots[0] = &copy;
        self.dispatch(op, &slots, other)
    }
    #[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
    pub(super) fn parse_json(&mut self, text: &str, other: usize) -> Result<Value> {
        JsonParser::new(text).parse(self, other)
    }

    /// Both native and general constructors check the length and the storage
    /// limit before checking the exemplar. An empty list still needs an owner.
    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    pub(super) fn compact_list(
        &mut self, exemplar: Option<&Value>, length: Option<&Value>, other: usize,
    ) -> Result<Value> {
        let len = match length {
            None => 0,
            Some(Value::Primitive(6, bits)) if bits.0 <= MAX_ITEMS as u64 => bits.0 as usize,
            Some(Value::Number(n)) if (0.0..=MAX_ITEMS as f64).contains(n)
                && *n as usize as f64 == *n => *n as usize,
            _ if exemplar.is_none() => return Err("invalid number list length".into()),
            _ => return Err("invalid primitive list length".into()),
        };
        self.room_without_new_slot(super::typed::list::cost(len), other)?;
        Ok(match exemplar {
            None => Value::List(self.lists.new_list(len)?),
            Some(kind) => Value::PrimitiveList(super::typed::list::PrimitiveList::new(&mut self.lists, kind, len)?),
        })
    }

    fn dispatch(&mut self, op: usize, args: &[&Value], other: usize) -> Result<Value> {
        if !valid_value_operation(op, args.len()) {
            return Err("invalid ordinary value operation or argument count".into());
        }
        #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
        if let Some(result) = self.symbol_operation(op, args, other) { return result; }
        let result = match op {
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            208 => {
                let Value::RecordLayout(layout) = args[0] else {
                    return Err("packed record creation requires an internal layout".into());
                };
                self.new_record(layout.clone(), other)?
            }
            #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
            192 | 195 | 196 => self.regexp_operation(op, args, other, || Ok(()))?,
            193 | 194 => return Err("RegExp matching requires execution checkpoints".into()),
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            212 => self.compact_list(None, args.first().copied(), other)?,
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            219 => self.compact_list(Some(args[0]), args.get(1).copied(), other)?,
            225 => machine_search(op, args)?,
            #[cfg(any(not(target_os = "espidf"), feature = "numeric-parse"))]
            226..=235 => super::primitives::parse_value((op - 225) as u8, args)?,
            #[cfg(any(not(target_os = "espidf"), feature = "text-cursor"))]
            236 | 237 => text_cursor(op, args)?,
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-object-new")))]
            0 => self.new_object(
                match args[0] {
                    Value::Null | Value::Undefined => None,
                    v => Some(object(v)?.clone()),
                },
                other,
            )?,
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-get")))]
            1 => match (args[0], numeric_array_index(args[1])) {
                (Value::Array(array), Some(index)) => array
                    .borrow()
                    .items
                    .get(index)
                    .and_then(Option::as_ref)
                    .cloned()
                    .unwrap_or(Value::Undefined),
                #[cfg(feature = "threading")]
                (Value::Frozen(frozen), _) => frozen.get(args[1])?,
                _ => get(args[0], &key_ref(args[1])?)?,
            },
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-set")))]
            2 => self.set_key(args[0], &key_ref(args[1])?, args[2].clone(), other)?,
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-has")))]
            3 => Value::Bool(match (args[0], numeric_array_index(args[1])) {
                (Value::Array(array), Some(index)) => {
                    array.borrow().items.get(index).is_some_and(Option::is_some)
                }
                #[cfg(feature = "threading")]
                (Value::Frozen(frozen), _) => frozen.has(&key_ref(args[1])?),
                _ => has(args[0], &key_ref(args[1])?)?,
            }),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-keys")))]
            4 => {
                let keys = keys(args[0])?;
                self.new_array(
                    keys.into_iter().map(|v| Some(Value::String(v.into()))).collect(),
                    other,
                )?
            }
            5 => self.new_array(args.iter().map(|v| Some((*v).clone())).collect(), other)?,
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-push", feature = "fixed-no-array-pop")))]
            6 | 7 if matches!(args[0], Value::PrimitiveList(_)) => {
                let Value::PrimitiveList(list) = args[0] else { unreachable!() };
                if ARRAY_POP && (!ARRAY_PUSH || op == 7) {
                    list.pop()
                } else {
                    list.push(&args[1..], self, other)?
                }
            }
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-push", feature = "fixed-no-array-pop")))]
            6 | 7 if matches!(args[0], Value::List(_)) => {
                let Value::List(list) = args[0] else { unreachable!() };
                if ARRAY_POP && (!ARRAY_PUSH || op == 7) {
                    list.pop()
                } else {
                    list.push(&args[1..], self, other)?
                }
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-push", feature = "fixed-no-array-unshift")))]
            6 | 9 => {
                let a = array(args[0])?;
                let count = a.borrow().items.len() + args.len() - 1;
                if count > MAX_ITEMS {
                    return Err("ordinary array exceeds 65536 elements".into());
                }
                self.check_growth(
                    (args.len() - 1) * VALUE_BYTES
                        + args[1..].iter().map(|v| v.string_bytes()).sum::<usize>(),
                    other,
                )?;
                let items = args[1..].iter().map(|v| Some((*v).clone()));
                if ARRAY_PUSH && (!ARRAY_UNSHIFT || op == 6) {
                    a.borrow_mut().items.extend(items);
                } else {
                    a.borrow_mut().items.splice(0..0, items);
                }
                Value::Number(count as f64)
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-pop", feature = "fixed-no-array-shift")))]
            7 | 8 => {
                let a = array(args[0])?;
                let mut a = a.borrow_mut();
                if a.items.is_empty() {
                    Value::Undefined
                } else if ARRAY_POP && (!ARRAY_SHIFT || op == 7) {
                    a.items.pop().flatten().unwrap_or(Value::Undefined)
                } else {
                    a.items.remove(0).unwrap_or(Value::Undefined)
                }
            }
            #[cfg(feature = "threading")]
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-slice")))]
            10 if matches!(args[0], Value::Frozen(frozen) if frozen.is_array()) => {
                let Value::Frozen(frozen) = args[0] else { unreachable!() };
                let len = frozen.len().unwrap_or(0);
                let start = relative(args[1], len, 0)?;
                let end = relative(args[2], len, len)?.max(start);
                self.copied_array(&frozen.items(start..end), other)?
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-slice")))]
            10 => {
                let a = array(args[0])?.borrow();
                let start = relative(args[1], a.items.len(), 0)?;
                let end = relative(args[2], a.items.len(), a.items.len())?.max(start);
                self.copied_array(&a.items[start..end], other)?
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-splice")))]
            11 => {
                let a = array(args[0])?;
                let len = a.borrow().items.len();
                let start = relative(args[1], len, 0)?;
                let count = integer(args[2])?.max(0.0).min((len - start) as f64) as usize;
                let new_len = len - count + args.len() - 3;
                if new_len > MAX_ITEMS {
                    return Err("ordinary array exceeds 65536 elements".into());
                }
                let result = self.copied_array(&a.borrow().items[start..start + count], other)?;
                self.check_growth(
                    (args.len() - 3) * VALUE_BYTES
                        + args[3..].iter().map(|v| v.string_bytes()).sum::<usize>(),
                    other,
                )?;
                a.borrow_mut().items.splice(
                    start..start + count,
                    args[3..].iter().map(|v| Some((*v).clone())),
                );
                result
            }
            #[cfg(feature = "threading")]
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-search")))]
            12 | 13 if matches!(args[0], Value::Frozen(frozen) if frozen.is_array()) => {
                let Value::Frozen(frozen) = args[0] else { unreachable!() };
                let start = relative(args[2], frozen.len().unwrap_or(0), 0)?;
                let found = frozen.find(args[1], start, op == 13);
                if op == 12 {
                    Value::Number(found.map_or(-1.0, |i| i as f64))
                } else {
                    Value::Bool(found.is_some())
                }
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-search")))]
            12 | 13 => {
                let a = array(args[0])?.borrow();
                let start = relative(args[2], a.items.len(), 0)?;
                let found=a.items.iter().enumerate().skip(start).find(|(_,v)|match v {Some(v)=>v==args[1]||(op==13&&matches!((v,args[1]),(Value::Number(x),Value::Number(y))if x.is_nan()&&y.is_nan())),None=>op==13&&matches!(args[1],Value::Undefined)}).map(|(i,_)|i);
                if op == 12 {
                    Value::Number(found.map_or(-1.0, |i| i as f64))
                } else {
                    Value::Bool(found.is_some())
                }
            }
            #[cfg(feature = "threading")]
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-join")))]
            14 if matches!(args[0], Value::Frozen(frozen) if frozen.is_array()) => {
                let Value::Frozen(frozen) = args[0] else { unreachable!() };
                let separator = if matches!(args[1], Value::Undefined) { "," } else { string(args[1])? };
                Value::String(frozen.join(separator, 0)?.into())
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-join")))]
            14 => Value::String(join(
                array(args[0])?,
                if matches!(args[1], Value::Undefined) {
                    ","
                } else {
                    string(args[1])?
                },
                0,
            )?.into()),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-reverse")))]
            15 => {
                array(args[0])?.borrow_mut().items.reverse();
                args[0].clone()
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-array-concat")))]
            16 => {
                array(args[0])?;
                let mut count = 0;
                let mut bytes = std::mem::size_of::<Array>();
                for arg in args {
                    #[cfg(feature = "threading")]
                    if let Value::Frozen(frozen) = arg {
                        if let Some(len) = frozen.len() {
                            count += len;
                            bytes += len * VALUE_BYTES + frozen.bytes();
                            if count > MAX_ITEMS {
                                return Err("ordinary array exceeds 65536 elements".into());
                            }
                            continue;
                        }
                    }
                    if let Value::Array(array) = arg {
                        let array = array.borrow();
                        count += array.items.len();
                        bytes += array.items.len() * VALUE_BYTES
                            + array
                                .items
                                .iter()
                                .flatten()
                                .map(Value::string_bytes)
                                .sum::<usize>();
                    } else {
                        count += 1;
                        bytes += VALUE_BYTES + arg.string_bytes();
                    }
                    if count > MAX_ITEMS {
                        return Err("ordinary array exceeds 65536 elements".into());
                    }
                }
                self.room(bytes, other)?;
                let mut items = array(args[0])?.borrow().items.clone();
                for arg in &args[1..] {
                    match arg {
                        Value::Array(a) => items.extend(a.borrow().items.iter().cloned()),
                        #[cfg(feature = "threading")]
                        Value::Frozen(frozen) if frozen.is_array() => {
                            items.extend(frozen.items(0..frozen.len().unwrap_or(0)))
                        }
                        v => items.push(Some((*v).clone())),
                    };
                    if items.len() > MAX_ITEMS {
                        return Err("ordinary array exceeds 65536 elements".into());
                    }
                }
                self.new_array(items, other)?
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-assign")))]
            17 => {
                let target = object(args[0])?;
                // A late incompatible source must not partially update a
                // closed class. Ordinary Object.assign keeps its usual order.
                if target.borrow().properties.class_id() != 0 {
                    let target = target.borrow();
                    for source in &args[1..] {
                        if matches!(source, Value::Null | Value::Undefined) { continue; }
                        for key in keys(source)? {
                            let slot = target.properties.find(&key);
                            if !target.properties.permits_write(slot, &get(source, &key)?, None) {
                                return Err(super::typed::panic::typed_violation());
                            }
                        }
                    }
                }
                for source in &args[1..] {
                    if matches!(source, Value::Null | Value::Undefined) {
                        continue;
                    }
                    for k in keys(source)? {
                        let value = get(source, &k)?;
                        self.set(args[0], k, value, other)?;
                    }
                }
                args[0].clone()
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-accessor-probes")))]
            18 | 19 => {
                if let Value::Object(o) = args[0] {
                    property(o, &key_ref(args[1])?, |p| {
                        if p.accessor {
                            if op == 18 {
                                p.getter.clone()
                            } else {
                                p.setter.clone()
                            }
                        } else {
                            Value::Undefined
                        }
                    })?
                    .unwrap_or(Value::Undefined)
                } else {
                    Value::Undefined
                }
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-accessor-definition")))]
            20 => {
                let o = object(args[0])?;
                let key = key(args[1])?;
                for value in &args[2..4] {
                    if !matches!(value, Value::Callable(_) | Value::Undefined) {
                        return Err("accessors require functions or undefined".into());
                    }
                }
                if o.borrow()
                    .properties
                    .iter()
                    .any(|p| p.key == key && !p.configurable)
                {
                    return Err("property is not configurable".into());
                }
                let mut p = Property::data(key, Value::Undefined);
                p.accessor = true;
                p.getter = args[2].clone();
                p.setter = args[3].clone();
                if args.len() == 6 {
                    p.enumerable = args[4].boolean()?;
                    p.configurable = args[5].boolean()?;
                }
                self.put(o, p, other)?;
                args[0].clone()
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-prototype-get")))]
            21 => object(args[0])?
                .borrow()
                .prototype
                .as_ref()
                .map_or(Value::Null, |p| Value::Object(p.clone())),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-prototype-set")))]
            22 => {
                let o = object(args[0])?;
                if o.borrow().properties.class_id() != 0 { return Err(super::typed::panic::typed_violation()); }
                let p = match args[1] {
                    Value::Null => None,
                    v => Some(object(v)?.clone()),
                };
                let mut current = p.clone();
                for depth in 0..=MAX_PROTOTYPES {
                    let Some(node) = current else {
                        break;
                    };
                    if Rc::ptr_eq(o, &node) {
                        return Err("cyclic prototype chain".into());
                    }
                    if depth == MAX_PROTOTYPES {
                        return Err("prototype chain exceeds 64 levels".into());
                    }
                    current = node.borrow().prototype.clone();
                }
                let mut object = o.borrow_mut();
                if object.properties.is_packed() {
                    self.promote_record(o);
                }
                object.properties.dictionary();
                // Changing a prototype's parent must not unbrand its children.
                if !object.is_class() && !matches!(object.constructor, Some(Value::Primitive(..))) {
                    object.constructor = p.is_none().then_some(Value::Undefined);
                }
                object.prototype = p;
                args[0].clone()
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-prototype-test")))]
            23 => {
                let proto = object(args[0])?;
                let mut current = if let Value::Object(o) = args[1] {
                    o.borrow().prototype.clone()
                } else {
                    None
                };
                let mut found = false;
                for depth in 0..=MAX_PROTOTYPES {
                    let Some(node) = current else {
                        break;
                    };
                    if depth == MAX_PROTOTYPES {
                        return Err("prototype chain exceeds 64 levels".into());
                    }
                    if Rc::ptr_eq(proto, &node) {
                        found = true;
                        break;
                    }
                    current = node.borrow().prototype.clone();
                }
                Value::Bool(found)
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-define")))]
            24 => {
                let o = object(args[0])?;
                let k = key_ref(args[1])?;
                if o.borrow()
                    .properties
                    .iter()
                    .any(|p| p.key == &*k && !p.configurable)
                {
                    return Err("property is not configurable".into());
                }
                let writable = args[3].boolean()?;
                let enumerable = args[4].boolean()?;
                let configurable = args[5].boolean()?;
                if writable && enumerable && configurable {
                    // Class fields: an ordinary data property keeps its shape.
                    self.put_data(o, &k, args[2].clone(), other)?;
                } else {
                    let mut p = Property::data(k.into_owned(), args[2].clone());
                    p.writable = writable;
                    p.enumerable = enumerable;
                    p.configurable = configurable;
                    self.put(o, p, other)?;
                }
                args[0].clone()
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-delete")))]
            25 => {
                let k = key(args[1])?;
                match args[0] {
                    Value::Object(owner) => {
                        let mut o = owner.borrow_mut();
                        if o.properties.class_id() != 0 {
                            if o.properties.find(&k).is_some() { return Err(super::typed::panic::typed_violation()); }
                            return Ok(Value::Bool(true));
                        }
                        if o.properties.iter().any(|p| p.key == k && !p.configurable) {
                            return Err("property is not configurable".into());
                        }
                        if o.properties.is_packed() {
                            self.promote_record(owner);
                        }
                        o.properties.retain(|p| p.key != k);
                    }
                    Value::Array(a) => {
                        if k == "length" {
                            return Err("cannot delete array length".into());
                        }
                        #[cfg(any(not(target_os = "espidf"), feature = "regexp", feature = "iterator-protocols"))]
                        if array_index(&k).is_none() {
                            if let Some(properties) = &a.borrow().named_properties {
                                properties
                                    .borrow_mut()
                                    .properties
                                    .retain(|property| property.key != k);
                            }
                        }
                        if let Some(i) = array_index(&k) {
                            if let Some(v) = a.borrow_mut().items.get_mut(i) {
                                *v = None;
                            }
                        }
                    }
                    _ => return Err("delete requires an object or array".into()),
                }
                Value::Bool(true)
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-ops")))]
            26 => {
                if !matches!(args[0], Value::Callable(_) | Value::Null) {
                    return Err("invalid class initializer".into());
                }
                let prototype = object(args[1])?;
                if prototype.borrow().properties.class_id() != 0 { return Err(super::typed::panic::typed_violation()); }
                if let Some(tag) = args.get(3) {
                    if !matches!(tag, Value::Number(id) if *id >= 1.0 && *id <= u32::MAX as f64 && *id == (*id as u32) as f64)
                        || prototype.borrow().constructor.is_some()
                    {
                        return Err("invalid class tag".into());
                    }
                }
                let base = match args[2] {
                    Value::Null | Value::Undefined => None,
                    v => {
                        let base = object(v)?;
                        if !base.borrow().is_class() {
                            return Err("class base must be a class".into());
                        }
                        Some(base.clone())
                    }
                };
                let value = self.new_object(base, other)?;
                let o = object(&value)?;
                o.borrow_mut().constructor = Some(args[0].clone());
                let mut p = Property::data("prototype".into(), args[1].clone());
                p.writable = false;
                p.enumerable = false;
                p.configurable = false;
                self.put(o, p, other)?;
                if let Some(&Value::Number(id)) = args.get(3) {
                    // Validate once above, then keep the hidden ID in native
                    // integer form for every later guard and dispatch.
                    prototype.borrow_mut().constructor = Some(Value::primitive(
                        super::primitives::Primitive { kind: 5, bits: *id as u32 as u64 },
                    ));
                }
                value
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id")))]
            218 => class_tag(args[0])?,
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-ops")))]
            27 => object(args[0])?
                .borrow()
                .constructor
                .clone()
                .filter(|value| matches!(value, Value::Callable(_) | Value::Null))
                .ok_or("value is not a class")?,
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-ops")))]
            28 => Value::Bool(matches!(args[0],Value::Object(o)if o.borrow().is_class())),
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            29 if matches!(args[0], Value::BigInt(_)) => Value::Bool(false),
            29 => Value::Bool(!matches!(
                args[0],
                Value::Undefined
                    | Value::Null
                    | Value::Number(_)
                    | Value::Primitive(..)
                    | Value::String(_)
                    | Value::Bool(_)
            )),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-private-slots")))]
            30 | 31 | 45 | 46 => {
                let target = object(args[0])?;
                let brand = object(args[1])?;
                // Keep brand identity separate from public keys. Use the
                // original borrow through lookup and read, and release it
                // before quota scans or mutation. One-field instances are
                // common and should not reserve four (brand, Value) pairs.
                let owner = target.borrow();
                let index = owner.private.iter().position(|(key, _)| Rc::ptr_eq(key, brand));
                match op {
                    30 => {
                        if owner.properties.class_id() != 0 { return Err(super::typed::panic::typed_violation()); }
                        if index.is_some() {
                            return Err("private field is already initialized".into());
                        }
                        if owner.private.len() >= MAX_ITEMS {
                            return Err("object exceeds 65536 private slots".into());
                        }
                        let packed = owner.properties.is_packed();
                        drop(owner);
                        self.check_growth(
                            VALUE_BYTES
                                + std::mem::size_of::<Rc<RefCell<Object>>>()
                                + args[2].string_bytes(),
                            other,
                        )?;
                        if packed { self.promote_record(target); }
                        let mut owner = target.borrow_mut();
                        let slots = &mut owner.private;
                        if slots.len() < 2 { slots.reserve_exact(1); }
                        slots.push((brand.clone(), args[2].clone()));
                        args[2].clone()
                    }
                    31 => owner.private[index.ok_or("private field receiver has the wrong brand")?].1.clone(),
                    45 => {
                        let index = index.ok_or("private field receiver has the wrong brand")?;
                        let old = owner.private[index].1.string_bytes();
                        drop(owner);
                        self.check_growth(args[2].string_bytes().saturating_sub(old), other)?;
                        target.borrow_mut().private[index].1 = args[2].clone();
                        args[2].clone()
                    }
                    _ => Value::Bool(index.is_some()),
                }
            }
            32 => Value::Bool(truthy(args[0])),
            33 => Value::Bool(matches!(args[0], Value::Undefined | Value::Null)),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-typeof")))]
            34 => match args[0] {
                Value::Undefined => fixed_text!("undefined"),
                Value::Bool(_) => fixed_text!("boolean"),
                Value::Number(_) | Value::Primitive(..) => fixed_text!("number"),
                #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                Value::BigInt(_) => fixed_text!("bigint"),
                #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                Value::Symbol(_) => fixed_text!("symbol"),
                Value::String(_) => fixed_text!("string"),
                Value::Callable(_) => fixed_text!("function"),
                Value::Object(o) if o.borrow().is_class() => fixed_text!("function"),
                _ => fixed_text!("object"),
            },
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-to-number")))]
            35 => Value::Number(match args[0] {
                Value::Primitive(k, bits) => bits.unpack(*k).float(),
                #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                Value::BigInt(v) => v.to_number(),
                value => number(value)?,
            }),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-to-string")))]
            36 => match args[0] {
                Value::String(_) | Value::Number(_) | Value::Primitive(..)
                | Value::Undefined | Value::Null | Value::Bool(_) => display_text(args[0]),
                Value::Object(_) => fixed_text!("[object Object]"),
                #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                Value::Symbol(_) => Value::String(args[0].display().into()),
                _ => Value::String(to_string(args[0], 0)?.into()),
            },
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            37..=44 if args.iter().any(|value| matches!(value, Value::BigInt(_))) => {
                if op == 40 {
                    let Value::BigInt(value) = args[0] else {
                        unreachable!()
                    };
                    Value::BigInt(value.not()?)
                } else {
                    super::bigint::binary(op, args[0], args[1])?
                }
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-bitwise")))]
            37..=43 => {
                let a = uint32(args[0])?;
                let b = if args.len() > 1 { uint32(args[1])? } else { 0 };
                Value::Number(match op {
                    37 => (a & b) as i32 as f64,
                    38 => (a | b) as i32 as f64,
                    39 => (a ^ b) as i32 as f64,
                    40 => (!a) as i32 as f64,
                    41 => a.wrapping_shl(b & 31) as i32 as f64,
                    42 => ((a as i32) >> (b & 31)) as f64,
                    _ => (a >> (b & 31)) as f64,
                })
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-pow")))]
            44 => Value::Number(number(args[0])?.powf(number(args[1])?)),
            47 => Value::Bool(match args[0] {
                Value::Array(_) => true,
                #[cfg(feature = "threading")]
                Value::Frozen(frozen) => frozen.is_array(),
                _ => false,
            }),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-has-own")))]
            48 => Value::Bool(has_own(args[0], &key_ref(args[1])?)?),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-methods")))]
            64..=79 => self.string_operation(op, args, other)?,
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math")))]
            96..=115 => math(op, args)?,
            #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
            128 => {
                stringify(args[0])?
            }
            #[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
            129 => self.parse_json(string(args[0])?, other)?,
            #[cfg(any(not(target_os = "espidf"), feature = "loose-equality"))]
            130 => equality::probe(args[0], args[1])?,
            #[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
            131 => equality::builtin(args[0], args[1])?,
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-object-create")))]
            132 => {
                let prototype = match args[0] {
                    Value::Null => None,
                    value => Some(object(value)?.clone()),
                };
                let explicit_null = prototype.is_none();
                let result = self.new_object(prototype, other)?;
                object(&result)?.borrow_mut().constructor =
                    explicit_null.then_some(Value::Undefined);
                result
            }
            #[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
            133 => Value::Error(Rc::new(super::ErrorValue {
                name: "TypeError",
                message: string(args[0])?.to_owned(),
                errors: None,
            })),
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            134..=138 => super::bigint::operation(op, args)?,
            #[cfg(any(not(target_os = "espidf"), feature = "numeric-updates"))]
            139 => {
                let Value::Number(step) = args[1] else {
                    return Err("invalid increment step".into());
                };
                if !matches!(*step, -1.0 | 0.0 | 1.0) {
                    return Err("invalid increment step".into());
                }
                match args[0] {
                    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                    Value::BigInt(value) => Value::BigInt(if *step == 0.0 {
                        value.clone()
                    } else {
                        value.add(&super::bigint::BigInt::from_i64(*step as i64))?
                    }),
                    Value::Primitive(k, _) if *step != 0.0 => {
                        let kind = *k;
                        let one = Value::primitive(super::primitives::convert(
                            kind,
                            &Value::Number(1.0),
                        )?);
                        super::primitives::operation(
                            kind,
                            if *step > 0.0 { 1 } else { 2 },
                            args[0],
                            Some(&one),
                        )?
                    }
                    Value::Primitive(..) => args[0].clone(),
                    value => {
                        let old = scalar_number(value)?;
                        Value::Number(if *step == 0.0 { old } else { old + *step })
                    }
                }
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
            160..=179 | 214..=217 => self.collection_operation(op, args, other)?,
            _ => return Err("unsupported ordinary value operation".into()),
        };
        if result.string_bytes() > MAX_STRING_BYTES {
            return Err("produced string exceeds 65536 bytes".into());
        }
        Ok(result)
    }
}
impl Drop for Registry {
    fn drop(&mut self) {
        self.clear();
    }
}

#[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
fn implicit_object_to_string(value: &Value) -> Result<Value> {
    let mut current = object(value)?.clone();
    for depth in 0..=MAX_PROTOTYPES {
        let item = current.borrow();
        if let Some(next) = &item.prototype {
            if depth == MAX_PROTOTYPES {
                return Err("prototype chain exceeds 64 levels".into());
            }
            let next = next.clone();
            drop(item);
            current = next;
        } else {
            return Ok(if item.has_implicit_prototype() {
                fixed_text!("[object Object]")
            } else {
                value.clone()
            });
        }
    }
    unreachable!()
}

fn get(value: &Value, k: &str) -> Result<Value> {
    match value {
        #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
        Value::RegExp(instance) => regular_expressions::regexp_get(instance, k),
        Value::Error(error) => Ok(match k {
            "name" => Value::String(error.name.into()),
            "message" => Value::String(error.message.as_str().into()),
            "errors" => error.errors.clone().unwrap_or(Value::Undefined),
            _ => Value::Undefined,
        }),
        Value::Object(o) => property(o, k, |p| {
            if p.accessor && matches!(p.getter, Value::Undefined) {
                Ok(Value::Undefined)
            } else if p.accessor {
                Err("accessor read requires its getter invocation".into())
            } else {
                Ok(p.value.into_owned())
            }
        })?
        .unwrap_or(Ok(Value::Undefined)),
        Value::Array(a) => {
            let a = a.borrow();
            #[cfg(any(not(target_os = "espidf"), feature = "regexp", feature = "iterator-protocols"))]
            if k != "length" && array_index(k).is_none() {
                return match &a.named_properties {
                    Some(properties) => get(&Value::Object(properties.clone()), k),
                    None => Ok(Value::Undefined),
                };
            }
            if k == "length" {
                Ok(Value::Number(a.items.len() as f64))
            } else {
                Ok(array_index(k)
                    .and_then(|i| a.items.get(i))
                    .and_then(Option::as_ref)
                    .cloned()
                    .unwrap_or(Value::Undefined))
            }
        }
        Value::String(s) => {
            if k == "length" {
                Ok(Value::Number(s.utf16_len() as f64))
            } else if let Some(i) = array_index(k) {
                Ok(unit_at(s, i)
                    .map(unit_value)
                    .transpose()?
                    .unwrap_or(Value::Undefined))
            } else {
                Ok(Value::Undefined)
            }
        }
        #[cfg(feature = "threading")]
        Value::Frozen(frozen) => Ok(frozen.get_str(k)),
        Value::Null | Value::Undefined => Err("cannot read property of null or undefined".into()),
        _ => Err("property read requires an ordinary object, array, or string".into()),
    }
}
// Object.hasOwn delegates its array case to has.
#[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-property-has"), not(feature = "fixed-no-property-has-own")))]
fn has(value: &Value, k: &str) -> Result<bool> {
    match value {
        Value::Object(o) => Ok(property(o, k, |_| ())?.is_some()),
        Value::Array(a) => {
            let a = a.borrow();
            #[cfg(any(not(target_os = "espidf"), feature = "regexp", feature = "iterator-protocols"))]
            if k != "length" && array_index(k).is_none() {
                return match &a.named_properties {
                    Some(properties) => has(&Value::Object(properties.clone()), k),
                    None => Ok(false),
                };
            }
            Ok(k == "length"
                || array_index(k)
                    .and_then(|i| a.items.get(i).map(Option::is_some))
                    .unwrap_or(false))
        }
        #[cfg(feature = "threading")]
        Value::Frozen(frozen) => Ok(frozen.has(k)),
        _ => Err("in requires an object or array".into()),
    }
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-has-own")))]
fn has_own(value: &Value, k: &str) -> Result<bool> {
    match value {
        Value::Object(o) => Ok(o
            .borrow()
            .properties
            .iter()
            .any(|property| property.key == k)),
        Value::Array(_) => has(value, k),
        #[cfg(feature = "threading")]
        Value::Frozen(frozen) => Ok(frozen.has(k)),
        Value::String(s) => {
            Ok(k == "length" || array_index(k).is_some_and(|i| i < s.utf16_len()))
        }
        Value::Null | Value::Undefined => Err("Object.hasOwn requires a non-null value".into()),
        _ => Ok(false),
    }
}
// Both Object.assign and JSON.stringify enumerate keys without Object.keys.
#[cfg(any(
    not(target_os = "espidf"),
    not(feature = "fixed-no-property-keys"),
    not(feature = "fixed-no-property-assign"),
    feature = "json-stringify"
))]
fn keys(value: &Value) -> Result<Vec<String>> {
    #[cfg_attr(all(target_os = "espidf", not(feature = "regexp"), not(feature = "iterator-protocols")), allow(unused_mut))]
    let mut keys: Vec<String> = match value {
        Value::Object(o) => {
            let properties = &o.borrow().properties;
            let keys = properties.iter().filter(|p| p.enumerable).map(|p| p.key);
            return Ok(super::key_order::names(properties.len(), keys));
        }
        // Array and string indices ascend, and no named property is an index.
        Value::Array(a) => a
            .borrow()
            .items
            .iter()
            .enumerate()
            .filter(|(_, v)| v.is_some())
            .map(|(i, _)| i.to_string())
            .collect(),
        Value::String(s) => (0..s.utf16_len())
            .map(|i| i.to_string())
            .collect(),
        // Stored in Object.keys order already.
        #[cfg(feature = "threading")]
        Value::Frozen(frozen) => return Ok(frozen.keys()),
        _ => return Err("Object.keys requires an object or array".into()),
    };
    #[cfg(any(not(target_os = "espidf"), feature = "regexp", feature = "iterator-protocols"))]
    if let Value::Array(array) = value {
        if let Some(properties) = &array.borrow().named_properties {
            keys.extend(
                properties
                    .borrow()
                    .properties
                    .iter()
                    .filter(|property| property.enumerable)
                    .map(|property| property.key.to_string()),
            );
        }
    }
    Ok(keys)
}
#[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-array-join"), not(feature = "fixed-no-to-string")))]
fn join(array: &Rc<RefCell<Array>>, sep: &str, depth: usize) -> Result<String> {
    if depth > 32 {
        return Err("array string conversion exceeds 32 levels or contains a cycle".into());
    }
    let mut text = String::new();
    for (i, v) in array.borrow().items.iter().enumerate() {
        if i > 0 {
            text.push_str(sep);
        }
        if let Some(v) = v {
            match v {
                Value::Null | Value::Undefined => {}
                Value::String(s) => text.push_str(s),
                _ => text.push_str(&to_string(v, depth + 1)?),
            }
        }
        if text.len() > MAX_STRING_BYTES {
            return Err("produced string exceeds 65536 bytes".into());
        }
    }
    Ok(text)
}
#[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-array-join"), not(feature = "fixed-no-to-string")))]
fn to_string(value: &Value, depth: usize) -> Result<String> {
    match value {
        #[cfg(any(not(target_os="espidf"),feature="iterator-protocols"))]
        Value::Symbol(_)=>Err("cannot implicitly convert a Symbol to a string".into()),
        Value::Array(a) => join(a, ",", depth),
        Value::Object(_) => Ok("[object Object]".into()),
        #[cfg(feature = "threading")]
        Value::Frozen(frozen) => frozen.join(",", depth),
        v => Ok(v.display()),
    }
}

const UNPAIRED_SURROGATE: &str = "operation produces an unpaired UTF-16 surrogate (unsupported)";
// UTF-8 byte length and UTF-16 unit count agree exactly for ASCII.
fn unit_at(text: &crate::Str, index: usize) -> Option<u16> {
    let units = text.utf16_len();
    if index >= units {
        None
    } else if units == text.len() {
        Some(u16::from(text.as_bytes()[index]))
    } else {
        text.encode_utf16().nth(index)
    }
}

/// The internal steps of a loop over the characters of a string. Selector
/// 236 is the UTF-8 length and 237 the character at a byte offset, which
/// must be a character boundary inside of the text.
#[cfg(any(not(target_os = "espidf"), feature = "text-cursor"))]
fn text_cursor(op: usize, args: &[&Value]) -> Result<Value> {
    let Value::String(text) = args[0] else { return Err("expected a string".into()) };
    if op == 236 { return Ok(Value::from(text.len() as i32)); }
    let start = match args[1] {
        Value::Primitive(6, bits) => bits.unpack(6).integer_index(),
        _ => None,
    };
    let rest = start.and_then(|start| text.get(start..)).unwrap_or("");
    let character = rest.chars().next().ok_or("expected a character boundary inside of the string")?;
    Ok(Value::String(rest[..character.len_utf8()].into()))
}

fn unit_value(unit: u16) -> Result<Value> {
    let ch = char::from_u32(u32::from(unit)).ok_or(UNPAIRED_SURROGATE)?;
    let mut utf8 = [0; 4];
    let encoded: &str = ch.encode_utf8(&mut utf8);
    Ok(Value::String(encoded.into()))
}

// Find the first scalar boundary at or after the target UTF-16 offset.
// A returned unit count greater than the target means it split a surrogate.
fn unicode_offset(input: &str, target: usize) -> (usize, usize) {
    let (mut bytes, mut units) = (0, 0);
    for ch in input.chars() {
        if units >= target {
            break;
        }
        bytes += ch.len_utf8();
        units += ch.len_utf16();
    }
    (bytes, units)
}

fn unicode_range(input: &str, start: usize, end: usize) -> Option<(usize, usize)> {
    let (first, offset) = unicode_offset(input, start);
    if offset != start {
        return None;
    }
    let width = end.checked_sub(start)?;
    let (bytes, units) = unicode_offset(&input[first..], width);
    (units == width).then_some((first, first + bytes))
}

fn utf16(units: &[u16]) -> Result<String> {
    String::from_utf16(units).map_err(|_| UNPAIRED_SURROGATE.into())
}
fn position(value: &Value, len: usize, default: usize) -> Result<usize> {
    if matches!(value, Value::Undefined) {
        Ok(default)
    } else {
        Ok(offset(value)?.clamp(0, len as i64) as usize)
    }
}
/// The first match of a text. The general searcher first builds tables, which
/// costs more than the whole scan for a short needle.
fn find_text(text: &str, needle: &str) -> Option<usize> {
    let (text_bytes, bytes) = (text.as_bytes(), needle.as_bytes());
    let Some((&first, rest)) = bytes.split_first().filter(|_| bytes.len() <= 16) else {
        return text.find(needle);
    };
    // A needle starts with a complete character, so no match can split one.
    let last = text_bytes.len().checked_sub(rest.len())?;
    text_bytes[..last].iter().enumerate()
        .find(|&(at, &byte)| byte == first && text_bytes[at + 1..].starts_with(rest))
        .map(|(at, _)| at)
}
impl Registry {
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-methods")))]
    fn string_operation(&mut self, op: usize, args: &[&Value], _other: usize) -> Result<Value> {
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-from-char-code")))]
        if op == 79 {
            return Ok(Value::String(utf16(
                &args
                    .iter()
                    .map(|v| uint32(v).map(|v| v as u16))
                    .collect::<Result<Vec<_>>>()?,
            )?.into()));
        }
        let Value::String(s) = args[0] else {
            return Err("expected a string".into());
        };
        // Length and indexed reads do not need an allocated UTF-16 copy of the
        // whole string. Keep code-unit indexing (including surrogate values for
        // charCodeAt) and the existing lone-surrogate restriction for charAt.
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-length")))]
        if op == 64 {
            return Ok(Value::Number(s.utf16_len() as f64));
        }
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-index")))]
        if op == 65 || op == 66 {
            let index = offset(args[1])?;
            let unit = if index < 0 || index >= s.len() as i64 {
                None
            } else {
                unit_at(s, index as usize)
            };
            return if op == 66 {
                Ok(Value::Number(unit.map_or(f64::NAN, f64::from)))
            } else {
                match unit {
                    Some(unit) => unit_value(unit),
                    None => Ok(Value::String("".into())),
                }
            };
        }
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-slice")))]
        if op == 67 || op == 68 {
            let len = s.utf16_len();
            let (mut start, mut end) = if op == 67 {
                (relative(args[1], len, 0)?, relative(args[2], len, len)?)
            } else {
                (position(args[1], len, 0)?, position(args[2], len, len)?)
            };
            if op == 68 && start > end {
                std::mem::swap(&mut start, &mut end);
            }
            if start == 0 && end == len {
                return Ok(args[0].clone());
            }
            // An empty slice never splits a surrogate, even between its halves.
            if start >= end {
                return Ok(Value::String("".into()));
            }
            if len != s.len() {
                (start, end) = unicode_range(s, start, end).ok_or(UNPAIRED_SURROGATE)?;
            }
            return Ok(Value::String(s[start..end].into()));
        }
        Ok(match op {
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-search")))]
            69..=72 => {
                let len = s.utf16_len();
                let needle = string(args[1])?;
                let start = position(args[2], len, if op == 72 { len } else { 0 })?;
                // Valid UTF-8 needles cannot match half of a surrogate pair.
                // A search can advance past it, an anchored match cannot, and
                // an empty needle matches even at a split offset.
                if needle.is_empty() {
                    return Ok(if op == 69 {
                        Value::Number(start as f64)
                    } else {
                        Value::Bool(true)
                    });
                }
                let ascii = len == s.len();
                let (byte, units) = if ascii || start == 0 {
                    (start, start)
                } else if start == len {
                    (s.len(), len)
                } else {
                    unicode_offset(s, start)
                };
                match op {
                    69 => Value::Number(find_text(&s[byte..], needle).map_or(-1.0, |i| {
                        let offset = if ascii {
                            i
                        } else {
                            s[byte..byte + i].encode_utf16().count()
                        };
                        (units + offset) as f64
                    })),
                    70 => Value::Bool(find_text(&s[byte..], needle).is_some()),
                    71 => Value::Bool(units == start && s[byte..].starts_with(needle)),
                    _ => Value::Bool(units == start && s[..byte].ends_with(needle)),
                }
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-trim")))]
            73 => {
                let trimmed = s.trim().trim_matches('\u{feff}');
                if trimmed.len() == s.len() {
                    args[0].clone()
                } else {
                    Value::String(trimmed.into())
                }
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-lowercase")))]
            74 => string_lowercase(args[0], s)?,
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-uppercase")))]
            75 => string_uppercase(args[0], s)?,
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-split")))]
            76 => string_split(self, s, args, _other)?,
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-replace")))]
            77 => string_replace(s, args)?,
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-repeat")))]
            78 => {
                let n = integer(args[1])?;
                if !n.is_finite()
                    || n < 0.0
                    || n > MAX_STRING_BYTES as f64
                    || s.len().saturating_mul(n as usize) > MAX_STRING_BYTES
                {
                    return Err("invalid or oversized string repeat".into());
                }
                if n == 1.0 {
                    args[0].clone()
                } else {
                    Value::String(s.repeat(n as usize).into())
                }
            }
            _ => Err("unknown string operation")?,
        })
    }
}

// Keep the allocation-heavy transforms identifiable to the fixed-image
// auditor. Length, indexing, slicing and search still have no extra call.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-lowercase")))]
#[cfg_attr(target_os = "espidf", inline(never))]
fn string_lowercase(input: &Value, s: &str) -> Result<Value> {
    case_result(input, s, s.to_lowercase())
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-uppercase")))]
#[cfg_attr(target_os = "espidf", inline(never))]
fn string_uppercase(input: &Value, s: &str) -> Result<Value> {
    case_result(input, s, s.to_uppercase())
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-split")))]
#[cfg_attr(target_os = "espidf", inline(never))]
fn string_split(registry: &mut Registry, s: &str, args: &[&Value], other: usize) -> Result<Value> {
    let limit = if matches!(args[2], Value::Undefined) {
        u32::MAX
    } else {
        uint32(args[2])?
    } as usize;
    let mut output = Vec::new();
    if limit > 0 {
        if matches!(args[1], Value::Undefined) {
            output.push(Some(args[0].clone()));
        } else {
            let sep = string(args[1])?;
            if sep.is_empty() {
                for unit in s.encode_utf16().take(limit) {
                    output.push(Some(unit_value(unit)?));
                }
            } else {
                let mut rest = Some(s);
                while let Some(text) = rest.filter(|_| output.len() < limit) {
                    let end = find_text(text, sep);
                    let part = &text[..end.unwrap_or(text.len())];
                    rest = end.map(|end| &text[end + sep.len()..]);
                    output.push(Some(if part.len() == s.len() {
                        args[0].clone()
                    } else {
                        Value::String(part.into())
                    }));
                    if output.len() > MAX_ITEMS {
                        return Err("split result exceeds 65536 elements".into());
                    }
                }
            }
        }
    }
    registry.new_array(output, other)
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-string-replace")))]
#[cfg_attr(target_os = "espidf", inline(never))]
fn string_replace(s: &str, args: &[&Value]) -> Result<Value> {
    let search = string(args[1])?;
    let replacement = string(args[2])?;
    Ok(if let Some(index) = find_text(s, search) {
        let before = &s[..index];
        let after = &s[index + search.len()..];
        let mut text = String::from(before);
        let mut chars = replacement.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '$' {
                match chars.peek().copied() {
                    Some('$') => {
                        chars.next();
                        text.push('$');
                    }
                    Some('&') => {
                        chars.next();
                        text.push_str(search);
                    }
                    Some('`') => {
                        chars.next();
                        text.push_str(before);
                    }
                    Some('\'') => {
                        chars.next();
                        text.push_str(after);
                    }
                    _ => text.push('$'),
                }
            } else {
                text.push(ch);
            }
            if text.len() > MAX_STRING_BYTES {
                return Err("produced string exceeds 65536 bytes".into());
            }
        }
        if text.len() + after.len() > MAX_STRING_BYTES {
            return Err("produced string exceeds 65536 bytes".into());
        }
        text.push_str(after);
        Value::String(text.into())
    } else {
        args[0].clone()
    })
}

#[inline]
fn case_result(input: &Value, original: &str, changed: String) -> Result<Value> {
    if changed.len() > MAX_STRING_BYTES {
        return Err("produced string exceeds 65536 bytes".into());
    }
    Ok(if changed == original { input.clone() } else { Value::String(changed.into()) })
}

// Selectors 97..=100, 103, 105..=109, 114 and 115 run in their own functions.
// Fixed firmware omits each group its verified package never selects; these
// arms stay out of line there so the linked Rust names show what remains.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math")))]
fn math(op: usize, args: &[&Value]) -> Result<Value> {
    math_value(op, args)
}

// One implementation of numeric conversions, signed zero and argument
// order. The fixed caller supplies a constant selector and a tiny slice.
// Leave libm and parsing kernels out of line in firmware.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math")))]
#[inline(always)]
pub(super) fn math_value(op: usize, args: &[&Value]) -> Result<Value> {
    if op == 112 {
        return Ok(Value::Bool(match args[0] {
            Value::Number(v) => v.is_finite(),
            Value::Primitive(k, bits) => *k <= 8 || bits.unpack(*k).float().is_finite(),
            _ => false,
        }));
    }
    if op == 113 {
        return Ok(Value::Bool(super::primitives::is_nan(args[0])));
    }
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-parse-int")))]
    if op == 114 {
        return math_parse_int(args);
    }
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-parse-float")))]
    if op == 115 {
        return math_parse_float(args);
    }
    // Unary operations and min/max need no heap-allocated argument copy.
    let a = if matches!(op, 101 | 102 | 110 | 111) { 0.0 } else { number(args[0])? };
    Ok(Value::Number(match op {
        96 => a.abs(),
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-rounding")))]
        97..=100 => math_rounding(op, a),
        101 | 102 => {
            let mut result = if op == 101 {
                f64::INFINITY
            } else {
                f64::NEG_INFINITY
            };
            for item in args {
                // Validate later operands even after NaN, as eager conversion did.
                let value = number(item)?;
                if value.is_nan() {
                    result = f64::NAN;
                    continue;
                }
                if op == 101 {
                    if value < result || (value == 0.0 && result == 0.0 && value.is_sign_negative())
                    {
                        result = value;
                    }
                } else if value > result
                    || (value == 0.0 && result == 0.0 && value.is_sign_positive())
                {
                    result = value;
                }
            }
            result
        }
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-sqrt")))]
        103 => math_sqrt(a),
        104 => {
            if a.is_nan() || a == 0.0 {
                a
            } else {
                a.signum()
            }
        }
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-trig")))]
        105 | 106 => math_trig(op, a),
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-tan")))]
        107 => math_tan(a),
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-log")))]
        108 => math_log(a),
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-exp")))]
        109 => math_exp(a),
        110 => uint32(args[0])?.wrapping_mul(uint32(args[1])?) as i32 as f64,
        111 => uint32(args[0])?.leading_zeros() as f64,
        _ => return Err("unknown Math operation".into()),
    }))
}
// Math.floor, ceil, round and trunc.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-rounding")))]
#[cfg_attr(target_os = "espidf", inline(never))]
fn math_rounding(op: usize, a: f64) -> f64 {
    match op {
        97 => a.floor(),
        98 => a.ceil(),
        99 => {
            if a.fract() == 0.0 || !a.is_finite() {
                a
            } else if a >= -0.5 && a < 0.0 {
                -0.0
            } else {
                let lower = a.floor();
                if a - lower >= 0.5 {
                    lower + 1.0
                } else {
                    lower
                }
            }
        }
        _ => a.trunc(),
    }
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-sqrt")))]
#[cfg_attr(target_os = "espidf", inline(never))]
fn math_sqrt(a: f64) -> f64 {
    a.sqrt()
}
// Math.sin and Math.cos share the libm argument reduction.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-trig")))]
#[cfg_attr(target_os = "espidf", inline(never))]
fn math_trig(op: usize, a: f64) -> f64 {
    if op == 105 {
        a.sin()
    } else {
        a.cos()
    }
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-tan")))]
#[cfg_attr(target_os = "espidf", inline(never))]
fn math_tan(a: f64) -> f64 {
    a.tan()
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-log")))]
#[cfg_attr(target_os = "espidf", inline(never))]
fn math_log(a: f64) -> f64 {
    a.ln()
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-exp")))]
#[cfg_attr(target_os = "espidf", inline(never))]
fn math_exp(a: f64) -> f64 {
    a.exp()
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-parse-int")))]
#[cfg_attr(target_os = "espidf", inline(never))]
fn math_parse_int(args: &[&Value]) -> Result<Value> {
    Ok(Value::Number(parse_int(
        string(args[0])?,
        uint32(args[1])? as i32,
    )))
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-parse-float")))]
#[cfg_attr(target_os = "espidf", inline(never))]
fn math_parse_float(args: &[&Value]) -> Result<Value> {
    Ok(Value::Number(parse_float(string(args[0])?)))
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-parse-int")))]
fn parse_int(input: &str, mut radix: i32) -> f64 {
    let mut text = input.trim_start();
    let mut sign = 1.0;
    if let Some(v) = text.strip_prefix('-') {
        sign = -1.0;
        text = v;
    } else if let Some(v) = text.strip_prefix('+') {
        text = v;
    }
    if radix != 0 && !(2..=36).contains(&radix) {
        return f64::NAN;
    }
    if (radix == 0 || radix == 16) && (text.starts_with("0x") || text.starts_with("0X")) {
        text = &text[2..];
        radix = 16;
    } else if radix == 0 {
        radix = 10;
    }
    let mut count = 0;
    let mut value = 0.0;
    for ch in text.chars() {
        let Some(n) = ch.to_digit(radix as u32) else {
            break;
        };
        value = value * radix as f64 + n as f64;
        count += 1;
    }
    if count == 0 {
        f64::NAN
    } else {
        value * sign
    }
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-parse-float")))]
fn parse_float(input: &str) -> f64 {
    let text = input.trim_start();
    if text.starts_with("Infinity") || text.starts_with("+Infinity") {
        return f64::INFINITY;
    }
    if text.starts_with("-Infinity") {
        return f64::NEG_INFINITY;
    }
    let bytes = text.as_bytes();
    let mut end = 0;
    if bytes.first().is_some_and(|c| *c == b'+' || *c == b'-') {
        end += 1;
    }
    let mut digits = 0;
    while bytes.get(end).is_some_and(u8::is_ascii_digit) {
        end += 1;
        digits += 1;
    }
    if bytes.get(end) == Some(&b'.') {
        end += 1;
        while bytes.get(end).is_some_and(u8::is_ascii_digit) {
            end += 1;
            digits += 1;
        }
    }
    if digits == 0 {
        return f64::NAN;
    }
    let mantissa = end;
    if bytes.get(end).is_some_and(|c| *c == b'e' || *c == b'E') {
        end += 1;
        if bytes.get(end).is_some_and(|c| *c == b'+' || *c == b'-') {
            end += 1;
        }
        let start = end;
        while bytes.get(end).is_some_and(u8::is_ascii_digit) {
            end += 1;
        }
        if start == end {
            end = mantissa;
        }
    }
    text[..end].parse().unwrap_or(f64::NAN)
}

#[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
#[path = "json_encode.rs"]
pub(crate) mod json_encode;
#[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
use super::text::json_output::JsonText;

/// Fixed storage of a record from an object literal, without its strings.
#[cfg(any(not(target_os = "espidf"), all(feature = "json-stringify", feature = "packed-records")))]
pub(super) fn literal_charge(layout: &super::record_layout::Layout) -> usize {
    OBJECT_BYTES + layout.fixed_charge()
}

#[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
pub(super) fn stringify(value: &Value) -> Result<Value> {
    let mut text = JsonText::new();
    Ok(if json_value(value, &mut text, &mut Vec::new(), 0)? {
        Value::String(text.finish())
    } else {
        Value::Undefined
    })
}

#[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
fn json_value(
    value: &Value,
    out: &mut JsonText,
    seen: &mut Vec<usize>,
    depth: usize,
) -> Result<bool> {
    if depth > 32 {
        return Err("JSON nesting exceeds 32 levels".into());
    }
    match value {
        #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
        Value::BigInt(_) => {
            return Err("JSON cannot serialize BigInt; convert it to a string explicitly".into())
        }
        #[cfg(any(not(target_os="espidf"),feature="iterator-protocols"))]
        Value::Symbol(_) => return Ok(false),
        Value::Undefined | Value::Callable(_) => return Ok(false),
        Value::Null => out.ascii("null"),
        Value::Bool(v) => out.ascii(if *v { "true" } else { "false" }),
        Value::Number(v) => super::primitives::json_f64(out, *v),
        Value::Primitive(k, bits) => json_encode::primitive(out, bits.unpack(*k)),
        Value::String(v) => out.string(v),
        // Acyclic by construction: no seen-set entry is needed.
        #[cfg(feature = "threading")]
        Value::Frozen(frozen) => frozen.json(out, depth)?,
        Value::Object(o) => {
            let id = Rc::as_ptr(o) as usize;
            if seen.contains(&id) {
                return Err("JSON cannot serialize a cyclic value".into());
            }
            let object = o.borrow();
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            let encoded = json_encode::record(id, &object.properties, out, seen, depth)?;
            #[cfg(all(target_os = "espidf", not(feature = "packed-records")))]
            let encoded = false;
            if !encoded {
                seen.push(id);
                out.ascii("{");
                if !json_encode::ordinary(&object.properties, out, seen, depth)? {
                    drop(object);
                    let mut first = true;
                    for key in keys(value)? {
                        let val = get(value, &key)?;
                        json_encode::append(&mut first, &key, &val, out, seen, depth)?;
                    }
                }
                out.ascii("}");
                seen.pop();
            }
        }
        Value::Array(a) => {
            let id = Rc::as_ptr(a) as usize;
            if seen.contains(&id) {
                return Err("JSON cannot serialize a cyclic value".into());
            }
            seen.push(id);
            out.ascii("[");
            for (i, v) in a.borrow().items.iter().enumerate() {
                if i > 0 {
                    out.ascii(",");
                }
                if let Some(v) = v {
                    if !json_value(v, out, seen, depth + 1)? {
                        out.ascii("null");
                    }
                } else {
                    out.ascii("null");
                }
            }
            out.ascii("]");
            seen.pop();
        }
        _ => return Err("JSON supports ordinary objects, arrays, and primitive values".into()),
    }
    if out.len() > MAX_STRING_BYTES {
        return Err("JSON result exceeds 65536 bytes".into());
    }
    Ok(true)
}
#[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
struct JsonParser<'a> {
    text: &'a str,
    bytes: &'a [u8],
    pos: usize,
}
#[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
impl<'a> JsonParser<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text,
            bytes: text.as_bytes(),
            pos: 0,
        }
    }
    #[inline]
    fn space(&mut self) {
        self.pos = crate::text::json_scan::space(self.bytes, self.pos);
    }
    #[inline]
    fn take(&mut self, value: u8) -> bool {
        // Most separators are adjacent to the preceding token. Leave
        // whitespace scanning and diagnostics on the less common path.
        if self.bytes.get(self.pos) != Some(&value) {
            self.space();
            if self.bytes.get(self.pos) != Some(&value) { return false; }
        }
        self.pos += 1;
        true
    }
    fn parse(mut self, registry: &mut Registry, other: usize) -> Result<Value> {
        self.space();
        // Parsing cannot call application code or settle native completions;
        // `other` is the same fixed quota snapshot used by the uncached parser.
        // Primitive JSON allocates no containers and needs no registry scan.
        if !matches!(self.bytes.get(self.pos), Some(b'{' | b'[')) {
            return self.parse_value(registry, other);
        }
        debug_assert!(registry.json_storage_bound.get().is_none());
        // A complete scalar row has exactly one publication. Its ordinary
        // growth check already covers the full charge. Start a nested
        // accounting scope only if we actually need the recursive builder.
        if self.bytes[self.pos] == b'{' {
            self.pos += 1;
            if let Some(result) = self.repeated_object(registry, other, 0) {
                return self.finish(result?);
            }
            // Bound retries and temporary data when a late field turns
            // out to be nested. Larger documents use the streaming parser.
            if self.bytes.len() <= 2048 && !registry.exact_growth() {
                if let Some(result) = self.first_object(registry, other) {
                    return result;
                }
            }
            self.pos -= 1;
        }
        registry.with_storage_scope(|registry| self.parse_value(registry, other))
    }
    fn parse_value(mut self, registry: &mut Registry, other: usize) -> Result<Value> {
        let result = self.value(registry, other, 0)?;
        self.finish(result)
    }
    fn finish(mut self, result: Value) -> Result<Value> {
        self.space();
        if self.pos != self.bytes.len() {
            return Err("invalid JSON trailing input".into());
        }
        Ok(result)
    }
    /// A JSON string's contents. Escape-free strings borrow the input; others
    /// decode straight to UTF-8, pairing `\u` surrogate escapes. An unpaired
    /// surrogate fails only when its string closes, as UTF-16 decoding of the
    /// whole string did, so a later syntax error in it still takes precedence.
    fn text(&mut self) -> Result<std::borrow::Cow<'a, str>> {
        if !self.take(b'"') {
            return Err("invalid JSON string".into());
        }
        let mut decoded: Option<String> = None;
        // A `\u` high surrogate still waiting for its low half.
        let mut high: Option<u16> = None;
        let mut unpaired = false;
        let mut start = self.pos;
        loop {
            self.pos = crate::text::json_scan::string_end(self.bytes, self.pos);
            let byte = *self.bytes.get(self.pos).ok_or("unterminated JSON string")?;
            if byte == b'"' || byte == b'\\' {
                // Both delimiters are ASCII, so the chunk ends on a character
                // boundary of the (valid UTF-8) input.
                let chunk = &self.text[start..self.pos];
                self.pos += 1;
                if byte == b'"' && decoded.is_none() {
                    return Ok(std::borrow::Cow::Borrowed(chunk));
                }
                let out = decoded.get_or_insert_with(String::new);
                if !chunk.is_empty() {
                    // Literal text never begins with a low surrogate.
                    unpaired |= high.take().is_some();
                    out.push_str(chunk);
                }
                if byte == b'"' {
                    if unpaired || high.is_some() {
                        return Err(UNPAIRED_SURROGATE.into());
                    }
                    return Ok(std::borrow::Cow::Owned(decoded.unwrap_or_default()));
                }
                let escaped = *self.bytes.get(self.pos).ok_or("invalid JSON escape")?;
                self.pos += 1;
                let unit = match escaped {
                    b'"' => 34,
                    b'\\' => 92,
                    b'/' => 47,
                    b'b' => 8,
                    b'f' => 12,
                    b'n' => 10,
                    b'r' => 13,
                    b't' => 9,
                    b'u' => {
                        let raw = self
                            .bytes
                            .get(self.pos..self.pos + 4)
                            .ok_or("invalid JSON unicode escape")?;
                        self.pos += 4;
                        // JSON requires four hex digits. Integer parsing also accepts a sign.
                        let mut code = 0u16;
                        for &byte in raw {
                            let digit = (byte as char).to_digit(16).ok_or("invalid JSON unicode escape")?;
                            code = (code << 4) | digit as u16;
                        }
                        code
                    }
                    _ => return Err("invalid JSON escape".into()),
                };
                match unit {
                    0xd800..=0xdbff => unpaired |= high.replace(unit).is_some(),
                    0xdc00..=0xdfff => match high.take() {
                        Some(lead) => out.push(
                            char::from_u32(
                                0x10000
                                    + ((u32::from(lead) - 0xd800) << 10)
                                    + (u32::from(unit) - 0xdc00),
                            )
                            .unwrap(),
                        ),
                        None => unpaired = true,
                    },
                    _ => {
                        unpaired |= high.take().is_some();
                        out.push(char::from_u32(u32::from(unit)).unwrap());
                    }
                }
                start = self.pos;
            } else if byte < 32 {
                return Err("invalid JSON string control character".into());
            } else {
                self.pos += 1;
            }
        }
    }
    // Cold flat roots can intern the final layout once instead of copying a
    // chain of prefix shapes. Keep the key scratch off recursive frames.
    // A miss never advances the caller's cursor. Duplicates (including
    // escaped aliases), nested values and malformed inputs therefore retain
    // the incremental parser's replacement semantics and error priority.
    #[inline(never)]
    fn first_object(&self, registry: &mut Registry, other: usize) -> Option<Result<Value>> {
        let mut slots = Vec::new();
        let Some((shape, charge)) = self.first_slots(registry, &mut slots) else {
            registry.discard_json_slots(slots);
            return None;
        };
        registry.json_shapes.remember(&shape, true);
        Some(registry.new_json_slots(shape, slots, charge, other))
    }

    fn first_slots(
        &self, registry: &mut Registry, slots: &mut Vec<Value>,
    ) -> Option<(Rc<super::object_shapes::Shape>, usize)> {
        const FIELDS: usize = 8;
        let mut keys = [""; FIELDS];
        let mut cursor = Self { text: self.text, bytes: self.bytes, pos: self.pos };
        let mut charge = 0;
        for i in 0..FIELDS {
            let std::borrow::Cow::Borrowed(key) = cursor.text().ok()? else { return None };
            if keys[..i].contains(&key) || !cursor.take(b':') { return None; }
            cursor.space();
            let byte = *cursor.bytes.get(cursor.pos)?;
            if matches!(byte, b'{' | b'[') { return None; }
            let value = cursor.scalar(byte).ok()?;
            keys[i] = key;
            charge += key.len() + value.string_bytes();
            if i == 0 { *slots = registry.json_slots(4); }
            slots.push(value);
            if cursor.take(b'}') {
                cursor.space();
                if cursor.pos != cursor.bytes.len() { return None; }
                let shape = registry.shapes.flat_json_shape(keys[..slots.len()].iter().copied())?;
                return Some((shape, charge));
            }
            if !cursor.take(b',') { return None; }
        }
        None
    }

    // The value position after one literal key. Accept compact separators
    // together, or consume exactly the normal whitespace grammar. The cached
    // shape admits only unescaped key bytes, so equality is sufficient.
    #[inline]
    fn literal_key(&self, first: bool, key: &str) -> Option<usize> {
        // Keys are short. A bounded byte loop costs less than a library call
        // on the MCU, whose input is rarely aligned with the shape's names.
        #[inline]
        fn same(left: &[u8], right: &[u8]) -> bool {
            if left.len() > 16 { return left == right; }
            left.len() == right.len() && left.iter().zip(right).all(|(a, b)| a == b)
        }
        let lead = 2 - usize::from(first);
        if let Some(span) = self.bytes.get(self.pos..self.pos + key.len() + lead + 2) {
            if let [body @ .., b'"', b':'] = span {
                if (first || body[0] == b',') && body[lead - 1] == b'"' {
                    return same(&body[lead..], key.as_bytes()).then_some(self.pos + span.len());
                }
            }
        }
        self.spaced_key(first, key)
    }

    #[inline(never)]
    fn spaced_key(&self, first: bool, key: &str) -> Option<usize> {
        let mut cursor = Self { text: self.text, bytes: self.bytes, pos: self.pos };
        if !first && !cursor.take(b',') || !cursor.take(b'"') { return None; }
        let end = cursor.pos + key.len();
        if cursor.bytes.get(cursor.pos..end)? != key.as_bytes() || cursor.bytes.get(end) != Some(&b'"') {
            return None;
        }
        cursor.pos = end + 1;
        cursor.take(b':').then_some(cursor.pos)
    }

    // Untyped input has no schema. Match a recent flat object's full key
    // sequence before publishing a new object with the same immutable shape.
    // Nested input, duplicates, new orders, escapes and malformed values keep
    // their original parser and allocation order on any mismatch.
    fn repeated_object(&mut self, registry: &mut Registry, other: usize, depth: usize) -> Option<Result<Value>> {
        // A child at depth 33 must fail in the ordinary parser, after
        // the same object reservation and key checks as a cold shape.
        if depth >= 32 || registry.exact_growth() { return None; }
        let mut slots = Vec::new();
        let Some((shape, charge, end)) = self.repeated_slots(registry, &mut slots) else {
            registry.discard_json_slots(slots);
            return None;
        };
        self.pos = end;
        Some(registry.new_json_slots(shape, slots, charge, other))
    }

    // Follow one remembered shape until its next key differs from the input,
    // then change to another that starts with the same keys. Values already
    // read stay valid because a slot's position depends only on that prefix.
    // The original cursor is untouched until a complete shape and its closing
    // brace match, and shape keys are unique by construction.
    fn repeated_slots(
        &self, registry: &mut Registry, slots: &mut Vec<Value>,
    ) -> Option<(Rc<super::object_shapes::Shape>, usize, usize)> {
        type Current = (usize, Rc<super::object_shapes::Shape>);
        // Entries before the current one have already failed at this or an
        // earlier key, and shapes never change.
        #[inline(never)]
        fn other_shape(
            shapes: &JsonShapes, current: Option<&Current>, index: usize, matches: impl Fn(&[Rc<str>]) -> Option<usize>,
        ) -> Option<(Current, usize)> {
            let from = current.map_or(0, |(at, _)| at + 1);
            for (at, entry) in shapes.0.iter().enumerate().skip(from) {
                let Some(shape) = entry.as_ref().and_then(Weak::upgrade) else { continue };
                if current.is_some_and(|(_, old)| shape.keys().get(..index) != old.keys().get(..index)) { continue; }
                if let Some(pos) = matches(shape.keys()) { return Some(((at, shape), pos)); }
            }
            None
        }
        let mut cursor = Self { text: self.text, bytes: self.bytes, pos: self.pos };
        let mut current: Option<Current> = None;
        let mut charge = 0;
        for index in 0.. {
            let known = current.as_ref().and_then(|(_, shape)| shape.keys().get(index));
            cursor.pos = match known.and_then(|key| cursor.literal_key(index == 0, key)) {
                Some(pos) => pos,
                None => {
                    if index != 0 && cursor.take(b'}') { break; }
                    let (next, pos) = other_shape(&registry.json_shapes, current.as_ref(), index,
                        |keys| cursor.literal_key(index == 0, keys.get(index)?))?;
                    current = Some(next);
                    pos
                }
            };
            cursor.space();
            let byte = *cursor.bytes.get(cursor.pos)?;
            if matches!(byte, b'{' | b'[') { return None; }
            let item = if byte == b'"' {
                let text = registry.json_field_text(index, cursor.text, &mut cursor.pos, usize::MAX);
                Value::String(match text {
                    Some(value) => value,
                    None => cursor.text().ok()?.as_ref().into(),
                })
            } else {
                cursor.scalar(byte).ok()?
            };
            let keys = current.as_ref()?.1.keys();
            charge += keys.get(index)?.len() + item.string_bytes();
            if index == 0 { *slots = registry.json_slots(keys.len()); }
            slots.push(item);
        }
        // The object ended. A shape may still have more keys than the input.
        if current.as_ref()?.1.keys().len() != slots.len() {
            let ended = |keys: &[Rc<str>]| (keys.len() == slots.len()).then_some(cursor.pos);
            current = Some(other_shape(&registry.json_shapes, current.as_ref(), slots.len(), ended)?.0);
        }
        let (at, shape) = current?;
        if at != 0 { registry.json_shapes.promote(at); }
        Some((shape, charge, cursor.pos))
    }
    fn value(&mut self, registry: &mut Registry, other: usize, depth: usize) -> Result<Value> {
        if depth > 32 {
            return Err("JSON nesting exceeds 32 levels".into());
        }
        self.space();
        let byte = *self.bytes.get(self.pos).ok_or("unexpected JSON end")?;
        match byte {
            b'{' => {
                self.pos += 1;
                if depth != 0 {
                    if let Some(result) = self.repeated_object(registry, other, depth) {
                        return result;
                    }
                }
                let value = registry.new_object(None, other)?;
                if self.take(b'}') {
                    return Ok(value);
                }
                let Value::Object(object) = &value else {
                    unreachable!()
                };
                let mut flat = true;
                loop {
                    let key = self.text()?;
                    if !self.take(b':') {
                        return Err("invalid JSON object separator".into());
                    }
                    let item = self.value(registry, other, depth + 1)?;
                    flat &= !matches!(&item, Value::Object(_) | Value::Array(_));
                    // A parsed object has no prototype and only plain data
                    // properties, so assignment is a plain put; a duplicate key
                    // replaces its value in place.
                    registry.put_data(object, &key, item, other)?;
                    if self.take(b'}') {
                        break;
                    }
                    if !self.take(b',') {
                        return Err("invalid JSON object delimiter".into());
                    }
                }
                if flat {
                    if let Properties::Shaped { shape, .. } = &object.borrow().properties {
                        registry.json_shapes.remember(shape, false);
                    }
                }
                Ok(value)
            }
            b'[' => {
                self.pos += 1;
                let value = registry.new_array(Vec::new(), other)?;
                if self.take(b']') {
                    return Ok(value);
                }
                let Value::Array(array) = &value else {
                    unreachable!()
                };
                let mut i = 0;
                loop {
                    let item = self.value(registry, other, depth + 1)?;
                    // Element `i` of a parsed array is always its next one.
                    if i >= MAX_ITEMS {
                        return Err("ordinary array exceeds 65536 elements".into());
                    }
                    registry.check_growth(VALUE_BYTES + item.string_bytes(), other)?;
                    array.borrow_mut().items.push(Some(item));
                    i += 1;
                    if self.take(b']') {
                        break;
                    }
                    if !self.take(b',') {
                        return Err("invalid JSON array delimiter".into());
                    }
                }
                Ok(value)
            }
            _ => self.scalar(byte),
        }
    }

    // Both ordinary values and cached flat rows decode the same token at
    // the first non-space byte. No recursive parser frame or registry is
    // needed for a scalar, and speculative reads cannot publish an object.
    fn scalar(&mut self, byte: u8) -> Result<Value> {
        match byte {
            b'"' => match crate::Str::json_string(self.text, &mut self.pos, usize::MAX) {
                Some(value) => Ok(Value::String(value)),
                None => Ok(Value::String(self.text()?.as_ref().into())),
            },
            b't' | b'f' | b'n' => {
                // Byte patterns compile to loads instead of a memcmp call.
                let (len, value) = match self.bytes.get(self.pos..).unwrap_or_default() {
                    [b't', b'r', b'u', b'e', ..] => (4, Value::Bool(true)),
                    [b'f', b'a', b'l', b's', b'e', ..] => (5, Value::Bool(false)),
                    [b'n', b'u', b'l', b'l', ..] => (4, Value::Null),
                    _ => return Err("invalid JSON token".into()),
                };
                self.pos += len;
                Ok(value)
            }
            b'-' | b'0'..=b'9' => {
                let start = self.pos;
                if self.bytes[self.pos] == b'-' {
                    self.pos += 1;
                }
                use crate::text::json_scan::{digit_group, small_double, POW10};
                let begin = self.pos;
                let negative = begin != start;
                // Leave a second leading digit for the parent delimiter
                // check, matching the ordinary parser's diagnostic.
                let (first, end) = if self.bytes.get(begin) == Some(&b'0') {
                    (0, begin + 1)
                } else {
                    digit_group(self.bytes, begin)
                };
                if begin == end { return Err("invalid JSON number".into()); }
                self.pos = end;
                if end - begin == 9 && self.bytes.get(end).is_some_and(u8::is_ascii_digit) {
                    let (second, tail) = digit_group(self.bytes, end);
                    self.pos = tail;
                    if !matches!(self.bytes.get(tail), Some(b'0'..=b'9' | b'.' | b'e' | b'E')) {
                        let n = u64::from(first) * u64::from(POW10[tail - end]) + u64::from(second);
                        // The combined value is exact in u64 for up to 18 digits.
                        // Convert only once, including values on either side of 2^53.
                        let magnitude = n as f64;
                        return Ok(Value::Number(if negative { -magnitude } else { magnitude }));
                    }
                    while self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                        self.pos += 1;
                    }
                } else if !matches!(self.bytes.get(end), Some(b'.' | b'e' | b'E')) {
                    return Ok(Value::Number(small_double(first, 0, negative)));
                } else if let Some((n, places, tail)) =
                    crate::text::json_scan::short_suffix(self.bytes, begin, end, first)
                {
                    self.pos = tail;
                    return Ok(Value::Number(crate::text::json_scan::decimal_double(n, places, negative)));
                }
                if self.bytes.get(self.pos) == Some(&b'.') {
                    self.pos += 1;
                    let begin = self.pos;
                    while self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                        self.pos += 1;
                    }
                    if begin == self.pos {
                        return Err("invalid JSON fraction".into());
                    }
                }
                if self
                    .bytes
                    .get(self.pos)
                    .is_some_and(|c| *c == b'e' || *c == b'E')
                {
                    self.pos += 1;
                    if self
                        .bytes
                        .get(self.pos)
                        .is_some_and(|c| *c == b'+' || *c == b'-')
                    {
                        self.pos += 1;
                    }
                    let begin = self.pos;
                    while self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                        self.pos += 1;
                    }
                    if begin == self.pos {
                        return Err("invalid JSON exponent".into());
                    }
                }
                // The source is UTF-8 and the number grammar consumed
                // only ASCII bytes. Reuse its checked character boundaries.
                let text = self.text.get(start..self.pos).ok_or("invalid JSON number")?;
                Ok(Value::Number(
                    text.parse().map_err(|_| "invalid JSON number")?,
                ))
            }
            _ => Err("invalid JSON value".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn n(value: f64) -> Value {
        Value::Number(value)
    }
    fn s(value: &str) -> Value {
        Value::String(value.into())
    }
    fn run(r: &mut Registry, op: usize, args: &[Value]) -> Value {
        r.operation(op, &args.iter().collect::<Vec<_>>(), 0)
            .unwrap()
    }
    #[test]
    fn a_text_cursor_steps_over_whole_characters() {
        let mut r = Registry::default();
        let at = |offset: i32| Value::from(offset);
        for text in ["", "a", "a\u{e9}\u{65e5}\u{1f600}b", "a longer text with its own record \u{e9}"] {
            let source = s(text);
            assert_eq!(run(&mut r, 236, &[source.clone()]), at(text.len() as i32));
            let mut offset = 0;
            for c in text.chars() {
                for inside in 1..c.len_utf8() {
                    assert!(r.operation(237, &[&source, &at((offset + inside) as i32)], 0).is_err());
                }
                assert_eq!(run(&mut r, 237, &[source.clone(), at(offset as i32)]), s(&c.to_string()));
                offset += c.len_utf8();
            }
            for outside in [text.len() as i32, text.len() as i32 + 1, -1, i32::MIN, i32::MAX] {
                assert!(r.operation(237, &[&source, &at(outside)], 0).is_err());
            }
            assert!(r.operation(237, &[&source, &n(0.0)], 0).is_err());
        }
        assert!(r.operation(236, &[&n(1.0)], 0).is_err());
        assert!(r.operation(237, &[&n(1.0), &at(0)], 0).is_err());
    }

    #[test]
    fn mixed_inline_record_keeps_scalar_and_root_in_owner_across_alias_writes() {
        use crate::record_layout::{Layout, LayoutRef};
        let mut r = Registry::default();
        let layout = LayoutRef::new(Layout::checked(vec![
            ("x".into(), 11), ("child".into(), 13),
        ], 9).unwrap());
        let child = r.new_object(None, 0).unwrap();
        let weak = Rc::downgrade(object(&child).unwrap());
        let init = [Some(n(4.0)), Some(child)];
        let value = r.new_struct(&layout, &Value::Null, &init, 0).unwrap();
        drop(init);
        let alias = value.clone();
        let addresses = |value: &Value| {
            let mut header = object(value).unwrap().borrow_mut();
            let start = std::ptr::from_ref(&*header) as usize;
            let end = start + std::mem::size_of::<Object>();
            let Properties::Mixed(body) = &mut header.properties else { panic!() };
            assert!(body.layout.same(&layout));
            let scalar = body.scalar_slot(0, 11).unwrap() as usize;
            let root = std::ptr::from_ref(&*body.get(1)) as usize;
            assert!(scalar >= start && scalar + 8 <= end);
            assert!(root >= start && root + VALUE_BYTES <= end);
            assert_eq!(scalar % std::mem::align_of::<u64>(), 0);
            (scalar, root)
        };
        let before = addresses(&value);
        assert_eq!(weak.strong_count(), 1);
        assert_eq!(r.storage_bytes(), 2 * OBJECT_BYTES + 6 * VALUE_BYTES + 6);
        r.set_key(&alias, "x", n(-0.0), 0).unwrap();
        r.set_key(&alias, "child", s("new"), 0).unwrap();
        assert_eq!(weak.strong_count(), 0);
        assert_eq!(addresses(&alias), before);
        assert_eq!(get(&value, "child").unwrap(), s("new"));
        assert_eq!(object(&value).unwrap().borrow().properties.native_scalar_at(0, 11), Some((-0.0f64).to_bits()));
        assert_eq!(r.storage_bytes(), OBJECT_BYTES + 6 * VALUE_BYTES + 9);
        drop((value, alias));
        assert_eq!(r.storage_bytes(), 0);
    }

    #[test]
    fn mixed_allocation_batches_weak_pruning_but_rechecks_pressure_and_quota() {
        use crate::record_layout::{Layout, LayoutRef};
        let mut r = Registry::default();
        let scalar = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        let leaf = r.new_record(scalar, 0).unwrap();
        let layout = LayoutRef::new(Layout::new(vec![("x".into(), 11), ("y".into(), 13)]).unwrap());
        let init = [Some(n(1.0)), Some(s("a"))];
        let base = r.storage_bytes();
        let quota = MAX_STRING_STORAGE_BYTES - base - OBJECT_BYTES - 6 * VALUE_BYTES - 3;
        assert!(r.new_struct(&layout, &Value::Null, &init, quota + 1).is_err());
        for _ in 0..64 {
            let value = r.new_struct(&layout, &Value::Null, &init, 0).unwrap();
            assert!(r.objects.len() <= 16);
            assert_eq!(r.scalar_tail, 1);
            assert!(r.objects.last().unwrap().upgrade().unwrap().borrow().scalar_leaf());
            assert!(r.tracked_objects().last().unwrap().ptr_eq(&Rc::downgrade(object(&value).unwrap())));
        }
        assert_eq!(r.storage_bytes(), base);
        let mut live = vec![r.new_struct(&layout, &Value::Null, &init, quota).unwrap()];
        for _ in 2..MAX_CONTAINERS {
            live.push(r.new_struct(&layout, &Value::Null, &init, 0).unwrap());
        }
        assert!(r.new_struct(&layout, &Value::Null, &init, 0).unwrap_err().contains("limit exceeded"));
        live.pop();
        assert!(r.new_struct(&layout, &Value::Null, &init, 0).is_ok());
        drop((leaf, live));
        assert_eq!(r.storage_bytes(), 0);
    }

    #[test]
    fn mixed_layout_preserves_slots_aliases_exact_quota_and_mismatch_fallback() {
        let mut r = Registry::default();
        let layout = crate::record_layout::LayoutRef::new(crate::record_layout::Layout::new(vec![
            ("id".into(), 11), ("name".into(), 13), ("on".into(), 12),
        ]).unwrap());
        let init = [Some(n(-0.0)), Some(s("lamp")), Some(Value::Bool(true))];
        let cost = OBJECT_BYTES + 9 * VALUE_BYTES + 8 + 4;
        let quota = MAX_STRING_STORAGE_BYTES - cost;
        assert!(r.new_struct(&layout, &Value::Undefined, &init, 0).is_err());
        assert!(r.reserve_native_struct(&layout, 0, None).is_err());
        assert!(r.new_struct(&layout, &Value::Null, &init, quota + 1).is_err());
        assert_eq!(r.storage_bytes(), 0);
        let value = r.new_struct(&layout, &Value::Null, &init, quota).unwrap();
        let alias = value.clone();
        let owner = object(&value).unwrap();
        assert_eq!(r.storage_bytes(), cost);
        assert!(matches!(owner.borrow().properties, Properties::Mixed(_)));
        assert_eq!(owner.borrow().properties.native_scalar_at(0, 11), Some((-0.0f64).to_bits()));
        assert!(!owner.borrow_mut().properties.set_native_scalar_at(1, 11, 7));
        assert!(r.set_key(&alias, "name", s("lamps"), quota).is_err());
        assert_eq!(run(&mut r, 1, &[value.clone(), s("name")]), s("lamp"));
        r.set_key(&alias, "name", s("lamps"), 0).unwrap();
        r.set_key(&alias, "on", Value::Bool(false), 0).unwrap();
        assert_eq!(r.storage_bytes(), cost + 1);
        assert!(matches!(owner.borrow().properties, Properties::Mixed(_)));
        assert_eq!(run(&mut r, 128, &[value.clone()]), s(r#"{"id":0,"name":"lamps","on":false}"#));
        r.set_key(&value, "id", s("dynamic"), 0).unwrap();
        assert!(matches!(owner.borrow().properties, Properties::Dictionary(_)));
        assert_eq!(run(&mut r, 1, &[alias, s("id")]), s("dynamic"));

        let wider = [Some(s("not numeric")), Some(s("lamp")), Some(Value::Bool(true))];
        let ordinary = r.new_struct(&layout, &Value::Null, &wider, 0).unwrap();
        assert!(!matches!(object(&ordinary).unwrap().borrow().properties, Properties::Mixed(_)));
        assert_eq!(run(&mut r, 1, &[ordinary, s("id")]), s("not numeric"));
    }

    #[test]
    fn storage_bound_covers_declared_growth_until_the_next_exact_scan() {
        let mut r = Registry::default();
        assert_eq!(r.storage_bound(), 0);
        let object = run(&mut r, 0, &[Value::Null]);
        let array = run(&mut r, 5, &[n(1.0), s("two")]);
        run(&mut r, 2, &[object.clone(), s("name"), s("a longer string value")]);
        run(&mut r, 6, &[array.clone(), s("three")]);
        let exact = r.scan_storage_bytes();
        assert!(exact > 0);
        assert!(r.storage_bound() >= exact);
        // Released storage keeps the bound high until an exact scan lowers it.
        drop(array);
        let released = r.scan_storage_bytes();
        assert!(released < exact);
        assert!(r.storage_bound() >= exact);
        assert_eq!(r.storage_bytes(), released);
        assert_eq!(r.storage_bound(), released);
        // A store that cannot grow leaves the bound where it was.
        run(&mut r, 2, &[object.clone(), s("name"), s("short")]);
        assert_eq!(r.storage_bound(), released);
        assert!(r.scan_storage_bytes() <= released);
    }
    #[test]
    fn undefined_truthiness_and_javascript_integer_operations() {
        let mut r = Registry::default();
        assert_ne!(Value::Undefined, Value::Null);
        for value in [
            Value::Undefined,
            Value::Null,
            n(0.0),
            n(-0.0),
            n(f64::NAN),
            s(""),
        ] {
            assert_eq!(run(&mut r, 32, &[value]), Value::Bool(false));
        }
        assert_eq!(run(&mut r, 34, &[Value::Undefined]), s("undefined"));
        assert_eq!(run(&mut r, 43, &[n(-1.0), n(0.0)]), n(4294967295.0));
        assert_eq!(run(&mut r, 41, &[n(1.0), n(33.0)]), n(2.0));
        assert_eq!(run(&mut r, 42, &[n(4294967295.0), n(1.0)]), n(-1.0));
        assert_eq!(run(&mut r, 37, &[n(4294967297.9), n(3.0)]), n(1.0));
        assert_eq!(run(&mut r, 40, &[n(f64::INFINITY)]), n(-1.0));
        let Value::Number(rounded) = run(&mut r, 99, &[n(-0.5)]) else {
            panic!()
        };
        assert_eq!(rounded.to_bits(), (-0.0f64).to_bits());
        assert_eq!(run(&mut r, 110, &[n(4294967295.0), n(5.0)]), n(-5.0));
    }
    #[test]
    fn objects_share_identity_and_inherit_without_copying() {
        let mut r = Registry::default();
        let proto = run(&mut r, 0, &[Value::Null]);
        let first = run(&mut r, 0, &[proto.clone()]);
        let second = run(&mut r, 0, &[proto.clone()]);
        run(&mut r, 2, &[proto.clone(), s("value"), n(3.0)]);
        assert_eq!(run(&mut r, 1, &[first.clone(), s("value")]), n(3.0));
        run(&mut r, 2, &[first.clone(), s("value"), n(8.0)]);
        assert_eq!(run(&mut r, 1, &[second.clone(), s("value")]), n(3.0));
        assert_ne!(first, second);
        assert_eq!(first.clone(), first);
        assert_eq!(
            run(&mut r, 23, &[proto.clone(), first.clone()]),
            Value::Bool(true)
        );
        assert!(r
            .operation(22, &[&proto, &first], 0)
            .unwrap_err()
            .contains("cyclic"));
        run(
            &mut r,
            24,
            &[
                proto.clone(),
                s("readonly"),
                n(4.0),
                Value::Bool(false),
                Value::Bool(false),
                Value::Bool(false),
            ],
        );
        assert!(r
            .operation(2, &[&first, &s("readonly"), &n(2.0)], 0)
            .unwrap_err()
            .contains("read-only"));
    }
    #[test]
    fn sparse_arrays_length_mutation_and_aliases() {
        let mut r = Registry::default();
        let a = run(&mut r, 5, &[n(1.0)]);
        let alias = a.clone();
        run(&mut r, 2, &[a.clone(), n(3.0), n(4.0)]);
        assert_eq!(run(&mut r, 1, &[alias.clone(), s("length")]), n(4.0));
        assert_eq!(run(&mut r, 1, &[alias.clone(), n(2.0)]), Value::Undefined);
        assert_eq!(
            run(&mut r, 13, &[a.clone(), Value::Undefined, n(0.0)]),
            Value::Bool(true)
        );
        assert_eq!(
            run(&mut r, 12, &[a.clone(), Value::Undefined, n(0.0)]),
            n(-1.0)
        );
        let slice = run(&mut r, 10, &[a.clone(), n(0.0), Value::Undefined]);
        run(&mut r, 2, &[a.clone(), n(0.0), n(8.0)]);
        assert_eq!(run(&mut r, 1, &[slice, n(0.0)]), n(1.0));
        run(&mut r, 2, &[a.clone(), s("length"), n(1.0)]);
        assert_eq!(run(&mut r, 14, &[a, s(",")]), s("8"));
    }
    #[test]
    fn shared_text_counter_format_matches_display() {
        for number in [0., -0., -12., i32::MIN as f64, i32::MAX as f64, 3.25, 1e20, f64::NAN, f64::INFINITY] {
            let original = Value::Number(number);
            let Value::String(text) = display_text(&original) else { panic!() };
            assert_eq!(text, original.display());
        }
    }

    #[test]
    fn shared_text_exact_counters_match_builtin_conversion() {
        let mut registry = Registry::default();
        for original in [Value::from(u64::MAX), Value::from(i64::MIN), Value::from(i32::MIN),
            Value::from(0u32), Value::from(-42i32), Value::from(-0.0f32), Value::from(0.1f32)] {
            let text = display_text(&original);
            assert_eq!(text, s(&original.display()));
            assert_eq!(run(&mut registry, 36, &[original]), text);
        }
    }

    #[test]
    fn shared_text_builtin_labels_are_static_and_compare_by_content() {
        let mut r = Registry::default();
        for (op, arg, label) in [
            (34, n(2.0), "number"),
            (34, Value::Bool(false), "boolean"),
            (36, Value::Bool(true), "true"),
            (36, Value::Undefined, "undefined"),
            (36, Value::Null, "null"),
        ] {
            let first = run(&mut r, op, std::slice::from_ref(&arg));
            let second = run(&mut r, op, &[arg]);
            assert_eq!(first, s(label));
            assert_eq!(
                string(&first).unwrap().as_ptr(),
                string(&second).unwrap().as_ptr()
            );
        }
    }

    #[test]
    fn shared_text_unchanged_operations_keep_the_same_storage() {
        let mut r = Registry::default();
        for input in ["plain text", "a\u{1f600}\u{e9}"] {
            let value = s(input);
            for (op, args) in [
                (36, vec![value.clone()]),
                (67, vec![value.clone(), n(0.0), Value::Undefined]),
                (68, vec![value.clone(), n(999.0), n(0.0)]),
                (73, vec![value.clone()]),
                (77, vec![value.clone(), s("absent"), s("replacement")]),
                (78, vec![value.clone(), n(1.0)]),
            ] {
                let result = run(&mut r, op, &args);
                assert_eq!(result, value);
                assert_eq!(
                    string(&result).unwrap().as_ptr(),
                    string(&value).unwrap().as_ptr(),
                    "operation {op}"
                );
            }
        }
    }

    #[test]
    fn shared_text_slices_match_utf16_at_every_boundary() {
        let mut r = Registry::default();
        let input = "a\u{1f600}\u{e9}";
        let value = s(input);
        let units: Vec<_> = input.encode_utf16().collect();
        for i in 0..=units.len() {
            for j in 0..=units.len() {
                for op in [67, 68] {
                    let start = if op == 67 { i } else { i.min(j) };
                    let expected = utf16(&units[start..i.max(j)]).map(|text| s(&text));
                    let result = r.operation(op, &[&value, &n(i as f64), &n(j as f64)], 0);
                    assert_eq!(result, expected, "operation {op}, offsets {i}..{j}");
                }
            }
        }
    }

    #[test]
    fn shared_text_searches_match_utf16_at_every_boundary() {
        let mut r = Registry::default();
        for input in ["abc", "a\u{1f600}\u{e9}a\u{1f600}b"] {
            let text = s(input);
            let units: Vec<_> = input.encode_utf16().collect();
            for needle in ["", "a", "ab", "\u{1f600}", "\u{e9}a", "\u{1f600}b", "zz"] {
                let pattern = s(needle);
                let search: Vec<_> = needle.encode_utf16().collect();
                for start in 0..=units.len() {
                    let found = (start..=units.len()).find(|&i| units[i..].starts_with(&search));
                    for (op, expected) in [
                        (69, n(found.map_or(-1.0, |i| i as f64))),
                        (70, Value::Bool(found.is_some())),
                        (71, Value::Bool(units[start..].starts_with(&search))),
                        (72, Value::Bool(units[..start].ends_with(&search))),
                    ] {
                        let result = r.operation(op, &[&text, &pattern, &n(start as f64)], 0);
                        assert_eq!(result, Ok(expected), "op {op} at {start} for {needle:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn string_reads_preserve_ascii_boundaries_and_utf16_indices() {
        let mut r = Registry::default();
        for (op, start, end, expected) in [
            (67, -2.0, 99.0, "ef"),
            (67, 4.0, 1.0, ""),
            (68, 4.0, 1.0, "bcd"),
            (67, f64::NAN, 2.0, "ab"),
            (68, f64::NEG_INFINITY, f64::INFINITY, "abcdef"),
        ] {
            assert_eq!(
                run(&mut r, op, &[s("abcdef"), n(start), n(end)]),
                s(expected)
            );
        }
        for (position, expected) in [
            (f64::NEG_INFINITY, 0.0),
            (f64::NAN, 0.0),
            (1.9, 1.0),
            (f64::INFINITY, 3.0),
        ] {
            assert_eq!(
                run(&mut r, 69, &[s("abc"), s(""), n(position)]),
                n(expected)
            );
            assert_eq!(
                run(&mut r, 71, &[s("abc"), s(""), n(position)]),
                Value::Bool(true)
            );
            assert_eq!(
                run(&mut r, 72, &[s("abc"), s(""), n(position)]),
                Value::Bool(true)
            );
        }
        assert_eq!(
            run(&mut r, 69, &[s("abc"), s("\u{1f600}"), n(0.0)]),
            n(-1.0)
        );
        for (index, expected) in [
            (0.0, 97.0),
            (1.0, 0xd83d as f64),
            (2.0, 0xde00 as f64),
            (3.0, 98.0),
        ] {
            assert_eq!(run(&mut r, 66, &[s("a\u{1f600}b"), n(index)]), n(expected));
        }
        for index in [-1.0, 4.0, f64::INFINITY] {
            let Value::Number(value) = run(&mut r, 66, &[s("a\u{1f600}b"), n(index)]) else {
                panic!("expected number")
            };
            assert!(value.is_nan());
        }
        assert_eq!(run(&mut r, 65, &[s("abc"), n(f64::NAN)]), s("a"));
        assert_eq!(run(&mut r, 65, &[s("abc"), n(1.9)]), s("b"));
    }

    #[test]
    fn string_transforms_preserve_unicode_expansion_limits_and_substitutions() {
        let mut r = Registry::default();
        assert_eq!(run(&mut r, 74, &[s("\u{130}")]), s("i\u{307}"));
        assert_eq!(run(&mut r, 75, &[s("stra\u{df}e")]), s("STRASSE"));
        let too_large = s(&"\u{130}".repeat(32_768));
        assert!(r.operation(74, &[&too_large], 0).unwrap_err().contains("65536"));
        let parts = run(&mut r, 76, &[s("a:b:c"), s(":"), n(2.0)]);
        assert_eq!(run(&mut r, 128, &[parts]), s(r#"["a","b"]"#));
        assert_eq!(run(&mut r, 77, &[s("abc"), s("b"), s("$$$&")]), s("a$bc"));
        assert!(r.operation(76, &[&s("\u{1f680}"), &s(""), &n(1.0)], 0).is_err());
        assert_eq!(run(&mut r, 79, &[]), s(""));
    }

    #[test]
    fn short_searches_and_positions_match_the_general_forms() {
        let texts = ["", "a", "aaaaaaaaaaaaaaaaaaaaaaaab", "one,two,,three,", "\u{e9}t\u{e9} \u{1f600}, \u{1f601}\u{e9}",
            "abcabcabcabcabcabcabcabd", ",,", "x--y----z"];
        let needles = ["a", "b", ",", ",,", "\u{e9}", "\u{1f600}", "\u{1f601}\u{e9}", "aab", "--", "abcabd",
            "abcabcabcabcabcd", "abcabcabcabcabcabd", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"];
        let mut r = Registry::default();
        for text in texts {
            assert_eq!(find_text(text, ""), Some(0));
            for needle in needles {
                assert_eq!(find_text(text, needle), text.find(needle), "{text} {needle}");
                for limit in [0, 1, 2, 9] {
                    let parts = string_split(&mut r, text, &[&s(text), &s(needle), &n(limit as f64)], 0).unwrap();
                    let expected: Vec<_> = text.split(needle).take(limit).map(|part| Some(s(part))).collect();
                    assert_eq!(array(&parts).unwrap().borrow().items, expected, "{text} {needle}");
                }
            }
        }
        // The definition in binary64, for every kind of position.
        let mut positions = vec![Value::Undefined];
        for x in [0.0, 0.5, 1.0, 1.9, 7.0, 8.0, 9.0, 1e10, 1e300, f64::INFINITY] {
            positions.extend([n(x), n(-x)]);
        }
        positions.push(n(f64::NAN));
        for x in [0, 1, 7, 9, 127, -1, -7, -9, -128] {
            positions.extend([Value::from(x), Value::from(i64::from(x)), super::super::primitives::convert(2, &n(x.into())).map(Value::primitive).unwrap()]);
        }
        positions.extend([Value::from(255_u8), Value::from(u32::MAX), Value::from(i32::MIN), Value::from(1_u64 << 60), Value::from(i64::MIN), Value::from(2.5_f32)]);
        for value in &positions {
            for len in [0, 8] {
                let (low, high) = if matches!(value, Value::Undefined) { (3, 3) } else {
                    let x = integer(value).unwrap();
                    (x.max(0.0).min(len as f64) as usize,
                        if x < 0.0 { (len as f64 + x).max(0.0) } else { x.min(len as f64) } as usize)
                };
                assert_eq!(position(value, len, 3).unwrap(), low, "{value:?}");
                assert_eq!(relative(value, len, 3).unwrap(), high, "{value:?}");
            }
        }
        // A wide integer without an exact double keeps its error.
        assert_eq!(position(&Value::from(u64::MAX), 8, 0).unwrap_err(), integer(&Value::from(u64::MAX)).unwrap_err());
    }

    #[test]
    fn utf16_string_lengths_and_bounded_unicode_slices() {
        let mut r = Registry::default();
        assert_eq!(run(&mut r, 64, &[s("a😀b")]), n(4.0));
        assert_eq!(run(&mut r, 67, &[s("a😀b"), n(1.0), n(3.0)]), s("😀"));
        assert_eq!(run(&mut r, 66, &[s("😀"), n(0.0)]), n(0xd83d as f64));
        assert!(r
            .operation(65, &[&s("😀"), &n(0.0)], 0)
            .unwrap_err()
            .contains("unpaired"));
        assert_eq!(run(&mut r, 69, &[s("😀ab"), s("a"), n(0.0)]), n(2.0));
        assert_eq!(
            run(&mut r, 77, &[s("abc"), s("b"), s("$`-$&-$'")]),
            s("aa-b-cc")
        );
        assert_eq!(run(&mut r, 114, &[s("-0x10tail"), n(0.0)]), n(-16.0));
        assert_eq!(run(&mut r, 115, &[s("  -12.5e2x")]), n(-1250.0));
    }
    #[test]
    fn json_records_keep_proto_as_data_and_reject_invalid_inputs() {
        let mut r = Registry::default();
        let value = run(
            &mut r,
            129,
            &[s(
                "{\"items\":[1,true,null],\"__proto__\":4,\"name\":\"\\ud83d\\ude00\"}",
            )],
        );
        assert_eq!(run(&mut r, 21, &[value.clone()]), Value::Null);
        assert_eq!(run(&mut r, 1, &[value.clone(), s("__proto__")]), n(4.0));
        assert_eq!(
            run(&mut r, 128, &[value]),
            s("{\"items\":[1,true,null],\"__proto__\":4,\"name\":\"😀\"}")
        );
        for text in [
            "[1,]",
            "{\"a\":1,}",
            "01",
            "1e",
            "true false",
            "\"\\ud800\"",
        ] {
            assert!(r.operation(129, &[&s(text)], 0).is_err(), "{text}");
        }
    }
    #[test]
    fn packed_records_preserve_aliases_json_descriptors_and_legacy_quotas() {
        let mut packed = Registry::default();
        let mut ordinary = Registry::default();
        ordinary.shapes.disable();
        let layout = crate::record_layout::LayoutRef::new(super::super::record_layout::Layout::new(vec![("2".into(),11), ("x".into(),11), ("1".into(),11)]).unwrap());
        let one = packed.new_record(layout, 0).unwrap();
        let alias = one.clone();
        let two = ordinary.new_object(None, 0).unwrap();
        assert_eq!(packed.storage_bytes(), ordinary.storage_bytes());
        for (key, value) in [("2", 2.0), ("x", -0.0), ("1", 1.0)] {
            packed.set(&one, key.into(), n(value), 0).unwrap();
            ordinary.set(&two, key.into(), n(value), 0).unwrap();
            assert_eq!(packed.storage_bytes(), ordinary.storage_bytes());
            assert!(object(&one).unwrap().borrow().properties.is_packed());
        }
        assert_eq!(keys(&one).unwrap(), ["1", "2", "x"]);
        assert_eq!(run(&mut packed, 128, &[one.clone()]), s("{\"1\":1,\"2\":2,\"x\":0}"));
        let exact = packed.storage_bytes();
        packed.set(&one, "x".into(), n(5.0), MAX_STRING_STORAGE_BYTES - exact).unwrap();
        assert!(packed.set(&one, "x".into(), n(6.0), MAX_STRING_STORAGE_BYTES - exact + 1).is_err());
        assert_eq!(get(&alias, "x").unwrap(), n(5.0));
        assert!(object(&one).unwrap().borrow().properties.is_packed());
        let mut descriptor = Property::data("x".into(), n(9.0));
        descriptor.writable = false;
        packed.put(object(&one).unwrap(), descriptor, 0).unwrap();
        assert!(!object(&one).unwrap().borrow().properties.is_packed());
        assert_eq!(get(&alias, "x").unwrap(), n(9.0));
        assert!(packed.set(&alias, "x".into(), n(10.0), 0).is_err());
        run(&mut packed, 25, &[one.clone(), s("2")]);
        packed.set(&alias, "2".into(), s("new type"), 0).unwrap();
        assert_eq!(get(&one, "2").unwrap(), s("new type"));
        assert_eq!(one, alias);
    }
    #[test]
    fn packed_layout_hints_never_coerce_false_assertions_or_hide_partial_fields() {
        let mut registry = Registry::default();
        let layout = crate::record_layout::LayoutRef::new(super::super::record_layout::Layout::new(vec![("a".into(),7), ("b".into(),12)]).unwrap());
        let value = registry.new_record(layout.clone(), 0).unwrap();
        assert_eq!(get(&value, "a").unwrap(), Value::Undefined);
        let wide = Value::primitive(super::super::primitives::Primitive::new(7,u64::MAX).unwrap());
        registry.set(&value, "a".into(), wide.clone(), 0).unwrap();
        assert_eq!(get(&value, "b").unwrap(), Value::Undefined);
        registry.set(&value, "b".into(), s("not a bool"), 0).unwrap();
        assert!(!object(&value).unwrap().borrow().properties.is_packed());
        assert_eq!(get(&value, "a").unwrap(), wide);
        assert_eq!(get(&value, "b").unwrap(), s("not a bool"));
        let accessor = registry.new_record(layout, 0).unwrap();
        registry.set(&accessor, "a".into(), n(3.0), 0).unwrap();
        assert!(!object(&accessor).unwrap().borrow().properties.is_packed());
        run(&mut registry, 20, &[accessor.clone(), s("a"), Value::Undefined, Value::Undefined]);
        assert_eq!(get(&accessor, "a").unwrap(), Value::Undefined);
    }
    #[test]
    fn shaped_records_keep_identity_descriptors_order_and_legacy_quota() {
        let mut shaped = Registry::default();
        let mut dictionary = Registry::default();
        dictionary.shapes.disable();
        let one = shaped.new_object(None, 0).unwrap();
        let two = dictionary.new_object(None, 0).unwrap();
        let alias = one.clone();
        for name in ["2", "a", "1", "z"] {
            shaped.set(&one, name.into(), n(1.), 0).unwrap();
            dictionary.set(&two, name.into(), n(1.), 0).unwrap();
            assert_eq!(shaped.storage_bytes(), dictionary.storage_bytes());
        }
        assert_eq!(
            shaped.storage_bytes(),
            OBJECT_BYTES + 4 * (1 + 3 * VALUE_BYTES)
        );
        assert_eq!(keys(&one).unwrap(), ["1", "2", "a", "z"]);
        assert!(object(&one)
            .unwrap()
            .borrow()
            .properties
            .shape_id()
            .is_some());
        let exact = shaped.storage_bytes();
        assert!(shaped
            .set(&one, "a".into(), n(2.), MAX_STRING_STORAGE_BYTES - exact)
            .is_ok());
        assert!(shaped
            .set(
                &one,
                "a".into(),
                n(3.),
                MAX_STRING_STORAGE_BYTES - exact + 1
            )
            .is_err());
        assert_eq!(get(&alias, "a").unwrap(), n(2.));
        let mut descriptor = Property::data("a".into(), n(4.));
        descriptor.enumerable = false;
        shaped.put(object(&one).unwrap(), descriptor, 0).unwrap();
        assert!(object(&one)
            .unwrap()
            .borrow()
            .properties
            .shape_id()
            .is_none());
        assert_eq!(alias, one);
        assert_eq!(get(&alias, "a").unwrap(), n(4.));
        assert_eq!(keys(&one).unwrap(), ["1", "2", "z"]);
        run(&mut shaped, 25, &[one.clone(), s("2")]);
        shaped.set(&one, "2".into(), n(5.), 0).unwrap();
        assert_eq!(keys(&one).unwrap(), ["1", "2", "z"]);
        assert_eq!(get(&alias, "2").unwrap(), n(5.));
    }
    #[test]
    fn shaped_records_deopt_for_prototypes_and_accessors() {
        let mut registry = Registry::default();
        let object = registry.new_object(None, 0).unwrap();
        registry.set(&object, "value".into(), n(1.), 0).unwrap();
        let proto = registry.new_object(None, 0).unwrap();
        registry.set(&proto, "inherited".into(), n(9.), 0).unwrap();
        run(&mut registry, 22, &[object.clone(), proto]);
        assert_eq!(get(&object, "inherited").unwrap(), n(9.));
        let Value::Object(reference) = &object else {
            unreachable!()
        };
        assert!(reference.borrow().properties.shape_id().is_none());
        run(
            &mut registry,
            20,
            &[
                object.clone(),
                s("value"),
                Value::Undefined,
                Value::Undefined,
            ],
        );
        assert_eq!(get(&object, "value").unwrap(), Value::Undefined);
        assert!(registry.set(&object, "value".into(), n(2.), 0).is_err());
    }
    #[test]
    fn shaped_record_construction_uses_real_registry_budget_checks() {
        let iterations = std::env::var("UVM_SHAPE_REGISTRY_ITERATIONS")
            .ok()
            .map(|n| n.parse::<usize>().unwrap())
            .unwrap_or(10)
            .clamp(1, 2000);
        let mut observations = Vec::new();
        for shaped in [false, true] {
            let mut registry = Registry::default();
            if !shaped {
                registry.shapes.disable();
            }
            let live = json_live_heap(&mut registry, 320);
            let started = std::time::Instant::now();
            for _ in 0..iterations {
                let value = JsonParser::new(DECODER_JSON)
                    .parse(&mut registry, 0)
                    .unwrap();
                std::hint::black_box(value);
            }
            observations.push((shaped, started.elapsed().as_nanos()));
            assert_eq!(live.len(), 320);
        }
        eprintln!("SHAPE_REGISTRY_BENCH live_nodes=320 iterations={iterations} results(shaped,construction_ns)={observations:?}");
    }

    const DECODER_JSON: &str = r#"{"state":"playing","sampleRate":44100,"channels":2,"encodedBytes":16384,"decodedFrames":4096,"playedFrames":2048,"bufferedBytes":32768,"underruns":0,"stackFree":8192,"levels":[3,17,29,48,63,71,82,99],"error":""}"#;

    fn json_live_heap(registry: &mut Registry, count: usize) -> Vec<Value> {
        (0..count)
            .map(|index| {
                let value = registry.new_object(None, 0).unwrap();
                registry
                    .set(&value, "value".into(), n(index as f64), 0)
                    .unwrap();
                value
            })
            .collect()
    }

    fn json_observation(text: &str, other: usize, cached: bool) -> (Result<Value>, usize, bool) {
        let mut registry = Registry::default();
        let parsed = if cached {
            JsonParser::new(text).parse(&mut registry, other)
        } else {
            // The unscoped parser with an exact scan on every growth remains
            // available as an independent oracle for the bounded fast path.
            registry.exact_growth.set(true);
            JsonParser::new(text).parse_value(&mut registry, other)
        };
        assert_eq!(registry.json_storage_bound.get(), None);
        let storage = registry.storage_bytes();
        let serialized = parsed.and_then(|value| registry.operation(128, &[&value], 0));
        (serialized, storage, registry.gc_requested.get())
    }

    /// A deterministic xorshift generator for decision-identity tests.
    struct Random(u64);
    impl Random {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, n: usize) -> usize {
            (self.next() % n as u64) as usize
        }
    }

    /// One step of the bound-vs-exact oracle, applied identically to both.
    fn growth_step(
        registry: &mut Registry,
        roots: &mut Vec<Value>,
        op: usize,
        pick: usize,
        text: &str,
        other: usize,
    ) -> String {
        let target = (!roots.is_empty()).then(|| roots[pick % roots.len()].clone());
        let result = match (op, target) {
            (0, _) => registry.new_object(None, other).map(|v| roots.push(v)),
            (1, _) => registry
                .new_array(vec![Some(s(text)), None], other)
                .map(|v| roots.push(v)),
            (2, Some(target @ Value::Object(_))) => registry
                .set(&target, format!("k{}", pick % 5), s(text), other)
                .map(drop),
            (2, Some(target)) => registry
                .set(&target, (pick % 9).to_string(), s(text), other)
                .map(drop),
            (3, Some(Value::Object(object))) => {
                registry.put_data(&object, &format!("p{}", pick % 3), s(text), other)
            }
            (4, Some(_)) => {
                roots.swap_remove(pick % roots.len());
                Ok(())
            }
            (5, Some(target)) => registry
                .operation(25, &[&target, &s(&format!("k{}", pick % 5))], other)
                .map(drop),
            (6, _) => {
                let json =
                    format!("{{\"a\":\"{text}\",\"b\":[1,\"{text}\",{{\"c\":null}}],\"a\":2}}");
                registry
                    .operation(129, &[&s(&json)], other)
                    .map(|v| roots.push(v))
            }
            (7, Some(target @ Value::Array(_))) => registry
                .operation(6, &[&target, &s(text), &n(1.)], other)
                .map(drop),
            // A shrinking rewrite leaves the bound above the exact figure.
            (8, Some(target @ Value::Object(_))) => {
                registry.set(&target, "k0".into(), s(""), other).map(drop)
            }
            (9, Some(target)) => registry
                .operation(
                    24,
                    &[
                        &target,
                        &s("d"),
                        &s(text),
                        &Value::Bool(pick % 2 == 0),
                        &Value::Bool(true),
                        &Value::Bool(true),
                    ],
                    other,
                )
                .map(drop),
            _ => Ok(()),
        };
        format!("{result:?} gc={}", registry.gc_requested.get())
    }

    #[test]
    fn bound_growth_decisions_match_exact_scans() {
        const PRESSURE: usize = MAX_STRING_STORAGE_BYTES * 3 / 4;
        let mut bounded = Registry::default();
        let mut exact = Registry::default();
        exact.exact_growth.set(true);
        let (mut bounded_roots, mut exact_roots) = (Vec::new(), Vec::new());
        let mut random = Random(0x9e37_79b9_7f4a_7c15);
        let mut failures = 0;
        for step in 0..8000 {
            let op = random.below(10);
            let pick = random.next() as usize;
            // Rare 64 KiB strings bring the heap itself near the threshold.
            let size = [0, 1, 7, 64, 300, 4096][random.below(6)];
            let text = "x".repeat(if random.below(64) == 0 { 65536 } else { size });
            let current = bounded.scan_storage_bytes();
            assert_eq!(current, exact.scan_storage_bytes(), "step {step}");
            // Put totals on both sides of the collection threshold and quota.
            let near = |limit: usize, random: &mut Random| {
                limit
                    .saturating_sub(current)
                    .saturating_add_signed(random.below(140_001) as isize - 70_000)
            };
            let other = match random.below(6) {
                0 | 1 => 0,
                2 => near(PRESSURE, &mut random),
                3 => near(MAX_STRING_STORAGE_BYTES, &mut random),
                _ => random.below(PRESSURE),
            };
            let left = growth_step(&mut bounded, &mut bounded_roots, op, pick, &text, other);
            let right = growth_step(&mut exact, &mut exact_roots, op, pick, &text, other);
            assert_eq!(left, right, "step {step} op {op} other {other}");
            failures += usize::from(left.starts_with("Err"));
            if random.below(16) == 0 {
                // As a collection would.
                bounded.gc_requested.set(false);
                exact.gc_requested.set(false);
            }
            if bounded_roots.len() > 900 {
                bounded_roots.truncate(200);
                exact_roots.truncate(200);
            }
        }
        assert_eq!(bounded.storage_bytes(), exact.storage_bytes());
        // Both outcomes were exercised, and thousands of growths were decided
        // from the bound rather than a scan.
        assert!(failures > 100, "{failures}");
        let scans = (bounded.storage_scans.get(), exact.storage_scans.get());
        eprintln!("BOUND_ORACLE steps=8000 failures={failures} scans(bounded,exact)={scans:?}");
        assert!(scans.0 + 2000 < scans.1, "{scans:?}");
    }

    #[test]
    fn ordinary_growth_rescans_only_as_a_periodic_safety_net() {
        let mut r = Registry::default();
        let object = r.new_object(None, 0).unwrap();
        r.storage_bytes();
        r.storage_scans.set(0);
        for i in 0..usize::from(BOUND_REFRESH) {
            r.set(&object, format!("k{}", i % 32), n(i as f64), 0)
                .unwrap();
        }
        assert_eq!(r.storage_scans.get(), 0);
        r.set(&object, "last".into(), n(0.), 0).unwrap();
        assert_eq!(r.storage_scans.get(), 1);
        // Within reach of the collection threshold, growth is decided exactly.
        r.storage_scans.set(0);
        r.set(
            &object,
            "last".into(),
            n(1.),
            MAX_STRING_STORAGE_BYTES * 3 / 4,
        )
        .unwrap();
        assert_eq!(r.storage_scans.get(), 1);
        assert!(!r.gc_requested.get());
        r.set(
            &object,
            "grown".into(),
            n(1.),
            MAX_STRING_STORAGE_BYTES * 3 / 4,
        )
        .unwrap();
        assert_eq!(r.storage_scans.get(), 2);
        assert!(r.gc_requested.get());
    }

    /// Runs one instance scenario and records every observable result.
    fn instance_scenario(registry: &mut Registry, shaped: bool) -> Vec<String> {
        let mut log = Vec::new();
        let proto = run(registry, 0, &[Value::Null]);
        registry
            .set(&proto, "shared".into(), s("proto"), 0)
            .unwrap();
        run(
            registry,
            20,
            &[
                proto.clone(),
                s("accessor"),
                Value::Undefined,
                Value::Undefined,
            ],
        );
        run(
            registry,
            24,
            &[
                proto.clone(),
                s("fixed"),
                n(1.),
                Value::Bool(false),
                Value::Bool(true),
                Value::Bool(true),
            ],
        );
        let instance = run(registry, 0, &[proto.clone()]);
        let representation = |value: &Value| {
            let Value::Object(object) = value else {
                unreachable!()
            };
            object.borrow().properties.shape_id().is_some()
        };
        let observe = |registry: &mut Registry, label: &str| {
            let reads = ["x", "y", "shared", "fixed", "accessor", "missing", "z"]
                .map(|key| format!("{:?}/{:?}", get(&instance, key), has(&instance, key)));
            format!(
                "{label}: {:?} {:?} {:?} {:?} {}",
                registry.operation(128, &[&instance], 0),
                keys(&instance),
                reads,
                get(&proto, "shared"),
                registry.scan_storage_bytes(),
            )
        };
        assert_eq!(representation(&instance), shaped);
        let store = |registry: &mut Registry, key: &str, value: Value| {
            format!(
                "{:?}",
                registry.operation(2, &[&instance, &s(key), &value], 0)
            )
        };
        log.push(store(registry, "x", n(1.)));
        log.push(store(registry, "y", s("two")));
        // An own data property shadows the prototype's.
        log.push(store(registry, "shared", s("own")));
        // A read-only or accessor prototype property rejects ordinary stores.
        log.push(store(registry, "fixed", n(2.)));
        log.push(store(registry, "accessor", n(3.)));
        log.push(store(registry, "y", s("a longer replacement")));
        log.push(observe(registry, "stores"));
        assert_eq!(representation(&instance), shaped);
        // Class fields define ordinary data properties and keep the layout.
        run(
            registry,
            24,
            &[
                instance.clone(),
                s("z"),
                n(4.),
                Value::Bool(true),
                Value::Bool(true),
                Value::Bool(true),
            ],
        );
        log.push(observe(registry, "field"));
        assert_eq!(representation(&instance), shaped);
        // Any other descriptor deopts and keeps descriptor semantics.
        run(
            registry,
            24,
            &[
                instance.clone(),
                s("hidden"),
                n(5.),
                Value::Bool(true),
                Value::Bool(false),
                Value::Bool(true),
            ],
        );
        log.push(store(registry, "hidden", n(6.)));
        log.push(observe(registry, "descriptor"));
        assert!(!representation(&instance));
        // Deleting and re-adding moves the key to the end of enumeration.
        run(registry, 25, &[instance.clone(), s("x")]);
        log.push(store(registry, "x", n(7.)));
        log.push(observe(registry, "delete"));
        // A new prototype changes inherited lookups.
        let other = run(registry, 0, &[Value::Null]);
        registry
            .set(&other, "missing".into(), s("found"), 0)
            .unwrap();
        run(registry, 22, &[instance.clone(), other.clone()]);
        log.push(store(registry, "fixed", n(8.)));
        log.push(observe(registry, "prototype"));
        // A second instance stays shaped until its own prototype changes.
        let second = run(registry, 0, &[proto.clone()]);
        registry.set(&second, "x".into(), n(1.), 0).unwrap();
        assert_eq!(representation(&second), shaped);
        run(registry, 22, &[second.clone(), Value::Null]);
        assert!(!representation(&second));
        log.push(format!("{:?} {:?}", get(&second, "shared"), keys(&second)));
        log
    }

    #[test]
    fn shaped_class_instances_match_dictionary_semantics() {
        let mut shaped = Registry::default();
        let mut dictionary = Registry::default();
        dictionary.shapes.disable();
        let expected = instance_scenario(&mut dictionary, false);
        assert_eq!(instance_scenario(&mut shaped, true), expected);
        assert!(expected[3].contains("read-only"), "{expected:?}");
        assert!(expected[4].contains("setter"), "{expected:?}");
        assert_eq!(shaped.storage_bytes(), dictionary.storage_bytes());
    }

    #[test]
    fn put_data_matches_put_of_a_data_property() {
        for shaped in [true, false] {
            let mut by_value = Registry::default();
            let mut by_key = Registry::default();
            if !shaped {
                by_value.shapes.disable();
                by_key.shapes.disable();
            }
            let first = by_value.new_object(None, 0).unwrap();
            let second = by_key.new_object(None, 0).unwrap();
            let (Value::Object(first_object), Value::Object(second_object)) = (&first, &second)
            else {
                unreachable!()
            };
            let long = "k".repeat(MAX_STRING_BYTES + 1);
            for (key, value, other) in [
                ("a", n(1.), 0),
                ("a", s("longer"), 0),
                ("e", n(1.), 0),
                ("c", s("x"), MAX_STRING_STORAGE_BYTES),
                (long.as_str(), n(3.), 0),
                ("d", s(&"y".repeat(300)), MAX_STRING_STORAGE_BYTES * 3 / 4),
                ("a", s(""), MAX_STRING_STORAGE_BYTES),
                // An accessor makes the object a dictionary; a data put then
                // replaces the whole descriptor.
                ("b", Value::Undefined, usize::MAX),
                ("b", n(2.), 0),
                ("f", s("z"), 0),
                ("a", s("again"), 0),
            ] {
                if other == usize::MAX {
                    let mut accessor = Property::data(key.into(), value);
                    accessor.accessor = true;
                    by_value.put(first_object, accessor.clone(), 0).unwrap();
                    by_key.put(second_object, accessor, 0).unwrap();
                    continue;
                }
                let left = by_value.put(
                    first_object,
                    Property::data(key.into(), value.clone()),
                    other,
                );
                let right = by_key.put_data(second_object, key, value, other);
                assert_eq!(left, right);
                assert_eq!(by_value.gc_requested.get(), by_key.gc_requested.get());
                assert_eq!(by_value.scan_storage_bytes(), by_key.scan_storage_bytes());
                assert_eq!(
                    by_value.operation(128, &[&first], 0),
                    by_key.operation(128, &[&second], 0)
                );
                assert_eq!(
                    get(&first, "b").map(|_| has(&first, "b")),
                    get(&second, "b").map(|_| has(&second, "b"))
                );
            }
        }
    }

    /// The JSON string decoder this parser used before decoding to UTF-8.
    fn utf16_json_text(bytes: &[u8]) -> Result<(String, usize)> {
        let mut pos = 0;
        if bytes.first() != Some(&b'"') {
            return Err("invalid JSON string".into());
        }
        pos += 1;
        let mut units = Vec::new();
        let mut start = pos;
        loop {
            let byte = *bytes.get(pos).ok_or("unterminated JSON string")?;
            if byte == b'"' || byte == b'\\' {
                let chunk =
                    std::str::from_utf8(&bytes[start..pos]).map_err(|_| "invalid JSON UTF-8")?;
                units.extend(chunk.encode_utf16());
                pos += 1;
                if byte == b'"' {
                    return utf16(&units).map(|text| (text, pos));
                }
                let escaped = *bytes.get(pos).ok_or("invalid JSON escape")?;
                pos += 1;
                units.push(match escaped {
                    b'"' => 34,
                    b'\\' => 92,
                    b'/' => 47,
                    b'b' => 8,
                    b'f' => 12,
                    b'n' => 10,
                    b'r' => 13,
                    b't' => 9,
                    b'u' => {
                        let raw = bytes
                            .get(pos..pos + 4)
                            .ok_or("invalid JSON unicode escape")?;
                        pos += 4;
                        if !raw.iter().all(u8::is_ascii_hexdigit) {
                            return Err("invalid JSON unicode escape".into());
                        }
                        let text =
                            std::str::from_utf8(raw).map_err(|_| "invalid JSON unicode escape")?;
                        u16::from_str_radix(text, 16).map_err(|_| "invalid JSON unicode escape")?
                    }
                    _ => return Err("invalid JSON escape".into()),
                });
                start = pos;
            } else if byte < 32 {
                return Err("invalid JSON string control character".into());
            } else {
                pos += 1;
            }
        }
    }

    #[test]
    fn json_unicode_escapes_require_four_hex_digits() {
        for input in [r#""\u+041""#, r#""\u-001""#, r#""\u00g0""#] {
            assert_eq!(JsonParser::new(input).text().unwrap_err(), "invalid JSON unicode escape");
        }
        assert_eq!(JsonParser::new(r#""\u00aF""#).text().unwrap(), "\u{af}");
    }

    #[test]
    fn json_strings_decode_like_the_utf16_round_trip() {
        let mut corpus: Vec<String> = [
            r#""plain""#,
            r#""""#,
            r#""a\u00e9b\/\b\f\n\r\t\"\\""#,
            r#""\ud83d\ude00 smile""#,
            r#""\ud83d""#,
            r#""\ude00""#,
            r#""\ud83dx""#,
            r#""\ud83d\ud83d\ude00""#,
            r#""\ud83d\n""#,
            r#""\ud83d\u0041""#,
            r#""\ud800\x""#,
            r#""\ud800"#,
            "\"\\ud800\u{1}\"",
            r#""\u+041""#,
            r#""\u12""#,
            "\"\\u00\u{e9}\"",
            "\"\\u\u{e9}\u{e9}\"",
            "\"caf\u{e9} \u{1f600}\"",
            "\"\\\u{e9}\"",
            r#""\ud83d\ude00\ude00""#,
        ]
        .map(str::to_owned)
        .to_vec();
        let alphabet = [
            "\"",
            "\\",
            "u",
            "d",
            "8",
            "0",
            "c",
            "e",
            "a",
            "f",
            "n",
            "+",
            "\u{e9}",
            "\u{1f600}",
            "\u{1}",
            "x",
            "\\u",
            "\\ud83d",
            "\\ude00",
            "\\ud800",
            "\\u0041",
        ];
        let mut random = Random(0x2545_f491_4f6c_dd1d);
        for _ in 0..30_000 {
            let mut text = String::from("\"");
            for _ in 0..random.below(12) {
                text.push_str(alphabet[random.below(alphabet.len())]);
            }
            if random.below(4) != 0 {
                text.push('"');
            }
            corpus.push(text);
        }
        for text in &corpus {
            let mut parser = JsonParser::new(text);
            let decoded = parser.text().map(|value| (value.into_owned(), parser.pos));
            assert_eq!(decoded, utf16_json_text(text.as_bytes()), "{text:?}");
        }
    }

    #[test]
    fn json_integer_fast_path_matches_decimal_parsing() {
        let mut corpus: Vec<String> = [
            "0",
            "-0",
            "7",
            "-7",
            "123456789012345",
            "-999999999999999",
            "1234567890123456",
            "9007199254740993",
            "0.5",
            "-0.0",
            "1e3",
            "1E-3",
            "10",
            "100000000000000",
        ]
        .map(str::to_owned)
        .to_vec();
        let mut random = Random(0x1234_5678_9abc_def1);
        for _ in 0..20_000 {
            let mut text = String::new();
            if random.below(2) == 0 {
                text.push('-');
            }
            let digits = 1 + random.below(18);
            text.push(char::from(b'1' + random.below(9) as u8));
            for _ in 1..digits {
                text.push(char::from(b'0' + random.below(10) as u8));
            }
            match random.below(4) {
                0 => text.push_str(".25"),
                1 => text.push_str("e2"),
                _ => {}
            }
            corpus.push(text);
        }
        let mut registry = Registry::default();
        for text in &corpus {
            let Value::Number(parsed) = JsonParser::new(text).parse(&mut registry, 0).unwrap()
            else {
                unreachable!()
            };
            assert_eq!(
                parsed.to_bits(),
                text.parse::<f64>().unwrap().to_bits(),
                "{text}"
            );
        }
    }

    #[cfg(feature = "reuse-json-block")]
    #[test]
    fn json_spare_reuses_wide_schema_slots_but_never_exceeds_its_byte_cap() {
        let mut registry = Registry::default();
        let cap = 512 / VALUE_BYTES;
        // A full schema can reserve more slots than it fills. Keep the
        // physical capacity bounded, but charge only the keys actually read.
        let fields = cap - 3;
        let keys: Vec<String> = (0..fields).map(|i| format!("k{i}")).collect();
        let shape = registry.schema_shape(&Default::default(), keys.iter().map(String::as_str)).unwrap();
        let key_bytes = keys.iter().map(String::len).sum::<usize>();
        let slots = |registry: &mut Registry, capacity: usize| {
            let mut values = registry.json_slots(capacity);
            assert!(values.is_empty());
            values.resize(fields, s("new"));
            values
        };
        assert!(cap * VALUE_BYTES > 256);
        let first = slots(&mut registry, cap);
        let address = first.as_ptr();
        let charge = key_bytes + 3 * fields;
        let result = registry.new_json_slots(shape.clone(), first, charge, 0).unwrap();
        let Value::Object(owner) = result else { panic!() };
        let header = Rc::as_ptr(&owner);
        let quota = MAX_STRING_STORAGE_BYTES - registry.storage_bytes();
        registry.recycle_json(owner);
        assert_eq!(registry.storage_bytes(), 0);
        let next = slots(&mut registry, cap);
        assert_eq!(next.as_ptr(), address);
        let result = registry.new_json_slots(shape.clone(), next, charge, quota).unwrap();
        let Value::Object(owner) = result else { panic!() };
        assert_eq!(Rc::as_ptr(&owner), header);
        registry.recycle_json(owner);
        let next = slots(&mut registry, cap);
        assert!(registry.new_json_slots(shape.clone(), next, charge, quota + 1).is_err());
        let oversized = slots(&mut registry, cap + 1);
        let result = registry.new_json_slots(shape, oversized, charge, 0).unwrap();
        let Value::Object(owner) = result else { panic!() };
        registry.recycle_json(owner);
        assert!(registry.json_spare.is_none());
    }

    #[cfg(feature = "reuse-json-block")]
    #[test]
    fn json_spare_preserves_scalar_partition_and_checks_container_pressure() {
        let mut registry = Registry::default();
        let layout = crate::record_layout::LayoutRef::new(
            crate::record_layout::Layout::new(vec![("x".into(), 11)]).unwrap(),
        );
        let leaves = [registry.new_record(layout.clone(), 0).unwrap(), registry.new_record(layout, 0).unwrap()];
        let sample = r#"{"x":1,"y":"on"}"#;
        let Value::Object(owner) = registry.parse_json(sample, 0).unwrap() else { unreachable!() };
        let address = Rc::as_ptr(&owner);
        registry.recycle_json(owner);
        assert_eq!(registry.scalar_tail, leaves.len());
        assert!(registry.tracked_objects().is_empty());
        assert_eq!(registry.objects.len(), leaves.len());
        assert!(registry.objects.iter().all(|slot| slot.upgrade().unwrap().borrow().scalar_leaf()));
        let Value::Object(next) = registry.parse_json(sample, 0).unwrap() else { unreachable!() };
        assert_eq!(Rc::as_ptr(&next), address);
        assert_eq!(registry.tracked_objects().len(), 1);
        registry.recycle_json(next);
        let mut roots = json_live_heap(&mut registry, MAX_CONTAINERS - leaves.len());
        assert!(registry.parse_json(sample, 0).unwrap_err().contains("limit exceeded"));
        roots.pop();
        assert!(registry.parse_json(sample, 0).is_ok());
    }

    #[cfg(feature = "reuse-json-block")]
    #[test]
    fn json_spare_recycles_a_replaced_root_without_losing_its_successor() {
        let mut registry = Registry::default();
        let layout = crate::record_layout::LayoutRef::new(
            crate::record_layout::Layout::new(vec![("x".into(), 11)]).unwrap(),
        );
        let leaf = registry.new_record(layout, 0).unwrap();
        let sample = r#"{"x":3}"#;
        let Value::Object(mut previous) = registry.parse_json(sample, 0).unwrap() else { unreachable!() };
        let mut recyclable = None;
        for _ in 0..100 {
            let Value::Object(next) = registry.parse_json(sample, 0).unwrap() else { unreachable!() };
            if let Some(address) = recyclable {
                assert_eq!(Rc::as_ptr(&next), address);
            }
            recyclable = Some(Rc::as_ptr(&previous));
            registry.recycle_json(previous);
            assert_eq!(registry.tracked_objects().len(), 1);
            assert_eq!(registry.tracked_objects()[0].as_ptr(), Rc::as_ptr(&next));
            assert!(registry.objects.last().unwrap().upgrade().unwrap().borrow().scalar_leaf());
            previous = next;
        }
        drop((leaf, previous));
        assert_eq!(registry.storage_bytes(), 0);
    }

    #[cfg(feature = "reuse-json-block")]
    #[test]
    fn json_spare_ends_with_disposal_and_never_keeps_a_large_document() {
        let mut registry = Registry::default();
        let retire = |registry: &mut Registry, sample: &str| {
            let Value::Object(owner) = registry.parse_json(sample, 0).unwrap() else { unreachable!() };
            registry.recycle_json(owner);
        };
        let wide = |fields: usize| {
            let fields: Vec<_> = (0..fields).map(|i| format!(r#""k{i}":"{}""#, "v".repeat(200))).collect();
            format!("{{{}}}", fields.join(","))
        };
        retire(&mut registry, &wide(100));
        assert!(registry.json_spare.as_ref().is_none_or(|(_, slots)| slots.capacity() * VALUE_BYTES <= 512));
        registry.json_spare = None;
        retire(&mut registry, &wide(2));
        let (header, slots) = registry.json_spare.as_ref().unwrap();
        // Neither text nor another owner survives in the retained block.
        assert!(slots.is_empty() && slots.capacity() * VALUE_BYTES <= 512);
        assert_eq!((Rc::strong_count(header), Rc::weak_count(header)), (1, 0));
        assert_eq!(header.borrow().properties.storage_bytes(), 0);
        let retained = Rc::downgrade(header);
        registry.clear();
        assert!(registry.json_spare.is_none() && retained.upgrade().is_none());
        assert_eq!(registry.storage_bytes(), 0);
    }

    #[cfg(feature = "reuse-json-block")]
    #[test]
    fn json_spare_reuses_only_unique_unobserved_storage_and_preserves_quota() {
        let mut registry = Registry::default();
        let sample = r#"{"x":"alpha","n":12}"#;
        let Value::Object(owner) = registry.parse_json(sample, 0).unwrap() else { unreachable!() };
        let address = Rc::as_ptr(&owner);
        let bytes = registry.storage_bytes();
        registry.recycle_json(owner.clone());
        assert!(registry.json_spare.is_none());
        registry.recycle_json(owner);
        assert_eq!(registry.storage_bytes(), 0);
        assert!(registry.json_spare.as_ref().unwrap().1.is_empty());
        let updated = r#"{"x":"omega","n":34}"#;
        let value = registry.parse_json(updated, MAX_STRING_STORAGE_BYTES - bytes).unwrap();
        let Value::Object(ref revived) = value else { unreachable!() };
        assert_eq!(Rc::as_ptr(revived), address);
        assert_eq!(registry.operation(128, &[&value], 0).unwrap(), Value::String(updated.into()));
        let observer = Rc::downgrade(revived);
        let Value::Object(revived) = value else { unreachable!() };
        registry.recycle_json(revived);
        assert!(registry.json_spare.is_none());
        assert!(observer.upgrade().is_none());
        assert!(registry.parse_json(updated, MAX_STRING_STORAGE_BYTES - bytes + 1).is_err());
    }

    #[test]
    fn json_body_hint_is_bounded_checked_and_expires_at_turn_end() {
        let mut registry = Registry::default();
        for n in [63, 64, 101, 1024, 1025] {
            let body = "x".repeat(n);
            let token = format!("\"{body}\"");
            let mut at = 0;
            let first = registry.json_field_text(0, &token, &mut at, n).unwrap();
            assert_eq!(at, token.len());
            assert_eq!(registry.json_body.is_some(), (64..=1024).contains(&n));
            at = 0;
            assert!(registry.json_field_text(0, &token, &mut at, n - 1).is_none());
            assert_eq!(at, 0);
            let next = registry.json_field_text(0, &token, &mut at, n).unwrap();
            assert_eq!(next.as_ptr() == first.as_ptr(), (64..=1024).contains(&n));
            assert_eq!(next.as_str(), body);
            assert_eq!(next.fingerprint(), first.fingerprint());
            assert_eq!(at, token.len());
            for bad in [format!("\"{body}"),format!("\"{body}\\n\""),format!("\"{body}\n\"")] {
                let mut offset = 0;
                assert!(registry.json_field_text(0, &bad, &mut offset, usize::MAX).is_none());
                assert_eq!(offset, 0);
            }
            let other = format!("\"{}\"", "y".repeat(n));
            let changed = registry.json_field_text(0, &other, &mut 0, n).unwrap();
            assert_ne!(changed.as_ptr(), first.as_ptr());
            assert_eq!(changed.as_str(), "y".repeat(n));
            registry.finish_json_turn();
            assert!(registry.json_body.is_none());
        }
        let unicode = format!("\"{}\"", "🎵".repeat(32));
        for _ in 0..2 {
            let text = registry.json_field_text(0, &unicode, &mut 0, 128).unwrap();
            assert_eq!(text.utf16_len(), 64);
        }
        // A shorter sibling neither uses nor discards the remembered body,
        // which must not be the tail of a longer or shorter token.
        let long = format!("\"{}\"", "z".repeat(80));
        let body = registry.json_field_text(1, &long, &mut 0, 80).unwrap();
        for sibling in ["\"\"", "\"id-12\"", "\"unit-1234\""] {
            let text = registry.json_field_text(0, sibling, &mut 0, 80).unwrap();
            assert_eq!(format!("\"{}\"", text.as_str()), sibling);
            assert_eq!(registry.json_field_text(1, &long, &mut 0, 80).unwrap().as_ptr(), body.as_ptr());
        }
        for n in [79, 81] {
            let near = format!("\"{}\"", "z".repeat(n));
            let text = registry.json_field_text(1, &near, &mut 0, 100).unwrap();
            assert_eq!(text.as_str(), "z".repeat(n));
            assert_eq!(text.utf16_len(), n);
        }
        registry.clear();
        assert!(registry.json_body.is_none());
    }

    #[test]
    fn cold_flat_json_commits_only_complete_unique_rows_and_preserves_quota() {
        for text in [
            r#"{"id":7,"name":"lamp","on":true}"#,
            r#"{"x":-0,"":null,"2":2,"a":true,"1":0,"k":2.5e-2,"r":false,"b":"\u2603"}"#,
            " { \"x\" : \"last\", \"ab\" : 0 } ",
            r#"{"a":1,"a":2}"#,
            r#"{"a":1,"\u0061":2}"#,
            r#"{"a":1,"b":[false]}"#,
            r#"{"a":1,"b":false}abc"#,
            r#"{"a":1,"b":"\ud800"}"#,
            r#"{"a":1,"b":0,}"#,
        ] {
            let (_, bytes, _) = json_observation(text, 0, true);
            for bound in [MAX_STRING_STORAGE_BYTES * 3 / 4, MAX_STRING_STORAGE_BYTES] {
                for other in [0, bound - bytes, bound - bytes + 1] {
                    assert_eq!(json_observation(text, other, false),
                        json_observation(text, other, true), "{text} other={other}");
                }
            }
        }
    }

    #[test]
    fn repeated_json_keys_never_accept_an_unescaped_delimiter_or_control() {
        for (valid, invalid) in [
            (r#"{"a\"b":1}"#, r#"{"a"b":2}"#),
            (r#"{"a\\b":1}"#, r#"{"a\b":2}"#),
            (r#"{"a\nb":1}"#, "{\"a\nb\":2}"),
        ] {
            let mut registry = Registry::default();
            let _live = registry.parse_json(valid, 0).unwrap();
            let observed = registry.parse_json(invalid, 0).and_then(|v| registry.operation(128, &[&v], 0));
            assert_eq!(observed, json_observation(invalid, 0, false).0);
        }
    }

    #[test]
    fn repeated_json_scalars_match_cold_rows_and_never_commit_a_partial_match() {
        let template = r#"{"id":7,"name":"lamp","on":true}"#;
        let mut reg = Registry::default();
        let original = reg.parse_json(template, 0).unwrap();
        let first_cost = reg.storage_bytes();
        let cases = [
            r#"{"id":-0,"name":"snow \u2603","on":false}"#,
            r#"{"id":1.125e-1,"name":"\uD83D\uDE80","on":null}"#,
            r#"{"id":9,"name":"caf\u00e9","on":true}"#,
            " { \t\"id\"\r:\n7 , \"name\" : \"\u{1f680}\" ,\t\"on\":true \n} ",
        ];
        for input in cases {
            let (expected, bytes, _) = json_observation(input, 0, false);
            let count = reg.allocations;
            let result = reg.parse_json(input, 0).unwrap();
            assert_ne!(result, original);
            assert_eq!(reg.allocations, count + 1);
            assert_eq!(reg.storage_bytes(), first_cost + bytes);
            assert_eq!(reg.operation(128, &[&result], 0), expected);
        }
        for input in [
            r#"{"id":7,"name":"lamp","on":false,"id":8}"#,
            r#"{"id":7,"name":"lamp","on":{} }"#,
            r#"{"id":7,"name":"lamp","on":tru}"#,
            r#"{"id":7,"name":"lamp","on":1e+}"#,
            r#"{"id":7,"name":"lamp","on":true}garbage"#,
            r#"{"id":7,"name":"\uD800","on":true}"#,
            r#"{"id":7,"name":"lamp","on ":true}"#,
            r#"{"id":7,"name":"lamp","on" :}"#,
            r#"{"id":7,"name":"lamp","on":true"#,
        ] {
            let mut registry = Registry::default();
            let _live = registry.parse_json(template, 0).unwrap();
            let result = registry.parse_json(input, 0).and_then(|v| registry.operation(128, &[&v], 0));
            assert_eq!(result, json_observation(input, 0, false).0, "{input}");
        }
        for depth in [31, 32] {
            let input = format!("{}{}{}", "[".repeat(depth), template, "]".repeat(depth));
            let result = reg.parse_json(&input, 0);
            assert_eq!(result.is_ok(), depth == 31);
            if let Err(err) = result { assert!(err.contains("nesting")); }
        }
    }

    #[test]
    fn adjacent_json_rows_share_only_complete_plain_text_and_charge_twice() {
        let mut r = Registry::default();
        let get = |r: &mut Registry, row: &Value| {
            let v = r.operation(1, &[row, &Value::String("name".into())], 0).unwrap();
            let Value::String(text) = v else { panic!() };
            text
        };
        let label = "telemetry-\u{1f680}".repeat(80);
        let first = r.parse_json(&format!(r#"{{"n":1,"name":"{label}"}}"#), 0).unwrap();
        let charge = r.storage_bytes();
        let old = get(&mut r, &first);
        let second = r.parse_json(&format!(r#"{{"n":2,"name":"{label}"}}"#), 0).unwrap();
        assert_ne!(first, second);
        let shared = get(&mut r, &second);
        assert_eq!(old.as_ptr(), shared.as_ptr());
        assert_eq!(r.storage_bytes(), 2 * charge);
        let changed = r.parse_json(&format!(r#"{{"n":3,"name":"{label}!"}}"#), 0).unwrap();
        assert_eq!(get(&mut r, &changed).as_str(), format!("{label}!"));
        drop(first);
        drop(old);
        assert_eq!(get(&mut r, &second).as_str(), label);
        // A previous field may have been overwritten with text containing
        // bytes that cannot legally appear unescaped in the new packet.
        let Value::Object(owner) = &changed else { panic!() };
        let illegal = "unescaped\ncontrol";
        r.put_data(owner, "name", Value::String(illegal.into()), 0).unwrap();
        let bad = format!(r#"{{"n":4,"name":"{illegal}"}}"#);
        assert_eq!(r.parse_json(&bad, 0).unwrap_err(), "invalid JSON string control character");
        let escaped = r.parse_json(r#"{"n":4,"name":"unescaped\ncontrol"}"#, 0).unwrap();
        assert_eq!(get(&mut r, &escaped).as_str(), illegal);
    }

    #[test]
    fn repeated_json_shapes_preserve_mutation_fallback_and_quota_errors() {
        let mut registry = Registry::default();
        let input = r#"{"id":7,"name":"lamp","on":true}"#;
        let first = registry.parse_json(input, 0).unwrap();
        let cost = registry.storage_bytes();
        let second = registry.parse_json(input, 0).unwrap();
        assert_ne!(first, second);
        assert_eq!(registry.storage_bytes(), cost * 2);
        let Value::Object(first) = &first else { unreachable!() };
        registry.put_data(first, "name", Value::String("other".into()), 0).unwrap();
        assert_eq!(registry.operation(128, &[&second], 0).unwrap(), Value::String(input.into()));
        drop(second);
        let quota = MAX_STRING_STORAGE_BYTES - registry.storage_bytes() - cost;
        assert!(registry.parse_json(input, quota).is_ok());
        assert!(registry.parse_json(input, quota + 1).unwrap_err().contains("4 MiB"));
        for next in [
            r#"{"id":0,"name":"lamp","on":null}"#,
            r#"{"id":7,"name":"lamp","on":true,"id":11}"#,
            r#"{"id":7,"name":"lamp","on":[true]}"#,
            r#"{"id":7,"name":"lamp","on":truu}"#,
            r#"{"id":7,"name":"lamp","on":true}bad"#,
            r#"{"id":7,"name":"lamp","o\u006e":"\uD800"}"#,
            r#"{"id":7,"on":true,"name":"lamp"}"#,
        ] {
            let mut warmed = Registry::default();
            drop(warmed.parse_json(input, 0).unwrap());
            let observed = warmed.parse_json(next, 0).and_then(|v| warmed.operation(128, &[&v], 0));
            assert_eq!(observed, json_observation(next, 0, false).0, "{next}");
        }
    }

    // Compare any sequence of remembered shapes with a cold parser: text, key
    // order, charge and error, including rows that leave a shape halfway.
    #[test]
    fn alternating_json_shapes_share_prefixes_without_changing_results() {
        let rows = [
            r#"{"id":1,"name":"unit-1","on":true}"#,
            r#"{"name":"unit-2","on":false,"id":2}"#,
            r#"{"id":3,"name":"unit-three"}"#,
            r#"{"id":4,"name":"x","on":null,"extra":"tail-value","more":-2.5}"#,
            r#"{"id":5,"kind":"event-row"}"#,
            r#"{"id":6}"#,
            r#"{"ids":6}"#,
            " { \"id\" : 7 , \"name\" : \"padded\" , \"on\" : false } ",
            "{\"id\":7,\"name\" :\"p\",\n\"on\":true}",
            r#"{"id":8,"name":"twice","id":9}"#,
            r#"{"id":8,"name":"twice","on":true,"on":"again-and-again"}"#,
            r#"{"id":10,"na\u006de":"escaped"}"#,
            r#"{"id":11,"name":{"id":12}}"#,
            r#"[{"id":1,"name":"abcdefgh"},{"name":"b","id":2},{"id":3},{"id":4,"name":"abcdefgh"}]"#,
            r#"{"":1,"1":2,"0":3}"#,
            r#"{"é":1,"id":2}"#,
            r#"{"id":1,"name":"x","on":tru}"#,
            r#"{"id":1,"name":"x",}"#,
            r#"{"id":1 "name":2}"#,
            r#"{"id":1,"name":"x","on":true"#,
            r#"{"id":1,"name":"x","on":true}}"#,
            r#"{"id":1,"name":"\ud800"}"#,
            r#"{"id":1,,"name":2}"#,
        ];
        let cold: Vec<_> = rows.iter().map(|row| {
            let mut registry = Registry::default();
            let value = registry.parse_json(row, 0);
            let bytes = registry.storage_bytes();
            (value.and_then(|v| registry.operation(128, &[&v], 0)), bytes)
        }).collect();
        for first in 0..rows.len() {
            for second in 0..rows.len() {
                let mut registry = Registry::default();
                // Rotate through every row twice, so more shapes than entries
                // compete and each row also meets its own shape again.
                let order = [first, second].into_iter().chain((0..2 * rows.len()).map(|i| (first + i * (second + 1)) % rows.len()));
                for index in order {
                    let before = registry.storage_bytes();
                    let value = registry.parse_json(rows[index], 0);
                    let bytes = registry.storage_bytes() - before;
                    let text = value.and_then(|v| registry.operation(128, &[&v], 0));
                    let (expected, charge) = &cold[index];
                    assert_eq!(&text, expected, "{}", rows[index]);
                    if text.is_ok() { assert_eq!(bytes, *charge, "{}", rows[index]); }
                }
            }
        }
    }

    #[test]
    fn remembered_json_shapes_stay_bounded_and_weak() {
        let mut registry = Registry::default();
        let row = |i: usize| format!(r#"{{"key{i}":{i}}}"#);
        for i in 0..6 { drop(registry.parse_json(&row(i), 0).unwrap()); }
        let ids = |registry: &Registry| registry.json_shapes.0.iter()
            .map(|entry| entry.as_ref().and_then(Weak::upgrade).map(|shape| shape.keys()[0].to_string()))
            .collect::<Vec<_>>();
        let names = |list: [usize; 4]| list.map(|i| Some(format!("key{i}"))).to_vec();
        assert_eq!(ids(&registry), names([5, 4, 3, 2]));
        // A hit moves to the front and never adds a second entry.
        drop(registry.parse_json(&row(3), 0).unwrap());
        assert_eq!(ids(&registry), names([3, 5, 4, 2]));
        drop(registry.parse_json(&format!("[{},{}]", row(2), row(3)), 0).unwrap());
        assert_eq!(ids(&registry), names([3, 2, 5, 4]));
        // A shape that disappeared is skipped and later replaced.
        registry.json_shapes.0[0] = Some(Weak::new());
        let value = registry.parse_json(&row(5), 0).unwrap();
        assert_eq!(registry.operation(128, &[&value], 0).unwrap().display(), row(5));
        assert_eq!(ids(&registry)[0], Some("key5".into()));
        // Escaped names never enter the literal comparison.
        let escaped = r#"[{"a\"b":1}]"#;
        for _ in 0..2 { drop(registry.parse_json(escaped, 0).unwrap()); }
        assert!(!ids(&registry).contains(&Some("a\"b".into())));
        registry.clear();
        assert!(registry.json_shapes.0.iter().all(Option::is_none));
    }

    #[test]
    fn json_budget_matches_exact_accounting_at_quota_and_pressure_boundaries() {
        let repeated = "x".repeat(300);
        let duplicate = format!(
            r#"{{"key":{{"items":["{repeated}",1,2]}},"key":0,"other":{{"items":["{repeated}",3,4]}},"other":null,"last":"{repeated}"}}"#
        );
        for text in [
            "{}",
            "[]",
            "{\"a\":1}",
            "[1,2,3]",
            "{\"a\":[\"hello\",true,null],\"b\":{\"c\":\"\\ud83d\\ude00\"}}",
            DECODER_JSON,
            duplicate.as_str(),
        ] {
            // Every byte around these small results is checked, including exact
            // success at the quota, one-byte failures and subtree replacements.
            for headroom in 0..=1800 {
                for boundary in [MAX_STRING_STORAGE_BYTES, MAX_STRING_STORAGE_BYTES * 3 / 4] {
                    let other = boundary - headroom;
                    assert_eq!(
                        json_observation(text, other, true),
                        json_observation(text, other, false),
                        "headroom={headroom}, boundary={boundary}, text={text}"
                    );
                }
            }
        }
        let exact = json_observation(DECODER_JSON, 0, false).1;
        assert!(
            json_observation(DECODER_JSON, MAX_STRING_STORAGE_BYTES - exact, true)
                .0
                .is_ok()
        );
        assert!(
            json_observation(DECODER_JSON, MAX_STRING_STORAGE_BYTES - exact + 1, true)
                .0
                .is_err()
        );
    }

    #[test]
    fn json_budget_restores_after_malformed_quota_and_container_failures() {
        let mut registry = Registry::default();
        for text in [
            "{\"a\":[1,2,]}",
            "{\"a\":{\"b\":1},}",
            "[1] trailing",
            "{\"a\":\"\\ud800\"}",
            "[",
            "{",
        ] {
            let error = JsonParser::new(text).parse(&mut registry, 0).unwrap_err();
            assert_eq!(registry.json_storage_bound.get(), None);
            assert_eq!(registry.storage_bytes(), 0);
            assert_eq!(Err::<Value, _>(error), json_observation(text, 0, false).0);
        }
        assert!(JsonParser::new(DECODER_JSON)
            .parse(&mut registry, MAX_STRING_STORAGE_BYTES)
            .is_err());
        assert_eq!(registry.json_storage_bound.get(), None);
        assert_eq!(registry.storage_bytes(), 0);

        let roots = json_live_heap(&mut registry, MAX_CONTAINERS - 1);
        assert!(JsonParser::new("{\"a\":[]}")
            .parse(&mut registry, 0)
            .unwrap_err()
            .contains("limit exceeded"));
        assert_eq!(registry.json_storage_bound.get(), None);
        let value = JsonParser::new("[]").parse(&mut registry, 0).unwrap();
        assert!(registry
            .new_object(None, 0)
            .unwrap_err()
            .contains("limit exceeded"));
        drop(value);
        drop(roots);
        assert_eq!(registry.storage_bytes(), 0);
        assert!(registry.new_object(None, MAX_STRING_STORAGE_BYTES).is_err());
        assert!(JsonParser::new("{}").parse(&mut registry, 0).is_ok());
    }

    #[test]
    fn json_budget_uses_each_operations_external_storage_snapshot() {
        let mut registry = Registry::default();
        let first = JsonParser::new(DECODER_JSON)
            .parse(&mut registry, 0)
            .unwrap();
        let retained = registry.storage_bytes();
        // A later operation receives a new snapshot of active/native queue
        // bytes. Neither a successful parse nor a failed one carries a bound
        // across that boundary. Within parsing, `other` remains unchanged.
        assert!(JsonParser::new("[]")
            .parse(&mut registry, MAX_STRING_STORAGE_BYTES - retained)
            .is_err());
        assert_eq!(registry.json_storage_bound.get(), None);
        assert_eq!(registry.storage_bytes(), retained);
        drop(first);
        let array = JsonParser::new("[]")
            .parse(
                &mut registry,
                MAX_STRING_STORAGE_BYTES - std::mem::size_of::<Array>(),
            )
            .unwrap();
        assert!(registry
            .operation(2, &[&array, &s("0"), &n(1.0)], MAX_STRING_STORAGE_BYTES)
            .is_err());
        drop(array);
        registry.storage_scans.set(0);
        assert_eq!(
            JsonParser::new("  true").parse(&mut registry, 0).unwrap(),
            Value::Bool(true)
        );
        assert_eq!(registry.storage_scans.get(), 0);
    }

    #[test]
    fn json_budget_music_heap_scans_and_benchmark() {
        let mut cached = Registry::default();
        let mut exact = Registry::default();
        let cached_roots = json_live_heap(&mut cached, 320);
        let exact_roots = json_live_heap(&mut exact, 320);
        exact.exact_growth.set(true);
        // Start both from an exact scan; the bounded parse then needs none.
        cached.storage_bytes();
        cached.storage_scans.set(0);
        exact.storage_scans.set(0);
        let cached_value = JsonParser::new(DECODER_JSON).parse(&mut cached, 0).unwrap();
        let exact_value = JsonParser::new(DECODER_JSON)
            .parse_value(&mut exact, 0)
            .unwrap();
        assert_eq!(cached.storage_scans.get(), 0);
        assert_eq!(exact.storage_scans.get(), 21);
        assert_eq!(cached.storage_bytes(), exact.storage_bytes());
        assert_eq!(
            cached.operation(128, &[&cached_value], 0).unwrap(),
            exact.operation(128, &[&exact_value], 0).unwrap()
        );
        drop(cached_value);
        drop(exact_value);
        let iterations = std::env::var("UVM_JSON_BENCH_ITERATIONS")
            .ok()
            .map(|value| value.parse::<usize>().unwrap())
            .unwrap_or(20)
            .clamp(1, 20000);
        let mut measurements = Vec::new();
        for (label, registry, scoped) in
            [("exact", &mut exact, false), ("scoped", &mut cached, true)]
        {
            registry.storage_scans.set(0);
            let started = std::time::Instant::now();
            for _ in 0..iterations {
                let value = if scoped {
                    JsonParser::new(std::hint::black_box(DECODER_JSON)).parse(registry, 0)
                } else {
                    JsonParser::new(std::hint::black_box(DECODER_JSON)).parse_value(registry, 0)
                }
                .unwrap();
                std::hint::black_box(value);
            }
            let elapsed = started.elapsed();
            let scans = registry.storage_scans.get();
            // The bounded parser rescans only as the periodic safety net.
            if scoped {
                assert!(
                    scans <= iterations * 21 / usize::from(BOUND_REFRESH) + 1,
                    "{scans}"
                );
            } else {
                assert_eq!(scans, iterations * 21);
            }
            measurements.push((label, elapsed.as_nanos(), scans));
        }
        eprintln!("JSON_BENCH live_nodes=320 heap_bytes={} iterations={iterations} measurements={measurements:?}", cached.storage_bytes());
        assert_eq!(cached_roots.len(), exact_roots.len());
        assert_eq!(cached.storage_bytes(), exact.storage_bytes());
    }

    #[test]
    fn ordinary_cycles_are_bounded_and_broken_on_disposal() {
        let mut r = Registry::default();
        let a = run(&mut r, 5, &[]);
        let o = run(&mut r, 0, &[Value::Null]);
        run(&mut r, 6, &[a.clone(), o.clone()]);
        run(&mut r, 2, &[o.clone(), s("array"), a.clone()]);
        let wa = Rc::downgrade(array(&a).unwrap());
        let wo = Rc::downgrade(object(&o).unwrap());
        assert!(r.operation(128, &[&a], 0).unwrap_err().contains("cyclic"));
        drop(a);
        drop(o);
        assert!(wa.upgrade().is_some());
        assert!(r.storage_bytes() > 0);
        r.clear();
        assert!(wa.upgrade().is_none());
        assert!(wo.upgrade().is_none());
        assert_eq!(r.storage_bytes(), 0);
    }
    #[test]
    fn container_and_payload_limits_precede_growth() {
        let mut r = Registry::default();
        let mut held = Vec::new();
        for _ in 0..MAX_CONTAINERS {
            held.push(run(&mut r, 0, &[Value::Null]));
        }
        assert!(r
            .operation(0, &[&Value::Null], 0)
            .unwrap_err()
            .contains("1024"));
        held.clear();
        assert!(r.operation(0, &[&Value::Null], 0).is_ok());
        let a = run(&mut r, 5, &[]);
        assert!(r.operation(2, &[&a, &s("length"), &n(65537.0)], 0).is_err());
        assert!(r
            .operation(2, &[&a, &n(0.0), &s("payload")], MAX_STRING_STORAGE_BYTES)
            .is_err());
        assert_eq!(run(&mut r, 1, &[a, s("length")]), n(0.0));
    }

    #[test]
    fn private_slots_require_identity_and_are_hidden_from_properties_and_prototypes() {
        let mut r = Registry::default();
        let brand = run(&mut r, 0, &[Value::Null]);
        let fake = run(&mut r, 0, &[Value::Null]);
        let target = run(&mut r, 0, &[Value::Null]);
        let child = run(&mut r, 0, &[target.clone()]);
        run(&mut r, 30, &[target.clone(), brand.clone(), n(7.0)]);
        assert_eq!(object(&target).unwrap().borrow().private.capacity(), 1);
        assert_eq!(run(&mut r, 31, &[target.clone(), brand.clone()]), n(7.0));
        assert_eq!(
            run(&mut r, 46, &[child.clone(), brand.clone()]),
            Value::Bool(false)
        );
        assert!(r
            .operation(31, &[&child, &brand], 0)
            .unwrap_err()
            .contains("wrong brand"));
        assert!(r
            .operation(31, &[&target, &fake], 0)
            .unwrap_err()
            .contains("wrong brand"));
        assert!(r
            .operation(30, &[&target, &brand, &n(8.0)], 0)
            .unwrap_err()
            .contains("already initialized"));
        let keys = run(&mut r, 4, &[target.clone()]);
        assert_eq!(run(&mut r, 1, &[keys, s("length")]), n(0.0));
        run(&mut r, 45, &[target.clone(), brand.clone(), n(9.0)]);
        assert_eq!(run(&mut r, 31, &[target, brand]), n(9.0));
    }

    #[test]
    fn own_membership_excludes_inherited_properties_and_distinguishes_array_holes() {
        let mut r = Registry::default();
        let prototype = run(&mut r, 0, &[Value::Null]);
        run(
            &mut r,
            2,
            &[prototype.clone(), s("inherited"), Value::Undefined],
        );
        let object = run(&mut r, 0, &[prototype]);
        assert_eq!(
            run(&mut r, 3, &[object.clone(), s("inherited")]),
            Value::Bool(true)
        );
        assert_eq!(
            run(&mut r, 48, &[object.clone(), s("inherited")]),
            Value::Bool(false)
        );
        run(&mut r, 2, &[object.clone(), s("own"), Value::Undefined]);
        assert_eq!(
            run(&mut r, 48, &[object.clone(), s("own")]),
            Value::Bool(true)
        );
        let array = run(&mut r, 5, &[Value::Undefined]);
        run(&mut r, 2, &[array.clone(), s("length"), n(2.0)]);
        assert_eq!(run(&mut r, 48, &[array.clone(), n(0.0)]), Value::Bool(true));
        assert_eq!(
            run(&mut r, 48, &[array.clone(), n(1.0)]),
            Value::Bool(false)
        );
        assert_eq!(
            run(&mut r, 48, &[array.clone(), s("length")]),
            Value::Bool(true)
        );
        assert_eq!(run(&mut r, 47, &[array]), Value::Bool(true));
        assert_eq!(run(&mut r, 47, &[object]), Value::Bool(false));
        assert_eq!(run(&mut r, 48, &[s("word"), n(1.0)]), Value::Bool(true));
    }

    #[test]
    fn descriptor_flags_and_class_brand_cannot_be_forged_with_properties() {
        let mut r = Registry::default();
        let proto = run(&mut r, 0, &[Value::Null]);
        let fake = run(&mut r, 0, &[Value::Null]);
        run(&mut r, 2, &[fake.clone(), s("constructor"), n(1.0)]);
        assert_eq!(run(&mut r, 28, &[fake.clone()]), Value::Bool(false));
        assert!(r.operation(27, &[&fake], 0).is_err());
        let init = Value::Callable(Rc::new(super::super::async_state::Callable::Function {
            function: 0,
            captures: Vec::new(),
        }));
        let class = run(&mut r, 26, &[init.clone(), proto.clone(), Value::Null]);
        assert_eq!(run(&mut r, 27, &[class.clone()]), init);
        assert_eq!(run(&mut r, 34, &[class.clone()]), s("function"));
        assert!(r
            .operation(2, &[&class, &s("prototype"), &fake], 0)
            .unwrap_err()
            .contains("read-only"));
        assert!(r
            .operation(25, &[&class, &s("prototype")], 0)
            .unwrap_err()
            .contains("configurable"));
        run(
            &mut r,
            20,
            &[
                proto.clone(),
                s("writeOnly"),
                Value::Undefined,
                Value::Undefined,
            ],
        );
        assert_eq!(run(&mut r, 1, &[proto, s("writeOnly")]), Value::Undefined);
        assert_eq!(
            run(&mut r, 99, &[n(4503599627370497.0)]),
            n(4503599627370497.0)
        );
        let Value::Number(invalid) = run(&mut r, 35, &[s("inf")]) else {
            panic!()
        };
        assert!(invalid.is_nan());
    }

    #[test]
    fn numeric_array_keys_match_canonical_string_keys_and_keep_sparse_holes() {
        let mut registry = Registry::default();
        let array = registry
            .new_array(vec![Some(n(42.0)), None, Some(n(7.0))], 0)
            .unwrap();
        let mut keys = vec![
            n(0.0),
            n(-0.0),
            n(1.0),
            n(2.0),
            n(3.0),
            n(-1.0),
            n(0.5),
            n(f64::NAN),
            n(f64::INFINITY),
            n(f64::NEG_INFINITY),
            n(u32::MAX as f64),
            n(1e30),
        ];
        for kind in 1..=10 {
            for number in [0.0, 1.0, 2.0] {
                keys.push(Value::primitive(
                    super::super::primitives::convert(kind, &n(number)).unwrap(),
                ));
            }
        }
        keys.push(Value::primitive(
            super::super::primitives::Primitive::new(7, u64::MAX).unwrap(),
        ));
        for key in keys {
            let text = s(&key.display());
            for operation in [1, 3] {
                let numeric = registry.operation(operation, &[&array, &key], 0);
                let canonical = registry.operation(operation, &[&array, &text], 0);
                assert_eq!(numeric, canonical, "operation {operation}, key {key:?}");
            }
        }
        assert_eq!(
            registry.operation(1, &[&array, &n(1.0)], 0).unwrap(),
            Value::Undefined
        );
        assert_eq!(
            registry.operation(3, &[&array, &n(1.0)], 0).unwrap(),
            Value::Bool(false)
        );
        assert!(registry
            .operation(1, &[&array, &Value::Bool(true)], 0)
            .is_err());
    }

    #[test]
    fn existing_data_store_keeps_own_descriptor_flags_and_non_growing_payloads() {
        let mut registry = Registry::default();
        let prototype = registry.new_object(None, 0).unwrap();
        let Value::Object(prototype_object) = &prototype else {
            unreachable!()
        };
        let mut inherited = Property::data("strokeStyle".into(), s("parent"));
        inherited.writable = false;
        registry.put(prototype_object, inherited, 0).unwrap();
        let target = registry
            .new_object(Some(prototype_object.clone()), 0)
            .unwrap();
        let Value::Object(object) = &target else {
            unreachable!()
        };
        let mut own = Property::data("strokeStyle".into(), s("#8673ff"));
        own.enumerable = false;
        own.configurable = false;
        registry.put(object, own, 0).unwrap();
        for value in [
            s("#cfc8f0"),
            s("red"),
            Value::Null,
            Value::Bool(true),
            n(-0.0),
            Value::primitive(super::super::primitives::Primitive::new(7, u64::MAX).unwrap()),
            Value::Undefined,
        ] {
            let before = registry.storage_bytes();
            let key = s("strokeStyle");
            let result = existing_data_store(&[&target, &key, &value])
                .unwrap()
                .commit();
            assert_eq!(result, value);
            assert!(registry.storage_bytes() <= before);
            let borrowed = object.borrow();
            let descriptor = borrowed.properties.get(0).unwrap();
            assert_eq!(*descriptor.value, value);
            assert!(descriptor.writable && !descriptor.accessor);
            assert!(!descriptor.enumerable && !descriptor.configurable);
            assert!(Rc::ptr_eq(
                borrowed.prototype.as_ref().unwrap(),
                prototype_object
            ));
        }
        assert_eq!(
            registry
                .operation(1, &[&prototype, &s("strokeStyle")], 0)
                .unwrap(),
            s("parent")
        );
    }

    #[test]
    fn existing_data_store_declines_growth_accessors_readonly_and_inherited_slots() {
        let mut registry = Registry::default();
        let parent = registry.new_object(None, 0).unwrap();
        let Value::Object(parent_object) = &parent else {
            unreachable!()
        };
        registry
            .put(parent_object, Property::data("inherited".into(), n(1.0)), 0)
            .unwrap();
        let target = registry.new_object(Some(parent_object.clone()), 0).unwrap();
        let Value::Object(object) = &target else {
            unreachable!()
        };
        registry
            .put(object, Property::data("data".into(), s("old")), 0)
            .unwrap();
        let mut readonly = Property::data("readonly".into(), n(1.0));
        readonly.writable = false;
        registry.put(object, readonly, 0).unwrap();
        let mut accessor = Property::data("accessor".into(), n(1.0));
        accessor.accessor = true;
        registry.put(object, accessor, 0).unwrap();
        for key in [
            s("missing"),
            s("inherited"),
            s("readonly"),
            s("accessor"),
            n(0.0),
        ] {
            assert!(existing_data_store(&[&target, &key, &n(2.0)]).is_none());
        }
        for value in [
            s("growing"),
            target.clone(),
            parent.clone(),
            Value::Buffer(Rc::from([1u8])),
        ] {
            assert!(existing_data_store(&[&target, &s("data"), &value]).is_none());
        }
        assert!(existing_data_store(&[&target, &s("data")]).is_none());
        assert!(existing_data_store(&[&Value::Null, &s("data"), &n(0.0)]).is_none());
        assert!(registry
            .operation(2, &[&target, &s("readonly"), &n(2.0)], 0)
            .unwrap_err()
            .contains("read-only"));
        assert!(registry
            .operation(2, &[&target, &s("accessor"), &n(2.0)], 0)
            .unwrap_err()
            .contains("accessor"));
        registry
            .operation(2, &[&target, &s("inherited"), &n(2.0)], 0)
            .unwrap();
        assert_eq!(
            registry
                .operation(1, &[&parent, &s("inherited")], 0)
                .unwrap(),
            n(1.0)
        );
        assert_eq!(
            registry
                .operation(1, &[&target, &s("inherited")], 0)
                .unwrap(),
            n(2.0)
        );
    }

    #[test]
    fn bounded_scalar_publication_tracks_pressure_refresh_and_exact_fallback() {
        use crate::record_layout::{Layout, LayoutRef};
        let scalar = LayoutRef::new(Layout::new(vec![("x".into(), 6)]).unwrap());
        let mixed = LayoutRef::new(Layout::new(vec![("x".into(), 6), ("text".into(), 13)]).unwrap());
        let charge = crate::typed::heap::charge(&scalar);
        let mut r = Registry::default();
        let mut used = r.storage_bound();
        let mut bodies = Vec::new();
        r.storage_scans.set(0);
        r.bound_growths.set(BOUND_REFRESH - 512);
        for _ in 0..512 + 1 {
            bodies.push(r.try_reserve_bounded_struct(&scalar, used, Some(0)).unwrap());
            used += charge;
        }
        assert_eq!(r.storage_scans.get(), 0);
        assert_eq!(r.storage_bound(), used);
        assert!(!r.gc_requested.get());
        assert!(r.try_reserve_bounded_struct(&mixed, used, Some(0)).is_none());
        assert!(r.try_reserve_bounded_struct(&scalar, usize::MAX, Some(0)).is_none());
        let pressure = MAX_STRING_STORAGE_BYTES * 3 / 4;
        assert!(r.try_reserve_bounded_struct(&scalar, pressure - charge, Some(0)).is_none());
        assert_eq!(r.storage_bound(), used);
        r.check_growth(0, 0).unwrap();
        assert_eq!(r.storage_scans.get(), 1);
        let remaining = MAX_STRING_STORAGE_BYTES - used - charge;
        assert!(r.reserve_native_struct(&scalar, remaining + 1, Some(0)).is_err());
        assert_eq!(r.storage_bytes(), used);
        let last = r.reserve_native_struct(&scalar, remaining, Some(0)).unwrap();
        assert!(r.gc_requested.get());
        drop((bodies, last));
        assert_eq!(r.storage_bytes(), 0);
    }

    // One registry may use open pages. The other makes every record through
    // the checked admission. Each decision and each counter must agree.
    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn open_pages_make_the_same_decision_as_checked_admission() {
        use crate::record_layout::{Layout, LayoutRef};
        let shape = |names: &[&str]| {
            LayoutRef::new(Layout::new(names.iter().map(|&n| (n.into(), 11)).collect()).unwrap())
        };
        let layouts = [shape(&["x"]), shape(&["x", "y"]), shape(&["x", "y", "z"])];
        let limit = MAX_STRING_STORAGE_BYTES * 3 / 4;
        let mut pair = [Registry::default(), Registry::default()];
        let mut records = [Vec::new(), Vec::new()];
        let mut arrays = [Vec::new(), Vec::new()];
        let (mut seed, mut opened, mut declined) = (0x2545_f491u32, 0, 0);
        for step in 0..30_000 {
            let mut next = |n: u32| {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                (seed % n) as usize
            };
            let (event, pick, room) = (next(64), next(1 << 16), next(5));
            let mut seen = Vec::new();
            for side in 0..2 {
                let (r, records, arrays) = (&mut pair[side], &mut records[side], &mut arrays[side]);
                let admitted = match event {
                    0 => { arrays.push(r.new_array(vec![None; pick % 9], 0).unwrap()); true }
                    1 => { arrays.clear(); r.prune_objects(); true }
                    2 => { r.gc_requested.set(false); true }
                    3 => { r.check_growth(pick % 100, 0).unwrap(); true }
                    4 => { records.retain({ let mut i = 0; move |_| { i += 1; i % 7 == pick % 7 } }); true }
                    5..=20 if !records.is_empty() => { records.swap_remove(pick % records.len()); true }
                    _ => {
                        // Bursts of one class, like a loop which fills a list.
                        let id = step / 40 % 3;
                        let layout = &layouts[id];
                        let charge = crate::typed::heap::charge(layout);
                        // Every so often other owners leave only this room.
                        let used = if event == 63 { limit - charge - 2 + room } else { r.storage_bound() };
                        let record = if side == 0 { r.try_open_slot(id, used).map(|(record, size)| {
                            assert_eq!(size, charge);
                            opened += 1;
                            record
                        }) } else { None };
                        let record = record.or_else(|| {
                            r.try_reserve_bounded_struct(layout, used, (side == 0).then_some(id))
                        });
                        let admitted = record.is_some();
                        declined += usize::from(!admitted);
                        if let Some(record) = record {
                            assert!(record.access("x", 11, Some(step as u64)).is_ok());
                            assert_eq!(record.slot("z", 11).is_some(), id == 2);
                            records.push(record);
                        }
                        admitted
                    }
                };
                seen.push((admitted, r.storage_bound.get(), r.bound_growths.get(), r.gc_requested.get(),
                    r.container_slots(), r.heap.live(), r.heap.bytes(), r.allocations));
            }
            assert_eq!(seen[0], seen[1], "step {step} event {event}");
        }
        assert!(opened > 5_000 && declined > 50, "{opened} opened, {declined} declined");
        drop((records, arrays));
        assert_eq!(pair.map(|r| r.heap.bytes()), [0, 0]);
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn an_open_page_stops_at_each_limit_without_a_partial_charge() {
        use crate::record_layout::{Layout, LayoutRef};
        let layout = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        let charge = crate::typed::heap::charge(&layout);
        let mut r = Registry::default();
        let mut live: Vec<_> = (0..5)
            .map(|_| r.try_reserve_bounded_struct(&layout, r.storage_bound(), Some(3)).unwrap()).collect();
        let before = |r: &Registry| (r.storage_bound.get(), r.bound_growths.get(), r.heap.live(), r.heap.bytes());
        let state = before(&r);
        let limit = MAX_STRING_STORAGE_BYTES * 3 / 4;
        // Another layout constant, byte pressure and an exact parser bound.
        assert!(r.try_open_slot(2, r.storage_bound()).is_none());
        assert!(r.try_open_slot(3, limit - charge).is_none());
        assert!(r.try_open_slot(3, usize::MAX).is_none());
        r.json_storage_bound.set(Some(0));
        assert!(r.try_open_slot(3, r.storage_bound()).is_none());
        r.json_storage_bound.set(None);
        r.exact_growth.set(true);
        assert!(r.try_open_slot(3, r.storage_bound()).is_none());
        r.exact_growth.set(false);
        assert_eq!(before(&r), state);
        live.push(r.try_open_slot(3, limit - charge - 1).unwrap().0);
        // The record which requests a collection takes the checked path.
        while r.container_slots() < crate::gc::CONTAINER_PRESSURE - 1 {
            let used = r.storage_bound();
            live.push(match r.try_open_slot(3, used) {
                Some((record, _)) => record,
                None => r.try_reserve_bounded_struct(&layout, used, Some(3)).unwrap(),
            });
            assert!(!r.gc_requested.get());
        }
        assert!(r.try_open_slot(3, r.storage_bound()).is_none());
        assert!(!r.gc_requested.get());
        live.push(r.try_reserve_bounded_struct(&layout, r.storage_bound(), Some(3)).unwrap());
        assert!(r.gc_requested.get());
        drop(live);
        assert_eq!(r.storage_bytes(), 0);
    }

    #[cfg(feature = "scalar-pages")]
    #[test]
    fn emplace_run_proves_all_charges_and_declines_before_pressure() {
        use crate::record_layout::{Layout, LayoutRef};
        use crate::typed::heap::{charge, GROUP};
        let layout = LayoutRef::new(Layout::new(vec![("x".into(), 6)]).unwrap());
        let mut r = Registry::default();
        let entries = (0..GROUP).map(|_| {
            let record = r.try_reserve_bounded_struct(&layout, r.storage_bound(), Some(0)).unwrap();
            Some(Value::Heap(record))
        }).collect();
        let Value::Array(owner) = r.new_array(entries, 0).unwrap() else { unreachable!() };
        let old = owner.borrow().items.clone();
        let used = r.storage_bytes();
        let growth = GROUP * charge(&layout);
        let allocations = r.allocations;
        let limit = MAX_STRING_STORAGE_BYTES * 3 / 4;
        assert!(r.try_emplace_run(&layout, limit - growth, &owner, 0, 8).is_none());
        assert!(r.try_emplace_run(&layout, used, &owner, 1, 8).is_none());
        assert!(r.try_emplace_run(&layout, used, &owner, usize::MAX, 8).is_none());
        assert!(r.try_emplace_run(&layout, used, &owner, 0, 16).is_none());
        assert_eq!(owner.borrow().items, old);
        assert_eq!((r.storage_bound(), r.bound_growths.get()), (used, 0));
        assert!(r.try_emplace_run(&layout, used, &owner, 0, 8).is_some());
        assert_eq!(r.allocations, allocations);
        assert_eq!((r.storage_bound(), r.bound_growths.get()), (used + growth, GROUP as u16));
        assert_eq!(r.storage_bytes(), used + growth);
        drop(old);
        assert_eq!(r.storage_bytes(), used);

        let mut roots = Vec::new();
        while r.container_slots() < crate::gc::CONTAINER_PRESSURE - GROUP {
            roots.push(r.try_reserve_bounded_struct(&layout, r.storage_bound(), None).unwrap());
        }
        let old = owner.borrow().items.clone();
        let used = r.storage_bytes();
        assert!(r.try_emplace_run(&layout, used, &owner, 0, 8).is_none());
        assert_eq!(owner.borrow().items, old);
        assert!(!r.gc_requested.get());
        assert_eq!(r.storage_bound(), used);
    }

    #[test]
    fn bounded_scalar_publication_preserves_the_container_limit() {
        use crate::record_layout::{Layout, LayoutRef};
        let layout = LayoutRef::new(Layout::new(vec![("x".into(), 6)]).unwrap());
        let mut r = Registry::default();
        let mut bodies = Vec::new();
        for _ in 0..MAX_CONTAINERS {
            bodies.push(r.try_reserve_bounded_struct(&layout, r.storage_bound(), Some(0)).unwrap());
        }
        assert!(r.gc_requested.get());
        assert!(r.try_reserve_bounded_struct(&layout, r.storage_bound(), Some(0)).is_none());
        assert!(r.reserve_native_struct(&layout, 0, Some(0)).unwrap_err().contains("limit exceeded"));
        drop(bodies.pop());
        assert!(r.try_reserve_bounded_struct(&layout, r.storage_bound(), Some(0)).is_some());
        drop(bodies);
        assert_eq!(r.storage_bytes(), 0);
    }

    #[test]
    fn class_layout_tags_distinguish_identical_scalar_shapes_without_body_bytes() {
        use crate::aot::{FixedField, FixedLayout};
        use crate::record_layout::{Layout, LayoutRef};
        static FIELDS: &[FixedField] = &[FixedField::new("x", 11, 0)];
        static BRAND: FixedLayout = FixedLayout::with_class(FIELDS, u16::MAX);
        let plain = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        let left = LayoutRef::new(Layout::checked(vec![("x".into(), 11)], 1).unwrap());
        let right = LayoutRef::Fixed(&BRAND.layout);
        let values = [Some(n(11.0))];
        let mut registry = Registry::default();
        let mut live = Vec::new();
        for layout in [&plain, &left, &right] {
            live.push(registry.new_struct(layout, &Value::Undefined, &values, 0).unwrap());
        }
        assert_eq!(registry.heap.bytes(), 3 * crate::typed::heap::charge(&plain));
        assert!(registry.operation(218, &[&live[0]], 0).is_err());
        for (index, id) in [(1, 1.0), (2, 65535.0)] {
            let alias = live[index].clone();
            let Value::Heap(body) = &alias else { unreachable!() };
            body.access("x", 11, Some(9.0f64.to_bits())).unwrap();
            assert_eq!(registry.operation(218, &[&live[index]], 0).unwrap(), n(id));
            assert_eq!(registry.operation(218, &[&alias], 0).unwrap(), n(id));
        }
        assert!(registry.new_struct(&left, &Value::Null, &values, 0).is_err());
        assert!(registry.new_record(right, 0).is_err());
        drop(live);
        assert_eq!(registry.heap.bytes(), 0);
    }

    #[test]
    fn mixed_class_ids_survive_traced_writes_and_reject_invalid_construction() {
        use crate::aot::{FixedField, FixedLayout};
        use crate::record_layout::{Layout, LayoutRef};
        static FIELDS: &[FixedField] = &[
            FixedField::new("name", 13, 0),
            FixedField::new("count", 11, 0),
        ];
        static FIXED: FixedLayout = FixedLayout::with_class(FIELDS, 0xabcd);
        let fields = || vec![("name".into(), 13), ("count".into(), 11)];
        let local = LayoutRef::new(Layout::checked(fields(), 1).unwrap());
        let plain = LayoutRef::new(Layout::new(fields()).unwrap());
        let init = [Some(s("before")), Some(n(2.0))];
        let mut r = Registry::default();
        let other = r.new_struct(&plain, &Value::Null, &init, 0).unwrap();
        assert!(class_id(&other).is_err());
        for (layout, id) in [(local, 1), (LayoutRef::Fixed(&FIXED.layout), 0xabcd)] {
            let before = r.storage_bytes();
            let violation = crate::typed::panic::typed_violation();
            for prototype in [&Value::Undefined, &other] {
                assert_eq!(r.new_struct(&layout, prototype, &init, 0).unwrap_err(), violation);
            }
            assert_eq!(r.new_record(layout.clone(), 0).unwrap_err(), violation);
            assert_eq!(r.reserve_native_struct(&layout, 0, None).unwrap_err(), violation);
            for bad in [None, Some(s("wrong kind"))] {
                let args = [Some(s("temporary")), bad];
                assert_eq!(r.new_struct(&layout, &Value::Null, &args, 0).unwrap_err(), violation);
            }
            assert_eq!(r.storage_bytes(), before);
            let value = r.new_struct(&layout, &Value::Null, &init, 0).unwrap();
            let alias = value.clone();
            assert_eq!(class_id(&alias).unwrap(), id);
            r.set_key(&alias, "name", s("after"), 0).unwrap();
            assert_eq!(run(&mut r, 1, &[value.clone(), s("name")]), s("after"));
            assert_eq!(run(&mut r, 218, &[value]), n(f64::from(id)));
            assert!(matches!(object(&alias).unwrap().borrow().properties, Properties::Mixed(_)));
        }
    }

    #[test]
    fn mixed_class_aliases_reject_shape_changes_before_generic_writes() {
        use crate::record_layout::{Layout, LayoutRef};
        let mut r = Registry::default();
        let layout = LayoutRef::new(Layout::checked(vec![
            ("count".into(), 11), ("name".into(), 13),
        ], 42).unwrap());
        let init = [Some(n(2.0)), Some(s("before"))];
        let value = r.new_struct(&layout, &Value::Null, &init, 0).unwrap();
        let alias = value.clone();
        let source = r.new_object(None, 0).unwrap();
        r.set_key(&source, "name", s("partial"), 0).unwrap();
        r.set_key(&source, "extra", n(9.0), 0).unwrap();
        let yes = Value::Bool(true);
        let no = Value::Bool(false);
        let count = s("count");
        let name = s("name");
        let before = r.storage_bytes();
        let rejects = |r: &mut Registry, op, args: &[&Value]| {
            assert_eq!(r.operation(op, args, 0).unwrap_err(), crate::typed::panic::typed_violation());
            assert_eq!(r.storage_bytes(), before);
            assert_eq!(class_id(&value).unwrap(), 42);
            assert_eq!(get(&value, "name").unwrap(), s("before"));
            assert_eq!(get(&value, "count").unwrap(), n(2.0));
            assert_eq!(keys(&value).unwrap(), ["count", "name"]);
        };
        // A cached scalar store must decline before it can bypass the registry.
        assert!(existing_data_store(&[&alias, &count, &yes]).is_none());
        rejects(&mut r, 2, &[&alias, &count, &yes]);
        rejects(&mut r, 2, &[&alias, &s("extra"), &yes]);
        rejects(&mut r, 17, &[&alias, &source]);
        rejects(&mut r, 20, &[&alias, &name, &Value::Undefined, &Value::Undefined]);
        rejects(&mut r, 22, &[&alias, &source]);
        rejects(&mut r, 24, &[&alias, &name, &n(3.0), &yes, &no, &yes]);
        rejects(&mut r, 24, &[&alias, &count, &no, &yes, &yes, &yes]);
        rejects(&mut r, 25, &[&alias, &name]);
        rejects(&mut r, 26, &[&Value::Null, &alias, &Value::Null, &n(11.0)]);
        rejects(&mut r, 30, &[&alias, &source, &yes]);
        rejects(&mut r, 2, &[&alias, &Value::Symbol(1), &yes]);

        // Missing deletes are a no-op. Legal scalar, traced and plain
        // descriptor writes still reach the same body through either alias.
        assert_eq!(r.operation(25, &[&alias, &s("extra")], 0).unwrap(), yes);
        existing_data_store(&[&alias, &count, &n(4.0)]).unwrap().commit();
        assert_eq!(get(&value, "count").unwrap(), n(4.0));
        r.operation(24, &[&alias, &name, &source, &yes, &yes, &yes], 0).unwrap();
        assert_eq!(get(&value, "name").unwrap(), source);
        r.operation(17, &[&value, &alias], 0).unwrap();
        assert_eq!(class_id(&alias).unwrap(), 42);
        assert!(object(&alias).unwrap().borrow().prototype.is_none());
    }

    #[test]
    fn scalar_array_store_preserves_sealed_identity_and_charges_one_body() {
        let mut registry = Registry::default();
        let layout = crate::record_layout::LayoutRef::new(crate::record_layout::Layout::new(vec![("x".into(), 11)]).unwrap());
        let charge = crate::typed::heap::charge(&layout);
        let count = 512;
        let array = registry.new_array(vec![Some(n(0.0)); count], 0).unwrap();
        let base = registry.storage_bytes();
        registry.bound_growths.set(BOUND_REFRESH - 512);
        registry.storage_scans.set(0);
        for i in 0..count {
            let point = registry
                .new_struct(&layout, &Value::Undefined, &[Some(n(i as f64))], 0)
                .unwrap();
            let key = n(i as f64);
            scalar_array_store(&[&array, &key, &point]).unwrap().commit_no_result();
        }
        assert_eq!(registry.storage_scans.get(), 0);
        assert_eq!(registry.heap.live(), count);
        assert_eq!(registry.storage_bound(), base + charge * count);
        assert_eq!(registry.storage_bytes(), base + charge * count);
        let first = registry.operation(1, &[&array, &n(0.0)], 0).unwrap();
        let second = registry.operation(1, &[&array, &n(1.0)], 0).unwrap();
        assert_ne!(first, second);
        assert!(scalar_array_store(&[&array, &n(count as f64), &first]).is_none());
        let alias = scalar_array_store(&[&array, &n(1.0), &first]).unwrap().commit();
        assert_eq!(alias, first);
        assert_eq!(registry.heap.live(), count);
        drop(second);
        assert_eq!(registry.heap.live(), count - 1);
        let Value::Heap(point) = &alias else { unreachable!() };
        point.access("x", 11, Some(9.0f64.to_bits())).unwrap();
        let Value::Heap(stored) = registry.operation(1, &[&array, &n(1.0)], 0).unwrap() else {
            unreachable!()
        };
        assert_eq!(stored.access("x", 11, None).unwrap(), n(9.0));
        drop((array, first, alias, stored));
        assert_eq!(registry.heap.live(), 0);
        assert_eq!(registry.storage_bytes(), 0);
    }

    #[test]
    fn scalar_array_store_guards_exclude_growth_and_managed_payloads() {
        let mut registry = Registry::default();
        let array = registry
            .new_array(vec![None, Some(s("released"))], 0)
            .unwrap();
        for key in [n(-1.0), n(2.0), n(0.5), n(f64::NAN), s("length"), s("01")] {
            assert!(scalar_array_store(&[&array, &key, &n(1.0)]).is_none());
        }
        for value in [s(""), s("payload"), array.clone()] {
            assert!(scalar_array_store(&[&array, &n(0.0), &value]).is_none());
        }
        assert!(scalar_array_store(&[&array, &n(0.0)]).is_none());
        assert!(scalar_array_store(&[&Value::Null, &n(0.0), &n(1.0)]).is_none());
        for value in [
            Value::Undefined,
            Value::Null,
            Value::Bool(true),
            n(f64::INFINITY),
            Value::primitive(super::super::primitives::Primitive::new(7, u64::MAX).unwrap()),
        ] {
            let before = registry.storage_bytes();
            let key = n(-0.0);
            assert_eq!(
                scalar_array_store(&[&array, &key, &value])
                    .unwrap()
                    .commit(),
                value
            );
            assert!(registry.storage_bytes() <= before);
            assert_eq!(
                registry.operation(3, &[&array, &n(0.0)], 0).unwrap(),
                Value::Bool(true)
            );
        }
    }
}
