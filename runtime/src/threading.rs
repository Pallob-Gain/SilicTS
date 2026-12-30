// SilicTS explicit application threads and bounded synchronized storage.
// Project license not selected. Managed Rc graphs never cross OS threads.
use super::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const MAX_THREADS: usize = 8;
const MAX_HANDLES: usize = 128;
const MAX_DATA: usize = 4096;
const MAX_SHARED_BYTES: usize = 65536;
const MAX_GRAPH: usize = 512;
// Plain data trees sent through Shared, Signal, SignalQueue and worker results.
const MAX_TREE_NODES: usize = 512;
const MAX_TREE_DEPTH: usize = 32;
const MAX_TREE_BYTES: usize = 16 * 1024;
// Transport and accounting charge for each container, element and field.
const TREE_NODE_BYTES: usize = 16;
const WAIT_SLICE: Duration = Duration::from_millis(10);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Operation {
    Spawn,
    Join,
    RequestStop,
    ShouldStop,
    Sleep,
    Yield,
    SharedCreate,
    SharedRead,
    SharedWrite,
    SharedLock,
    SharedUnlock,
    MutexCreate,
    MutexLock,
    MutexUnlock,
    NotifyCreate,
    NotifyNotify,
    NotifyWait,
    SignalCreate,
    SignalSignal,
    SignalWait,
    QueueCreate,
    QueuePush,
    QueuePop,
    QueueClose,
    NotifyNext,
    SignalNext,
    QueueReceive,
    QueueSend,
}
const OPERATIONS: &[(Operation, &str, usize)] = &[
    (Operation::Spawn, "silicts.thread.spawn", 3),
    (Operation::Join, "silicts.thread.join", 1),
    (Operation::RequestStop, "silicts.thread.requestStop", 1),
    (Operation::ShouldStop, "silicts.thread.shouldStop", 0),
    (Operation::Sleep, "silicts.thread.sleep", 1),
    (Operation::Yield, "silicts.thread.yield", 0),
    (Operation::SharedCreate, "silicts.thread.shared.create", 1),
    (Operation::SharedRead, "silicts.thread.shared.read", 1),
    (Operation::SharedWrite, "silicts.thread.shared.write", 2),
    (Operation::SharedLock, "silicts.thread.shared.lock", 2),
    (Operation::SharedUnlock, "silicts.thread.shared.unlock", 1),
    (Operation::MutexCreate, "silicts.thread.mutex.create", 0),
    (Operation::MutexLock, "silicts.thread.mutex.lock", 2),
    (Operation::MutexUnlock, "silicts.thread.mutex.unlock", 1),
    (Operation::NotifyCreate, "silicts.thread.notify.create", 0),
    (Operation::NotifyNotify, "silicts.thread.notify.notify", 1),
    (Operation::NotifyWait, "silicts.thread.notify.wait", 2),
    (Operation::SignalCreate, "silicts.thread.signal.create", 0),
    (Operation::SignalSignal, "silicts.thread.signal.signal", 2),
    (Operation::SignalWait, "silicts.thread.signal.wait", 2),
    (Operation::QueueCreate, "silicts.thread.queue.create", 1),
    (Operation::QueuePush, "silicts.thread.queue.push", 3),
    (Operation::QueuePop, "silicts.thread.queue.pop", 2),
    (Operation::QueueClose, "silicts.thread.queue.close", 1),
    // Promise forms of the waits above: they never block the calling thread.
    (Operation::NotifyNext, "silicts.thread.notify.next", 1),
    (Operation::SignalNext, "silicts.thread.signal.next", 1),
    (Operation::QueueReceive, "silicts.thread.queue.receive", 1),
    (Operation::QueueSend, "silicts.thread.queue.send", 2),
];
impl Operation {
    pub const fn lookup(name: &str, version: usize) -> Option<Self> {
        let mut i = 0;
        while version == 1 && i < OPERATIONS.len() {
            let (operation, key, _) = OPERATIONS[i];
            if crate::native::same_name(key, name) { return Some(operation); }
            i += 1;
        }
        None
    }
    pub fn name(self) -> &'static str {
        OPERATIONS.iter().find(|(o, _, _)| *o == self).unwrap().1
    }
    pub fn arity(self) -> usize {
        OPERATIONS.iter().find(|(o, _, _)| *o == self).unwrap().2
    }
}

