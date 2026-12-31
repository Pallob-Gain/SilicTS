// SilicTS owned native completions and runtime-thread Promise settlement.
// Project license not yet selected. External C library ABI v1 stays synchronous.
//! Trusted platform operations return managed Promises without retaining a native
//! stack or exposing application values across threads. Providers own request
//! bytes until completion/cancellation and must implement bounded nonblocking
//! start/cancel operations. No worker thread is created by this bridge.

use super::{native::Type, platform::SharedHardware, Runtime, Value};
use std::rc::Rc;
use std::sync::atomic::{AtomicUsize, Ordering};
// The operation table, completion queue and Promise settlement. Firmware
// built for a package without asynchronous imports links none of them.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
use {
    super::{async_state, system::acquire_word, NativeState},
    std::cell::RefCell,
    std::collections::{BTreeMap, VecDeque},
    std::sync::atomic::AtomicU32,
    std::sync::{Arc, Mutex},
};

pub const MAX_PENDING: usize = 64;
pub const MAX_PAYLOAD_BYTES: usize = 65536;
pub const MAX_PENDING_BYTES: usize = 512 * 1024;
pub const MAX_QUEUED_COMPLETIONS: usize = 64;
pub const MAX_QUEUED_BYTES: usize = 512 * 1024;
#[path = "native_data.rs"]
mod data;
pub use data::OwnedData;

static NEXT_MOUNT: AtomicUsize = AtomicUsize::new(1);

/// Build-approved asynchronous native import. The loader validates this separate
/// registry; an application type assertion cannot create one. `result` describes
/// the Promise's fulfilled value, not the synchronous native C ABI result.
#[derive(Debug)]
pub struct Binding {
    pub name: &'static str,
    pub version: u16,
    pub parameters: &'static [Type],
    pub result: Type,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct OperationId {
    mount: usize,
    sequence: u64,
}
impl OperationId {
    pub fn mount(self) -> usize {
        self.mount
    }
    pub fn sequence(self) -> u64 {
        self.sequence
    }
}

/// Provider identity, never a pointer. The provider validates kind and lifetime.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NativeHandle {
    pub kind: u8,
    pub id: u64,
    pub generation: u64,
}

#[derive(Debug)]
pub(super) struct ManagedHandle {
    mount: usize,
    token: NativeHandle,
}
// Conservatively charge each live alias, just as immutable native buffers are
// charged. Include the Rc strong/weak counters as well as the capability token.
pub(super) const HANDLE_BYTES: usize =
    std::mem::size_of::<ManagedHandle>() + 2 * std::mem::size_of::<usize>();

/// Owned, thread-transferable data only. There are deliberately no managed
/// callbacks, Rc values, raw pointers, or mutable borrowed views in this enum.
#[derive(Debug, PartialEq)]
pub enum OwnedValue {
    Null,
    Number(f64),
    Boolean(bool),
    String(String),
    Buffer(Vec<u8>),
    Handle(NativeHandle),
    Data(OwnedData),
}
impl OwnedValue {
    fn kind(&self) -> Type {
        match self {
            Self::Null => Type::Void,
            Self::Number(_) => Type::Number,
            Self::Boolean(_) => Type::Boolean,
            Self::String(_) => Type::String,
            Self::Buffer(_) => Type::Buffer,
            Self::Handle(_) => Type::Handle,
            Self::Data(_) => Type::Data,
        }
    }
    fn bytes(&self) -> usize {
        match self {
            Self::String(v) => v.len(),
            Self::Buffer(v) => v.len(),
            Self::Handle(_) => HANDLE_BYTES,
            Self::Data(data) => data.storage_bytes(),
            _ => 0,
        }
    }
    fn into_managed(
        self,
        result: Type,
        mount: usize,
        registry: &mut crate::values::Registry,
        other: usize,
    ) -> crate::Result<Value> {
        // Built-in write/send adapters transport a numeric byte count.
        // Validate its declared width before publishing the typed Promise.
        if let (Type::Primitive(6), Self::Number(n)) = (result, &self) {
            let count = *n as i32;
            if count >= 0 && f64::from(count) == *n {
                return Ok(Value::from(count));
            }
            return Err("async native byte count is not a nonnegative int".into());
        }
        if self.kind() != result {
            return Err("async native result violates its declared type".into());
        }
        Ok(match self {
            Self::Null => Value::Undefined,
            Self::Number(v) => Value::Number(v),
            Self::Boolean(v) => Value::Bool(v),
            Self::String(v) => Value::String(v.into()),
            Self::Buffer(v) => Value::Buffer(Rc::from(v)),
            Self::Handle(token) => Value::NativeHandle(Rc::new(ManagedHandle { mount, token })),
            Self::Data(data) => return data.into_managed(registry, other),
        })
    }
}

#[derive(Debug)]
pub struct Request {
    pub id: OperationId,
    pub operation: &'static str,
    pub version: u16,
    pub arguments: Vec<OwnedValue>,
}

