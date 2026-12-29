// SilicTS whole-program proof that a package needs no cycle collector.
// Project license not selected. Host only: the MCU links its outcome.
//
// The proof is one points-to graph of the verified package. A node is an
// allocation site and an edge is a reference that an object of that site can
// hold, in the sense of the collector's own `Node::visit`. Frames, timers,
// reactions, widgets and bindings own values but no value can name them, so
// they are roots and never part of a cycle.
//
// Consider the last reference that completed a cycle of live objects. All the
// other references existed, so the object receiving it was already owned by
// the heap. A constructor input, a capture or an initial value goes into an
// object that nothing owns yet, so only a later store can complete a cycle.
// Its site and target then lie in one component of the graph. A literal also
// stores fields one by one before its object can be named elsewhere.
//
// A site that runs at most once in a mount creates one object. A cycle
// through it is garbage at most once and stays until reset, disposal or panic
// releases every managed value. So does everything that the cycle still owns,
// inside or outside its component. The proof holds if every cycle that a
// store can complete passes such an object, and all that these cycles own has
// a small fixed size. Text and other leaves are nodes only for this purpose.
//
// Anything without an explicit rule refuses the proof.
use super::gc::Omission;
use super::native::Import;
use super::typed::Rep;
use super::{arguments, can_throw, struct_inputs, successors, writes, Function, Package, State, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};

type Var = usize;
type Node = usize;
type Result<T> = std::result::Result<T, String>;
/// Holds no object and at most `TINY_TEXT` bytes.
const NONE: Var = 0;
/// Holds text or another leaf of at most 64 KiB.
const TEXT: Var = 1;
/// Holds a leaf without a useful size limit, or a native resource.
const BYTES: Var = 2;
/// Holds a bigint or a literal of at most `SMALL_TEXT` bytes.
const SHORT: Var = 3;
/// Every value thrown or used as a rejection reason anywhere. The variables
/// before it are constant.
const THROWN: Var = 4;
/// The first nodes are the built-in methods and the leaves.
const SHARED: usize = 4;
/// The largest bigint. Every reference to a longer literal counts as text,
/// because the storage limit charges each of them.
const SMALL_TEXT: usize = super::bigint::MAX_BYTES;
/// The name and the value of every field and entry can have this length.
const TINY_TEXT: usize = 64;
/// What the storage limit charges for one field or entry at most.
const SLOT: Kept = Kept { objects: 0, texts: 0, bytes: 3 * crate::values::VALUE_BYTES + 2 * TINY_TEXT };
const MAX_NODES: usize = 1 << 14;
const MAX_VARS: usize = 1 << 20;
/// What the cycles made once can keep besides the objects of single sites: a
/// sixteenth of the smallest object limit and of the byte limit.
const OBJECTS: usize = super::async_state::MAX_ASYNC / 16;
const TEXTS: usize = super::MAX_STRING_STORAGE_BYTES / super::MAX_STRING_BYTES / 16;
/// The bytes of their fields and entries, with the short literals in them.
const SLOT_BYTES: usize = super::MAX_STRING_STORAGE_BYTES / 16;
/// A mount creates one object of each single site. All of them share a quarter
/// of the object limit.
const SINGLES: usize = crate::values::MAX_CONTAINERS / 4;
/// Callbacks, captured variables and promises have a smaller limit each. The
/// same share applies to it.
const ASYNC_SINGLES: usize = super::async_state::MAX_ASYNC / 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Object,
    Array,
    Table,
    Iterator,
    Cell,
    Closure(usize),
    Resolver,
    /// A built-in iterator or generator method. It owns nothing.
    Method,
    Promise,
    Generator(usize),
    Error,
    /// A fresh acyclic tree of objects and arrays, such as parsed JSON.
    Tree,
    Text,
    Short,
    Bytes,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Place {
    /// A named data property. An unnamed one is an element or a computed key.
    Field,
    Getter,
    Setter,
    Prototype,
    Class,
    Private,
    Brand,
    Key,
    Value,
    Source,
    Content,
    Capture,
    Settled,
    Frame,
}
/// The name is an interned key plus one, a capture index plus one, a brand
/// node plus one, or zero for any.
type Slot = (Place, usize);
const ANY: usize = 0;
const ITEM: Slot = (Place::Field, ANY);
const SETTLED: Slot = (Place::Settled, ANY);

/// One such slot can stand for any number of elements or computed keys.
fn unnamed((place, name): Slot) -> bool {
    name == ANY && matches!(place, Place::Field | Place::Getter | Place::Setter | Place::Key | Place::Value)
}

#[derive(Clone, Debug, Default)]
struct Set(Vec<u64>);
impl Set {
    fn of(node: Node) -> Self {
        let mut set = Self::default();
        set.insert(node);
        set
    }
    fn insert(&mut self, node: Node) -> bool {
        if self.0.len() <= node / 64 {
            self.0.resize(node / 64 + 1, 0);
        }
        let word = &mut self.0[node / 64];
        let fresh = *word & 1 << (node % 64) == 0;
        *word |= 1 << (node % 64);
        fresh
    }
    fn merge(&mut self, other: &Self) -> bool {
        if self.0.len() < other.0.len() {
            self.0.resize(other.0.len(), 0);
        }
        let mut changed = false;
        for (word, more) in self.0.iter_mut().zip(&other.0) {
            changed |= *more & !*word != 0;
            *word |= more;
        }
        changed
    }
    fn iter(&self) -> impl Iterator<Item = Node> + '_ {
        self.0.iter().enumerate().flat_map(|(i, word)| {
            let mut rest = *word;
            std::iter::from_fn(move || {
                let bit = (rest != 0).then(|| rest.trailing_zeros() as usize)?;
                rest &= rest - 1;
                Some(i * 64 + bit)
            })
        })
    }
}

/// One instruction can allocate several objects.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Part {
    Result,
    Rest,
    Promise,
    Generator(usize),
    Resolver,
    Completion,
    Iterator,
    Items,
    Record,
    Error,
}
type Site = (usize, usize, Part);

#[derive(Clone, Copy, Debug)]
enum Name {
    Slot(usize),
    /// The register that holds the key. Only a constant gives a name.
    Var(Var),
}

#[derive(Clone, Copy, Debug)]
enum Callee {
    Function(usize),
    Value(Var),
}

#[derive(Clone, Debug)]
struct Call {
    to: Var,
    callee: Callee,
    receiver: Var,
    arguments: Vec<Var>,
    spread: Option<Var>,
    /// One execution of the site can start any number of invocations.
    repeated: bool,
}

/// `fresh` marks a reference put into an object nothing else owns yet.
#[derive(Clone, Debug)]
enum Effect {
    New { to: Var, kind: Kind },
    Copy { to: Var, from: Var },
    Load { to: Var, owner: Var, place: Place, name: Name },
    /// A captured value of those closures that belong to one function.
    Capture { to: Var, closure: Var, function: usize, index: usize },
    Store { owner: Var, place: Place, name: Name, value: Var, fresh: bool },
    /// Give an array any length, or an iterator any number of keys.
    Resize { owner: Var },
    /// Add any number of elements to a sequence that nothing owns yet.
    Fill { to: Var, from: Var },
    /// Copy all fields, or all elements, of one object into another.
    Merge { to: Var, from: Var, fresh: bool },
    Concat { to: Var, from: Var },
    /// A property read that can also produce a built-in iterator method.
    Method { to: Var, owner: Var, name: Name },
    PrivateLoad { to: Var, owner: Var, brand: Var },
    PrivateStore { owner: Var, brand: Var, value: Var },
    Iterator { to: Var, from: Var },
    Step { to: Var, iterator: Var, entries: bool, record: bool },
    Call(Call),
    Await { to: Var, from: Var },
    Promise { to: Var, executor: Var },
    Settle { to: Var, value: Var, reject: bool },
    React { to: Var, kind: usize, source: Var, first: Var, second: Var },
    Resume { to: Var, generator: Var, value: Var, record: bool },
    NativePromise { to: Var },
    Frame { value: Var },
}

#[derive(Default)]
struct Body {
    effects: Vec<(usize, Effect)>,
    repeats: Vec<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Entry {
    /// The host starts the function at any time, or an operation repeats it.
    Repeated,
    Startup,
    Site(usize, usize),
}

struct Store {
    owner: Node,
    value: Set,
    at: (usize, usize),
}

/// What dead cycles can keep: objects of repeated sites, texts, and the bytes
/// of fields and entries.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Kept {
    pub objects: usize,
    pub texts: usize,
    pub bytes: usize,
}
impl Kept {
    fn plus(self, other: Self) -> Self {
        Self { objects: self.objects.saturating_add(other.objects), texts: self.texts.saturating_add(other.texts), bytes: self.bytes.saturating_add(other.bytes) }
    }
    fn max(self, other: Self) -> Self {
        Self { objects: self.objects.max(other.objects), texts: self.texts.max(other.texts), bytes: self.bytes.max(other.bytes) }
    }
    fn times(self, count: usize) -> Self {
        Self { objects: self.objects.saturating_mul(count), texts: self.texts.saturating_mul(count), bytes: self.bytes.saturating_mul(count) }
    }
}

#[derive(Debug, Default)]
pub(super) struct Report {
    /// Why the program keeps the collector. Empty for a complete proof.
    pub reasons: Vec<String>,
    /// The registry can own a settled promise that nothing else owns.
    pub promises: bool,
    pub sites: usize,
    pub single: usize,
    /// What the cycles made once can keep until the mount ends.
    pub kept: Kept,
}

struct Proof<'a> {
    package: &'a Package,
    sets: Vec<Set>,
    nodes: Vec<(Site, Kind)>,
    sites: HashMap<Site, Node>,
    slots: HashMap<(Node, Slot), Var>,
    fields: Vec<Vec<(Slot, Var)>>,
    names: HashMap<String, usize>,
    keys: HashMap<Var, usize>,
    bodies: Vec<Option<Body>>,
    reached: Vec<bool>,
    queue: Vec<usize>,
    parameters: Vec<Vec<Var>>,
    returns: Vec<Var>,
    yields: Vec<Var>,
    sent: Vec<Var>,
    raw: Vec<bool>,
    frames: Vec<Vec<Node>>,
    entries: Vec<BTreeSet<Entry>>,
    /// The functions that run at most once in a mount.
    single: Vec<bool>,
    states: Vec<Var>,
    symbols: BTreeSet<usize>,
    many: BTreeSet<(usize, usize)>,
    /// The instructions that add one element or computed key to an object.
    entries_at: HashMap<Node, BTreeSet<(usize, usize, usize)>>,
    /// Objects with any other number of elements or computed keys.
    open: BTreeSet<Node>,
    method: Node,
    at: (usize, usize),
    effect: usize,
    changed: bool,
    stores: Option<Vec<Store>>,
}

