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

pub(super) fn external<const MACHINE: bool>(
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
        arguments[index] = encode::<MACHINE>(value, expected, &mut guard)?;
        if let Some(bytes) = guard { borrowed_buffers.push(bytes); }
    }
    // Keep borrows alive through validation and copying of an aliased result.
    unsafe { submit::<MACHINE>(binding, &arguments[..values.len()], state, invoke) }
}

// The generated entry supplies both constants. Guard only the mutable backing
// stores actually exposed by this signature. A zero-argument call has no window.
#[inline(always)]
pub(crate) fn direct<const N: usize, const BUFFERS: usize, const MACHINE: bool>(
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
        *argument = encode::<MACHINE>(value, &binding.parameters[index], &mut guard)?;
        if guard.is_some() {
            guards[next] = guard;
            next += 1;
        }
    }
    // SAFETY: the fixed signature pairs invoke with binding. The registers and
    // every view guard outlive submit, including an aliasing result or error.
    unsafe { submit::<MACHINE>(binding, &arguments, state, invoke) }
}

pub(crate) fn encode<'a, const MACHINE: bool>(
    value: &'a Value,
    expected: &Type,
    guard: &mut Option<super::super::buffers::Bytes<'a>>,
) -> Result<AbiValueV2> {
    let mut argument = AbiValueV2::default();
    match (value, expected) {
        // ABI2 tag 26 is an exact double. UVM40 uses Number for this
        // representation in registers. No numerical cast or NaN canonicalization.
        (Value::Number(x), Type::Primitive(10)) if MACHINE => {
            argument.kind = 26;
            argument.bits = x.to_bits();
        }
        (Value::Primitive(k, bits), Type::Primitive(kind)) if k == kind && (!MACHINE || *k != 10) => {
            argument.kind = 16 + u32::from(*kind);
            argument.bits = bits.0;
        }
        (Value::Number(number), Type::Number) => {
            argument.kind = 1;
            argument.bits = number.to_bits();
        }
        (Value::Primitive(k, bits), Type::Number) if !MACHINE => {
            argument.kind = 1;
            argument.bits = bits.unpack(*k).lossless_number()?.to_bits();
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
unsafe fn submit<const MACHINE: bool>(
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
    unsafe { finish::<MACHINE>(binding, call, status) }
}

pub(crate) unsafe fn finish<const MACHINE: bool>(binding: &'static Binding, call: CallV2, status: i32) -> Result<Value> {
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
        (Type::Primitive(10), 26) if MACHINE => Ok(Value::Number(f64::from_bits(result.bits))),
        (Type::Primitive(kind), actual) if actual == 16 + u32::from(kind) => Ok(Value::primitive(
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

// This runs after independent register inference, never on unverified metadata.
#[cfg(not(target_os = "espidf"))]
pub(crate) fn verify_machine_imports(functions: &[crate::Function], imports: &[Import]) -> Result<()> {
    use crate::typed::Rep;
    let representation = |ty| match ty {
        Type::Primitive(10) | Type::Number => Rep::Number,
        Type::Primitive(k) => Rep::Primitive(k),
        Type::Boolean => Rep::Bool,
        Type::String => Rep::String,
        Type::Void => Rep::Null,
        _ => Rep::Dyn,
    };
    for f in functions {
        let reps = f.register_reps.as_deref().ok_or("missing machine register proof")?;
        for (pc, op) in f.code.iter().enumerate().filter(|(_, op)| op.opcode == 35) {
            let Some(Import::External(binding)) = imports.get(op.b) else { continue };
            let args = crate::arguments(op.c, f.registers).ok_or("invalid native argument window")?;
            if args.len() != binding.parameters.len() { return Err("native call argument count mismatch".into()); }
            for (index, (reg, &ty)) in args.zip(binding.parameters).enumerate() {
                let expected = representation(ty);
                if reps[reg] != Rep::Dyn && reps[reg] != expected
                    && !(expected == Rep::Dyn && reps[reg].managed())
                {
                    return Err(format!("native argument {} width or type mismatch for {} at {pc}", index + 1, binding.name));
                }
            }
            // A direct result check must agree with the resolved registry.
            if let Some(next) = f.code.get(pc + 1).filter(|n| n.opcode == 70 && n.b == op.a) {
                if usize::from(representation(binding.result).id()) != next.c {
                    return Err(format!("native result width or type mismatch for {} at {pc}", binding.name));
                }
            }
        }
    }
    Ok(())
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
    fn machine_exact_roundtrips_double_payload_and_rejects_wrong_width() {
        static F64: Binding = Binding {
            name: "test.f64", version: 1, library: "test",
            parameters: &[Type::Primitive(10)], result: Type::Primitive(10), invoke: Invoke::V2(echo),
            dispose: None,
        };
        let mut state = ExternalState::default();
        let entry = ExactBinding { binding: &F64, invoke: echo };
        for bits in [0, 1, (-0.0f64).to_bits(), f64::INFINITY.to_bits(), 0x7ff8_1234_5678_9abc] {
            let v = Value::Number(f64::from_bits(bits));
            for result in [
                super::super::machine_external(&F64, &[&v], &mut state),
                direct::<1, 0, true>(entry, &[Some(v.clone())], &mut state),
            ] {
                let Value::Number(value) = result.unwrap() else { panic!("expected double") };
                assert_eq!(value.to_bits(), bits);
            }
            assert!(external::<false>(&F64, &[&v], &mut state, echo).is_err());
        }
        let single = Value::primitive(crate::primitives::Primitive::new(9, 1).unwrap());
        assert!(super::super::machine_external(&F64, &[&single], &mut state).is_err());
        assert!(direct::<1, 0, true>(entry, &[Some(single)], &mut state).is_err());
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
            let value = Value::primitive(
                super::super::super::primitives::Primitive::new(kind, bits).unwrap(),
            );
            let result =
                super::super::external(binding, &[&value], &mut ExternalState::default()).unwrap();
            let Value::Primitive(k, result) = result else {
                panic!("lost primitive kind")
            };
            assert_eq!((k, result.0), (kind, bits));
        }
    }
}
