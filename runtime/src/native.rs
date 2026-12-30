// uVM versioned native capability bridge. Project license not yet selected.
// Application code receives opaque identities; no scalar is a native pointer.
use super::{hardware::Hardware, NativeState, Reader, Result, Value, MAX_STRING_BYTES};
use std::ffi::c_void;
use std::rc::Rc;
#[path = "native_exact.rs"]
pub(crate) mod exact;
pub use exact::{AbiValueV2, CallV2, ExactBinding};

/// Stable native-library ABI. Library code is trusted linked code; application
/// values never contain pointers and cannot create native capabilities.
pub const LIBRARY_ABI_VERSION: u32 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Type {
    Void,
    Number,
    Boolean,
    String,
    Buffer,
    /// Exact scalar kinds 1..10 for ABI 2 or a built-in typed result.
    Primitive(u8),
    /// Owned async capabilities only; excluded from external C ABI v1.
    Handle,
    /// Bounded owned metadata trees; asynchronous replies only.
    Data,
    #[cfg(any(not(target_os = "espidf"), feature = "native-callbacks"))]
    CallbackI32I32,
    #[cfg(any(not(target_os = "espidf"), feature = "native-callbacks"))]
    CallbackI32Void,
}

#[cfg(any(not(target_os = "espidf"), feature = "native-callbacks"))]
impl Type {
    pub const fn is_callback(self) -> bool {
        matches!(self, Self::CallbackI32I32 | Self::CallbackI32Void)
    }
}