/// The leaf for a literal, by the bytes that each reference to it costs.
fn literal(value: &Value) -> Var {
    match value.string_bytes() {
        0..=TINY_TEXT => NONE,
        bytes if bytes <= SMALL_TEXT => SHORT,
        _ => TEXT,
    }
}

fn leaf_constant(value: &Value) -> bool {
    match value {
        Value::Null | Value::Undefined | Value::Bool(_) | Value::Number(_) | Value::Primitive(..)
        | Value::String(_) | Value::BigInt(_) | Value::Symbol(_) | Value::RecordLayout(_)
        | Value::JsonSchema(_) | Value::RegExpProgram(_) => true,
        _ => false,
    }
}

impl Package {
    /// The outcome for build tools and people, as JSON.
    pub fn describe_collector(&self) -> String {
        let report = self.collector_report();
        let mut output = format!(
            "{{\"omitted\":{},\"promises\":{},\"sites\":{},\"single\":{},\"kept\":{{\"objects\":{},\"texts\":{}}}",
            report.reasons.is_empty(), report.promises, report.sites, report.single,
            report.kept.objects, report.kept.texts);
        output.push_str(",\"reasons\":[");
        for (index, reason) in report.reasons.iter().enumerate() {
            if index != 0 { output.push(','); }
            super::json_string(&mut output, reason);
        }
        output.push_str("]}");
        output
    }

    pub(super) fn collector_omission(&self) -> Omission {
        let report = self.collector_report();
        match (report.reasons.is_empty(), report.promises) {
            (false, _) => Omission::Retained,
            (true, false) => Omission::Complete,
            (true, true) => Omission::Promises,
        }
    }

    /// The proof covers the complete verified package or nothing.
    pub(super) fn collector_report(&self) -> Report {
        match Proof::new(self).and_then(Proof::solve) {
            Ok(report) => report,
            Err(reason) => Report { reasons: vec![reason], ..Report::default() },
        }
    }
}

impl<'a> Proof<'a> {
    fn new(package: &'a Package) -> Result<Self> {
        if !matches!(package.identity, super::aot::Identity::Checked(_, true)) {
            return Err("the package was not fully verified".into());
        }
        if package.startup.is_none() {
            return Err("the package has no startup function".into());
        }
        if let Some(id) = package.constants().iter().position(|value| !leaf_constant(value)) {
            return Err(format!("constant {id} has no ownership rule"));
        }
        if package.states.iter().any(|state| !leaf_constant(&state.initial)) {
            return Err("a state has an initial value without an ownership rule".into());
        }
        for import in &*package.native_imports {
            if native_rule(import).is_none() {
                return Err(format!("native import {} has no ownership rule", import.name()));
            }
        }
        let count = package.functions.len();
        let mut proof = Self {
            package,
            sets: vec![Set::default(); THROWN + 1],
            nodes: Vec::new(),
            sites: HashMap::new(),
            slots: HashMap::new(),
            fields: Vec::new(),
            names: HashMap::new(),
            keys: HashMap::new(),
            bodies: (0..count).map(|_| None).collect(),
            reached: vec![false; count],
            queue: Vec::new(),
            parameters: Vec::with_capacity(count),
            returns: Vec::with_capacity(count),
            yields: Vec::with_capacity(count),
            sent: Vec::with_capacity(count),
            raw: vec![false; count],
            frames: vec![Vec::new(); count],
            entries: vec![BTreeSet::new(); count],
            single: Vec::new(),
            states: Vec::new(),
            symbols: BTreeSet::new(),
            many: BTreeSet::new(),
            entries_at: HashMap::new(),
            open: BTreeSet::new(),
            method: 0,
            at: (usize::MAX, 0),
            effect: 0,
            changed: false,
            stores: None,
        };
        proof.method = proof.node((usize::MAX, 0, Part::Result), Kind::Method);
        for (var, kind) in [(TEXT, Kind::Text), (BYTES, Kind::Bytes), (SHORT, Kind::Short)] {
            let node = proof.node((usize::MAX, var, Part::Result), kind);
            proof.sets[var] = Set::of(node);
        }
        // The runtime throws errors with a message.
        proof.sets[THROWN] = proof.sets[TEXT].clone();
        for function in &package.functions {
            if function.fixed.is_some() || function.code.is_empty()
                || function.code.len() != function.instruction_count
                || function.handler_at.len() != function.code.len()
                || function.arity > function.registers
                || function.captures + usize::from(function.receives_this) > function.arity
                || function.is_async && function.is_generator
                || function.rest_index.is_some_and(|rest| rest >= function.arity)
                || function.register_reps.as_ref().is_none_or(|reps| reps.len() != function.registers)
            {
                return Err(format!("{} lacks verified metadata", function.name));
            }
            let parameters = (0..function.arity).map(|_| proof.var()).collect::<Result<_>>()?;
            proof.parameters.push(parameters);
            let (returns, yields, sent) = (proof.var()?, proof.var()?, proof.var()?);
            proof.returns.push(returns);
            proof.yields.push(yields);
            proof.sent.push(sent);
        }
        for State { initial, .. } in &package.states {
            let state = proof.var()?;
            proof.sets[state] = proof.sets[literal(initial)].clone();
            proof.states.push(state);
        }
        let entries = super::external_entries(
            package.startup, &package.events, &package.bindings,
            package.on_data.as_deref(), package.hardware.as_ref(),
        );
        for (index, function) in entries.enumerate() {
            if function >= count {
                return Err("a host callback names no function".into());
            }
            proof.reach(function);
            proof.entries[function].insert(if index == 0 { Entry::Startup } else { Entry::Repeated });
            // An event can carry text or serial data.
            for parameter in proof.parameters[function].clone() {
                proof.sets[parameter] = proof.sets[TEXT].clone();
            }
        }
        Ok(proof)
    }

    fn var(&mut self) -> Result<Var> {
        if self.sets.len() == MAX_VARS {
            return Err("the program exceeds the proof's variable limit".into());
        }
        self.sets.push(Set::default());
        Ok(self.sets.len() - 1)
    }

    fn node(&mut self, site: Site, kind: Kind) -> Node {
        if let Some(node) = self.sites.get(&site) {
            debug_assert_eq!(self.nodes[*node].1, kind);
            return *node;
        }
        let node = self.nodes.len();
        self.nodes.push((site, kind));
        self.fields.push(Vec::new());
        self.sites.insert(site, node);
        if kind == Kind::Tree {
            let mut items = self.sets[TEXT].clone();
            items.insert(node);
            self.write(node, ITEM, &items, true);
        }
        node
    }

    fn here(&mut self, part: Part, kind: Kind) -> Node {
        self.node((self.at.0, self.at.1, part), kind)
    }

    fn reach(&mut self, function: usize) {
        if !std::mem::replace(&mut self.reached[function], true) {
            self.queue.push(function);
        }
    }

    fn name(&mut self, key: &str) -> usize {
        // An index, a computed key and a long key all use the unnamed slot.
        if key.len() > TINY_TEXT || key.bytes().next().is_none_or(|first| first.is_ascii_digit()) {
            return ANY;
        }
        let next = self.names.len() + 1;
        *self.names.entry(key.into()).or_insert(next)
    }

    fn symbol(&mut self, key: u8) -> usize {
        let name = self.name(&format!("\0{key}"));
        self.symbols.insert(name);
        name
    }

    fn add(&mut self, to: Var, set: &Set) {
        if to >= THROWN && !set.0.is_empty() {
            self.changed |= self.sets[to].merge(set);
        }
    }

    fn write(&mut self, node: Node, slot: Slot, value: &Set, fresh: bool) {
        if unnamed(slot) {
            self.changed |= self.open.insert(node);
        }
        self.link(node, slot, value, fresh);
    }

    fn link(&mut self, node: Node, slot: Slot, value: &Set, fresh: bool) {
        let field = match self.slots.get(&(node, slot)) {
            Some(field) => *field,
            None => {
                self.sets.push(Set::default());
                let field = self.sets.len() - 1;
                self.slots.insert((node, slot), field);
                self.fields[node].push((slot, field));
                field
            }
        };
        self.changed |= self.sets[field].merge(value);
        if let Some(stores) = self.stores.as_mut().filter(|_| !fresh && !value.0.is_empty()) {
            stores.push(Store { owner: node, value: value.clone(), at: self.at });
        }
    }

    fn read(&self, owners: &Set, (place, name): Slot) -> Set {
        let mut result = Set::default();
        let mut seen = owners.clone();
        let mut queue: Vec<_> = owners.iter().collect();
        while let Some(node) = queue.pop() {
            for &((at, key), field) in &self.fields[node] {
                if at == place && (key == ANY || name == ANY || key == name) {
                    result.merge(&self.sets[field]);
                }
                if at == Place::Prototype && matches!(place, Place::Field | Place::Getter | Place::Setter) {
                    queue.extend(self.sets[field].iter().filter(|parent| seen.insert(*parent)));
                }
            }
        }
        result
    }

    /// A store into anything else is a trap.
    fn owners(&self, owner: Var, place: Place) -> Set {
        self.only(&self.sets[owner], |kind| match place {
            Place::Field | Place::Getter | Place::Setter | Place::Prototype | Place::Private =>
                matches!(kind, Kind::Object | Kind::Array | Kind::Tree),
            Place::Key | Place::Value => kind == Kind::Table,
            Place::Content => kind == Kind::Cell,
            _ => true,
        })
    }

    fn slot(&self, place: Place, name: Name) -> Slot {
        (place, match name {
            Name::Slot(name) => name,
            Name::Var(var) => self.keys.get(&var).copied().unwrap_or(ANY),
        })
    }

