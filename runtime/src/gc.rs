// SilicTS bounded owner-thread cycle collection. Project license not selected.
// Ordinary acyclic values retain their reference-counted fast path. Collection
// subtracts known owning edges from Rc counts; every outside owner is a root.
use super::object_shapes::LocalMap;
use super::{async_state, collections, values, ErrorValue, NativeState, Runtime, Value};
use std::cell::RefCell;
use std::mem::size_of;
use std::rc::Rc;

const MAX_NODES: usize = 4096;
const MAX_EDGES: usize = 32768;
const MAX_SCRATCH_BYTES: usize = 512 * 1024;
const ALLOCATION_INTERVAL: u64 = 64;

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
#[derive(Default)]
pub(super) struct State {
    attempted_at: u64,
    // Below this managed allocation count, and with no pressure flag set, the
    // collection rule cannot start a collection (see collect_cycles_if_needed).
    quiet_until: u64,
    pub attempts: u64,
    pub completed: u64,
    pub deferred: u64,
    pub reclaimed: u64,
    pub last: CollectionStats,
    pub peak_scratch: usize,
}

type GcResult<T> = Result<T, &'static str>;
#[derive(Clone)]
enum Node {
    Object(Rc<RefCell<values::Object>>),
    Array(Rc<RefCell<values::Array>>),
    Table(Rc<RefCell<collections::Table>>),
    Iterator(Rc<RefCell<collections::Iterator>>),
    Cell(Rc<RefCell<Value>>),
    Callable(Rc<async_state::Callable>),
    Promise(Rc<RefCell<async_state::Promise>>),
    Error(Rc<ErrorValue>),
    #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
    Generator(Rc<RefCell<super::generator_state::Generator>>),
}
impl Node {
    fn value(value: &Value) -> Option<Self> {
        Some(match value {
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            Value::Generator(value) => Self::Generator(value.clone()),
            Value::Object(value) => Self::Object(value.clone()),
            Value::Array(value) => Self::Array(value.clone()),
            Value::Map(value) | Value::Set(value) => Self::Table(value.clone()),
            Value::Iterator(value) => Self::Iterator(value.clone()),
            Value::Cell(value) => Self::Cell(value.clone()),
            Value::Callable(value) => Self::Callable(value.clone()),
            Value::Promise(value) => Self::Promise(value.clone()),
            Value::Error(value) => Self::Error(value.clone()),
            _ => return None,
        })
    }
    fn key(&self) -> (u8, usize) {
        match self {
            Self::Object(v) => (0, Rc::as_ptr(v) as usize),
            Self::Array(v) => (1, Rc::as_ptr(v) as usize),
            Self::Table(v) => (2, Rc::as_ptr(v) as usize),
            Self::Iterator(v) => (3, Rc::as_ptr(v) as usize),
            Self::Cell(v) => (4, Rc::as_ptr(v) as usize),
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
            Self::Cell(v) => Rc::strong_count(v),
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
    fn visit(&self, mut visitor: impl FnMut(Node) -> GcResult<()>) -> GcResult<bool> {
        let mut value = |value: &Value| -> GcResult<()> {
            if let Some(node) = Self::value(value) {
                visitor(node)?;
            }
            Ok(())
        };
        match self {
            Self::Object(v) => {
                let v = v.try_borrow().map_err(|_| "managed value is borrowed")?;
                for property in &v.properties {
                    value(&property.value)?;
                    value(&property.getter)?;
                    value(&property.setter)?;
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
                let v = v.try_borrow().map_err(|_| "managed value is borrowed")?;
                match &v.state {
                    async_state::Settlement::Fulfilled(result)
                    | async_state::Settlement::Rejected(result) => value(result)?,
                    async_state::Settlement::Adopt(next) => {
                        drop(value);
                        visitor(Self::Promise(next.clone()))?;
                    }
                    async_state::Settlement::Pending => {}
                }
                // The scheduler owns adoption processing and unhandled rejection
                // reporting. Preserve these obligations until it retires them.
                return Ok(matches!(v.state, async_state::Settlement::Adopt(_))
                    || (!v.handled && matches!(v.state, async_state::Settlement::Rejected(_))));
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
            Self::Promise(v) => v.borrow_mut().state = async_state::Settlement::Pending,
            Self::Callable(_) | Self::Error(_) => {}
        }
    }
}
struct Record {
    node: Option<Node>,
    incoming: usize,
    registry_holds: usize,
    start: usize,
    end: usize,
    marked: bool,
    obligation: bool,
}
#[derive(Default)]
struct Graph {
    nodes: Vec<Record>,
    // Owner-local addresses need no keyed hash. Capacity growth, and with it
    // the scratch figure the collector limits and reports, is unchanged.
    ids: LocalMap<(u8, usize), usize>,
    edges: Vec<usize>,
    queue: Vec<usize>,
}
impl Graph {
    fn scratch_bytes(&self) -> usize {
        self.nodes.capacity() * size_of::<Record>()
            + self.edges.capacity() * size_of::<usize>()
            + self.queue.capacity() * size_of::<usize>()
            + self.ids.capacity() * (size_of::<((u8, usize), usize)>() + 2)
    }
    fn check_scratch(&self) -> GcResult<()> {
        if self.scratch_bytes() > MAX_SCRATCH_BYTES {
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
        if self.nodes.len() >= MAX_NODES {
            return Err("cycle collector node limit");
        }
        if self.nodes.len() == self.nodes.capacity() {
            self.nodes
                .try_reserve_exact(64)
                .map_err(|_| "cycle collector allocation failed")?;
            self.ids
                .try_reserve(64)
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
            start: 0,
            end: 0,
            marked: false,
            obligation: false,
        });
        self.ids.insert(key, id);
        Ok(id)
    }
    fn edge(&mut self, target: Node) -> GcResult<()> {
        if self.edges.len() >= MAX_EDGES {
            return Err("cycle collector edge limit");
        }
        if self.edges.len() == self.edges.capacity() {
            self.edges
                .try_reserve_exact(256)
                .map_err(|_| "cycle collector allocation failed")?;
        }
        let id = self.intern(target, false)?;
        self.check_scratch()?;
        self.nodes[id].incoming += 1;
        self.edges.push(id);
        Ok(())
    }
    fn seed(&mut self, native: &NativeState) -> GcResult<()> {
        for node in native
            .values
            .objects
            .iter()
            .filter_map(std::rc::Weak::upgrade)
        {
            self.intern(Node::Object(node), false)?;
        }
        for node in native
            .values
            .arrays
            .iter()
            .filter_map(std::rc::Weak::upgrade)
        {
            self.intern(Node::Array(node), false)?;
        }
        for node in native
            .values
            .tables
            .iter()
            .filter_map(std::rc::Weak::upgrade)
        {
            self.intern(Node::Table(node), false)?;
        }
        for node in native
            .values
            .iterators
            .iter()
            .filter_map(std::rc::Weak::upgrade)
        {
            self.intern(Node::Iterator(node), false)?;
        }
        for node in native
            .asynchronous
            .cells
            .iter()
            .filter_map(std::rc::Weak::upgrade)
        {
            self.intern(Node::Cell(node), false)?;
        }
        for node in native
            .asynchronous
            .closures
            .iter()
            .filter_map(std::rc::Weak::upgrade)
        {
            self.intern(Node::Callable(node), false)?;
        }
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        for node in native.generators.frames.iter().filter_map(std::rc::Weak::upgrade) {self.intern(Node::Generator(node),false)?;}
        for node in &native.asynchronous.promises {
            self.intern(Node::Promise(node.clone()), true)?;
        }
        Ok(())
    }
    fn trace(&mut self) -> GcResult<()> {
        let mut current = 0;
        while current < self.nodes.len() {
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
impl NativeState {
    fn generator_gc_stats(&self)->(usize,u64) {
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        { (self.generators.frames.len(),self.generators.allocations) }
        #[cfg(not(any(not(target_os="espidf"),feature="generators")))]
        {(0,0)}
    }
    fn tracked_gc_nodes(&self) -> usize {
        self.values.objects.len()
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
    /// The GC boundary of ordinary-value instructions. Inside the quiet window
    /// it costs one comparison and three flag loads.
    #[inline(always)]
    pub(super) fn collect_cycles_if_needed(&mut self) -> bool {
        if self.gc_allocations() < self.gc.quiet_until
            && !self.values.gc_requested.get()
            && !self.asynchronous.gc_requested.get()
            && !self.buffers.gc_requested
        {
            return false;
        }
        self.collect_cycles_when_due()
    }
    #[cold]
    #[inline(never)]
    fn collect_cycles_when_due(&mut self) -> bool {
        let allocations = self.gc_allocations();
        let count = self.tracked_gc_nodes();
        let containers = self.values.objects.len()
            + self.values.arrays.len()
            + self.values.tables.len()
            + self.values.iterators.len();
        // Being close to a node quota does not itself mean the graph changed.
        // Retry that pressure only after another allocation; otherwise every
        // managed read on a large, fully reachable heap would rescan it.
        let node_pressure = allocations != self.gc.attempted_at
            && (containers >= 1008
                || self.asynchronous.cells.len() >= 248
                || self.asynchronous.closures.len() >= 248
                || self.asynchronous.promises.len() >= 248
                || self.generator_gc_stats().0 >= 248);
        let pressure = self.values.gc_requested.get()
            || self.asynchronous.gc_requested.get()
            || self.buffers.gc_requested
            || node_pressure;
        if count == 0
            || !pressure
                && (count < 64
                    || allocations.saturating_sub(self.gc.attempted_at) < ALLOCATION_INTERVAL)
        {
            // Every tracked list grows by at most one entry per managed
            // allocation and otherwise only shrinks, and the attempt count
            // changes only by collecting. Until `allocations` reaches the
            // window's end, no node threshold, count or interval rule can
            // change this decision; pressure flags are checked on every call.
            let headroom = [
                1008usize.saturating_sub(containers),
                248usize.saturating_sub(self.asynchronous.cells.len()),
                248usize.saturating_sub(self.asynchronous.closures.len()),
                248usize.saturating_sub(self.asynchronous.promises.len()),
                248usize.saturating_sub(self.generator_gc_stats().0),
            ]
            .into_iter()
            .min()
            .unwrap_or(0)
            .max(1);
            let skipping = self
                .gc
                .attempted_at
                .saturating_add(ALLOCATION_INTERVAL)
                .max(allocations.saturating_add(64usize.saturating_sub(count) as u64));
            self.gc.quiet_until = if allocations < self.gc.attempted_at {
                0
            } else {
                skipping.min(allocations.saturating_add(headroom as u64))
            };
            return false;
        }
        self.collect_cycles().reclaimed_nodes != 0
    }
    pub(super) fn collect_cycles(&mut self) -> CollectionStats {
        self.gc.quiet_until = 0;
        self.gc.attempted_at = self.gc_allocations();
        self.gc.attempts = self.gc.attempts.saturating_add(1);
        self.values.gc_requested.set(false);
        self.asynchronous.gc_requested.set(false);
        self.buffers.gc_requested = false;
        // Reclaimed cycles lower the exact figure; rescan at the next use.
        self.values.forget_storage_bound();
        let mut graph = Graph::default();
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
            self.values.objects.retain(|v| v.strong_count() > 0);
            self.values.arrays.retain(|v| v.strong_count() > 0);
            self.values.tables.retain(|v| v.strong_count() > 0);
            self.values.iterators.retain(|v| v.strong_count() > 0);
            self.asynchronous.cells.retain(|v| v.strong_count() > 0);
            self.asynchronous.closures.retain(|v| v.strong_count() > 0);
        }
        self.gc.peak_scratch = self.gc.peak_scratch.max(stats.scratch_bytes);
        self.gc.last = stats;
        stats
    }
}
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

#[cfg(test)]
#[path = "gc_tests.rs"]
mod tests;

// AggregateError links are immutable, so an oversized chain can outlive a
// deferred collection pass. Release unique Error-to-Error links iteratively even
// during reset/fatal cleanup, where the regular graph scratch limits do not apply.
impl Drop for ErrorValue {
    fn drop(&mut self) {
        let mut next = self.errors.take();
        while let Some(Value::Error(error)) = next {
            match Rc::try_unwrap(error) {
                Ok(mut error) => next = error.errors.take(),
                Err(shared) => {
                    drop(shared);
                    return;
                }
            }
        }
    }
}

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
            .map(Some)
            .collect();
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        self.generators.clear();
        self.values.clear();
        for cell in &cells {
            *cell.borrow_mut() = Value::Undefined;
        }
        for promise in &self.asynchronous.promises {
            promise.borrow_mut().state = async_state::Settlement::Pending;
        }
        self.asynchronous.tasks.clear();
        self.asynchronous.timers.clear();
        self.asynchronous.reactions.clear();
        self.asynchronous.promises.clear();
        self.asynchronous.cells.clear();
        self.asynchronous.closures.clear();
        drop(cells);
        // Direct immutable callback chains cannot form cycles without one of
        // the mutable links cleared above. Drop parent pins before child pins,
        // keeping callback destruction bounded independently of chain depth.
        loop {
            let mut released = false;
            for callback in &mut callbacks {
                if callback
                    .as_ref()
                    .is_some_and(|callback| Rc::strong_count(callback) == 1)
                {
                    drop(callback.take());
                    released = true;
                }
            }
            if !released {
                break;
            }
        }
        // Any remaining pins have outside owners; their values remain owned,
        // with this runtime's mutable storage already invalidated.
    }
}
