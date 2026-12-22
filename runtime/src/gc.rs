// SilicTS bounded owner-thread cycle collection. Project license not selected.
// Ordinary acyclic values retain their reference-counted fast path. Collection
// subtracts known owning edges from Rc counts; every outside owner is a root.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
use super::object_shapes::LocalMap;
use super::{ErrorValue, NativeState, Runtime, Value};
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
use super::{async_state, collections, values};
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
use std::cell::RefCell;
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
use std::mem::size_of;
use std::rc::Rc;

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
const MAX_NODES: usize = 4096;
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
const MAX_EDGES: usize = 32768;
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
const MAX_SCRATCH_BYTES: usize = 512 * 1024;
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
const ALLOCATION_INTERVAL: u64 = 64;
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
pub(super) const CONTAINER_PRESSURE: usize = 1008;

// All whole-program proofs permit these UVM40 leaf operations. Buffer
// selectors 58..=80 only read numeric lanes or search bytes. No stored
// application edge can be created. Keep selector 56 and future selectors
// out of the proof, even on a cold path.
#[cfg(not(target_os = "espidf"))]
fn acyclic_buffer(selector: usize) -> bool {
    matches!(selector, 0..=55 | 57..=80)
}

// PrimitiveList (219) owns only numeric words. Reverse search (225) and
// numeric parsing (226..=235) never retain an argument or call user code.
#[cfg(not(target_os = "espidf"))]
fn acyclic_numeric_value(selector: usize) -> bool {
    matches!(selector, 219 | 225..=235)
}

// A positive proof for the fixed firmware builder, derived only from the
// fully verified host package. Neither a stripped image nor names or register
// hints establish this property. Unknown operations always retain collection.
#[cfg(not(target_os = "espidf"))]
impl super::Package {
    pub(super) fn acyclic_collector_proof(&self) -> bool {
        self.collector_proof_kind().is_some()
    }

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

    // Widgets, bindings, event tables and the display are roots. They may own
    // heap values, including a bound handler closure, but no heap value can
    // name one of them. An edge from a root never closes a cycle, so each
    // proof below still holds. It covers every handler and binding body.
    pub(super) fn screen_roots(&self) -> bool {
        use super::native::Import;
        !self.widgets.is_empty() || !self.bindings.is_empty() || !self.events.is_empty()
            || self.native_imports.iter()
                .any(|i| matches!(i, Import::DisplayBrightness | Import::UiBindEvent))
            || self.hardware.as_ref().is_some_and(|h| h.display.is_some() || h.touch.is_some())
    }

