// SilicTS exact-width native ABI. Project license not yet selected.
use super::*;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct AbiValueV2 {
    pub kind: u32,
    pub bits: u64,
    pub data: *const u8,
    pub len: usize,
}

#[repr(C)]
pub struct CallV2 {
    pub abi_version: u32,
    pub arguments: *const AbiValueV2,
    pub argument_count: usize,
    pub result: AbiValueV2,
    pub state: *mut *mut c_void,
    pub error: *const u8,
    pub error_len: usize,
}

/// Selected by rustc from the same trusted registry as the package loader.
/// No name lookup or registry ordering assumption survives in a call.
#[derive(Clone, Copy)]
pub struct ExactBinding {
    binding: &'static Binding,
    invoke: unsafe extern "C" fn(*mut CallV2) -> i32,
}

impl ExactBinding {
    pub const fn resolve(
        registry: &'static [Binding], name: &str, version: u16, library: &str,
        parameters: &[Type], result: Type,
    ) -> Self {
        const fn same(left: &str, right: &str) -> bool {
            if left.len() != right.len() { return false; }
            let mut i = 0;
            while i < left.len() {
                if left.as_bytes()[i] != right.as_bytes()[i] { return false; }
                i += 1;
            }
            true
        }
        const fn tag(ty: Type) -> u8 {
            match ty {
                Type::Void => 0, Type::Number => 1, Type::Boolean => 2,
                Type::String => 3, Type::Buffer => 4,
                Type::Primitive(n @ 1..=10) => 16 + n,
                _ => panic!("unsupported synchronous binding type"),
            }
        }
        let mut i = 0;
        while i < registry.len() {
            let binding = &registry[i];
            if binding.version == version && same(binding.name, name) {
                assert!(same(binding.library, library) && tag(binding.result) == tag(result));
                assert!(parameters.len() == binding.parameters.len() && parameters.len() <= 32);
                let mut j = 0;
                while j < parameters.len() {
                    assert!(tag(parameters[j]) == tag(binding.parameters[j]));
                    j += 1;
                }
                if let Invoke::V2(invoke) = binding.invoke {
                    return Self { binding, invoke };
                }
                panic!("expected an ABI2 binding");
            }
            i += 1;
        }
        panic!("missing linked ABI2 binding")
    }
}

pub(super) fn external(
    binding: &'static Binding,
    values: &[&Value],
    state: &mut ExternalState,
    invoke: unsafe extern "C" fn(*mut CallV2) -> i32,
) -> Result<Value> {
    if values.len() != binding.parameters.len() || values.len() > 32 {
        return Err("native call argument count mismatch".into());
    }
    let mut arguments = [AbiValueV2::default(); 32];
    let mut borrowed_buffers = Vec::new();
    for (index, (value, expected)) in values.iter().zip(binding.parameters).enumerate() {
        let mut guard = None;
        arguments[index] = encode(value, expected, &mut guard)?;
        if let Some(bytes) = guard { borrowed_buffers.push(bytes); }
    }
    // Keep borrows alive through validation and copying of an aliased result.
    unsafe { submit(binding, &arguments[..values.len()], state, invoke) }
}

// The generated entry supplies both constants. Guard only the mutable backing
// stores actually exposed by this signature. A zero-argument call has no window.
#[inline(always)]
pub(crate) fn direct<const N: usize, const BUFFERS: usize>(
    entry: ExactBinding,
    values: &[Option<Value>],
    state: &mut ExternalState,
) -> Result<Value> {
    let ExactBinding { binding, invoke } = entry;
    const { assert!(BUFFERS <= N && N <= 32); }
    let mut arguments = [AbiValueV2::default(); N];
    let mut guards = [const { None }; BUFFERS];
    let mut next = 0;
    for (index, argument) in arguments.iter_mut().enumerate() {
        let value = super::super::register(values, index)?;
        let mut guard = None;
        *argument = encode(value, &binding.parameters[index], &mut guard)?;
        if guard.is_some() {
            guards[next] = guard;
            next += 1;
        }
    }
    // SAFETY: the fixed signature pairs invoke with binding. The registers and
    // every view guard outlive submit, including an aliasing result or error.
    unsafe { submit(binding, &arguments, state, invoke) }
}