#[derive(Debug, PartialEq)]
pub enum StartError {
    /// Ordinary unavailability, timeout, or device failure; reject the Promise.
    Rejected(String),
    /// Provider invariant failure; retain the runtime's fatal trap policy.
    Trap(String),
}
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Resolved(OwnedValue),
    Rejected(String),
    Trap(String),
}
impl Outcome {
    fn bytes(&self) -> usize {
        match self {
            Self::Resolved(v) => v.bytes(),
            Self::Rejected(v) | Self::Trap(v) => v.len(),
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SendErrorKind {
    Closed,
    Stale,
    Duplicate,
    Full,
    TooLarge,
}
/// Retains the attempted outcome so a provider can retry Full without copying or
/// losing its completion. Closed/Stale/Duplicate are terminal for that sender.
#[derive(Debug)]
pub struct SendError {
    pub kind: SendErrorKind,
    pub outcome: Outcome,
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
#[derive(Default)]
struct Queue {
    closed: bool,
    active: BTreeMap<OperationId, bool>,
    completions: VecDeque<(OperationId, Outcome)>,
    /// Queued payload bytes, at most MAX_QUEUED_BYTES. Changed only while the
    /// queue is locked; the owner reads it without the lock for its storage
    /// quota, which is a snapshot either way because producers may complete
    /// right after any read.
    bytes: Arc<AtomicU32>,
    /// The number of queued completions, published under the lock after
    /// every change. A provider's `complete` returns only after publishing,
    /// and it wakes the owner afterwards, so an idle owner turn reads zero
    /// without locking the queue and a nonzero count is never missed.
    ready: Arc<AtomicU32>,
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
impl Queue {
    fn bytes(&self) -> usize {
        acquire_word(&self.bytes) as usize
    }
    fn add_bytes(&self, bytes: usize) {
        self.bytes
            .store((self.bytes() + bytes) as u32, Ordering::Release);
    }
    fn remove_bytes(&self, bytes: usize) {
        self.bytes
            .store((self.bytes() - bytes) as u32, Ordering::Release);
    }
    fn publish_ready(&self) {
        self.ready
            .store(self.completions.len() as u32, Ordering::Release);
    }
    fn remove(&mut self, id: OperationId) {
        self.active.remove(&id);
        if let Some(index) = self.completions.iter().position(|(key, _)| *key == id) {
            let (_, outcome) = self.completions.remove(index).unwrap();
            self.remove_bytes(outcome.bytes());
            self.publish_ready();
        }
    }
    fn close(&mut self) {
        self.closed = true;
        self.active.clear();
        self.completions.clear();
        self.bytes.store(0, Ordering::Release);
        self.publish_ready();
    }
}

/// Cloneable Send+Sync endpoint tied to exactly one accepted operation. Sending
/// queues owned data; it never calls user code or settles a Promise on this thread.
#[derive(Clone)]
pub struct CompletionSender {
    id: OperationId,
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
    queue: Arc<Mutex<Queue>>,
}
impl std::fmt::Debug for CompletionSender {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CompletionSender")
            .field("id", &self.id)
            .finish()
    }
}
impl CompletionSender {
    pub fn id(&self) -> OperationId {
        self.id
    }
    /// Firmware without the completion bridge starts no operation, so no
    /// provider holds a sender; one could only report the closed queue.
    #[cfg(all(target_os = "espidf", feature = "fixed-no-native-async"))]
    pub fn complete(&self, outcome: Outcome) -> Result<(), SendError> {
        Err(SendError {
            kind: SendErrorKind::Closed,
            outcome,
        })
    }
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
    pub fn complete(&self, outcome: Outcome) -> Result<(), SendError> {
        let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        let error = if queue.closed {
            Some(SendErrorKind::Closed)
        } else if !queue.active.contains_key(&self.id) {
            Some(SendErrorKind::Stale)
        } else if queue.active[&self.id] {
            Some(SendErrorKind::Duplicate)
        } else if outcome.bytes() > MAX_PAYLOAD_BYTES {
            Some(SendErrorKind::TooLarge)
        } else if queue.completions.len() >= MAX_QUEUED_COMPLETIONS
            || outcome.bytes() > MAX_QUEUED_BYTES.saturating_sub(queue.bytes())
        {
            Some(SendErrorKind::Full)
        } else {
            None
        };
        if let Some(kind) = error {
            return Err(SendError { kind, outcome });
        }
        queue.add_bytes(outcome.bytes());
        queue.active.insert(self.id, true);
        queue.completions.push_back((self.id, outcome));
        queue.publish_ready();
        Ok(())
    }
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
struct Pending {
    promise: Rc<RefCell<async_state::Promise>>,
    result: Type,
    request_bytes: usize,
}
/// Exhaustion fails closed instead of wrapping and reusing an identity.
fn next_mount() -> usize {
    NEXT_MOUNT
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
        .unwrap_or(0)
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
pub(super) struct State {
    mount: usize,
    next_operation: u64,
    queue: Arc<Mutex<Queue>>,
    /// The queue's byte count, read without locking it.
    queued: Arc<AtomicU32>,
    /// The queue's completion count, read without locking it.
    ready: Arc<AtomicU32>,
    pending: BTreeMap<OperationId, Pending>,
    request_bytes: usize,
}
/// Fixed firmware whose verified package resolves no asynchronous import
/// (`fixed-no-native-async`). Mount identities remain for owner-local
/// capabilities; there is no operation table, completion queue or provider
/// poll, and the loader rejects every asynchronous import in this build.
#[cfg(all(target_os = "espidf", feature = "fixed-no-native-async"))]
pub(super) struct State {
    mount: usize,
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
impl Default for State {
    fn default() -> Self {
        let queue = Queue::default();
        let (queued, ready) = (queue.bytes.clone(), queue.ready.clone());
        Self {
            mount: next_mount(),
            next_operation: 0,
            queue: Arc::new(Mutex::new(queue)),
            queued,
            ready,
            pending: BTreeMap::new(),
            request_bytes: 0,
        }
    }
}
#[cfg(all(target_os = "espidf", feature = "fixed-no-native-async"))]
impl Default for State {
    fn default() -> Self {
        Self {
            mount: next_mount(),
        }
    }
}
#[cfg(all(target_os = "espidf", feature = "fixed-no-native-async"))]
impl State {
    pub(super) fn pending(&self) -> bool {
        false
    }
    pub(super) fn has_completions(&self) -> bool {
        false
    }
    pub(super) fn storage_bytes(&self) -> usize {
        0
    }
    pub(super) fn shutdown(&mut self, _: Option<&SharedHardware>) {}
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
impl Drop for State {
    fn drop(&mut self) {
        self.queue.lock().unwrap_or_else(|e| e.into_inner()).close();
    }
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
fn rejection(message: String) -> Value {
    Value::Error(Rc::new(super::ErrorValue {
        name: "Error",
        message,
        errors: None,
    }))
}
impl State {
    /// Owner-local synchronous capabilities share the same reset identity as
    /// asynchronous handles without entering the worker/completion bridge.
    #[cfg(feature = "native-widgets")]
    pub(super) fn capability(&self, token: NativeHandle) -> super::Result<Value> {
        if self.mount == 0 {
            return Err("native capability identity exhausted".into());
        }
        Ok(Value::NativeHandle(Rc::new(ManagedHandle {
            mount: self.mount,
            token,
        })))
    }
    #[cfg(feature = "native-widgets")]
    pub(super) fn checked_capability(
        &self,
        value: &Value,
        kind: u8,
    ) -> super::Result<NativeHandle> {
        let Value::NativeHandle(handle) = value else {
            return Err("native operation requires an opaque capability".into());
        };
        if self.mount == 0 || handle.mount != self.mount || handle.token.kind != kind {
            return Err("native capability is stale or belongs to another application".into());
        }
        Ok(handle.token)
    }
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
impl State {
    pub(super) fn pending(&self) -> bool {
        !self.pending.is_empty()
    }
    /// True while delivered completions wait for the owner, including those
    /// left over after one bounded host turn. Reads the published count
    /// without locking the queue.
    pub(super) fn has_completions(&self) -> bool {
        acquire_word(&self.ready) != 0
    }
    pub(super) fn storage_bytes(&self) -> usize {
        self.request_bytes + acquire_word(&self.queued) as usize
    }
    fn remove(&mut self, id: OperationId) -> Option<Pending> {
        self.queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        self.retire(id)
    }
    /// Forget an operation whose completion `take_completion` already removed
    /// from the queue, together with its sender identity.
    fn retire(&mut self, id: OperationId) -> Option<Pending> {
        let pending = self.pending.remove(&id)?;
        self.request_bytes -= pending.request_bytes;
        Some(pending)
    }
    fn cancel(&mut self, id: OperationId, platform: Option<&SharedHardware>) -> bool {
        {
            let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
            // A provider already transferred ownership of this result. Let its
            // queued completion win, especially when it contains a new handle:
            // dropping it here would orphan a provider resource until shutdown.
            if queue.active.get(&id) == Some(&true) {
                return false;
            }
            // Invalidating the sender while holding the completion lock makes
            // cancellation versus completion atomic, including worker races.
            queue.remove(id);
        }
        let Some(pending) = self.pending.remove(&id) else {
            return false;
        };
        self.request_bytes -= pending.request_bytes;
        if let Some(platform) = platform {
            platform.borrow_mut().native_async_cancel(id);
        }
        async_state::settle(
            &pending.promise,
            rejection("native operation cancelled".into()),
            true,
        );
        true
    }
    /// Close identities before notifying the provider, so racing completions are
    /// rejected. Cancels accepted, unfinished work once; completed work is gone.
    pub(super) fn shutdown(&mut self, platform: Option<&SharedHardware>) {
        self.queue.lock().unwrap_or_else(|e| e.into_inner()).close();
        let pending = std::mem::take(&mut self.pending);
        self.request_bytes = 0;
        if let Some(platform) = platform {
            for id in pending.keys() {
                platform.borrow_mut().native_async_cancel(*id);
            }
        }
    }
    fn take_completion(&mut self) -> Option<(OperationId, Outcome)> {
        // An idle owner turn needs no lock: see Queue::ready.
        if acquire_word(&self.ready) == 0 {
            return None;
        }
        let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        let (id, outcome) = queue.completions.pop_front()?;
        queue.remove_bytes(outcome.bytes());
        queue.active.remove(&id);
        queue.publish_ready();
        Some((id, outcome))
    }
}

#[cfg(test)]
fn arguments(
    values: &[&Value],
    types: &[Type],
    mount: usize,
) -> super::Result<(Vec<OwnedValue>, usize)> {
    request_arguments("", values, types, mount)
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
fn request_arguments(
    operation: &str,
    values: &[&Value],
    types: &[Type],
    mount: usize,
) -> super::Result<(Vec<OwnedValue>, usize)> {
    if values.len() != types.len() || values.len() > 32 {
        return Err("async native argument count mismatch".into());
    }
    // Check borrowed sizes/types before allocating owned copies. Views copy only
    // their visible range, releasing the managed backing borrow before start.
    let mut total = 0usize;
    for (value, expected) in values.iter().zip(types) {
        let (kind, length) = match value {
            Value::Number(_) => (Type::Number, 0),
            Value::Primitive(k, bits) => {
                bits.unpack(*k).lossless_number()?;
                (Type::Number, 0)
            }
            Value::Bool(_) => (Type::Boolean, 0),
            Value::String(v) => (Type::String, v.len()),
            Value::Buffer(v) => (Type::Buffer, v.len()),
            Value::NativeHandle(v) if v.mount == mount => (Type::Handle, HANDLE_BYTES),
            v @ (Value::ArrayBuffer(_) | Value::ByteView(_)) => {
                (Type::Buffer, super::buffers::bytes(v)?.as_ref().len())
            }
            _ => return Err("unsupported async native argument".into()),
        };
        if kind != *expected {
            return Err("async native argument type mismatch".into());
        }
        total = total
            .checked_add(length)
            .ok_or("async native argument size overflow")?;
        if total > MAX_PAYLOAD_BYTES {
            // Only registered H.264 operations may carry a large access unit.
            // This remains charged in full to the mount's pending-byte budget.
            if !cfg!(feature = "native-widgets") || !super::video::is_h264(operation) {
                return Err("async native request exceeds 64 KiB".into());
            }
            if total > 256 * 1024 + HANDLE_BYTES {
                return Err("H.264 access unit exceeds 256 KiB".into());
            }
        }
    }
    let mut owned = Vec::with_capacity(values.len());
    for value in values {
        owned.push(match value {
            Value::Number(v) => OwnedValue::Number(*v),
            Value::Primitive(k, bits) => OwnedValue::Number(bits.unpack(*k).lossless_number()?),
            Value::Bool(v) => OwnedValue::Boolean(*v),
            Value::String(v) => OwnedValue::String(v.as_str().to_owned()),
            Value::NativeHandle(v) => OwnedValue::Handle(v.token),
            v => {
                let borrowed = super::buffers::bytes(v)?;
                let bytes = borrowed.as_ref();
                let mut copy = Vec::new();
                copy.try_reserve_exact(bytes.len())
                    .map_err(|_| "async native buffer allocation failed")?;
                copy.extend_from_slice(bytes);
                OwnedValue::Buffer(copy)
            }
        });
    }
    Ok((owned, total))
}

#[cfg(all(test, feature = "native-widgets"))]
#[test]
fn only_h264_accepts_large_access_units() {
    let data = Value::Buffer(std::rc::Rc::from(vec![7; 256 * 1024]));
    let oversized = Value::Buffer(std::rc::Rc::from(vec![7; 256 * 1024 + 1]));
    let handle = Value::NativeHandle(std::rc::Rc::new(ManagedHandle {
        mount: 1,
        token: NativeHandle { kind: super::video::HANDLE_KIND, id: 1, generation: 1 },
    }));
    let input = [&handle, &data];
    let types = [Type::Handle, Type::Buffer];
    for name in ["silicts.video.h264.present", "silicts.video.h264.advance"] {
        let binding = super::video::BINDINGS.iter().find(|b| b.name == name).unwrap();
        assert_eq!(binding.version, 1);
        assert_eq!(binding.parameters, types);
        assert_eq!(binding.result, Type::Void);
        assert_eq!(request_arguments(name, &input, &types, 1).unwrap().1, 256 * 1024 + HANDLE_BYTES);
        assert!(request_arguments(name, &[&handle, &oversized], &types, 1).is_err());
    }
    assert!(request_arguments("silicts.video.jpeg.present", &input, &types, 1).is_err());
    assert!(request_arguments("silicts.video.h264.other", &input, &types, 1).is_err());
}

#[cfg(test)]
#[test]
fn primitive_async_arguments_check_precision_before_copying() {
    let small = Value::primitive(super::primitives::Primitive::new(5, u32::MAX as u64).unwrap());
    assert_eq!(
        arguments(&[&small], &[Type::Number], 1).unwrap().0,
        vec![OwnedValue::Number(u32::MAX as f64)]
    );
    let wide = Value::primitive(super::primitives::Primitive::new(7, u64::MAX).unwrap());
    assert!(arguments(&[&wide], &[Type::Number], 1)
        .unwrap_err()
        .contains("precision loss"));
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
pub(super) fn start(
    binding: &'static Binding,
    values: &[&Value],
    native: &mut NativeState,
) -> super::Result<Value> {
    let (arguments, bytes) = request_arguments(
        binding.name,
        values,
        binding.parameters,
        native.native_async.mount,
    )?;
    let state = &mut native.native_async;
    if state.mount == 0 || state.queue.lock().unwrap_or_else(|e| e.into_inner()).closed {
        return Err("async native mount is closed or its identities are exhausted".into());
    }
    if state.pending.len() >= MAX_PENDING
        || bytes > MAX_PENDING_BYTES.saturating_sub(state.request_bytes)
    {
        return Err("async native pending operation limit exceeded".into());
    }
    state.next_operation = state
        .next_operation
        .checked_add(1)
        .ok_or("async native operation identity exhausted")?;
    let id = OperationId {
        mount: state.mount,
        sequence: state.next_operation,
    };
    let promise = native.asynchronous.promise()?;
    state.pending.insert(
        id,
        Pending {
            promise: promise.clone(),
            result: binding.result,
            request_bytes: bytes,
        },
    );
    state.request_bytes += bytes;
    state
        .queue
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .active
        .insert(id, false);
    let request = Request {
        id,
        operation: binding.name,
        version: binding.version,
        arguments,
    };
    let completion = CompletionSender {
        id,
        queue: state.queue.clone(),
    };
    let result = match native.platform.as_ref() {
        #[cfg(not(target_os = "espidf"))]
        None if native
            .host_provider
            .as_ref()
            .is_some_and(|p| p.borrow().handles(binding.name)) =>
        {
            native
                .host_provider
                .as_ref()
                .unwrap()
                .borrow_mut()
                .start(request, completion)
        }
        Some(platform) => platform
            .borrow_mut()
            .native_async_start(request, completion),
        #[cfg(not(target_os = "espidf"))]
        None if super::network::BINDINGS
            .iter()
            .any(|item| std::ptr::eq(item, binding)) =>
        {
            native.network.start(request, completion)
        }
        #[cfg(not(target_os = "espidf"))]
        None if super::filesystem::BINDINGS
            .iter()
            .any(|item| std::ptr::eq(item, binding)) =>
        {
            native.filesystem.start(request, completion)
        }
        #[cfg(not(target_os = "espidf"))]
        None if super::video::BINDINGS
            .iter()
            .any(|b| b.name == request.operation) =>
        {
            completion
                .complete(Outcome::Rejected(
                    if super::video::is_h264(request.operation) {
                        "ENOTSUP: H.264 decoding requires the ESP32-S3 native video provider"
                    } else {
                        "ENOTSUP: JPEG decoding requires the ESP32-S3 native video provider"
                    }.into(),
                ))
                .map_err(|_| StartError::Trap("Video completion queue unavailable".into()))
        }
        #[cfg(not(target_os = "espidf"))]
        None if super::audio::BINDINGS
            .iter()
            .any(|item| std::ptr::eq(item, binding)) =>
        {
            native.audio.start(request, completion)
        }
        None => Err(StartError::Rejected(
            "asynchronous native operation is unavailable on this platform".into(),
        )),
    };
    if let Err(error) = result {
        state.remove(id);
        let message = match &error {
            StartError::Rejected(s) | StartError::Trap(s) => s,
        };
        if message.len() > MAX_PAYLOAD_BYTES {
            return Err("async native start diagnostic exceeds 64 KiB".into());
        }
        match error {
            StartError::Rejected(message) => {
                async_state::settle(&promise, rejection(message), true)
            }
            StartError::Trap(message) => return Err(message),
        }
    }
    Ok(Value::Promise(promise))
}

impl Runtime {
    /// Cancel an accepted operation on the runtime owner thread. Returns false
    /// for an already completed/cancelled operation or an earlier mount identity.
    pub fn cancel_native_operation(&mut self, id: OperationId) -> bool {
        // This firmware accepted no asynchronous operation to cancel.
        #[cfg(all(target_os = "espidf", feature = "fixed-no-native-async"))]
        {
            let _ = id;
            false
        }
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
        self.cancel_accepted_native_operation(id)
    }
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
    fn cancel_accepted_native_operation(&mut self, id: OperationId) -> bool {
        if self.disposed || self.faulted {
            return false;
        }
        let cancelled = self
            .native
            .native_async
            .cancel(id, self.native.platform.as_ref());
        #[cfg(not(target_os = "espidf"))]
        if cancelled {
            self.native.network.cancel(id);
            self.native.filesystem.cancel(id);
            self.native.audio.cancel(id);
            if let Some(provider) = &self.native.host_provider {
                provider.borrow_mut().cancel(id);
            }
        }
        cancelled
    }
    #[cfg(all(target_os = "espidf", feature = "fixed-no-native-async"))]
    #[inline(always)]
    pub(super) fn poll_native_async(&mut self) -> bool {
        false
    }
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
    pub(super) fn poll_native_async(&mut self) -> bool {
        if self.disposed || self.faulted {
            return false;
        }
        // Bound each host turn; subsequent Promise continuations run through the
        // normal scheduler, never inside a provider completion call.
        let mut changed = false;
        for _ in 0..16 {
            let Some((id, outcome)) = self.native.native_async.take_completion() else {
                break;
            };
            // take_completion already removed the queue entry and identity.
            let Some(pending) = self.native.native_async.retire(id) else {
                continue;
            };
            if !changed {
                self.clear_command();
            }
            changed = true;
            if outcome
                .bytes()
                .saturating_add(self.live_strings)
                .saturating_add(self.native.retained_storage_bytes())
                > super::MAX_STRING_STORAGE_BYTES
            {
                self.platform_failure(
                    "async native completion exceeds managed storage limit".into(),
                    "native async",
                );
                return true;
            }
            match outcome {
                Outcome::Resolved(value) => {
                    let other = self.live_strings + self.native.non_value_storage_bytes();
                    match value.into_managed(pending.result, id.mount, &mut self.native.values, other) {
                        Ok(value) => async_state::settle(&pending.promise, value, false),
                        Err(message) => {
                            self.platform_failure(message, "native async");
                            return true;
                        }
                    }
                }
                Outcome::Rejected(message) => {
                    async_state::settle(&pending.promise, rejection(message), true)
                }
                Outcome::Trap(message) => {
                    self.platform_failure(message, "native async");
                    return true;
                }
            }
        }
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::{HardwareDescription, PlatformHardware};
    use crate::tests::{encode, function, instruction};
    use crate::{aot, native, Package};

    #[test]
    fn machine_write_replies_settle_as_checked_int_without_changing_generic_numbers() {
        let mut registry = crate::values::Registry::default();
        let writes = crate::network::BINDINGS.iter()
            .chain(crate::audio::BINDINGS)
            .chain(crate::filesystem::BINDINGS)
            .filter(|b| b.name.ends_with(".write") || b.name == "silicts.udp.send");
        for binding in writes {
            let count = OwnedValue::Number(4096.).into_managed(binding.result, 1, &mut registry, 0).unwrap();
            assert!(matches!(count, Value::Primitive(6, bits) if bits.0 == 4096), "{}", binding.name);
        }
        for n in [-1.0, 1.5, f64::NAN, f64::INFINITY, f64::from(i32::MAX) + 1.] {
            assert!(OwnedValue::Number(n).into_managed(Type::Primitive(6), 1, &mut registry, 0).is_err());
        }
        let number = OwnedValue::Number(1.25).into_managed(Type::Number, 1, &mut registry, 0).unwrap();
        assert!(matches!(number, Value::Number(1.25)));
    }

    static BINDINGS: [Binding; 1] = [Binding {
        name: "test.async.double",
        version: 1,
        parameters: &[Type::Number],
        result: Type::Number,
    }];
    static BUFFER: Binding = Binding {
        name: "test.async.bytes",
        version: 1,
        parameters: &[Type::Buffer],
        result: Type::Buffer,
    };
    #[derive(Default)]
    struct Observed {
        requests: Vec<(Request, CompletionSender)>,
        cancelled: Vec<OperationId>,
        starts: usize,
        shutdowns: usize,
        failure: Option<StartError>,
        checkpoints: usize,
        checkpoint_completion: Option<CompletionSender>,
        checkpoint_cancel: Option<crate::ExecutionControl>,
        checkpoint_error: Option<String>,
        feeds: usize,
    }
    struct Host(Rc<RefCell<Observed>>);
    impl PlatformHardware for Host {
        fn configure(&mut self, _: &HardwareDescription) -> crate::Result<()> {
            Ok(())
        }
        fn gpio_read(&mut self, _: u16) -> crate::Result<bool> {
            Ok(false)
        }
        fn gpio_write(&mut self, _: u16, _: bool) -> crate::Result<()> {
            Ok(())
        }
        fn serial_write(&mut self, _: u8, _: &[u8]) -> crate::Result<()> {
            Ok(())
        }
        fn native_async_start(
            &mut self,
            request: Request,
            sender: CompletionSender,
        ) -> Result<(), StartError> {
            let mut observed = self.0.borrow_mut();
            observed.starts += 1;
            if let Some(failure) = observed.failure.take() {
                return Err(failure);
            }
            assert_eq!(request.id, sender.id());
            observed.requests.push((request, sender));
            Ok(())
        }
        fn native_async_cancel(&mut self, id: OperationId) {
            let mut observed = self.0.borrow_mut();
            assert!(!observed.cancelled.contains(&id));
            observed.cancelled.push(id);
            observed.requests.retain(|(r, _)| r.id != id);
        }
        fn async_checkpoint(&mut self) -> crate::Result<()> {
            let mut observed = self.0.borrow_mut();
            observed.checkpoints += 1;
            if let Some(sender) = observed.checkpoint_completion.take() {
                sender
                    .complete(Outcome::Resolved(OwnedValue::Number(42.0)))
                    .unwrap();
            }
            if let Some(control) = observed.checkpoint_cancel.take() {
                control.cancel();
            }
            if let Some(error) = observed.checkpoint_error.take() {
                return Err(error);
            }
            Ok(())
        }
        fn watchdog_feed(&mut self) -> crate::Result<()> {
            self.0.borrow_mut().feeds += 1;
            Ok(())
        }
        fn shutdown(&mut self) {
            self.0.borrow_mut().shutdowns += 1;
        }
    }
    fn encoded() -> Vec<u8> {
        let mut package = crate::tests_v3::serial_package();
        package.functions = vec![function(
            vec![
                instruction(0, 0, 5, 0),
                instruction(35, 1, 0, 1 << 16),
                instruction(42, 2, 1, 0),
                instruction(18, 2, 0, 0),
                instruction(16, 2, 0, 0),
                instruction(24, 2, 3, 0),
                instruction(18, 2, 0, 0),
                instruction(16, 2, 0, 0),
            ],
            96, // Exercise sparse suspension and both resume destinations.
        )];
        package.functions[0].is_async = true;
        package.functions[0].handlers.push(crate::Handler {
            start: 2,
            end: 3,
            catch_pc: 5,
            register: 3,
        });
        package.callables = Some(vec![None]);
        package.native_imports = vec![native::Import::Async(&BINDINGS[0])];
        encode(&package)
    }
    fn mount(observed: Rc<RefCell<Observed>>, compiled: bool) -> Runtime {
        let package = Package::from_bytes_with_registries(&encoded(), &[], &BINDINGS).unwrap();
        let compiled = compiled.then(|| unsafe {
            // This independent native fixture implements the verified function
            // exactly, including tick positions and rejection continuation.
            aot::CompiledProgram::new(package.aot_ir().fingerprint, vec![native_entry])
        });
        Runtime::new_platform(package, 1000, compiled, Box::new(Host(observed))).unwrap()
    }
    unsafe extern "C" fn native_entry(ctx: *mut aot::Context) -> i32 {
        use aot::*;
        macro_rules! checked {
            ($call:expr) => {
                let status = $call;
                if status != OK {
                    return status;
                }
            };
        }
        match uvm_aot_resume_pc(ctx) {
            0 => {
                checked!(uvm_aot_tick(ctx, 0, 0));
                checked!(uvm_aot_const(ctx, 0, 5, 0));
                checked!(uvm_aot_tick(ctx, 0, 1));
                checked!(uvm_aot_native_call(ctx, 1, 0, 1 << 16));
                checked!(uvm_aot_tick(ctx, 0, 2));
                uvm_aot_await(ctx, 2, 1, 0)
            }
            3 => {
                checked!(uvm_aot_tick(ctx, 0, 3));
                checked!(uvm_aot_log(ctx, 2, 0, 0));
                checked!(uvm_aot_tick(ctx, 0, 4));
                uvm_aot_return(ctx, 2)
            }
            5 => {
                checked!(uvm_aot_tick(ctx, 0, 5));
                checked!(uvm_aot_error_message(ctx, 2, 3, 0));
                checked!(uvm_aot_tick(ctx, 0, 6));
                checked!(uvm_aot_log(ctx, 2, 0, 0));
                checked!(uvm_aot_tick(ctx, 0, 7));
                uvm_aot_return(ctx, 2)
            }
            _ => TRAP,
        }
    }
    fn ready_log(runtime: &mut Runtime, value: f64) {
        let scheduler = &mut runtime.native.asynchronous;
        let waiting = scheduler.promise().unwrap();
        async_state::settle(&waiting, Value::Number(value), false);
        let completion = scheduler.promise().unwrap();
        let registered_order = scheduler.next_order();
        scheduler.tasks.push_back(async_state::Task {
            function: 0,
            registers: async_state::SavedRegisters::save(vec![None; 96], false),
            pc: 3,
            await_pc: 2,
            destination: 2,
            ready_order: 0,
            registered_order,
            waiting: Some(waiting),
            completion,
        });
    }
    #[test]
    fn async_checkpoint_gate_skips_only_idle_platform_work() {
        for compiled in [false, true] {
            let observed = Rc::new(RefCell::new(Observed::default()));
            let mut runtime = mount(observed.clone(), compiled);
            runtime.native.async_due = Some(crate::platform::AsyncCheckpointDue::constant(false));
            ready_log(&mut runtime, 1.0);
            ready_log(&mut runtime, 2.0);
            assert!(runtime.poll_events());
            assert_eq!(runtime.native.logs, ["1", "2"]);
            assert_eq!(observed.borrow().checkpoints, 0);

            runtime.native.async_due = Some(crate::platform::AsyncCheckpointDue::constant(true));
            ready_log(&mut runtime, 3.0);
            ready_log(&mut runtime, 4.0);
            assert!(runtime.poll_events());
            assert_eq!(runtime.native.logs, ["3", "4"]);
            assert!(observed.borrow().checkpoints > 0);
            assert_eq!(observed.borrow().feeds, 0);
        }
    }

    #[test]
    fn async_checkpoints_preserve_job_order_and_defer_new_native_completions() {
        for compiled in [false, true] {
            let observed = Rc::new(RefCell::new(Observed::default()));
            let mut runtime = mount(observed.clone(), compiled);
            assert_eq!(observed.borrow().checkpoints, 0);
            let sender = observed.borrow().requests[0].1.clone();
            observed.borrow_mut().checkpoint_completion = Some(sender);
            ready_log(&mut runtime, 1.0);
            ready_log(&mut runtime, 3.0);
            assert!(runtime.poll_events());
            assert!(!runtime.is_faulted());
            assert_eq!(runtime.native.logs, ["1", "3"]);
            assert!(observed.borrow().checkpoints > 0);
            assert_eq!(observed.borrow().feeds, 0);
            // Completion queued in the hook must wait for the next owner poll.
            assert!(runtime.poll_events());
            assert_eq!(runtime.native.logs, ["42"]);
            assert!(!runtime.is_faulted());
        }
    }
    #[test]
    fn immediate_await_cooperates_before_running_the_next_segment() {
        let observed = Rc::new(RefCell::new(Observed::default()));
        let mut runtime = mount(observed.clone(), false);
        // Resume at pc 3 with a number, then await that raw scalar again.
        runtime.package.functions[0].code[3] = instruction(42, 2, 2, 0);
        ready_log(&mut runtime, 1.0);
        observed.borrow_mut().checkpoint_cancel = Some(runtime.control.clone());
        runtime.poll_events();
        assert!(runtime.is_faulted());
        assert!(runtime.failure.as_ref().unwrap().message.contains("cancelled"));
        assert_eq!(observed.borrow().checkpoints, 1);
        assert_eq!(observed.borrow().feeds, 0);
    }

    #[test]
    fn async_checkpoint_cancellation_and_errors_stop_before_the_next_job() {
        for compiled in [false, true] {
            for cancel in [false, true] {
                let observed = Rc::new(RefCell::new(Observed::default()));
                let mut runtime = mount(observed.clone(), compiled);
                if cancel {
                    observed.borrow_mut().checkpoint_cancel = Some(runtime.control.clone());
                } else {
                    observed.borrow_mut().checkpoint_error =
                        Some("checkpoint platform failure".into());
                }
                ready_log(&mut runtime, 1.0);
                ready_log(&mut runtime, 3.0);
                runtime.poll_events();
                assert!(runtime.is_faulted());
                assert!(!runtime.native.logs.iter().any(|value| value == "3"));
                assert!(runtime
                    .failure
                    .as_ref()
                    .unwrap()
                    .message
                    .contains(if cancel {
                        "cancelled"
                    } else {
                        "checkpoint platform failure"
                    }));
                assert_eq!(observed.borrow().feeds, 0);
                assert!(!observed.borrow().cancelled.is_empty());
            }
        }
    }
    #[test]
    fn trusted_registry_is_required_for_async_imports() {
        assert!(Package::from_bytes(&encoded())
            .unwrap_err()
            .contains("unsupported native import"));
        static DUPLICATE: [Binding; 2] = [
            Binding {
                name: "test.async.double",
                version: 1,
                parameters: &[],
                result: Type::Number,
            },
            Binding {
                name: "test.async.double",
                version: 1,
                parameters: &[],
                result: Type::Number,
            },
        ];
        assert!(
            Package::from_bytes_with_registries(&encoded(), &[], &DUPLICATE)
                .unwrap_err()
                .contains("duplicate")
        );
        static RESERVED: [Binding; 1] = [Binding {
            name: "uvm.forged",
            version: 1,
            parameters: &[],
            result: Type::Number,
        }];
        assert!(
            Package::from_bytes_with_registries(&encoded(), &[], &RESERVED)
                .unwrap_err()
                .contains("descriptor")
        );
    }
    #[test]
    fn builtin_network_and_resource_names_cannot_be_shadowed_by_custom_registries() {
        static RESOURCE: [Binding; 1] = [Binding {
            name: "uvm.resource.read",
            version: 1,
            parameters: &[],
            result: Type::Number,
        }];
        static NETWORK: [Binding; 1] = [Binding {
            name: "silicts.tcp.listen",
            version: 2,
            parameters: &[],
            result: Type::Number,
        }];
        static FILESYSTEM: [Binding; 1] = [Binding {
            name: "silicts.fs.open",
            version: 2,
            parameters: &[],
            result: Type::Number,
        }];
        for registry in [&RESOURCE[..], &NETWORK[..], &FILESYSTEM[..]] {
            assert!(
                Package::from_bytes_with_registries(&encoded(), &[], registry)
                    .unwrap_err()
                    .contains("descriptor")
            );
        }
    }

    #[cfg(not(target_os = "espidf"))]
    #[test]
    fn filesystem_worker_is_bounded_and_cancelled_open_completions_release_files() {
        use crate::filesystem::Service;
        use std::time::{Duration, Instant};
        fn submit(
            service: &mut Service,
            state: &mut State,
            operation: &'static str,
            arguments: Vec<OwnedValue>,
        ) -> Result<OperationId, StartError> {
            state.next_operation += 1;
            let id = OperationId {
                mount: state.mount,
                sequence: state.next_operation,
            };
            state.queue.lock().unwrap().active.insert(id, false);
            let sender = CompletionSender {
                id,
                queue: state.queue.clone(),
            };
            let result = service.start(
                Request {
                    id,
                    operation,
                    version: 1,
                    arguments,
                },
                sender,
            );
            if result.is_err() {
                state.queue.lock().unwrap().remove(id);
            }
            result.map(|_| id)
        }
        fn receive(state: &State, id: OperationId) -> Outcome {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                {
                    let mut queue = state.queue.lock().unwrap();
                    if let Some(index) = queue.completions.iter().position(|(key, _)| *key == id) {
                        let (_, outcome) = queue.completions.remove(index).unwrap();
                        queue.remove_bytes(outcome.bytes());
                        queue.active.remove(&id);
                        queue.publish_ready();
                        return outcome;
                    }
                }
                assert!(
                    Instant::now() < deadline,
                    "Filesystem worker did not finish"
                );
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        fn s(value: &str) -> OwnedValue {
            OwnedValue::String(value.into())
        }
        let mut state = State::default();
        let mut service = Service::default();
        assert!(
            matches!(submit(&mut service, &mut state, "silicts.fs.mount", vec![s("flash")]), Err(StartError::Rejected(message)) if message.starts_with("ENODEV:"))
        );
        let base = std::env::temp_dir().join(format!(
            "silicts-fs-worker-{}-{}",
            std::process::id(),
            state.mount
        ));
        std::fs::create_dir(&base).unwrap();
        service.configure(
            Some(base.join("app.storage")),
            &[crate::hardware::DriveConfig {
                name: "flash".into(),
                kind: "directory".into(),
                filesystem: "host".into(),
                partition: None,
                connection: None,
            }],
        );
        for operation in ["silicts.fs.format", "silicts.fs.mount"] {
            let id = submit(&mut service, &mut state, operation, vec![s("flash")]).unwrap();
            assert_eq!(receive(&state, id), Outcome::Resolved(OwnedValue::Null));
        }
        // Backpressure belongs to the provider worker. The owner can still
        // enqueue/cancel and reset without waiting for a completion queue slot.
        state
            .queue
            .lock()
            .unwrap()
            .bytes
            .store(MAX_QUEUED_BYTES as u32, Ordering::Release);
        let mut pending = Vec::new();
        for index in 0..16 {
            pending.push(
                submit(
                    &mut service,
                    &mut state,
                    "silicts.fs.open",
                    vec![s(&format!("/flash/cancelled{index}")), s("w")],
                )
                .unwrap(),
            );
        }
        assert!(
            matches!(submit(&mut service, &mut state, "silicts.fs.open", vec![s("/flash/overflow"), s("w")]), Err(StartError::Rejected(message)) if message.starts_with("EBUSY:"))
        );
        for id in pending {
            service.cancel(id);
            state.queue.lock().unwrap().remove(id);
        }
        state.queue.lock().unwrap().bytes.store(0, Ordering::Release);
        // Cancelled operations can have reached the OS, but no file capability
        // survives cancellation or consumes the next application's eight slots.
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut handles = Vec::new();
        for index in 0..8 {
            let id = loop {
                match submit(
                    &mut service,
                    &mut state,
                    "silicts.fs.open",
                    vec![s(&format!("/flash/live{index}")), s("w")],
                ) {
                    Ok(id) => break id,
                    Err(StartError::Rejected(message))
                        if message.starts_with("EBUSY:") && Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(1))
                    }
                    error => panic!("Cannot submit file after cancellation: {error:?}"),
                }
            };
            match receive(&state, id) {
                Outcome::Resolved(OwnedValue::Handle(handle)) => handles.push(handle),
                result => panic!("File slot leaked: {result:?}"),
            }
        }
        let id = submit(
            &mut service,
            &mut state,
            "silicts.fs.open",
            vec![s("/flash/ninth"), s("w")],
        )
        .unwrap();
        assert!(
            matches!(receive(&state, id), Outcome::Rejected(message) if message.starts_with("EMFILE:"))
        );
        for handle in handles {
            let id = submit(
                &mut service,
                &mut state,
                "silicts.fs.close",
                vec![OwnedValue::Handle(handle)],
            )
            .unwrap();
            assert_eq!(receive(&state, id), Outcome::Resolved(OwnedValue::Null));
        }
        service.shutdown();
        state.queue.lock().unwrap().close();
        std::fs::remove_dir_all(base).unwrap();
    }
    #[test]
    fn handle_descriptors_are_part_of_native_program_identity() {
        static HANDLE: [Binding; 1] = [Binding {
            name: "test.async.double",
            version: 1,
            parameters: &[Type::Number],
            result: Type::Handle,
        }];
        let bytes = encoded();
        let original = Package::from_bytes_with_registries(&bytes, &[], &BINDINGS).unwrap();
        let handles = Package::from_bytes_with_registries(&bytes, &[], &HANDLE).unwrap();
        assert_ne!(handles.aot_ir().fingerprint, original.aot_ir().fingerprint);
    }
    #[test]
    fn queued_completion_wins_over_cancel_without_discarding_owned_handles() {
        static HANDLE: Binding = Binding {
            name: "test.async.handle",
            version: 1,
            parameters: &[],
            result: Type::Handle,
        };
        for compiled in [false, true] {
            let observed = Rc::new(RefCell::new(Observed::default()));
            let mut runtime = mount(observed.clone(), compiled);
            let Value::Promise(promise) = start(&HANDLE, &[], &mut runtime.native).unwrap() else {
                unreachable!()
            };
            let (_, sender) = observed.borrow_mut().requests.pop().unwrap();
            let token = NativeHandle {
                kind: crate::network::TCP_SOCKET,
                id: 42,
                generation: 9,
            };
            sender
                .complete(Outcome::Resolved(OwnedValue::Handle(token)))
                .unwrap();
            assert!(!runtime.cancel_native_operation(sender.id()));
            assert!(!runtime.cancel_native_operation(sender.id()));
            assert!(observed.borrow().cancelled.is_empty());
            runtime.poll_events();
            let handle = match &promise.borrow().state {
                async_state::PromiseState::Fulfilled { value: value @ Value::NativeHandle(_), .. } => value.clone(),
                other => panic!("expected the original handle completion, got {other:?}"),
            };
            let mount = runtime.native.native_async.mount;
            assert_eq!(
                arguments(&[&handle], &[Type::Handle], mount).unwrap().0,
                vec![OwnedValue::Handle(token)]
            );
            assert_eq!(handle.string_bytes(), HANDLE_BYTES);
            assert_eq!(handle.clone().string_bytes(), HANDLE_BYTES);
            assert_eq!(
                arguments(&[&handle], &[Type::Handle], mount).unwrap().1,
                HANDLE_BYTES
            );
            assert_eq!(
                Outcome::Resolved(OwnedValue::Handle(token)).bytes(),
                HANDLE_BYTES
            );
            assert!(arguments(&[&handle], &[Type::Handle], mount + 1).is_err());
            assert!(arguments(&[&Value::Number(42.0)], &[Type::Handle], mount).is_err());
            let fake = runtime
                .native
                .values
                .operation(0, &[&Value::Null], 0)
                .unwrap();
            assert!(arguments(&[&fake], &[Type::Handle], mount).is_err());
            assert!(!runtime.cancel_native_operation(sender.id()));
            assert!(observed.borrow().cancelled.is_empty());
        }
    }
    #[test]
    fn handle_completion_is_budgeted_before_minting_its_managed_wrapper() {
        static HANDLE: Binding = Binding {
            name: "test.async.handle",
            version: 1,
            parameters: &[],
            result: Type::Handle,
        };
        let observed = Rc::new(RefCell::new(Observed::default()));
        let mut runtime = mount(observed.clone(), false);
        let Value::Promise(promise) = start(&HANDLE, &[], &mut runtime.native).unwrap() else {
            unreachable!()
        };
        let (_, sender) = observed.borrow_mut().requests.pop().unwrap();
        runtime.live_strings = crate::MAX_STRING_STORAGE_BYTES
            - runtime.native.retained_storage_bytes()
            - HANDLE_BYTES
            + 1;
        sender
            .complete(Outcome::Resolved(OwnedValue::Handle(NativeHandle {
                kind: crate::network::TCP_SOCKET,
                id: 1,
                generation: 1,
            })))
            .unwrap();
        runtime.poll_events();
        assert!(runtime.is_faulted());
        assert!(runtime
            .failure
            .as_ref()
            .unwrap()
            .message
            .contains("managed storage limit"));
        assert!(matches!(
            promise.borrow().state,
            async_state::PromiseState::Pending { .. }
        ));
    }
    #[test]
    fn cancellation_and_worker_completion_have_one_atomic_winner() {
        for _ in 0..32 {
            let observed = Rc::new(RefCell::new(Observed::default()));
            let mut runtime = mount(observed.clone(), false);
            let sender = observed.borrow().requests[0].1.clone();
            let id = sender.id();
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let other = barrier.clone();
            let worker = std::thread::spawn(move || {
                other.wait();
                sender.complete(Outcome::Resolved(OwnedValue::Number(42.0)))
            });
            barrier.wait();
            let cancelled = runtime.cancel_native_operation(id);
            let result = worker.join().unwrap();
            assert_eq!(cancelled, result.is_err());
            if let Err(error) = result {
                assert_eq!(error.kind, SendErrorKind::Stale);
            }
            runtime.poll_events();
            assert_eq!(
                runtime.native.logs,
                vec![if cancelled {
                    "native operation cancelled"
                } else {
                    "42"
                }]
            );
            assert_eq!(observed.borrow().cancelled.len(), usize::from(cancelled));
        }
    }
    #[test]
    fn worker_completion_resumes_interpreter_and_native_only_on_owner_poll() {
        for compiled in [false, true] {
            let observed = Rc::new(RefCell::new(Observed::default()));
            let mut runtime = mount(observed.clone(), compiled);
            assert!(!runtime.is_faulted());
            assert!(runtime.has_pending_events());
            assert!(runtime.native.logs.is_empty());
            let (request, sender) = observed.borrow_mut().requests.pop().unwrap();
            // Requests/endpoints, unlike managed Values, can cross a task boundary.
            let sender = std::thread::spawn(move || {
                assert_eq!(request.operation, "test.async.double");
                assert_eq!(request.arguments, vec![OwnedValue::Number(1.0)]);
                sender
                    .complete(Outcome::Resolved(OwnedValue::Number(42.0)))
                    .unwrap();
                sender
            })
            .join()
            .unwrap();
            assert!(runtime.native.logs.is_empty());
            assert_eq!(
                sender
                    .complete(Outcome::Resolved(OwnedValue::Number(9.0)))
                    .unwrap_err()
                    .kind,
                SendErrorKind::Duplicate
            );
            assert!(runtime.poll_events());
            assert_eq!(runtime.native.logs, vec!["42"]);
            assert!(!runtime.has_pending_events());
            assert_eq!(
                sender
                    .complete(Outcome::Rejected("late".into()))
                    .unwrap_err()
                    .kind,
                SendErrorKind::Stale
            );
            drop(runtime);
            assert!(observed.borrow().cancelled.is_empty());
            assert_eq!(observed.borrow().shutdowns, 1);
        }
    }
    #[test]
    fn published_ready_count_tracks_the_queue_without_owner_locks() {
        let observed = Rc::new(RefCell::new(Observed::default()));
        let mut runtime = mount(observed.clone(), false);
        let state = &runtime.native.native_async;
        assert!(!state.has_completions());
        let sender = observed.borrow().requests[0].1.clone();
        // A completion published from another thread is visible before the
        // owner's lock-free check, so an idle turn cannot miss it.
        std::thread::spawn(move || {
            sender
                .complete(Outcome::Resolved(OwnedValue::Number(42.0)))
                .unwrap()
        })
        .join()
        .unwrap();
        let state = &runtime.native.native_async;
        assert_eq!(acquire_word(&state.ready), 1);
        assert!(state.has_completions());
        assert_eq!(runtime.idle_timeout(), Some(std::time::Duration::ZERO));
        assert!(runtime.poll_events());
        assert_eq!(runtime.native.logs, vec!["42"]);
        let state = &mut runtime.native.native_async;
        assert_eq!(acquire_word(&state.ready), 0);
        assert!(!state.has_completions());
        assert!(state.take_completion().is_none());
        // Removal and closing publish the new count too.
        let queued = |state: &State, sequence| {
            let mut queue = state.queue.lock().unwrap();
            let outcome = Outcome::Rejected("x".into());
            queue.add_bytes(outcome.bytes());
            queue.completions.push_back((
                OperationId {
                    mount: state.mount,
                    sequence,
                },
                outcome,
            ));
            queue.publish_ready();
        };
        queued(state, 99);
        assert!(state.has_completions());
        state.queue.lock().unwrap().remove(OperationId {
            mount: state.mount,
            sequence: 99,
        });
        assert!(!state.has_completions());
        assert_eq!(state.storage_bytes(), 0);
        queued(state, 100);
        assert!(state.has_completions());
        state.queue.lock().unwrap().close();
        assert!(!state.has_completions());
    }
    #[test]
    fn expected_rejections_and_cancellation_follow_await_catch_in_both_engines() {
        for compiled in [false, true] {
            for cancel in [false, true] {
                let observed = Rc::new(RefCell::new(Observed::default()));
                let mut runtime = mount(observed.clone(), compiled);
                assert!(matches!(
                    &runtime.native.asynchronous.tasks[0].registers,
                    async_state::SavedRegisters::Sparse { last: 95, .. }
                ));
                let sender = observed.borrow().requests[0].1.clone();
                if cancel {
                    assert!(runtime.cancel_native_operation(sender.id()));
                    assert!(!runtime.cancel_native_operation(sender.id()));
                    assert_eq!(
                        sender
                            .complete(Outcome::Rejected("late".into()))
                            .unwrap_err()
                            .kind,
                        SendErrorKind::Stale
                    );
                } else {
                    observed.borrow_mut().requests.clear();
                    sender
                        .complete(Outcome::Rejected("connection timed out".into()))
                        .unwrap();
                }
                runtime.poll_events();
                assert!(!runtime.is_faulted());
                assert_eq!(
                    runtime.native.logs,
                    vec![if cancel {
                        "native operation cancelled"
                    } else {
                        "connection timed out"
                    }]
                );
                assert!(!runtime.has_pending_events());
                assert_eq!(observed.borrow().cancelled.len(), usize::from(cancel));
            }
        }
    }
    #[test]
    fn reset_disposal_and_direct_drop_cancel_once_and_reject_old_mount_events() {
        let observed = Rc::new(RefCell::new(Observed::default()));
        let mut runtime = mount(observed.clone(), false);
        let old = observed.borrow().requests[0].1.clone();
        runtime.command("reset").unwrap();
        let fresh = observed.borrow().requests[0].1.clone();
        assert_ne!(old.id().mount(), fresh.id().mount());
        assert!(!runtime.cancel_native_operation(old.id()));
        assert_eq!(
            old.complete(Outcome::Resolved(OwnedValue::Number(1.0)))
                .unwrap_err()
                .kind,
            SendErrorKind::Closed
        );
        runtime.command("dispose").unwrap();
        runtime.command("dispose").unwrap();
        assert_eq!(observed.borrow().cancelled, vec![old.id(), fresh.id()]);
        assert_eq!(
            fresh
                .complete(Outcome::Rejected("late".into()))
                .unwrap_err()
                .kind,
            SendErrorKind::Closed
        );
        drop(runtime);
        assert_eq!(observed.borrow().shutdowns, 2);
        let runtime = mount(observed.clone(), false);
        let sender = observed.borrow().requests[0].1.clone();
        drop(runtime);
        assert_eq!(observed.borrow().cancelled.last(), Some(&sender.id()));
        assert_eq!(
            sender
                .complete(Outcome::Rejected("late".into()))
                .unwrap_err()
                .kind,
            SendErrorKind::Closed
        );
    }
    #[test]
    fn fatal_provider_results_panic_and_cancel_other_work_without_running_catch() {
        for outcome in [
            Outcome::Trap("provider invariant".into()),
            Outcome::Resolved(OwnedValue::Boolean(true)),
        ] {
            let observed = Rc::new(RefCell::new(Observed::default()));
            let mut runtime = mount(observed.clone(), false);
            let extra = start(&BINDINGS[0], &[&Value::Number(2.0)], &mut runtime.native).unwrap();
            let _ = extra;
            let (_, sender) = observed.borrow_mut().requests.remove(0);
            let pending = observed.borrow().requests[0].1.clone();
            sender.complete(outcome).unwrap();
            runtime.poll_events();
            assert!(runtime.is_faulted());
            assert!(!runtime.has_pending_events());
            assert!(runtime.native.logs.is_empty());
            assert_eq!(observed.borrow().cancelled, vec![pending.id()]);
            assert_eq!(
                pending
                    .complete(Outcome::Rejected("late".into()))
                    .unwrap_err()
                    .kind,
                SendErrorKind::Closed
            );
        }
    }
    #[test]
    fn rejected_start_is_recoverable_and_partial_start_failure_is_not_cancelled_twice() {
        let observed = Rc::new(RefCell::new(Observed {
            failure: Some(StartError::Rejected("offline".into())),
            ..Default::default()
        }));
        let mut runtime = mount(observed.clone(), false);
        assert!(runtime.has_pending_events());
        runtime.poll_events();
        assert_eq!(runtime.native.logs, vec!["offline"]);
        assert!(!runtime.is_faulted());
        drop(runtime);
        assert!(observed.borrow().cancelled.is_empty());
    }
    #[test]
    fn mutable_view_arguments_are_copied_before_native_start() {
        let observed = Rc::new(RefCell::new(Observed::default()));
        let mut native = NativeState::default();
        native.platform = Some(Rc::new(RefCell::new(Box::new(Host(observed.clone())))));
        let whole = native
            .buffers
            .operation(
                16,
                &[&Value::String("abcdef".into()), &Value::Null, &Value::Null],
                0,
            )
            .unwrap();
        let view = native
            .buffers
            .operation(10, &[&whole, &Value::Number(1.0), &Value::Number(4.0)], 0)
            .unwrap();
        start(&BUFFER, &[&view], &mut native).unwrap();
        native
            .buffers
            .operation(8, &[&whole, &Value::Number(1.0), &Value::Number(88.0)], 0)
            .unwrap();
        assert_eq!(
            observed.borrow().requests[0].0.arguments,
            vec![OwnedValue::Buffer(b"bcd".to_vec())]
        );
        assert_eq!(
            super::super::buffers::bytes(&whole).unwrap().as_ref(),
            b"aXcdef"
        );
        assert_eq!(native.native_async.storage_bytes(), 3);
        drop(native);
        assert_eq!(observed.borrow().cancelled.len(), 1);
    }
    #[test]
    fn queue_backpressure_retains_outcome_for_retry_and_all_limits_are_bounded() {
        let observed = Rc::new(RefCell::new(Observed::default()));
        let mut native = NativeState::default();
        native.platform = Some(Rc::new(RefCell::new(Box::new(Host(observed.clone())))));
        for _ in 0..MAX_PENDING {
            start(&BINDINGS[0], &[&Value::Number(0.0)], &mut native).unwrap();
        }
        assert!(start(&BINDINGS[0], &[&Value::Number(0.0)], &mut native)
            .unwrap_err()
            .contains("limit"));
        let senders: Vec<_> = observed
            .borrow()
            .requests
            .iter()
            .map(|(_, s)| s.clone())
            .collect();
        let oversized = Outcome::Resolved(OwnedValue::Buffer(vec![0; MAX_PAYLOAD_BYTES + 1]));
        assert_eq!(
            senders[0].complete(oversized).unwrap_err().kind,
            SendErrorKind::TooLarge
        );
        for sender in senders.iter().take(8) {
            sender
                .complete(Outcome::Resolved(OwnedValue::Buffer(vec![
                    0;
                    MAX_PAYLOAD_BYTES
                ])))
                .unwrap();
        }
        let blocked = senders[8]
            .complete(Outcome::Resolved(OwnedValue::Buffer(vec![
                1;
                MAX_PAYLOAD_BYTES
            ])))
            .unwrap_err();
        assert_eq!(blocked.kind, SendErrorKind::Full);
        assert_eq!(native.native_async.storage_bytes(), MAX_QUEUED_BYTES);
        let (id, _) = native.native_async.take_completion().unwrap();
        native.native_async.remove(id);
        senders[8].complete(blocked.outcome).unwrap();
        assert_eq!(native.native_async.storage_bytes(), MAX_QUEUED_BYTES);
        native.native_async.shutdown(native.platform.as_ref());
        assert_eq!(native.native_async.storage_bytes(), 0);
        assert!(!native.native_async.pending());
        assert_eq!(
            senders[9]
                .complete(Outcome::Rejected("late".into()))
                .unwrap_err()
                .kind,
            SendErrorKind::Closed
        );
    }

    #[test]
    fn typed_reply_queue_checks_owned_bounds_duplicates_cancellation_and_storage() {
        static DATA: Binding = Binding {
            name: "test.metadata",
            version: 2,
            parameters: &[],
            result: Type::Data,
        };
        let observed = Rc::new(RefCell::new(Observed::default()));
        let mut native = NativeState::default();
        native.platform = Some(Rc::new(RefCell::new(Box::new(Host(observed.clone())))));
        start(&DATA, &[], &mut native).unwrap();
        let sender = observed.borrow().requests[0].1.clone();
        let invalid = OwnedData::Object(vec![
            ("x".into(), OwnedData::Null),
            ("x".into(), OwnedData::Null),
        ]);
        assert_eq!(
            sender
                .complete(Outcome::Resolved(OwnedValue::Data(invalid)))
                .unwrap_err()
                .kind,
            SendErrorKind::TooLarge
        );
        assert_eq!(native.native_async.storage_bytes(), 0);
        let data = OwnedData::Object(vec![("message".into(), OwnedData::String("owned".into()))]);
        let charged = data.storage_bytes();
        sender
            .complete(Outcome::Resolved(OwnedValue::Data(data)))
            .unwrap();
        assert_eq!(native.native_async.storage_bytes(), charged);
        assert_eq!(
            sender
                .complete(Outcome::Resolved(OwnedValue::Data(OwnedData::Null)))
                .unwrap_err()
                .kind,
            SendErrorKind::Duplicate
        );
        native.native_async.shutdown(native.platform.as_ref());
        assert_eq!(native.native_async.storage_bytes(), 0);
        assert_eq!(
            sender
                .complete(Outcome::Resolved(OwnedValue::Data(OwnedData::Null)))
                .unwrap_err()
                .kind,
            SendErrorKind::Closed
        );
    }
    #[test]
    fn metadata_imports_require_v2_async_results_and_reject_metadata_arguments() {
        static OLD: [Binding; 1] = [Binding {
            name: "test.metadata",
            version: 1,
            parameters: &[],
            result: Type::Data,
        }];
        static ARGUMENT: [Binding; 1] = [Binding {
            name: "test.metadata",
            version: 2,
            parameters: &[Type::Data],
            result: Type::Void,
        }];
        assert!(Package::from_bytes_with_registries(&encoded(), &[], &OLD).is_err());
        assert!(Package::from_bytes_with_registries(&encoded(), &[], &ARGUMENT).is_err());
    }

    thread_local! {
        static CACHE_COMPLETION: RefCell<Option<CompletionSender>> = const { RefCell::new(None) };
    }
    unsafe extern "C" fn cache_completion_entry(ctx: *mut aot::Context) -> i32 {
        use aot::*;
        macro_rules! checked {
            ($call:expr) => {
                let status = $call;
                if status != OK {
                    return status;
                }
            };
        }
        checked!(uvm_aot_tick(ctx, 0, 0));
        checked!(uvm_aot_value_op(ctx, 3, 2, 3 << 16));
        // Model a provider posting owned bytes while the owner keeps running.
        // This does not settle a Promise or execute application/native opcodes.
        CACHE_COMPLETION.with(|pending| {
            pending
                .borrow_mut()
                .take()
                .unwrap()
                .complete(Outcome::Resolved(OwnedValue::Buffer(vec![9; 1024])))
                .unwrap();
        });
        checked!(uvm_aot_tick(ctx, 0, 1));
        checked!(uvm_aot_const(ctx, 2, 0, 0));
        checked!(uvm_aot_tick(ctx, 0, 2));
        checked!(uvm_aot_value_op(ctx, 3, 2, 3 << 16));
        checked!(uvm_aot_tick(ctx, 0, 3));
        uvm_aot_return(ctx, 3)
    }
    static EMPTY_BUFFER: Binding = Binding {
        name: "test.async.cacheBytes",
        version: 1,
        parameters: &[],
        result: Type::Buffer,
    };

    #[test]
    fn list_pair_room_refresh_counts_external_bytes_without_an_owner_poll() {
        unsafe extern "C" fn entry(ctx: *mut aot::Context) -> i32 {
            use aot::*;
            if uvm_aot_tick(ctx, 0, 0) != OK || uvm_aot_seq_op(ctx, 2, 0, 0x10002) != OK
                || uvm_aot_tick(ctx, 0, 1) != OK || uvm_aot_value_op(ctx, 2, 213, 0x20000) != OK
                || uvm_aot_list_pair_room2(ctx, 1) != 1
            {
                return TRAP;
            }
            // Expire a successful probe after a worker posts 1 KiB. The
            // next probe must decline, despite unchanged owner storage.
            CACHE_COMPLETION.with(|pending| {
                pending.borrow_mut().take().unwrap()
                    .complete(Outcome::Resolved(OwnedValue::Buffer(vec![9; 1024]))).unwrap();
            });
            if uvm_aot_checkpoint(ctx, 0, 2, 0) != OK || uvm_aot_list_pair_room2(ctx, 0) != 0
                || uvm_aot_tick(ctx, 0, 2) != OK
            {
                return TRAP;
            }
            uvm_aot_return(ctx, 2)
        }
        let observed = Rc::new(RefCell::new(Observed::default()));
        let mut native = NativeState::default();
        native.platform = Some(Rc::new(RefCell::new(Box::new(Host(observed.clone())))));
        let _pending = start(&EMPTY_BUFFER, &[], &mut native).unwrap();
        let (_, sender) = observed.borrow_mut().requests.pop().unwrap();
        CACHE_COMPLETION.with(|pending| *pending.borrow_mut() = Some(sender));
        let list = native.values.operation(212, &[], 0).unwrap();
        let mut live = crate::MAX_STRING_STORAGE_BYTES * 3 / 4 - native.retained_storage_bytes() - 512;
        let mut f = function(vec![
            instruction(84, 2, 0, 0x10002), instruction(55, 2, 213, 0x20000), instruction(16, 2, 0, 0),
        ], 3);
        f.arity = 2;
        // SAFETY: entry implements this sequence, probes without changing
        // the list and injects only a normal external completion.
        let compiled = unsafe { aot::CompiledProgram::new(0, vec![entry]) }
            .with_typed_features(aot::FEATURE_TYPED | aot::FEATURE_STRINGS).unwrap();
        let (value, _, _) = crate::execution::execute_arguments(
            &[f], 0, &[list, Value::Number(13.)], &[], &[], &mut [], &mut [], 0,
            &mut crate::Metrics::default(), &mut live, &mut native, &crate::Assets::default(), Some(&compiled),
        ).unwrap();
        assert_eq!(value, Value::Number(13.));
        assert_eq!(native.native_async.storage_bytes(), 1024);
    }

    #[test]
    fn queued_completion_growth_is_counted_after_same_machine_heap_cache_priming() {
        for budget in [0, 100] {
            for headroom in [512, 2048] {
                let observed = Rc::new(RefCell::new(Observed::default()));
                let mut native = NativeState::default();
                native.platform = Some(Rc::new(RefCell::new(Box::new(Host(observed.clone())))));
                let _pending = start(&EMPTY_BUFFER, &[], &mut native).unwrap();
                let (_, sender) = observed.borrow_mut().requests.pop().unwrap();
                CACHE_COMPLETION.with(|pending| *pending.borrow_mut() = Some(sender));
                let array = native
                    .values
                    .new_array(vec![Some(Value::Number(0.0))], 0)
                    .unwrap();
                let mut entry = function(
                    vec![
                        instruction(55, 3, 2, 3 << 16),
                        instruction(0, 2, 0, 0),
                        instruction(55, 3, 2, 3 << 16),
                        instruction(16, 3, 0, 0),
                    ],
                    4,
                );
                entry.arity = 3;
                let functions = [entry];
                let constants = [Value::Number(22.0)];
                let mut live_strings =
                    crate::MAX_STRING_STORAGE_BYTES - native.retained_storage_bytes() - headroom;
                // This trusted fixture implements the four verified-style
                // operations above; the injected arrival is external activity.
                let compiled =
                    unsafe { aot::CompiledProgram::new(0, vec![cache_completion_entry]) };
                let result = crate::execution::execute_arguments(
                    &functions,
                    0,
                    &[array.clone(), Value::Number(0.0), Value::Number(11.0)],
                    &[],
                    &constants,
                    &mut [],
                    &mut [],
                    budget,
                    &mut crate::Metrics::default(),
                    &mut live_strings,
                    &mut native,
                    &crate::Assets::default(),
                    Some(&compiled),
                );
                assert_eq!(native.native_async.storage_bytes(), 1024);
                let stored = native
                    .values
                    .operation(1, &[&array, &Value::Number(0.0)], 0)
                    .unwrap();
                if headroom < 1024 {
                    let failure = result.unwrap_err();
                    assert!(
                        matches!(failure.error, crate::ExecutionError::Trap(message) if message.contains("4 MiB"))
                    );
                    assert_eq!(failure.pc, 2);
                    assert_eq!(
                        stored,
                        Value::Number(11.0),
                        "over-quota second store mutated the array"
                    );
                } else {
                    assert_eq!(result.unwrap().0, Value::Number(22.0));
                    assert_eq!(stored, Value::Number(22.0));
                }
            }
        }
    }
}

#[cfg(all(test, not(target_os = "espidf")))]
#[path = "audio_queue_tests.rs"]
mod audio_tests;