#[derive(Clone, Debug)]
enum Data {
    Undefined,
    Null,
    Number(f64),
    Primitive(super::primitives::Primitive),
    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
    BigInt(u8, Vec<u8>),
    #[cfg(any(not(target_os = "espidf"), all(feature = "json-decode", not(feature = "fixed-aot"))))]
    JsonSchema(Vec<u8>),
    #[cfg(any(not(target_os = "espidf"), all(feature = "json-decode", feature = "fixed-aot")))]
    FixedJsonSchema(&'static aot::FixedJsonSchema),
    #[cfg(any(not(target_os = "espidf"), all(feature = "regexp", not(feature = "fixed-aot"))))]
    RegExpProgram(Vec<u8>),
    #[cfg(any(not(target_os = "espidf"), all(feature = "regexp", feature = "fixed-aot")))]
    FixedRegExpProgram(&'static super::regexp::Program),
    #[cfg(any(not(target_os = "espidf"), all(feature = "packed-records", not(feature = "fixed-aot"))))]
    RecordLayout(Vec<(String, u8)>, u16),
    #[cfg(any(not(target_os = "espidf"), all(feature = "packed-records", feature = "fixed-aot")))]
    FixedRecordLayout(&'static super::record_layout::Layout),
    #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
    WellKnownSymbol(u8),
    Bool(bool),
    String(String),
    /// Immutable, linked UTF-8 and its precomputed metrics live for the
    /// whole program. No owner-local reference crosses the worker boundary.
    FixedText(crate::text::FixedString),
    Buffer(Vec<u8>),
    ByteView(Vec<u8>, usize),
    Date(f64),
    /// A copied plain array; None keeps a hole.
    Array(Vec<Option<Data>>),
    /// A copied plain object's own enumerable data properties, in order.
    Object(Vec<(String, Data)>),
    /// Plain arrays/objects frozen once and shared by every receiver.
    Frozen(super::frozen::Frozen),
}
/// Bounds one plain data tree while it is copied out of its owner's managed heap.
struct Tree {
    nodes: usize,
    bytes: usize,
    path: Vec<usize>,
}
impl Tree {
    fn charge(&mut self, bytes: usize) -> Result<()> {
        self.nodes += 1;
        self.bytes = self.bytes.saturating_add(bytes + TREE_NODE_BYTES);
        if self.nodes > MAX_TREE_NODES {
            return Err("thread data exceeds 512 values".into());
        }
        if self.bytes > MAX_TREE_BYTES {
            return Err("thread data exceeds 16384 bytes".into());
        }
        Ok(())
    }
    fn enter(&mut self, id: usize, depth: usize) -> Result<()> {
        if depth >= MAX_TREE_DEPTH {
            return Err("thread data nesting exceeds 32 levels".into());
        }
        if self.path.contains(&id) {
            return Err("thread data cannot contain a cycle".into());
        }
        self.path.push(id);
        Ok(())
    }
}
impl Data {
    fn text(text: &Str) -> Self {
        match text.as_fixed() {
            Some(literal) => Self::FixedText(literal),
            None => Self::String(text.as_str().to_owned()),
        }
    }

    // Immutable package constants are rebuilt for each worker owner. These
    // internal variants do not extend the ordinary message/capture data API.
    fn from_constant(value: &Value) -> Result<Self> {
        match value {
            Value::String(text) => Ok(Self::text(text)),
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
            Value::JsonSchema(schema) => {
                // A fixed worker only needs the immutable plan. Keep the wire
                // reader out of fixed firmware, including its worker path.
                #[cfg(any(not(target_os = "espidf"), feature = "fixed-aot"))]
                if let Some(plan) = schema.fixed() {
                    return Ok(Self::FixedJsonSchema(plan));
                }
                #[cfg(all(target_os = "espidf", feature = "fixed-aot"))]
                return Err("missing linked worker JSON schema".into());
                #[cfg(any(not(target_os = "espidf"), not(feature = "fixed-aot")))]
                Ok(Self::JsonSchema(schema.bytes().to_vec()))
            }
            #[cfg(any(not(target_os = "espidf"), all(feature = "regexp", feature = "fixed-aot")))]
            Value::RegExpProgram(super::regexp::ProgramRef::Fixed(program)) =>
                Ok(Self::FixedRegExpProgram(program)),
            #[cfg(all(target_os = "espidf", feature = "fixed-aot", feature = "regexp"))]
            Value::RegExpProgram(_) => Err("missing linked worker regular expression".into()),
            #[cfg(any(not(target_os = "espidf"), all(feature = "regexp", not(feature = "fixed-aot"))))]
            Value::RegExpProgram(program) => Ok(Self::RegExpProgram(program.encode())),
            #[cfg(any(not(target_os = "espidf"), all(feature = "packed-records", feature = "fixed-aot")))]
            Value::RecordLayout(super::record_layout::LayoutRef::Fixed(layout)) =>
                Ok(Self::FixedRecordLayout(layout)),
            #[cfg(all(target_os = "espidf", feature = "fixed-aot", feature = "packed-records"))]
            Value::RecordLayout(_) => Err("missing linked worker record layout".into()),
            #[cfg(any(not(target_os = "espidf"), all(feature = "packed-records", not(feature = "fixed-aot"))))]
            Value::RecordLayout(layout) => Ok(Self::RecordLayout(
                layout
                    .fields()
                    .iter()
                    .map(|field| (field.key.to_string(), field.kind))
                    .collect(),
                layout.class_id,
            )),
            #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
            Value::Symbol(id) => {
                if !(1..=2).contains(id) {
                    return Err("invalid immutable thread well-known Symbol".into());
                }
                Ok(Self::WellKnownSymbol(*id))
            }
            _ => Self::from_value(value),
        }
    }

    /// Transfer a scalar, bytes, a Date, or a tree of plain arrays and objects. Arrays and
    /// objects are frozen once into one immutable block that every receiver reads in place;
    /// a received block is shared again without copying. Trees holding typed-array views are
    /// copied instead, because their backing stores belong to each owner's buffer registry.
    fn from_value(value: &Value) -> Result<Self> {
        if matches!(value, Value::Array(_) | Value::Object(_) | Value::Frozen(_)) {
            if let Some(frozen) = super::frozen::freeze(value)? {
                return Ok(Self::Frozen(frozen));
            }
        } else if !matches!(value, Value::Date(_)) {
            return Self::leaf(value);
        }
        Self::tree(
            value,
            0,
            &mut Tree {
                nodes: 0,
                bytes: 0,
                path: Vec::new(),
            },
        )
    }
    fn tree(value: &Value, depth: usize, tree: &mut Tree) -> Result<Self> {
        match value {
            Value::Date(time) => {
                tree.charge(0)?;
                Ok(Self::Date(**time))
            }
            Value::Frozen(frozen) => {
                tree.charge(frozen.bytes())?;
                Ok(Self::Frozen(frozen.clone()))
            }
            Value::Array(reference) => {
                tree.enter(Rc::as_ptr(reference) as usize, depth)?;
                let array = reference.borrow();
                #[cfg(any(
                    not(target_os = "espidf"),
                    feature = "regexp",
                    feature = "iterator-protocols"
                ))]
                if array.named_properties.as_ref().is_some_and(|properties| {
                    properties.borrow().properties.len() != 0
                        || properties.borrow().symbol_storage_bytes() != 0
                }) {
                    return Err("arrays with named properties cannot cross threads".into());
                }
                tree.charge(0)?;
                let mut items = Vec::with_capacity(array.items.len().min(MAX_TREE_NODES));
                for item in &array.items {
                    items.push(match item {
                        Some(item) => Some(Self::tree(item, depth + 1, tree)?),
                        None => {
                            tree.charge(0)?;
                            None
                        }
                    });
                }
                tree.path.pop();
                Ok(Self::Array(items))
            }
            Value::Object(reference) => {
                tree.enter(Rc::as_ptr(reference) as usize, depth)?;
                let object = reference.borrow();
                #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                let symbols = object
                    .symbols
                    .as_ref()
                    .is_some_and(|properties| !properties.is_empty());
                #[cfg(not(any(not(target_os = "espidf"), feature = "iterator-protocols")))]
                let symbols = false;
                // Only object literals: a class instance, null-prototype object or
                // capability wrapper would lose its identity or behavior in a copy.
                if object.prototype.is_some()
                    || !object.has_implicit_prototype()
                    || !object.private.is_empty()
                    || symbols
                {
                    return Err("thread data supports plain objects and arrays, not class instances, Symbol keys or capabilities".into());
                }
                tree.charge(0)?;
                let mut fields = Vec::new();
                for property in &object.properties {
                    if property.accessor {
                        return Err("thread data cannot contain accessor properties".into());
                    }
                    if !property.enumerable {
                        continue;
                    }
                    tree.charge(property.key.len())?;
                    fields.push((
                        property.key.to_string(),
                        Self::tree(&property.value, depth + 1, tree)?,
                    ));
                }
                tree.path.pop();
                Ok(Self::Object(fields))
            }
            _ => {
                let data = Self::leaf(value)?;
                tree.charge(data.bytes())?;
                Ok(data)
            }
        }
    }
    fn leaf(value: &Value) -> Result<Self> {
        let length = match value {
            Value::String(v) => v.len(),
            Value::Buffer(v) => v.len(),
            Value::ByteView(v) if matches!(v.kind, 1 | 10 | 11..=20) => v.byte_length(),
            _ => 0,
        };
        if length > MAX_DATA {
            return Err("thread data exceeds 4096 bytes".into());
        }
        let data = match value {
            Value::Undefined => Self::Undefined,
            Value::Null => Self::Null,
            Value::Number(v) => Self::Number(*v),
            Value::Primitive(k, bits) => Self::Primitive(bits.unpack(*k)),
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            Value::BigInt(v) => {
                let (sign, bytes) = v.owned_bytes();
                Self::BigInt(sign, bytes)
            }
            Value::Bool(v) => Self::Bool(*v),
            // Charge the UTF-8 payload even when storage is immutable flash.
            Value::String(v) => Self::text(v),
            Value::Buffer(v) => Self::Buffer(v.to_vec()),
            Value::ByteView(view) if matches!(view.kind, 1 | 10 | 11..=20) => {
                Self::ByteView(buffers::bytes(value)?.as_ref().to_vec(), view.kind)
            }
            _ => return Err("thread data must be a scalar, copied bytes, a Date, or plain arrays and objects of them".into()),
        };
        if data.bytes() > MAX_DATA {
            return Err("thread data exceeds 4096 bytes".into());
        }
        Ok(data)
    }
    fn value(&self) -> Value {
        match self {
            Self::Undefined => Value::Undefined,
            Self::Null => Value::Null,
            Self::Number(v) => Value::Number(*v),
            Self::Primitive(v) => Value::primitive(*v),
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            Self::BigInt(sign, bytes) => Value::BigInt(
                super::bigint::BigInt::from_bytes(*sign, bytes).expect("validated thread BigInt"),
            ),
            #[cfg(any(not(target_os = "espidf"), all(feature = "json-decode", feature = "fixed-aot")))]
            Self::FixedJsonSchema(plan) => Value::JsonSchema(Rc::new(plan.instantiate())),
            #[cfg(any(not(target_os = "espidf"), all(feature = "json-decode", not(feature = "fixed-aot"))))]
            Self::JsonSchema(bytes) => Value::JsonSchema(Rc::new(
                crate::typed::decode::Schema::parse(bytes).expect("validated thread JSON schema"),
            )),
            #[cfg(any(not(target_os = "espidf"), all(feature = "regexp", feature = "fixed-aot")))]
            Self::FixedRegExpProgram(program) => Value::RegExpProgram(super::regexp::ProgramRef::Fixed(program)),
            #[cfg(any(not(target_os = "espidf"), all(feature = "regexp", not(feature = "fixed-aot"))))]
            Self::RegExpProgram(bytes) => Value::RegExpProgram(super::regexp::ProgramRef::local(
                super::regexp::Program::decode(bytes)
                    .expect("validated immutable thread RegExp program"),
            )),
            #[cfg(any(not(target_os = "espidf"), all(feature = "packed-records", feature = "fixed-aot")))]
            Self::FixedRecordLayout(layout) => Value::RecordLayout(super::record_layout::LayoutRef::Fixed(layout)),
            #[cfg(any(not(target_os = "espidf"), all(feature = "packed-records", not(feature = "fixed-aot"))))]
            Self::RecordLayout(fields, class_id) => Value::RecordLayout(super::record_layout::LayoutRef::new(
                super::record_layout::Layout::checked(fields.clone(), *class_id)
                    .expect("validated immutable thread record layout"),
            )),
            #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
            Self::WellKnownSymbol(id) => Value::Symbol(*id),
            Self::Bool(v) => Value::Bool(*v),
            Self::String(v) => Value::String(v.into()),
            Self::FixedText(literal) => Value::String(Str::fixed(literal)),
            Self::Buffer(v) | Self::ByteView(v, _) => Value::Buffer(Rc::from(v.clone())),
            Self::Date(time) => Value::Date(Rc::new(*time)),
            // One atomic increment, whatever the size of the shared block.
            Self::Frozen(frozen) => Value::Frozen(frozen.clone()),
            Self::Array(_) | Self::Object(_) => {
                unreachable!("thread data containers are rebuilt by restore")
            }
        }
    }
    fn restore(&self, native: &mut NativeState) -> Result<Value> {
        match self {
            Self::ByteView(bytes, kind) => {
                let other = native
                    .retained_storage_bytes()
                    .saturating_sub(native.buffers.storage_bytes());
                native.buffers.copy_bytes(bytes, *kind, other)
            }
            // Containers are new ordinary values on the receiving owner, charged to
            // its managed quota like any other allocation.
            Self::Array(items) => {
                let items = items
                    .iter()
                    .map(|item| item.as_ref().map(|item| item.restore(native)).transpose())
                    .collect::<Result<Vec<_>>>()?;
                let other = native.non_value_storage_bytes();
                native.values.new_array(items, other)
            }
            Self::Object(fields) => {
                let other = native.non_value_storage_bytes();
                let object = native.values.new_object(None, other)?;
                let Value::Object(reference) = &object else {
                    unreachable!()
                };
                for (key, data) in fields {
                    let value = data.restore(native)?;
                    let other = native.non_value_storage_bytes();
                    native.values.put(
                        reference,
                        values::Property::data(key.clone(), value),
                        other,
                    )?;
                }
                Ok(object)
            }
            _ => Ok(self.value()),
        }
    }
    fn bytes(&self) -> usize {
        match self {
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            Self::BigInt(_, v) => v.len(),
            #[cfg(any(not(target_os = "espidf"), all(feature = "json-decode", feature = "fixed-aot")))]
            Self::FixedJsonSchema(plan) => plan.wire.len(),
            #[cfg(any(not(target_os = "espidf"), all(feature = "json-decode", not(feature = "fixed-aot"))))]
            Self::JsonSchema(bytes) => bytes.len(),
            #[cfg(any(not(target_os = "espidf"), all(feature = "regexp", feature = "fixed-aot")))]
            Self::FixedRegExpProgram(program) => program.encoded_len(),
            #[cfg(any(not(target_os = "espidf"), all(feature = "regexp", not(feature = "fixed-aot"))))]
            Self::RegExpProgram(bytes) => bytes.len(),
            #[cfg(any(not(target_os = "espidf"), all(feature = "packed-records", feature = "fixed-aot")))]
            Self::FixedRecordLayout(layout) => layout.fields().iter().map(|field| field.key.len() + 3).sum::<usize>()
                + if layout.class_id == 0 { 0 } else { 2 },
            #[cfg(any(not(target_os = "espidf"), all(feature = "packed-records", not(feature = "fixed-aot"))))]
            Self::RecordLayout(fields, class_id) => fields.iter().map(|(key, _)| key.len() + 3).sum::<usize>()
                + if *class_id == 0 { 0 } else { 2 },
            Self::String(v) => v.len(),
            Self::FixedText(literal) => literal.utf8_len(),
            Self::Buffer(v) | Self::ByteView(v, _) => v.len(),
            Self::Frozen(frozen) => frozen.bytes(),
            Self::Array(items) => {
                TREE_NODE_BYTES
                    + items
                        .iter()
                        .map(|item| TREE_NODE_BYTES + item.as_ref().map_or(0, Data::bytes))
                        .sum::<usize>()
            }
            Self::Object(fields) => {
                TREE_NODE_BYTES
                    + fields
                        .iter()
                        .map(|(key, data)| TREE_NODE_BYTES + key.len() + data.bytes())
                        .sum::<usize>()
            }
            _ => 0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Shared,
    Mutex,
    Notify,
    Signal,
    Queue,
    Worker,
}
#[derive(Debug, Default)]
struct Resource {
    owner: Option<u64>,
    poisoned: bool,
    pending: bool,
    closed: bool,
    data: Option<Data>,
    queue: VecDeque<Data>,
    capacity: usize,
}
impl Resource {
    fn bytes(&self) -> usize {
        self.data.as_ref().map_or(0, Data::bytes)
            + self.queue.iter().map(Data::bytes).sum::<usize>()
    }
}
pub(super) struct Handle {
    group: Weak<Group>,
    kind: Kind,
    resource: Mutex<Resource>,
    wake: Condvar,
    worker: Option<Arc<Worker>>,
}
impl std::fmt::Debug for Handle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ThreadHandle")
            .field("kind", &self.kind)
            .finish()
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        if let Some(group) = self.group.upgrade() {
            let size = self
                .resource
                .get_mut()
                .unwrap_or_else(|e| e.into_inner())
                .bytes();
            group.bytes.fetch_sub(size as u32, Ordering::AcqRel);
        }
    }
}
struct Group {
    closed: AtomicBool,
    next: AtomicUsize,
    /// Shared payload bytes, at most `MAX_SHARED_BYTES`. A quota check of the
    /// owner reads this word at every admitted wait.
    bytes: AtomicU32,
    handles: Mutex<Vec<Weak<Handle>>>,
    workers: Mutex<Vec<Weak<Worker>>>,
    logs: Mutex<VecDeque<(&'static str, String)>>,
    log_bytes: AtomicUsize,
    fatal: Mutex<Option<String>>,
    has_fatal: AtomicU32,
    /// Controls of the owner and its workers. Their native checkpoints poll
    /// only that word, so a group failure must also reach each of them.
    controls: Mutex<Vec<crate::system::WeakControl>>,
    /// The host's owner wake-up, and how many joins and Promise waits the
    /// owner has pending. Workers wake it for their changes while that count
    /// is nonzero, and always for a log line, a fatal failure or a worker's
    /// exit.
    wake: std::sync::OnceLock<Wake>,
    owner_waits: AtomicUsize,
}
/// A host callback that ends the owner's idle wait early. It must be cheap,
/// must not block, and may run on any thread.
pub type Wake = Arc<dyn Fn() + Send + Sync>;
impl Group {
    fn new() -> Self {
        Self {
            closed: AtomicBool::new(false),
            next: AtomicUsize::new(1),
            bytes: AtomicU32::new(0),
            handles: Mutex::new(Vec::new()),
            workers: Mutex::new(Vec::new()),
            logs: Mutex::new(VecDeque::new()),
            log_bytes: AtomicUsize::new(0),
            fatal: Mutex::new(None),
            has_fatal: AtomicU32::new(0),
            controls: Mutex::new(Vec::new()),
            wake: std::sync::OnceLock::new(),
            owner_waits: AtomicUsize::new(0),
        }
    }
    /// Register an execution owner before it can run application code.
    fn watch(&self, control: &ExecutionControl) {
        let mut controls = self.controls.lock().unwrap_or_else(|e| e.into_inner());
        controls.retain(|c| c.upgrade().is_some());
        controls.push(control.downgrade());
        // A failure before this lock may have missed the new entry.
        if crate::system::acquire_word(&self.has_fatal) != 0 {
            control.interrupt();
        }
    }
    /// Publish a fatal failure to every owner of the group. The flag comes
    /// first: a checkpoint that sees its control word also finds the error.
    fn fail(&self, error: String) {
        *self.fatal.lock().unwrap_or_else(|e| e.into_inner()) = Some(error);
        self.has_fatal.store(1, Ordering::Release);
        let controls = self.controls.lock().unwrap_or_else(|e| e.into_inner());
        for control in controls.iter().filter_map(|c| c.upgrade()) {
            control.interrupt();
        }
    }
    /// Called after any change that can complete an owner join or wait, so
    /// the owner settles it now instead of at its next idle poll. A fatal
    /// worker failure always wakes it: the owner faults the application.
    fn wake_owner(&self) {
        if self.owner_waits.load(Ordering::Acquire) != 0
            || crate::system::acquire_word(&self.has_fatal) != 0
        {
            self.wake_now();
        }
    }
    fn wake_now(&self) {
        if let Some(wake) = self.wake.get() {
            wake();
        }
    }
    fn held(&self) -> usize {
        crate::system::acquire_word(&self.bytes) as usize
    }
    fn resize(&self, old: usize, new: usize) -> Result<()> {
        self.bytes
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |bytes| {
                (bytes as usize)
                    .checked_sub(old)
                    .and_then(|v| v.checked_add(new))
                    .filter(|v| *v <= MAX_SHARED_BYTES)
                    .map(|v| v as u32)
            })
            .map(|_| ())
            .map_err(|_| "shared thread payload exceeds 65536 bytes".into())
    }
    fn log(&self, level: &'static str, text: String) -> Result<()> {
        let mut logs = self.logs.lock().unwrap_or_else(|e| e.into_inner());
        if logs.len() >= 256 || self.log_bytes.load(Ordering::Acquire) + text.len() > 65536 {
            return Err("thread console queue limit exceeded (256 entries / 65536 bytes)".into());
        }
        self.log_bytes.fetch_add(text.len(), Ordering::AcqRel);
        logs.push_back((level, text));
        drop(logs);
        // The owner prints worker output; hosts may sleep until woken.
        self.wake_now();
        Ok(())
    }
    fn wake_all(&self) {
        let handles = self.handles.lock().unwrap_or_else(|e| e.into_inner());
        for handle in handles.iter().filter_map(Weak::upgrade) {
            handle.wake.notify_all();
        }
    }
}
#[derive(Clone, Debug)]
enum Outcome {
    Returned(Data),
    Thrown(Data),
    Error(String),
    Fatal(String),
    Stopped,
}
struct Worker {
    id: u64,
    stop: AtomicBool,
    control: ExecutionControl,
    outcome: Mutex<Option<Outcome>>,
    native: Mutex<Option<JoinHandle<()>>>,
    observed: AtomicBool,
    group: Weak<Group>,
    outcome_bytes: AtomicUsize,
}
impl Worker {
    fn finish(&self, mut outcome: Outcome, group: &Group) {
        let bytes = match &outcome {
            Outcome::Returned(data) | Outcome::Thrown(data) => data.bytes(),
            Outcome::Error(message) | Outcome::Fatal(message) => message.len(),
            Outcome::Stopped => 0,
        };
        if let Err(error) = group.resize(0, bytes) {
            group.fail(error.clone());
            outcome = Outcome::Fatal(error);
        } else {
            self.outcome_bytes.store(bytes, Ordering::Release);
        }
        *self.outcome.lock().unwrap_or_else(|e| e.into_inner()) = Some(outcome);
        group.wake_all();
        // Wake the owner once for every exit, not only for its joins and
        // waits: its poll reaps the finished thread and reports an unjoined
        // worker's failure.
        group.wake_now();
    }
    fn done(&self) -> bool {
        self.outcome
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }
    fn reap(&self) {
        let mut native = self.native.lock().unwrap_or_else(|e| e.into_inner());
        if native.as_ref().is_some_and(JoinHandle::is_finished) {
            if let Some(thread) = native.take() {
                let _ = thread.join();
            }
        }
    }
    fn finished(&self) -> bool {
        self.done()
            && self
                .native
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none()
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        if let Some(group) = self.group.upgrade() {
            let _ = group.resize(self.outcome_bytes.load(Ordering::Acquire), 0);
        }
    }
}

struct Program {
    identity: super::aot::Identity,
    functions: Vec<Function>,
    imports: native::ImportTable,
    constants: Vec<Data>,
    pool: Option<&'static dyn super::fixed_constants::WorkerPool>,
    compiled: Option<aot::CompiledProgram>,
    // Workers inherit the owner's budget. Mount rejects a nonzero budget for
    // fast-only native code, so a fast-only worker never sees one either.
    budget: u64,
}
#[derive(Default)]
pub(super) struct State {
    group: Option<Arc<Group>>,
    program: Option<Arc<Program>>,
    owner: u64,
    // Owner-local upper bound. Dropping a locked handle can leave it high.
    held: std::cell::Cell<u32>,
    current: Option<Arc<Worker>>,
    control: ExecutionControl,
    children: Vec<Arc<Worker>>,
    joins: Vec<(Arc<Worker>, Rc<RefCell<async_state::Promise>>)>,
    waits: VecDeque<Wait>,
}
/// A Promise wait (Notify.next, Signal.next, SignalQueue.receive/send) that
/// could not complete at once. The owner retries it without blocking each
/// time it polls, in registration order, so waits on one handle settle FIFO.
struct Wait {
    handle: Arc<Handle>,
    kind: WaitKind,
    promise: Rc<RefCell<async_state::Promise>>,
}
enum WaitKind {
    Notify,
    Signal,
    Receive,
    Send(SendPayload),
}
/// A blocked sender owns its payload charge until it transfers the message
/// to the queue. Dropping the wait refunds it even on cancellation or a trap
/// while poll_threads has temporarily taken the owner's pending waits.
struct SendPayload {
    data: Data,
    reservation: Option<Arc<Group>>,
}
impl SendPayload {
    fn new(data: Data) -> Self {
        Self {
            data,
            reservation: None,
        }
    }

    fn hold(&mut self, group: &Arc<Group>) -> Result<()> {
        if self.reservation.is_none() {
            let bytes = self.data.bytes();
            if bytes != 0 {
                group.resize(0, bytes)?;
                self.reservation = Some(group.clone());
            }
        }
        Ok(())
    }