    pub(super) fn collector_proof_kind(&self) -> Option<&'static str> {
        use super::native::Import;
        let leaf = |v: &Value| matches!(v, Value::Null | Value::Undefined | Value::Bool(_)
            | Value::Number(_) | Value::Primitive(..) | Value::String(_));
        if !matches!(self.identity, super::aot::Identity::Checked(_, true))
            || self.startup.is_none()
            || self.functions.is_empty()
            // Layout descriptors are immutable. Even if STRUCT_NEW falls
            // back to an ordinary object, its prototype and fields can only
            // refer to older nodes. A later traced field store needs a
            // separate proof that it cannot create a reference cycle.
            || !self.constants().iter().all(|v| leaf(v) || matches!(v, Value::RecordLayout(_) | Value::JsonSchema(_)))
            || !self.states.iter().all(|s| leaf(&s.initial))
            || self.on_data.iter().flatten().any(Option::is_some)
            || !self.hardware.as_ref().is_some_and(|h| {
                h.audio.is_none() && h.interrupts.is_empty() && h.peripherals.is_empty()
                    && h.uarts.iter().all(|u| u.on_readable.is_none())
            })
            // Match resolved variants, never Import::eq (which compares names).
            || !self.native_imports.iter().all(|import| {
                matches!(import, Import::ClockMicroseconds | Import::SchedulerYield
                    | Import::DisplayBrightness | Import::UiBindEvent)
            })
        {
            return None;
        }
        let mut simple = !self.constants().iter().any(|v| matches!(v, Value::JsonSchema(_)));
        let mut data = true;
        let mut records = true;
        let mut descriptors = false;
        for (id, f) in self.functions.iter().enumerate() {
            // Startup can own an implicit completion. It is never a register,
            // and no await, adoption, or user promise is possible here. A
            // scalar return is retired by Scheduler::prune_promises alone.
            if (f.is_async && Some(id) != self.startup)
                || f.is_generator || (Some(id) == self.startup && f.captures != 0)
                // A receiver is just another input. Only admit synchronous
                // noncapturing methods whose receiver is an actual parameter.
                || (f.receives_this && (Some(id) == self.startup || f.captures != 0 || f.arity == 0))
                || f.rest_index.is_some() || f.fixed.is_some()
                || f.code.is_empty() || f.code.len() != f.instruction_count {
                return None;
            }
            // All proofs cover whole programs. Mixing the rules at
            // individual sites would allow an arbitrary write into an array
            // constructed in a different function.
            simple = simple && !f.receives_this && f.captures == 0 && f.code.iter().all(|op| match op.opcode {
                // Scalar core, logging, direct verified calls, clocks,
                // primitive operations, checkpoints and typed boundaries.
                0..=18 | 30..=33 | 35 | 48..=49 | 60 | 65..=70 => true,
                // No source of ordinary arrays, callbacks, cells or user
                // promises. Views retain only their backing and dense
                // lists accept only numbers. No store can close a cycle.
                // Keep an explicit upper bound on the buffer ABI as well.
                54 => acyclic_buffer(op.b),
                55 => acyclic_numeric_value(op.b)
                    || matches!(op.b, 6 | 7 | 12 | 13 | 32..=44 | 96..=115 | 211..=213),
                72..=73 | 81..=84 => true,
                74 => (op.c >> 16) & 255 != 13,
                _ => false,
            });
            if records {
                for op in &f.code {
                    descriptors |= op.opcode == 55 && matches!(op.b, 20 | 24 | 26..=29 | 218);
                    if acyclic_data_instruction(self, f, op) { continue; }
                    data = false;
                    if !matches!(op.opcode, 39 | 82)
                        && !(op.opcode == 55 && matches!(op.b, 2 | 6 | 9 | 11 | 20 | 24 | 162 | 168))
                        && !(op.opcode == 74 && (op.c >> 16) & 255 == 13)
                    {
                        records = false;
                        break;
                    }
                }
            }
            if !simple && !records { return None; }
        }
        if simple { return Some("acyclic-v1"); }
        let leaf_kind = if descriptors { "acyclic-descriptors-v1" } else { "acyclic-data-v1" };
        if data { return Some(leaf_kind); }
        match acyclic_record_graph(self)? {
            // Constants, copy chains and closed callbacks can prove that
            // even a dynamically represented store has no outgoing edges.
            (false, false) => Some(leaf_kind),
            // Keep the record and descriptor proofs separate. Descriptors
            // can be installed on a record, including through an alias.
            _ if descriptors => None,
            (true, _) => Some("acyclic-storage-v1"),
            _ => Some("acyclic-records-v1"),
        }
    }
}

// Record origins crossing a control-flow join must agree for every writer,
// including cold arms, back edges and implicit parameter/catch definitions.
// A bounded number of rounds propagates copies. Unresolved chains are
// unknown, never optimistic. A local assignment can still refine a slot
// until the next alternate entry.
#[cfg(not(target_os = "espidf"))]
#[derive(Clone, Copy, PartialEq, Eq)]
enum Origin { Unknown, Leaf, Record(usize) }

#[cfg(not(target_os = "espidf"))]
fn stable_origins(f: &super::Function) -> Option<Vec<Origin>> {
    use Origin::*;
    let mut known = vec![Unknown; f.registers];
    for _ in 0..4 {
        let mut defs = vec![None; f.registers];
        defs.get_mut(..f.arity)?.fill(Some(Unknown));
        for handler in &f.handlers { *defs.get_mut(handler.register)? = Some(Unknown); }
        for op in &f.code {
            let Some(dst) = super::writes(op) else { continue; };
            let source = match op.opcode {
                0 => Leaf,
                // A PrimitiveList owns only numeric words.
                55 if op.b == 219 => Leaf,
                3 | 69 => *known.get(op.b)?,
                // acyclic_data_instruction already checked the target
                // and capture count. No inputs means no outgoing edges.
                36 if super::arguments(op.c, f.registers)?.is_empty() => Leaf,
                72 => Record(op.b),
                _ => Unknown,
            };
            let slot = defs.get_mut(dst)?;
            if *slot.get_or_insert(source) != source { *slot = Some(Unknown); }
        }
        let mut changed = false;
        for (slot, def) in known.iter_mut().zip(defs) {
            let next = def.unwrap_or(Unknown);
            changed |= *slot != next;
            *slot = next;
        }
        if !changed { break; }
    }
    Some(known)
}