    fn settle(&mut self, promise: Node, value: &Set, fresh: bool) {
        self.write(promise, SETTLED, value, fresh);
        // Adoption forwards the settlement of the inner promise.
        for inner in value.iter().filter(|inner| self.nodes[*inner].1 == Kind::Promise).collect::<Vec<_>>() {
            let forwarded = self.read(&Set::of(inner), SETTLED);
            self.write(promise, SETTLED, &forwarded, fresh);
        }
    }

    fn call(&mut self, call: &Call) {
        if call.repeated {
            self.many.insert(self.at);
        }
        match call.callee {
            Callee::Function(function) => self.enter(function, None, call),
            Callee::Value(callee) => for node in self.sets[callee].clone().iter() {
                match self.nodes[node].1 {
                    Kind::Closure(function) => self.enter(function, Some(node), call),
                    Kind::Resolver => {
                        let mut value = match call.arguments.first() {
                            Some(value) => self.sets[*value].clone(),
                            None => Set::default(),
                        };
                        if let Some(spread) = call.spread {
                            value.merge(&self.read(&self.sets[spread], ITEM));
                        }
                        for promise in self.read(&Set::of(node), (Place::Capture, ANY)).iter() {
                            self.settle(promise, &value, false);
                        }
                        self.add(THROWN, &value);
                    }
                    Kind::Method => self.method_call(call),
                    _ => {}
                }
            },
        }
    }

    // next, return and throw of a built-in iterator or generator, or
    // [Symbol.iterator]() of any iterable.
    fn method_call(&mut self, call: &Call) {
        let receiver = self.sets[call.receiver].clone();
        self.iterate(call.to, &receiver);
        self.step(call.to, &receiver, true, true);
        let mut value = Set::default();
        for argument in call.arguments.iter().chain(&call.spread) {
            value.merge(&self.sets[*argument]);
            value.merge(&self.read(&self.sets[*argument], ITEM));
        }
        self.resume(call.to, &receiver, &value, true);
    }

    fn iterate(&mut self, to: Var, source: &Set) {
        let iterator = self.here(Part::Iterator, Kind::Iterator);
        self.write(iterator, (Place::Source, ANY), source, true);
        self.add(to, &Set::of(iterator));
        // A cursor is its own iterable.
        let cursors = self.only(source, |kind| matches!(kind, Kind::Iterator | Kind::Generator(_)));
        self.add(to, &cursors);
    }

    fn only(&self, set: &Set, test: impl Fn(Kind) -> bool) -> Set {
        let mut result = Set::default();
        for node in set.iter().filter(|node| test(self.nodes[*node].1)) {
            result.insert(node);
        }
        result
    }

    fn step(&mut self, to: Var, iterators: &Set, entries: bool, record: bool) {
        let mut items = Set::default();
        for source in self.read(iterators, (Place::Source, ANY)).iter() {
            let source = Set::of(source);
            for place in [Place::Field, Place::Key, Place::Value] {
                items.merge(&self.read(&source, (place, ANY)));
            }
        }
        if entries {
            let entry = self.here(Part::Rest, Kind::Array);
            self.write(entry, ITEM, &items, true);
            items.insert(entry);
        }
        if record {
            let result = self.here(Part::Record, Kind::Object);
            self.write(result, ITEM, &items, true);
            self.add(to, &Set::of(result));
        } else {
            self.add(to, &items);
        }
    }

    fn resume(&mut self, to: Var, generators: &Set, value: &Set, record: bool) {
        for node in generators.iter() {
            let Kind::Generator(function) = self.nodes[node].1 else { continue };
            self.add(self.sent[function], value);
            self.add(THROWN, value);
            let mut items = value.clone();
            items.merge(&self.sets[self.yields[function]]);
            if !record || self.raw[function] {
                self.add(to, &items);
            }
            if record {
                items.merge(&self.sets[self.returns[function]]);
                let result = self.here(Part::Record, Kind::Object);
                self.write(result, ITEM, &items, true);
                self.add(to, &Set::of(result));
            }
        }
    }

    fn enter(&mut self, id: usize, closure: Option<Node>, call: &Call) {
        let function = &self.package.functions[id];
        self.reach(id);
        let (caller, pc) = self.at;
        self.entries[id].insert(if call.repeated { Entry::Repeated } else { Entry::Site(caller, pc) });
        let mut next = 0;
        let mut rest = None;
        if let Some(closure) = closure {
            for capture in 0..function.captures {
                let value = self.read(&Set::of(closure), (Place::Capture, capture + 1));
                self.add(self.parameters[id][capture], &value);
            }
            next = function.captures;
            if function.receives_this {
                let receiver = self.sets[call.receiver].clone();
                self.add(self.parameters[id][next], &receiver);
                next += 1;
            }
            if let Some(index) = function.rest_index {
                let node = self.here(Part::Rest, Kind::Array);
                self.add(self.parameters[id][index], &Set::of(node));
                rest = Some((index, node));
            }
        }
        let pass = |proof: &mut Self, index: usize, value: &Set| match rest {
            Some((rest, node)) if index >= rest => proof.write(node, ITEM, value, true),
            _ if index < function.arity => proof.add(proof.parameters[id][index], value),
            _ => {}
        };
        for (index, argument) in call.arguments.iter().enumerate() {
            let value = self.sets[*argument].clone();
            pass(self, next + index, &value);
        }
        if let Some(spread) = call.spread {
            let value = self.read(&self.sets[spread], ITEM);
            for index in next..function.arity {
                pass(self, index, &value);
            }
        }
        if function.is_generator {
            let node = self.here(Part::Generator(id), Kind::Generator(id));
            if !self.frames[id].contains(&node) {
                self.frames[id].push(node);
                self.changed = true;
            }
            self.add(call.to, &Set::of(node));
        } else if function.is_async {
            let promise = self.here(Part::Promise, Kind::Promise);
            let value = self.sets[self.returns[id]].clone();
            self.settle(promise, &value, false);
            self.add(call.to, &Set::of(promise));
        } else {
            let value = self.sets[self.returns[id]].clone();
            self.add(call.to, &value);
        }
    }

    // The value a promise settles with, or the operand itself. A promise that
    // settles with another promise adopts its result, so neither is a promise.
    fn awaited(&self, value: &Set) -> Set {
        let mut result = self.read(value, SETTLED);
        result.merge(value);
        self.only(&result, |kind| kind != Kind::Promise)
    }

    fn react(&mut self, to: Var, kind: usize, source: Var, first: Var, second: Var) {
        let promise = self.here(Part::Completion, Kind::Promise);
        self.add(to, &Set::of(promise));
        if kind <= 1 {
            // A callback receives the settlement and its result settles the
            // completion. A missing callback forwards the settlement.
            let settled = self.awaited(&self.sets[source]);
            let thrown = self.sets[THROWN].clone();
            let output = self.private(promise, 0);
            for (index, (callee, value)) in [(first, &settled), (second, &thrown)].into_iter().enumerate() {
                let input = self.private(promise, index + 1);
                self.add(input, value);
                self.call(&Call {
                    to: output,
                    callee: Callee::Value(callee),
                    receiver: NONE,
                    arguments: if kind == 0 { vec![input] } else { Vec::new() },
                    spread: None,
                    repeated: false,
                });
            }
            let mut value = self.sets[output].clone();
            value.merge(&settled);
            self.settle(promise, &value, false);
            return;
        }
        let items = self.read(&self.sets[source], ITEM);
        let mut values = self.awaited(&items);
        if kind == 3 {
            self.settle(promise, &values, false);
            return;
        }
        // Only the pending group owns the result array while it is filled.
        let array = self.here(Part::Items, Kind::Array);
        if kind == 4 {
            // One record for each input.
            self.many.insert(self.at);
            let thrown = self.sets[THROWN].clone();
            values.merge(&thrown);
            let record = self.here(Part::Record, Kind::Object);
            self.write(record, ITEM, &values, true);
            values = Set::of(record);
        }
        if kind == 5 {
            self.settle(promise, &values, false);
            let thrown = self.sets[THROWN].clone();
            self.write(array, ITEM, &thrown, true);
            let error = self.here(Part::Error, Kind::Error);
            self.write(error, ITEM, &Set::of(array), true);
            self.add(THROWN, &Set::of(error));
        } else {
            self.write(array, ITEM, &values, true);
            self.settle(promise, &Set::of(array), false);
        }
    }

    // A variable of the proof itself, which no program value can read.
    fn private(&mut self, node: Node, index: usize) -> Var {
        let key = (node, (Place::Frame, index + 1));
        if let Some(var) = self.slots.get(&key) {
            return *var;
        }
        self.sets.push(Set::default());
        self.slots.insert(key, self.sets.len() - 1);
        self.sets.len() - 1
    }

