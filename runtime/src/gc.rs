// SilicTS bounded owner-thread cycle collection. Project license not selected.
// Ordinary acyclic values retain their reference-counted fast path. Collection
// subtracts known owning edges from Rc counts; every outside owner is a root.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
use super::object_shapes::LocalMap;
use super::variable::CellRef;
use super::{ErrorValue, NativeState, Runtime, Value};
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
use super::{async_state, collections, values};
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
use std::cell::RefCell;
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
use std::mem::size_of;
use std::rc::Rc;

// The limits of the graph for up to MAX_NODES registered nodes. More nodes
// raise all three.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
const MAX_NODES: usize = 4096;
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
const MAX_EDGES: usize = 32768;
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
const MAX_SCRATCH_BYTES: usize = 512 * 1024;
/// The fewest allocations between two collections without pressure. A larger
/// graph waits for a quarter of its nodes, so an allocation never pays for
/// more than about four nodes.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
const ALLOCATION_INTERVAL: u64 = 64;
/// A list this long is close to its hard limit.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
const NODE_PRESSURE: usize = async_state::MAX_ASYNC - 1024;
// One fewer containers admit another without a request or a quota decision.
// An image that has nothing to release early keeps only the quota.
pub(super) const CONTAINER_PRESSURE: usize = if cfg!(all(target_os = "espidf",
    feature = "fixed-no-cycle-collector", not(feature = "fixed-promise-pressure")))
{
    super::values::MAX_CONTAINERS + 1
} else {
    1008
};

/// A registry's request for an early collection, kept in one aligned word.
/// Its weight closes the quiet window when the gate sums it with the counts.
#[derive(Debug, Default)]
pub(super) struct Request(std::cell::Cell<u32>);

impl Request {
    // Three pending requests and the allocations made since the last poll
    // must stay below 2^31, half the range of the wrapping comparison.
    const WEIGHT: u32 = 1 << 29;

    #[inline(always)]
    pub(super) fn set(&self, pending: bool) {
        self.0.set(if pending { Self::WEIGHT } else { 0 });
    }
    #[cfg(test)]
    pub(super) fn get(&self) -> bool {
        self.0.get() != 0
    }
}

/// What a mount needs instead of the collector. Only the points-to proof of
/// the complete verified package (gc_proof.rs) grants an omission.
#[cfg(not(target_os = "espidf"))]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Omission {
    #[default]
    Retained,
    /// Reference counts alone release every value the program can repeat.
    Complete,
    /// The registry still owns settled promises until the next one is
    /// created. Storage pressure releases them early.
    Promises,
}