// Only a verified array, cell, Map or Set can acquire a non-scalar
// storage edge here. Every target must be a record whose entire reachable
// subgraph consists of records and leaves. In particular a record cannot
// point back to any of these containers, even through its prototype.
#[cfg(not(target_os = "espidf"))]
fn acyclic_record_graph(package: &super::Package) -> Option<(bool, bool)> {
    use Origin::*;
    let mut storage = false;
    let constants = package.constants();
    let mut edges = vec![Vec::new(); constants.len()];
    let mut incoming = vec![0usize; constants.len()];
    let mut count = 0usize;
    let mut edge = |owner: usize, value: Origin| -> Option<()> {
        match value {
            Leaf => {}
            Unknown => return None,
            Record(target) => {
                if owner == target || count == MAX_EDGES { return None; }
                count += 1;
                edges.get_mut(owner)?.push(target);
                *incoming.get_mut(target)? += 1;
            }
        }
        Some(())
    };
    for f in &package.functions {
        let slots = f.register_reps.as_deref().filter(|r| r.len() == f.registers)?;
        let mut origins = vec![Unknown; f.registers];
        let mut entries = vec![false; f.code.len()];
        for op in &f.code {
            if matches!(op.opcode, 14 | 15) { *entries.get_mut(op.c)? = true; }
        }
        for handler in &f.handlers { *entries.get_mut(handler.catch_pc)? = true; }
        let stable = if entries.contains(&true) { stable_origins(f)? } else { Vec::new() };
        for (pc, op) in f.code.iter().enumerate() {
            if entries[pc] { origins.copy_from_slice(&stable); }
            let read = |r: usize| match slots.get(r) {
                Some(rep) if rep.managed() => origins.get(r).copied().unwrap_or(Unknown),
                Some(_) => Leaf,
                None => Unknown,
            };
            let mut store = |reg| match read(reg) {
                Record(_) => { storage = true; Some(()) }
                Leaf => Some(()),
                Unknown => None,
            };
            let result = match op.opcode {
                // The package predicate allows only scalar or immutable
                // descriptor constants, none with an application edge.
                0 => { constants.get(op.b)?; Leaf }
                3 | 69 => read(op.b),
                // The capture vector is immutable. Constants and closures
                // with only leaf inputs cannot point back at the receiver.
                // A CELL is never a leaf, even when its initial value is.
                36 if super::arguments(op.c, f.registers)?.all(|r| read(r) == Leaf) => Leaf,
                72 => {
                    let Value::RecordLayout(layout) = constants.get(op.b)? else { return None; };
                    let inputs = super::struct_inputs(op.c, f.registers)?;
                    if inputs.len() != layout.len() + 1 { return None; }
                    for input in inputs { edge(op.b, read(input))?; }
                    Record(op.b)
                }
                39 => { store(op.b)?; Unknown }
                82 => { store(op.c)?; Unknown }
                55 if op.b == 219 => Leaf,
                55 if matches!(op.b, 2 | 20 | 24) => {
                    // Property setters store only their value. Accessor
                    // descriptors store both callbacks. Never allow a record
                    // here. In particular a real class stores a reference
                    // back to the constructor on its own prototype.
                    let args = super::arguments(op.c, f.registers)?;
                    if !matches!((op.b, args.len()), (2, 3) | (20, 4 | 6) | (24, 6)) ||
                        !args.skip(2).take(if op.b == 20 { 2 } else { 1 }).all(|r| read(r) == Leaf)
                    {
                        return None;
                    }
                    Unknown
                }
                55 if matches!(op.b, 6 | 9 | 11 | 162 | 168) => {
                    let skip = if op.b == 11 { 3 } else { 1 };
                    let args = super::arguments(op.c, f.registers)?;
                    if args.len() < skip { return None; }
                    for source in args.skip(skip) { store(source)?; }
                    Unknown
                }
                74 if (op.c >> 16) & 255 == 13 => {
                    let source = read(op.a);
                    if !matches!(source, Leaf) {
                        let Record(owner) = read(op.b) else { return None; };
                        edge(owner, source)?;
                    }
                    Unknown
                }
                _ => Unknown,
            };
            if let Some(dst) = super::writes(op) { *origins.get_mut(dst)? = result; }
        }
    }

    // Iterative topological elimination also detects cycles spanning cold
    // branches, different functions and mutually recursive declarations.
    let mut ready = incoming.iter().enumerate().filter_map(|(i, n)| (*n == 0).then_some(i)).collect::<Vec<_>>();
    while let Some(owner) = ready.pop() {
        for &target in &edges[owner] {
            incoming[target] -= 1;
            if incoming[target] == 0 { ready.push(target); }
        }
    }
    incoming.iter().all(|n| *n == 0).then_some((storage, count != 0))
}