    fn run(&mut self, effect: &Effect) {
        match *effect {
            Effect::New { to, kind } => {
                let node = self.here(Part::Result, kind);
                self.add(to, &Set::of(node));
            }
            Effect::Copy { to, from } => {
                let value = self.sets[from].clone();
                self.add(to, &value);
            }
            Effect::Load { to, owner, place, name } => {
                let mut value = self.read(&self.sets[owner], self.slot(place, name));
                if place == Place::Field {
                    // A part of a leaf, such as the backing of a view.
                    value.merge(&self.only(&self.sets[owner], |kind| matches!(kind, Kind::Text | Kind::Short | Kind::Bytes)));
                }
                self.add(to, &value);
            }
            Effect::Capture { to, closure, function, index } => {
                let closures = self.only(&self.sets[closure], |kind| kind == Kind::Closure(function));
                let value = self.read(&closures, (Place::Capture, index + 1));
                self.add(to, &value);
            }
            Effect::Store { owner, place, name, value, fresh } => {
                let slot = self.slot(place, name);
                let value = self.sets[value].clone();
                for node in self.owners(owner, place).iter() {
                    if unnamed(slot) {
                        let entry = (self.at.0, self.at.1, self.effect);
                        self.changed |= self.entries_at.entry(node).or_default().insert(entry);
                        // An object also owns the text of a computed key.
                        if let (Name::Var(key), Kind::Object) = (name, self.nodes[node].1) {
                            let key = self.only(&self.sets[key], |kind| matches!(kind, Kind::Text | Kind::Short));
                            self.link(node, (Place::Key, ANY), &key, true);
                        }
                    }
                    self.link(node, slot, &value, fresh);
                }
            }
            // The store of an ordinary property, such as list.length = 60000 or
            // list[60000] = 1, fills an array up to that place.
            Effect::Resize { owner } => {
                for node in self.only(&self.sets[owner], |kind| matches!(kind, Kind::Array | Kind::Iterator)).iter() {
                    self.changed |= self.open.insert(node);
                }
            }
            Effect::Fill { to, from } => {
                let value = self.sets[from].clone();
                for node in self.sets[to].clone().iter() {
                    self.write(node, ITEM, &value, true);
                }
            }
            Effect::Merge { to, from, fresh } => {
                // The source can have any number of elements. A text brings
                // its indices, and no node stands for a short text.
                for node in self.owners(to, Place::Field).iter() {
                    self.changed |= self.open.insert(node);
                }
                for source in self.sets[from].clone().iter() {
                    for (slot, field) in self.fields[source].clone() {
                        if slot.0 != Place::Field { continue; }
                        let value = self.sets[field].clone();
                        for node in self.owners(to, slot.0).iter() {
                            self.write(node, slot, &value, fresh);
                        }
                    }
                }
            }
            Effect::Concat { to, from } => {
                for node in self.sets[to].clone().iter() {
                    self.changed |= self.open.insert(node);
                }
                for source in self.sets[from].clone().iter() {
                    let mut value = Set::default();
                    if matches!(self.nodes[source].1, Kind::Array | Kind::Tree) {
                        value = self.read(&Set::of(source), ITEM);
                    }
                    if self.nodes[source].1 != Kind::Array {
                        value.insert(source);
                    }
                    for node in self.sets[to].clone().iter() {
                        self.write(node, ITEM, &value, true);
                    }
                }
            }
            Effect::Method { to, owner, name } => {
                let name = self.slot(Place::Field, name).1;
                let cursor = self.sets[owner].iter()
                    .any(|node| matches!(self.nodes[node].1, Kind::Iterator | Kind::Generator(_)));
                if cursor || self.symbols.contains(&name) || name == ANY && !self.symbols.is_empty() {
                    self.add(to, &Set::of(self.method));
                }
            }
            Effect::PrivateLoad { to, owner, brand } => {
                for brand in self.sets[brand].clone().iter() {
                    let value = self.read(&self.sets[owner], (Place::Private, brand + 1));
                    self.add(to, &value);
                }
            }
            Effect::PrivateStore { owner, brand, value } => {
                let value = self.sets[value].clone();
                for node in self.owners(owner, Place::Private).iter() {
                    for brand in self.sets[brand].clone().iter() {
                        self.write(node, (Place::Private, brand + 1), &value, false);
                        self.write(node, (Place::Brand, ANY), &Set::of(brand), false);
                    }
                }
            }
            Effect::Iterator { to, from } => {
                let source = self.sets[from].clone();
                self.iterate(to, &source);
            }
            Effect::Step { to, iterator, entries, record } => {
                let iterators = self.sets[iterator].clone();
                self.step(to, &iterators, entries, record);
            }
            Effect::Call(ref call) => self.call(call),
            Effect::Await { to, from } => {
                let value = self.awaited(&self.sets[from]);
                self.add(to, &value);
            }
            Effect::Promise { to, executor } => {
                let promise = self.here(Part::Completion, Kind::Promise);
                self.add(to, &Set::of(promise));
                let resolver = self.here(Part::Resolver, Kind::Resolver);
                self.write(resolver, (Place::Capture, 1), &Set::of(promise), true);
                let input = self.private(resolver, 0);
                self.add(input, &Set::of(resolver));
                self.call(&Call {
                    to: NONE,
                    callee: Callee::Value(executor),
                    receiver: NONE,
                    arguments: vec![input; 2],
                    spread: None,
                    repeated: false,
                });
            }
            Effect::Settle { to, value, reject } => {
                let value = self.sets[value].clone();
                let promise = self.here(Part::Promise, Kind::Promise);
                self.write(promise, SETTLED, &value, true);
                self.add(to, &Set::of(promise));
                if reject {
                    self.add(THROWN, &value);
                } else {
                    // Promise.resolve keeps the identity of a promise.
                    self.add(to, &value);
                }
            }
            Effect::React { to, kind, source, first, second } => self.react(to, kind, source, first, second),
            Effect::Resume { to, generator, value, record } => {
                let generators = self.sets[generator].clone();
                let value = self.sets[value].clone();
                self.resume(to, &generators, &value, record);
            }
            Effect::NativePromise { to } => {
                let mut value = self.sets[BYTES].clone();
                value.insert(self.here(Part::Items, Kind::Tree));
                let promise = self.here(Part::Promise, Kind::Promise);
                self.settle(promise, &value, false);
                self.add(to, &Set::of(promise));
            }
            // A suspended generator owns its registers.
            Effect::Frame { value } => {
                let value = self.sets[value].clone();
                for node in self.frames[self.at.0].clone() {
                    self.write(node, (Place::Frame, ANY), &value, false);
                }
            }
        }
    }

    fn round(&mut self) {
        for function in 0..self.bodies.len() {
            let Some(body) = self.bodies[function].take() else { continue };
            for (index, (pc, effect)) in body.effects.iter().enumerate() {
                (self.at, self.effect) = ((function, *pc), index);
                self.run(effect);
            }
            self.bodies[function] = Some(body);
        }
    }

    /// Propagates every reference until nothing changes.
    fn settled(mut self) -> Result<Self> {
        loop {
            self.changed = false;
            while let Some(function) = self.queue.pop() {
                let body = self.build(function)?;
                self.bodies[function] = Some(body);
                self.changed = true;
            }
            self.round();
            if self.nodes.len() > MAX_NODES || self.sets.len() > MAX_VARS {
                return Err("the program exceeds the proof's size limit".into());
            }
            if !self.changed && self.queue.is_empty() {
                return Ok(self);
            }
        }
    }

    fn solve(mut self) -> Result<Report> {
        self = self.settled()?;
        self.stores = Some(Vec::new());
        self.round();
        debug_assert!(!self.changed);
        // A rejection stores its reason. Any promise can be rejected.
        let thrown = self.sets[THROWN].clone();
        for node in 0..self.nodes.len() {
            if self.nodes[node].1 == Kind::Promise {
                self.at = (self.nodes[node].0.0, self.nodes[node].0.1);
                self.write(node, SETTLED, &thrown, false);
            }
        }
        self.single = self.single_functions();
        let single: Vec<_> = (0..self.nodes.len()).map(|node| self.single_site(node)).collect();
        let graph: Vec<Vec<Node>> = self.fields.iter().map(|fields| {
            let mut targets = Set::default();
            for (_, field) in fields {
                targets.merge(&self.sets[*field]);
            }
            targets.iter().collect()
        }).collect();
        let repeated: Vec<Vec<Node>> = graph.iter().zip(&single).map(|(targets, once)| {
            targets.iter().copied().filter(|target| !once && !single[*target]).collect()
        }).collect();
        let (component, repeated) = (components(&graph), components(&repeated));
        // The first store of each component that can close a cycle, unless the
        // cycle can repeat.
        let mut closing = BTreeMap::new();
        let mut found = BTreeSet::new();
        for store in self.stores.take().unwrap_or_default() {
            for target in store.value.iter().filter(|target| component[*target] == component[store.owner]) {
                let place = (store.at, store.owner, target);
                if !single[store.owner] && repeated[target] == repeated[store.owner] {
                    found.insert((place, None));
                    closing.insert(component[target], None);
                } else if let Some(first) = closing.entry(component[target]).or_insert(Some(place)) {
                    *first = place.min(*first);
                }
            }
        }
        let kept = self.kept(&single, &repeated);
        let mut owned = Set::default();
        for (cycle, place) in closing {
            let Some(place) = place else { continue };
            let mut reached = Set::default();
            let mut queue: Vec<_> = (0..graph.len()).filter(|node| component[*node] == cycle).collect();
            while let Some(node) = queue.pop() {
                if reached.insert(node) { queue.extend(&graph[node]); }
            }
            // Name the object itself rather than one of its owners.
            let unlimited = reached.iter().filter(|node| kept[*node].is_none())
                .min_by_key(|node| (self.shallow(*node).is_some(), single[*node], *node));
            found.extend(unlimited.map(|node| (place, Some(node))));
            owned.merge(&reached);
        }
        let mut reasons: Vec<_> = found.into_iter().map(|((at, owner, target), unlimited)| {
            let cycle = match unlimited {
                None => "a repeated cycle".into(),
                Some(node) => format!("a cycle that keeps {}, whose contents have no size limit", self.describe(node)),
            };
            format!("{} can store {} in {} in {cycle}", self.place(at), self.describe(target), self.describe(owner))
        }).collect();
        reasons.dedup();
        let mut total = Kept::default();
        if reasons.is_empty() {
            for node in owned.iter().filter(|node| single[*node]) {
                total = total.plus(kept[node].unwrap_or_default());
            }
            if total.objects > OBJECTS || total.texts > TEXTS {
                reasons.push(format!(
                    "cycles made once can keep {} objects from repeated sites and {} texts, more than {OBJECTS} and {TEXTS}",
                    total.objects, total.texts));
            }
            let singles = owned.iter().filter(|node| *node >= SHARED && single[*node]).count();
            if singles > SINGLES || total.bytes > SLOT_BYTES {
                reasons.push(format!(
                    "cycles made once can keep {singles} objects of single sites and {} bytes of fields and entries, more than {SINGLES} and {SLOT_BYTES}",
                    total.bytes));
            }
            let count = |wanted: fn(Kind) -> bool| owned.iter()
                .filter(|node| *node >= SHARED && single[*node] && wanted(self.nodes[*node].1)).count();
            let calls = count(|kind| matches!(kind, Kind::Closure(_) | Kind::Resolver));
            let (cells, promises) = (count(|kind| kind == Kind::Cell), count(|kind| kind == Kind::Promise));
            if calls.max(cells).max(promises) > ASYNC_SINGLES {
                reasons.push(format!(
                    "cycles made once can keep {calls} callbacks, {cells} captured variables and {promises} promises of single sites, more than {ASYNC_SINGLES} of one kind"));
            }
        }
        Ok(Report {
            // An asynchronous startup leaves one completion at most.
            promises: self.nodes.iter().any(|(_, kind)| *kind == Kind::Promise)
                || (0..self.reached.len()).any(|id| self.reached[id]
                    && self.package.functions[id].is_async && Some(id) != self.package.startup),
            sites: self.nodes.len() - SHARED,
            single: single.iter().filter(|single| **single).count() - SHARED,
            kept: total,
            reasons,
        })
    }