    /// The caller has secured a queue slot. An immediate send charges here
    /// without taking an extra reference to the group. A waiting send must
    /// never release and reacquire its bytes while another owner can race it.
    fn enqueue(&mut self, group: &Group, queue: &mut VecDeque<Data>) -> Result<()> {
        debug_assert!(queue.len() < queue.capacity());
        if self.reservation.take().is_none() {
            let bytes = self.data.bytes();
            if bytes != 0 {
                group.resize(0, bytes)?;
            }
        }
        queue.push_back(std::mem::replace(&mut self.data, Data::Undefined));
        Ok(())
    }
}
impl Drop for SendPayload {
    fn drop(&mut self) {
        if let Some(group) = &self.reservation {
            let _ = group.resize(self.data.bytes(), 0);
        }
    }
}
enum Completion {
    Delivered(Data),
    Closed,
    ReservationFailed,
}
#[inline]
fn next_slot() -> usize {
    #[cfg(test)]
    return tests::NEXT_SLOTS.with(|count| count.replace(1));
    #[cfg(not(test))]
    1
}
impl Wait {
    /// One non-blocking attempt. `None` means keep waiting.
    fn attempt(&mut self, group: &Group) -> Result<Option<Completion>> {
        let handle = &self.handle;
        let mut resource = handle.resource.lock().unwrap_or_else(|e| e.into_inner());
        match &mut self.kind {
            WaitKind::Notify | WaitKind::Signal => {
                if !resource.pending {
                    return Ok(None);
                }
                resource.pending = false;
                let data = resource.data.take().unwrap_or(Data::Undefined);
                group.resize(data.bytes(), 0)?;
                Ok(Some(Completion::Delivered(data)))
            }
            WaitKind::Receive => {
                if let Some(data) = resource.queue.pop_front() {
                    group.resize(data.bytes(), 0)?;
                    // Room for a blocked or waiting sender.
                    handle.wake.notify_one();
                    group.wake_owner();
                    Ok(Some(Completion::Delivered(data)))
                } else if resource.closed {
                    Ok(Some(Completion::Closed))
                } else {
                    Ok(None)
                }
            }
            WaitKind::Send(value) => {
                if resource.closed {
                    return Ok(Some(Completion::Closed));
                }
                if resource.queue.len() >= resource.capacity {
                    return Ok(None);
                }
                if resource.queue.try_reserve(next_slot()).is_err() {
                    return Ok(Some(Completion::ReservationFailed));
                }
                value.enqueue(group, &mut resource.queue)?;
                handle.wake.notify_one();
                group.wake_owner();
                Ok(Some(Completion::Delivered(Data::Undefined)))
            }
        }
    }
    /// Whether a poll would settle this wait now.
    fn ready(&self) -> bool {
        let resource = self
            .handle
            .resource
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match self.kind {
            WaitKind::Notify | WaitKind::Signal => resource.pending,
            WaitKind::Receive => resource.closed || !resource.queue.is_empty(),
            WaitKind::Send(_) => resource.closed || resource.queue.len() < resource.capacity,
        }
    }
}
fn settle_wait(
    native: &mut NativeState,
    promise: &Rc<RefCell<async_state::Promise>>,
    completion: Completion,
) -> Result<()> {
    match completion {
        Completion::Delivered(data) => {
            let value = data.restore(native)?;
            async_state::settle(promise, value, false);
        }
        Completion::Closed => {
            async_state::settle(promise, error_value("SignalQueue is closed".into()), true)
        }
        Completion::ReservationFailed => native.asynchronous.reject_reservation(promise),
    }
    Ok(())
}
impl State {
    pub fn storage_bytes(&self) -> usize {
        self.group
            .as_ref()
            .map_or(0, |g| g.held())
    }
    pub fn pending(&self) -> bool {
        // A wait nothing can complete (no live worker, nothing queued) must not
        // keep a headless host alive; live workers already do.
        self.children.iter().any(|w| !w.finished())
            || !self.joins.is_empty()
            || self.waits.iter().any(Wait::ready)
            || self.owner == 0
                && self
                    .group
                    .as_ref()
                    .is_some_and(|g| !g.logs.lock().unwrap_or_else(|e| e.into_inner()).is_empty())
    }
    /// True while the owner must poll again without a wake: a finished
    /// worker's OS thread is still exiting before its join can settle, or
    /// before it can be reaped.
    pub fn owner_retry(&self) -> bool {
        self.joins.iter().any(|(worker, _)| worker.done())
            || self
                .children
                .iter()
                .any(|worker| worker.done() && !worker.finished())
    }
    /// True while a registered wait can settle now, or worker output or a
    /// fatal worker failure waits for the owner. A wait queued behind an
    /// earlier one on the same handle gets no wake of its own.
    pub fn owner_ready(&self) -> bool {
        self.waits.iter().any(Wait::ready)
            || self.owner == 0
                && self.group.as_ref().is_some_and(|g| {
                    crate::system::acquire_word(&g.has_fatal) != 0
                        || !g.logs.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
                })
    }
    pub fn worker(&self) -> bool {
        self.current.is_some()
    }
    /// Let workers know whether the owner has joins or waits to wake for.
    fn publish_waits(&self) {
        if let (0, Some(group)) = (self.owner, &self.group) {
            group
                .owner_waits
                .store(self.joins.len() + self.waits.len(), Ordering::Release);
        }
    }
    /// Configure an owner group that already holds a fatal worker failure.
    #[cfg(test)]
    pub(crate) fn fail_for_test(&mut self, message: &str) {
        let group = Arc::new(Group::new());
        group.fail(message.into());
        self.group = Some(group);
        self.owner = 0;
    }
    pub fn fatal(&self) -> Option<String> {
        self.group
            .as_ref()
            .filter(|g| crate::system::acquire_word(&g.has_fatal) != 0)
            .and_then(|g| g.fatal.lock().unwrap_or_else(|e| e.into_inner()).clone())
    }
    fn group(&self) -> Result<Arc<Group>> {
        let group = self
            .group
            .as_ref()
            .ok_or("thread support is not configured")?;
        if group.closed.load(Ordering::Acquire) {
            return Err("thread capability belongs to a disposed application".into());
        }
        if crate::system::acquire_word(&group.has_fatal) != 0 {
            return Err(group
                .fatal
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .unwrap_or_else(|| "application thread failed".into()));
        }
        if let Some(error) = self.control.failure() {
            return Err(error.into());
        }
        Ok(group.clone())
    }
    fn stopped(&self) -> bool {
        self.current
            .as_ref()
            .is_some_and(|w| w.stop.load(Ordering::Acquire))
    }
    fn handle(&self, value: &Value, kind: Kind) -> Result<Arc<Handle>> {
        let Value::ThreadHandle(handle) = value else {
            return Err("thread operation requires an opaque thread capability".into());
        };
        let group = self.group()?;
        if handle.kind != kind || !Weak::ptr_eq(&handle.group, &Arc::downgrade(&group)) {
            return Err("thread capability has wrong kind or mount".into());
        }
        Ok(handle.clone())
    }
    fn create(&self, kind: Kind, resource: Resource, worker: Option<Arc<Worker>>) -> Result<Value> {
        let group = self.group()?;
        let mut handles = group.handles.lock().unwrap_or_else(|e| e.into_inner());
        handles.retain(|h| h.strong_count() != 0);
        if handles.len() >= MAX_HANDLES {
            return Err("thread capability limit exceeded (128)".into());
        }
        group.resize(0, resource.bytes())?;
        let handle = Arc::new(Handle {
            group: Arc::downgrade(&group),
            kind,
            resource: Mutex::new(resource),
            wake: Condvar::new(),
            worker,
        });
        handles.push(Arc::downgrade(&handle));
        Ok(Value::ThreadHandle(handle))
    }
    fn wait<'a>(
        &self,
        handle: &'a Handle,
        guard: std::sync::MutexGuard<'a, Resource>,
        deadline: Option<Instant>,
    ) -> Result<Option<std::sync::MutexGuard<'a, Resource>>> {
        self.group()?;
        if self.stopped() || deadline.is_some_and(|d| Instant::now() >= d) {
            return Ok(None);
        }
        let duration = deadline.map_or(WAIT_SLICE, |d| {
            d.saturating_duration_since(Instant::now()).min(WAIT_SLICE)
        });
        Ok(Some(
            handle
                .wake
                .wait_timeout(guard, duration)
                .unwrap_or_else(|e| e.into_inner())
                .0,
        ))
    }
    fn lock(&self, handle: &Handle, timeout: f64) -> Result<bool> {
        let deadline = deadline(timeout)?;
        let mut state = handle.resource.lock().unwrap_or_else(|e| e.into_inner());
        if state.owner == Some(self.owner) {
            return Err("thread mutex is not recursive".into());
        }
        loop {
            if state.poisoned {
                return Err("thread mutex was poisoned by a failed owner".into());
            }
            if state.owner.is_none() {
                state.owner = Some(self.owner);
                self.held.set(self.held.get().saturating_add(1));
                return Ok(true);
            }
            match self.wait(handle, state, deadline)? {
                Some(next) => state = next,
                None => return Ok(false),
            }
        }
    }
    fn unlock(&self, handle: &Handle) -> Result<()> {
        let mut state = handle.resource.lock().unwrap_or_else(|e| e.into_inner());
        if state.owner != Some(self.owner) {
            return Err("thread mutex can only be unlocked by its owner".into());
        }
        state.owner = None;
        let held = self.held.get();
        debug_assert!(held > 0);
        if held != u32::MAX { self.held.set(held - 1); }
        handle.wake.notify_all();
        Ok(())
    }
    fn accessible<'a>(&self, handle: &'a Handle) -> Result<std::sync::MutexGuard<'a, Resource>> {
        let mut state = handle.resource.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if state.poisoned {
                return Err("shared value was poisoned by a failed owner".into());
            }
            if state.owner.is_none() || state.owner == Some(self.owner) {
                return Ok(state);
            }
            state = self
                .wait(handle, state, None)?
                .ok_or("thread was requested to stop")?;
        }
    }
    /// Read-only probe for a repeated await. A stale owner count must
    /// reach holds_lock(), which can inspect the registry and repair it.
    #[inline(always)]
    pub(super) fn repeat_unblocked(&self) -> bool {
        self.held.get() == 0 && self.group.as_ref()
            .is_none_or(|g| crate::system::acquire_word(&g.has_fatal) == 0)
    }
    pub fn holds_lock(&self) -> bool {
        if self.held.get() == 0 { return false; }
        let held = self.group.as_ref().is_some_and(|group| {
            group
                .handles
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .filter_map(Weak::upgrade)
                .any(|h| {
                    h.resource.lock().unwrap_or_else(|e| e.into_inner()).owner == Some(self.owner)
                })
        });
        if !held { self.held.set(0); }
        held
    }
    fn retire_children(&mut self) {
        for worker in &self.children {
            worker.reap();
            // A completed handle may be joined later. Only diagnose an error
            // once the parent's bookkeeping is its last strong reference.
            if worker.finished()
                && Arc::strong_count(worker) == 1
                && !worker.observed.swap(true, Ordering::AcqRel)
            {
                let outcome = worker.outcome.lock().unwrap_or_else(|e| e.into_inner());
                let message = match &*outcome {
                    Some(Outcome::Error(message)) => Some(message.clone()),
                    Some(Outcome::Thrown(value)) => Some(value.value().display()),
                    _ => None,
                };
                if let (Some(message), Some(group)) = (message, &self.group) {
                    if let Err(error) =
                        group.log("error", format!("Unjoined worker failed: {message}"))
                    {
                        group.fail(error);
                    }
                }
            }
        }
        self.children
            .retain(|w| !w.finished() || !w.observed.load(Ordering::Acquire));
    }
    pub fn shutdown(&mut self) {
        for child in &self.children {
            child.stop.store(true, Ordering::Release);
            child.control.cancel();
        }
        if let Some(group) = &self.group {
            if self.owner == 0 {
                group.closed.store(true, Ordering::Release);
            }
            group.wake_all();
        }
        for child in self.children.drain(..) {
            if let Some(thread) = child
                .native
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let _ = thread.join();
            }
        }
        if let Some(group) = &self.group {
            for handle in group
                .handles
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .filter_map(Weak::upgrade)
            {
                let mut state = handle.resource.lock().unwrap_or_else(|e| e.into_inner());
                if state.owner == Some(self.owner) {
                    state.owner = None;
                    state.poisoned = true;
                    handle.wake.notify_all();
                }
            }
        }
        self.joins = Vec::new();
        self.waits = VecDeque::new();
        self.publish_waits();
        self.held.set(0);
        self.group = None;
        self.program = None;
    }
}
impl Drop for State {
    fn drop(&mut self) {
        self.shutdown();
    }
}
fn deadline(timeout: f64) -> Result<Option<Instant>> {
    if !timeout.is_finite() || timeout.fract() != 0.0 || !(-1.0..=2147483647.0).contains(&timeout) {
        return Err("thread timeout must be -1 or a nonnegative integer millisecond count".into());
    }
    Ok((timeout >= 0.0).then(|| Instant::now() + Duration::from_millis(timeout as u64)))
}