/// A callback borrows its entire context for one call. No reference to a
/// VM buffer or mutable library state can span application reentry.
#[cfg(any(not(target_os = "espidf"), feature = "native-callbacks"))]
pub fn valid_callback_signature(parameters: &[Type], result: Type, abi: u32, stateful: bool) -> bool {
    if result.is_callback() { return false; }
    if !parameters.iter().any(|p| p.is_callback()) { return true; }
    let Some((last, rest)) = parameters.split_last() else { return false };
    let scalar = |t: &Type| matches!(t, Type::Primitive(1..=10) | Type::Boolean);
    abi == 2 && !stateful && last.is_callback() && rest.iter().all(scalar)
        && (result == Type::Void || scalar(&result))
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct AbiValue {
    pub kind: u32,
    pub number: f64,
    pub data: *const u8,
    pub len: usize,
}

impl Default for AbiValue {
    fn default() -> Self {
        Self {
            kind: 0,
            number: 0.0,
            data: std::ptr::null(),
            len: 0,
        }
    }
}

#[repr(C)]
pub struct Call {
    pub abi_version: u32,
    pub arguments: *const AbiValue,
    pub argument_count: usize,
    pub result: AbiValue,
    pub state: *mut *mut c_void,
    pub error: *const u8,
    pub error_len: usize,
}

#[derive(Clone, Copy, Debug)]
pub enum Invoke {
    V1(unsafe extern "C" fn(*mut Call) -> i32),
    V2(unsafe extern "C" fn(*mut CallV2) -> i32),
}
impl Invoke {
    pub fn abi_version(self) -> u32 {
        match self {
            Self::V1(_) => 1,
            Self::V2(_) => 2,
        }
    }
}

/// A build-approved symbol. This registry is supplied before package decoding.
/// Function pointers and returned byte ranges must obey the native ABI for the
/// entire runtime lifetime. Descriptors may only be made from trusted bindings.
#[derive(Debug)]
pub struct Binding {
    pub name: &'static str,
    pub version: u16,
    pub library: &'static str,
    pub parameters: &'static [Type],
    pub result: Type,
    pub invoke: Invoke,
    pub dispose: Option<unsafe extern "C" fn(*mut c_void)>,
}

#[derive(Debug)]
struct LibraryState {
    library: &'static str,
    state: *mut c_void,
    dispose: Option<unsafe extern "C" fn(*mut c_void)>,
}
impl Drop for LibraryState {
    fn drop(&mut self) {
        if !self.state.is_null() {
            if let Some(dispose) = self.dispose {
                // SAFETY: only the trusted library owns this per-mount pointer.
                unsafe { dispose(self.state) };
            }
            self.state = std::ptr::null_mut();
        }
    }
}

#[derive(Default, Debug)]
pub struct ExternalState {
    slots: Vec<LibraryState>,
    #[cfg(any(not(target_os = "espidf"), feature = "native-callbacks"))]
    pub(super) in_callback: bool,
}

fn value_type(value: &Value) -> Option<Type> {
    match value {
        Value::Null => Some(Type::Void),
        Value::Number(_) | Value::Primitive(..) => Some(Type::Number),
        Value::Bool(_) => Some(Type::Boolean),
        Value::String(_) => Some(Type::String),
        Value::Buffer(_) | Value::ArrayBuffer(_) | Value::ByteView(_) => Some(Type::Buffer),
        _ => None,
    }
}

fn external(
    binding: &'static Binding,
    values: &[&Value],
    state: &mut ExternalState,
) -> Result<Value> {
    if let Invoke::V2(invoke) = binding.invoke {
        return exact::external::<false>(binding, values, state, invoke);
    }
    if values.len() != binding.parameters.len() || values.len() > 32 {
        return Err("native call argument count mismatch".into());
    }
    let mut arguments = Vec::with_capacity(values.len());
    let mut borrowed_buffers = Vec::with_capacity(values.len());
    for (value, expected) in values.iter().zip(binding.parameters) {
        if value_type(value) != Some(*expected) {
            return Err("native library argument type mismatch".into());
        }
        let mut argument = AbiValue::default();
        match value {
            Value::Null => {}
            Value::Number(number) => {
                argument.kind = 1;
                argument.number = *number;
            }
            Value::Primitive(k, bits) => {
                argument.kind = 1;
                argument.number = bits.unpack(*k).lossless_number()?;
            }
            Value::Bool(value) => {
                argument.kind = 2;
                argument.number = f64::from(*value);
            }
            Value::String(value) => {
                argument.kind = 3;
                argument.data = value.as_ptr();
                argument.len = value.len();
            }
            Value::Buffer(value) => {
                argument.kind = 4;
                argument.data = value.as_ptr();
                argument.len = value.len();
            }
            value @ (Value::ArrayBuffer(_) | Value::ByteView(_)) => {
                borrowed_buffers.push(super::buffers::bytes(value)?);
                let bytes = borrowed_buffers.last().unwrap().as_ref();
                argument.kind = 4;
                argument.data = bytes.as_ptr();
                argument.len = bytes.len();
            }
            _ => return Err("unsupported native library argument".into()),
        }
        arguments.push(argument);
    }
    let index = if let Some(index) = state
        .slots
        .iter()
        .position(|slot| slot.library == binding.library)
    {
        index
    } else {
        if state.slots.len() >= 64 {
            return Err("native library state limit exceeded".into());
        }
        state.slots.push(LibraryState {
            library: binding.library,
            state: std::ptr::null_mut(),
            dispose: binding.dispose,
        });
        state.slots.len() - 1
    };
    let mut call = Call {
        abi_version: LIBRARY_ABI_VERSION,
        arguments: arguments.as_ptr(),
        argument_count: arguments.len(),
        result: AbiValue::default(),
        state: &mut state.slots[index].state,
        error: std::ptr::null(),
        error_len: 0,
    };
    // SAFETY: descriptors are trusted statically linked native bindings. Inputs
    // remain borrowed and valid only for this synchronous call; results are copied.
    let Invoke::V1(invoke) = binding.invoke else {
        unreachable!()
    };
    let status = unsafe { invoke(&mut call) };
    if status != 0 {
        if call.error_len > MAX_STRING_BYTES || (call.error_len > 0 && call.error.is_null()) {
            return Err("invalid native library diagnostic".into());
        }
        let message = if call.error_len == 0 {
            "native library call failed".into()
        } else {
            String::from_utf8_lossy(unsafe {
                std::slice::from_raw_parts(call.error, call.error_len)
            })
            .into_owned()
        };
        return Err(message);
    }
    let result = call.result;
    match (binding.result, result.kind) {
        (Type::Void, 0) => Ok(Value::Null),
        (Type::Number, 1) => Ok(Value::Number(result.number)),
        (Type::Boolean, 2) if result.number == 0.0 || result.number == 1.0 => {
            Ok(Value::Bool(result.number != 0.0))
        }
        (Type::String, 3)
            if result.len <= MAX_STRING_BYTES && (result.len == 0 || !result.data.is_null()) =>
        {
            let bytes = if result.len == 0 {
                &[]
            } else {
                unsafe { std::slice::from_raw_parts(result.data, result.len) }
            };
            Ok(Value::String(
                std::str::from_utf8(bytes)
                    .map_err(|_| "native library returned invalid UTF-8")?
                    .into(),
            ))
        }
        (Type::Buffer, 4)
            if result.len <= MAX_STRING_BYTES && (result.len == 0 || !result.data.is_null()) =>
        {
            let bytes = if result.len == 0 {
                &[]
            } else {
                unsafe { std::slice::from_raw_parts(result.data, result.len) }
            };
            Ok(Value::Buffer(Rc::from(bytes)))
        }
        _ => Err("native library result violates its declared type or size".into()),
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Import {
    GpioRead,
    Peripheral(super::peripherals::Operation),
    Io(super::io::Operation),
    GpioWrite,
    GpioRemoveInterrupt,
    GpioSetMode,
    GpioGetMode,
    DisplayBrightness,
    AudioIsSimulated,
    SsrSnapshot,
    #[cfg(feature = "native-widgets")]
    Video(super::video::Operation),
    #[cfg(feature = "native-widgets")]
    UiBindEvent,
    #[cfg(feature = "canvas2d")]
    Canvas(super::canvas::Operation),
    SchedulerYield,
    ClockMicroseconds,
    WatchdogStart,
    WatchdogFeed,
    WatchdogStop,
    ResourceInfo,
    ResourceReadOwned,
    External(&'static Binding),
    Async(&'static super::native_async::Binding),
    #[cfg(feature = "threading")]
    Thread(super::threading::Operation),
}

impl PartialEq for Import {
    fn eq(&self, other: &Self) -> bool {
        self.name() == other.name() && self.version() == other.version()
    }
}
impl Eq for Import {}

impl Import {
    // Inspect the actual resolved ABI. Even operations of one driver can
    // return either plain bytes/handles or a structured metadata tree.
    #[cfg(not(target_os = "espidf"))]
    pub(super) fn requires_native_data(&self) -> bool {
        match self {
            Self::ResourceInfo => true,
            Self::Async(binding) => binding.result == Type::Data,
            _ => false,
        }
    }

    /// Operations that start provider work completed later on the owner:
    /// asynchronous bindings and (conservatively) every thread operation.
    #[cfg(not(target_os = "espidf"))]
    pub(super) fn is_asynchronous(&self) -> bool {
        match self {
            Self::Async(_) => true,
            #[cfg(feature = "threading")]
            Self::Thread(_) => true,
            _ => false,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::GpioRead => "uvm.gpio.read",
            Self::Peripheral(op) => op.name(),
            Self::Io(op) => op.name(),
            Self::GpioWrite => "uvm.gpio.write",
            Self::GpioRemoveInterrupt => "uvm.gpio.removeInterrupt",
            Self::GpioSetMode => "uvm.gpio.setMode",
            Self::GpioGetMode => "uvm.gpio.getMode",
            Self::DisplayBrightness => "uvm.display.brightness.set",
            Self::AudioIsSimulated => "silicts.audio.isSimulated",
            Self::SsrSnapshot => "silicts.ssr.snapshot",
            #[cfg(feature = "native-widgets")]
            Self::Video(op) => op.name(),
            #[cfg(feature = "native-widgets")]
            Self::UiBindEvent => "silicts.ui.bindEvent",
            #[cfg(feature = "canvas2d")]
            Self::Canvas(op) => op.name(),
            Self::SchedulerYield => "uvm.scheduler.yield",
            Self::ClockMicroseconds => "uvm.clock.microseconds",
            Self::WatchdogStart => "uvm.watchdog.start",
            Self::WatchdogFeed => "uvm.watchdog.feed",
            Self::WatchdogStop => "uvm.watchdog.stop",
            Self::ResourceInfo => "uvm.resource.info",
            Self::ResourceReadOwned => "uvm.resource.read",
            Self::External(binding) => binding.name,
            Self::Async(binding) => binding.name,
            #[cfg(feature = "threading")]
            Self::Thread(op) => op.name(),
        }
    }
    pub fn arity(self) -> usize {
        match self {
            Self::GpioRead => 1,
            Self::Peripheral(op) => op.arity(),
            Self::Io(op) => op.arity(),
            Self::GpioWrite => 2,
            Self::GpioRemoveInterrupt => 1,
            Self::GpioSetMode => 2,
            Self::GpioGetMode => 1,
            Self::DisplayBrightness => 1,
            Self::AudioIsSimulated => 0,
            Self::SsrSnapshot => 1,
            #[cfg(feature = "native-widgets")]
            Self::Video(op) => op.arity(),
            #[cfg(feature = "native-widgets")]
            Self::UiBindEvent => 2,
            #[cfg(feature = "canvas2d")]
            Self::Canvas(op) => op.arity(),
            Self::SchedulerYield | Self::ClockMicroseconds => 0,
            Self::WatchdogStart | Self::WatchdogFeed | Self::WatchdogStop => 1,
            Self::ResourceInfo => 1,
            Self::ResourceReadOwned => 3,
            Self::External(binding) => binding.parameters.len(),
            Self::Async(binding) => binding.parameters.len(),
            #[cfg(feature = "threading")]
            Self::Thread(op) => op.arity(),
        }
    }
    pub fn version(self) -> u16 {
        match self {
            Self::ResourceInfo | Self::ResourceReadOwned | Self::SsrSnapshot => 2,
            Self::External(binding) => binding.version,
            Self::Async(binding) => binding.version,
            _ => 1,
        }
    }
    pub fn signature_identity(self) -> String {
        match self {
            Self::External(binding) => format!(
                "{}:{}:{}:{:?}:{:?}:abi{}",
                binding.name,
                binding.version,
                binding.library,
                binding.parameters,
                binding.result,
                binding.invoke.abi_version()
            ),
            Self::Async(binding) => format!(
                "async:{}:{}:{:?}:{:?}",
                binding.name, binding.version, binding.parameters, binding.result
            ),
            _ => format!("{}:{}:{}", self.name(), self.version(), self.arity()),
        }
    }
}

/// The built-in asynchronous bindings (network, filesystem, audio, video).
/// Firmware without the completion bridge cannot resolve any of them, so it
/// links neither the tables nor their names; its builder also selected no
/// native library whose registry could shadow one.
fn builtin_async() -> impl Iterator<Item = &'static super::native_async::Binding> + Clone {
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
    return super::network::BINDINGS
        .iter()
        .chain(super::filesystem::BINDINGS.iter())
        .chain(super::audio::BINDINGS.iter())
        .chain(super::video::BINDINGS.iter());
    #[cfg(all(target_os = "espidf", feature = "fixed-no-native-async"))]
    return [].iter();
}

// The fixed loader borrows the exact import rows materialized by rustc. The
// checked loader and unit-fixture constructors continue to own their imports.
#[cfg(all(target_os = "espidf", feature = "fixed-aot"))]
pub(super) type ImportTable = std::borrow::Cow<'static, [Import]>;
#[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
pub(super) type ImportTable = Vec<Import>;

pub(crate) const fn same_name(left: &str, right: &str) -> bool {
    if left.len() != right.len() { return false; }
    let mut i = 0;
    while i < left.len() {
        if left.as_bytes()[i] != right.as_bytes()[i] { return false; }
        i += 1;
    }
    true
}

// Exactly the same name/version resolver for checked packages and the
// const-evaluated import array. An index always refers to the registry of
// the linked target, never to the host stub registry.
pub(super) const fn resolve_import(
    name: &str,
    version: usize,
    registry: &'static [Binding],
    async_registry: &'static [super::native_async::Binding],
) -> std::result::Result<Import, &'static str> {
    macro_rules! builtin {
        ($name:literal, $version:literal, $kind:ident) => {
            if version == $version && same_name(name, $name) { return Ok(Import::$kind); }
        };
    }
    builtin!("uvm.gpio.read", 1, GpioRead);
    builtin!("uvm.gpio.write", 1, GpioWrite);
    builtin!("uvm.gpio.removeInterrupt", 1, GpioRemoveInterrupt);
    builtin!("uvm.gpio.setMode", 1, GpioSetMode);
    builtin!("uvm.gpio.getMode", 1, GpioGetMode);
    builtin!("uvm.display.brightness.set", 1, DisplayBrightness);
    builtin!("silicts.audio.isSimulated", 1, AudioIsSimulated);
    #[cfg(feature = "native-widgets")]
    builtin!("silicts.ui.bindEvent", 1, UiBindEvent);
    builtin!("uvm.scheduler.yield", 1, SchedulerYield);
    builtin!("uvm.clock.microseconds", 1, ClockMicroseconds);
    #[cfg(any(not(target_os = "espidf"), feature = "ssr"))]
    builtin!("silicts.ssr.snapshot", 2, SsrSnapshot);
    builtin!("uvm.watchdog.start", 1, WatchdogStart);
    builtin!("uvm.watchdog.feed", 1, WatchdogFeed);
    builtin!("uvm.watchdog.stop", 1, WatchdogStop);
    builtin!("uvm.resource.info", 2, ResourceInfo);
    builtin!("uvm.resource.read", 2, ResourceReadOwned);
    #[cfg(feature = "canvas2d")]
    if let Some(op) = super::canvas::Operation::lookup(name, version) { return Ok(Import::Canvas(op)); }
    #[cfg(feature = "native-widgets")]
    if let Some(op) = super::video::Operation::lookup(name, version) { return Ok(Import::Video(op)); }
    #[cfg(feature = "threading")]
    if let Some(op) = super::threading::Operation::lookup(name, version) { return Ok(Import::Thread(op)); }
    if let Some(op) = super::peripherals::Operation::lookup(name, version) { return Ok(Import::Peripheral(op)); }
    if let Some(op) = super::io::Operation::lookup(name, version) { return Ok(Import::Io(op)); }
    let mut i = 0;
    while i < registry.len() {
        let item = &registry[i];
        if item.version as usize == version && same_name(item.name, name) { return Ok(Import::External(item)); }
        i += 1;
    }
    #[cfg(all(target_os = "espidf", feature = "fixed-no-native-async"))]
    {
        let _ = async_registry;
        Err("unsupported native import name or version (asynchronous operations were not linked)")
    }
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
    {
        let tables = [async_registry, super::network::BINDINGS, super::filesystem::BINDINGS,
            super::audio::BINDINGS, super::video::BINDINGS];
        let mut j = 0;
        while j < tables.len() {
            let mut i = 0;
            while i < tables[j].len() {
                let item = &tables[j][i];
                if item.version as usize == version && same_name(item.name, name) {
                    if matches!(item.result, Type::Data)
                        && !cfg!(any(not(target_os = "espidf"), feature = "native-data")) {
                        return Err("native metadata support was not linked");
                    }
                    return Ok(Import::Async(item));
                }
                i += 1;
            }
            j += 1;
        }
        Err("unsupported native import name or version")
    }
}

pub(super) fn validate_registry(
    registry: &'static [Binding],
    async_registry: &'static [super::native_async::Binding],
) -> Result<()> {
    if registry.len() + async_registry.len() > 256 {
        return Err("native registry exceeds 256 bindings".into());
    }
    // Fixed firmware without the completion bridge links no native library,
    // so its registry has no asynchronous binding to validate or resolve.
    #[cfg(all(target_os = "espidf", feature = "fixed-no-native-async"))]
    if !async_registry.is_empty() {
        return Err("asynchronous native operations were not linked".into());
    }
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
    for (index, binding) in async_registry.iter().enumerate() {
        if binding.name.is_empty()
            || binding.name.len() > 128
            || binding.parameters.len() > 32
            || binding.parameters.contains(&Type::Void)
            || binding.parameters.contains(&Type::Data)
            || binding.result == Type::Data
                && (binding.version < 2
                    || !cfg!(any(not(target_os = "espidf"), feature = "native-data")))
            || binding
                .parameters
                .iter()
                .chain(std::iter::once(&binding.result))
                .any(|kind| {
                    #[cfg(any(not(target_os = "espidf"), feature = "native-callbacks"))]
                    if kind.is_callback() { return true; }
                    matches!(kind, Type::Primitive(_))
                })
            || binding.version == 0
            || binding.name.starts_with("uvm.")
            || binding.name.starts_with("silicts.thread.")
            || binding.name.starts_with("silicts.canvas.")
            || binding.name.starts_with("silicts.video.")
            || binding.name == "silicts.ui.bindEvent"
            || binding.name == "silicts.audio.isSimulated"
            || builtin_async().any(|item| item.name == binding.name)
            || registry
                .iter()
                .any(|item| item.name == binding.name && item.version == binding.version)
            || async_registry[..index]
                .iter()
                .any(|item| item.name == binding.name && item.version == binding.version)
        {
            return Err("invalid or duplicate async native registry descriptor".into());
        }
    }
    for (index, binding) in registry.iter().enumerate() {
        #[cfg(any(not(target_os = "espidf"), feature = "native-callbacks"))]
        if !valid_callback_signature(binding.parameters, binding.result,
            binding.invoke.abi_version(), binding.dispose.is_some()) {
            return Err("invalid or duplicate native registry descriptor".into());
        }
        if binding.name.is_empty()
            || binding.name.len() > 128
            || binding.library.is_empty()
            || binding.library.len() > 128
            || binding.parameters.len() > 32
            || binding.parameters.contains(&Type::Void)
            || binding.parameters.contains(&Type::Handle)
            || binding.parameters.contains(&Type::Data)
            || binding.result == Type::Data
            || binding.result == Type::Handle
            || binding.parameters.iter().chain(std::iter::once(&binding.result)).any(|kind| matches!(kind, Type::Primitive(k) if !(1..=10).contains(k) || binding.invoke.abi_version() != 2))
            || binding.version == 0
            || binding.name.starts_with("uvm.")
            || binding.name.starts_with("silicts.thread.")
            || binding.name.starts_with("silicts.canvas.")
            || binding.name.starts_with("silicts.video.")
            || binding.name == "silicts.ui.bindEvent"
            || binding.name == "silicts.audio.isSimulated"
            || builtin_async().any(|item| item.name == binding.name)
            || registry[..index]
                .iter()
                .any(|item| item.name == binding.name && item.version == binding.version)
        {
            return Err("invalid or duplicate native registry descriptor".into());
        }
        if registry[..index].iter().any(|item| {
            item.library == binding.library
                && item.dispose.map(|fn_| fn_ as usize) != binding.dispose.map(|fn_| fn_ as usize)
        }) {
            return Err("native library descriptors disagree about disposal".into());
        }
    }
    Ok(())
}

pub(super) fn read_imports(
    reader: &mut Reader<'_>,
    registry: &'static [Binding],
    async_registry: &'static [super::native_async::Binding],
) -> Result<Vec<Import>> {
    validate_registry(registry, async_registry)?;
    let mut imports = Vec::new();
    for _ in 0..reader.count(64, "native imports")? {
        let length = reader.u32()?;
        if length > 128 {
            return Err("native import name exceeds 128 bytes".into());
        }
        let name =
            String::from_utf8(reader.bytes(length)?).map_err(|_| "invalid native import UTF-8")?;
        let version = reader.u16()?;
        let import = resolve_import(&name, version, registry, async_registry)?;
        if imports.contains(&import) {
            return Err("duplicate native import".into());
        }
        imports.push(import);
    }
    Ok(imports)
}

#[derive(Debug)]
pub(super) struct GpioHandle {
    resource: usize,
    pin: usize,
}

impl GpioHandle {
    pub fn display(&self) -> String {
        format!("<GPIO {}>", self.pin)
    }
}

pub(super) fn gpio_handles(hardware: &Hardware) -> Vec<Rc<GpioHandle>> {
    hardware
        .gpios
        .iter()
        .enumerate()
        .map(|(resource, gpio)| {
            Rc::new(GpioHandle {
                resource,
                pin: gpio.pin,
            })
        })
        .collect()
}

pub(super) fn read_resource(
    arguments: &[&Value],
    assets: &super::assets::Assets,
) -> Result<Vec<u8>> {
    if arguments.len() != 3 {
        return Err("invalid resource read argument count".into());
    }
    let mut values = [0usize; 3];
    for (index, argument) in arguments.iter().enumerate() {
        let value = argument.number()?;
        if !value.is_finite() || value.fract() != 0.0 || !(0.0..=67108864.0).contains(&value) {
            return Err("invalid resource read argument".into());
        }
        values[index] = value as usize;
    }
    assets.read_resource(values[0], values[1], values[2])
}

// A machine-number caller already converted each argument to the declared
// kind. ABI1 still transports doubles, never a second implicit integer cast.
pub(super) fn machine_external(
    binding: &'static Binding,
    values: &[&Value],
    state: &mut ExternalState,
) -> Result<Value> {
    if let Invoke::V2(invoke) = binding.invoke {
        return exact::external::<true>(binding, values, state, invoke);
    }
    if values.iter().any(|v| matches!(v, Value::Primitive(..))) {
        return Err("machine ABI1 requires an explicit f64 argument".into());
    }
    external(binding, values, state)
}

pub(super) fn invoke(
    import: Import,
    arguments: &[&Value],
    native: &mut NativeState,
) -> Result<Value> {
    if arguments.len() != import.arity() {
        return Err("native call argument count mismatch".into());
    }
    if let Import::External(binding) = import {
        return external(binding, arguments, &mut native.external_states);
    }
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
    if let Import::Async(binding) = import {
        return super::native_async::start(binding, arguments, native);
    }
    // read_imports never resolves one in this build.
    #[cfg(all(target_os = "espidf", feature = "fixed-no-native-async"))]
    if let Import::Async(_) = import {
        return Err("asynchronous native operations were not linked".into());
    }
    match import {
        #[cfg(feature = "threading")]
        Import::Thread(_) => {
            return Err("thread native operation requires an execution context".into())
        }
        #[cfg(feature = "canvas2d")]
        Import::Canvas(op) => return super::canvas::invoke(op, arguments, native),
        #[cfg(feature = "native-widgets")]
        Import::Video(op) => return super::video::invoke(op, arguments, native),
        Import::AudioIsSimulated => {
            #[cfg(not(target_os = "espidf"))]
            if let Some(provider) = &native.host_provider {
                let provider = provider.borrow();
                if provider.handles("silicts.audio.open") {
                    return Ok(Value::Bool(provider.is_simulated()));
                }
            }
            return Ok(Value::Bool(cfg!(not(target_os = "espidf"))));
        }
        #[cfg(feature = "native-widgets")]
        Import::UiBindEvent => return super::ui_events::bind(arguments, native),
        Import::DisplayBrightness => {
            if native.display_brightness.is_none() {
                return Err("display brightness requires a configured display".into());
            }
            let percent = arguments[0].number()?;
            if !percent.is_finite() || !(0.0..=100.0).contains(&percent) {
                return Err("display brightness must be a finite number from 0 to 100".into());
            }
            if let Some(platform) = &native.platform {
                platform.borrow_mut().display_brightness(percent)?;
            }
            native.display_brightness = Some(percent);
            return Ok(Value::Null);
        }
        Import::ResourceInfo => {
            return Err("resource info requires an execution storage budget".into());
        }
        Import::ResourceReadOwned => {
            return Err("owned resource reads require an execution storage budget".into());
        }
        Import::Peripheral(op) => return super::peripherals::invoke(op, arguments, native),
        Import::Io(op) => return super::io::invoke(op, arguments, native),
        Import::SchedulerYield => return native.scheduler_yield(),
        Import::ClockMicroseconds => return native.monotonic_us().map(Value::Number),
        Import::SsrSnapshot => {
            return Err("SSR snapshot requires active-frame budget accounting".into())
        }
        Import::WatchdogStart => return native.watchdog_start(arguments[0]),
        Import::WatchdogFeed => return native.watchdog_feed(arguments[0]),
        Import::WatchdogStop => return native.watchdog_stop(arguments[0]),
        _ => {}
    }
    let Value::Gpio(handle) = arguments[0] else {
        return Err("native GPIO operation requires an opaque GPIO handle".into());
    };
    let current = native
        .gpio_handles
        .get(handle.resource)
        .ok_or("GPIO handle is unavailable")?;
    if !Rc::ptr_eq(handle, current) {
        return Err("GPIO handle is stale or belongs to another application".into());
    }
    match import {
        Import::GpioRead => Ok(Value::Bool(native.gpio_read(handle.resource)?)),
        Import::GpioWrite => {
            let value = arguments[1].boolean()?;
            native.gpio_write(handle.resource, value)?;
            Ok(Value::Null)
        }
        Import::GpioRemoveInterrupt => {
            if native.gpio_mode(handle.resource)?.is_output() {
                return Err("GPIO interrupt removal requires an input handle".into());
            }
            if native.peripherals.interrupt_enabled(handle.resource) {
                if let Some(platform) = &native.platform {
                    platform
                        .borrow_mut()
                        .gpio_remove_interrupt(handle.pin as u16)?;
                }
                native.peripherals.remove_interrupt(handle.resource);
            }
            Ok(Value::Null)
        }
        Import::GpioSetMode => {
            let Value::String(mode) = arguments[1] else {
                return Err("GPIO mode must be a string".into());
            };
            native.gpio_set_mode(handle.resource, super::gpio::GpioMode::parse(mode)?)?;
            Ok(Value::Null)
        }
        Import::GpioGetMode => Ok(Value::String(
            native.gpio_mode(handle.resource)?.name().into(),
        )),
        _ => unreachable!("other bindings were handled above"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[cfg(not(target_os = "espidf"))]
    #[test]
    fn native_data_proof_uses_resolved_results_and_the_complete_import_table() {
        let mut package = crate::tests_v3::serial_package();
        package.callables = Some(vec![None]);
        package.native_imports = vec![Import::ClockMicroseconds];
        assert!(!package.description_json().contains("nativeDataProof"));
        package.identity = crate::aot::Identity::Checked(crate::aot::fingerprint, true);
        let lookup = |name: &str| {
            Import::Async(crate::audio::BINDINGS.iter()
                .chain(crate::filesystem::BINDINGS)
                .chain(crate::network::BINDINGS)
                .find(|item| item.name == name).unwrap())
        };
        package.native_imports.extend([
            Import::ResourceReadOwned, lookup("silicts.audio.read"),
            lookup("silicts.fs.read"), lookup("silicts.tcp.connect"),
        ]);
        assert!(package.description_json().contains(
            "\"nativeDataProof\":{\"version\":1,\"importCount\":5,\"required\":false}"));
        for import in [Import::ResourceInfo, lookup("silicts.audio.encoded.info"),
            lookup("silicts.fs.stat"), lookup("silicts.fs.readdir"), lookup("silicts.wifi.start")] {
            package.native_imports.push(import);
            assert!(package.description_json().contains(
                "\"nativeDataProof\":{\"version\":1,\"importCount\":6,\"required\":true}"));
            package.native_imports.pop();
        }
    }

    static DISPOSED: AtomicUsize = AtomicUsize::new(0);
    unsafe extern "C" fn counter(call: *mut Call) -> i32 {
        let call = unsafe { &mut *call };
        let state = unsafe { &mut *call.state };
        if state.is_null() {
            *state = Box::into_raw(Box::new(0_u32)).cast();
        }
        let value = unsafe { &mut *state.cast::<u32>() };
        *value += 1;
        call.result = AbiValue {
            kind: 1,
            number: f64::from(*value),
            ..AbiValue::default()
        };
        0
    }
    unsafe extern "C" fn dispose(state: *mut c_void) {
        drop(unsafe { Box::from_raw(state.cast::<u32>()) });
        DISPOSED.fetch_add(1, Ordering::SeqCst);
    }
    static COUNTER: Binding = Binding {
        name: "test.counter",
        version: 1,
        library: "counter",
        parameters: &[],
        result: Type::Number,
        invoke: Invoke::V1(counter),
        dispose: Some(dispose),
    };

    #[test]
    fn native_library_state_is_owned_by_one_mount_and_disposed_once() {
        let before = DISPOSED.load(Ordering::SeqCst);
        let mut state = ExternalState::default();
        assert_eq!(
            external(&COUNTER, &[], &mut state).unwrap(),
            Value::Number(1.0)
        );
        assert_eq!(
            external(&COUNTER, &[], &mut state).unwrap(),
            Value::Number(2.0)
        );
        drop(state);
        assert_eq!(DISPOSED.load(Ordering::SeqCst), before + 1);
        let mut fresh = ExternalState::default();
        assert_eq!(
            external(&COUNTER, &[], &mut fresh).unwrap(),
            Value::Number(1.0)
        );
        drop(fresh);
        assert_eq!(DISPOSED.load(Ordering::SeqCst), before + 2);
    }

    unsafe extern "C" fn echo(call: *mut Call) -> i32 {
        let call = unsafe { &mut *call };
        call.result = unsafe { *call.arguments };
        0
    }
    static ECHO: Binding = Binding {
        name: "test.echo",
        version: 1,
        library: "echo",
        parameters: &[Type::Buffer],
        result: Type::Buffer,
        invoke: Invoke::V1(echo),
        dispose: None,
    };
    static NUMBER_ECHO: Binding = Binding {
        name: "test.number_echo",
        version: 1,
        library: "number_echo",
        parameters: &[Type::Number],
        result: Type::Number,
        invoke: Invoke::V1(echo),
        dispose: None,
    };
    #[test]
    fn primitive_native_number_arguments_require_lossless_representation() {
        let small = Value::primitive(super::super::primitives::Primitive::new(1, 255).unwrap());
        assert_eq!(
            external(&NUMBER_ECHO, &[&small], &mut ExternalState::default()).unwrap(),
            Value::Number(255.)
        );
        let wide = Value::primitive(super::super::primitives::Primitive::new(7, u64::MAX).unwrap());
        assert!(
            external(&NUMBER_ECHO, &[&wide], &mut ExternalState::default())
                .unwrap_err()
                .contains("precision loss")
        );
    }
    #[test]
    fn buffers_are_borrowed_for_the_call_and_results_are_copied() {
        let input = Value::Buffer(Rc::from(&b"abc\0\xff"[..]));
        let output = external(&ECHO, &[&input], &mut ExternalState::default()).unwrap();
        let (Value::Buffer(input), Value::Buffer(output)) = (input, output) else {
            unreachable!()
        };
        assert_eq!(input.as_ref(), output.as_ref());
        assert!(!Rc::ptr_eq(&input, &output));
        assert!(external(&ECHO, &[&Value::Number(1.0)], &mut ExternalState::default()).is_err());
    }

    #[test]
    fn native_binary_views_borrow_exact_ranges_and_copy_results() {
        let mut registry = super::super::buffers::Registry::default();
        let whole = registry
            .operation(
                16,
                &[&Value::String("abcdef".into()), &Value::Null, &Value::Null],
                0,
            )
            .unwrap();
        let subset = registry
            .operation(10, &[&whole, &Value::Number(1.0), &Value::Number(4.0)], 0)
            .unwrap();
        let backing = registry.operation(6, &[&whole], 0).unwrap();
        let result = external(&ECHO, &[&subset], &mut ExternalState::default()).unwrap();
        let entire = external(&ECHO, &[&backing], &mut ExternalState::default()).unwrap();
        registry
            .operation(8, &[&subset, &Value::Number(0.0), &Value::Number(88.0)], 0)
            .unwrap();
        assert_eq!(
            super::super::buffers::bytes(&result).unwrap().as_ref(),
            b"bcd"
        );
        assert_eq!(
            super::super::buffers::bytes(&entire).unwrap().as_ref(),
            b"abcdef"
        );
        assert_eq!(
            super::super::buffers::bytes(&whole).unwrap().as_ref(),
            b"aXcdef"
        );

        unsafe extern "C" fn two_aliases(call: *mut Call) -> i32 {
            let call = unsafe { &mut *call };
            let arguments = unsafe { std::slice::from_raw_parts(call.arguments, 2) };
            let first = unsafe { std::slice::from_raw_parts(arguments[0].data, arguments[0].len) };
            let second = unsafe { std::slice::from_raw_parts(arguments[1].data, arguments[1].len) };
            assert_eq!(first, &second[1..4]);
            call.result = arguments[0];
            0
        }
        static BOTH: Binding = Binding {
            name: "test.aliases",
            version: 1,
            library: "aliases",
            parameters: &[Type::Buffer, Type::Buffer],
            result: Type::Buffer,
            invoke: Invoke::V1(two_aliases),
            dispose: None,
        };
        let both = external(&BOTH, &[&subset, &whole], &mut ExternalState::default()).unwrap();
        assert_eq!(
            super::super::buffers::bytes(&both).unwrap().as_ref(),
            b"Xcd"
        );
    }

    unsafe extern "C" fn invalid_result(call: *mut Call) -> i32 {
        unsafe {
            (*call).result = AbiValue {
                kind: 3,
                len: 1,
                ..AbiValue::default()
            }
        };
        0
    }
    static INVALID: Binding = Binding {
        name: "test.invalid",
        version: 1,
        library: "invalid",
        parameters: &[],
        result: Type::String,
        invoke: Invoke::V1(invalid_result),
        dispose: None,
    };
    #[test]
    fn null_or_mistyped_native_results_are_fatal_errors() {
        assert!(external(&INVALID, &[], &mut ExternalState::default())
            .unwrap_err()
            .contains("declared type or size"));
        assert!(external(
            &COUNTER,
            &[&Value::Bool(true)],
            &mut ExternalState::default()
        )
        .unwrap_err()
        .contains("argument count"));
    }
}