#[cfg(not(target_os = "espidf"))]
impl super::Package {
    // Derive independent leaf classes for otherwise cyclic programs.
    // Every cell starts in CELL_NEW and every later assignment is CELL_SET.
    // Tables start empty. Map.set owns BOTH arguments, Set.add owns the key.
    // Thread snapshots can restore arbitrary edges outside this instruction stream.
    pub(super) fn collector_leaves(&self) -> Option<(bool, bool)> {
        if !matches!(self.identity, super::aot::Identity::Checked(_, true))
            || self.startup.is_none() || self.functions.is_empty() { return None; }
        #[cfg(feature = "threading")]
        if self.native_imports.iter().any(|i| matches!(i, super::native::Import::Thread(_))) {
            return None;
        }
        let (mut cells, mut tables) = (true, true);
        for f in &self.functions {
            if f.fixed.is_some() || f.code.is_empty() || f.code.len() != f.instruction_count {
                return None;
            }
            let reps = f.register_reps.as_deref().filter(|r| r.len() == f.registers)?;
            // Call windows can box scalar values in Dyn temporaries. Track
            // only local copies with a checked source and forget every
            // temporary at alternate entries (including catch and backedges).
            if !f.code.iter().any(|op| matches!(op.opcode, 37 | 39)
                || op.opcode == 55 && matches!(op.b, 162 | 168)) { continue; }
            let mut boxed = vec![false; f.registers];
            let mut entries = vec![false; f.code.len()];
            for op in &f.code {
                if matches!(op.opcode, 14 | 15) { *entries.get_mut(op.c)? = true; }
            }
            for handler in &f.handlers { *entries.get_mut(handler.catch_pc)? = true; }
            for (pc, op) in f.code.iter().enumerate() {
                if entries[pc] { boxed.fill(false); }
                let leaf = |slot: usize| reps.get(slot).is_some_and(|r| !r.managed() || boxed[slot]);
                match op.opcode {
                    37 if op.b == 65535 => {}
                    37 | 39 => cells &= leaf(op.b),
                    55 if matches!(op.b, 162 | 168) => {
                        tables &= super::arguments(op.c, f.registers).is_some_and(|window|
                            window.len() == (if op.b == 162 { 3 } else { 2 })
                                && window.skip(1).all(leaf));
                    }
                    _ => {}
                }
                if let Some(dst) = super::writes(op) {
                    let scalar = match op.opcode {
                        0 => matches!(self.constants().get(op.b), Some(Value::Number(_) | Value::Bool(_)
                            | Value::Primitive(..) | Value::String(_) | Value::Null | Value::Undefined)),
                        3 | 69 => leaf(op.b),
                        _ => false,
                    };
                    *boxed.get_mut(dst)? = scalar;
                }
            }
        }
        (cells || tables).then_some((cells, tables))
    }

}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CollectionStats {
    pub scanned_nodes: usize,
    pub reclaimed_nodes: usize,
    pub scratch_bytes: usize,
    /// A deferred pass makes no changes to application values.
    pub deferred: bool,
    pub reason: Option<&'static str>,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MemoryStatistics {
    /// Registered managed payloads; excludes native allocator bookkeeping.
    pub managed_bytes: usize,
    pub binary_bytes: usize,
    pub tracked_nodes: usize,
    pub collection_attempts: u64,
    pub collections_completed: u64,
    pub collections_deferred: u64,
    pub reclaimed_nodes: u64,
    pub last_collection: CollectionStats,
    pub peak_scratch_bytes: usize,
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
#[derive(Default)]
pub(super) struct State {
    // On the MCU an equivalent proof removes the collector at link time.
    #[cfg(not(target_os = "espidf"))]
    pub(super) omission: Omission,
    attempted_at: u64,
    // Low word of the allocation count that ends the quiet window. Below it,
    // and with no request pending, the collection rule cannot start a
    // collection (see collect_cycles_if_needed). The rule places it at most
    // 128 allocations ahead, and one owner operation cannot create 2^29
    // nodes before the next poll, so the wrapping distance is exact.
    quiet_low: u32,
    // The nodes that the last collection left, the storage that starts the
    // next one, and the requests since then that a large graph has put off.
    survivors: usize,
    full_at: usize,
    postponed: usize,
    pub attempts: u64,
    pub completed: u64,
    pub deferred: u64,
    pub reclaimed: u64,
    pub last: CollectionStats,
    pub peak_scratch: usize,
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
impl State {
    fn interval(&self) -> u64 {
        ALLOCATION_INTERVAL.max(self.survivors as u64 / 4)
    }
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
type GcResult<T> = Result<T, &'static str>;
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
#[derive(Clone)]
pub(super) enum Node {
    Object(Rc<RefCell<values::Object>>),
    Array(Rc<RefCell<values::Array>>),
    Table(Rc<RefCell<collections::Table>>),
    Iterator(Rc<RefCell<collections::Iterator>>),
    Cell(CellRef),
    Callable(Rc<async_state::Callable>),
    Promise(Rc<RefCell<async_state::Promise>>),
    Error(Rc<ErrorValue>),
    #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
    Generator(Rc<RefCell<super::generator_state::Generator>>),
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
impl Node {
    // Only fixed builds have a closed set of writers. Keep the ordinary
    // registries for lifetime limits, disposal and outstanding borrow checks.
    const LEAF_CELLS: bool = cfg!(all(target_os = "espidf", feature = "fixed-leaf-cells",
        not(feature = "threading")));
    const LEAF_TABLES: bool = cfg!(all(target_os = "espidf", feature = "fixed-leaf-tables",
        not(feature = "threading")));

    // The collector runs under the owner at a safe point. Never infer
    // leaf status from a property name or annotation. Only values whose
    // physical representation cannot retain a graph node qualify here.
    fn leaf(value: &Value) -> bool {
        match value {
            Value::Number(_) | Value::Bool(_) | Value::String(_) | Value::Primitive(..)
            | Value::Null | Value::Undefined | Value::Uninitialized | Value::Buffer(_)
            | Value::ArrayBuffer(_) | Value::ByteView(_) | Value::Date(_) => true,
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Value::Heap(_) => true,
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            Value::List(_) | Value::PrimitiveList(_) => true,
            Value::Cell(_) => Self::LEAF_CELLS,
            Value::Map(_) | Value::Set(_) => Self::LEAF_TABLES,
            Value::Error(value) => value.errors.is_none(),
            _ => false,
        }
    }

    // A cell or a mixed record can acquire a mutable edge later. Inspect
    // its actual root slots anew at every collection. Never deregister it
    // from storage accounting or follow unknown roots recursively here.
    fn terminal(&self) -> bool {
        match self {
            Self::Cell(cell) => cell.try_borrow().is_ok_and(|v| Self::leaf(&v)),
            Self::Table(table) => table.try_borrow().is_ok_and(|v| v.scalar_storage()),
            Self::Iterator(iterator) => iterator.try_borrow().is_ok_and(|v| {
                v.source_value().is_none_or(Self::leaf)
            }),
            Self::Object(object) => object.try_borrow().is_ok_and(|v| {
                #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                if v.symbols.is_some() { return false; }
                v.prototype.is_none() && v.constructor.is_none() && v.private.is_empty()
                    && v.properties.traced_roots().is_some_and(|roots| roots.iter().all(Self::leaf))
            }),
            _ => false,
        }
    }

    // Callable captures are immutable. Apply exactly the same predicate
    // at weak registry seeds and every incoming edge.
    fn callable_candidate(value: &async_state::Callable) -> bool {
        use async_state::Callable;
        match value {
            Callable::Function { captures, .. } => !captures.iter().all(Self::leaf),
            Callable::Scalar { .. } => false,
            Callable::Cells { .. } => !Self::LEAF_CELLS,
            Callable::Resolver { .. } => true,
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            Callable::GeneratorMethod(_) => false,
            #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
            Callable::IteratorMethod(_) => false,
        }
    }
    pub(super) fn value(value: &Value) -> Option<Self> {
        Some(match value {
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            Value::Generator(value) => Self::Generator(value.clone()),
            Value::Object(value) => Self::Object(value.clone()),
            Value::Array(value) => Self::Array(value.clone()),
            Value::Map(value) | Value::Set(value) if !Self::LEAF_TABLES => Self::Table(value.clone()),
            Value::Iterator(value) => Self::Iterator(value.clone()),
            Value::Cell(value) if !Self::LEAF_CELLS => Self::Cell(value.clone()),
            Value::Callable(value) if Self::callable_candidate(value) => Self::Callable(value.clone()),
            Value::Promise(value) => Self::Promise(value.clone()),
            Value::Error(value) if value.errors.is_some() => Self::Error(value.clone()),
            _ => return None,
        })
    }
    pub(super) fn key(&self) -> (u8, usize) {
        match self {
            Self::Object(v) => (0, Rc::as_ptr(v) as usize),
            Self::Array(v) => (1, Rc::as_ptr(v) as usize),
            Self::Table(v) => (2, Rc::as_ptr(v) as usize),
            Self::Iterator(v) => (3, Rc::as_ptr(v) as usize),
            Self::Cell(v) => (4, CellRef::as_ptr(v) as usize),
            Self::Callable(v) => (5, Rc::as_ptr(v) as usize),
            Self::Promise(v) => (6, Rc::as_ptr(v) as usize),
            Self::Error(v) => (7, Rc::as_ptr(v) as usize),
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            Self::Generator(v) => (8,Rc::as_ptr(v) as usize),
        }
    }
    fn strong_count(&self) -> usize {
        match self {
            Self::Object(v) => Rc::strong_count(v),
            Self::Array(v) => Rc::strong_count(v),
            Self::Table(v) => Rc::strong_count(v),
            Self::Iterator(v) => Rc::strong_count(v),
            Self::Cell(v) => CellRef::strong_count(v),
            Self::Callable(v) => Rc::strong_count(v),
            Self::Promise(v) => Rc::strong_count(v),
            Self::Error(v) => Rc::strong_count(v),
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            Self::Generator(v) => Rc::strong_count(v),
        }
    }
    fn immutable(&self) -> bool {
        matches!(self, Self::Callable(_) | Self::Error(_))
    }
    pub(super) fn visit(&self, mut visitor: impl FnMut(Node) -> GcResult<()>) -> GcResult<bool> {
        let mut value = |value: &Value| -> GcResult<()> {
            if let Some(node) = Self::value(value) {
                visitor(node)?;
            }
            Ok(())
        };
        match self {
            Self::Object(v) => {
                let v = v.try_borrow().map_err(|_| "managed value is borrowed")?;
                if let Some(roots) = v.properties.traced_roots() {
                    // Visit each physical edge once. Repeated references in
                    // distinct slots still contribute separate incoming counts.
                    for root in roots { value(root)?; }
                } else {
                    for property in &v.properties {
                        value(&property.value)?;
                        value(&property.getter)?;
                        value(&property.setter)?;
                    }
                }
                if let Some(constructor) = &v.constructor {
                    value(constructor)?;
                }
                for (_, item) in &v.private {
                    value(item)?;
                }
                #[cfg(any(not(target_os="espidf"),feature="iterator-protocols"))]
                if let Some(properties)=&v.symbols { for (_,property) in properties.iter() {value(&property.value)?;value(&property.getter)?;value(&property.setter)?;} }
                // Drop the closure's mutable visitor borrow before direct Rc edges.
                drop(value);
                if let Some(prototype) = &v.prototype {
                    visitor(Self::Object(prototype.clone()))?;
                }
                for (brand, _) in &v.private {
                    visitor(Self::Object(brand.clone()))?;
                }
            }
            Self::Array(v) => {
                let v = v.try_borrow().map_err(|_| "managed value is borrowed")?;
                for item in v.items.iter().flatten() {
                    value(item)?;
                }
                #[cfg(any(not(target_os = "espidf"), feature = "regexp", feature = "iterator-protocols"))]
                if let Some(properties) = &v.named_properties { drop(value); visitor(Self::Object(properties.clone()))?; }
            }
            Self::Table(v) => {
                let v = v.try_borrow().map_err(|_| "managed value is borrowed")?;
                v.visit_values(&mut value)?;
            }
            Self::Iterator(v) => {
                let v = v.try_borrow().map_err(|_| "managed value is borrowed")?;
                if let Some(source) = v.source_value() {
                    value(source)?;
                }
            }
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            Self::Generator(v)=>v.try_borrow().map_err(|_|"managed generator is borrowed")?.visit_values(&mut value)?,
            Self::Cell(v) => value(&*v.try_borrow().map_err(|_| "managed value is borrowed")?)?,
            Self::Callable(v) => match &**v {
                #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
                async_state::Callable::GeneratorMethod(_)=>{},
                #[cfg(any(not(target_os="espidf"),feature="iterator-protocols"))]
                async_state::Callable::IteratorMethod(_)=>{},
                async_state::Callable::Scalar { .. } => {}
                async_state::Callable::Cells { first, second, .. } => {
                    drop(value);
                    if !Self::LEAF_CELLS {
                        visitor(Self::Cell(first.clone()))?;
                        if let Some(cell) = second { visitor(Self::Cell(cell.clone()))?; }
                    }
                }
                async_state::Callable::Function { captures, .. } => {
                    for capture in captures {
                        value(capture)?;
                    }
                }
                async_state::Callable::Resolver { promise, .. } => {
                    drop(value);
                    visitor(Self::Promise(promise.clone()))?;
                }
            },
            Self::Promise(v) => {
                use async_state::PromiseState;
                let v = v.try_borrow().map_err(|_| "managed value is borrowed")?;
                match &v.state {
                    PromiseState::Fulfilled { value: result, .. }
                    | PromiseState::Rejected { value: result, .. } => value(result)?,
                    PromiseState::Object { value: object, .. } => {
                        drop(value);
                        visitor(Self::Object(object.clone()))?;
                    }
                    PromiseState::Array { value: array, .. } => {
                        drop(value);
                        visitor(Self::Array(array.clone()))?;
                    }
                    PromiseState::Adopt { next, .. } => {
                        drop(value);
                        visitor(Self::Promise(next.clone()))?;
                    }
                    PromiseState::Empty { .. } | PromiseState::String { .. }
                    | PromiseState::Buffer { .. }
                    | PromiseState::Pending { .. } | PromiseState::Number { .. }
                    | PromiseState::Bool { .. } | PromiseState::Primitive { .. } => {}
                }
                // The scheduler owns adoption processing and unhandled rejection
                // reporting. Preserve these obligations until it retires them.
                return Ok(matches!(v.state, PromiseState::Adopt { .. }
                    | PromiseState::Rejected { handled: false, .. }));
            }
            Self::Error(v) => {
                if let Some(errors) = &v.errors {
                    value(errors)?;
                }
            }
        }
        Ok(false)
    }
    fn writable(&self) -> bool {
        match self {
            Self::Object(v) => v.try_borrow_mut().is_ok(),
            Self::Array(v) => v.try_borrow_mut().is_ok(),
            Self::Table(v) => v.try_borrow_mut().is_ok(),
            Self::Iterator(v) => v.try_borrow_mut().is_ok(),
            Self::Cell(v) => v.try_borrow_mut().is_ok(),
            Self::Promise(v) => v.try_borrow_mut().is_ok(),
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            Self::Generator(v) => v.try_borrow_mut().is_ok(),
            Self::Callable(_) | Self::Error(_) => true,
        }
    }
    fn clear(&self) {
        match self {
            Self::Object(v) => {
                let mut v = v.borrow_mut();
                v.properties.clear();
                v.prototype = None;
                v.constructor = None;
                v.private.clear();
                #[cfg(any(not(target_os="espidf"),feature="iterator-protocols"))]
                {v.symbols=None;}
            }
            Self::Array(v) => {
                let mut v=v.borrow_mut(); v.items.clear();
                #[cfg(any(not(target_os = "espidf"), feature = "regexp", feature = "iterator-protocols"))]
                { v.named_properties=None; }
            },
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            Self::Generator(v)=>v.borrow_mut().clear(),
            Self::Table(v) => v.borrow_mut().clear_storage(),
            Self::Iterator(v) => v.borrow_mut().finish(),
            Self::Cell(v) => *v.borrow_mut() = Value::Undefined,
            Self::Promise(v) => v.borrow_mut().clear(),
            Self::Callable(_) | Self::Error(_) => {}
        }
    }
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
struct Record {
    node: Option<Node>,
    incoming: usize,
    registry_holds: usize,
    start: usize,
    end: usize,
    marked: bool,
    obligation: bool,
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
struct Graph {
    nodes: Vec<Record>,
    // Owner-local addresses need no keyed hash. Capacity growth, and with it
    // the scratch figure the collector limits and reports, is unchanged.
    ids: LocalMap<(u8, usize), usize>,
    edges: Vec<usize>,
    queue: Vec<usize>,
    node_limit: usize,
    edge_limit: usize,
    scratch_limit: usize,
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
impl Graph {
    fn new(registered: usize) -> Self {
        // The registry only changes between collections. Compute the three
        // bounds once, avoiding an unsupported Xtensa immediate in intern().
        let extra = registered.saturating_sub(MAX_NODES);
        Self {
            nodes: Vec::new(),
            ids: LocalMap::default(),
            edges: Vec::new(),
            queue: Vec::new(),
            node_limit: MAX_NODES + 2 * extra,
            edge_limit: MAX_EDGES + extra * (MAX_EDGES / MAX_NODES),
            scratch_limit: MAX_SCRATCH_BYTES + extra * (MAX_SCRATCH_BYTES / MAX_NODES) * 2,
        }
    }

    fn scratch_bytes(&self) -> usize {
        self.nodes.capacity() * size_of::<Record>()
            + self.edges.capacity() * size_of::<usize>()
            + self.queue.capacity() * size_of::<usize>()
            + self.ids.capacity() * (size_of::<((u8, usize), usize)>() + 2)
    }
    fn check_scratch(&self) -> GcResult<()> {
        if self.scratch_bytes() > self.scratch_limit {
            Err("cycle collector scratch limit")
        } else {
            Ok(())
        }
    }
    fn intern(&mut self, node: Node, registry_hold: bool) -> GcResult<usize> {
        let key = node.key();
        if let Some(id) = self.ids.get(&key).copied() {
            self.nodes[id].registry_holds += usize::from(registry_hold);
            return Ok(id);
        }
        if self.nodes.len() >= self.node_limit {
            return Err("cycle collector node limit");
        }
        if self.nodes.len() == self.nodes.capacity() {
            let more = 64.max(self.nodes.len() / 4);
            self.nodes
                .try_reserve_exact(more)
                .map_err(|_| "cycle collector allocation failed")?;
            self.ids
                .try_reserve(more)
                .map_err(|_| "cycle collector allocation failed")?;
            self.queue
                .try_reserve_exact(self.nodes.capacity().saturating_sub(self.queue.len()))
                .map_err(|_| "cycle collector allocation failed")?;
        }
        self.check_scratch()?;
        let id = self.nodes.len();
        self.nodes.push(Record {
            node: Some(node),
            incoming: 0,
            registry_holds: usize::from(registry_hold),
            start: usize::MAX, // interned as a target, outgoing edges not visited yet
            end: 0,
            marked: false,
            obligation: false,
        });
        self.ids.insert(key, id);
        Ok(id)
    }
    fn edge(&mut self, target: Node) -> GcResult<()> {
        // Leaves cannot retain a candidate. Their ordinary Rc owners
        // determine their lifetime, even when one owner is a dead cycle.
        if target.terminal() { return Ok(()); }
        if self.edges.len() >= self.edge_limit {
            return Err("cycle collector edge limit");
        }
        if self.edges.len() == self.edges.capacity() {
            self.edges
                .try_reserve_exact(256.max(self.edges.len() / 4))
                .map_err(|_| "cycle collector allocation failed")?;
        }
        let id = self.intern(target, false)?;
        self.check_scratch()?;
        self.nodes[id].incoming += 1;
        self.edges.push(id);
        Ok(())
    }
    // A weak quota entry is not proof of a cycle. Discover its outgoing
    // edges before allocating a graph record. A scalar-only owner with
    // no incoming edge needs neither a pin nor a hash entry. It can
    // acquire references later, so repeat this proof at each collection.
    fn seed_weak(&mut self, node: Node) -> GcResult<()> {
        let start = self.edges.len();
        let obligation = node.visit(|target| self.edge(target))?;
        if self.edges.len() == start && !obligation {
            // Preserve atomic deferral even for an externally borrowed leaf.
            if !node.writable() { return Err("managed value is borrowed"); }
            return Ok(());
        }
        // A target (including a self-edge) may already have interned this
        // node. Reuse its incoming count and never trace the same edges twice.
        let id = self.intern(node, false)?;
        let record = &mut self.nodes[id];
        if record.start != usize::MAX {
            return Err("duplicate managed registry entry");
        }
        record.start = start;
        record.end = self.edges.len();
        record.obligation = obligation;
        Ok(())
    }
    fn seed(&mut self, native: &NativeState) -> GcResult<()> {
        for node in native
            .values
            .tracked_objects()
            .iter()
            .filter_map(std::rc::Weak::upgrade)
        {
            self.seed_weak(Node::Object(node))?;
        }
        for node in native
            .values
            .arrays
            .iter()
            .filter_map(std::rc::Weak::upgrade)
        {
            self.seed_weak(Node::Array(node))?;
        }
        for node in native
            .values
            .tables
            .iter()
            .filter_map(std::rc::Weak::upgrade)
        {
            if Node::LEAF_TABLES {
                if node.try_borrow_mut().is_err() { return Err("managed value is borrowed"); }
            } else {
                self.seed_weak(Node::Table(node))?;
            }
        }
        for node in native
            .values
            .iterators
            .iter()
            .filter_map(std::rc::Weak::upgrade)
        {
            self.seed_weak(Node::Iterator(node))?;
        }
        for node in native
            .asynchronous
            .cells
            .iter()
            .filter_map(CellRef::upgrade)
        {
            if Node::LEAF_CELLS {
                if node.try_borrow_mut().is_err() { return Err("managed value is borrowed"); }
            } else {
                self.seed_weak(Node::Cell(node))?;
            }
        }
        for node in native
            .asynchronous
            .closures
            .iter()
            .filter_map(std::rc::Weak::upgrade)
        {
            if Node::callable_candidate(&node) {
                self.seed_weak(Node::Callable(node))?;
            }
        }
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        for node in native.generators.frames.iter().filter_map(std::rc::Weak::upgrade) {self.seed_weak(Node::Generator(node))?;}
        for node in &native.asynchronous.promises {
            self.intern(Node::Promise(node.clone()), true)?;
        }
        Ok(())
    }
    fn trace(&mut self) -> GcResult<()> {
        let mut current = 0;
        while current < self.nodes.len() {
            if self.nodes[current].start != usize::MAX {
                current += 1;
                continue;
            }
            // This extra pin ends before reference counts are inspected.
            let node = self.nodes[current].node.as_ref().unwrap().clone();
            let start = self.edges.len();
            let obligation = node.visit(|target| self.edge(target))?;
            self.nodes[current].start = start;
            self.nodes[current].end = self.edges.len();
            self.nodes[current].obligation = obligation;
            current += 1;
        }
        for id in 0..self.nodes.len() {
            let record = &mut self.nodes[id];
            let internal = record
                .incoming
                .checked_add(record.registry_holds)
                .and_then(|v| v.checked_add(1))
                .ok_or("cycle collector reference accounting overflow")?;
            let count = record.node.as_ref().unwrap().strong_count();
            if count < internal {
                return Err("cycle collector reference accounting mismatch");
            }
            if count > internal || record.obligation {
                record.marked = true;
                self.queue.push(id);
            }
        }
        let mut cursor = 0;
        while cursor < self.queue.len() {
            let id = self.queue[cursor];
            cursor += 1;
            for edge in self.nodes[id].start..self.nodes[id].end {
                let target = self.edges[edge];
                if !self.nodes[target].marked {
                    self.nodes[target].marked = true;
                    self.queue.push(target);
                }
            }
        }
        Ok(())
    }
    fn reclaim(&mut self, native: &mut NativeState) -> GcResult<usize> {
        // Check every borrow before the first mutation. Owner-only execution and
        // the absence of application finalizers keep the remaining phase atomic.
        if self
            .nodes
            .iter()
            .any(|record| !record.node.as_ref().unwrap().writable())
        {
            return Err("managed value is borrowed");
        }
        let count = self.nodes.iter().filter(|record| !record.marked).count();
        if count != 0 {
            // Clearing a cycle can drop the last owner of a settled promise.
            // Cover collections before an await as well as between two jobs.
            native.asynchronous.forget_discard_proof();
        }
        for record in &self.nodes {
            if !record.marked {
                record.node.as_ref().unwrap().clear();
            }
        }
        native.asynchronous.promises.retain(|promise| {
            self.ids
                .get(&(6, Rc::as_ptr(promise) as usize))
                .is_none_or(|id| self.nodes[*id].marked)
        });
        // Mutable outgoing edges are now severed. Release remaining immutable
        // ownership in topological order rather than recursively dropping chains.
        for record in &mut self.nodes {
            record.incoming = 0;
        }
        for id in 0..self.nodes.len() {
            if !self.nodes[id].marked && self.nodes[id].node.as_ref().unwrap().immutable() {
                for edge in self.nodes[id].start..self.nodes[id].end {
                    let target = self.edges[edge];
                    if !self.nodes[target].marked {
                        self.nodes[target].incoming += 1;
                    }
                }
            }
        }
        self.queue.clear();
        for id in 0..self.nodes.len() {
            if !self.nodes[id].marked && self.nodes[id].incoming == 0 {
                self.queue.push(id);
            }
        }
        let mut cursor = 0;
        while cursor < self.queue.len() {
            let id = self.queue[cursor];
            cursor += 1;
            let node = self.nodes[id].node.take().unwrap();
            if node.immutable() {
                for edge in self.nodes[id].start..self.nodes[id].end {
                    let target = self.edges[edge];
                    if !self.nodes[target].marked {
                        self.nodes[target].incoming -= 1;
                        if self.nodes[target].incoming == 0 {
                            self.queue.push(target);
                        }
                    }
                }
            }
            drop(node);
        }
        Ok(count)
    }
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
impl NativeState {
    fn generator_gc_stats(&self)->(usize,u64) {
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        { (self.generators.frames.len(),self.generators.allocations) }
        #[cfg(not(any(not(target_os="espidf"),feature="generators")))]
        {(0,0)}
    }
    fn tracked_gc_nodes(&self) -> usize {
        self.values.tracked_objects().len()
            + self.values.arrays.len()
            + self.values.tables.len()
            + self.values.iterators.len()
            + self.asynchronous.cells.len()
            + self.asynchronous.closures.len()
            + self.asynchronous.promises.len()
            + self.generator_gc_stats().0
    }
    fn gc_allocations(&self) -> u64 {
        self.values
            .allocations
            .saturating_add(self.asynchronous.allocations)
            .saturating_add(self.generator_gc_stats().1)
    }
    /// No collection decision can change before the next managed allocation
    /// or pressure request.
    #[inline(always)]
    pub(super) fn gc_quiet(&self) -> bool {
        #[cfg(not(target_os = "espidf"))]
        match self.gc.omission {
            Omission::Retained => {}
            Omission::Complete => return true,
            Omission::Promises => return !self.gc_requested(),
        }
        let requests = self.values.gc_requested.0.get()
            + self.asynchronous.gc_requested.0.get()
            + self.buffers.gc_requested.0.get();
        self.gc.quiet_low.wrapping_sub(self.gc_low_allocations()).wrapping_sub(requests) as i32 > 0
    }
    #[inline(always)]
    fn gc_low_allocations(&self) -> u32 {
        (self.values.allocations as u32)
            .wrapping_add(self.asynchronous.allocations as u32)
            .wrapping_add(self.generator_gc_stats().1 as u32)
    }
    #[inline(always)]
    pub(super) fn collect_cycles_if_needed(&mut self) -> bool {
        !self.gc_quiet() && self.collect_cycles_when_due()
    }
    #[cold]
    #[inline(never)]
    pub(super) fn collect_cycles_when_due(&mut self) -> bool {
        #[cfg(not(target_os = "espidf"))]
        if self.gc.omission != Omission::Retained {
            return self.release_settled_promises();
        }
        let allocations = self.gc_allocations();
        let count = self.tracked_gc_nodes();
        let containers = self.values.container_slots();
        let nodes = [
            self.asynchronous.cells.len(),
            self.asynchronous.closures.len(),
            self.asynchronous.promises.len(),
            self.generator_gc_stats().0,
        ]
        .into_iter()
        .fold(0, usize::max);
        // Being close to a node quota does not itself mean the graph changed.
        // Retry that pressure only after another allocation; otherwise every
        // managed read on a large, fully reachable heap would rescan it.
        let node_pressure = allocations != self.gc.attempted_at
            && (containers >= CONTAINER_PRESSURE || nodes >= NODE_PRESSURE);
        let mut pressure = self.gc_requested() || node_pressure;
        let since = allocations.saturating_sub(self.gc.attempted_at);
        let interval = self.gc.interval();
        // A long interval must not let the texts of dead cycles pile up.
        let full = interval > ALLOCATION_INTERVAL
            && (pressure || since >= ALLOCATION_INTERVAL)
            && self.owner_retained_storage_bound() >= self.gc.full_at
            && self.owner_retained_storage_bytes() >= self.gc.full_at;
        // Close to a quota every allocation can ask for a collection. A graph
        // that needs milliseconds answers only a part of these requests.
        if pressure
            && !full
            && self.gc.survivors > MAX_NODES
            && self.gc.postponed < self.gc.survivors / 512
        {
            self.gc.postponed += 1;
            self.clear_gc_requests();
            pressure = false;
        }
        if count == 0 || !pressure && !full && (count < 64 || since < interval) {
            // No graph to reclaim. Consume the value pressure notification
            // so a full heap of scalar leaves stays quiet between allocations.
            // A new allocation at pressure signals again, and a promotion
            // advances the tracked count against the updated headroom.
            if count == 0 {
                self.values.gc_requested.set(false);
            }
            // Every tracked list grows by at most one entry per managed
            // allocation (including a leaf promotion). All container additions
            // raise gc_requested at the pressure mark. The attempt count
            // changes only by collecting. Until `allocations` reaches the
            // window's end, no node threshold, count or interval rule can
            // change this decision; pressure flags are checked on every call.
            let headroom = CONTAINER_PRESSURE
                .saturating_sub(containers)
                .min(NODE_PRESSURE.saturating_sub(nodes))
                .max(1);
            let mut due = self.gc.attempted_at.saturating_add(interval);
            if interval > ALLOCATION_INTERVAL {
                due = due.min(allocations.saturating_add(ALLOCATION_INTERVAL));
            }
            let skipping =
                due.max(allocations.saturating_add(64usize.saturating_sub(count) as u64));
            // A saturated count leaves an empty window.
            let window = if allocations < self.gc.attempted_at {
                0
            } else {
                skipping.min(allocations.saturating_add(headroom as u64)) - allocations
            };
            self.gc.quiet_low = self.gc_low_allocations().wrapping_add(window as u32);
            return false;
        }
        self.collect_cycles().reclaimed_nodes != 0
    }
    pub(super) fn collect_cycles(&mut self) -> CollectionStats {
        #[cfg(not(target_os = "espidf"))]
        if self.gc.omission != Omission::Retained {
            return CollectionStats::default();
        }
        self.gc.quiet_low = self.gc_low_allocations();
        self.gc.attempted_at = self.gc_allocations();
        self.gc.attempts = self.gc.attempts.saturating_add(1);
        self.clear_gc_requests();
        // Reclaimed cycles lower the exact figure; rescan at the next use.
        self.values.forget_storage_bound();
        let mut graph = Graph::new(self.tracked_gc_nodes());
        let result = graph
            .seed(self)
            .and_then(|_| graph.trace())
            .and_then(|_| graph.reclaim(self));
        let stats = CollectionStats {
            scanned_nodes: graph.nodes.len(),
            reclaimed_nodes: result.unwrap_or(0),
            scratch_bytes: graph.scratch_bytes(),
            deferred: result.is_err(),
            reason: result.err(),
        };
        drop(graph);
        if stats.deferred {
            self.gc.deferred = self.gc.deferred.saturating_add(1);
        } else {
            self.gc.completed = self.gc.completed.saturating_add(1);
            self.gc.reclaimed = self
                .gc
                .reclaimed
                .saturating_add(stats.reclaimed_nodes as u64);
            self.values.prune_objects();
            self.values.arrays.retain(|v| v.strong_count() > 0);
            self.values.tables.retain(|v| v.strong_count() > 0);
            self.values.iterators.retain(|v| v.strong_count() > 0);
            self.asynchronous.cells.clean();
            self.asynchronous.closures.clean();
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            self.generators.frames.clean();
        }
        self.gc.survivors = self.tracked_gc_nodes();
        self.gc.postponed = 0;
        if self.gc.interval() > ALLOCATION_INTERVAL {
            let bytes = self.owner_retained_storage_bytes();
            self.gc.full_at = bytes + super::MAX_STRING_STORAGE_BYTES.saturating_sub(bytes) / 4;
        }
        self.gc.peak_scratch = self.gc.peak_scratch.max(stats.scratch_bytes);
        self.gc.last = stats;
        stats
    }
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector",
    not(feature = "fixed-promise-pressure"))))]
impl NativeState {
    #[inline(always)]
    fn gc_requested(&self) -> bool {
        self.values.gc_requested.0.get()
            | self.asynchronous.gc_requested.0.get()
            | self.buffers.gc_requested.0.get() != 0
    }
    fn clear_gc_requests(&mut self) {
        self.values.gc_requested.set(false);
        self.asynchronous.gc_requested.set(false);
        self.buffers.gc_requested.set(false);
    }
    // Without a collector, a settled promise that nothing else owns would
    // keep its value until the next promise replaces it.
    #[cfg(any(not(target_os = "espidf"), feature = "fixed-promise-pressure"))]
    #[cold]
    #[inline(never)]
    fn release_settled_promises(&mut self) -> bool {
        self.clear_gc_requests();
        let released = self.asynchronous.release_settled_promises();
        if released {
            self.values.forget_storage_bound();
        }
        released
    }
}
// Only the builder selects this, from the complete proof. Lifecycle cleanup
// and the weak quota registries stay.
#[cfg(all(target_os = "espidf", feature = "fixed-no-cycle-collector"))]
impl NativeState {
    #[inline(always)]
    pub(super) fn gc_quiet(&self) -> bool {
        #[cfg(feature = "fixed-promise-pressure")]
        return !self.gc_requested();
        #[cfg(not(feature = "fixed-promise-pressure"))]
        true
    }
    #[inline(always)]
    pub(super) fn collect_cycles_if_needed(&mut self) -> bool {
        !self.gc_quiet() && self.collect_cycles_when_due()
    }
    #[inline(always)]
    pub(super) fn collect_cycles_when_due(&mut self) -> bool {
        #[cfg(feature = "fixed-promise-pressure")]
        return self.release_settled_promises();
        #[cfg(not(feature = "fixed-promise-pressure"))]
        false
    }
}

#[cfg(all(target_os = "espidf", feature = "fixed-no-cycle-collector"))]
impl Runtime {
    #[inline(always)]
    pub fn collect_cycles(&mut self) -> CollectionStats {
        CollectionStats::default()
    }
    pub fn memory_statistics(&self) -> MemoryStatistics {
        MemoryStatistics {
            managed_bytes: self.native.retained_storage_bytes(),
            binary_bytes: self.native.buffers.storage_bytes(),
            tracked_nodes: self.native.values.tracked_objects().len()
                + self.native.asynchronous.promises.len(),
            ..MemoryStatistics::default()
        }
    }
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
impl Runtime {
    /// Collect unreachable managed cycles on this runtime's execution owner.
    /// Native resources, other threads and pending asynchronous work stay rooted.
    pub fn collect_cycles(&mut self) -> CollectionStats {
        self.native.collect_cycles()
    }
    pub fn memory_statistics(&self) -> MemoryStatistics {
        MemoryStatistics {
            managed_bytes: self.native.retained_storage_bytes(),
            binary_bytes: self.native.buffers.storage_bytes(),
            tracked_nodes: self.native.tracked_gc_nodes(),
            collection_attempts: self.native.gc.attempts,
            collections_completed: self.native.gc.completed,
            collections_deferred: self.native.gc.deferred,
            reclaimed_nodes: self.native.gc.reclaimed,
            last_collection: self.native.gc.last,
            peak_scratch_bytes: self.native.gc.peak_scratch,
        }
    }
}

#[cfg(all(test, not(target_os = "espidf")))]
#[test]
fn quiet_window_is_exact_where_the_low_words_wrap_or_the_counts_saturate() {
    let low = u64::from(u32::MAX);
    for (values, promises, generators) in [
        (0, 0, 0), (1, 2, 3), (1 << 31, 0, 0), ((1 << 31) - 20, 0, 0), (low, 1, 2), (low - 20, 0, 0),
        (low - 8, low - 8, 0), (low << 7, 5, low), (u64::MAX, 1, 0), (u64::MAX, u64::MAX, u64::MAX),
        (u64::MAX - 1, 1, 1), (u64::MAX - 40, 1, 0), (0, 1, u64::MAX - 2),
    ] {
        let mut native = NativeState::default();
        native.values.allocations = values;
        native.asynchronous.allocations = promises;
        native.generators.allocations = generators;
        let start = native.gc_allocations();
        native.collect_cycles();
        assert!(!native.gc_quiet());
        // An empty heap is quiet for 64 allocations, or up to saturation.
        assert!(!native.collect_cycles_if_needed());
        for step in 0..=3 * ALLOCATION_INTERVAL {
            let open = start.saturating_add(step) < start.saturating_add(ALLOCATION_INTERVAL);
            assert_eq!(native.gc_quiet(), open, "{values} {promises} {generators} {step}");
            let count = match step % 3 {
                0 => &mut native.values.allocations,
                1 => &mut native.asynchronous.allocations,
                _ => &mut native.generators.allocations,
            };
            *count = count.saturating_add(1);
        }
    }
}

#[cfg(all(test, not(target_os = "espidf")))]
#[test]
fn pending_requests_close_the_quiet_window_at_every_reachable_distance() {
    let mut native = NativeState::default();
    let allocations = 7u32;
    native.values.allocations = allocations.into();
    // Any distance a poll can see: the longest window, and 2^29 - 1
    // allocations made by one operation after the window closed.
    for distance in [1 << 17, 1, 0, -1, -64, 1 - (1 << 29)] {
        native.gc.quiet_low = allocations.wrapping_add_signed(distance);
        for pending in 0..8 {
            native.values.gc_requested.set(pending & 1 != 0);
            native.asynchronous.gc_requested.set(pending & 2 != 0);
            native.buffers.gc_requested.set(pending & 4 != 0);
            assert_eq!(native.gc_requested(), pending != 0);
            assert_eq!(native.gc_quiet(), distance > 0 && pending == 0, "{distance} {pending}");
        }
    }
}

#[cfg(all(test, not(target_os = "espidf")))]
#[test]
fn quiet_window_stays_open_until_a_managed_allocation_or_pressure() {
    let mut native = NativeState::default();
    native.asynchronous.allocations = 1;
    native.gc.quiet_low = 2;
    for _ in 0..1000 {
        native.asynchronous.register_private_wait().unwrap();
        assert!(native.gc_quiet());
    }
    native.values.gc_requested.set(true);
    assert!(!native.gc_quiet());
    native.values.gc_requested.set(false);
    native.asynchronous.gc_requested.set(true);
    assert!(!native.gc_quiet());
    native.asynchronous.gc_requested.set(false);
    native.buffers.gc_requested.set(true);
    assert!(!native.gc_quiet());
    // A complete omission ignores pressure. Promises keep the request open.
    native.gc.omission = Omission::Complete;
    assert!(native.gc_quiet());
    native.gc.omission = Omission::Promises;
    assert!(!native.gc_quiet());
    assert!(!native.collect_cycles_if_needed());
    assert!(native.gc_quiet());
    native.gc.omission = Omission::Retained;
    native.buffers.gc_requested.set(false);
    let _promise = native.asynchronous.promise().unwrap();
    assert!(!native.gc_quiet());
    assert_eq!((native.gc.quiet_low, native.gc_allocations()), (2, 2));
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
#[cfg(test)]
#[path = "gc_tests.rs"]
mod tests;

impl NativeState {
    pub(super) fn release_managed_values(&mut self) {
        // Teardown invalidates this entire owner, unlike ordinary collection.
        // Pin the bounded registered cells/callbacks while severing every mutable
        // edge. No graph traversal, edge budget or scheduler reachability is
        // needed, so even a previously deferred graph is cleaned up.
        let cells: Vec<_> = self
            .asynchronous
            .cells
            .iter()
            .filter_map(std::rc::Weak::upgrade)
            .collect();
        let mut callbacks: Vec<_> = self
            .asynchronous
            .closures
            .iter()
            .filter_map(std::rc::Weak::upgrade)
            .collect();
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        self.generators.clear();
        self.values.clear();
        for cell in &cells {
            *cell.borrow_mut() = Value::Undefined;
        }
        for promise in &self.asynchronous.promises {
            promise.borrow_mut().clear();
        }
        self.asynchronous.tasks.clear();
        self.asynchronous.clear_jobs();
        self.asynchronous.promises.clear();
        self.asynchronous.cells.clear();
        self.asynchronous.closures.clear();
        drop(cells);
        // A callback captures only older ones for good. So drop the newest pins
        // first, which keeps the destruction independent of the chain depth.
        while let Some(callback) = callbacks.pop() {
            drop(callback);
        }
        // Any remaining callbacks have outside owners; their values remain owned,
        // with this runtime's mutable storage already invalidated.
    }
}