    /// What one object of a site can keep directly, unless it has no fixed
    /// size. An object of another site counts as one, whatever it owns.
    fn shallow(&self, node: Node) -> Option<Kept> {
        self.size(node, |target| (self.nodes[target].1 != Kind::Bytes).then(Kept::default))
    }

    fn size(&self, node: Node, of: impl Fn(Node) -> Option<Kept>) -> Option<Kept> {
        let ((function, pc, _), kind) = self.nodes[node];
        // An instruction that runs once adds one entry in a mount. The
        // allocation itself adds its own entries to every object.
        let entries = self.entries_at.get(&node).map_or(Some(0), |entries| {
            entries.iter().all(|entry| (entry.0, entry.1) == (function, pc) || self.once(entry.0, entry.1))
                .then_some(entries.len())
        })?;
        if self.open.contains(&node) {
            return None;
        }
        let (mut total, mut entry) = (Kept::default(), Kept::default());
        for (slot, field) in &self.fields[node] {
            let mut most = Kept::default();
            for target in self.sets[*field].iter() {
                most = most.max(of(target)?);
            }
            most = most.plus(SLOT);
            match slot.0 {
                // An entry of a table holds a key and a value.
                _ if unnamed(*slot) => entry = entry.plus(most),
                // An object has one private value for each brand.
                Place::Brand if most.objects != 0 => return None,
                Place::Frame => {
                    let Kind::Generator(function) = kind else { return None };
                    total = total.plus(most.times(self.package.functions[function].registers));
                }
                _ => total = total.plus(most),
            }
        }
        Some(total.plus(entry.times(entries)))
    }

    /// What an object of each site can keep. An object of a single site does
    /// not count, because the mount creates it only once.
    fn kept(&self, single: &[bool], repeated: &[usize]) -> Vec<Option<Kept>> {
        let mut kept = vec![Some(Kept::default()); self.nodes.len()];
        // Components are numbered from the leaves.
        let mut order: Vec<_> = (0..self.nodes.len()).filter(|node| !single[*node]).collect();
        order.sort_by_key(|node| repeated[*node]);
        for node in order.into_iter().chain((0..self.nodes.len()).filter(|node| single[*node])) {
            let size = self.size(node, |target| match self.nodes[target].1 {
                Kind::Text => Some(Kept { texts: 1, ..Kept::default() }),
                Kind::Short => Some(Kept { bytes: SMALL_TEXT, ..Kept::default() }),
                Kind::Bytes => None,
                _ if single[target] => Some(Kept::default()),
                _ if repeated[target] == repeated[node] => None,
                _ => kept[target],
            });
            kept[node] = size.map(|size| size.plus(Kept { objects: usize::from(!single[node]), ..Kept::default() }));
        }
        kept
    }

    fn place(&self, (function, pc): (usize, usize)) -> String {
        match self.package.functions.get(function) {
            Some(target) => match target.code.get(pc) {
                Some(op) if op.opcode == 55 || op.opcode == 59 =>
                    format!("{}@{pc} (opcode {}.{})", target.name, op.opcode, op.b),
                Some(op) => format!("{}@{pc} (opcode {})", target.name, op.opcode),
                None => format!("{}@{pc}", target.name),
            },
            None => "<host>".into(),
        }
    }

    fn describe(&self, node: Node) -> String {
        let ((function, pc, _), kind) = self.nodes[node];
        let kind = match kind {
            Kind::Object => "an object",
            Kind::Array => "an array",
            Kind::Table => "a map or set",
            Kind::Iterator => "an iterator",
            Kind::Cell => "a variable cell",
            Kind::Closure(_) | Kind::Resolver | Kind::Method => "a function",
            Kind::Promise => "a promise",
            Kind::Generator(_) => "a generator",
            Kind::Error => "an error",
            Kind::Tree => "decoded data",
            Kind::Text | Kind::Short | Kind::Bytes => "data",
        };
        format!("{kind} from {}", self.place((function, pc)))
    }

    // Startup runs once in a mount. A function runs once if the only way to
    // start it is one instruction outside every loop of such a function.
    fn single_functions(&self) -> Vec<bool> {
        let mut single = vec![false; self.entries.len()];
        loop {
            let mut changed = false;
            for (id, entries) in self.entries.iter().enumerate() {
                if single[id] || entries.len() != 1 { continue; }
                let once = match entries.first() {
                    Some(Entry::Startup) => true,
                    Some(Entry::Site(caller, pc)) => single[*caller] && !self.repeats(*caller, *pc),
                    _ => false,
                };
                changed |= once;
                single[id] = once;
            }
            if !changed { return single; }
        }
    }

    fn repeats(&self, function: usize, pc: usize) -> bool {
        self.bodies[function].as_ref().is_none_or(|body| body.repeats.get(pc).copied().unwrap_or(true))
    }

    fn once(&self, function: usize, pc: usize) -> bool {
        self.single[function] && !self.repeats(function, pc) && !self.many.contains(&(function, pc))
    }

    // A tree is many objects. The shared nodes own nothing.
    fn single_site(&self, node: Node) -> bool {
        let ((function, pc, _), kind) = self.nodes[node];
        node < SHARED || kind != Kind::Tree && self.once(function, pc)
    }

    fn build(&mut self, id: usize) -> Result<Body> {
        Builder::new(self, id)?.finish()
    }
}

#[derive(Clone, Copy)]
enum Native {
    /// Scalars, bytes, text and handles. No argument is retained.
    Leaf,
    /// A fresh tree of plain data.
    Tree,
    /// A promise for a leaf or a tree. Callbacks cannot reach a provider.
    Promise,
    /// The widget event table is a root that starts the closure repeatedly.
    Event,
}

// Match resolved variants. Import::eq compares names, and an external
// library may use the name of a builtin operation.
fn native_rule(import: &Import) -> Option<Native> {
    Some(match import {
        Import::GpioRead | Import::GpioWrite | Import::GpioRemoveInterrupt | Import::GpioSetMode
        | Import::GpioGetMode | Import::Peripheral(_) | Import::Io(_) | Import::DisplayBrightness
        | Import::AudioIsSimulated | Import::SchedulerYield
        | Import::ClockMicroseconds | Import::WatchdogStart | Import::WatchdogFeed
        | Import::WatchdogStop | Import::ResourceReadOwned => Native::Leaf,
        #[cfg(feature = "native-widgets")]
        Import::Video(_) => Native::Leaf,
        #[cfg(feature = "canvas2d")]
        Import::Canvas(_) => Native::Leaf,
        Import::SsrSnapshot | Import::ResourceInfo => Native::Tree,
        Import::Async(_) => Native::Promise,
        #[cfg(feature = "native-widgets")]
        Import::UiBindEvent => Native::Event,
        _ => return None,
    })
}

/// How a block is entered: the last instruction of a predecessor, and
/// whether it raised instead of completing.
type Edge = (usize, bool);

#[derive(Default)]
struct Exit {
    values: HashMap<usize, Var>,
    /// Registers written by the last instruction, with the value a raised
    /// exception leaves in them.
    before: Vec<(usize, Option<Var>)>,
}

struct Builder<'p, 'a> {
    proof: &'p mut Proof<'a>,
    id: usize,
    function: &'a Function,
    starts: Vec<usize>,
    preds: Vec<Vec<Edge>>,
    exits: Vec<Option<Exit>>,
    memo: HashMap<(usize, usize), Var>,
    joins: Vec<(Var, usize, usize)>,
    current: HashMap<usize, Var>,
    block: usize,
    pc: usize,
    effects: Vec<(usize, Effect)>,
    owned: Vec<Var>,
    repeats: Vec<bool>,
    order: Vec<usize>,
}

impl<'p, 'a> Builder<'p, 'a> {
    fn new(proof: &'p mut Proof<'a>, id: usize) -> Result<Self> {
        let function = &proof.package.functions[id];
        let code = &function.code;
        let count = code.len();
        // A block ends before any join and after any choice, including the
        // choice between completing and raising into a handler.
        let mut leader = vec![false; count + 1];
        leader[0] = true;
        for pc in 0..count {
            let edges = successors(function, pc);
            if matches!(code[pc].opcode, 14 | 15 | 16 | 27 | 66) || edges[1].is_some() {
                leader[pc + 1] = true;
                for target in edges.into_iter().flatten() {
                    *leader.get_mut(target).ok_or("invalid jump target")? = true;
                }
            }
        }
        let starts: Vec<_> = (0..count).filter(|pc| leader[*pc]).chain([count]).collect();
        let blocks = starts.len() - 1;
        let mut nexts = vec![Vec::new(); blocks];
        for (block, next) in nexts.iter_mut().enumerate() {
            let pc = starts[block + 1] - 1;
            for (edge, target) in successors(function, pc).into_iter().enumerate() {
                let Some(target) = target else { continue };
                let Ok(target) = starts[..blocks].binary_search(&target) else {
                    return Err(format!("{} can fall off its end", function.name));
                };
                next.push((target, code[pc].opcode == 27 || edge == 1 && can_throw(&code[pc])));
            }
        }
        // Reverse postorder visits a unique predecessor before its block.
        let mut order = Vec::new();
        let mut seen = vec![false; blocks];
        let mut stack = vec![(0, 0)];
        seen[0] = true;
        while let Some((block, edge)) = stack.last_mut() {
            if let Some((target, _)) = nexts[*block].get(*edge).copied() {
                *edge += 1;
                if !std::mem::replace(&mut seen[target], true) {
                    stack.push((target, 0));
                }
            } else {
                order.push(*block);
                stack.pop();
            }
        }
        order.reverse();
        let mut preds = vec![Vec::new(); blocks];
        for block in &order {
            for (target, raised) in &nexts[*block] {
                if !preds[*target].contains(&(*block, *raised)) {
                    preds[*target].push((*block, *raised));
                }
            }
        }
        let graph: Vec<Vec<usize>> = nexts.iter()
            .map(|next| next.iter().map(|(target, _)| *target).collect()).collect();
        let component = components(&graph);
        let mut size = vec![0usize; blocks];
        for id in &component { size[*id] += 1; }
        let mut repeats = vec![false; count];
        for block in 0..blocks {
            if size[component[block]] > 1 || graph[block].contains(&block) {
                repeats[starts[block]..starts[block + 1]].fill(true);
            }
        }
        Ok(Self {
            proof, id, function, starts, preds, repeats, order,
            exits: (0..blocks).map(|_| None).collect(),
            memo: HashMap::new(),
            joins: Vec::new(),
            current: HashMap::new(),
            block: 0,
            pc: 0,
            effects: Vec::new(),
            owned: Vec::new(),
        })
    }

