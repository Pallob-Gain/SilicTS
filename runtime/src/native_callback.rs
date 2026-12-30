// SilicTS synchronous ABI2 callbacks. Project license not selected.
use super::*;
use crate::native::{AbiValueV2, Binding, CallV2, Invoke, Type};
use std::ffi::c_void;

// Matches uvm_native_callback_i32_v2. The foreign side borrows both pointers
// until its entry returns, on the calling thread only.
#[repr(C)]
struct Bridge {
    context: *mut c_void,
    invoke: unsafe extern "C" fn(*mut c_void, i32, *mut i32) -> i32,
}

struct Invocation<'call, 'app> {
    machine: &'call mut Machine<'app>,
    callable: Rc<async_state::Callable>,
    returns_value: bool,
    failure: Option<ExecutionError>,
}

impl Invocation<'_, '_> {
    fn run(&mut self, input: i32) -> std::result::Result<i32, ExecutionError> {
        let mut slots = [Value::Undefined, Value::Undefined];
        let (function, captures) = self
            .callable
            .function(&mut slots)
            .ok_or("invalid native callback")?;
        // Same entry, guards, captures and instruction accounting as an
        // ordinary synchronous call, including the AOT scalar fast path.
        let value = self.machine.call_inputs(
            *function,
            captures,
            None,
            CallbackArgs::Event(&mut [Value::from(input)]),
            false,
            0,
        )?;
        match (self.returns_value, value) {
            (true, Value::Primitive(6, bits)) => Ok(bits.0 as i32),
            (false, Value::Undefined | Value::Null) => Ok(0),
            _ => Err("native callback result does not match its signature".into()),
        }
    }
}

// SAFETY: only the trusted, opt-in adapter may call this entry. It passes
// back our original pointer, synchronously, once at a time. No references to
// the application registers or library-state vector are held across the call.
#[cfg_attr(target_os = "espidf", no_mangle)]
unsafe extern "C" fn uvm_native_callback_i32(
    context: *mut c_void,
    input: i32,
    output: *mut i32,
) -> i32 {
    let Some(call) = (unsafe { context.cast::<Invocation<'_, '_>>().as_mut() }) else {
        return 1;
    };
    if call.failure.is_some() {
        return 1;
    }
    if output.is_null() {
        call.failure = Some("missing callback result slot".into());
        return 1;
    }
    match call.run(input) {
        Ok(result) => {
            unsafe { output.write(result) };
            0
        }
        Err(error) => {
            call.failure = Some(error);
            1
        }
    }
}

impl Machine<'_> {
    #[inline(never)]
    pub(super) fn call_with_callback(
        &mut self,
        binding: &'static Binding,
        window: usize,
    ) -> Result<Value> {
        if self.native.external_states.in_callback {
            return Err("nested native callback registration is unsupported".into());
        }
        let Invoke::V2(invoke) = binding.invoke else {
            return Err("native callback requires ABI2".into());
        };
        let Some((&kind, params)) = binding.parameters.split_last() else {
            return Err("missing native callback".into());
        };
        let range = arguments(window, self.registers.len())
            .filter(|r| r.len() == binding.parameters.len() && r.len() <= MAX_CALL_ARGUMENTS)
            .ok_or(typed::panic::BAD_ARGUMENTS)?;
        let Value::Callable(callable) = register(&self.registers, range.end - 1)? else {
            return Err("expected a synchronous native callback".into());
        };
        let (id, captures) = callable
            .signature()
            .ok_or("native callback requires an application function")?;
        let target = self
            .functions
            .get(id)
            .ok_or("invalid native callback target")?;
        if target.is_async
            || target.is_generator
            || target.receives_this
            || target.rest_index.is_some()
            || target.captures != captures
            || target.arity != captures + 1
        {
            return Err("native callback requires one synchronous i32 parameter".into());
        }
        let mut values = [AbiValueV2::default(); MAX_CALL_ARGUMENTS];
        for (i, ty) in params.iter().enumerate() {
            // Copy scalar bits before granting exclusive access to the machine.
            // No C view, RefCell guard or mutable state pointer crosses reentry.
            if !matches!(ty, Type::Primitive(_) | Type::Boolean) {
                return Err("non-scalar native callback argument".into());
            }
            let value = register(&self.registers, range.start + i)?;
            values[i] = native::exact::encode::<true>(value, ty, &mut None)?;
        }
        let callable = callable.clone();
        self.native.external_states.in_callback = true;
        let mut invocation = Invocation {
            machine: self,
            callable,
            returns_value: kind == Type::CallbackI32I32,
            failure: None,
        };
        let bridge = Bridge {
            context: std::ptr::from_mut(&mut invocation).cast(),
            invoke: uvm_native_callback_i32,
        };
        values[params.len()] = AbiValueV2 {
            kind: if kind == Type::CallbackI32I32 { 32 } else { 33 },
            bits: 0,
            data: std::ptr::from_ref(&bridge).cast(),
            len: std::mem::size_of::<Bridge>(),
        };
        let mut call = CallV2 {
            abi_version: 2,
            arguments: values.as_ptr(),
            argument_count: range.len(),
            result: AbiValueV2::default(),
            state: std::ptr::null_mut(),
            error: std::ptr::null(),
            error_len: 0,
        };
        // SAFETY: registry validation excludes stateful adapters and borrowed
        // inputs. The descriptor and its invocation both outlive the call.
        let status = unsafe { invoke(&mut call) };
        invocation.machine.native.external_states.in_callback = false;
        match invocation.failure {
            Some(ExecutionError::Trap(message)) => Err(message),
            Some(ExecutionError::Thrown(value)) => {
                Err(format!("native callback threw: {}", value.display()))
            }
            None => unsafe { native::exact::finish::<true>(binding, call, status) },
        }
    }
}