// With ordinary containers, new owners may reference only earlier values.
// A subsequent write must remove an edge or store a verified scalar. This
// excludes even a single unproved map key, array append or object write.
#[cfg(not(target_os = "espidf"))]
fn acyclic_data_instruction(
    package: &super::Package, f: &super::Function, op: &super::Instruction,
) -> bool {
    let Some(slots) = f.register_reps.as_deref().filter(|r| r.len() == f.registers) else {
        return false;
    };
    let leaf = |index: usize| slots.get(index).is_some_and(|r| !r.managed());
    let stores = |skip| super::arguments(op.c, f.registers)
        .is_some_and(|range| range.len() >= skip && range.skip(skip).all(leaf));
    match op.opcode {
        0..=18 | 23..=28 | 30..=33 | 35 | 48..=53 | 60 | 65..=70 => true,
        // A closure snapshots existing owners in a fresh immutable capture
        // vector. A new cell can likewise point only backwards. Exclude
        // even one dynamic cell write anywhere, including a self-capturing
        // function assigned after declaration. No promise, timer, bound
        // method, external callable or generator can enter this program.
        36 => package.functions.get(op.b).is_some_and(|target| {
            Some(op.b) != package.startup && !target.is_async && !target.is_generator
                && super::arguments(op.c, f.registers)
                    .is_some_and(|args| args.len() == target.captures)
        }),
        // Call windows, including an explicit receiver and spread arguments,
        // introduce no persistent edge. The proof covers every callee.
        37 | 38 | 40 | 56..=58 => true,
        39 => leaf(op.b),
        54 => acyclic_buffer(op.b),
        55 => acyclic_numeric_value(op.b) || match op.b {
            // set, push/unshift, splice and map/set insertion. Map keys
            // are also owners. The leading receiver is never stored.
            2 => (op.c >> 16) == 3 && stores(2),
            // CLASS allocates a fresh owner pointing to its initializer,
            // prototype and base. Its only write to an existing prototype
            // is a scalar tag. DEFINE is proved separately, never implied.
            26 => super::arguments(op.c, f.registers)
                .is_some_and(|args| matches!(args.len(), 3 | 4)),
            27..=29 | 218 => super::arguments(op.c, f.registers)
                .is_some_and(|args| args.len() == 1),
            6 | 9 | 162 | 168 => stores(1),
            11 => stores(3),
            // Fresh containers, scalar operations, reads, enumeration,
            // removal and reordering cannot add an edge to an older owner.
            0..=1 | 3..=5 | 7..=8 | 10 | 12..=16 | 18..=19 | 21 | 23 | 25
            | 32..=44 | 47..=48 | 64..=79 | 96..=115 | 128..=129 | 132
            | 160..=161 | 163..=167 | 169..=179 | 208..=217 => true,
            _ => false,
        },
        72..=73 | 81 | 83..=84 => true,
        // Scalar FIELD_SET enforces its own kind. Traced fields can also
        // store the receiver itself, so check the source register (a).
        74 => (op.c >> 16) & 255 != 13 || leaf(op.a),
        82 => leaf(op.c),
        _ => false,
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
    pub(super) acyclic: bool,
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

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
type GcResult<T> = Result<T, &'static str>;
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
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
    fn value(value: &Value) -> Option<Self> {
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
#[derive(Default)]
struct Graph {
    nodes: Vec<Record>,
    // Owner-local addresses need no keyed hash. Capacity growth, and with it
    // the scratch figure the collector limits and reports, is unchanged.
    ids: LocalMap<(u8, usize), usize>,
    edges: Vec<usize>,
    queue: Vec<usize>,
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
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
            .filter_map(std::rc::Weak::upgrade)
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
            + self.asynchronous.promise_count()
            + self.generator_gc_stats().0
    }
    fn gc_allocations(&self) -> u64 {
        self.values
            .allocations
            .saturating_add(self.asynchronous.allocations)
            .saturating_add(self.generator_gc_stats().1)
    }
    /// Only predict skips inside the existing window. A slow poll can
    /// change the next boundary even if it reclaims nothing.
    #[inline(always)]
    pub(super) fn gc_quiet_after(&self, additional: u64) -> bool {
        #[cfg(not(target_os = "espidf"))]
        if self.gc.acyclic {
            return true;
        }
        let counts = [self.values.allocations, self.asynchronous.allocations, self.generator_gc_stats().1, additional];
        let high = |n: u64| (n >> 32) as u32;
        // Every managed operation polls here. While all counters fit one
        // word, a carry means the sum has already passed the boundary.
        let quiet = if counts.iter().fold(high(self.gc.quiet_until), |bits, &n| bits | high(n)) == 0 {
            counts.iter().try_fold(0u32, |sum, &n| sum.checked_add(n as u32))
                .is_some_and(|n| n < self.gc.quiet_until as u32)
        } else {
            self.gc_quiet_wide(counts)
        };
        quiet && !self.gc_requested()
    }
    // Overflow saturates to u64::MAX, which is never inside a quiet window.
    #[cold]
    #[inline(never)]
    fn gc_quiet_wide(&self, counts: [u64; 4]) -> bool {
        counts.iter().try_fold(0u64, |sum, &n| sum.checked_add(n)).is_some_and(|n| n < self.gc.quiet_until)
    }
    #[inline(always)]
    fn gc_requested(&self) -> bool {
        self.values.gc_requested.get() || self.asynchronous.gc_requested.get() || self.buffers.gc_requested
    }

    // Inclusive count of private waits before the next mandatory collection
    // check. On a proven scalar backedge each wait adds exactly one logical
    // allocation and nothing can advance any other allocation counter. The
    // pressure flags remain live even while reusing this bound.
    #[inline(always)]
    pub(super) fn gc_scalar_await_window(&self, remaining: u16) -> u16 {
        #[cfg(not(target_os = "espidf"))]
        if self.gc.acyclic {
            // There is no collection boundary in an acyclic image. The caller
            // still clamps this allowance to the remaining owner jobs.
            return if remaining != 0 { remaining } else { u16::MAX };
        }
        if self.gc_requested() {
            return 0;
        }
        if remaining != 0 {
            debug_assert!(self.gc_quiet_after(u64::from(remaining)));
            return remaining;
        }
        self.gc.quiet_until.saturating_sub(self.gc_allocations()).saturating_sub(1)
            .min(u64::from(u16::MAX)) as u16
    }
    #[inline(always)]
    pub(super) fn collect_cycles_if_needed(&mut self) -> bool {
        !self.gc_quiet_after(0) && self.collect_cycles_when_due()
    }
    #[cold]
    #[inline(never)]
    fn collect_cycles_when_due(&mut self) -> bool {
        let allocations = self.gc_allocations();
        let count = self.tracked_gc_nodes();
        let containers = self.values.container_slots();
        // Being close to a node quota does not itself mean the graph changed.
        // Retry that pressure only after another allocation; otherwise every
        // managed read on a large, fully reachable heap would rescan it.
        let node_pressure = allocations != self.gc.attempted_at
            && (containers >= CONTAINER_PRESSURE
                || self.asynchronous.cells.len() >= 248
                || self.asynchronous.closures.len() >= 248
                || self.asynchronous.promise_count() >= 248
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
            let headroom = [
                CONTAINER_PRESSURE.saturating_sub(containers),
                248usize.saturating_sub(self.asynchronous.cells.len()),
                248usize.saturating_sub(self.asynchronous.closures.len()),
                248usize.saturating_sub(self.asynchronous.promise_count()),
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
        #[cfg(not(target_os = "espidf"))]
        if self.gc.acyclic {
            return CollectionStats::default();
        }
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
            self.values.prune_objects();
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
// Only the builder's proven acyclic subset selects this. Preserve
// lifecycle cleanup and account for ordinary objects and startup.
#[cfg(all(target_os = "espidf", feature = "fixed-no-cycle-collector"))]
impl NativeState {
    #[inline(always)]
    pub(super) fn gc_quiet_after(&self, _additional: u64) -> bool {
        true
    }
    #[inline(always)]
    pub(super) fn gc_scalar_await_window(&self, remaining: u16) -> u16 {
        // Same as an acyclic package on the host. No per-job GC refill.
        if remaining != 0 { remaining } else { u16::MAX }
    }
    #[inline(always)]
    pub(super) fn collect_cycles_if_needed(&mut self) -> bool {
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
                + self.native.asynchronous.promise_count(),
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
fn repeat_await_window_stops_before_gc_boundary_and_on_pressure() {
    let mut native = NativeState::default();
    native.asynchronous.allocations = 1;
    native.gc.quiet_until = 6;
    let mut remaining = native.gc_scalar_await_window(0);
    assert_eq!(remaining, 4);
    while remaining > 0 {
        assert_eq!(native.gc_scalar_await_window(0), remaining);
        assert_eq!(native.gc_scalar_await_window(remaining), remaining);
        assert!(native.gc_quiet_after(u64::from(remaining)));
        assert!(!native.gc_quiet_after(u64::from(remaining) + 1));
        native.values.gc_requested.set(true);
        assert_eq!(native.gc_scalar_await_window(remaining), 0);
        native.values.gc_requested.set(false);
        native.asynchronous.gc_requested.set(true);
        assert_eq!(native.gc_scalar_await_window(remaining), 0);
        native.asynchronous.gc_requested.set(false);
        native.buffers.gc_requested = true;
        assert_eq!(native.gc_scalar_await_window(remaining), 0);
        native.buffers.gc_requested = false;
        native.asynchronous.allocations += 1;
        remaining -= 1;
    }
    assert_eq!(native.gc_scalar_await_window(0), 0);
    native.gc.quiet_until = u64::MAX;
    assert_eq!(native.gc_scalar_await_window(0), u16::MAX);
    native.asynchronous.allocations = u64::MAX;
    assert_eq!(native.gc_scalar_await_window(0), 0);
    native.gc.acyclic = true;
    assert_eq!(native.gc_scalar_await_window(0), u16::MAX);
    assert_eq!(native.gc_scalar_await_window(7), 7);
}

#[cfg(all(test, not(target_os = "espidf")))]
#[test]
fn quiet_check_matches_saturating_allocation_counts() {
    let mut native = NativeState::default();
    let limits = [0, 1, u64::from(u32::MAX), 1 << 32, u64::MAX - 1, u64::MAX];
    for (values, promises, generators) in [
        (0, 0, 0), (1, 2, 3), (u64::from(u32::MAX), 1, 2),
        (u64::MAX, 1, 0), (u64::MAX - 1, 1, 1), (0, 1, u64::MAX - 2),
    ] {
        native.values.allocations = values;
        native.asynchronous.allocations = promises;
        native.generators.allocations = generators;
        for limit in limits {
            native.gc.quiet_until = limit;
            for additional in limits {
                let expected = native.gc_allocations().saturating_add(additional) < limit;
                assert_eq!(native.gc_quiet_after(additional), expected);
            }
        }
    }
}

#[cfg(all(test, not(target_os = "espidf")))]
#[test]
fn repeat_gc_gate_respects_the_next_allocation_and_pressure() {
    let mut native = NativeState::default();
    native.asynchronous.allocations = 1;
    native.gc.quiet_until = 3;
    assert!(native.gc_quiet_after(1));
    assert!(!native.gc_quiet_after(2));
    assert!(!native.gc_quiet_after(u64::MAX));
    native.values.gc_requested.set(true);
    assert!(!native.gc_quiet_after(1));
    native.values.gc_requested.set(false);
    native.asynchronous.gc_requested.set(true);
    assert!(!native.gc_quiet_after(1));
    native.asynchronous.gc_requested.set(false);
    native.buffers.gc_requested = true;
    assert!(!native.gc_quiet_after(1));
    native.gc.acyclic = true;
    assert!(native.gc_quiet_after(u64::MAX));
    assert_eq!((native.gc.quiet_until, native.gc_allocations()), (3, 1));
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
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
            promise.borrow_mut().clear();
        }
        self.asynchronous.tasks.clear();
        self.asynchronous.clear_jobs();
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