    fn managed(&self, register: usize) -> bool {
        self.function.register_reps.as_ref().is_some_and(|reps| reps[register].managed())
    }

    /// A leaf that any register can hold. A managed register needs `size`.
    fn constant(&self, register: usize, size: Var) -> Var {
        match self.function.register_reps.as_ref().map(|reps| reps[register]) {
            Some(Rep::String) => TEXT,
            Some(rep) if !rep.managed() => NONE,
            _ => size,
        }
    }

    fn initial(&self, register: usize) -> Var {
        self.proof.parameters[self.id].get(register).copied()
            .filter(|_| self.managed(register)).unwrap_or(self.constant(register, NONE))
    }

    /// The value a predecessor leaves, unless it only passed it through.
    fn leaves(&self, (block, raised): Edge, register: usize) -> Result<Option<Var>> {
        if raised {
            let pc = self.starts[block + 1] - 1;
            let handler = self.function.exception_handler(pc).ok_or("missing exception handler")?;
            if handler.register == register {
                return Ok(Some(THROWN));
            }
        }
        let exit = self.exits[block].as_ref().ok_or("unordered control flow")?;
        if raised {
            if let Some((_, before)) = exit.before.iter().find(|(written, _)| *written == register) {
                return Ok(*before);
            }
        }
        Ok(exit.values.get(&register).copied())
    }

    fn arrives(&mut self, mut block: usize, register: usize) -> Result<Var> {
        let mut path = Vec::new();
        let value = loop {
            if let Some(value) = self.memo.get(&(block, register)) {
                break *value;
            }
            path.push(block);
            match (block, &self.preds[block][..]) {
                (0, []) => break self.initial(register),
                (1.., [edge]) => {
                    let edge = *edge;
                    if let Some(value) = self.leaves(edge, register)? {
                        break value;
                    }
                    block = edge.0;
                }
                _ => {
                    let value = self.proof.var()?;
                    self.joins.push((value, block, register));
                    break value;
                }
            }
        };
        for block in path {
            self.memo.insert((block, register), value);
        }
        Ok(value)
    }

    fn get(&mut self, register: usize) -> Result<Var> {
        if let Some(value) = self.current.get(&register) {
            return Ok(*value);
        }
        let value = self.arrives(self.block, register)?;
        self.current.insert(register, value);
        Ok(value)
    }

    fn set(&mut self, register: usize) -> Result<Var> {
        let value = if self.managed(register) { self.proof.var()? } else { self.constant(register, NONE) };
        self.current.insert(register, value);
        if value > THROWN {
            self.owned.push(value);
        }
        Ok(value)
    }

    /// The instruction produces a leaf of at most this size. A number in a
    /// managed register can be a bigint.
    fn leaf(&mut self, register: usize, size: Var) {
        let value = self.constant(register, if size == NONE { SHORT } else { size });
        self.current.insert(register, value);
    }

    fn effect(&mut self, effect: Effect) {
        self.effects.push((self.pc, effect));
    }

    fn store(&mut self, owner: Var, place: Place, name: Name, value: Var, fresh: bool) {
        // Another field or element makes an object larger whatever its value is.
        self.effect(Effect::Store { owner, place, name, value, fresh });
    }

    /// The slot of a field that an instruction names. Its name costs storage
    /// in every object, and the proof counts only a short one.
    fn field(&mut self, key: &str) -> Result<usize> {
        if key.len() > TINY_TEXT {
            return self.refuse(format_args!("a field name of {} bytes", key.len()));
        }
        Ok(self.proof.name(key))
    }

    fn put(&mut self, owner: Var, slot: Slot, value: Var, fresh: bool) {
        self.store(owner, slot.0, Name::Slot(slot.1), value, fresh);
    }

    fn load(&mut self, to: Var, owner: Var, place: Place, name: Name) {
        if to != NONE {
            self.effect(Effect::Load { to, owner, place, name });
        }
    }

    fn copy(&mut self, to: Var, from: Var) {
        if from != NONE && to != NONE {
            self.effect(Effect::Copy { to, from });
        }
    }

    /// The number that an earlier instruction of the block left in a register.
    fn number(&self, mut register: usize) -> Option<f64> {
        for op in self.function.code[self.starts[self.block]..self.pc].iter().rev() {
            if op.opcode == 63 && op.c & 65535 == register { return None; }
            if !writes(op).into_iter().any(|written| written == register) { continue; }
            match op.opcode {
                0 => return self.proof.package.constants().get(op.b)?.number().ok(),
                3 => register = op.b,
                _ => return None,
            }
        }
        None
    }

    fn window(&mut self, window: Option<std::ops::Range<usize>>) -> Result<Vec<Var>> {
        window.ok_or("invalid argument window")?.map(|register| self.get(register)).collect()
    }

    fn refuse<T>(&self, what: std::fmt::Arguments<'_>) -> Result<T> {
        Err(format!("{}@{} uses {what}, which has no ownership rule", self.function.name, self.pc))
    }

    fn finish(mut self) -> Result<Body> {
        let order = std::mem::take(&mut self.order);
        for block in order.iter().copied() {
            self.block = block;
            self.current.clear();
            let end = self.starts[block + 1];
            let mut before = Vec::new();
            for pc in self.starts[block]..end {
                self.pc = pc;
                if pc + 1 == end {
                    let op = &self.function.code[pc];
                    let kind = (op.opcode == 63).then_some(op.c & 65535);
                    before = writes(op).into_iter().chain(kind)
                        .map(|register| (register, self.current.get(&register).copied())).collect();
                }
                self.instruction()?;
            }
            let values = std::mem::take(&mut self.current);
            self.exits[block] = Some(Exit { values, before });
        }
        // Reading an operand can discover another join.
        let mut inputs: Vec<(Var, Vec<Var>)> = Vec::new();
        let mut next = 0;
        while let Some((value, block, register)) = self.joins.get(next).copied() {
            next += 1;
            let mut from = Vec::new();
            if block == 0 {
                from.push(self.initial(register));
            }
            for edge in self.preds[block].clone() {
                from.push(match self.leaves(edge, register)? {
                    Some(value) => value,
                    None => self.arrives(edge.0, register)?,
                });
            }
            inputs.push((value, from));
        }
        // A join whose inputs agree is that input. This recovers the single
        // definition of a register that a loop never writes.
        let mut same: HashMap<Var, Var> = HashMap::new();
        let resolve = |same: &HashMap<Var, Var>, mut value: Var| {
            while let Some(next) = same.get(&value) { value = *next; }
            value
        };
        loop {
            let mut changed = false;
            for (value, from) in &inputs {
                if same.contains_key(value) { continue; }
                let mut only = None;
                let agrees = from.iter().map(|from| resolve(&same, *from)).filter(|from| from != value)
                    .all(|from| *only.get_or_insert(from) == from);
                if agrees {
                    same.insert(*value, only.unwrap_or(NONE));
                    changed = true;
                }
            }
            if !changed { break; }
        }
        let mut effects = std::mem::take(&mut self.effects);
        let mut joined = BTreeSet::new();
        for (value, from) in &inputs {
            if same.contains_key(value) { continue; }
            self.owned.push(*value);
            for from in from {
                let from = resolve(&same, *from);
                joined.insert(from);
                if from != NONE {
                    effects.push((0, Effect::Copy { to: *value, from }));
                }
            }
        }
        for (_, effect) in &mut effects {
            effect.rename(&|value| resolve(&same, value));
        }
        self.initialize(&order, &joined, &mut effects);
        if self.function.is_generator {
            let parameters = self.proof.parameters[self.id].iter().copied();
            let text = (0..self.function.registers).any(|register| self.constant(register, NONE) == TEXT);
            let caught = !self.function.handlers.is_empty();
            effects.extend(self.owned.iter().copied().chain(parameters)
                .chain(text.then_some(TEXT)).chain(caught.then_some(THROWN))
                .map(|value| (0, Effect::Frame { value })));
        }
        Ok(Body { effects, repeats: self.repeats })
    }

    // A store that initializes an object before anything else can own it. On
    // every path from the allocation the object was only a receiver. An
    // object that enters a join is private in its own block alone.
    fn initialize(&self, order: &[usize], joined: &BTreeSet<Var>, effects: &mut [(usize, Effect)]) {
        // The frame of a generator is itself a heap owner.
        if self.function.is_generator { return; }
        let mut blocks = vec![0..0; self.exits.len()];
        let mut next = 0;
        for block in order {
            let end = self.starts[block + 1];
            let count = effects[next..].iter().take_while(|(pc, _)| (self.starts[*block]..end).contains(pc)).count();
            blocks[*block] = next..next + count;
            next += count;
        }
        // Nothing is known about a block until one of its predecessors ran.
        let mut leaving: Vec<Option<BTreeSet<Var>>> = vec![None; blocks.len()];
        let enter = |leaving: &[Option<BTreeSet<Var>>], block: usize| {
            if block == 0 { return BTreeSet::new(); }
            self.preds[block].iter().filter_map(|(from, _)| leaving[*from].clone())
                .reduce(|left, right| &left & &right).unwrap_or_default()
        };
        loop {
            let mut changed = false;
            for block in order {
                let mut open = enter(&leaving, *block);
                for (_, effect) in &effects[blocks[*block].clone()] { effect.initializes(&mut open); }
                open.retain(|value| !joined.contains(value));
                if leaving[*block].as_ref() != Some(&open) {
                    leaving[*block] = Some(open);
                    changed = true;
                }
            }
            if !changed { break; }
        }
        for block in order {
            let mut open = enter(&leaving, *block);
            for (_, effect) in &mut effects[blocks[*block].clone()] {
                let private = effect.initializes(&mut open);
                if let Effect::Store { fresh, .. } | Effect::Merge { fresh, .. } = effect { *fresh |= private; }
            }
        }
    }