#[derive(Clone)]
struct PropertyCopy {
    key: String,
    value: usize,
    getter: usize,
    setter: usize,
    accessor: bool,
    writable: bool,
    enumerable: bool,
    configurable: bool,
}
enum Node {
    Data(Data),
    Handle(Arc<Handle>),
    Cell(usize),
    Callable(usize, Vec<usize>),
    Object(
        Vec<PropertyCopy>,
        Option<usize>,
        Option<usize>,
        Vec<(usize, usize)>,
    ),
    Array(Vec<Option<usize>>),
}
struct Graph {
    nodes: Vec<Node>,
    root: usize,
    bytes: usize,
}
impl Graph {
    fn capture(value: &Value) -> Result<Self> {
        let mut graph = Self {
            nodes: Vec::new(),
            root: 0,
            bytes: 0,
        };
        graph.root = graph.add(value, false, &mut HashMap::new())?;
        Ok(graph)
    }
    fn add(
        &mut self,
        value: &Value,
        infrastructure: bool,
        seen: &mut HashMap<(u8, usize), usize>,
    ) -> Result<usize> {
        if self.nodes.len() >= MAX_GRAPH {
            return Err("thread capture graph exceeds 512 values".into());
        }
        // Wrappers transfer only their explicit capability; extra application
        // state must never be smuggled through the SDK prototype graph.
        if let Value::Object(object) = value {
            let object = object.borrow();
            #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
            if object
                .symbols
                .as_ref()
                .is_some_and(|properties| !properties.is_empty())
            {
                return Err("Symbol properties cannot cross thread owners".into());
            }
            if object
                .properties
                .iter()
                .any(|p| p.key == "handle" && matches!(p.value.as_ref(), Value::ThreadHandle(_)))
                && (object.properties.len() != 1 || !object.private.is_empty())
            {
                return Err(
                    "thread capability wrappers cannot carry additional application properties"
                        .into(),
                );
            }
        }
        let key = match value {
            Value::Object(v) => Some((1, Rc::as_ptr(v) as usize)),
            Value::Array(v) => Some((2, Rc::as_ptr(v) as usize)),
            Value::Cell(v) => Some((3, crate::variable::CellRef::as_ptr(v) as usize)),
            Value::Callable(v) => Some((4, Rc::as_ptr(v) as usize)),
            _ => None,
        };
        if let Some(key) = key {
            if let Some(id) = seen.get(&key) {
                return Ok(*id);
            }
        }
        // Constructor environments refer back to already visited prototype and
        // brand nodes. New application objects still require a capability.
        if !infrastructure {
            match value {
                Value::Object(object) => {
                    let object = object.borrow();
                    if !object.is_class()
                        && !object.properties.iter().any(|p| {
                            p.key == "handle"
                                && !p.accessor
                                && matches!(p.value.as_ref(), Value::ThreadHandle(_))
                        })
                    {
                        return Err("ordinary objects cannot be captured by a thread; use Shared or a message queue".into());
                    }
                }
                Value::Array(_) => {
                    return Err(
                        "ordinary arrays cannot be captured by a thread; use a message queue"
                            .into(),
                    )
                }
                _ => {}
            }
        }
        let id = self.nodes.len();
        self.nodes.push(Node::Data(Data::Undefined));
        if let Some(key) = key {
            seen.insert(key, id);
        }
        let node = match value {
            Value::ThreadHandle(handle) => Node::Handle(handle.clone()),
            Value::Cell(cell) => Node::Cell(self.add(&cell.borrow(), infrastructure, seen)?),
            Value::Callable(callable) => {
                let mut slot = [const { Value::Undefined }; 2];
                let (function, captures) = callable.function(&mut slot)
                    .ok_or("Promise resolvers cannot cross threads")?;
                Node::Callable(
                    *function,
                    captures
                        .iter()
                        .map(|v| self.add(v, infrastructure, seen))
                        .collect::<Result<_>>()?,
                )
            }
            Value::Object(object) => {
                let object = object.borrow();
                self.charge(
                    object.properties.len() * std::mem::size_of::<PropertyCopy>()
                        + object.private.len() * std::mem::size_of::<(usize, usize)>(),
                )?;
                let mut properties = Vec::new();
                for p in &object.properties {
                    self.bytes += p.key.len();
                    properties.push(PropertyCopy {
                        key: p.key.to_string(),
                        value: self.add(&p.value, true, seen)?,
                        getter: self.add(&p.getter, true, seen)?,
                        setter: self.add(&p.setter, true, seen)?,
                        accessor: p.accessor,
                        writable: p.writable,
                        enumerable: p.enumerable,
                        configurable: p.configurable,
                    });
                }
                let prototype = object
                    .prototype
                    .as_ref()
                    .map(|v| self.add(&Value::Object(v.clone()), true, seen))
                    .transpose()?;
                let constructor = object
                    .constructor
                    .as_ref()
                    .map(|v| self.add(v, true, seen))
                    .transpose()?;
                let private = object
                    .private
                    .iter()
                    .map(|(brand, v)| {
                        Ok((
                            self.add(&Value::Object(brand.clone()), true, seen)?,
                            self.add(v, true, seen)?,
                        ))
                    })
                    .collect::<Result<_>>()?;
                Node::Object(properties, prototype, constructor, private)
            }
            Value::Array(array) if infrastructure => {
                let array = array.borrow();
                #[cfg(any(
                    not(target_os = "espidf"),
                    feature = "regexp",
                    feature = "iterator-protocols"
                ))]
                if array.named_properties.as_ref().is_some_and(|properties| {
                    properties.borrow().properties.len() != 0
                        || properties.borrow().symbol_storage_bytes() != 0
                }) {
                    return Err(
                        "arrays with named properties cannot cross thread capture boundaries"
                            .into(),
                    );
                }
                // Sparse holes still occupy the transport and restored array.
                self.charge(array.items.len() * std::mem::size_of::<Option<Value>>())?;
                Node::Array(
                    array
                        .items
                        .iter()
                        .map(|v| v.as_ref().map(|v| self.add(v, true, seen)).transpose())
                        .collect::<Result<_>>()?,
                )
            }
            Value::ArrayBuffer(_) | Value::ByteView(_) => {
                return Err(
                    "mutable buffers cannot be captured by a thread; send a copied message".into(),
                )
            }
            _ => {
                let data = Data::from_value(value)?;
                self.bytes += data.bytes();
                Node::Data(data)
            }
        };
        if self.bytes + self.nodes.len() * std::mem::size_of::<Node>() > MAX_SHARED_BYTES {
            return Err("thread captures exceed 65536 bytes".into());
        }
        self.nodes[id] = node;
        Ok(id)
    }
    fn charge(&mut self, bytes: usize) -> Result<()> {
        self.bytes = self
            .bytes
            .checked_add(bytes)
            .ok_or("thread capture storage overflow")?;
        if self.bytes + self.nodes.len() * std::mem::size_of::<Node>() > MAX_SHARED_BYTES {
            return Err("thread captures exceed 65536 bytes".into());
        }
        Ok(())
    }
    fn restore(&self, native: &mut NativeState) -> Result<Value> {
        let mut values = vec![None; self.nodes.len()];
        for (i, node) in self.nodes.iter().enumerate() {
            values[i] = match node {
                Node::Data(v) => Some(v.restore(native)?),
                Node::Handle(v) => Some(Value::ThreadHandle(v.clone())),
                Node::Cell(_) => Some(native.asynchronous.cell(Value::Undefined)?),
                Node::Object(..) => Some(native.values.new_object(None, 0)?),
                Node::Array(_) => Some(native.values.new_array(Vec::new(), 0)?),
                Node::Callable(..) => None,
            };
        }
        fn callable(
            id: usize,
            nodes: &[Node],
            values: &mut [Option<Value>],
            native: &mut NativeState,
            active: &mut Vec<usize>,
        ) -> Result<Value> {
            if let Some(v) = &values[id] {
                return Ok(v.clone());
            }
            if active.contains(&id) {
                return Err("invalid circular callable capture".into());
            }
            active.push(id);
            let Node::Callable(function, captures) = &nodes[id] else {
                unreachable!()
            };
            let captures = captures
                .iter()
                .map(|id| callable(*id, nodes, values, native, active))
                .collect::<Result<_>>()?;
            let value = native
                .asynchronous
                .callable(async_state::Callable::Function {
                    function: *function,
                    captures,
                })?;
            values[id] = Some(value.clone());
            active.pop();
            Ok(value)
        }
        for i in 0..self.nodes.len() {
            callable(i, &self.nodes, &mut values, native, &mut Vec::new())?;
        }
        let values: Vec<Value> = values.into_iter().map(Option::unwrap).collect();
        for (i, node) in self.nodes.iter().enumerate() {
            match (node, &values[i]) {
                (Node::Cell(id), Value::Cell(cell)) => {
                    *cell.borrow_mut() = values[*id].clone();
                    native.asynchronous.forget_storage_bound();
                }
                (Node::Array(items), Value::Array(array)) => {
                    array.borrow_mut().items = items
                        .iter()
                        .map(|v| v.map(|id| values[id].clone()))
                        .collect()
                }
                (
                    Node::Object(properties, prototype, constructor, private),
                    Value::Object(object),
                ) => {
                    let mut object = object.borrow_mut();
                    object.properties = properties
                        .iter()
                        .map(|p| values::Property {
                            key: p.key.to_string(),
                            value: values[p.value].clone(),
                            getter: values[p.getter].clone(),
                            setter: values[p.setter].clone(),
                            accessor: p.accessor,
                            writable: p.writable,
                            enumerable: p.enumerable,
                            configurable: p.configurable,
                        })
                        .collect::<Vec<_>>()
                        .into();
                    object.prototype = prototype.map(|id| match &values[id] {
                        Value::Object(v) => v.clone(),
                        _ => unreachable!(),
                    });
                    object.constructor = constructor.map(|id| values[id].clone());
                    object.private = private
                        .iter()
                        .map(|(brand, value)| {
                            (
                                match &values[*brand] {
                                    Value::Object(v) => v.clone(),
                                    _ => unreachable!(),
                                },
                                values[*value].clone(),
                            )
                        })
                        .collect();
                }
                _ => {}
            }
        }
        if native.retained_storage_bytes() > MAX_STRING_STORAGE_BYTES {
            return Err("thread capture storage quota exceeded".into());
        }
        Ok(values[self.root].clone())
    }
}

impl Runtime {
    /// Install the host's owner wake-up for this and every later mount.
    pub fn set_thread_wake(&mut self, wake: Wake) {
        if let Some(group) = &self.native.threading.group {
            let _ = group.wake.set(wake.clone());
        }
        self.thread_wake = Some(wake);
    }
    pub(super) fn configure_threads(&mut self) -> Result<()> {
        if !self
            .package
            .native_imports
            .iter()
            .any(|i| matches!(i, native::Import::Thread(_)))
        {
            return Ok(());
        }
        let pool = self.package.assets.worker_pool;
        // A generated pool is immutable and contains no owner-local Rc.
        // Checked programs still use the normal transfer representation.
        let constants = if pool.is_some() {
            Vec::new()
        } else {
            self.package.constants().iter().map(Data::from_constant).collect::<Result<_>>()?
        };
        let group = Group::new();
        if let Some(wake) = &self.thread_wake {
            let _ = group.wake.set(wake.clone());
        }
        group.watch(&self.control);
        self.native.threading = State {
            group: Some(Arc::new(group)),
            program: Some(Arc::new(Program {
                identity: self.package.identity,
                functions: self.package.functions.clone(),
                imports: self.package.native_imports.clone(),
                constants,
                pool,
                compiled: self.compiled.clone(),
                budget: {
                    debug_assert!(
                        self.budget == 0
                            || !self
                                .compiled
                                .as_ref()
                                .is_some_and(aot::CompiledProgram::is_fast_only)
                    );
                    self.budget
                },
            })),
            control: self.control.clone(),
            current: None,
            owner: 0,
            held: Default::default(),
            children: Vec::new(),
            joins: Vec::new(),
            waits: VecDeque::new(),
        };
        Ok(())
    }
    pub(super) fn poll_threads(&mut self) -> bool {
        let Some(group) = self.native.threading.group.clone() else {
            return false;
        };
        if let Some(error) = self.native.threading.fatal() {
            self.platform_failure(error, "thread");
            return true;
        }
        let mut changed = false;
        // Keep the reserved join storage and the order of unready workers.
        // An outcome can arrive before the OS thread has actually exited.
        let mut joins = std::mem::take(&mut self.native.threading.joins);
        for (worker, promise) in joins.extract_if(.., |(worker, _)| {
            worker.reap();
            worker.finished()
        }) {
            let outcome = worker
                .outcome
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .expect("a finished worker has an outcome");
            let thrown = matches!(&outcome, Outcome::Thrown(_));
            let (value, rejected) = match outcome {
                Outcome::Returned(data) | Outcome::Thrown(data) => {
                    match data.restore(&mut self.native) {
                        Ok(value) => (value, thrown),
                        Err(error) => {
                            self.platform_failure(error, "thread");
                            return true;
                        }
                    }
                }
                Outcome::Error(message) | Outcome::Fatal(message) => (error_value(message), true),
                Outcome::Stopped => (error_value("Thread was stopped".into()), true),
            };
            async_state::settle(&promise, value, rejected);
            changed = true;
        }
        self.native.threading.joins = joins;
        // Promise waits retry in registration order; an unready one keeps its
        // place. Settling only queues reactions, so none is added meanwhile.
        let mut waits = std::mem::take(&mut self.native.threading.waits);
        let mut index = 0;
        while index < waits.len() {
            match waits[index].attempt(&group) {
                Ok(None) => index += 1,
                Ok(Some(completion)) => {
                    let wait = waits.remove(index).expect("current wait");
                    // A settlement can make an earlier, skipped wait on the
                    // same handle ready (a send fills the queue a receive
                    // waits on): retry from that handle's first remaining
                    // wait, so each handle settles in registration order.
                    index = waits
                        .range(..index)
                        .position(|other| Arc::ptr_eq(&other.handle, &wait.handle))
                        .unwrap_or(index);
                    drop(wait.kind);
                    if let Err(error) = settle_wait(&mut self.native, &wait.promise, completion) {
                        self.platform_failure(error, "thread");
                        return true;
                    }
                    changed = true;
                }
                Err(error) => {
                    self.platform_failure(error, "thread");
                    return true;
                }
            }
        }
        self.native.threading.waits = waits;
        self.native.threading.publish_waits();
        self.native.threading.retire_children();
        if self.native.threading.owner == 0 {
            let mut logs = group.logs.lock().unwrap_or_else(|e| e.into_inner());
            if !logs.is_empty() {
                self.clear_command();
                while let Some((level, text)) = logs.pop_front() {
                    group.log_bytes.fetch_sub(text.len(), Ordering::AcqRel);
                    self.live_strings += text.len();
                    self.native.log_bytes += text.len();
                    self.native.logs.push(text);
                    self.native.log_levels.push(level);
                }
                changed = true;
            } else if changed {
                self.clear_command();
            }
        } else if changed {
            self.clear_command();
        }
        changed
    }
}
fn error_value(message: String) -> Value {
    Value::Error(Rc::new(ErrorValue {
        name: "Error",
        message,
        errors: None,
    }))
}