fn encode<'a>(
    value: &'a Value,
    expected: &Type,
    guard: &mut Option<super::super::buffers::Bytes<'a>>,
) -> Result<AbiValueV2> {
    let mut argument = AbiValueV2::default();
    match (value, expected) {
        (Value::Primitive(number), Type::Primitive(kind)) if number.kind == *kind => {
            argument.kind = 16 + u32::from(*kind);
            argument.bits = number.bits;
        }
        (Value::Number(number), Type::Number) => {
            argument.kind = 1;
            argument.bits = number.to_bits();
        }
        (Value::Primitive(number), Type::Number) => {
            argument.kind = 1;
            argument.bits = number.lossless_number()?.to_bits();
        }
        (Value::Bool(value), Type::Boolean) => {
            argument.kind = 2;
            argument.bits = u64::from(*value);
        }
        (Value::String(value), Type::String) => {
            argument.kind = 3;
            argument.data = value.as_ptr();
            argument.len = value.len();
        }
        (Value::Buffer(value), Type::Buffer) => {
            argument.kind = 4;
            argument.data = value.as_ptr();
            argument.len = value.len();
        }
        (value @ (Value::ArrayBuffer(_) | Value::ByteView(_)), Type::Buffer) => {
            let backing = guard.insert(super::super::buffers::bytes(value)?);
            let bytes: &[u8] = backing.as_ref();
            argument.kind = 4;
            argument.data = bytes.as_ptr();
            argument.len = bytes.len();
        }
        _ => return Err("native library argument type mismatch".into()),
    }
    Ok(argument)
}

fn library_state(
    binding: &'static Binding,
    state: &mut ExternalState,
) -> Result<*mut *mut c_void> {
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
    Ok(&mut state.slots[index].state)
}

// SAFETY: the caller holds all input buffers and the approved registry owns
// the entry point. A returned byte range must stay readable until copied.
#[inline(always)]
unsafe fn submit(
    binding: &'static Binding,
    arguments: &[AbiValueV2],
    state: &mut ExternalState,
    invoke: unsafe extern "C" fn(*mut CallV2) -> i32,
) -> Result<Value> {
    let mut call = CallV2 {
        abi_version: 2,
        arguments: arguments.as_ptr(),
        argument_count: arguments.len(),
        result: AbiValueV2::default(),
        state: library_state(binding, state)?,
        error: std::ptr::null(),
        error_len: 0,
    };
    // Trusted synchronous code may borrow input bytes only until this call returns.
    let status = unsafe { invoke(&mut call) };
    unsafe { finish(binding, call, status) }
}

unsafe fn finish(binding: &'static Binding, call: CallV2, status: i32) -> Result<Value> {
    if status != 0 {
        if call.error_len > MAX_STRING_BYTES || (call.error_len != 0 && call.error.is_null()) {
            return Err("invalid native library diagnostic".into());
        }
        return Err(if call.error_len == 0 {
            "native library call failed".into()
        } else {
            String::from_utf8_lossy(unsafe {
                std::slice::from_raw_parts(call.error, call.error_len)
            })
            .into_owned()
        });
    }
    let result = call.result;
    match (binding.result, result.kind) {
        (Type::Primitive(kind), actual) if actual == 16 + u32::from(kind) => Ok(Value::Primitive(
            super::super::primitives::Primitive::new(kind, result.bits)?,
        )),
        (Type::Void, 0) => Ok(Value::Null),
        (Type::Number, 1) => Ok(Value::Number(f64::from_bits(result.bits))),
        (Type::Boolean, 2) if result.bits <= 1 => Ok(Value::Bool(result.bits != 0)),
        (kind @ (Type::String | Type::Buffer), actual)
            if actual == if kind == Type::String { 3 } else { 4 }
                && result.len <= MAX_STRING_BYTES
                && (result.len == 0 || !result.data.is_null()) =>
        {
            let bytes = if result.len == 0 {
                &[]
            } else {
                unsafe { std::slice::from_raw_parts(result.data, result.len) }
            };
            if kind == Type::String {
                Ok(Value::String(
                    std::str::from_utf8(bytes)
                        .map_err(|_| "native library returned invalid UTF-8")?
                        .into(),
                ))
            } else {
                Ok(Value::Buffer(Rc::from(bytes)))
            }
        }
        _ => Err("native library result violates its declared type or size".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    unsafe extern "C" fn echo(call: *mut CallV2) -> i32 {
        let call = unsafe { &mut *call };
        assert_eq!(call.abi_version, 2);
        call.result = unsafe { *call.arguments };
        0
    }
    #[test]
    fn exact_integer_and_float_bits_survive_native_calls() {
        for (kind, bits) in [
            (7, u64::MAX),
            (8, i64::MIN as u64),
            (9, 0x8000_0000),
            (9, 0x7fc0_1234),
            (10, 1),
        ] {
            let binding = Box::leak(Box::new(Binding {
                name: "test.exact",
                version: 1,
                library: "test",
                parameters: Box::leak(vec![Type::Primitive(kind)].into_boxed_slice()),
                result: Type::Primitive(kind),
                invoke: Invoke::V2(echo),
                dispose: None,
            }));
            let value = Value::Primitive(
                super::super::super::primitives::Primitive::new(kind, bits).unwrap(),
            );
            let result =
                super::super::external(binding, &[&value], &mut ExternalState::default()).unwrap();
            let Value::Primitive(result) = result else {
                panic!("lost primitive kind")
            };
            assert_eq!((result.kind, result.bits), (kind, bits));
        }
    }
}