    // The result of the instruction is one of its operands.
    fn alias(&mut self, register: usize, to: Var, value: Var) {
        if to != NONE { self.current.insert(register, value); }
    }

    fn method_call(&mut self, to: Var, callee: Var, window: Vec<Var>, array: bool) {
        let mut window = window.into_iter();
        let receiver = window.next().unwrap_or(NONE);
        let (arguments, spread) = if array { (Vec::new(), window.next()) } else { (window.collect(), None) };
        self.effect(Effect::Call(Call { to, callee: Callee::Value(callee), receiver, arguments, spread, repeated: false }));
    }

    fn instruction(&mut self) -> Result<()> {
        let op = self.function.code[self.pc];
        let registers = self.function.registers;
        let (a, b, c) = (op.a, op.b, op.c);
        match op.opcode {
            0 => {
                let Some(constant) = self.proof.package.constants().get(b) else {
                    return self.refuse(format_args!("a missing constant"));
                };
                let mut value = literal(constant);
                // A longer key is a computed one, which costs storage as well.
                let key = match constant {
                    Value::String(key) if value == NONE => self.proof.name(key),
                    Value::Symbol(key) => self.proof.symbol(*key),
                    _ => ANY,
                };
                if key != ANY {
                    value = self.proof.var()?;
                    self.proof.keys.insert(value, key);
                }
                self.current.insert(a, value);
            }
            1 => {
                let to = self.set(a)?;
                let from = *self.proof.states.get(b).ok_or("invalid state")?;
                self.copy(to, from);
            }
            2 => {
                let from = self.get(a)?;
                let to = *self.proof.states.get(b).ok_or("invalid state")?;
                self.copy(to, from);
            }
            3 | 69 => {
                let value = self.get(b)?;
                self.current.insert(a, value);
            }
            // Numbers, tests, dates and pin handles have a small fixed size.
            5..=13 | 20 | 26 | 30 | 31 | 34 | 48..=53 | 60 | 68 | 84 | 85 => self.leaf(a, NONE),
            4 | 17 | 21 | 23..=25 | 29 | 32 | 70 => self.leaf(a, TEXT),
            14 | 15 | 18 | 19 | 22 | 28 | 47 | 62 | 65..=67 => {}
            // Typed memory and views own numeric words only.
            54 if matches!(b, 0..=55 | 57..=80) => {
                // An allocation of a constant length. An element has at most
                // eight bytes.
                let length = match (b, arguments(c, registers)) {
                    (0, Some(window)) => self.number(window.start),
                    (2 | 31, Some(window)) if window.len() > 1 => self.number(window.start + 1).map(|length| length * 8.0),
                    _ => None,
                };
                let small = length.is_some_and(|length| length <= super::MAX_STRING_BYTES as f64);
                self.leaf(a, if small { TEXT } else { BYTES });
            }
            16 => {
                let value = self.get(a)?;
                self.copy(self.proof.returns[self.id], value);
            }
            27 => {
                let value = self.get(a)?;
                self.copy(THROWN, value);
            }
            33 | 41 | 61 => {
                let arguments = self.window(arguments(op.window_operand(), registers))?;
                if !self.proof.package.functions.get(b).is_some_and(|target| {
                    target.arity == arguments.len() && target.is_async == (op.opcode == 41)
                        && target.is_generator == (op.opcode == 61)
                }) {
                    return self.refuse(format_args!("a mismatched function"));
                }
                let to = self.set(a)?;
                self.effect(Effect::Call(Call {
                    to, callee: Callee::Function(b), receiver: NONE, arguments, spread: None, repeated: false,
                }));
            }
            35 => {
                let arguments = self.window(arguments(c, registers))?;
                let import = self.proof.package.native_imports.get(b).and_then(native_rule);
                let to = self.set(a)?;
                match import {
                    Some(Native::Leaf) => self.leaf(a, BYTES),
                    Some(Native::Tree) => self.effect(Effect::New { to, kind: Kind::Tree }),
                    Some(Native::Promise) => self.effect(Effect::NativePromise { to }),
                    Some(Native::Event) => for callee in arguments {
                        self.effect(Effect::Call(Call {
                            to: NONE, callee: Callee::Value(callee), receiver: NONE,
                            arguments: vec![TEXT; super::MAX_CALL_ARGUMENTS], spread: None, repeated: true,
                        }));
                    },
                    None => return self.refuse(format_args!("native import {b}")),
                }
            }
            36 => {
                let captures = self.window(arguments(c, registers))?;
                if self.proof.package.functions.get(b).is_none_or(|target| target.captures != captures.len()) {
                    return self.refuse(format_args!("an invalid capture list"));
                }
                let to = self.set(a)?;
                self.effect(Effect::New { to, kind: Kind::Closure(b) });
                for (index, value) in captures.into_iter().enumerate() {
                    self.put(to, (Place::Capture, index + 1), value, true);
                }
            }
            86 => {
                let closure = self.get(b)?;
                let (function, index) = (c & 0xffff, c >> 16);
                if self.proof.package.functions.get(function).is_none_or(|target| index >= target.captures) {
                    return self.refuse(format_args!("an invalid capture"));
                }
                let to = self.set(a)?;
                self.effect(Effect::Capture { to, closure, function, index });
            }
            37 => {
                let value = if b == 65535 { NONE } else { self.get(b)? };
                let to = self.set(a)?;
                self.effect(Effect::New { to, kind: Kind::Cell });
                self.put(to, (Place::Content, ANY), value, true);
            }
            38 => {
                let owner = self.get(b)?;
                let to = self.set(a)?;
                self.load(to, owner, Place::Content, Name::Slot(ANY));
            }
            39 => {
                let (owner, value) = (self.get(a)?, self.get(b)?);
                self.put(owner, (Place::Content, ANY), value, false);
            }
            40 | 56 => {
                let callee = self.get(b)?;
                let (arguments, spread) = if op.opcode == 40 {
                    (self.window(arguments(c, registers))?, None)
                } else {
                    (Vec::new(), Some(self.get(c)?))
                };
                let to = self.set(a)?;
                self.effect(Effect::Call(Call {
                    to, callee: Callee::Value(callee), receiver: NONE, arguments, spread, repeated: false,
                }));
            }
            57 | 58 => {
                let callee = self.get(b)?;
                let window = self.window(arguments(c, registers))?;
                let to = self.set(a)?;
                self.method_call(to, callee, window, op.opcode == 58);
            }
            42 => {
                let from = self.get(b)?;
                let to = self.set(a)?;
                self.effect(Effect::Await { to, from });
            }
            43 => {
                let executor = self.get(b)?;
                let to = self.set(a)?;
                self.effect(Effect::Promise { to, executor });
            }
            44 | 45 => {
                let value = self.get(b)?;
                let to = self.set(a)?;
                self.effect(Effect::Settle { to, value, reject: op.opcode == 45 });
            }
            46 => {
                let callee = self.get(b)?;
                self.set(a)?;
                self.effect(Effect::Call(Call {
                    to: NONE, callee: Callee::Value(callee), receiver: NONE,
                    arguments: Vec::new(), spread: None, repeated: c >> 16 == 1,
                }));
            }
            55 => return self.value_operation(a, b, c),
            59 if b <= 5 => {
                let window = self.window(arguments(c, registers))?;
                let at = |index: usize| window.get(index).copied().unwrap_or(NONE);
                let to = self.set(a)?;
                self.effect(Effect::React { to, kind: b, source: at(0), first: at(1), second: at(2) });
            }
            63 => {
                let value = self.get(b)?;
                self.copy(self.proof.yields[self.id], value);
                self.proof.raw[self.id] |= c >> 16 != 0;
                let to = self.set(a)?;
                self.copy(to, self.proof.sent[self.id]);
                self.current.insert(c & 65535, NONE);
            }
            64 => {
                let window = self.window(arguments(c, registers))?;
                let at = |index: usize| window.get(index).copied().unwrap_or(NONE);
                let to = self.set(a)?;
                self.effect(Effect::Resume { to, generator: at(0), value: at(1), record: b <= 2 });
            }
            72 => {
                let inputs = self.window(struct_inputs(c, registers))?;
                let Some(Value::RecordLayout(layout)) = self.proof.package.constants().get(b) else {
                    return self.refuse(format_args!("an invalid record layout"));
                };
                if inputs.len() != layout.len() + 1 {
                    return self.refuse(format_args!("an invalid record window"));
                }
                let names: Vec<_> = (0..layout.len()).map(|field| layout.fields()[field].key.to_string()).collect();
                let to = self.set(a)?;
                self.effect(Effect::New { to, kind: Kind::Object });
                self.put(to, (Place::Prototype, ANY), inputs[0], true);
                for (name, value) in names.iter().zip(&inputs[1..]) {
                    let name = self.field(name)?;
                    self.put(to, (Place::Field, name), *value, true);
                }
            }
            73 | 74 => {
                let Some(Value::String(key)) = self.proof.package.constants().get(c & 0xffff) else {
                    return self.refuse(format_args!("an invalid field name"));
                };
                let name = Name::Slot(self.field(key)?);
                let owner = self.get(b)?;
                if op.opcode == 73 {
                    let to = self.set(a)?;
                    self.load(to, owner, Place::Field, name);
                } else {
                    let value = self.get(a)?;
                    self.store(owner, Place::Field, name, value, false);
                }
            }
            81 | 83 => {
                let owner = self.get(b)?;
                let to = self.set(a)?;
                self.load(to, owner, Place::Field, Name::Slot(ANY));
            }
            82 => {
                let (owner, value) = (self.get(a)?, self.get(c)?);
                self.put(owner, ITEM, value, false);
            }
            opcode => return self.refuse(format_args!("opcode {opcode} with selector {b}")),
        }
        Ok(())
    }