#[cfg(target_os = "espidf")]
extern "C" {
    fn uvm_thread_prepare(function: u32, core: i32, priority: u32) -> i32;
    fn uvm_thread_stack_size(function: u32) -> u32;
    fn uvm_thread_restore() -> i32;
    fn uvm_thread_yield();
    fn uvm_thread_report(function: u32);
    fn uvm_thread_create_failed(function: u32);
}
fn launch(
    program: Arc<Program>,
    graph: Graph,
    worker: Arc<Worker>,
    group: Arc<Group>,
    function: usize,
    core: i32,
    priority: u32,
) -> Result<JoinHandle<()>> {
    #[cfg(target_os = "espidf")]
    let stack = unsafe {
        if uvm_thread_prepare(function as u32, core, priority) != 0 {
            return Err("failed to configure native thread".into());
        }
        uvm_thread_stack_size(function as u32) as usize
    };
    #[cfg(not(target_os = "espidf"))]
    let stack = {
        let _ = (function, core, priority);
        2 * 1024 * 1024
    };
    #[cfg(target_os = "espidf")]
    let restore_worker = worker.clone();
    let result = std::thread::Builder::new()
        .name(format!("silicts-{}", worker.id))
        .stack_size(stack)
        .spawn(move || {
            #[cfg(not(target_os = "espidf"))]
            {
                if let Err(error) = crate::threading_host::configure(core, priority) {
                    worker.finish(Outcome::Error(error), &group);
                    return;
                }
                let failed_worker = worker.clone();
                let failed_group = group.clone();
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    run_worker(program, graph, worker, group)
                }))
                .is_err()
                {
                    let error = "native application worker panicked".to_string();
                    failed_group.fail(error.clone());
                    failed_worker.finish(Outcome::Fatal(error), &failed_group);
                }
            }
            #[cfg(target_os = "espidf")]
            {
                run_worker(program, graph, worker, group);
                unsafe { uvm_thread_report(function as u32) };
            }
        });
    #[cfg(target_os = "espidf")]
    unsafe {
        if result.is_err() {
            uvm_thread_create_failed(function as u32);
        }
        if uvm_thread_restore() != 0 {
            restore_worker.control.cancel();
            if let Ok(thread) = result {
                let _ = thread.join();
            }
            return Err("failed to restore native thread configuration".into());
        }
    }
    result.map_err(|e| format!("could not create thread: {e}"))
}
fn run_worker(program: Arc<Program>, graph: Graph, worker: Arc<Worker>, group: Arc<Group>) {
    let control = worker.control.clone();
    let mut assets = Assets::default();
    let fixed_constants = program.pool.map(|pool| {
        let linked = pool.worker_pool();
        linked.attach(&mut assets);
        linked.values
    });
    let mut runtime = Runtime {
        package: Package {
            identity: program.identity,
            #[cfg(not(target_os = "espidf"))]
            filesystem_source: None,
            constants: program.constants.iter().map(Data::value).collect(),
            fixed_constants,
            functions: program.functions.clone(),
            states: Vec::new(),
            widgets: Vec::new(),
            // Borrowed tables in fixed firmware, vectors in host builds.
            bindings: Default::default(),
            events: Default::default(),
            // Only the host runs startup, once per mount. The size of a worker
            // stack (tools/firmware-thread-stacks.mjs) relies on it.
            startup: None,
            hardware: None,
            assets,
            on_data: None,
            callables: None,
            native_imports: program.imports.clone(),
            #[cfg(not(target_os = "espidf"))]
            omission: std::sync::OnceLock::new(),
        },
        compiled: program.compiled.clone(),
        platform: None,
        #[cfg(not(target_os = "espidf"))]
        host_provider: None,
        thread_wake: None,
        budget: program.budget,
        control: control.clone(),
        states: Vec::new(),
        widgets: Vec::new(),
        dependencies: Vec::new(),
        change_mask: Box::default(),
        entry_scratch: Default::default(),
        updates: Vec::new(),
        style_revision: 0,
        metrics: Metrics::default(),
        disposed: false,
        faulted: false,
        failure: None,
        live_strings: 0,
        native: NativeState::default(),
    };
    runtime.native.system = system::SystemState::with_control(control.clone());
    runtime.native.threading = State {
        group: Some(group.clone()),
        program: Some(program),
        owner: worker.id,
        held: Default::default(),
        current: Some(worker.clone()),
        control: control.clone(),
        children: Vec::new(),
        joins: Vec::new(),
        waits: VecDeque::new(),
    };
    let outcome = (|| -> std::result::Result<Data, ExecutionError> {
        let callable = graph.restore(&mut runtime.native)?;
        let value = execution::invoke_thread(
            &runtime.package,
            callable,
            &mut runtime.native,
            runtime.compiled.as_ref(),
            runtime.budget,
        )?;
        let Value::Promise(promise) = value else {
            return Data::from_value(&value).map_err(Into::into);
        };
        promise.borrow_mut().mark_handled();
        loop {
            match async_state::settlement(&promise) {
                async_state::Settlement::Fulfilled(value) => {
                    return Data::from_value(&value).map_err(Into::into)
                }
                async_state::Settlement::Rejected(value) => {
                    return Err(ExecutionError::Thrown(value))
                }
                _ => {}
            }
            if let Some(error) = control.failure() {
                return Err(error.into());
            }
            runtime.poll_events();
            if let Some(failure) = &runtime.failure {
                return Err(if failure.kind == "exception" {
                    ExecutionError::Thrown(error_value(failure.message.clone()))
                } else {
                    ExecutionError::Trap(failure.message.clone())
                });
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    })();
    let outcome = match outcome {
        Ok(data) => Outcome::Returned(data),
        Err(_) if control.is_cancelled() => Outcome::Stopped,
        Err(ExecutionError::Thrown(Value::Error(error))) => {
            Outcome::Error(if error.message.is_empty() && error.name == "OutOfMemoryError" {
                error.name.into()
            } else {
                error.message.clone()
            })
        }
        Err(ExecutionError::Thrown(value)) => Data::from_value(&value)
            .map(Outcome::Thrown)
            .unwrap_or_else(|_| Outcome::Error(value.display())),
        Err(ExecutionError::Trap(error)) => {
            group.fail(error.clone());
            Outcome::Fatal(error)
        }
    };
    runtime.release();
    worker.finish(outcome, &group);
}

pub(super) fn invoke(op: Operation, args: &[Value], native: &mut NativeState) -> Result<Value> {
    if args.len() != op.arity() {
        return Err("thread argument count mismatch".into());
    }
    let state = &mut native.threading;
    state.group()?;
    match op {
        Operation::Spawn => {
            state.retire_children();
            let Value::Callable(callable) = &args[0] else {
                return Err("Thread.spawn requires a compiled function".into());
            };
            let Some((function, _)) = callable.signature() else {
                return Err("Promise resolver cannot be a thread entry".into());
            };
            let core = args[1].number()?;
            let priority = args[2].number()?;
            if ![-1., 0., 1.].contains(&core) || ![0., 1., 2.].contains(&priority) {
                return Err("invalid thread core or priority".into());
            }
            let graph = Graph::capture(&args[0])?;
            let group = state.group()?;
            let mut workers = group.workers.lock().unwrap_or_else(|e| e.into_inner());
            workers.retain(|w| w.strong_count() != 0);
            if workers.len() >= MAX_HANDLES {
                return Err("retained thread results exceed 128".into());
            }
            if workers
                .iter()
                .filter_map(Weak::upgrade)
                .filter(|w| !w.done())
                .count()
                >= MAX_THREADS
            {
                return Err("active thread limit exceeded (8)".into());
            }
            let id = group
                .next
                .fetch_update(Ordering::AcqRel, Ordering::Acquire, |id| id.checked_add(1))
                .map_err(|_| "thread identity space exhausted")? as u64;
            let worker = Arc::new(Worker {
                id,
                stop: AtomicBool::new(false),
                control: ExecutionControl::default(),
                outcome: Mutex::new(None),
                native: Mutex::new(None),
                observed: AtomicBool::new(false),
                group: Arc::downgrade(&group),
                outcome_bytes: AtomicUsize::new(0),
            });
            let handle = state.create(Kind::Worker, Resource::default(), Some(worker.clone()))?;
            group.watch(&worker.control);
            let thread = launch(
                state
                    .program
                    .as_ref()
                    .ok_or("thread program is unavailable")?
                    .clone(),
                graph,
                worker.clone(),
                group.clone(),
                function,
                core as i32,
                priority as u32,
            )?;
            *worker.native.lock().unwrap_or_else(|e| e.into_inner()) = Some(thread);
            workers.push(Arc::downgrade(&worker));
            state.children.push(worker);
            Ok(handle)
        }
        Operation::Join => {
            let handle = state.handle(&args[0], Kind::Worker)?;
            let worker = handle.worker.as_ref().unwrap();
            if worker.id == state.owner {
                return Err("a thread cannot join itself".into());
            }
            let promise = native.asynchronous.promise()?;
            if state.joins.try_reserve(next_slot()).is_err() {
                native.asynchronous.reject_reservation(&promise);
            } else {
                state.joins.push((worker.clone(), promise.clone()));
                worker.observed.store(true, Ordering::Release);
                state.publish_waits();
            }
            Ok(Value::Promise(promise))
        }
        Operation::RequestStop => {
            let handle = state.handle(&args[0], Kind::Worker)?;
            handle
                .worker
                .as_ref()
                .unwrap()
                .stop
                .store(true, Ordering::Release);
            state.group()?.wake_all();
            Ok(Value::Undefined)
        }
        Operation::ShouldStop => Ok(Value::Bool(state.stopped())),
        Operation::Sleep => {
            let time = args[0].number()?;
            let until = deadline(time)?.ok_or("Thread.sleep requires nonnegative milliseconds")?;
            while Instant::now() < until && !state.stopped() {
                state.group()?;
                std::thread::sleep(
                    until
                        .saturating_duration_since(Instant::now())
                        .min(WAIT_SLICE),
                );
            }
            Ok(Value::Undefined)
        }
        Operation::Yield => {
            #[cfg(target_os = "espidf")]
            unsafe {
                uvm_thread_yield();
            }
            #[cfg(not(target_os = "espidf"))]
            std::thread::yield_now();
            Ok(Value::Undefined)
        }
        Operation::SharedCreate => state.create(
            Kind::Shared,
            Resource {
                data: Some(Data::from_value(&args[0])?),
                ..Resource::default()
            },
            None,
        ),
        Operation::MutexCreate => state.create(Kind::Mutex, Resource::default(), None),
        Operation::NotifyCreate => state.create(Kind::Notify, Resource::default(), None),
        Operation::SignalCreate => state.create(Kind::Signal, Resource::default(), None),
        Operation::QueueCreate => {
            let capacity = args[0].number()?;
            if capacity.fract() != 0.0 || !(1.0..=256.0).contains(&capacity) {
                return Err("queue capacity must be an integer from 1 to 256".into());
            }
            state.create(
                Kind::Queue,
                Resource {
                    capacity: capacity as usize,
                    ..Resource::default()
                },
                None,
            )
        }
        Operation::SharedLock | Operation::MutexLock => {
            let h = state.handle(
                &args[0],
                if op == Operation::SharedLock {
                    Kind::Shared
                } else {
                    Kind::Mutex
                },
            )?;
            state.lock(&h, args[1].number()?).map(Value::Bool)
        }
        Operation::SharedUnlock | Operation::MutexUnlock => {
            let h = state.handle(
                &args[0],
                if op == Operation::SharedUnlock {
                    Kind::Shared
                } else {
                    Kind::Mutex
                },
            )?;
            state.unlock(&h)?;
            Ok(Value::Undefined)
        }
        Operation::SharedRead | Operation::SharedWrite => {
            let h = state.handle(&args[0], Kind::Shared)?;
            let mut resource = state.accessible(&h)?;
            if op == Operation::SharedRead {
                let data = resource.data.as_ref().unwrap().clone();
                drop(resource);
                return data.restore(native);
            }
            let data = Data::from_value(&args[1])?;
            state.group()?.resize(resource.bytes(), data.bytes())?;
            resource.data = Some(data);
            Ok(Value::Undefined)
        }
        Operation::NotifyNotify | Operation::SignalSignal => {
            let h = state.handle(
                &args[0],
                if op == Operation::NotifyNotify {
                    Kind::Notify
                } else {
                    Kind::Signal
                },
            )?;
            let mut resource = h.resource.lock().unwrap_or_else(|e| e.into_inner());
            if op == Operation::SignalSignal {
                let data = Data::from_value(&args[1])?;
                state.group()?.resize(resource.bytes(), data.bytes())?;
                resource.data = Some(data);
            }
            resource.pending = true;
            h.wake.notify_one();
            drop(resource);
            state.group()?.wake_owner();
            Ok(Value::Undefined)
        }
        Operation::NotifyWait | Operation::SignalWait | Operation::QueuePop => {
            // Capture the accounting owner before removing payloads. A concurrent
            // cancellation must never skip the matching quota refund.
            let group = state.group()?;
            let kind = match op {
                Operation::NotifyWait => Kind::Notify,
                Operation::SignalWait => Kind::Signal,
                _ => Kind::Queue,
            };
            let h = state.handle(&args[0], kind)?;
            let until = deadline(args[1].number()?)?;
            let mut resource = h.resource.lock().unwrap_or_else(|e| e.into_inner());
            let data = loop {
                if kind == Kind::Queue {
                    if let Some(data) = resource.queue.pop_front() {
                        group.resize(data.bytes(), 0)?;
                        h.wake.notify_one();
                        group.wake_owner();
                        break Some(data);
                    }
                    if resource.closed {
                        break None;
                    }
                } else if resource.pending {
                    resource.pending = false;
                    let data = resource.data.take().unwrap_or(Data::Undefined);
                    group.resize(data.bytes(), 0)?;
                    break Some(data);
                }
                match state.wait(&h, resource, until)? {
                    Some(next) => resource = next,
                    None => break None,
                }
            };
            if kind == Kind::Notify {
                Ok(Value::Bool(data.is_some()))
            } else {
                let present = data.is_some();
                let value = data
                    .map(|d| d.restore(native))
                    .transpose()?
                    .unwrap_or(Value::Undefined);
                native
                    .values
                    .new_array(vec![Some(Value::Bool(present)), Some(value)], 0)
            }
        }
        Operation::QueuePush => {
            let h = state.handle(&args[0], Kind::Queue)?;
            let mut payload = SendPayload::new(Data::from_value(&args[1])?);
            let until = deadline(args[2].number()?)?;
            let mut resource = h.resource.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if resource.closed {
                    return Ok(Value::Bool(false));
                }
                if resource.queue.len() < resource.capacity {
                    let group = state.group()?;
                    resource
                        .queue
                        .try_reserve(next_slot())
                        .map_err(|_| "thread queue allocation failed")?;
                    payload.enqueue(&group, &mut resource.queue)?;
                    h.wake.notify_one();
                    drop(resource);
                    group.wake_owner();
                    return Ok(Value::Bool(true));
                }
                // A nonblocking push that finds no room retains nothing.
                if until.is_some_and(|d| Instant::now() >= d) || state.stopped() {
                    return Ok(Value::Bool(false));
                }
                payload.hold(&state.group()?)?;
                match state.wait(&h, resource, until)? {
                    Some(next) => resource = next,
                    None => return Ok(Value::Bool(false)),
                }
            }
        }
        Operation::QueueClose => {
            let h = state.handle(&args[0], Kind::Queue)?;
            h.resource.lock().unwrap_or_else(|e| e.into_inner()).closed = true;
            h.wake.notify_all();
            state.group()?.wake_owner();
            Ok(Value::Undefined)
        }
        Operation::NotifyNext
        | Operation::SignalNext
        | Operation::QueueReceive
        | Operation::QueueSend => {
            let group = state.group()?;
            let (kind, wait) = match op {
                Operation::NotifyNext => (Kind::Notify, WaitKind::Notify),
                Operation::SignalNext => (Kind::Signal, WaitKind::Signal),
                Operation::QueueReceive => (Kind::Queue, WaitKind::Receive),
                _ => (
                    Kind::Queue,
                    WaitKind::Send(SendPayload::new(Data::from_value(&args[1])?)),
                ),
            };
            let handle = state.handle(&args[0], kind)?;
            let promise = native.asynchronous.promise()?;
            let mut wait = Wait {
                handle,
                kind: wait,
                promise: promise.clone(),
            };
            // An earlier wait on the same handle goes first.
            let queued = state
                .waits
                .iter()
                .any(|other| Arc::ptr_eq(&other.handle, &wait.handle));
            match if queued { None } else { wait.attempt(&group)? } {
                Some(completion) => settle_wait(native, &promise, completion)?,
                None if state.waits.try_reserve(next_slot()).is_err() => {
                    native.asynchronous.reject_reservation(&promise);
                }
                None => {
                    if let WaitKind::Send(payload) = &mut wait.kind {
                        if queued
                            && wait
                                .handle
                                .resource
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .closed
                        {
                            // Preserve FIFO rejection without keeping data a closed queue cannot use.
                            payload.data = Data::Undefined;
                        } else {
                            payload.hold(&group)?;
                        }
                    }
                    state.waits.push_back(wait);
                    state.publish_waits();
                }
            }
            Ok(Value::Promise(promise))
        }
    }
}

impl NativeState {
    pub(super) fn thread_log(&mut self, level: &'static str, text: String) -> Result<bool> {
        if !self.threading.worker() {
            return Ok(false);
        }
        self.threading.group()?.log(level, text)?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Force the next thread try_reserve to fail on this test thread only.
    std::thread_local! {
        pub(super) static NEXT_SLOTS: std::cell::Cell<usize> = const { std::cell::Cell::new(1) };
    }

    #[test]
    fn a_ready_owner_wait_is_ready_work_without_a_wake() {
        // A send queued behind a pending receive on the same SignalQueue gets
        // no wake of its own, so an idle host must see it as ready work.
        let queue = Arc::new(Handle {
            group: Weak::new(),
            kind: Kind::Queue,
            resource: Mutex::new(Resource {
                capacity: 1,
                ..Resource::default()
            }),
            wake: Condvar::new(),
            worker: None,
        });
        let mut scheduler = async_state::Scheduler::default();
        let mut state = State::default();
        state.waits.push_back(Wait {
            handle: queue.clone(),
            kind: WaitKind::Receive,
            promise: scheduler.promise().unwrap(),
        });
        assert!(!state.owner_ready());
        state.waits.push_back(Wait {
            handle: queue.clone(),
            kind: WaitKind::Send(SendPayload::new(Data::Undefined)),
            promise: scheduler.promise().unwrap(),
        });
        assert!(state.owner_ready());
    }

    #[test]
    fn a_finished_worker_wakes_the_owner_and_is_retried_until_reaped() {
        let group = Arc::new(Group::new());
        let wakes = Arc::new(AtomicUsize::new(0));
        let counter = wakes.clone();
        let _ = group.wake.set(Arc::new(move || {
            counter.fetch_add(1, Ordering::AcqRel);
        }));
        let (release, exit) = std::sync::mpsc::channel::<()>();
        let worker = Arc::new(Worker {
            id: 1,
            stop: AtomicBool::new(false),
            control: ExecutionControl::default(),
            outcome: Mutex::new(None),
            native: Mutex::new(Some(std::thread::spawn(move || {
                let _ = exit.recv();
            }))),
            observed: AtomicBool::new(false),
            group: Arc::downgrade(&group),
            outcome_bytes: AtomicUsize::new(0),
        });
        let mut state = State::default();
        state.children.push(worker.clone());
        assert!(!state.owner_retry());
        // The owner has no joins or waits, yet the exit still wakes it once.
        worker.finish(Outcome::Stopped, &group);
        assert_eq!(wakes.load(Ordering::Acquire), 1);
        // Until its OS thread has exited and been reaped, the owner retries.
        assert!(state.owner_retry());
        release.send(()).unwrap();
        while !worker
            .native
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(JoinHandle::is_finished)
        {
            std::thread::yield_now();
        }
        worker.reap();
        assert!(!state.owner_retry());
        // Worker output is ready work for the owner and wakes it too.
        state.group = Some(group.clone());
        assert!(!state.owner_ready());
        group.log("info", "x".into()).unwrap();
        assert_eq!(wakes.load(Ordering::Acquire), 2);
        assert!(state.owner_ready());
    }

    #[test]
    fn worker_constants_and_messages_share_linked_text_and_enforce_limits() {
        use crate::text::{FixedString, FixedText};
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<Data>();
        static LABEL: FixedString = FixedString::from_record(&FixedText::<5>::new("a\u{1f680}"));
        let value = Value::String(Str::fixed(&LABEL));
        let constant = Data::from_constant(&value).unwrap();
        let message = Data::from_value(&value).unwrap();
        drop(value);
        std::thread::spawn(move || {
            for data in [constant, message] {
                assert_eq!(data.bytes(), 5);
                let Value::String(text) = data.value() else {
                    panic!("expected a text value");
                };
                assert_eq!(text.as_fixed(), Some(LABEL));
                assert_eq!(text.utf16_len(), 3);
            }
        })
        .join()
        .unwrap();

        let local = Value::String("owned".into());
        assert!(matches!(Data::from_constant(&local).unwrap(), Data::String(_)));
        assert!(matches!(Data::from_value(&local).unwrap(), Data::String(s) if s == "owned"));
        static BYTES: [u8; MAX_DATA + 1] = [b'x'; MAX_DATA + 1];
        static LIMIT: FixedString = FixedString::from_record(&FixedText::<MAX_DATA>::from_image(&BYTES, 0));
        assert_eq!(Data::from_value(&Value::String(Str::fixed(&LIMIT))).unwrap().bytes(), MAX_DATA);
        static LARGE: FixedString = FixedString::from_record(&FixedText::<{ BYTES.len() }>::from_image(&BYTES, 0));
        let large = Value::String(Str::fixed(&LARGE));
        assert_eq!(Data::from_constant(&large).unwrap().bytes(), MAX_DATA + 1);
        assert!(Data::from_value(&large).is_err());
    }

    #[test]
    #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
    fn immutable_well_known_symbols_restore_on_workers_without_enabling_message_transfer() {
        fn assert_send<T: Send>() {}
        assert_send::<Data>();
        for id in [1, 2] {
            let value = Value::Symbol(id);
            let data = Data::from_constant(&value).unwrap();
            assert_eq!(data.bytes(), 0);
            let restored = std::thread::spawn(move || match data.value() {
                Value::Symbol(restored) => restored,
                _ => panic!("well-known Symbol constant expected"),
            })
            .join()
            .unwrap();
            assert_eq!(restored, id);
            assert!(Data::from_value(&value).is_err());
        }
        for id in [0, 3, u8::MAX] {
            assert!(Data::from_constant(&Value::Symbol(id)).is_err());
        }
    }

    #[test]
    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
    fn shared_thread_data_keeps_bigint_exact_and_owned() {
        fn assert_send<T: Send>() {}
        assert_send::<Data>();
        let original = Value::BigInt(
            crate::bigint::BigInt::parse("-340282366920938463463374607431768211457").unwrap(),
        );
        let data = Data::from_value(&original).unwrap();
        assert!(data.bytes() > 16 && data.bytes() <= crate::bigint::MAX_BYTES);
        let copied = data.value();
        assert_eq!(copied, original);
        let (
            Value::BigInt(crate::bigint::BigInt::Large(a)),
            Value::BigInt(crate::bigint::BigInt::Large(b)),
        ) = (original, copied)
        else {
            panic!("expected large exact values")
        };
        assert!(!Rc::ptr_eq(&a, &b));
    }

    #[test]
    fn shared_thread_data_keeps_primitive_kind_and_all_integer_bits() {
        for (kind, bits) in [(7, u64::MAX), (8, 1u64 << 63), (9, 0x80000000)] {
            let value =
                Value::primitive(super::super::primitives::Primitive::new(kind, bits).unwrap());
            let copied = Data::from_value(&value).unwrap().value();
            assert!(matches!(copied,Value::Primitive(k, b) if k == kind && b.0 == bits));
        }
    }

    #[test]
    fn shared_packed_data_preserves_kind_element_count_and_copy_isolation() {
        let mut source = NativeState::default();
        let one = Value::Number(1.0);
        let kind = Value::Number(7.0);
        let packed = source
            .buffers
            .operation(31, &[&kind, &one, &Value::Null, &Value::Null], 0)
            .unwrap();
        let exact = Value::primitive(crate::primitives::Primitive::new(7, u64::MAX).unwrap());
        source
            .buffers
            .operation(8, &[&packed, &Value::Number(0.0), &exact], 0)
            .unwrap();
        let transferred = Data::from_value(&packed).unwrap();
        let mut destination = NativeState::default();
        let copied = transferred.restore(&mut destination).unwrap();
        assert!(
            matches!(&copied, Value::ByteView(v) if v.kind == 17 && v.length == 1 && v.byte_length() == 8)
        );
        assert_eq!(buffers::element(&copied, 0).unwrap(), exact);
        source
            .buffers
            .operation(8, &[&packed, &Value::Number(0.0), &Value::Number(0.0)], 0)
            .unwrap();
        assert_eq!(buffers::element(&copied, 0).unwrap(), exact);
        let too_large = source
            .buffers
            .operation(
                31,
                &[&kind, &Value::Number(513.0), &Value::Null, &Value::Null],
                0,
            )
            .unwrap();
        assert!(Data::from_value(&too_large).is_err());
    }

    #[test]
    fn shared_plain_data_trees_freeze_once_and_reject_other_objects() {
        fn assert_send<T: Send>() {}
        assert_send::<Data>();
        let mut source = NativeState::default();
        let item = |native: &mut NativeState, title: &str, seconds: f64| {
            let object = native.values.new_object(None, 0).unwrap();
            let Value::Object(reference) = &object else {
                unreachable!()
            };
            for (key, value) in [
                ("title", Value::String(title.into())),
                ("seconds", Value::Number(seconds)),
                ("missing", Value::Undefined),
            ] {
                native
                    .values
                    .put(reference, values::Property::data(key.into(), value), 0)
                    .unwrap();
            }
            object
        };
        let first = item(&mut source, "One", 61.0);
        let second = item(&mut source, "Two", 0.5);
        let bytes = Value::Buffer(Rc::from(vec![1, 2, 3]));
        let tracks = source
            .values
            .new_array(
                vec![
                    Some(first.clone()),
                    None,
                    Some(second),
                    Some(Value::Date(Rc::new(86_400_000.0))),
                    Some(bytes),
                ],
                0,
            )
            .unwrap();
        let data = Data::from_value(&tracks).unwrap();
        assert!(matches!(data, Data::Frozen(_)) && data.bytes() > 0);
        // Freezing copied the tree once: later source changes are not observed.
        let Value::Object(reference) = &first else {
            unreachable!()
        };
        source
            .values
            .put(
                reference,
                values::Property::data("title".into(), Value::String("Changed".into())),
                0,
            )
            .unwrap();
        // Every receiver shares the same block; receiving copies nothing.
        let restored = std::thread::spawn(move || {
            let mut destination = NativeState::default();
            let received = data.restore(&mut destination).unwrap();
            let again = data.restore(&mut destination).unwrap();
            let (Value::Frozen(received), Value::Frozen(again)) = (&received, &again) else {
                panic!("frozen array expected")
            };
            assert!(received.same(again) && received.is_array());
            let Value::Frozen(first) = received.item(0) else {
                panic!("frozen object expected")
            };
            let fields: Vec<String> = first
                .keys()
                .iter()
                .map(|key| format!("{}={}", key, first.get_str(key).display()))
                .collect();
            let date = matches!(received.item(3), Value::Date(time) if *time == 86_400_000.0);
            let buffer = matches!(received.item(4), Value::Buffer(bytes) if bytes[..] == [1, 2, 3]);
            let hole = !received.has("1") && received.item(1) == Value::Undefined;
            (fields.join(","), received.len(), hole, date, buffer)
        })
        .join()
        .unwrap();
        assert_eq!(
            restored,
            (
                "title=One,seconds=61,missing=undefined".to_string(),
                Some(5),
                true,
                true,
                true
            )
        );

        // A cycle, an accessor, a class-like object and a callable are rejected.
        let Value::Array(reference) = &tracks else {
            unreachable!()
        };
        reference.borrow_mut().items.push(Some(tracks.clone()));
        assert!(Data::from_value(&tracks)
            .unwrap_err()
            .to_string()
            .contains("cycle"));
        reference.borrow_mut().items.pop();
        let Value::Object(object) = &first else {
            unreachable!()
        };
        let mut getter = values::Property::data("computed".into(), Value::Undefined);
        getter.accessor = true;
        source.values.put(object, getter, 0).unwrap();
        assert!(Data::from_value(&first)
            .unwrap_err()
            .to_string()
            .contains("accessor"));
        let derived = source.values.new_object(Some(object.clone()), 0).unwrap();
        assert!(Data::from_value(&derived)
            .unwrap_err()
            .to_string()
            .contains("plain objects"));

        // Bounds: 32 levels, 512 values and 16 KiB per payload.
        let mut nested = Value::Number(1.0);
        for _ in 0..32 {
            nested = source.values.new_array(vec![Some(nested)], 0).unwrap();
        }
        assert!(Data::from_value(&nested).is_ok());
        for _ in 0..1 {
            nested = source.values.new_array(vec![Some(nested)], 0).unwrap();
        }
        assert!(Data::from_value(&nested)
            .unwrap_err()
            .to_string()
            .contains("32 levels"));
        let wide = source
            .values
            .new_array(vec![Some(Value::Number(0.0)); 600], 0)
            .unwrap();
        assert!(Data::from_value(&wide)
            .unwrap_err()
            .to_string()
            .contains("512 values"));
        let large = source
            .values
            .new_array(vec![Some(Value::String("x".repeat(4000).into())); 5], 0)
            .unwrap();
        assert!(Data::from_value(&large)
            .unwrap_err()
            .to_string()
            .contains("16384 bytes"));
    }

    #[test]
    fn gc_pending_thread_join_keeps_its_promise_alive() {
        let group = Arc::new(Group::new());
        let mut native = owner(group.clone(), 0);
        let promise = native.asynchronous.promise().unwrap();
        let weak = Rc::downgrade(&promise);
        native.threading.joins.push((worker(&group, 1), promise));
        assert_eq!(native.collect_cycles().reclaimed_nodes, 0);
        assert!(weak.upgrade().is_some());
        native.threading.joins.clear();
        assert_eq!(native.collect_cycles().reclaimed_nodes, 1);
        assert!(weak.upgrade().is_none());
    }

    fn owner(group: Arc<Group>, id: u64) -> NativeState {
        let mut native = NativeState::default();
        native.threading.group = Some(group);
        native.threading.owner = id;
        native
    }

    fn full_queue() -> (Runtime, Arc<Group>, Value) {
        let mut runtime = Runtime::new(crate::tests::fixture(), 0).unwrap();
        let group = Arc::new(Group::new());
        runtime.native.threading.group = Some(group.clone());
        let queue = invoke(
            Operation::QueueCreate,
            &[Value::Number(1.)],
            &mut runtime.native,
        )
        .unwrap();
        invoke(
            Operation::QueueSend,
            &[queue.clone(), Value::Bool(true)],
            &mut runtime.native,
        )
        .unwrap();
        (runtime, group, queue)
    }

    fn settlement(value: &Value) -> async_state::Settlement {
        let Value::Promise(promise) = value else {
            panic!("expected a Promise")
        };
        async_state::settlement(promise)
    }

    #[test]
    fn waiting_send_transfers_its_charge_to_the_queue_without_charging_twice() {
        let (mut runtime, group, queue) = full_queue();
        let args = [queue.clone(), Value::String("data".into())];
        let send = invoke(Operation::QueueSend, &args, &mut runtime.native).unwrap();
        assert_eq!(group.held(), 4);
        group.resize(0, MAX_SHARED_BYTES - 4).unwrap();
        let err = invoke(Operation::QueueSend, &args, &mut runtime.native).unwrap_err();
        assert!(err.contains("shared thread payload"));
        assert_eq!(runtime.native.threading.waits.len(), 1);
        assert_eq!(group.held(), MAX_SHARED_BYTES);
        invoke(
            Operation::QueuePop,
            &[queue.clone(), Value::Number(0.)],
            &mut runtime.native,
        )
        .unwrap();
        assert!(runtime.poll_threads());
        assert!(matches!(
            settlement(&send),
            async_state::Settlement::Fulfilled(Value::Undefined)
        ));
        assert_eq!(group.held(), MAX_SHARED_BYTES);
        group.resize(MAX_SHARED_BYTES - 4, 0).unwrap();
        let read = invoke(Operation::QueueReceive, &[queue], &mut runtime.native).unwrap();
        assert!(
            matches!(settlement(&read), async_state::Settlement::Fulfilled(Value::String(s)) if s.as_str() == "data")
        );
        assert_eq!(group.held(), 0);
    }

    #[test]
    fn closing_or_cancelling_a_pending_send_releases_its_payload() {
        let (mut runtime, group, queue) = full_queue();
        let args = [queue.clone(), Value::String("data".into())];
        let first = invoke(Operation::QueueSend, &args, &mut runtime.native).unwrap();
        invoke(Operation::QueueClose, &[queue], &mut runtime.native).unwrap();
        let second = invoke(Operation::QueueSend, &args, &mut runtime.native).unwrap();
        assert_eq!(group.held(), 4);
        assert!(runtime.poll_threads());
        for send in [&first, &second] {
            assert!(matches!(
                settlement(send),
                async_state::Settlement::Rejected(_)
            ));
        }
        assert_eq!(group.held(), 0);

        let (mut runtime, group, queue) = full_queue();
        invoke(
            Operation::QueueSend,
            &[queue, Value::String("data".into())],
            &mut runtime.native,
        )
        .unwrap();
        assert_eq!(group.held(), 4);
        runtime.native.threading.shutdown();
        assert_eq!(group.held(), 0);
        assert_eq!(group.owner_waits.load(Ordering::Acquire), 0);
    }

    #[test]
    fn failed_thread_reservations_never_publish_work_or_observe_a_join() {
        let (mut runtime, group, queue) = full_queue();
        let args = [queue.clone(), Value::String("data".into())];
        NEXT_SLOTS.with(|count| count.set(usize::MAX));
        let send = invoke(Operation::QueueSend, &args, &mut runtime.native).unwrap();
        assert!(matches!(
            settlement(&send),
            async_state::Settlement::Rejected(_)
        ));
        assert!(runtime.native.threading.waits.is_empty());
        assert_eq!(group.held(), 0);
        let send = invoke(Operation::QueueSend, &args, &mut runtime.native).unwrap();
        assert_eq!(group.held(), 4);
        invoke(
            Operation::QueuePop,
            &[queue.clone(), Value::Number(0.)],
            &mut runtime.native,
        )
        .unwrap();
        NEXT_SLOTS.with(|count| count.set(usize::MAX));
        assert!(runtime.poll_threads());
        assert!(matches!(
            settlement(&send),
            async_state::Settlement::Rejected(_)
        ));
        assert_eq!(group.held(), 0);
        assert!(handle(&queue).resource.lock().unwrap().queue.is_empty());

        let worker = worker(&group, 1);
        let h = runtime
            .native
            .threading
            .create(Kind::Worker, Resource::default(), Some(worker.clone()))
            .unwrap();
        NEXT_SLOTS.with(|count| count.set(usize::MAX));
        let join = invoke(Operation::Join, &[h], &mut runtime.native).unwrap();
        assert!(matches!(
            settlement(&join),
            async_state::Settlement::Rejected(_)
        ));
        assert!(!worker.observed.load(Ordering::Acquire));
        assert!(runtime.native.threading.joins.is_empty());
        assert_eq!(group.owner_waits.load(Ordering::Acquire), 0);
    }

    #[test]
    fn joins_and_waits_use_the_owners_promise_limit_and_reuse_join_storage() {
        let (mut runtime, group, queue) = full_queue();
        let worker = worker(&group, 1);
        let h = runtime
            .native
            .threading
            .create(Kind::Worker, Resource::default(), Some(worker.clone()))
            .unwrap();
        let mut joins = Vec::new();
        for _ in 0..300 {
            joins.push(
                invoke(
                    Operation::Join,
                    std::slice::from_ref(&h),
                    &mut runtime.native,
                )
                .unwrap(),
            );
            invoke(
                Operation::QueueSend,
                &[queue.clone(), Value::String("x".into())],
                &mut runtime.native,
            )
            .unwrap();
        }
        assert_eq!(group.held(), 300);
        assert_eq!(group.owner_waits.load(Ordering::Acquire), 600);
        let storage = runtime.native.threading.joins.as_ptr();
        assert!(!runtime.poll_threads());
        assert_eq!(runtime.native.threading.joins.as_ptr(), storage);
        worker.finish(Outcome::Returned(Data::Bool(true)), &group);
        invoke(Operation::QueueClose, &[queue], &mut runtime.native).unwrap();
        assert!(runtime.poll_threads());
        assert_eq!(group.owner_waits.load(Ordering::Acquire), 0);
        assert_eq!(group.held(), 0);
        for join in joins {
            assert!(matches!(
                settlement(&join),
                async_state::Settlement::Fulfilled(Value::Bool(true))
            ));
        }
    }

    #[test]
    fn group_failures_reach_every_polled_control_word() {
        let word = |control: &ExecutionControl| unsafe {
            (*control.poll_word()).load(Ordering::Acquire)
        };
        let group = Group::new();
        let (owner, worker, late) = (
            ExecutionControl::default(),
            ExecutionControl::default(),
            ExecutionControl::default(),
        );
        group.watch(&owner);
        group.watch(&worker);
        group.watch(&ExecutionControl::default());
        assert_eq!((word(&owner), word(&worker)), (0, 0));
        group.fail("worker failed".into());
        group.watch(&late);
        for control in [&owner, &worker, &late] {
            assert_ne!(word(control), 0);
            // The word only selects the helper. The group holds the error.
            assert_eq!(control.failure(), None);
            control.clear_watchdog();
            assert_eq!(word(control), 0);
        }
        // A dropped owner no longer keeps an entry.
        assert_eq!(group.controls.lock().unwrap().len(), 3);
    }

    #[test]
    fn native_checkpoint_observes_fatal_worker_failure_before_execution() {
        unsafe extern "C" fn checked_entry(ctx: *mut crate::aot::Context) -> i32 {
            crate::aot::uvm_aot_checkpoint(ctx, 0, 0, 0)
        }
        let group = Arc::new(Group::new());
        *group.fatal.lock().unwrap() = Some("worker failed before native entry".into());
        group.has_fatal.store(1, Ordering::Release);
        let mut native = owner(group, 0);
        let functions = [crate::tests::function(
            vec![crate::tests::instruction(16, 0, 0, 0)],
            1,
        )];
        // The fatal checkpoint precedes the one original instruction, so this
        // test's native entry exits before either managed or native side effects.
        let compiled = unsafe { crate::aot::CompiledProgram::new(0, vec![checked_entry]) };
        let mut metrics = crate::Metrics::default();
        let failure = crate::execution::execute_arguments(
            &functions,
            0,
            &[],
            &[],
            &[],
            &mut [],
            &mut [],
            0,
            &mut metrics,
            &mut 0,
            &mut native,
            &crate::Assets::default(),
            Some(&compiled),
        )
        .unwrap_err();
        assert_eq!(failure.pc, 0);
        assert_eq!(metrics.instructions, 0);
        assert!(
            matches!(failure.error, crate::ExecutionError::Trap(message) if message == "worker failed before native entry")
        );
    }
    fn handle(value: &Value) -> Arc<Handle> {
        match value {
            Value::ThreadHandle(handle) => handle.clone(),
            _ => panic!("expected handle"),
        }
    }
    fn worker(group: &Arc<Group>, id: u64) -> Arc<Worker> {
        Arc::new(Worker {
            id,
            stop: AtomicBool::new(false),
            control: ExecutionControl::default(),
            outcome: Mutex::new(None),
            native: Mutex::new(None),
            observed: AtomicBool::new(false),
            group: Arc::downgrade(group),
            outcome_bytes: AtomicUsize::new(0),
        })
    }

    #[test]
    fn completed_unreferenced_workers_are_reclaimed_without_polling_async_jobs() {
        let group = Arc::new(Group::new());
        let mut native = owner(group.clone(), 1);
        for id in 1..=300 {
            let worker = worker(&group, id);
            worker.finish(
                Outcome::Returned(Data::String("x".repeat(MAX_DATA))),
                &group,
            );
            native.threading.children.push(worker);
            assert_eq!(group.held(), MAX_DATA);
            native.threading.retire_children();
            assert!(native.threading.children.is_empty());
            assert_eq!(group.held(), 0);
        }
    }

    #[test]
    fn retained_results_share_the_payload_quota_and_refund_it_when_released() {
        let group = Arc::new(Group::new());
        let mut workers = Vec::new();
        for id in 1..=17 {
            let worker = worker(&group, id);
            worker.finish(
                Outcome::Returned(Data::String("x".repeat(MAX_DATA))),
                &group,
            );
            workers.push(worker);
        }
        assert_eq!(group.held(), MAX_SHARED_BYTES);
        assert!(matches!(
            *workers[16].outcome.lock().unwrap(),
            Some(Outcome::Fatal(_))
        ));
        drop(workers);
        assert_eq!(group.held(), 0);
    }

    #[test]
    fn retained_failure_is_reported_only_after_its_last_handle_disappears() {
        let group = Arc::new(Group::new());
        let mut native = owner(group.clone(), 1);
        let worker = worker(&group, 2);
        worker.finish(Outcome::Error("expected".into()), &group);
        native.threading.children.push(worker.clone());
        native.threading.retire_children();
        assert!(group.logs.lock().unwrap().is_empty());
        assert!(!native.threading.pending());
        drop(worker);
        native.threading.retire_children();
        assert_eq!(group.logs.lock().unwrap().len(), 1);
        assert!(native.threading.children.is_empty());
    }

    #[test]
    fn fatal_worker_error_interrupts_an_indefinite_native_wait() {
        let group = Arc::new(Group::new());
        let mut main = owner(group.clone(), 1);
        let notification = invoke(Operation::NotifyCreate, &[], &mut main).unwrap();
        let notification = handle(&notification);
        let child_group = group.clone();
        let control = ExecutionControl::default();
        let child_control = control.clone();
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(0);
        let (result_tx, result_rx) = std::sync::mpsc::channel();
        let child = std::thread::spawn(move || {
            let mut native = owner(child_group, 2);
            native.threading.control = child_control;
            ready_tx.send(()).unwrap();
            let error = invoke(
                Operation::NotifyWait,
                &[Value::ThreadHandle(notification), Value::Number(-1.)],
                &mut native,
            )
            .unwrap_err();
            result_tx.send(error).unwrap();
        });
        ready_rx.recv().unwrap();
        *group.fatal.lock().unwrap() = Some("worker failure".into());
        group.has_fatal.store(1, Ordering::Release);
        group.wake_all();
        let result = result_rx.recv_timeout(Duration::from_secs(1));
        control.cancel();
        group.wake_all();
        child.join().unwrap();
        assert_eq!(result.unwrap(), "worker failure");
    }

    #[test]
    fn shared_payload_budget_is_released_on_replacement_and_last_handle_drop() {
        let group = Arc::new(Group::new());
        let mut native = owner(group.clone(), 1);
        let mut handles = Vec::new();
        for _ in 0..16 {
            handles.push(
                invoke(
                    Operation::SharedCreate,
                    &[Value::String("a".repeat(4096).into())],
                    &mut native,
                )
                .unwrap(),
            );
        }
        assert_eq!(group.held(), MAX_SHARED_BYTES);
        assert!(invoke(
            Operation::SharedCreate,
            &[Value::String("x".into())],
            &mut native
        )
        .is_err());
        invoke(
            Operation::SharedWrite,
            &[handles[0].clone(), Value::Number(1.)],
            &mut native,
        )
        .unwrap();
        assert_eq!(group.held(), MAX_SHARED_BYTES - 4096);
        drop(handles);
        assert_eq!(group.held(), 0);
    }

    #[test]
    fn queue_close_preserves_messages_and_releases_their_storage_when_drained() {
        let group = Arc::new(Group::new());
        let mut native = owner(group.clone(), 1);
        let queue = invoke(Operation::QueueCreate, &[Value::Number(1.)], &mut native).unwrap();
        assert_eq!(
            invoke(
                Operation::QueuePush,
                &[
                    queue.clone(),
                    Value::String("first".into()),
                    Value::Number(0.)
                ],
                &mut native
            )
            .unwrap(),
            Value::Bool(true)
        );
        assert_eq!(
            invoke(
                Operation::QueuePush,
                &[
                    queue.clone(),
                    Value::String("second".into()),
                    Value::Number(0.)
                ],
                &mut native
            )
            .unwrap(),
            Value::Bool(false)
        );
        invoke(Operation::QueueClose, &[queue.clone()], &mut native).unwrap();
        assert_eq!(group.held(), 5);
        let first = invoke(
            Operation::QueuePop,
            &[queue.clone(), Value::Number(0.)],
            &mut native,
        )
        .unwrap();
        let Value::Array(first) = first else {
            panic!("expected result tuple")
        };
        assert_eq!(
            first.borrow().items,
            vec![Some(Value::Bool(true)), Some(Value::String("first".into()))]
        );
        assert_eq!(group.held(), 0);
        let last = invoke(
            Operation::QueuePop,
            &[queue, Value::Number(-1.)],
            &mut native,
        )
        .unwrap();
        let Value::Array(last) = last else {
            panic!("expected result tuple")
        };
        assert_eq!(last.borrow().items[0], Some(Value::Bool(false)));
    }

    #[test]
    fn cancellation_interrupts_a_native_wait_without_moving_managed_values() {
        let group = Arc::new(Group::new());
        let mut main = owner(group.clone(), 1);
        let value = invoke(Operation::NotifyCreate, &[], &mut main).unwrap();
        let notify = handle(&value);
        let control = ExecutionControl::default();
        let cancel = control.clone();
        let worker = std::thread::spawn(move || {
            // Every Rc value and Registry is constructed on this worker.
            let mut native = owner(group, 2);
            native.threading.control = control;
            invoke(
                Operation::NotifyWait,
                &[Value::ThreadHandle(notify), Value::Number(-1.)],
                &mut native,
            )
            .unwrap_err()
        });
        cancel.cancel();
        assert!(worker.join().unwrap().contains("cancelled"));
    }

    #[test]
    fn held_hint_counts_only_successful_locks_and_heals_abandoned_handles() {
        let mut first = owner(Arc::new(Group::new()), 1);
        let lock = invoke(Operation::MutexCreate, &[], &mut first).unwrap();
        let other = invoke(Operation::MutexCreate, &[], &mut first).unwrap();
        assert!(!first.threading.holds_lock());
        for target in [&lock, &other] {
            let args = [target.clone(), Value::Number(0.)];
            invoke(Operation::MutexLock, &args, &mut first).unwrap();
            assert!(invoke(Operation::MutexLock, &args, &mut first).is_err());
            assert!(first.threading.holds_lock());
        }
        assert_eq!(first.threading.held.get(), 2);
        invoke(Operation::MutexUnlock, &[lock], &mut first).unwrap();
        assert!(first.threading.holds_lock());
        drop(other);
        assert!(!first.threading.holds_lock());
        assert_eq!(first.threading.held.get(), 0);
    }

    #[test]
    fn abandoned_mutex_is_poisoned_and_cannot_be_unlocked_by_another_owner() {
        let group = Arc::new(Group::new());
        let mut first = owner(group.clone(), 1);
        let mut second = owner(group, 2);
        let lock = invoke(Operation::MutexCreate, &[], &mut first).unwrap();
        invoke(
            Operation::MutexLock,
            &[lock.clone(), Value::Number(0.)],
            &mut first,
        )
        .unwrap();
        assert!(invoke(Operation::MutexUnlock, &[lock.clone()], &mut second)
            .unwrap_err()
            .contains("owner"));
        first.threading.shutdown();
        assert!(invoke(
            Operation::MutexLock,
            &[lock, Value::Number(0.)],
            &mut second
        )
        .unwrap_err()
        .contains("poisoned"));
    }

    #[test]
    fn captures_reject_ordinary_objects_and_copy_trusted_prototype_cycles() {
        let mut native = NativeState::default();
        let record = native.values.new_object(None, 0).unwrap();
        assert!(Graph::capture(&record).is_err());
        let cell = native.asynchronous.cell(record.clone()).unwrap();
        let callback = native
            .asynchronous
            .callable(async_state::Callable::Function {
                function: 0,
                captures: vec![cell],
            })
            .unwrap();
        let Value::Object(record) = &record else {
            unreachable!()
        };
        record.borrow_mut().constructor = Some(callback.clone());
        let graph = Graph::capture(&callback).unwrap();
        let mut child = NativeState::default();
        let copy = graph.restore(&mut child).unwrap();
        assert_ne!(copy, callback);
        let Value::Callable(copy) = copy else {
            unreachable!()
        };
        let async_state::Callable::Function { captures, .. } = &*copy else {
            unreachable!()
        };
        let Value::Cell(cell) = &captures[0] else {
            unreachable!()
        };
        let Value::Object(object) = &*cell.borrow() else {
            unreachable!()
        };
        assert!(!Rc::ptr_eq(record, object));
        assert_eq!(
            object.borrow().constructor,
            Some(Value::Callable(copy.clone()))
        );
    }

    // Native code reads a variable of a proven type without a tag check.
    #[test]
    fn a_worker_owns_a_copy_of_each_variable_with_its_type() {
        let mut native = NativeState::default();
        for value in [Value::from(43i32), Value::from(7u8), Value::Number(-0.), Value::Bool(true), Value::String("text".into())] {
            let Value::Cell(source) = native.asynchronous.cell(value.clone()).unwrap() else { unreachable!() };
            let captures = vec![Value::Cell(source.clone()), Value::Cell(source.clone())];
            let callback = native.asynchronous.callable(async_state::Callable::Function { function: 0, captures }).unwrap();
            let graph = Graph::capture(&callback).unwrap();
            let mut child = NativeState::default();
            let Value::Callable(copy) = graph.restore(&mut child).unwrap() else { unreachable!() };
            let async_state::Callable::Function { captures, .. } = &*copy else { unreachable!() };
            let [Value::Cell(first), Value::Cell(second)] = &captures[..] else { unreachable!() };
            assert!(crate::variable::CellRef::ptr_eq(first, second) && !crate::variable::CellRef::ptr_eq(first, &source));
            assert_eq!(*first.borrow(), value);
            assert_eq!(crate::typed::Rep::of(&first.borrow()), crate::typed::Rep::of(&value));
            *first.borrow_mut() = Value::Undefined;
            assert_eq!(*source.borrow(), value);
        }
    }
}

#[cfg(all(test, not(target_os = "espidf")))]
mod json_transfer_tests {
    use super::*;
    use crate::aot::{FixedJsonAction as A, FixedJsonNode as N, FixedJsonSchema as S};
    use crate::typed::decode::Schema;

    // Keep id and validate the discarded label. Each owner needs its own
    // mutable shape cache even when its field names and wire are in flash.
    const WIRE: &[u8] = &[
        2, 0, 3, 0, 2, 3, 6, 2, 0,
        2, 0, b'i', b'd', 0, 0, 0,
        5, 0, b'l', b'a', b'b', b'e', b'l', 1, 0, 0,
        1,
    ];
    static NODES: &[N] = &[
        N::Number,
        N::Text,
        N::Object {
            fields: &[
                S::field(S::text(WIRE, 11, 2), 0, 0, 0, A::Number),
                S::field(S::text(WIRE, 18, 5), 1, 0, 1, A::Text),
            ],
            direct: Some((2, 1, 2, false)),
            layout: None,
        },
    ];
    static PLAN: S = S::new(WIRE, 0, WIRE.len(), 7, NODES);

    fn exercise(schema: &Schema) {
        let mut values = values::Registry::default();
        let mut buffers = buffers::Registry::default();
        for input in [r#"{"id":7,"label":"x"}"#, r#"{"label":"y","id":7}"#] {
            let value = schema.decode(input, &mut values, &mut buffers, &mut 0).unwrap();
            let Value::Object(object) = value else { panic!("expected a projection") };
            let owner = object.borrow();
            assert_eq!(owner.properties.find("id"), Some(0));
            assert_eq!(owner.properties.get(0).unwrap().value.as_ref(), &Value::Number(7.0));
            assert!(owner.properties.find("label").is_none());
        }
        let error = schema.decode(r#"{"id":7,"label":0}"#, &mut values, &mut buffers, &mut 0).unwrap_err();
        assert_eq!((error.code, error.path.as_str()), ("kind", "$.label"));
    }

    #[test]
    fn fixed_worker_schemas_share_the_plan_and_rebuild_local_state() {
        let value = Value::JsonSchema(Rc::new(PLAN.instantiate()));
        assert!(Data::from_value(&value).is_err());
        let template = Arc::new(Data::from_constant(&value).unwrap());
        drop(value);
        let charge = Schema::parse(WIRE).unwrap().storage_bytes();
        assert_eq!(template.bytes(), WIRE.len());
        let workers = [0, 1].map(|_| {
            let template = Arc::clone(&template);
            std::thread::spawn(move || {
                let Value::JsonSchema(schema) = template.value() else { panic!() };
                let Value::JsonSchema(other) = template.value() else { panic!() };
                assert!(!Rc::ptr_eq(&schema, &other));
                for owner in [schema, other] {
                    assert!(std::ptr::eq(owner.fixed().unwrap(), &PLAN));
                    assert!(std::ptr::eq(owner.bytes(), PLAN.wire));
                    assert_eq!(owner.storage_bytes(), charge);
                    exercise(&owner);
                }
            })
        });
        for worker in workers {
            worker.join().unwrap();
        }
    }

    #[test]
    fn checked_worker_schemas_keep_the_wire_fallback() {
        let value = Value::JsonSchema(Rc::new(Schema::parse(WIRE).unwrap()));
        assert!(Data::from_value(&value).is_err());
        let data = Data::from_constant(&value).unwrap();
        drop(value);
        assert_eq!(data.bytes(), WIRE.len());
        let Value::JsonSchema(schema) = data.value() else { panic!() };
        assert!(schema.fixed().is_none());
        assert_eq!(schema.bytes(), PLAN.wire);
        exercise(&schema);
    }
}

#[cfg(all(test, any(not(target_os = "espidf"), feature = "regexp")))]
mod regexp_transfer_tests {
    use super::*;
    fn program() -> crate::regexp::ProgramRef {
        let mut bytes = b"RXP1".to_vec();
        bytes.extend_from_slice(&[0, 0, 0, 0, 1, 0, 0, 0, 0, 0]);
        bytes.extend_from_slice(&[0; 8]);
        crate::regexp::ProgramRef::local(crate::regexp::Program::decode(&bytes).unwrap())
    }
    #[test]
    #[cfg(any(not(target_os = "espidf"), feature = "fixed-aot"))]
    fn linked_matchers_share_instructions_but_keep_private_last_index() {
        use crate::aot::{FixedRegExp, FixedRegExpOp as Op};
        use crate::regexp::{Instance, ProgramRef};
        static PATTERN: FixedRegExp = FixedRegExp::new(
            "[ac]", 1, 0, 1, &[Op::new(0, 0, 0, 0), Op::new(1, 0, 0, 0)],
            &[std::borrow::Cow::Borrowed(&[(97, 97), (99, 99)])],
        );
        let source = Value::RegExpProgram(ProgramRef::Fixed(&PATTERN.0));
        assert!(Data::from_value(&source).is_err());
        let data = Data::from_constant(&source).unwrap();
        let wire = PATTERN.0.encode();
        assert_eq!(data.bytes(), wire.len());
        assert_eq!(PATTERN.0.encoded_len(), wire.len());
        let charge = crate::regexp::Program::decode(&wire).unwrap().storage_bytes();
        let mut original = Instance::new(ProgramRef::Fixed(&PATTERN.0));
        original.last_index = Value::Number(8.0);
        std::thread::spawn(move || {
            let restored = data.value();
            assert_eq!(restored.string_bytes(), charge);
            let Value::RegExpProgram(program) = restored else { panic!() };
            assert!(std::ptr::eq(&*program, &PATTERN.0));
            let mut local = Instance::new(program);
            assert_eq!(local.last_index, Value::Number(0.0));
            let found = local.program.find("bc", 0, false, false, || Ok(())).unwrap().unwrap();
            assert_eq!((found.start, found.end), (1, 2));
            local.last_index = Value::Number(found.end as f64);
            assert_eq!(local.last_index, Value::Number(2.0));
        }).join().unwrap();
        assert_eq!(original.last_index, Value::Number(8.0));
    }

    #[cfg(any(not(target_os = "espidf"), not(feature = "fixed-aot")))]
    #[test]
    fn immutable_regexp_programs_restore_on_worker_without_moving_rc() {
        let original = program();
        let bytes = original.encode();
        let data = Data::from_constant(&Value::RegExpProgram(original.clone())).unwrap();
        assert_eq!(original.encoded_len(), bytes.len());
        assert_eq!(data.bytes(), bytes.len());
        let copied = std::thread::spawn(move || {
            let Value::RegExpProgram(restored) = data.value() else {
                panic!("program expected")
            };
            assert!(restored
                .find("abc", 0, false, false, || Ok(()))
                .unwrap()
                .is_some());
            restored.encode()
        })
        .join()
        .unwrap();
        assert_eq!(copied, bytes);
        // General messages/captures cannot smuggle mutable matcher state.
        assert!(Data::from_value(&Value::RegExpProgram(original.clone())).is_err());
        let instance = Value::RegExp(Rc::new(RefCell::new(crate::regexp::Instance::new(
            original,
        ))));
        assert!(Data::from_value(&instance).is_err());
    }
    #[test]
    fn infrastructure_array_transfer_rejects_named_properties_instead_of_dropping_them() {
        let mut registry = values::Registry::default();
        let array = registry.new_array(Vec::new(), 0).unwrap();
        registry
            .set(&array, "input".into(), Value::String("retained".into()), 0)
            .unwrap();
        let mut graph = Graph {
            nodes: Vec::new(),
            root: 0,
            bytes: 0,
        };
        assert!(graph
            .add(&array, true, &mut HashMap::new())
            .unwrap_err()
            .contains("named properties"));
    }
}

#[cfg(all(test, any(not(target_os = "espidf"), feature = "packed-records")))]
mod record_layout_transfer_tests {
    use super::*;
    #[test]
    #[cfg(any(not(target_os = "espidf"), feature = "fixed-aot"))]
    fn linked_layouts_preserve_table_identity_charges_and_class_id() {
        use crate::aot::{FixedField, FixedLayout};
        use crate::record_layout::LayoutRef;
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<Data>();
        static FIELDS: &[FixedField] = &[
            FixedField::new("flag", 12, 0),
            FixedField::new("id", 11, 8),
            FixedField::new("name", 13, 0),
        ];
        static SIMPLE: FixedLayout = FixedLayout::new(FIELDS);
        static BRANDED: FixedLayout = FixedLayout::with_class(FIELDS, 0xabcd);
        for (layout, id) in [(&SIMPLE.layout, 0), (&BRANDED.layout, 0xabcd)] {
            let value = Value::RecordLayout(LayoutRef::Fixed(layout));
            assert!(Data::from_value(&value).is_err());
            let data = Data::from_constant(&value).unwrap();
            assert_eq!(data.bytes(), 4 + 2 + 4 + 9 + if id == 0 { 0 } else { 2 });
            std::thread::spawn(move || {
                let Value::RecordLayout(restored) = data.value() else { panic!() };
                assert!(std::ptr::eq(&*restored, layout));
                assert_eq!(restored.class_id, id);
                assert_eq!(restored.byte_len(), 16);
                assert_eq!(restored.fields()[2].offset, 0);
                assert!(restored.mixed());
            }).join().unwrap();
        }
    }

    #[cfg(any(not(target_os = "espidf"), not(feature = "fixed-aot")))]
    #[test]
    fn class_layout_metadata_preserves_both_id_bytes_for_worker_execution() {
        use crate::record_layout::{Layout, LayoutRef};
        let layout = Layout::checked(vec![("x".into(), 11)], 0xabcd).unwrap();
        let source = Value::RecordLayout(LayoutRef::new(layout));
        let copy = Data::from_constant(&source).unwrap();
        assert_eq!(copy.bytes(), 1 + 3 + 2);
        let Value::RecordLayout(restored) = copy.value() else { panic!("layout expected") };
        assert_eq!(restored.class_id, 0xabcd);
        assert!(Data::from_value(&source).is_err());
    }

    #[cfg(any(not(target_os = "espidf"), not(feature = "fixed-aot")))]
    #[test]
    fn packed_record_layouts_restore_as_owner_local_metadata() {
        let fields = vec![
            ("count".to_string(), 5),
            ("wide".to_string(), 7),
            ("gain".to_string(), 9),
        ];
        let original = crate::record_layout::LayoutRef::new(crate::record_layout::Layout::new(fields.clone()).unwrap());
        let original_ptr = std::ptr::from_ref(&*original) as usize;
        let data = Data::from_constant(&Value::RecordLayout(original.clone())).unwrap();
        assert_eq!(data.bytes(), 5 + 4 + 4 + 9);
        let copied = std::thread::spawn(move || {
            let Value::RecordLayout(layout) = data.value() else {
                panic!("layout expected")
            };
            assert_ne!(std::ptr::from_ref(&*layout) as usize, original_ptr);
            assert_eq!(layout.byte_len(), 24);
            layout
                .fields()
                .iter()
                .map(|field| (field.key.to_string(), field.kind, field.offset))
                .collect::<Vec<_>>()
        })
        .join()
        .unwrap();
        assert_eq!(
            copied,
            vec![
                ("count".into(), 5, 0),
                ("wide".into(), 7, 8),
                ("gain".into(), 9, 16)
            ]
        );
        // Internal metadata is not an ordinary user message or capture.
        assert!(Data::from_value(&Value::RecordLayout(original)).is_err());
    }
}