    fn value_operation(&mut self, a: usize, selector: usize, c: usize) -> Result<()> {
        use Place::*;
        let window = arguments(c, self.function.registers);
        let base = window.as_ref().map_or(0, |window| window.start);
        let values = self.window(window)?;
        let count = values.len();
        if !super::valid_value_operation(selector, count) {
            return self.refuse(format_args!("an invalid value operation {selector}"));
        }
        let to = self.set(a)?;
        let any = Name::Slot(ANY);
        let array = |builder: &mut Self| builder.effect(Effect::New { to, kind: Kind::Array });
        match selector {
            0 | 132 => {
                self.effect(Effect::New { to, kind: Kind::Object });
                self.put(to, (Prototype, ANY), values[0], true);
            }
            1 => {
                let name = Name::Var(values[1]);
                self.load(to, values[0], Field, name);
                // Only text and symbols can name a built-in method.
                if self.managed(base + 1) || self.proof.keys.contains_key(&values[1])
                    || matches!(self.function.register_reps.as_ref().unwrap()[base + 1], Rep::String)
                {
                    self.effect(Effect::Method { to, owner: values[0], name });
                }
            }
            2 => {
                self.effect(Effect::Resize { owner: values[0] });
                self.store(values[0], Field, Name::Var(values[1]), values[2], false);
                self.alias(a, to, values[2]);
            }
            // Numbers, tests, removal and native scalar parsing.
            3 | 12 | 13 | 23 | 25 | 28 | 29 | 32 | 33 | 35 | 37..=44 | 46..=48 | 64 | 69..=72 | 96..=115
            | 130 | 134..=139 | 163..=166 | 169..=172 | 175..=177 | 193 | 201 | 211 | 213 | 215 | 218
            | 220 | 221 | 225..=236 => self.leaf(a, NONE),
            // Text, errors, keys and expressions.
            14 | 34 | 36 | 65..=68 | 73..=75 | 77..=79 | 128 | 133 | 192 | 202 | 206 | 207
            | 222 | 224 | 237 => self.leaf(a, TEXT),
            // A loose comparison converts only some operands to text.
            131 => {
                self.copy(to, values[0]);
                self.copy(to, TEXT);
            }
            // Lists of numbers, and the plan of a replacement with every match.
            204 | 212 | 219 => self.leaf(a, BYTES),
            // Fresh arrays of text, symbols or numbers.
            4 | 76 | 194..=196 | 200 | 203 | 205 | 223 => {
                array(self);
                self.effect(Effect::Fill { to, from: TEXT });
            }
            5 => {
                array(self);
                for value in values { self.put(to, ITEM, value, true); }
            }
            6 | 9 => for value in &values[1..] { self.put(values[0], ITEM, *value, false); },
            7 | 8 => self.load(to, values[0], Field, any),
            10 => {
                array(self);
                self.effect(Effect::Merge { to, from: values[0], fresh: true });
            }
            11 => {
                array(self);
                self.effect(Effect::Merge { to, from: values[0], fresh: true });
                for value in &values[3..] { self.put(values[0], ITEM, *value, false); }
            }
            15 | 178 | 179 => self.alias(a, to, values[0]),
            16 => {
                array(self);
                for from in values { self.effect(Effect::Concat { to, from }); }
            }
            17 => {
                for from in &values[1..] {
                    self.effect(Effect::Merge { to: values[0], from: *from, fresh: false });
                }
                self.alias(a, to, values[0]);
            }
            18 | 19 => self.load(to, values[0], if selector == 18 { Getter } else { Setter }, Name::Var(values[1])),
            20 => {
                self.store(values[0], Getter, Name::Var(values[1]), values[2], false);
                self.store(values[0], Setter, Name::Var(values[1]), values[3], false);
                self.alias(a, to, values[0]);
            }
            21 => self.load(to, values[0], Prototype, any),
            22 => {
                self.put(values[0], (Prototype, ANY), values[1], false);
                self.alias(a, to, values[0]);
            }
            24 => {
                self.store(values[0], Field, Name::Var(values[1]), values[2], false);
                self.alias(a, to, values[0]);
            }
            // The optional tag writes a scalar into the prototype.
            26 => {
                self.effect(Effect::New { to, kind: Kind::Object });
                self.put(to, (Class, ANY), values[0], true);
                let name = self.proof.name("prototype");
                self.put(to, (Field, name), values[1], true);
                self.put(to, (Prototype, ANY), values[2], true);
            }
            27 => self.load(to, values[0], Class, any),
            30 | 45 => {
                self.effect(Effect::PrivateStore { owner: values[0], brand: values[1], value: values[2] });
                self.alias(a, to, values[2]);
            }
            31 => self.effect(Effect::PrivateLoad { to, owner: values[0], brand: values[1] }),
            129 | 209 | 210 => self.effect(Effect::New { to, kind: Kind::Tree }),
            160 | 167 => self.effect(Effect::New { to, kind: Kind::Table }),
            161 => self.load(to, values[0], Value, any),
            162 | 168 => {
                self.put(values[0], (Key, ANY), values[1], false);
                if selector == 162 { self.put(values[0], (Value, ANY), values[2], false); }
                self.alias(a, to, values[0]);
            }
            173 => {
                self.effect(Effect::Iterator { to, from: values[0] });
                // A loop over the keys copies all of them.
                if !matches!(self.number(base + 1), Some(mode) if mode != 4.0) {
                    self.effect(Effect::Resize { owner: to });
                }
            }
            174 | 214 | 216 | 217 => self.effect(Effect::Step {
                to, iterator: values[0], entries: matches!(selector, 174 | 214), record: selector == 174,
            }),
            208 => self.effect(Effect::New { to, kind: Kind::Object }),
            _ => return self.refuse(format_args!("value operation {selector}")),
        }
        Ok(())
    }
}

impl Effect {
    // Whether this stores into one of the objects that nothing owns yet. Any
    // other use may give the object an owner.
    fn initializes(&self, open: &mut BTreeSet<Var>) -> bool {
        if open.is_empty() && !matches!(self, Self::New { .. }) { return false; }
        let mut used = self.clone();
        let mut receiver = NONE;
        if let Self::Store { owner, .. } | Self::Resize { owner } | Self::Merge { to: owner, .. } | Self::Fill { to: owner, .. } = &mut used {
            receiver = std::mem::replace(owner, NONE);
        }
        let seen = std::cell::RefCell::new(Vec::new());
        used.rename(&|value| { seen.borrow_mut().push(value); value });
        for value in seen.into_inner() { open.remove(&value); }
        if let Self::New { to, .. } = self {
            if *to != NONE { open.insert(*to); }
        }
        open.contains(&receiver)
    }

    fn rename(&mut self, resolve: &impl Fn(Var) -> Var) {
        let name = |name: &mut Name| if let Name::Var(var) = name { *var = resolve(*var); };
        let mut vars: Vec<&mut Var> = Vec::new();
        match self {
            Self::New { to, .. } | Self::NativePromise { to } | Self::Resize { owner: to } => vars.push(to),
            Self::Copy { to, from } | Self::Merge { to, from, .. } | Self::Fill { to, from } | Self::Concat { to, from }
            | Self::Iterator { to, from } | Self::Await { to, from } => vars.extend([to, from]),
            Self::Load { to, owner, name: key, .. } | Self::Method { to, owner, name: key, .. } => {
                name(key);
                vars.extend([to, owner]);
            }
            Self::Store { owner, name: key, value, .. } => {
                name(key);
                vars.extend([owner, value]);
            }
            Self::Capture { to, closure, .. } => vars.extend([to, closure]),
            Self::PrivateLoad { to, owner, brand } => vars.extend([to, owner, brand]),
            Self::PrivateStore { owner, brand, value } => vars.extend([owner, brand, value]),
            Self::Step { to, iterator, .. } => vars.extend([to, iterator]),
            Self::Call(call) => {
                vars.extend([&mut call.to, &mut call.receiver]);
                if let Callee::Value(callee) = &mut call.callee { vars.push(callee); }
                vars.extend(call.arguments.iter_mut().chain(&mut call.spread));
            }
            Self::Promise { to, executor } => vars.extend([to, executor]),
            Self::Settle { to, value, .. } => vars.extend([to, value]),
            Self::React { to, source, first, second, .. } => vars.extend([to, source, first, second]),
            Self::Resume { to, generator, value, .. } => vars.extend([to, generator, value]),
            Self::Frame { value } => vars.push(value),
        }
        for var in vars { *var = resolve(*var); }
    }
}

/// Strongly connected components, without recursion.
pub(crate) fn components(edges: &[Vec<usize>]) -> Vec<usize> {
    const NEW: usize = usize::MAX;
    let mut component = vec![NEW; edges.len()];
    let mut index = vec![NEW; edges.len()];
    let mut low = vec![0; edges.len()];
    let (mut next, mut found) = (0, 0);
    let mut open = Vec::new();
    for root in 0..edges.len() {
        if index[root] != NEW { continue; }
        let mut path = vec![(root, 0)];
        while let Some((node, edge)) = path.last_mut() {
            let node = *node;
            if *edge == 0 {
                index[node] = next;
                low[node] = next;
                next += 1;
                open.push(node);
            }
            if let Some(target) = edges[node].get(*edge).copied() {
                *edge += 1;
                if index[target] == NEW {
                    path.push((target, 0));
                } else if component[target] == NEW {
                    low[node] = low[node].min(index[target]);
                }
                continue;
            }
            path.pop();
            if let Some((parent, _)) = path.last() {
                low[*parent] = low[*parent].min(low[node]);
            }
            if low[node] == index[node] {
                while let Some(member) = open.pop() {
                    component[member] = found;
                    if member == node { break; }
                }
                found += 1;
            }
        }
    }
    component
}

#[cfg(test)]
#[path = "gc_proof_tests.rs"]
mod tests;
