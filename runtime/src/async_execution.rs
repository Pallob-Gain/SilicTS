// uVM shared resumable execution services. Project license not selected.
#[cfg(feature = "profiling")]
use crate::profiling::awaits::{Outcome as AwaitOutcome, Phase as AwaitPhase, Sample as AwaitSample, Stamp as AwaitStamp};

#[cfg(feature = "profiling")]
impl Machine<'_> {
    #[inline]
    pub(super) fn profile_await_start(&self) -> Option<AwaitSample> {
        // No timestamps on the steady scalar loop. A direct timer drops
        // its logical caller during admission, so classify it on entry.
        let initial = self.resume == 0 && self.base_depth != 0;
        (initial || self.native.asynchronous.await_profile.initial.awaiting_parent())
            .then(|| AwaitSample {
                site: (self.function_id, self.failure_pc()),
                timer: initial && self.turn_jobs != 0,
                private: (initial && self.turn_jobs == 0 && self.completion.as_ref()
                    .is_some_and(|p| self.native.asynchronous.calling_private(p)))
                    .then(|| (self.registers.is_child(), self.registers.len(), self.registers.profile_capacity())),
                start: AwaitStamp::start(),
            })
    }

    pub(super) fn profile_await_end(&mut self, sample: AwaitSample, mode: usize, status: i32) {
        let scheduler = &mut self.native.asynchronous;
        scheduler.await_profile.initial.finish(sample, mode, status, scheduler.tasks.back());
    }

    pub(super) fn profile_resume_entry(&mut self, function: usize, pc: usize) {
        if pc != 0 {
            self.native.asynchronous.await_profile.initial.entered(function, pc);
        }
    }
}

/// The text bytes that a frame holds. Nearly every register holds a scalar or
/// nothing. `continue` passes over it with one test of the tag, while adding
/// zero took more steps than the test.
#[inline]
pub(super) fn frame_text(slots: &[Option<Value>]) -> usize {
    let mut bytes = 0;
    for slot in slots {
        match slot {
            None | Some(Value::Number(_) | Value::Bool(_) | Value::Null | Value::Undefined | Value::Primitive(..)) => continue,
            Some(Value::String(text)) => bytes += text.byte_len(),
            Some(value) => bytes += owned_text(value),
        }
    }
    debug_assert_eq!(bytes, slots.iter().flatten().map(Value::string_bytes).sum::<usize>());
    bytes
}

// Out of line, or the compiler makes one jump table of both tests.
#[inline(never)]
#[cfg_attr(all(target_os = "espidf", feature = "async-hot-path"), link_section = ".uvm_async_hot.text")]
fn owned_text(value: &Value) -> usize { value.string_bytes() }

// Keep arguments in the caller's register window or the event's stack slice.
// Window indices, never borrows into a running frame, survive a call. Spread
// and rest still own their materialized arguments and can transfer each root.
enum CallbackArgs<'a> {
    Window(std::ops::Range<usize>),
    Event(&'a mut [Value]),
    Owned(Vec<Value>),
}

impl CallbackArgs<'_> {
    fn len(&self) -> usize {
        match self {
            Self::Window(range) => range.len(),
            Self::Event(values) => values.len(),
            Self::Owned(values) => values.len(),
        }
    }

    fn get<'a>(&'a self, slots: &'a [Option<Value>], index: usize) -> Option<&'a Value> {
        match self {
            Self::Window(range) => slots[range.clone()].get(index)?.as_ref(),
            Self::Event(values) => values.get(index),
            Self::Owned(values) => values.get(index),
        }
    }

    fn take(&mut self, slots: &[Option<Value>], index: usize) -> Option<Value> {
        match self {
            Self::Owned(values) => Some(std::mem::replace(values.get_mut(index)?, Value::Undefined)),
            Self::Event(values) => Some(std::mem::replace(values.get_mut(index)?, Value::Undefined)),
            Self::Window(_) => self.get(slots, index).cloned(),
        }
    }
}

// These operands own storage charged by another registry. Holding the
// original reference in the task therefore preserves both the byte charge
// and identity. Real promises must still follow the adoption/wait protocol.
#[inline]
fn await_reference(value: &Value) -> bool {
    match value {
        Value::Object(_) | Value::Array(_) | Value::ArrayBuffer(_) | Value::ByteView(_) => true,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
        Value::Map(_) | Value::Set(_) | Value::Iterator(_) => true,
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        Value::Heap(_) => true,
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::List(_) => true,
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::PrimitiveList(_) => true,
        _ => false,
    }
}

impl Machine<'_> {
    /// Guarded data-only canonical property call. All declining paths retain
    /// the original callee, including its exact quota/depth/failure locations.
    pub(super) fn try_property_call(
        &mut self,
        function: usize,
        destination: usize,
        window: usize,
    ) -> i32 {
        self.property_call(function, destination, window, None)
    }

    pub(super) fn try_property_scalar(
        &mut self,
        function: usize,
        destination: usize,
        window: usize,
        tag: u32,
        out: &mut u64,
    ) -> i32 {
        self.property_call(function, destination, window, Some((tag, out)))
    }

    fn property_call(
        &mut self,
        function: usize,
        destination: usize,
        window: usize,
        scalar_output: Option<(u32, &mut u64)>,
    ) -> i32 {
        const DECLINED: i32 = 4;
        if !self.fast_enabled() || self.call_depth() as usize >= MAX_CALL_DEPTH {
            return DECLINED;
        }
        let Some(kernel) = self
            .compiled
            .and_then(|program| program.property_kernel(function))
        else {
            return DECLINED;
        };
        if scalar_output.is_some() && kernel.operation != 1 {
            return DECLINED;
        }
        let Some(range) = arguments(window, self.registers.len()) else {
            return DECLINED;
        };
        if range.len() != if kernel.operation == 1 { 2 } else { 3 }
            || destination >= self.registers.len()
        {
            return DECLINED;
        }
        let first = range.start;
        let Some(Value::Object(object)) = self.registers[first].as_ref() else {
            return DECLINED;
        };
        let object = object.clone();
        let Some(Value::String(key)) = self.registers[first + 1].as_ref() else {
            return DECLINED;
        };
        if key.len() > MAX_STRING_BYTES {
            return DECLINED;
        }
        fn scalar(value: &Value) -> bool {
            matches!(
                value,
                Value::Undefined
                    | Value::Null
                    | Value::Bool(_)
                    | Value::Number(_)
                    | Value::Primitive(..)
            )
        }
        let next = if kernel.operation == 2 {
            let Some(value) = self.registers[first + 2]
                .as_ref()
                .filter(|value| scalar(value))
            else {
                return DECLINED;
            };
            Some(value.clone())
        } else {
            None
        };
        // Keep the original caller roots plus all temporary helper key copies.
        // A near-limit invocation takes the original path rather than rejecting
        // from a conservative peak or changing the location of a fatal trap.
        let peak = (*self.live_strings)
            .saturating_add(self.invocation.register_strings)
            .saturating_add(self.suspended_strings)
            .saturating_add(key.len().saturating_mul(kernel.key_copies as usize));
        let retained = self
            .native
            .retained_storage_bound(&mut self.retained_storage);
        if peak.saturating_add(retained) > MAX_STRING_STORAGE_BYTES {
            return DECLINED;
        }
        let Ok(borrowed) = object.try_borrow() else {
            return DECLINED;
        };
        // Packed fields are checked against their actual stored kind. The
        // scalar bridge reads raw bits directly and keeps them native until the
        // caller's next effect boundary; no tagged numeric Value is created.
        let packed = borrowed.properties.has_fixed_layout();
        let slot = self.native.values.cached_property_slot(&borrowed, key,
            self.function_id as u32, self.failure_pc() as u32);
        let Some(slot) = slot else { return DECLINED; };
        let mut packed_store = None;
        let (result, scalar_bits) = if packed && scalar_output.is_some() {
            let expected = scalar_output.as_ref().unwrap().0;
            let Ok(expected) = u8::try_from(expected) else { return DECLINED; };
            let Some(bits) = borrowed.properties.native_scalar_at(slot, expected) else { return DECLINED; };
            (Value::Undefined, bits)
        } else if packed && next.is_some() {
            let result = next.as_ref().unwrap().clone();
            let (kind, bits) = match &result {
                Value::Number(value) => (11, value.to_bits()),
                Value::Bool(value) => (12, u64::from(*value)),
                Value::Primitive(k, bits) => (*k, bits.0),
                _ => return DECLINED,
            };
            if !borrowed.properties.scalar_kind_at(slot, kind) { return DECLINED; }
            packed_store = Some((kind, bits));
            (result, 0)
        } else {
            let property = borrowed.properties.get(slot).unwrap();
            let value = property.value.as_ref();
            if !scalar(value) { return DECLINED; }
            let result = next.as_ref().unwrap_or(value).clone();
            let scalar_bits = if let Some((expected, _)) = scalar_output.as_ref() {
                match &result {
                    Value::Number(value) if *expected == 11 => value.to_bits(),
                    Value::Bool(value) if *expected == 12 => u64::from(*value),
                    Value::Primitive(k, bits) if *expected == u32::from(*k) => bits.0,
                    _ => return DECLINED,
                }
            } else { 0 };
            (result, scalar_bits)
        };
        drop(borrowed);
        #[cfg(feature = "profiling")]
        let profile_started = std::time::Instant::now();
        // The normal helper's ordinary-value instructions are GC boundaries.
        // This must precede the write and cannot run while an object is borrowed.
        if self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
        }
        #[cfg(feature = "threading")]
        if self.native.threading.fatal().is_some() {
            return DECLINED;
        }
        if self.native.system.control.failure().is_some() {
            return DECLINED;
        }
        // Completion queues may grow concurrently even though scalar stores do
        // not grow the owner heap. Recheck their fresh bytes before committing.
        let retained = self
            .native
            .retained_storage_bound(&mut self.retained_storage);
        if peak.saturating_add(retained) > MAX_STRING_STORAGE_BYTES {
            return DECLINED;
        }
        if let Some((kind, bits)) = packed_store {
            // No application code ran after the guard. GC can clear only
            // unreachable objects, while this owner reference keeps ours live.
            let stored = object.borrow_mut().properties.set_native_scalar_at(slot, kind, bits);
            debug_assert!(stored);
        } else if let Some(next) = next {
            object.borrow_mut().properties.set_value(slot, next);
        }
        self.metrics.charge(u64::from(kernel.instructions));
        self.set_failure(function, kernel.return_pc as usize);
        #[cfg(feature = "profiling")]
        self.native
            .profiler
            .scalar(function, self.call_depth() as usize + 1, profile_started);
        #[cfg(feature = "threading")]
        if let Some(error) = self.native.threading.fatal() {
            return self.trap(error);
        }
        if let Some(error) = self.native.system.control.failure() {
            return self.trap(error);
        }
        // Scalar results are represented by the caller's native dirty slot.
        // Release the old managed destination now so quotas/root lifetimes
        // match assigning a zero-storage scalar, even near the storage limit.
        let managed_result = if scalar_output.is_some() { Value::Undefined } else { result };
        match self.assign(destination, managed_result) {
            Ok(()) => {
                if let Some((_, out)) = scalar_output {
                    *out = scalar_bits;
                }
                self.reclaim_position();
                OK
            }
            Err(error) => self.trap(error),
        }
    }

    pub(super) fn enter_strict(&mut self, next_pc: usize) -> i32 {
        if next_pc >= self.functions[self.function_id].instruction_count {
            return self.trap(crate::typed::panic::BAD_CONTINUATION);
        }
        self.repeat_admitted = false;
        self.resume = next_pc;
        OK
    }

    /// Scalar callbacks never allocate a managed callee frame. The adapter only
    /// sees copied scalars; unsuccessful guards leave the ordinary call intact.
    #[cfg(test)]
    fn try_scalar_call(
        &mut self,
        function: usize,
        values: &[Value],
    ) -> Option<std::result::Result<Value, ExecutionError>> {
        self.try_scalar_inputs(function, &[], &CallbackArgs::Owned(values.to_vec()))
    }

    fn try_scalar_inputs(
        &mut self,
        function: usize,
        captures: &[Value],
        values: &CallbackArgs<'_>,
    ) -> Option<std::result::Result<Value, ExecutionError>> {
        self.try_raw_scalar_inputs(function, captures, values).map(|result| {
            result.map(|value| async_state::restore_scalar(value.tag as u8, value.bits))
        })
    }

    // Async calls can publish the verified adapter output directly to their
    // Promise or private waiter. Only synchronous callers need a Value.
    fn try_raw_scalar_inputs(
        &mut self,
        function: usize,
        captures: &[Value],
        values: &CallbackArgs<'_>,
    ) -> Option<std::result::Result<aot::RawScalar, ExecutionError>> {
        if !self.fast_enabled() {
            return None;
        }
        let kernel = self.compiled?.scalar_kernels.get(function)?;
        if captures.len() + values.len() < kernel.parameters.len() {
            return None;
        }
        // The closure owner remains live for this call. Each capture is
        // copied once to the adapter input, before ordinary arguments.
        let raw = |i, tag| {
            let value = if i < captures.len() {
                &captures[i]
            } else {
                values.get(&self.registers, i - captures.len())?
            };
            Self::scalar_argument(value, tag)
        };
        // Use the declared arity. Callers can supply extra values, such as
        // the array index for a callback that only consumes the element.
        match kernel.parameters {
            [] => self.invoke_raw_scalar_kernel(function, kernel, &[]),
            &[tag] => {
                let arguments = [raw(0, tag)?];
                self.invoke_raw_scalar_kernel(function, kernel, &arguments)
            }
            &[left, right] => {
                let arguments = [raw(0, left)?, raw(1, right)?];
                self.invoke_raw_scalar_kernel(function, kernel, &arguments)
            }
            &[first, second, third] => {
                let arguments = [raw(0, first)?, raw(1, second)?, raw(2, third)?];
                self.invoke_raw_scalar_kernel(function, kernel, &arguments)
            }
            _ => self.try_large_scalar_call(function, kernel, captures, values),
        }
    }

    #[inline]
    fn scalar_argument(value: &Value, tag: u32) -> Option<aot::RawScalar> {
        Some(aot::RawScalar {
            bits: aot::scalar_bits(value, tag)?,
            tag,
            reserved: 0,
        })
    }

    // Keep the maximum-size scratch array out of small callbacks even with LTO.
    #[inline(never)]
    fn try_large_scalar_call(
        &mut self,
        function: usize,
        kernel: &aot::ScalarKernel,
        captures: &[Value],
        values: &CallbackArgs<'_>,
    ) -> Option<std::result::Result<aot::RawScalar, ExecutionError>> {
        let mut arguments = [aot::RawScalar::default(); MAX_CALL_ARGUMENTS];
        let required = arguments.get_mut(..kernel.parameters.len())?;
        for (index, (argument, &tag)) in required.iter_mut().zip(kernel.parameters).enumerate() {
            let value = if index < captures.len() {
                &captures[index]
            } else {
                values.get(&self.registers, index - captures.len())?
            };
            *argument = Self::scalar_argument(value, tag)?;
        }
        self.invoke_raw_scalar_kernel(function, kernel, required)
    }

    fn invoke_raw_scalar_kernel(
        &mut self,
        function: usize,
        kernel: &aot::ScalarKernel,
        arguments: &[aot::RawScalar],
    ) -> Option<std::result::Result<aot::RawScalar, ExecutionError>> {
        debug_assert_eq!(arguments.len(), kernel.parameters.len());
        if (self.call_depth() as usize).saturating_add(kernel.depth as usize) > MAX_CALL_DEPTH {
            // A nested original call owns the actual failure PC. Decline the
            // whole pure prefix before work instead of trapping too early.
            return None;
        }
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let mut retained = self
            .native
            .retained_storage_bound(&mut self.retained_storage);
        if active + retained > MAX_STRING_STORAGE_BYTES {
            // Dead references can make the cached upper bound stale. Refresh
            // before rejecting, just as register assignment already does.
            retained = self
                .native
                .refresh_retained_storage_bound(&mut self.retained_storage);
        }
        if active + retained > MAX_STRING_STORAGE_BYTES {
            self.set_failure(function, 0);
            return Some(Err("live string storage exceeds 4 MiB".into()));
        }
        let failure = |machine: &mut Self| {
            #[cfg(feature = "threading")]
            if let Some(error) = machine.native.threading.fatal() {
                return Some(error);
            }
            machine.native.system.control.failure().map(str::to_owned)
        };
        if let Some(error) = failure(self) {
            self.set_failure(function, 0);
            return Some(Err(error.into()));
        }
        let mut result = aot::RawScalar::default();
        #[cfg(feature = "profiling")]
        let profile_started = std::time::Instant::now();
        // SAFETY: attachment validated the versioned table. The compiler proved
        // a bounded nontrapping scalar prefix; matching inputs are copied above.
        let status = unsafe { (kernel.invoke)(arguments.as_ptr(), &mut result) };
        if status == aot::SCALAR_DECLINED {
            return None;
        }
        #[cfg(feature = "profiling")]
        {
            let depth = self.call_depth() as usize + 1;
            self.native
                .profiler
                .scalar(function, depth, profile_started);
        }
        // Untaken branches and their nested calls cost nothing. Version 2
        // continues to use its compile-time charge and a zero reserved word.
        let (charge, valid) = if kernel.version & !aot::SCALAR_ASYNC == aot::SCALAR_COUNTED_KERNEL_VERSION {
            let valid = (1..=kernel.instructions).contains(&result.reserved);
            (if valid { result.reserved } else { 0 }, valid)
        } else {
            (kernel.instructions, result.reserved == 0)
        };
        self.metrics.charge(u64::from(charge));
        // Without a kernel this callback runs on a child Machine, which leaves
        // the caller's position untouched; a completed kernel restores it too.
        let caller = self.invocation.position;
        self.set_failure(function, kernel.return_pc as usize);
        if let Some(error) = failure(self) {
            return Some(Err(error.into()));
        }
        if status != OK || result.tag != kernel.result || !valid {
            return Some(Err(crate::typed::panic::BAD_KERNEL_RESULT.into()));
        }
        let value = match result.tag {
            1..=10 => primitives::Primitive::new(result.tag as u8, result.bits)
                .map(|_| result)
                .map_err(Into::into),
            11 => Ok(result),
            12 if result.bits <= 1 => Ok(result),
            _ => Err(crate::typed::panic::BAD_KERNEL_RESULT.into()),
        };
        if value.is_ok() {
            self.invocation.position = caller;
        }
        Some(value)
    }
    pub(super) fn resume_pc(&self) -> usize {
        self.resume
    }
    fn run_current(&mut self) -> i32 {
        if self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
        }
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let mut retained = self
            .native
            .retained_storage_bound(&mut self.retained_storage);
        if active + retained > MAX_STRING_STORAGE_BYTES {
            // A synchronous caller may transfer a conservative bound. Released
            // roots can make it too high, so refresh before rejecting the frame.
            retained = self
                .native
                .refresh_retained_storage_bound(&mut self.retained_storage);
        }
        if active + retained > MAX_STRING_STORAGE_BYTES {
            return self.trap("live string storage exceeds 4 MiB");
        }
        #[cfg(feature = "profiling")]
        let profile_mark = {
            let depth = self.call_depth() as usize;
            self.native
                .profiler
                .enter(self.function_id, self.resume != 0, depth)
        };
        let status = if let Some(compiled) = self.compiled {
            let function = compiled.functions[self.function_id];
            let context = (self as *mut Machine<'_>).cast::<Context>();
            unsafe { function(context) }
        } else {
            self.interpret()
        };
        #[cfg(feature = "profiling")]
        self.native.profiler.leave_to(profile_mark);
        status
    }
    fn call_values(
        &mut self,
        function: usize,
        values: Vec<Value>,
        force_async: bool,
    ) -> std::result::Result<Value, ExecutionError> {
        self.call_inputs(function, &[], None, CallbackArgs::Owned(values), force_async, 0)
    }

    fn fill_call_registers(
        target: &Function, caller: &[Option<Value>], registers: &mut [Option<Value>],
        captures: &[Value], receiver: Option<Value>, values: &mut CallbackArgs<'_>,
    ) -> usize {
        // The closure stays rooted through execution. Fill the callee once,
        // keeping unused owned extras alive until the original return point.
        let inputs = &mut registers[..target.arity];
        let prefix = captures.len() + usize::from(receiver.is_some());
        for (slot, value) in inputs.iter_mut().zip(captures.iter().cloned().chain(receiver)) {
            *slot = Some(value);
        }
        for (i, slot) in inputs.iter_mut().skip(prefix).enumerate() {
            *slot = Some(values.take(caller, i).unwrap_or(Value::Undefined));
        }
        inputs.iter().flatten().map(Value::string_bytes).sum()
    }

    fn call_inputs(
        &mut self,
        function: usize,
        captures: &[Value],
        receiver: Option<Value>,
        mut values: CallbackArgs<'_>,
        force_async: bool,
        flags: usize,
    ) -> std::result::Result<Value, ExecutionError> {
        if self.base_depth + self.suspended.len() + 1 >= MAX_CALL_DEPTH {
            return Err(crate::typed::panic::CALL_DEPTH.into());
        }
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        if self.functions[function].is_generator {
            let args = match values {
                CallbackArgs::Window(range) if captures.is_empty() && receiver.is_none() =>
                    GeneratorArguments::Window(range),
                CallbackArgs::Owned(values) if captures.is_empty() && receiver.is_none() =>
                    GeneratorArguments::Owned(values),
                _ => {
                    let mut all = Vec::with_capacity(captures.len() + usize::from(receiver.is_some()) + values.len());
                    all.extend(captures.iter().cloned());
                    all.extend(receiver);
                    all.extend((0..values.len()).filter_map(|i| values.take(&self.registers, i)));
                    GeneratorArguments::Owned(all)
                }
            };
            return self.generator_create(function, args);
        }
        if !force_async && !self.functions[function].is_async && receiver.is_none() {
            if let Some(result) = self.try_scalar_inputs(function, captures, &values) {
                return result;
            }
        }
        let target = &self.functions[function];
        let asynchronous = force_async || target.is_async;
        // A pending completion holds no direct payload. Registering it
        // may prune older roots but cannot raise the owner storage bound.
        // As for a synchronous call, charge every argument in the child
        // frame and propagate its mutation guards. Rest packing is separate.
        let inherit_bound = target.rest_index.is_none();
        if !inherit_bound {
            self.retained_storage = None;
        }
        // Only fixed, verified call/await pairs may share a completion.
        // An initial call without a turn, an observable Promise or a
        // second pending pair must remain independent.
        let joined = flags & aot::PRIVATE_ASYNC_CALL != 0 && asynchronous && self.turn_jobs != 0
            && self.compiled.is_some() && self.budget == 0 && self.suspended.is_empty()
            && self.completion.as_ref().is_some_and(|parent| self.native.asynchronous.start_private(parent));
        let completion = if joined {
            self.completion.clone()
        } else if asynchronous {
            Some(self.native.asynchronous.promise()?)
        } else {
            None
        };
        // Reserve the observable identity and quota first. The build host
        // admits only non-suspending, non-throwing scalar bodies here. Extra
        // arguments could carry a managed charge, so require exact arity.
        if target.is_async && receiver.is_none() && captures.len() + values.len() == target.arity {
            if let Some(result) = self.try_raw_scalar_inputs(function, captures, &values) {
                let result = result?;
                if joined {
                    self.native.asynchronous.finish_immediate_bits(result.tag as u8, result.bits);
                    return Ok(Value::Undefined);
                }
                let promise = completion.ok_or(crate::typed::panic::BAD_ASYNC_COMPLETION)?;
                async_state::settle_scalar(&promise, result);
                return Ok(Value::Promise(promise));
            }
        }
        // An admitted scalar kernel above cannot charge its completion.
        // Otherwise move the bound only after its (possibly declining)
        // quota check. A suspension returns the bound after publishing its task.
        let retained_storage = self.retained_storage.take();
        // Keep the caller roots in the hidden prefix. Async callees can
        // finish here or detach their suffix on a real suspension. A failed
        // contiguous reserve consumes no inputs, so a separate allocation
        // still works on a fragmented heap. Avoid reserving large known
        // suspension frames twice. Empty masks are only a placement hint.
        // A resumed owner can repeatedly invoke a producer that only
        // sometimes suspends. Let the caller reuse one small suffix in
        // that case, without raising the cap recursively for child calls.
        // A joined child can finish in this turn at any width. Its caller is
        // an owner activation, so let its arena grow up to the recycled size.
        let shared_limit = if self.turn_jobs != 0 && self.resume != 0 && self.base_depth == 0 { 32 } else { 16 };
        let separate = asynchronous && target.registers > shared_limit
            && !self.registers.fits_child(target.registers)
            && !(joined && self.registers.keeps_child(target.registers)) && match target.fixed {
            Some(fixed) => !fixed.suspensions.is_empty(),
            #[cfg(not(target_os = "espidf"))]
            None => !target.suspension_masks.is_empty(),
            #[cfg(target_os = "espidf")]
            None => true,
        };
        let shared = if separate || self.registers.is_empty() {
            None
        } else {
            self.registers.enter_callback(target.registers).ok()
        };
        let (registers, strings, caller) = if let Some((caller, source, frame)) = shared {
            let strings = Self::fill_call_registers(target, source, frame, captures, receiver, &mut values);
            (self.take_registers(), strings, Some(caller))
        } else {
            let mut slots = Vec::new();
            if slots.try_reserve_exact(target.registers).is_err() {
                // Neither allocation consumed arguments or installed a frame.
                self.retained_storage = retained_storage;
                if joined {
                    self.native.asynchronous.abandon_private_entry();
                } else if let Some(promise) = completion {
                    self.native.asynchronous.reject_reservation(&promise);
                    return Ok(Value::Promise(promise));
                }
                return Err("call frame allocation failed".into());
            }
            slots.resize_with(target.registers, || None);
            let strings = Self::fill_call_registers(
                target, &self.registers, &mut slots, captures, receiver, &mut values,
            );
            (Registers::from(slots), strings, None)
        };
        if joined {
            // The next instruction awaits this call. Offer the child the turn.
            let frame = if caller.is_none() { Some(self.take_registers()) } else { None };
            let (function, pc) = (self.function_id, self.failure_pc());
            self.native.asynchronous.offer_turn(function, pc + 1, self.turn_jobs, frame);
        }
        self.native.asynchronous.depth += 1;
        let mut child = Machine {
            assets: self.assets,
            functions: self.functions,
            imports: self.imports,
            constants: self.constants,
            states: self.states,
            changed: self.changed,
            budget: self.budget,
            metrics: self.metrics,
            live_strings: self.live_strings,
            native: self.native,
            function_id: function,
            registers,
            retained_storage,
            suspended: Vec::new(),
            suspended_strings: self.suspended_strings + self.invocation.register_strings,
            // Child reads only set bits. Reuse the caller's accumulated
            // mask and restore it on every return, including throw and trap.
            dependencies: std::mem::take(&mut self.dependencies),
            returned: None,
            error: None,
            invocation: aot::Invocation::new(function, 0, strings),
            resume: 0,
            turn_jobs: 0,
            repeat_admitted: false,
            base_depth: self.base_depth + self.suspended.len() + 1,
            compiled: self.compiled,
            completion,
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            generator: None,
        };
        child.publish_invocation();
        let status = child.run_current();
        // Suspension has already handed the scheduler its own root. Return
        // the child's original root instead of cloning one for this scope.
        let completion = child.completion.take();
        let value = child.returned.take().unwrap_or(Value::Null);
        let error = child.error.take();
        self.dependencies = std::mem::take(&mut child.dependencies);
        let failed_function = child.failure_function();
        let failed_pc = child.failure_pc();
        let retained_storage = child.retained_storage;
        let (turn_jobs, frame_strings) = (child.turn_jobs, child.suspended_strings);
        // End the child machine's owner borrows before restoring the
        // caller, including on throw and trap.
        let loan = caller.map(|caller| {
            let mut registers = child.take_registers();
            registers.leave(caller);
            registers
        });
        drop(child);
        if let Some(registers) = loan {
            self.set_registers(registers);
        }
        if joined {
            let (taken, frame) = self.native.asynchronous.return_turn();
            if let Some(registers) = frame {
                self.set_registers(registers);
            }
            if taken {
                // Resume in the job that the child left. Its first await
                // already parked this frame and left any timer root.
                self.turn_jobs = turn_jobs;
                self.base_depth = 0;
                self.invocation.register_strings = frame_strings;
                #[cfg(feature = "threading")]
                { self.native.asynchronous.awaited_early = status != TRAP; }
                // In queue order this frame had executed its await before
                // the child could fail.
                if status == TRAP { self.account(1); }
            }
        }
        if inherit_bound && (!asynchronous || status == SUSPENDED) {
            // Dropping the child frame can only release roots, leaving an upper
            // bound valid. A callee allocation/GC may instead return None; carry
            // that invalidation back even when it throws or traps.
            self.retained_storage = retained_storage;
        }
        self.native.asynchronous.depth -= 1;
        if status == TRAP {
            self.set_failure(failed_function, failed_pc);
            return Err(error.unwrap_or_else(|| crate::typed::panic::BAD_ASYNC_EXECUTION.into()));
        }
        if let Some(promise) = completion {
            let promise = if joined {
                if status == SUSPENDED {
                    self.native.asynchronous.join_private();
                    // The verified next instruction parks this parent. The
                    // placeholder is dead there and cannot escape.
                    return Ok(Value::Undefined);
                }
                if status == OK && self.native.asynchronous.finish_immediate(&value) {
                    if inherit_bound { self.retained_storage = retained_storage; }
                    return Ok(Value::Undefined);
                }
                self.native.asynchronous.materialize_private(false)
            } else { promise };
            if status == OK {
                // Preserve only uncharged direct fulfillments. Registered
                // objects already belong to the child owner bound. Adoption,
                // rejection and charged results require a fresh bound.
                if inherit_bound && !matches!(value, Value::Promise(_)) && value.string_bytes() == 0 {
                    self.retained_storage = retained_storage;
                }
                async_state::settle(&promise, value, false)
            } else if status == THROWN {
                if let Some(ExecutionError::Thrown(value)) = error {
                    async_state::settle(&promise, value, true)
                } else {
                    return Err(crate::typed::panic::MISSING_ASYNC_THROW.into());
                }
            } else if status != SUSPENDED {
                return Err(crate::typed::panic::BAD_ASYNC_STATUS.into());
            }
            Ok(Value::Promise(promise))
        } else if status == OK {
            Ok(value)
        } else {
            Err(error.unwrap_or_else(|| "synchronous function attempted to suspend".into()))
        }
    }
    fn invoke_values(
        &mut self,
        callable: Value,
        values: Vec<Value>,
    ) -> std::result::Result<Value, ExecutionError> {
        self.invoke_inputs(callable, Value::Undefined, CallbackArgs::Owned(values))
    }
    fn invoke_inputs(
        &mut self,
        callable: Value,
        receiver: Value,
        mut values: CallbackArgs<'_>,
    ) -> std::result::Result<Value, ExecutionError> {
        let Value::Callable(callable) = callable else {
            return Err("value is not callable".into());
        };
        match &*callable {
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            async_state::Callable::GeneratorMethod(kind) => self.generator_resume(receiver, *kind, values.take(&self.registers, 0).unwrap_or(Value::Undefined)),
            #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
            async_state::Callable::IteratorMethod(kind) => self.iterator_method(*kind, receiver),
            async_state::Callable::Resolver { promise, reject } => {
                self.retained_storage = None;
                async_state::settle(
                    promise,
                    values.take(&self.registers, 0).unwrap_or(Value::Undefined),
                    *reject,
                );
                Ok(Value::Undefined)
            }
            async_state::Callable::Function { .. } | async_state::Callable::Scalar { .. }
            | async_state::Callable::Cells { .. } => {
                let mut slot = [const { Value::Undefined }; 2];
                let (function, captures) = callable.function(&mut slot).unwrap();
                let target = &self.functions[*function];
                if values.len() + captures.len() + usize::from(target.receives_this)
                    > MAX_CALL_ARGUMENTS
                {
                    return Err("call arguments and captures exceed 32".into());
                }
                let receiver = target.receives_this.then_some(receiver);
                let Some(rest) = target.rest_index else {
                    return self.call_inputs(*function, captures, receiver, values, false, 0);
                };
                self.retained_storage = None;
                let mut all = Vec::with_capacity(target.arity);
                all.extend(captures.iter().cloned());
                all.extend(receiver);
                let fixed = rest - all.len();
                all.extend((0..fixed).map(|i| values.take(&self.registers, i).unwrap_or(Value::Undefined)));
                let tail: Vec<&Value> = (fixed..values.len())
                    .filter_map(|i| values.get(&self.registers, i))
                    .collect();
                let other = *self.live_strings
                    + self.invocation.register_strings
                    + self.suspended_strings
                    + self.native.non_value_storage_bytes();
                all.push(self.native.values.operation(5, &tail, other)?);
                self.call_values(*function, all, false)
            }
        }
    }
    // Event receivers are always undefined. Initialize each input slot once
    // and account charged aliases as they are installed. Extra arguments stay
    // rooted in the event slice until the original return point.
    fn fill_job_slots(
        target: &Function, root: &async_state::Callable, receiver: bool, args: &mut [Value],
        slots: &mut Vec<Option<Value>>,
    ) -> usize {
        debug_assert!(slots.is_empty());
        use async_state::Callable;
        debug_assert!(root.signature().unwrap().1 + usize::from(receiver) <= target.arity);
        slots.reserve_exact(target.registers);
        let mut strings = 0;
        // Transfer inline inputs directly to their final frame. In particular,
        // avoid retaining each mutable cell in both a temporary and the frame.
        match root {
            Callable::Cells { first, second, .. } => {
                slots.push(Some(Value::Cell(first.clone())));
                if let Some(cell) = second {
                    slots.push(Some(Value::Cell(cell.clone())));
                }
            }
            Callable::Scalar { kind, bits, .. } => {
                slots.resize_with(1 + usize::from(*kind >= 16), || None);
                Callable::unpack_captures(*kind, *bits, slots,
                    |tag, word| Some(async_state::restore_scalar(tag, word)));
            }
            Callable::Function { captures, .. } => for capture in captures {
                let value = immediate_callback_input(capture).unwrap_or_else(|| {
                    strings += capture.string_bytes();
                    capture.clone()
                });
                slots.push(Some(value));
            },
            _ => unreachable!(),
        }
        if receiver {
            slots.push(Some(Value::Undefined));
        }
        for arg in args.iter_mut().take(target.arity - slots.len()) {
            strings += arg.string_bytes();
            slots.push(Some(std::mem::replace(arg, Value::Undefined)));
        }
        slots.resize_with(target.arity, || Some(Value::Undefined));
        slots.resize_with(target.registers, || None);
        strings
    }

    // Poll creates a fresh machine with no register owner for a timer,
    // frame or Promise reaction. Compiled callbacks can use that frame.
    // A suspended reaction transfers its live slots to the scheduler.
    // Keep the logical outer frame for depth and profiling.
    // The callable itself stays rooted through the last application effect.
    fn invoke_job(
        &mut self, callable: Value, args: &mut [Value], spare: &mut Vec<Option<Value>>,
    ) -> std::result::Result<Value, ExecutionError> {
        self.dispatch_job(callable, args, spare, true)
    }

    // Promise reactions already tried the raw adapter against the waiting
    // settlement. A miss there cannot succeed by decoding the same values.
    fn dispatch_job(
        &mut self, callable: Value, args: &mut [Value], spare: &mut Vec<Option<Value>>,
        probe_scalar: bool,
    ) -> std::result::Result<Value, ExecutionError> {
        debug_assert!(self.registers.is_empty() && self.suspended.is_empty()
            && self.base_depth == 0 && self.completion.is_none());
        if let Value::Callable(root) = &callable {
            if let Some((function, count)) = root.signature() {
                let target = &self.functions[function];
                if self.compiled.is_some() && self.budget == 0
                    && !target.is_generator && target.rest_index.is_none()
                {
                    if args.len() + count + usize::from(target.receives_this) > MAX_CALL_ARGUMENTS
                    {
                        return Err("call arguments and captures exceed 32".into());
                    }
                    let receiver = target.receives_this;
                    // An async reaction returns a promise even when its first
                    // instruction throws. Allocate before executing anything.
                    let completion = if target.is_async {
                        self.retained_storage = None;
                        Some(self.native.asynchronous.promise()?)
                    } else {
                        None
                    };
                    if probe_scalar && !receiver && (!target.is_async || count + args.len() == target.arity)
                        && !matches!(&**root, async_state::Callable::Cells { .. })
                    {
                        let mut slot = [const { Value::Undefined }; 2];
                        let (_, captures) = root.function(&mut slot).unwrap();
                        if let Some(result) = self.try_raw_scalar_inputs(function, captures, &CallbackArgs::Event(args)) {
                            let result = result?;
                            if let Some(promise) = completion {
                                async_state::settle_scalar(&promise, result);
                                return Ok(Value::Promise(promise));
                            }
                            return Ok(async_state::restore_scalar(result.tag as u8, result.bits));
                        }
                    }
                    return self.run_job_frame(function, root, receiver, args, spare, completion);
                }
            }
        }
        self.invoke_inputs(callable, Value::Undefined, CallbackArgs::Event(args))
    }

    // Also handles a declining scalar reaction adapter. It has already
    // reserved an async function's completion and must not reserve a second.
    fn run_job_frame(
        &mut self, function: usize, root: &async_state::Callable, receiver: bool,
        args: &mut [Value], spare: &mut Vec<Option<Value>>,
        completion: Option<Rc<std::cell::RefCell<async_state::Promise>>>,
    ) -> std::result::Result<Value, ExecutionError> {
        self.completion = completion;
        self.invocation.register_strings = Self::fill_job_slots(
            &self.functions[function], root, receiver, args, spare,
        );
        let owner = (self.function_id, self.invocation.position);
        self.set_registers(std::mem::take(spare).into());
        self.base_depth = 1;
        self.turn_jobs = 0;
        self.function_id = function;
        self.set_failure(function, 0);
        self.native.asynchronous.depth += 1;
        let status = self.run_current();
        self.native.asynchronous.depth -= 1;
        self.base_depth = 0;
        let completion = self.completion.take();
        if status == OK || completion.is_some() && matches!(status, THROWN | SUSPENDED) {
            // The scheduler owns the task after a suspension.
            // Leave reaction chaining and adoption to run_reaction.
            (self.function_id, self.invocation.position) = owner;
            let result = self.returned.take().unwrap_or(Value::Null);
            let result = if let Some(promise) = completion {
                match status {
                    OK => async_state::settle(&promise, result, false),
                    THROWN => match self.error.take() {
                        Some(ExecutionError::Thrown(reason)) => async_state::settle(&promise, reason, true),
                        _ => return Err(crate::typed::panic::MISSING_ASYNC_THROW.into()),
                    },
                    _ => debug_assert!(self.registers.is_empty()),
                }
                Value::Promise(promise)
            } else { result };
            self.recycle_job_slots(spare);
            return Ok(result);
        }
        if status != TRAP {
            // The original outer invocation reports uncaught
            // throws at its own entry. Traps keep the callee PC.
            self.set_failure(0, 0);
        }
        self.set_registers(Registers::default());
        self.suspended.clear();
        self.invocation.register_strings = 0;
        Err(self.error.take().unwrap_or_else(||
            "synchronous function attempted to suspend".into()))
    }

    // Only the allocation may cross a job boundary. Nested calls may have
    // grown it, and a real suspension has already detached its live slots.
    fn recycle_job_slots(&mut self, spare: &mut Vec<Option<Value>>) {
        debug_assert_eq!(spare.capacity(), 0);
        let slots = self.take_registers().into_empty();
        if slots.capacity() <= Registers::JOB_SLOT_LIMIT {
            *spare = slots;
        }
        self.invocation.register_strings = 0;
    }

    // The host ignores the result, but the Promise still participates in
    // quotas, adoption and unhandled rejection. Transfer the timer's owner
    // until the first checkpoint, or return it intact for normal invocation.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-timer-jobs")))]
    fn enter_timer_root(
        &mut self, root: Rc<async_state::Callable>, arguments: &mut Option<Value>,
        spare: &mut Vec<Option<Value>>,
    ) -> Result<Option<Rc<async_state::Callable>>> {
        let Some((function, count)) = root.signature() else {
            return Ok(Some(root));
        };
        let target = &self.functions[function];
        if !target.is_async || target.is_generator || target.rest_index.is_some()
            || self.compiled.is_none() || self.budget != 0 || self.turn_jobs == 0
        {
            return Ok(Some(root));
        }
        let receiver = target.receives_this;
        if count + arguments.as_slice().len() + usize::from(receiver) > MAX_CALL_ARGUMENTS {
            return Err("call arguments and captures exceed 32".into());
        }
        let completion = self.native.asynchronous.promise()?;
        let strings = Self::fill_job_slots(target, &root, receiver, arguments.as_mut_slice(), spare);
        debug_assert!(self.native.asynchronous.timer_root.is_none());
        self.native.asynchronous.timer_root = Some(root);
        self.native.asynchronous.depth += 1;
        self.base_depth = 1;
        self.function_id = function;
        self.set_failure(function, 0);
        self.set_registers(std::mem::take(spare).into());
        self.invocation.register_strings = strings;
        self.completion = Some(completion);
        Ok(None)
    }
    // Only a direct owner timer enters with a caller depth. Ordinary calls
    // never inherit turn_jobs. The callback must be gone before the next GC,
    // cancellation check, or application code in a resumed microtask.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-timer-jobs")))]
    fn leave_timer_root(&mut self) {
        debug_assert_eq!(self.base_depth, 1);
        debug_assert!(self.native.asynchronous.timer_root.is_some());
        self.base_depth = 0;
        self.native.asynchronous.depth -= 1;
        self.native.asynchronous.timer_root = None;
    }
    // A proof for an entire scalar frame covers every path between sites.
    // A mixed frame needs the same site or the compiler's exact, checked
    // predecessor with the same release set.
    // Initial calls, timer roots and real suspensions keep the full operation.
    #[inline(always)]
    pub(super) fn await_repeat_fast(&mut self, destination: usize, operand: usize, mode: usize) -> bool {
        let next = self.failure_pc() + 1;
        let same_site = self.resume == next;
        if self.turn_jobs == 0 { return false; }
        if matches!(mode, aot::AWAIT_READY_DISCARD | aot::AWAIT_READY_KEEP_ROOTS
            | aot::AWAIT_READY_SCALAR_FRAME | aot::AWAIT_READY_REPEAT)
        {
            if !same_site && (mode != aot::AWAIT_READY_SCALAR_FRAME || self.resume == 0) {
                return false;
            }
        } else {
            // Keep the two literal loads and the predecessor comparison
            // out of the common ESP32 instruction stream. Both forms still
            // use the same admission, cancellation and accounting checks.
            #[cfg(target_os = "espidf")]
            std::hint::cold_path();
            if mode >> 16 != aot::AWAIT_READY_PAIR >> 16
                || !same_site && (self.resume == 0 || self.resume != mode & 0xffff)
            {
                return false;
            }
        }
        // ready_awaits proves a clean return to this site. Across sites
        // the whole-frame or predecessor proof ensures the path is free
        // of managed allocations, calls and releases. A private wait is
        // none of these either, so one admission covers the rest of the
        // turn. General admission and actual suspension always revoke it.
        let admitted = if cfg!(any(test, all(target_os = "espidf", feature = "fixed-no-native-async",
                not(feature = "threading")))) && self.repeat_admitted
            && mode != aot::AWAIT_READY_REPEAT && self.retained_storage.is_some()
        {
            // Admission proved the task and Promise capacity. A pure backedge
            // cannot enqueue, register, adopt, or move roots. The idle clock
            // must still agree (including saturation), and cancellation
            // remains live at every edge. Only a managed allocation or a
            // growing store can request a collection, and no path between
            // two admitted edges contains one. A due host tick leaves this
            // path and polls the collector again.
            #[cfg(test)]
            if self.native.external_retained_storage_bytes() != 0 { return false; }
            debug_assert!(self.native.gc_quiet());
            debug_assert!(self.await_storage_fits());
            debug_assert!(!self.native.asynchronous.stable_checkpoint()
                || self.native.asynchronous.repeat_ready());
            self.native.asynchronous.stable_checkpoint()
        } else {
            self.admit_repeat()
        };
        if !admitted { return false; }
        // If any check fails the original operation must report the failure
        // at its original position. Nothing above has advanced the scheduler.
        if self.native.async_due.as_ref().map_or(self.native.platform.is_some(), platform::AsyncCheckpointDue::due)
            || self.native.system.control.failure().is_some()
        {
            return false;
        }
        #[cfg(feature = "threading")]
        if !self.native.threading.repeat_unblocked() { return false; }
        // This is the last fallible step. No job can observe the scalar
        // assignment before the infallible accounting updates below.
        if mode == aot::AWAIT_READY_REPEAT && !self.copy_repeat_result(destination, operand & 255) {
            return false;
        }
        self.repeat_admitted = true;
        self.native.asynchronous.consume_stable_repeat();
        #[cfg(feature = "profiling")]
        self.native.asynchronous.await_profile.record(AwaitOutcome::RepeatFast);
        self.turn_jobs -= 1;
        #[cfg(feature = "profiling")]
        self.native.profiler.leave();
        // The invocation already names this function. Do not rewrite
        // either invariant field on a same-site backedge.
        if !same_site { self.resume = next; }
        debug_assert_eq!(self.failure_function(), self.function_id);
        self.invocation.position.pc = next as u32;
        #[cfg(feature = "profiling")]
        {
            let depth = self.call_depth() as usize;
            self.native.profiler.enter(self.function_id, true, depth);
        }
        true
    }

    // Other sites still see a resumed activation, so keep the word nonzero.
    #[inline(always)]
    pub(super) fn leave_await_site(&mut self) {
        if self.resume == self.failure_pc() + 1 { self.resume = usize::MAX; }
    }

    // After its exact predecessor a site is a repeat. The frame has nothing
    // more to release, so one sweep proves the registry for both of them.
    #[inline(always)]
    pub(super) fn follow_await_site(&mut self, prior: usize) {
        if self.resume == prior { self.resume = self.failure_pc() + 1; }
    }

    #[inline]
    fn await_storage_fits(&self) -> bool {
        self.retained_storage.is_some_and(|owner|
            *self.live_strings + self.invocation.register_strings + self.suspended_strings + owner
                + self.native.external_retained_storage_bytes() <= MAX_STRING_STORAGE_BYTES)
    }

    // Keep the first proof and the storage walk off the fixed pure backedge.
    #[cfg_attr(all(target_os = "espidf", feature = "fixed-no-native-async",
        not(feature = "threading")), inline(never))]
    #[cfg_attr(all(target_os = "espidf", feature = "async-hot-path"), link_section = ".uvm_async_hot.admit")]
    fn admit_repeat(&self) -> bool {
        if !self.repeat_admitted && (self.compiled.is_none() || self.budget != 0
            || self.completion.is_none() || self.base_depth != 0 || !self.suspended.is_empty())
            || !self.native.asynchronous.repeat_ready()
        {
            return false;
        }
        self.native.gc_quiet() && self.await_storage_fits()
    }

    // Keep the tagged payload and its drop path out of the discarded
    // result loop. A discarded operand might only exist in a CPU register.
    #[inline(never)]
    fn copy_repeat_result(&mut self, destination: usize, operand: usize) -> bool {
        // Releasing an old owner would invalidate the collector and quota
        // checks. Reject it before reading either slot as a live scalar.
        if !matches!(self.registers.get(destination),
            Some(None | Some(Value::Number(_) | Value::Bool(_) | Value::Primitive(..) | Value::Undefined | Value::Null)))
        {
            return false;
        }
        let value = match self.registers.get(operand) {
            Some(Some(Value::Number(n))) => Value::Number(*n),
            Some(Some(Value::Bool(b))) => Value::Bool(*b),
            Some(Some(Value::Primitive(k, bits))) => Value::Primitive(*k, *bits),
            Some(Some(Value::Undefined)) => Value::Undefined,
            Some(Some(Value::Null)) => Value::Null,
            _ => return false,
        };
        if destination != operand {
            self.registers[destination] = Some(value);
        }
        true
    }

    // Visit only the possible dead owners, in the same ascending drop
    // order as the full mask. Xtensa has a native count-leading-zeros.
    #[inline]
    fn release_await_window(&mut self, first: usize, mut bits: u32) {
        while bits != 0 {
            let offset = bits.leading_zeros();
            let entry = &mut self.registers[first + offset as usize];
            if entry.is_some() { *entry = None; }
            bits ^= (1u32 << 31) >> offset;
        }
    }

    // A window, a list and a site without a release must not miss an owner.
    // The full mask shows every dead slot, whatever the compiler selected.
    fn released_every_owner(&self, pc: usize) -> bool {
        let rows = self.functions[self.function_id].suspensions_from(pc);
        rows.iter().take_while(|row| row.pc as usize == pc).all(|row| {
            (0..32).filter(|bit| row.dead & (1 << bit) != 0).all(|bit| {
                matches!(self.registers[row.first as usize + bit], None | Some(Value::Number(_) | Value::Bool(_)
                    | Value::Primitive(..) | Value::Undefined | Value::Null))
            })
        })
    }

    // The compiler listed the owners among the dead slots when they are few
    // but far apart. The order is the drop order of the full mask.
    #[inline]
    fn release_await_owners(&mut self, pc: usize, mode: usize) {
        let function = &self.functions[self.function_id];
        let list = if mode & aot::AWAIT_READY_OWNERS != 0 {
            let start = mode & 0xffff;
            function.fixed.and_then(|metadata| metadata.owners.get(start..start + (mode >> 16 & 255)))
        } else { None };
        let Some(list) = list else {
            return function.release_at_suspension(pc, &mut self.registers);
        };
        for &slot in list {
            let entry = &mut self.registers[slot as usize];
            if entry.is_some() { *entry = None; }
        }
    }

    // Native entry to opcode 42. One collector test serves the whole
    // operation unless the owner allocates or waits in between.
    #[inline(always)]
    pub(super) fn await_preflight(&mut self, a: usize, b: usize, c: usize) -> i32 {
        if c == aot::AWAIT_PARK {
            return self.await_with_payload(a, b, c);
        }
        let quiet = self.native.gc_quiet();
        if !quiet && self.native.collect_cycles_when_due() {
            self.retained_storage = None;
        }
        self.await_operation(a, b, c, quiet)
    }

    // The caller has polled the collector. `quiet` also proves that the next
    // poll is a no-op while no managed node or pressure request appears.
    #[inline(always)]
    pub(super) fn await_operation(&mut self, a: usize, b: usize, c: usize, quiet: bool) -> i32 {
        // A caller whose child took its turn already passed this check, at
        // the child's first await. Its lock state then was the same.
        #[cfg(feature = "threading")]
        if !std::mem::take(&mut self.native.asynchronous.awaited_early) && self.native.threading.holds_lock() {
            return self.trap(typed::panic::LOCKED_AWAIT);
        }
        // On a decline the native caller spills once, then enters the
        // ordinary await with its original register and full release mask.
        if matches!(c, aot::AWAIT_READY_DISCARD | aot::AWAIT_READY_SCALAR_FRAME | aot::AWAIT_READY_KEEP_ROOTS) {
            self.resume_discard_await(a, b, c, quiet)
        } else {
            self.await_with_payload(a, b, c)
        }
    }

    // A fixed image is mounted without a budget and always runs native code.
    #[inline(always)]
    fn unbudgeted_native(&self) -> bool {
        cfg!(all(target_os = "espidf", feature = "fixed-aot"))
            || self.compiled.is_some() && self.budget == 0
    }

    // Only the poll owner can take this path. Initial application calls must
    // return to their callers first, even for an already fulfilled input.
    // The next job can reuse the current native frame iff nothing precedes it.
    #[inline]
    fn ready_owner(&mut self, operand: Option<(usize, usize)>) -> bool {
        self.repeat_admitted = false;
        if self.turn_jobs == 0 && !self.take_parent_turn(operand)
            || self.completion.is_none() || !self.suspended.is_empty()
            || self.native.asynchronous.tasks_full()
        {
            #[cfg(feature = "profiling")]
            self.native.asynchronous.await_profile.record(if self.turn_jobs == 0 {
                AwaitOutcome::NoTurn
            } else if self.completion.is_none() {
                AwaitOutcome::NoCompletion
            } else if !self.suspended.is_empty() {
                AwaitOutcome::Suspended
            } else {
                AwaitOutcome::Capacity
            });
            return false;
        }
        true
    }

    // A joined child runs before its caller's first job boundary. When its
    // own next job would directly follow the two registrations, run it here.
    // The operand must be one that the ready path accepts, since nothing
    // may decline once the turn has moved. Without an operand it is a
    // verified scalar that only the caller's native code holds.
    #[inline(never)]
    fn take_parent_turn(&mut self, operand: Option<(usize, usize)>) -> bool {
        if !self.native.asynchronous.has_private_call() || !self.unbudgeted_native()
            || !self.suspended.is_empty()
        {
            return false;
        }
        if let Some((slot, mode)) = operand {
            let ready = match self.registers.get(slot) {
                Some(Some(Value::Number(_) | Value::Bool(_) | Value::Primitive(..)
                    | Value::Undefined | Value::Null)) => true,
                Some(Some(Value::Promise(promise))) => promise.borrow().fulfilled_uncharged(),
                Some(Some(root)) => mode != aot::AWAIT_READY_REPEAT && await_reference(root),
                _ => false,
            };
            if !ready { return false; }
        }
        let Some(completion) = self.completion.as_ref() else { return false };
        let Some(jobs) = self.native.asynchronous.take_turn(completion) else { return false };
        self.turn_jobs = jobs;
        // The first job boundary releases the caller's dead roots and any
        // timer callback, after this frame has released its own.
        self.base_depth = 1;
        true
    }

    // Leave everything that precedes the first job of this activation.
    #[inline(never)]
    fn leave_first_turn(&mut self) {
        if self.native.asynchronous.turn_taken() {
            self.suspended_strings = self.native.asynchronous.park_taken_parent(
                self.functions, self.registers.caller_prefix(), self.suspended_strings,
            );
        }
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-timer-jobs")))]
        if self.native.asynchronous.timer_root.is_some() {
            self.leave_timer_root();
        }
        self.base_depth = 0;
    }

    // A verified discarded scalar is never materialized on the ready edge.
    // Keep this first-site path independent of Promise payload extraction,
    // frame detachment and queue construction. The ordinary opcode preflight
    // has already checked collection pressure and lock ownership.
    #[inline(always)]
    fn resume_discard_await(&mut self, destination: usize, packed: usize, mode: usize, quiet: bool) -> i32 {
        if !self.ready_owner(None) { return aot::SCALAR_DECLINED; }
        let pc = self.failure_pc();
        if !self.unbudgeted_native() {
            #[cfg(feature = "profiling")]
            self.native.asynchronous.await_profile.record(AwaitOutcome::Budget);
            return aot::SCALAR_DECLINED;
        }
        let scheduler = &mut self.native.asynchronous;
        if self.resume == pc + 1 {
            return self.continue_repeated_discard(pc);
        }
        let lone = self.completion.as_ref().is_some_and(|p| scheduler.consume_lone_await(p));
        let compact = mode == aot::AWAIT_READY_DISCARD && packed == aot::AWAIT_READY_WINDOW
            && self.invocation.register_strings == 0;
        // A verified keep-roots site has no release at all. It is
        // common immediately after a different site in a timer owner.
        debug_assert!(mode != aot::AWAIT_READY_KEEP_ROOTS || self.released_every_owner(pc));
        let keep = mode == aot::AWAIT_READY_KEEP_ROOTS && self.invocation.register_strings == 0;
        if !lone || !(compact || keep || mode == aot::AWAIT_READY_SCALAR_FRAME) {
            return self.resume_shared_or_masked_discard(pc, destination, packed, mode, lone);
        }
        if compact {
            // Empty or exactly one possible owner. Bit 30 is implicit
            // only with a nonzero scan bound. Drop that slot first, then
            // publish the discarded result, including if both slots alias.
            // No other mask word can contain releases in this encoding.
            #[cfg(feature = "profiling")]
            let start = AwaitStamp::start();
            if destination >> 16 != 0 {
                let slot = &mut self.registers[(destination >> 8) & 255];
                if slot.is_some() { *slot = None; }
            }
            debug_assert!(self.released_every_owner(pc));
            self.registers[destination & 255] = Some(Value::Undefined);
            #[cfg(feature = "profiling")]
            self.native.asynchronous.await_profile.finish(AwaitPhase::Release, start);
        }
        #[cfg(feature = "profiling")]
        self.native.asynchronous.await_profile.record(AwaitOutcome::NewSite);
        self.resume = pc + 1;
        self.advance_await(pc, true, quiet)
    }

    // The inline repeat probe already handles a quiet backedge. If it
    // declined, keep the full scheduler and pressure checks off first entry.
    #[inline(never)]
    fn continue_repeated_discard(&mut self, pc: usize) -> i32 {
        match self.native.asynchronous.consume_repeated_discard() {
            Ok(true) => self.continue_await(pc),
            Ok(false) => aot::SCALAR_DECLINED,
            Err(error) => self.trap(error),
        }
    }

    // An admitted lone owner with a longer release mask has already paid
    // for this job. A shared registry must first prove the ordering itself.
    #[inline(never)]
    fn resume_shared_or_masked_discard(
        &mut self, pc: usize, destination: usize, packed: usize, mode: usize, consumed: bool,
    ) -> i32 {
        let scheduler = &mut self.native.asynchronous;
        if !consumed {
            // A shared registry still needs a complete sweep to prove
            // that subsequent scalar operations can skip pruning. Without a
            // release after it, the sweep also holds for the next repeat. The
            // first job boundary still drops roots of the caller or a timer.
            let admitted = if self.base_depth == 0
                && (matches!(mode, aot::AWAIT_READY_SCALAR_FRAME | aot::AWAIT_READY_KEEP_ROOTS)
                    || mode == aot::AWAIT_READY_DISCARD && packed == aot::AWAIT_READY_WINDOW && destination >> 16 == 0)
            {
                scheduler.consume_scalar_transition()
            } else {
                scheduler.consume_ready_await(None)
            };
            match admitted {
                Ok(true) => {}
                Ok(false) => return aot::SCALAR_DECLINED,
                Err(error) => return self.trap(error),
            }
        }
        #[cfg(feature = "profiling")]
        let scheduler = &mut self.native.asynchronous;
        if mode == aot::AWAIT_READY_SCALAR_FRAME {
            #[cfg(feature = "profiling")]
            scheduler.await_profile.record(AwaitOutcome::NewSite);
            self.resume = pc + 1;
            return self.continue_await(pc);
        }
        // In mixed frames a prior move can leave a stale string
        // charge. Recompute it on the ordinary path in that case.
        // The scheduler has admitted exactly one job either way.
        if mode == aot::AWAIT_READY_KEEP_ROOTS && self.invocation.register_strings == 0 {
            #[cfg(feature = "profiling")]
            scheduler.await_profile.record(AwaitOutcome::NewSite);
            self.resume = pc + 1;
            return self.continue_await(pc);
        }
        #[cfg(feature = "profiling")]
        scheduler.await_profile.record(AwaitOutcome::NewSite);
        self.finish_ready_await(pc, destination, packed, mode, Value::Undefined)
    }

    fn resume_ready_await(&mut self, destination: usize, packed: usize, mode: usize) -> Result<i32> {
        if self.native.asynchronous.joining_private() {
            if !self.ready_owner(None) { return Ok(aot::SCALAR_DECLINED); }
            let Some(value) = self.native.asynchronous.consume_immediate() else { return Ok(aot::SCALAR_DECLINED) };
            #[cfg(feature = "profiling")]
            self.native.asynchronous.await_profile.record(AwaitOutcome::NewSite);
            return Ok(self.finish_ready_await(self.failure_pc(), destination, packed, mode, value));
        }
        // The upper bits can hold a window or the position of an owner list.
        let operand = packed & 255;
        if !self.ready_owner(Some((operand, mode))) { return Ok(aot::SCALAR_DECLINED); }
        let pc = self.failure_pc();
        let scheduler = &mut self.native.asynchronous;
        let input = register(&self.registers, operand)?;
        let value = match input {
            Value::Number(_) | Value::Bool(_) | Value::Primitive(..) | Value::Undefined | Value::Null => {
                // Like DISCARD, the clean edge back to this site cannot
                // create roots or charge storage. Publish the live result
                // before the job checkpoint, including when a == b.
                if mode == aot::AWAIT_READY_REPEAT && self.resume == pc + 1
                    && self.compiled.is_some() && self.budget == 0
                {
                    if !scheduler.consume_repeated_discard()? {
                        return Ok(aot::SCALAR_DECLINED);
                    }
                    self.registers[destination] = Some(input.clone());
                    return Ok(self.continue_await(pc));
                }
                if !scheduler.consume_ready_await(None)? {
                    return Ok(aot::SCALAR_DECLINED);
                }
                input.clone()
            }
            Value::Promise(promise) => {
                let status = async_state::settlement(promise);
                let async_state::Settlement::Fulfilled(value) = status else {
                    #[cfg(feature = "profiling")]
                    scheduler.await_profile.record(if matches!(status, async_state::Settlement::Pending) {
                        AwaitOutcome::Pending
                    } else {
                        AwaitOutcome::Rejected
                    });
                    return Ok(aot::SCALAR_DECLINED);
                };
                // Keep quota-bearing payloads on the normal transfer path.
                if value.string_bytes() != 0 {
                    #[cfg(feature = "profiling")]
                    scheduler.await_profile.record(AwaitOutcome::String);
                    return Ok(aot::SCALAR_DECLINED);
                }
                if !scheduler.consume_ready_await(Some(promise))? {
                    return Ok(aot::SCALAR_DECLINED);
                }
                value
            }
            // No scalar-only continuation proof applies to a managed root.
            root if mode != aot::AWAIT_READY_REPEAT && await_reference(root) => {
                if !scheduler.consume_ready_await(None)? {
                    return Ok(aot::SCALAR_DECLINED);
                }
                input.clone()
            }
            _ => {
                #[cfg(feature = "profiling")]
                scheduler.await_profile.record(if matches!(input, Value::String(_)) {
                    AwaitOutcome::String
                } else {
                    AwaitOutcome::Unsupported
                });
                return Ok(aot::SCALAR_DECLINED);
            }
        };
        #[cfg(feature = "profiling")]
        scheduler.await_profile.record(if self.resume == pc + 1 {
            AwaitOutcome::RepeatGeneral
        } else {
            AwaitOutcome::NewSite
        });
        Ok(self.finish_ready_await(pc, destination, packed, mode, value))
    }

    #[inline]
    #[cfg_attr(all(target_os = "espidf", feature = "async-hot-path"), link_section = ".uvm_async_hot.finish")]
    fn finish_ready_await(&mut self, pc: usize, destination: usize, packed: usize, mode: usize, value: Value) -> i32 {
        #[cfg(feature = "profiling")]
        let start = AwaitStamp::start();
        // Decode a discard window only after admission. The discarded
        // operand may exist solely in native code. A decline instead
        // spills the original operand and uses the full suspension mask.
        let mut scan_end = self.registers.len();
        let (destination, window, mask) =
            if mode == aot::AWAIT_READY_DISCARD && packed & aot::AWAIT_READY_WINDOW != 0 {
                // A nonempty owner window always releases its first
                // slot. The compact form makes that bit implicit and
                // puts the surviving prefix plus one in the unused word.
                if packed & (1 << 30) == 0 && destination >> 16 != 0 {
                    scan_end = (destination >> 16) - 1;
                    (destination & 255, destination & 0xffff, packed | (1 << 30))
                } else {
                    (destination & 255, destination, packed)
                }
            } else if mode == aot::AWAIT_READY_DISCARD && packed & aot::AWAIT_READY_OWNERS != 0 {
                (destination, 0, packed)
            } else if matches!(mode, aot::AWAIT_READY_ONLY | aot::AWAIT_READY_REPEAT) && packed >> 8 & 0xffff != 0 {
                (destination, 0, aot::AWAIT_READY_OWNERS | packed >> 24 << 16 | (packed >> 8 & 0xffff) - 1)
            } else {
                (destination, packed, mode)
            };
        if mask & aot::AWAIT_READY_WINDOW != 0 {
            let first = (window >> 8) & 255;
            self.release_await_window(first, (mask as u32) << 1);
            self.release_await_window(first + 31, window as u32 & 0xffff0000);
        } else {
            self.release_await_owners(pc, mask);
        }
        debug_assert!(self.released_every_owner(pc));
        self.registers[destination] = Some(value);
        if self.invocation.register_strings != 0 {
            // Includes moved-from slots whose charge was held until suspension.
            debug_assert!(self.registers[scan_end..].iter().flatten().all(|v| v.string_bytes() == 0));
            self.invocation.register_strings = frame_text(&self.registers[..scan_end]);
        }
        #[cfg(feature = "profiling")]
        self.native.asynchronous.await_profile.finish(AwaitPhase::Release, start);
        // A different immediate await supersedes the last continuation just
        // as a queued suspension would. Never reuse the previous site's proof.
        self.resume = pc + 1;
        self.continue_await(pc)
    }

    #[inline(always)]
    fn continue_await(&mut self, pc: usize) -> i32 {
        self.advance_await(pc, false, false)
    }

    // Share the actual job boundary across all admissions. In particular
    // a second site should not fetch a different copy of the checkpoint.
    #[inline(never)]
    #[cfg_attr(all(target_os = "espidf", feature = "async-hot-path"), link_section = ".uvm_async_hot.advance")]
    fn advance_await(&mut self, pc: usize, _lone: bool, _quiet: bool) -> i32 {
        self.turn_jobs -= 1;
        #[cfg(feature = "profiling")]
        self.native.profiler.leave();
        if self.base_depth != 0 {
            self.leave_first_turn();
        }
        if let Err(error) = between_jobs(self.native) {
            self.set_failure(0, 0);
            return self.trap(error);
        }
        // Match a real resume's entry checkpoint before running any effect.
        self.set_failure(self.function_id, pc + 1);
        // The job and timer-root release have both taken effect. Reuse
        // the entry bound only after the mandatory platform and control
        // checks. On pressure, refresh normally without charging a new job.
        // Neither a release nor a platform checkpoint allocates a managed
        // node, so a quiet preflight still answers the collector poll.
        debug_assert!(!_quiet || self.native.gc_quiet());
        #[cfg(not(any(feature = "threading", feature = "profiling")))]
        if self.await_storage_fits() && (_quiet || self.native.gc_quiet()) {
            // Both hold after all releases, so a following scalar repeat
            // needs no second proof of either. It rereads the checkpoint.
            self.repeat_admitted = _lone
                && cfg!(any(test, all(target_os = "espidf", feature = "fixed-no-native-async")));
            return OK;
        }
        self.check_resumed_owner()
    }

    #[inline(never)]
    fn check_resumed_owner(&mut self) -> i32 {
        #[cfg(feature = "threading")]
        if let Some(error) = self.native.threading.fatal() {
            return self.trap(error);
        }
        #[cfg(feature = "profiling")]
        let start = AwaitStamp::start();
        if self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
        }
        #[cfg(feature = "profiling")]
        self.native.asynchronous.await_profile.finish(AwaitPhase::Collector, start);
        #[cfg(feature = "profiling")]
        let start = AwaitStamp::start();
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        if active + self.native.retained_storage_bound(&mut self.retained_storage) > MAX_STRING_STORAGE_BYTES
            && active + self.native.refresh_retained_storage_bound(&mut self.retained_storage) > MAX_STRING_STORAGE_BYTES
        {
            return self.trap("live string storage exceeds 4 MiB");
        }
        #[cfg(feature = "profiling")]
        {
            self.native.asynchronous.await_profile.finish(AwaitPhase::Storage, start);
            let depth = self.call_depth() as usize;
            self.native.profiler.enter(self.function_id, true, depth);
        }
        OK
    }

    // The suspension path builds a task and owns its register payload.
    // Keep that stack frame off the first admitted discard, including
    // timer roots. Both paths still come through the opcode preflight.
    #[inline(never)]
    fn await_with_payload(&mut self, a: usize, b: usize, c: usize) -> i32 {
        self.async_operation::<42>(a, b, c)
    }

    // Keep Promise creation, shared arena detachment and sparse packing
    // out of the stack frame for an immediate await or a dense private pair.
    // Ready admission, full spill masks and the post-transfer quota stay
    // common to both paths.
    #[inline(never)]
    fn park_general_await(&mut self, a: usize, b: usize, c: usize)
        -> std::result::Result<Option<Value>, ExecutionError>
    {
        self.async_value::<42>(a, b, c)
    }

    // An exact child allocation or a small parent can become the queued
    // frame without repacking. Only a private scalar can be forwarded here.
    // Every decline precedes registration and retains the original frame.
    #[inline(never)]
    fn park_dense_pair(&mut self, destination: usize, operand: usize) -> bool {
        if !self.suspended.is_empty() || self.registers.is_child()
            || !matches!(self.registers.get(destination), Some(None))
        {
            return false;
        }
        let Some(completion) = self.completion.as_ref() else { return false };
        let child = self.native.asynchronous.calling_private(completion);
        // An oversized child may prefer packing. A small parent behind a
        // dense child always becomes a boxed slice, even when an earlier
        // synchronous call grew its arena beyond the current frame.
        if (child && !self.registers.exact_frame()) || (!child && self.registers.len() > 32) {
            return false;
        }
        let Some(Some(input)) = self.registers.get(operand) else { return false };
        let forward = if child {
            Some(match input {
                Value::Number(n) => Value::Number(*n),
                Value::Primitive(kind, bits) => Value::Primitive(*kind, *bits),
                Value::Bool(b) => Value::Bool(*b),
                Value::Undefined => Value::Undefined,
                Value::Null => Value::Null,
                _ => return false,
            })
        } else if matches!(input, Value::Undefined) { None } else { return false };
        let Some((registered_order, ready_order)) =
            self.native.asynchronous.register_dense_pair(completion, child) else { return false };
        let completion = completion.clone();
        let pc = self.failure_pc();
        self.functions[self.function_id].release_at_suspension(pc, &mut self.registers);
        if let Some(value) = forward { self.registers[destination] = Some(value); }
        let frame = self.take_registers().suspend();
        // A label or buffer used before the first await may already be
        // dead. Only charge remaining slots after the verified release.
        // The forwarded scalar has no direct bytes. No application code
        // can run before both the owner and scheduler have the new bound.
        let upper = std::mem::take(&mut self.invocation.register_strings);
        let registers = if upper == 0 {
            async_state::SavedRegisters::Dense(frame.into_boxed_slice(), 0)
        } else {
            let saved = async_state::SavedRegisters::suspend(frame, false, upper);
            if let Some(owner) = &mut self.retained_storage {
                *owner = owner.saturating_add(saved.direct_bytes());
            }
            saved
        };
        self.native.asynchronous.enqueue_await(async_state::Task {
            function: self.function_id, registers,
            pc: pc + 1, await_pc: pc, destination, ready_order, registered_order,
            waiting: None, completion,
        });
        true
    }

    fn async_operation<const OPCODE: u8>(&mut self, a: usize, b: usize, c: usize) -> i32 {
        if OPCODE == 42 && c != aot::AWAIT_PARK {
            match self.resume_ready_await(a, b, c) {
                // A declined ready path has published no new owner. The
                // queue path below accounts for the new roots when saved.
                Ok(aot::SCALAR_DECLINED)
                    if !matches!(c, aot::AWAIT_READY_ONLY | aot::AWAIT_READY_REPEAT) => {}
                Ok(status) => return status,
                Err(error) => return self.trap(error),
            }
        }
        // A declined immediate cleanup carries no scheduler proof. Strip
        // all private bits before detaching a genuine suspended frame.
        let (b, c) = if OPCODE == 42 && c & aot::AWAIT_READY_WINDOW != 0 {
            (b & 255, 0)
        } else if OPCODE == 42 && c & aot::AWAIT_READY_OWNERS != 0 {
            (b, 0)
        } else { (b, c) };
        let operation = if OPCODE == 42 {
            if self.native.asynchronous.has_private_call() && self.park_dense_pair(a, b) {
                Ok(None)
            } else {
                self.park_general_await(a, b, c)
            }
        } else {
            self.async_value::<OPCODE>(a, b, c)
        };
        let result = operation.and_then(|value| {
            // Scalar reads and Date/clock primitives cannot increase the retained heap.
            // Mutable operations validate the combined active/suspended/retained quota.
            if matches!(OPCODE, 36 | 37 | 40..=45 | 56..=59) {
                let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
                let transferred = matches!(OPCODE, 40..=42 | 56..=58);
                let mut retained = if transferred {
                    // Calls return the callee's bound or its invalidation.
                    // A suspension has already transferred its direct bytes.
                    self.native
                        .retained_storage_bound(&mut self.retained_storage)
                } else {
                    // An executor can refill the cache before settling a
                    // rejection. Only reuse a bound taken after constructing
                    // the Promise.
                    let mut fresh = None;
                    let retained = self.native.retained_storage_bound(&mut fresh);
                    if matches!(OPCODE, 43..=45) {
                        self.retained_storage = fresh;
                    }
                    if active + retained > MAX_STRING_STORAGE_BYTES {
                        self.native.retained_storage_bytes()
                    } else {
                        retained
                    }
                };
                if transferred && active + retained > MAX_STRING_STORAGE_BYTES {
                    retained = self
                        .native
                        .refresh_retained_storage_bound(&mut self.retained_storage);
                }
                if active + retained > MAX_STRING_STORAGE_BYTES {
                    return Err("live string storage exceeds 4 MiB".into());
                }
            }
            Ok(value)
        });
        match result {
            Ok(Some(value)) => match self.assign(a, value) {
                Ok(()) => OK,
                Err(e) => self.trap(e),
            },
            Ok(None) => {
                if OPCODE == 42 {
                    SUSPENDED
                } else {
                    OK
                }
            }
            Err(ExecutionError::Thrown(value)) => {
                self.error = Some(ExecutionError::Thrown(value));
                THROWN
            }
            Err(ExecutionError::Trap(message)) => self.trap(message),
        }
    }
    fn async_value<const OPCODE: u8>(
        &mut self,
        a: usize,
        b: usize,
        c: usize,
    ) -> std::result::Result<Option<Value>, ExecutionError> {
        let get = |id| register(&self.registers, id).cloned();
        let args = |window| -> Result<Vec<Value>> {
            arguments(window, self.registers.len())
                .ok_or(crate::typed::panic::BAD_ASYNC_WINDOW)?
                .map(get)
                .collect()
        };
        let input_window = |window| -> Result<std::ops::Range<usize>> {
            let range = arguments(window, self.registers.len())
                .ok_or(crate::typed::panic::BAD_ASYNC_WINDOW)?;
            // Preserve eager failure even for surplus arguments that the callee ignores.
            if self.registers[range.clone()].iter().any(Option::is_none) {
                return Err(crate::typed::panic::UNASSIGNED_REGISTER.into());
            }
            Ok(range)
        };
        let value = match OPCODE {
            36 => {
                let captures = input_window(c)?;
                if captures.len() != self.functions[b].captures {
                    return Err(crate::typed::panic::BAD_CAPTURES.into());
                }
                let closure = async_state::Callable::closure(b, &self.registers[captures]);
                self.native.asynchronous.callable(closure)?
            }
            37 => self.native.asynchronous.cell(if b == 65535 {
                crate::aot::empty_variable(c)
            } else {
                get(b)?
            })?,
            38 => {
                let Value::Cell(cell) = register(&self.registers, b)? else {
                    return Err(crate::typed::panic::BAD_CELL.into());
                };
                let value = cell.borrow().clone();
                if matches!(value, Value::Uninitialized) {
                    return Err("Cannot access lexical variable before initialization".into());
                }
                value
            }
            39 => {
                let Value::Cell(cell) = register(&self.registers, a)? else {
                    return Err(crate::typed::panic::BAD_CELL.into());
                };
                let value = get(b)?;
                let next = value.string_bytes();
                let old = std::mem::replace(&mut *cell.borrow_mut(), value);
                let previous = old.string_bytes();
                drop(old);
                if next == previous { return Ok(None); }
                // The cell already belongs to the registry, so both bounds
                // cover its old payload. Moving them by the exact difference
                // needs no scan and keeps them upper bounds.
                self.native.asynchronous.replace_cell_payload(previous, next);
                self.retained_storage = self.retained_storage
                    .map(|bytes| bytes.saturating_sub(previous).saturating_add(next));
                if next > previous {
                    // Only a total the bounds cannot prove is scanned again.
                    let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
                    Self::string_headroom(self.native, &mut self.retained_storage, active)?;
                }
                return Ok(None);
            }
            40 | 57 => {
                let callable = get(b)?;
                let mut range = input_window(c)?;
                let receiver = if OPCODE == 57 {
                    get(range.next().ok_or(crate::typed::panic::MISSING_RECEIVER)?)?
                } else {
                    Value::Undefined
                };
                self.invoke_inputs(callable, receiver, CallbackArgs::Window(range))?
            }
            56 | 58 => {
                let callable = get(b)?;
                let (receiver, source) = if OPCODE == 56 {
                    (Value::Undefined, get(c)?)
                } else {
                    let mut range = input_window(c)?;
                    (get(range.next().ok_or(crate::typed::panic::MISSING_RECEIVER)?)?,
                        get(range.next().ok_or(crate::typed::panic::MISSING_ARGUMENT_ARRAY)?)?)
                };
                let values = self.array_arguments(&source)?;
                self.invoke_inputs(callable, receiver, CallbackArgs::Owned(values))?
            }
            41 => {
                let flags = b & aot::PRIVATE_ASYNC_CALL;
                let b = b & !flags;
                let range = input_window(c)?;
                if !self.functions[b].is_async {
                    return Err("async call requires async function".into());
                }
                self.call_inputs(b, &[], None, CallbackArgs::Window(range), true, flags)?
            }
            42 => {
                if !self.suspended.is_empty() {
                    return Err("synchronous call cannot suspend".into());
                }
                let Some(completion) = self.completion.clone() else {
                    return Err("await requires an async frame".into());
                };
                if self.native.asynchronous.tasks_full() {
                    return Err("suspended async task limit exceeded (65535)".into());
                }
                let input = register(&self.registers, b)?;
                // Transfer private ready payloads straight to the resume slot.
                // Never replace an old managed owner before its ordinary resume.
                // A real Promise keeps its identity and its reaction ordering.
                let scalar = |v: &Value| matches!(v,
                    Value::Number(_) | Value::Bool(_) | Value::Primitive(..) | Value::Null | Value::Undefined);
                let joining = self.native.asynchronous.joining_private();
                let in_slot = !joining && (scalar(input) || await_reference(input)
                    || matches!(input, Value::String(_) | Value::Buffer(_)))
                    && self.registers[a].as_ref().is_none_or(scalar);
                let wrapper = (!in_slot).then_some(input);
                // The wrapper is a separate owner only for a raw operand.
                // Existing promises have no direct charge of their own.
                let wrapper_bytes = wrapper.map_or(0, Value::string_bytes);
                let (waiting, registered_order, ready_order) =
                    if joining {
                        let (registered, ready) = self.native.asynchronous.register_private_parent();
                        (None, registered, ready)
                    } else if in_slot {
                        let order = self.native.asynchronous.register_private_wait()?;
                        (None, order, order)
                    } else {
                        let waiting = self.native.asynchronous.settled_promise(input.clone(), false)?;
                        let (registered, ready) = self.native.asynchronous.register_wait(&waiting);
                        (Some(waiting), registered, ready)
                    };
                let pc = self.failure_pc();
                let rows = self.functions[self.function_id].suspensions_from(pc);
                let child = if self.registers.is_child() {
                    async_state::SavedRegisters::inline_child(
                        &self.registers, rows, pc, in_slot.then_some((a, b)),
                    )
                } else {
                    None
                };
                let registers = if let Some(saved) = child {
                    self.registers.discard_packed();
                    saved
                } else {
                    let inline = Function::release_suspended::<true>(
                        rows, pc, &mut self.registers, in_slot.then_some(b),
                    );
                    debug_assert_eq!(inline.is_some(), in_slot);
                    let mut upper = self.invocation.register_strings;
                    if let Some(value) = inline {
                        // The source may still be live. A zero pre-suspension charge
                        // already proves that this copy carries no direct bytes.
                        if upper != 0 {
                            upper = upper.saturating_add(value.string_bytes());
                        }
                        self.registers[a] = Some(value);
                    }
                    let shared = self.registers.is_child();
                    let tasks = &self.native.asynchronous.tasks;
                    let pair = ready_order == 0 && self.turn_jobs != 0 && tasks.len() == 1
                        && tasks[0].waiting.is_none() && tasks[0].ready_order != 0
                        && (joining || waiting.as_ref().is_some_and(|p| Rc::ptr_eq(p, &tasks[0].completion)));
                    let packed = if shared && ready_order == 0 {
                        async_state::SavedRegisters::pack_child(&mut self.registers, upper)
                    } else if in_slot && self.registers.len() > 32
                        // An exact owned allocation transfers directly to the
                        // ready job, with no scan or allocation on restore.
                        && (shared || !self.registers.exact_frame())
                        && self.native.asynchronous.calling_private(&completion)
                    {
                        async_state::SavedRegisters::pack_ready(&mut self.registers, upper, !shared)
                    } else if pair && joining
                        && !matches!(&tasks[0].registers, async_state::SavedRegisters::Dense(..))
                    {
                        // Retain the small parent path behind short jobs.
                        // For a wide ready child, the parent can surrender
                        // its vacant arena without growing the job cache.
                        let width = self.functions[tasks[0].function].registers;
                        if width > 32 && self.registers.can_recycle_for(width) {
                            async_state::SavedRegisters::pack_ready(&mut self.registers, upper, false)
                        } else { None }
                    } else { None };
                    if let Some(saved) = packed {
                        self.registers.discard_packed();
                        saved
                    } else {
                        let registers = self.registers.detach_await()?;
                        self.registers.publish(&mut self.invocation);
                        // A small parent can keep its dense allocation when
                        // its sole private child is ready. No promise chains.
                        let reuse_parent = pair && registers.len() <= 32;
                        async_state::SavedRegisters::suspend(
                            registers, ready_order == 0 && !reuse_parent && !shared, upper,
                        )
                    }
                };
                // No application code runs between inspecting the input and
                // enqueueing. Count every surviving copy, including aliases.
                // Dropped roots can only make the bound conservative.
                if let Some(owner) = &mut self.retained_storage {
                    *owner = owner.saturating_add(wrapper_bytes).saturating_add(registers.direct_bytes());
                }
                if !self.native.asynchronous.push_task(async_state::Task {
                    function: self.function_id,
                    registers,
                    pc: self.failure_pc() + 1,
                    await_pc: self.failure_pc(),
                    destination: a,
                    ready_order,
                    registered_order,
                    waiting,
                    completion,
                }) {
                    let handler = self.functions[self.function_id].exception_handler(pc).is_some();
                    self.native.asynchronous.failed_await(self.completion.as_ref().unwrap(), handler);
                }
                self.invocation.register_strings = 0;
                return Ok(None);
            }
            43 => {
                let executor = get(b)?;
                let promise = self.native.asynchronous.promise()?;
                let resolve =
                    self.native
                        .asynchronous
                        .callable(async_state::Callable::Resolver {
                            promise: promise.clone(),
                            reject: false,
                        })?;
                let reject =
                    self.native
                        .asynchronous
                        .callable(async_state::Callable::Resolver {
                            promise: promise.clone(),
                            reject: true,
                        })?;
                match self.invoke_inputs(executor, Value::Undefined, CallbackArgs::Event(&mut [resolve, reject])) {
                    Ok(_) => {}
                    Err(ExecutionError::Thrown(v)) => async_state::settle(&promise, v, true),
                    Err(error) => return Err(error),
                }
                Value::Promise(promise)
            }
            44 | 45 => Value::Promise(
                self.native.asynchronous.settled_promise(get(b)?, OPCODE == 45)?,
            ),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-timer-jobs")))]
            46 => {
                let callback = get(b)?;
                if c >> 16 == 2 {
                    self.native.asynchronous.timers.add_frame(callback)?
                } else {
                    let delay = get(c & 65535)?.number()?;
                    self.native.asynchronous.timers.add(callback, delay, c >> 16 != 0)?
                }
            }
            47 => {
                let value = get(a)?;
                if matches!(value, Value::Null | Value::Undefined) {
                    return Ok(None);
                }
                // Cancellation still evaluates and validates its argument
                // when the application never registers a timer.
                let _id = value.number()?;
                #[cfg(not(all(target_os = "espidf", feature = "fixed-no-timer-jobs")))]
                self.native.asynchronous.timers.cancel(_id);
                return Ok(None);
            }
            48 | 49 if crate::machine_numbers(self.functions) => {
                let sample = if OPCODE == 48 {
                    self.native.wall_time_ms_i64()?
                } else {
                    self.native.monotonic_us_i64()?
                };
                Value::primitive(crate::primitives::Primitive { kind: 8, bits: sample as u64 })
            }
            48 => Value::Number(self.native.wall_time_ms()?),
            49 => Value::Number(self.native.monotonic_us()?),
            50 => {
                let input = get(b)?;
                Value::Date(Rc::new(date::clip(match input {
                    Value::Date(ms) => *ms,
                    Value::String(s) => date::parse(&s),
                    Value::Null => 0.,
                    Value::Bool(b) => f64::from(b),
                    Value::Number(n) => n,
                    Value::Primitive(k, bits) => bits.unpack(k).lossless_number()?,
                    _ => return Err("unsupported Date constructor value".into()),
                })))
            }
            51 => {
                let Value::Date(ms) = get(b)? else {
                    return Err("Date method requires a Date value".into());
                };
                date::get(*ms, c)?
            }
            52 => {
                let Value::String(s) = get(b)? else {
                    return Err("Date.parse requires a string".into());
                };
                Value::Number(date::parse(&s))
            }
            53 => Value::Number(date::utc(&args(c)?)?),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
            59 => self.promise_operation(b, c)?,
            _ => return Err(crate::typed::panic::BAD_ASYNC_OPERATION.into()),
        };
        let value = if crate::machine_numbers(self.functions) && matches!(OPCODE, 46 | 51) {
            crate::primitives::machine::result(OPCODE, b, c, value)?
        } else { value };
        Ok(Some(value))
    }
    fn array_arguments(&self, value: &Value) -> Result<Vec<Value>> {
        let Value::Array(array) = value else {
            return Err("apply/spread arguments require an ordinary array".into());
        };
        let array = array.borrow();
        if array.items.len() > MAX_CALL_ARGUMENTS {
            return Err("call argument array exceeds 32".into());
        }
        Ok(array
            .items
            .iter()
            .map(|v| v.clone().unwrap_or(Value::Undefined))
            .collect())
    }
}

// Cooperate without polling host events or executing application callbacks.
#[inline]
fn between_jobs(native: &mut NativeState) -> Result<()> {
    #[cfg(feature = "profiling")]
    { native.asynchronous.await_profile.initial.platform = None; }
    #[cfg(feature = "profiling")]
    let start = AwaitStamp::start();
    // Skip the dynamic borrow and platform call between due ticks.
    // Cross-core cancellation and watchdog expiry are independent.
    if native.async_due.as_ref().is_none_or(platform::AsyncCheckpointDue::due) {
        if let Some(platform) = &native.platform {
            #[cfg(feature = "profiling")]
            let checkpoint = AwaitStamp::start();
            platform.borrow_mut().async_checkpoint()?;
            #[cfg(feature = "profiling")]
            { native.asynchronous.await_profile.initial.platform = Some(checkpoint.elapsed_at(AwaitStamp::start())); }
        }
    }
    if let Some(error) = native.system.control.failure() {
        return Err(error.into());
    }
    #[cfg(feature = "profiling")]
    native.asynchronous.await_profile.finish(AwaitPhase::BetweenJobs, start);
    Ok(())
}

#[cfg(test)]
#[test]
fn idle_checkpoint_gate_keeps_cross_core_cancellation() {
    let mut native = NativeState::default();
    native.async_due = Some(platform::AsyncCheckpointDue::constant(false));
    assert!(between_jobs(&mut native).is_ok());
    native.system.control.cancel();
    assert!(between_jobs(&mut native).unwrap_err().contains("cancelled"));
}

#[cfg(all(test, feature = "profiling"))]
#[test]
fn initial_await_profile_separates_the_timer_and_its_suspended_child() {
    use crate::tests::{function, instruction};
    let mut parent = function(vec![
        instruction(42, 1, 0, 0), instruction(41, 2, 1, 1 << 16),
        instruction(42, 3, 2, 0), instruction(16, 3, 0, 0),
    ], 4);
    parent.is_async = true;
    parent.arity = 1;
    parent.captures = 1;
    parent.suspension_masks = vec![aot::SuspendMask { pc: 2, first: 0, dead: 4 }].into_boxed_slice();
    let mut child = function(vec![instruction(42, 1, 0, 0), instruction(16, 0, 0, 0)], 2);
    child.is_async = true;
    child.arity = 1;
    let mut package = crate::tests::fixture();
    package.functions = vec![parent, child];
    unsafe extern "C" fn run_timer(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        if uvm_aot_resume_pc(ctx) != 0 { return uvm_aot_return(ctx, 3); }
        if uvm_aot_tick(ctx, 0, 0) != OK || uvm_aot_await(ctx, 1, 0, AWAIT_READY_DISCARD as u32) != OK
            || uvm_aot_tick(ctx, 0, 1) != OK
            || uvm_aot_async_call(ctx, 2, PRIVATE_ASYNC_CALL as u32 | 1, 1 << 16) != OK
            || uvm_aot_tick(ctx, 0, 2) != OK
        { return TRAP; }
        uvm_aot_await(ctx, 3, 2, 0)
    }
    unsafe extern "C" fn run_child(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        if uvm_aot_resume_pc(ctx) != 0 {
            if uvm_aot_enter_scalars(ctx, 1, 1, &mut 0, &mut 0).is_null() { return TRAP; }
            return uvm_aot_return(ctx, 0);
        }
        if uvm_aot_tick(ctx, 1, 0) != OK
            || uvm_aot_await(ctx, 1, 0, AWAIT_READY_DISCARD as u32) != SCALAR_DECLINED
        { return TRAP; }
        uvm_aot_await(ctx, 1, 0, 0)
    }
    struct Host;
    impl platform::PlatformHardware for Host {
        fn configure(&mut self, _: &platform::HardwareDescription) -> Result<()> { Ok(()) }
        fn gpio_read(&mut self, _: u16) -> Result<bool> { unreachable!() }
        fn gpio_write(&mut self, _: u16, _: bool) -> Result<()> { unreachable!() }
        fn serial_write(&mut self, _: u8, _: &[u8]) -> Result<()> { unreachable!() }
        fn shutdown(&mut self) {}
    }
    let abi = unsafe { CompiledProgram::new(0, vec![run_timer, run_child]) };
    let mut native = NativeState::default();
    native.platform = Some(Rc::new(std::cell::RefCell::new(Box::new(Host))));
    for due in [false, true, false] {
        native.async_due = Some(platform::AsyncCheckpointDue::constant(due));
        let scheduler = &mut native.asynchronous;
        let callback = scheduler.callable(async_state::Callable::Function {
            function: 0, captures: vec![Value::Bool(true)],
        }).unwrap();
        scheduler.timers.add(callback, 1., false).unwrap();
        scheduler.timers.expire();
        poll(&package, &mut [], &mut [], 0, &mut Metrics::default(), &mut 0,
            &mut native, Some(&abi)).unwrap();
        assert!(native.asynchronous.tasks.is_empty());
    }
    let profile = &native.asynchronous.await_profile;
    assert_eq!(profile.initial_sites(), [
        ("child", Some((1, 0))), ("timer", Some((0, 0))), ("private", Some((1, 0))),
    ]);
    let [(_, shared), (_, separate)] = profile.private_frames();
    assert_eq!((shared.count, shared.width, shared.occupied, shared.saved_bytes), (3, 6, 6, 0));
    assert!(shared.capacity >= shared.width);
    assert_eq!(separate.count, 0);
    for (name, first, later, _) in profile.initial_timings() {
        if name.ends_with("-platform") {
            assert_eq!((first, later), (None, 1), "{name}");
        } else {
            assert!(first.is_some(), "{name}");
            assert_eq!(later, 2, "{name}");
        }
    }
}

#[cfg(all(test, feature = "profiling"))]
#[test]
fn handoff_profile_counts_only_adjacent_resumed_waiters() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)], 2);
    f.arity = 1;
    f.is_async = true;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    for interrupt in [false, true] {
        let mut native = NativeState::default();
        let mut metrics = Metrics::default();
        let mut enqueue = |native: &mut NativeState, input| {
            execute_arguments(
                &package.functions, 0, &[input], &[], &[], &mut [], &mut [], 0,
                &mut metrics, &mut 0, native, &package.assets, None,
            ).unwrap();
        };
        enqueue(&mut native, Value::Bool(true));
        let callee = native.asynchronous.tasks[0].completion.clone();
        enqueue(&mut native, Value::Promise(callee));
        let waiter = native.asynchronous.tasks[1].completion.clone();
        if interrupt {
            // Ready before the callee settles. Its turn breaks adjacency.
            enqueue(&mut native, Value::Bool(false));
        }
        poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, None).unwrap();
        assert!(matches!(async_state::settlement(&waiter),
            async_state::Settlement::Fulfilled(Value::Bool(true))));
        let span = |name| native.asynchronous.await_profile.timings()
            .find(|row| row.0 == name).unwrap();
        let (_, count, ticks) = span("handoff-pick");
        assert_eq!(count, u64::from(!interrupt));
        assert_eq!(span("handoff-active").1, count);
        assert!(ticks <= span("handoff-active").2 && ticks <= span("pick").2);
    }
}

#[cfg(test)]
#[test]
fn failed_child_frame_reservation_rejects_only_the_new_completion() {
    use crate::tests::{function, instruction};
    let parent = function(vec![instruction(41, 0, 1, 0), instruction(16, 0, 0, 0)], 1);
    // A deliberately impossible capacity fails before touching the allocator.
    let mut child = function(vec![instruction(16, 0, 0, 0)], isize::MAX as usize);
    child.is_async = true;
    let mut package = crate::tests::fixture();
    package.functions = vec![parent, child];
    let mut native = NativeState::default();
    execute_arguments(
        &package.functions, 0, &[], &[], &[], &mut [], &mut [], 0, &mut Metrics::default(),
        &mut 0, &mut native, &package.assets, None,
    ).unwrap();
    assert!(native.asynchronous.tasks.is_empty());
    assert_eq!(native.asynchronous.depth, 0);
    assert!(matches!(native.asynchronous.rejected(), Some(Value::Error(e)) if e.name == "OutOfMemoryError"));
    assert!(native.asynchronous.rejected().is_none());

    // Start with only the owner in the registry.
    let mut scheduler = async_state::Scheduler::default();
    let parent = scheduler.promise().unwrap();
    assert!(scheduler.start_private(&parent));
    scheduler.abandon_private_entry();
    assert!(!scheduler.has_private_call());
    assert!(scheduler.start_private(&parent));
    scheduler.abandon_private_entry();
}

#[cfg(test)]
#[test]
fn failed_await_reservation_rejects_existing_completion_and_the_next_job_runs() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)], 2);
    f.arity = 2;
    f.is_async = true;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    let mut native = NativeState::default();
    let mut metrics = Metrics::default();
    for fail in [true, false] {
        native.asynchronous.fail_task = fail;
        execute_arguments(
            &package.functions, 0, &[Value::Bool(true), Value::String("payload".into())], &[], &[],
            &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, &package.assets, None,
        ).unwrap();
        if fail {
            assert!(native.asynchronous.tasks.is_empty());
            assert_eq!(native.asynchronous.storage_bytes(), 0);
            assert!(matches!(native.asynchronous.rejected(), Some(Value::Error(e)) if e.name == "OutOfMemoryError"));
            assert!(native.asynchronous.rejected().is_none());
        } else {
            let completion = native.asynchronous.tasks[0].completion.clone();
            poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, None).unwrap();
            assert!(matches!(async_state::settlement(&completion),
                async_state::Settlement::Fulfilled(Value::Bool(true))));
        }
    }
}

#[cfg(test)]
#[test]
fn queued_scalar_await_preserves_bits_and_never_overwrites_managed_roots_early() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)], 2);
    f.arity = 2;
    f.is_async = true;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    for (old, inline) in [(Value::Bool(false), true), (Value::String("saved".into()), false)] {
        let mut native = NativeState::default();
        let mut metrics = Metrics::default();
        let bits = 0x7ff8_0000_0000_1234;
        execute_arguments(
            &package.functions, 0, &[Value::Number(f64::from_bits(bits)), old], &[], &[],
            &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, &package.assets, None,
        ).unwrap();
        let task = &native.asynchronous.tasks[0];
        assert_eq!(task.waiting.is_none(), inline);
        assert_eq!(task.registers.direct_bytes(), if inline { 0 } else { 5 });
        assert_eq!(native.asynchronous.promises.len(), if inline { 1 } else { 2 });
        let completion = task.completion.clone();
        poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, None).unwrap();
        assert!(matches!(async_state::settlement(&completion),
            async_state::Settlement::Fulfilled(Value::Number(n)) if n.to_bits() == bits));
    }
}

#[cfg(test)]
#[test]
fn private_await_queues_one_slot_for_managed_values_and_preserves_real_promises() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)], 2);
    f.arity = 2;
    f.is_async = true;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    for release_source in [false, true] {
        if release_source {
            package.functions[0].suspension_masks =
                vec![aot::SuspendMask { pc: 0, first: 0, dead: 1 }].into_boxed_slice();
        }
        for kind in 0..11 {
            let mut native = NativeState::default();
            let mut metrics = Metrics::default();
            let input = match kind {
                0 => Value::String("é".into()),
                1 => Value::Buffer(std::rc::Rc::from([1u8, 2, 3])),
                2 => native.values.new_object(None, 0).unwrap(),
                3 => native.values.new_array(Vec::new(), 0).unwrap(),
                4 => native.values.new_table(false, 0).unwrap(),
                5 => native.values.new_table(true, 0).unwrap(),
                6 => {
                    let map = native.values.new_table(false, 0).unwrap();
                    native.values.new_iterator(&map, &Value::Number(1.), 0).unwrap()
                }
                7 => native.values.operation(212, &[], 0).unwrap(),
                8 => native.buffers.adopt_bytes(vec![4, 5, 6], 0).unwrap(),
                9 => native.buffers.operation(0, &[&Value::Number(8.)], 0).unwrap(),
                _ => Value::Promise(native.asynchronous.settled_promise(Value::Bool(true), false).unwrap()),
            };
            execute_arguments(
                &package.functions, 0, &[input.clone(), Value::Null], &[], &[], &mut [], &mut [],
                0, &mut metrics, &mut 0, &mut native, &package.assets, None,
            ).unwrap();
            let task = &native.asynchronous.tasks[0];
            let expected = if let Value::Promise(real) = &input {
                assert!(std::rc::Rc::ptr_eq(task.waiting.as_ref().unwrap(), real));
                assert_eq!(native.asynchronous.promises.len(), 2);
                Value::Bool(true)
            } else {
                assert!(task.waiting.is_none());
                assert_eq!(native.asynchronous.promises.len(), 1);
                input.clone()
            };
            let bytes = input.string_bytes() * if release_source { 1 } else { 2 };
            assert_eq!(task.registers.direct_bytes(), bytes);
            assert_eq!(native.asynchronous.storage_bound(), bytes);
            assert_eq!(native.asynchronous.storage_bytes(), bytes);
            // Only registered Promises count. A private wait is not one.
            assert_eq!(native.asynchronous.allocations,
                1 + u64::from(matches!(input, Value::Promise(_))));
            let completion = task.completion.clone();
            poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, None).unwrap();
            assert!(matches!(async_state::settlement(&completion),
                async_state::Settlement::Fulfilled(value) if value == expected));
        }
    }
}

#[cfg(test)]
#[test]
fn private_await_ready_references_reuse_owner_frame_after_initial_yield() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![
        instruction(42, 1, 0, 0), instruction(42, 2, 1, 0), instruction(16, 2, 0, 0),
    ], 3);
    f.arity = 1;
    f.is_async = true;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_tick(ctx, 0, 0) != OK { return TRAP; }
            return uvm_aot_await(ctx, 1, 0, 0);
        }
        if uvm_aot_tick(ctx, 0, 1) != OK
            || uvm_aot_await(ctx, 2, 1, AWAIT_READY_ONLY as u32) != OK
        {
            return TRAP;
        }
        uvm_aot_return(ctx, 2)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    let mut native = NativeState::default();
    let map = native.values.new_table(false, 0).unwrap();
    for input in [
        native.values.new_object(None, 0).unwrap(),
        native.values.new_array(Vec::new(), 0).unwrap(),
        native.values.new_table(false, 0).unwrap(),
        native.values.new_table(true, 0).unwrap(),
        native.values.new_iterator(&map, &Value::Number(1.), 0).unwrap(),
        native.values.operation(212, &[], 0).unwrap(),
        native.buffers.adopt_bytes(vec![4, 5, 6], 0).unwrap(),
        native.buffers.operation(0, &[&Value::Number(8.)], 0).unwrap(),
    ] {
        let mut metrics = Metrics::default();
        execute_arguments(
            &package.functions, 0, std::slice::from_ref(&input), &[], &[], &mut [], &mut [],
            0, &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi),
        ).unwrap();
        let completion = native.asynchronous.tasks[0].completion.clone();
        let before = native.asynchronous.counts();
        poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
        assert_eq!(native.asynchronous.counts(), (before.0, before.1 + 3));
        assert!(native.asynchronous.tasks.is_empty());
        assert!(matches!(async_state::settlement(&completion),
            async_state::Settlement::Fulfilled(value) if value == input));
    }
}

#[cfg(test)]
#[test]
fn repeat_await_publishes_live_results_and_releases_old_payloads_at_new_sites() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![
        instruction(42, 1, 0, 0),
        instruction(42, 2, 0, 0),
        instruction(16, 2, 0, 0),
    ], 4);
    f.arity = 4;
    f.suspension_masks = vec![aot::SuspendMask { pc: 1, first: 0, dead: 8 }].into_boxed_slice();
    f.is_async = true;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        let mode = AWAIT_READY_REPEAT as u32;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_tick(ctx, 0, 0) != OK || uvm_aot_await(ctx, 1, 0, mode) != SCALAR_DECLINED {
                return TRAP;
            }
            return uvm_aot_await(ctx, 1, 0, 0);
        }
        for (pc, value) in [(0, 3.5), (0, -0.), (0, f64::from_bits(0x7ff8_0000_0000_1234)),
                            (1, 42.), (1, -7.)] {
            if uvm_aot_set_number(ctx, 0, value) != OK || uvm_aot_tick(ctx, 0, pc) != OK {
                return TRAP;
            }
            if value.is_nan() {
                // The third visit is stable. A declined probe must leave this
                // very same job available, including its original input bits.
                let frame = &mut *ctx.cast::<Machine<'_>>();
                let jobs = frame.turn_jobs;
                let before = frame.native.asynchronous.counts();
                if !frame.repeat_admitted { return TRAP; }
                let mode = mode as usize;
                frame.turn_jobs = 0;
                if frame.await_repeat_fast(1, 0, mode) { return TRAP; }
                frame.turn_jobs = jobs;
                frame.native.async_due = Some(platform::AsyncCheckpointDue::constant(true));
                if frame.await_repeat_fast(1, 0, mode) { return TRAP; }
                frame.native.async_due = None;
                let token = std::mem::take(&mut frame.native.system.control);
                frame.native.system.control.cancel();
                if frame.await_repeat_fast(1, 0, mode) { return TRAP; }
                frame.native.system.control.expire();
                if frame.await_repeat_fast(1, 0, mode)
                    || frame.native.system.control.failure() != Some("application watchdog timeout")
                {
                    return TRAP;
                }
                frame.native.system.control = token;
                // No admitted edge can raise pressure. A new admission checks it.
                frame.repeat_admitted = false;
                frame.native.asynchronous.gc_requested.set(true);
                if frame.await_repeat_fast(1, 0, mode) { return TRAP; }
                frame.native.asynchronous.gc_requested.set(false);
                frame.repeat_admitted = true;
                let bound = frame.retained_storage.take();
                if frame.await_repeat_fast(1, 0, mode) { return TRAP; }
                frame.retained_storage = Some(MAX_STRING_STORAGE_BYTES);
                if frame.await_repeat_fast(1, 0, mode) { return TRAP; }
                frame.retained_storage = bound;
                if frame.await_repeat_fast(2, 0, mode) || frame.await_repeat_fast(1, 3, mode)
                    || frame.await_repeat_fast(1, 0, 0)
                    || !frame.repeat_admitted
                    || !frame.await_repeat_fast(1, 0, mode)
                    || !frame.repeat_admitted
                    || frame.native.asynchronous.counts() != (before.0, before.1 + 2)
                    || frame.turn_jobs + 1 != jobs || frame.failure_pc() != 1
                {
                    return TRAP;
                }
            } else if uvm_aot_await(ctx, pc + 1, 0, mode) != OK {
                return TRAP;
            }
            let frame = &*ctx.cast::<Machine<'_>>();
            if !matches!(frame.registers[pc as usize + 1], Some(Value::Number(n)) if n.to_bits() == value.to_bits())
                || (pc == 1 && (frame.invocation.register_strings != 0 || frame.registers[3].is_some()))
                // The first visit to the other site replaced a string.
                || (pc == 1 && value == 42. && frame.repeat_admitted)
            {
                return TRAP;
            }
        }
        uvm_aot_return(ctx, 2)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    let mut native = NativeState::default();
    let mut metrics = Metrics::default();
    execute_arguments(
        &package.functions, 0, &[Value::Number(0.), Value::Null,
            Value::String("old".into()), Value::String("dead".into())], &[], &[], &mut [], &mut [],
        0, &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi),
    ).unwrap();
    let completion = native.asynchronous.tasks[0].completion.clone();
    let before = native.asynchronous.counts();
    poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
    assert_eq!(native.asynchronous.counts(), (before.0, before.1 + 11));
    assert!(native.asynchronous.tasks.is_empty());
    assert!(matches!(async_state::settlement(&completion),
        async_state::Settlement::Fulfilled(Value::Number(-7.))));
}

#[cfg(test)]
#[test]
fn repeat_await_alternates_only_with_a_whole_frame_proof() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![
        instruction(42, 1, 0, 0), instruction(42, 2, 0, 0), instruction(16, 0, 0, 0),
    ], 3);
    f.is_async = true;
    f.arity = 1;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_tick(ctx, 0, 0) != OK { return TRAP; }
            return uvm_aot_await(ctx, 1, 0, 0);
        }
        // The first transition prunes the registry and establishes stability.
        if uvm_aot_tick(ctx, 0, 1) != OK
            || uvm_aot_await(ctx, 2, 0, AWAIT_READY_SCALAR_FRAME as u32) != OK
        {
            return TRAP;
        }
        for pc in [0, 1, 0, 1] {
            if uvm_aot_tick(ctx, 0, pc) != OK { return TRAP; }
            let frame = &mut *ctx.cast::<Machine<'_>>();
            let next = pc as usize + 1;
            let jobs = frame.turn_jobs;
            let before = frame.native.asynchronous.counts();
            let admitted = std::mem::take(&mut frame.repeat_admitted);
            frame.native.asynchronous.gc_requested.set(true);
            if frame.await_repeat_fast(next, 0, AWAIT_READY_SCALAR_FRAME) { return TRAP; }
            frame.native.asynchronous.gc_requested.set(false);
            frame.repeat_admitted = admitted;
            // At the first site only the other site's resume PC proves
            // the transition. A mismatch must consume no job or tick.
            let mode = if pc == 0 { AWAIT_READY_PAIR | 2 } else { AWAIT_READY_SCALAR_FRAME };
            if frame.await_repeat_fast(next, 0, AWAIT_READY_PAIR | next)
                || frame.await_repeat_fast(next, 0, AWAIT_READY_KEEP_ROOTS)
                || frame.await_repeat_fast(next, 0, AWAIT_READY_DISCARD)
                || frame.await_repeat_fast(next, 0, AWAIT_READY_REPEAT)
                || frame.repeat_admitted != admitted
                || !frame.await_repeat_fast(next, 0, mode)
                || frame.resume != next || frame.failure_pc() != next
                || frame.turn_jobs + 1 != jobs
                || frame.native.asynchronous.counts() != (before.0, before.1 + 2)
                || !frame.repeat_admitted
            {
                return TRAP;
            }
        }
        // Reuse the admission at the same site, only after checking an
        // external stop request. A new admission also checks pressure.
        if uvm_aot_tick(ctx, 0, 1) != OK { return TRAP; }
        let frame = &mut *ctx.cast::<Machine<'_>>();
        let jobs = frame.turn_jobs;
        let control = std::mem::take(&mut frame.native.system.control);
        frame.native.system.control.cancel();
        if frame.await_repeat_fast(2, 0, AWAIT_READY_SCALAR_FRAME) { return TRAP; }
        frame.native.system.control = control;
        if !std::mem::take(&mut frame.repeat_admitted) { return TRAP; }
        frame.native.asynchronous.gc_requested.set(true);
        if frame.await_repeat_fast(2, 0, AWAIT_READY_SCALAR_FRAME) { return TRAP; }
        frame.native.asynchronous.gc_requested.set(false);
        frame.repeat_admitted = true;
        if frame.turn_jobs != jobs
            || !frame.await_repeat_fast(2, 0, AWAIT_READY_SCALAR_FRAME)
            || !frame.repeat_admitted || frame.turn_jobs + 1 != jobs
        { return TRAP; }
        // A due checkpoint forces the general path, even though the
        // stable scheduler state still allows the scan to be skipped.
        frame.native.async_due = Some(platform::AsyncCheckpointDue::constant(true));
        if uvm_aot_tick(ctx, 0, 1) != OK
            || uvm_aot_await(ctx, 2, 0, AWAIT_READY_SCALAR_FRAME as u32) != OK
        {
            return TRAP;
        }
        uvm_aot_return(ctx, 0)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    let mut native = NativeState::default();
    let mut metrics = Metrics::default();
    execute_arguments(
        &package.functions, 0, &[Value::Bool(true)], &[], &[], &mut [], &mut [],
        0, &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi),
    ).unwrap();
    let before = native.asynchronous.counts();
    poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
    assert_eq!(native.asynchronous.counts(), (before.0, before.1 + 15));
    #[cfg(feature = "profiling")]
    {
        let count = |name| native.asynchronous.await_profile.outcomes()
            .find(|row| row.0 == name).unwrap().1;
        assert_eq!(count("repeat-fast"), 5);
        assert_eq!(count("repeat-general"), 1);
    }
    assert!(native.asynchronous.tasks.is_empty());
}

#[cfg(test)]
#[test]
fn a_pair_proves_a_shared_registry_once_and_other_work_ends_the_proof() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![
        instruction(42, 1, 0, 0), instruction(42, 2, 0, 0), instruction(16, 0, 0, 0),
    ], 4);
    f.is_async = true;
    f.arity = 4;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        const NOTHING: u32 = AWAIT_READY_WINDOW as u32;
        let pair = |prior: usize| (AWAIT_READY_PAIR | prior) as u32;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_tick(ctx, 0, 0) != OK { return TRAP; }
            return uvm_aot_await(ctx, 1, 0, 0);
        }
        // The probe after the real suspension sweeps the registry. All
        // later ones reuse this sweep, whichever site comes next.
        if uvm_aot_tick(ctx, 0, 1) != OK || uvm_aot_await(ctx, 2, NOTHING, pair(1)) != OK { return TRAP; }
        let frame = &mut *ctx.cast::<Machine<'_>>();
        if frame.resume != 2 || !frame.native.asynchronous.repeat_ready() { return TRAP; }
        if uvm_aot_tick(ctx, 0, 0) != OK
            || !frame.await_repeat_fast(1, NOTHING as usize, pair(2) as usize)
        { return TRAP; }
        // Other work left a text in the last register. The same resume PC
        // must not skip its release.
        frame.registers[3] = Some(Value::String("late".into()));
        let owner = NOTHING | 1 << 30;
        let after = (AWAIT_READY_DISCARD | AWAIT_READY_FRESH) as u32;
        if uvm_aot_tick(ctx, 0, 0) != OK
            || frame.await_repeat_fast(1 | 3 << 8, owner as usize, after as usize)
            || frame.await_repeat_fast(1 | 3 << 8, owner as usize, pair(2) as usize | AWAIT_READY_FRESH)
            || uvm_aot_await(ctx, 1 | 3 << 8, owner, after) != OK
            || frame.resume != 1 || frame.registers[3].is_some()
        { return TRAP; }
        // A keep-roots site has nothing to release, so its sweep counts too.
        frame.native.asynchronous.forget_discard_proof();
        let keep = (AWAIT_READY_KEEP_ROOTS | AWAIT_READY_FRESH) as u32;
        if uvm_aot_tick(ctx, 0, 0) != OK || uvm_aot_await(ctx, 1, 0, keep) != OK
            || !frame.native.asynchronous.repeat_ready()
        { return TRAP; }
        uvm_aot_return(ctx, 0)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    let mut native = NativeState::default();
    let mut metrics = Metrics::default();
    // A second live Promise, as when another async function waits outside.
    let outer = native.asynchronous.promise().unwrap();
    execute_arguments(
        &package.functions, 0, &[Value::Bool(true), Value::Null, Value::Null, Value::Null], &[], &[], &mut [], &mut [],
        0, &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi),
    ).unwrap();
    poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
    assert!(native.asynchronous.tasks.is_empty());
    drop(outer);
}

#[cfg(test)]
#[test]
fn discard_window_only_clears_owners_after_admission() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![
        instruction(42, 2, 0, 0), instruction(42, 2, 0, 0), instruction(16, 1, 0, 0),
    ], 50);
    f.arity = 50;
    f.is_async = true;
    f.suspension_masks = vec![
        aot::SuspendMask { pc: 1, first: 0, dead: 1 << 3 | 1 << 4 },
        aot::SuspendMask { pc: 1, first: 32, dead: 1 << 1 | 1 << 2 | 1 << 17 },
    ].into_boxed_slice();
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        let packed = 2 | (3 << 8) | (1 << 31) | (1 << 16);
        let mask = AWAIT_READY_WINDOW as u32 | (1 << 30) | 1;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_tick(ctx, 0, 0) != OK
                || uvm_aot_await(ctx, packed, mask, AWAIT_READY_DISCARD as u32) != SCALAR_DECLINED
            { return TRAP; }
            let m = &*ctx.cast::<Machine<'_>>();
            if m.invocation.register_strings != 16 { return TRAP; }
            return uvm_aot_await(ctx, 2, 0, 0);
        }
        if uvm_aot_tick(ctx, 0, 1) != OK
            || uvm_aot_await(ctx, packed, mask, AWAIT_READY_DISCARD as u32) != OK
        { return TRAP; }
        let m = &*ctx.cast::<Machine<'_>>();
        if m.invocation.register_strings != 4 || m.registers[4].is_none()
            || [3, 33, 34, 49].iter().any(|&i| m.registers[i].is_some())
            || !matches!(m.registers[2], Some(Value::Undefined))
        { return TRAP; }
        uvm_aot_return(ctx, 1)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    let mut native = NativeState::default();
    let mut metrics = Metrics::default();
    let mut inputs = vec![Value::Bool(true); 50];
    inputs[1] = Value::String("live".into());
    for i in [3, 33, 34, 49] { inputs[i] = Value::String("old".into()); }
    execute_arguments(&package.functions, 0, &inputs, &[], &[], &mut [], &mut [], 0,
        &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi)).unwrap();
    let completion = native.asynchronous.tasks[0].completion.clone();
    poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
    assert!(matches!(async_state::settlement(&completion),
        async_state::Settlement::Fulfilled(Value::String(value)) if value.as_str() == "live"));
}

#[cfg(test)]
#[test]
fn owner_list_clears_the_listed_slots_and_a_queued_await_clears_the_full_mask() {
    use crate::tests::{function, instruction};
    static MASKS: &[aot::SuspendMask] = &[
        aot::SuspendMask { pc: 1, first: 0, dead: 1 << 3 | 1 << 4 },
        aot::SuspendMask { pc: 1, first: 32, dead: 1 << 1 | 1 << 2 | 1 << 27 },
    ];
    static LISTED: aot::FixedFunction = aot::FixedFunction {
        instructions: 3, handlers: &[], catches: &[], suspensions: MASKS, owners: &[9, 3, 33, 34, 59],
    };
    const _: () = assert!(LISTED.valid_suspensions(60) && !LISTED.valid_suspensions(59));
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        let list = AWAIT_READY_OWNERS as u32 | 4 << 16 | 1;
        if uvm_aot_resume_pc(ctx) == 0 {
            // The initial call queues itself. No slot of the list is dead here.
            if uvm_aot_tick(ctx, 0, 0) != OK { return TRAP; }
            return uvm_aot_await(ctx, 2, 0, list);
        }
        if uvm_aot_tick(ctx, 0, 1) != OK || uvm_aot_await(ctx, 2, 0, list) != OK { return TRAP; }
        let m = &*ctx.cast::<Machine<'_>>();
        let listed = m.functions[0].fixed.is_some();
        // The list leaves out slot 4, because a number owns nothing.
        if m.registers[4].is_some() != listed || m.invocation.register_strings != 4
            || [3, 33, 34, 59].iter().any(|&i| m.registers[i].is_some())
            || !matches!(m.registers[2], Some(Value::Bool(true)))
        { return TRAP; }
        uvm_aot_return(ctx, 1)
    }
    for fixed in [None, Some(&LISTED)] {
        let mut f = function(vec![
            instruction(42, 2, 0, 0), instruction(42, 2, 0, 0), instruction(16, 1, 0, 0),
        ], 60);
        f.arity = 60;
        f.is_async = true;
        f.suspension_masks = MASKS.into();
        f.fixed = fixed;
        let mut package = crate::tests::fixture();
        package.functions = vec![f];
        let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
        let mut native = NativeState::default();
        let mut metrics = Metrics::default();
        let mut inputs = vec![Value::Bool(true); 60];
        inputs[1] = Value::String("live".into());
        inputs[4] = Value::Number(4.0);
        for i in [3, 33, 34, 59] { inputs[i] = Value::String("old".into()); }
        execute_arguments(&package.functions, 0, &inputs, &[], &[], &mut [], &mut [], 0,
            &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi)).unwrap();
        let completion = native.asynchronous.tasks[0].completion.clone();
        poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
        assert!(matches!(async_state::settlement(&completion),
            async_state::Settlement::Fulfilled(Value::String(value)) if value.as_str() == "live"));
    }
}

#[cfg(test)]
#[test]
fn compact_discard_await_retains_the_last_charged_slot_and_drops_the_old_result() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![
        instruction(42, 1, 0, 0), instruction(42, 55, 0, 0), instruction(16, 50, 0, 0),
    ], 56);
    f.arity = 56;
    f.is_async = true;
    f.suspension_masks = vec![
        aot::SuspendMask { pc: 1, first: 0, dead: 1 << 3 },
        aot::SuspendMask { pc: 1, first: 32, dead: 1 << 1 },
    ].into_boxed_slice();
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_tick(ctx, 0, 0) != OK { return TRAP; }
            return uvm_aot_await(ctx, 1, 0, 0);
        }
        // Release slots 3 and 33, overwrite 55, scan through 50.
        let packed = 55 | (3 << 8) | (52 << 16);
        let mask = AWAIT_READY_WINDOW as u32 | 1;
        if uvm_aot_tick(ctx, 0, 1) != OK
            || uvm_aot_await(ctx, packed, mask, AWAIT_READY_DISCARD as u32) != OK
        { return TRAP; }
        let m = &*ctx.cast::<Machine<'_>>();
        if m.invocation.register_strings != 4 || m.registers[3].is_some() || m.registers[33].is_some()
            || !matches!(m.registers[55], Some(Value::Undefined))
        { return TRAP; }
        uvm_aot_return(ctx, 50)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    let mut native = NativeState::default();
    let mut metrics = Metrics::default();
    let mut inputs = vec![Value::Bool(true); 56];
    inputs[50] = Value::String("live".into());
    for i in [3, 33, 55] { inputs[i] = Value::String("old".into()); }
    execute_arguments(&package.functions, 0, &inputs, &[], &[], &mut [], &mut [], 0,
        &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi)).unwrap();
    let completion = native.asynchronous.tasks[0].completion.clone();
    poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
    assert!(matches!(async_state::settlement(&completion),
        async_state::Settlement::Fulfilled(Value::String(value)) if value.as_str() == "live"));
}

#[cfg(test)]
#[test]
fn immediate_await_clears_possible_owners_and_real_suspension_uses_the_full_mask() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![
        instruction(42, 2, 0, 0), instruction(42, 2, 3, 0), instruction(16, 2, 0, 0),
    ], 50);
    f.arity = 50;
    f.is_async = true;
    f.suspension_masks = vec![
        aot::SuspendMask { pc: 0, first: 0, dead: 1 },
        aot::SuspendMask { pc: 1, first: 0, dead: 1 << 3 | 1 << 4 },
        aot::SuspendMask { pc: 1, first: 32, dead: 1 << 1 | 1 << 2 | 1 << 17 },
    ].into_boxed_slice();
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        let resume = uvm_aot_resume_pc(ctx);
        if resume == 0 {
            if uvm_aot_tick(ctx, 0, 0) != OK { return TRAP; }
            return uvm_aot_await(ctx, 2, 0, 0);
        }
        if resume == 1 {
            if uvm_aot_tick(ctx, 0, 1) != OK { return TRAP; }
            let packed = 3 | (3 << 8) | (1 << 31) | (1 << 16);
            let mask = AWAIT_READY_WINDOW as u32 | (1 << 30) | 1;
            let status = uvm_aot_await(ctx, 2, packed, mask);
            if status != OK { return status; }
        }
        let m = &*ctx.cast::<Machine<'_>>();
        if m.invocation.register_strings != 4
            || [3, 33, 34, 49].iter().any(|&i| m.registers[i].is_some())
            || m.registers[4].is_none() != (resume == 2)
            || !matches!(m.registers[1], Some(Value::String(_)))
        { return TRAP; }
        uvm_aot_return(ctx, 2)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    for delayed in [false, true] {
        let mut native = NativeState::default();
        let mut metrics = Metrics::default();
        let promise = native.asynchronous.promise().unwrap();
        let output = native.values.new_array(Vec::new(), 0).unwrap();
        let mut inputs = vec![Value::Bool(true); 50];
        inputs[1] = Value::String("live".into());
        inputs[3] = Value::Promise(promise.clone());
        for i in [33, 34, 49] { inputs[i] = Value::String("old".into()); }
        if !delayed { async_state::settle(&promise, output.clone(), false); }
        execute_arguments(&package.functions, 0, &inputs, &[], &[], &mut [], &mut [],
            0, &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi)).unwrap();
        let completion = native.asynchronous.tasks[0].completion.clone();
        poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
        if delayed {
            assert_eq!(native.asynchronous.tasks.len(), 1);
            async_state::settle(&promise, output.clone(), false);
            poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
        }
        assert!(matches!(async_state::settlement(&completion),
            async_state::Settlement::Fulfilled(value) if value == output));
    }
}

#[cfg(test)]
#[test]
fn mixed_await_requires_first_spill_and_keeps_the_live_owner_across_sites() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![
        instruction(42, 2, 0, 0), instruction(42, 2, 0, 0), instruction(16, 1, 0, 0),
    ], 3);
    f.is_async = true;
    f.arity = 2;
    f.suspension_masks = vec![
        aot::SuspendMask { pc: 0, first: 0, dead: 4 },
        aot::SuspendMask { pc: 1, first: 0, dead: 4 },
    ].into_boxed_slice();
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        let ready = AWAIT_READY_KEEP_ROOTS as u32;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_tick(ctx, 0, 0) != OK || uvm_aot_await(ctx, 2, 0, ready) != SCALAR_DECLINED {
                return TRAP;
            }
            return uvm_aot_await(ctx, 2, 0, 0);
        }
        if uvm_aot_tick(ctx, 0, 1) != OK || uvm_aot_await(ctx, 2, 0, ready) != OK {
            return TRAP;
        }
        let frame = &*ctx.cast::<Machine<'_>>();
        if frame.resume != 2 || frame.failure_pc() != 2
            || !matches!(frame.registers[2], Some(Value::Bool(true))) { return TRAP; }
        uvm_aot_return(ctx, 1)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    let mut native = NativeState::default();
    let mut metrics = Metrics::default();
    let owner = native.values.new_array(Vec::new(), 0).unwrap();
    execute_arguments(&package.functions, 0, &[Value::Bool(true), owner.clone()],
        &[], &[], &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native,
        &package.assets, Some(&abi)).unwrap();
    let completion = native.asynchronous.tasks[0].completion.clone();
    let before = native.asynchronous.counts();
    poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
    assert_eq!(native.asynchronous.counts(), (before.0, before.1 + 3));
    assert!(native.asynchronous.tasks.is_empty());
    assert!(matches!(async_state::settlement(&completion),
        async_state::Settlement::Fulfilled(value) if value == owner));
}

#[cfg(test)]
#[test]
fn repeat_await_window_preserves_turn_limits_control_and_gc() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![instruction(42, 1, 0, 0), instruction(16, 0, 0, 0)], 2);
    f.arity = 1;
    f.is_async = true;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_tick(ctx, 0, 0) != OK { return TRAP; }
            return uvm_aot_await(ctx, 1, 0, 0);
        }
        let mode = AWAIT_READY_DISCARD;
        for _ in 0..3 {
            if uvm_aot_tick(ctx, 0, 0) != OK || uvm_aot_await(ctx, 1, 0, mode as u32) != OK {
                return TRAP;
            }
        }
        if uvm_aot_tick(ctx, 0, 0) != OK { return TRAP; }
        let m = &mut *ctx.cast::<Machine<'_>>();
        let jobs = m.turn_jobs;
        let before = m.native.asynchronous.counts();
        if !m.repeat_admitted { return TRAP; }
        // Refusals must leave this same job, position and input available.
        m.turn_jobs = 0;
        if m.await_repeat_fast(1, 0, mode) { return TRAP; }
        m.turn_jobs = jobs;
        let control = std::mem::take(&mut m.native.system.control);
        m.native.system.control.cancel();
        if m.await_repeat_fast(1, 0, mode) { return TRAP; }
        m.native.system.control.expire();
        if m.await_repeat_fast(1, 0, mode) { return TRAP; }
        m.native.system.control = control;
        m.repeat_admitted = false;
        m.native.asynchronous.gc_requested.set(true);
        if m.await_repeat_fast(1, 0, mode) { return TRAP; }
        m.native.asynchronous.gc_requested.set(false);
        m.repeat_admitted = true;
        m.native.async_due = Some(platform::AsyncCheckpointDue::constant(true));
        if m.await_repeat_fast(1, 0, mode) || m.native.asynchronous.counts() != before
            || m.turn_jobs != jobs || m.failure_pc() != 0 { return TRAP; }
        // The real bridge checks the due platform and leaves no cached window.
        if uvm_aot_await(ctx, 1, 0, mode as u32) != OK { return TRAP; }
        let m = &*ctx.cast::<Machine<'_>>();
        if m.repeat_admitted || m.native.asynchronous.counts() != (before.0, before.1 + 2)
            || m.turn_jobs != jobs - 1 || m.failure_pc() != 1 { return TRAP; }
        uvm_aot_return(ctx, 0)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    let mut native = NativeState::default();
    let mut metrics = Metrics::default();
    execute_arguments(
        &package.functions, 0, &[Value::Bool(true)], &[], &[], &mut [], &mut [],
        0, &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi),
    ).unwrap();
    let before = native.asynchronous.counts();
    poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
    assert_eq!(native.asynchronous.counts(), (before.0, before.1 + 9));
    assert!(native.asynchronous.tasks.is_empty());
}

#[cfg(test)]
#[test]
fn discard_await_transfers_between_sites_and_releases_old_payloads() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![
        instruction(42, 1, 0, 0),
        instruction(42, 2, 0, 0),
        instruction(16, 0, 0, 0),
    ], 4);
    f.arity = 4;
    f.suspension_masks = vec![aot::SuspendMask { pc: 1, first: 0, dead: 8 }].into_boxed_slice();
    f.is_async = true;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        let mode = AWAIT_READY_DISCARD as u32;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_tick(ctx, 0, 0) != OK || uvm_aot_await(ctx, 1, 0, mode) != SCALAR_DECLINED {
                return TRAP;
            }
            return uvm_aot_await(ctx, 1, 0, 0);
        }
        for step in 0..4 {
            if uvm_aot_tick(ctx, 0, 0) != OK || uvm_aot_await(ctx, 1, 0, mode) != OK {
                return TRAP;
            }
            let frame = &*ctx.cast::<Machine<'_>>();
            if step >= 2 && !frame.repeat_admitted { return TRAP; }
        }
        // A different ready site must release its old managed destination
        // and all dead roots before the next iteration, even without a spill.
        if uvm_aot_tick(ctx, 0, 1) != OK || uvm_aot_await(ctx, 2, 0, mode) != OK {
            return TRAP;
        }
        let frame = &*ctx.cast::<Machine<'_>>();
        if frame.invocation.register_strings != 0 || frame.registers[3].is_some()
            || frame.repeat_admitted
            || !matches!(frame.registers[2], Some(Value::Undefined)) || frame.resume != 2
        {
            return TRAP;
        }
        uvm_aot_return(ctx, 0)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    let mut native = NativeState::default();
    let mut metrics = Metrics::default();
    execute_arguments(
        &package.functions, 0, &[Value::Bool(true), Value::Null,
            Value::String("old".into()), Value::String("dead".into())], &[], &[], &mut [], &mut [],
        0, &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi),
    ).unwrap();
    assert!(native.asynchronous.tasks[0].waiting.is_none());
    let completion = native.asynchronous.tasks[0].completion.clone();
    let before = native.asynchronous.counts();
    poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
    assert_eq!(native.asynchronous.counts(), (before.0, before.1 + 11));
    assert!(native.asynchronous.tasks.is_empty());
    assert!(matches!(async_state::settlement(&completion),
        async_state::Settlement::Fulfilled(Value::Bool(true))));
}

#[test]
fn owner_job_keeps_one_reference_per_mutable_capture_until_frame_release() {
    use crate::tests::{function, instruction};
    let mut target = function(vec![instruction(16, 2, 0, 0)], 4);
    target.arity = 3;
    target.captures = 2;
    let cell = crate::variable::CellRef::new(Value::Bool(false));
    let root = async_state::Callable::Cells {
        function: 0, first: cell.clone(), second: Some(cell.clone()),
    };
    let mut args = [Value::String("arg".into())];
    let mut slots = Vec::new();
    assert_eq!(Machine::fill_job_slots(&target, &root, false, &mut args, &mut slots), 3);
    assert_eq!(crate::variable::CellRef::strong_count(&cell), 5);
    assert!(matches!(args[0], Value::Undefined));
    assert!(matches!(&slots[2], Some(Value::String(s)) if s.as_str() == "arg"));
    assert!(slots[3].is_none());
    drop(root);
    if let Some(Value::Cell(first)) = &slots[0] {
        *first.borrow_mut() = Value::Bool(true);
    }
    assert!(matches!(&slots[1], Some(Value::Cell(second)) if matches!(*second.borrow(), Value::Bool(true))));
    slots.clear();
    assert_eq!(crate::variable::CellRef::strong_count(&cell), 1);
}

#[cfg(test)]
#[test]
fn synchronous_owner_jobs_share_only_empty_storage_and_keep_order_depth_and_results() {
    owner_job_reuse(false);
}

#[test]
fn async_reactions_preserve_identity_rejection_and_callback_root_lifetimes() {
    owner_job_reuse(true);
}

#[cfg(test)]
fn owner_job_reuse(asynchronous: bool) {
    use crate::tests::{function, instruction};
    use crate::async_state::{Callable, ReactionAction, Settlement};
    thread_local! {
        static SEEN: std::cell::RefCell<Vec<(usize, usize, usize, u32, bool)>> = const { std::cell::RefCell::new(Vec::new()) };
    }
    let mut f = function(vec![instruction(16, 2, 0, 0)], 6);
    f.is_async = asynchronous;
    f.receives_this = true;
    f.captures = 1;
    f.arity = 3;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        let m = &mut *ctx.cast::<Machine<'_>>();
        let Some(Value::Number(which)) = m.registers[0] else { return TRAP };
        let clean = m.registers[3..].iter().all(Option::is_none)
            && matches!(m.registers[1], Some(Value::Undefined))
            && m.native.asynchronous.depth == 1 && m.turn_jobs == 0;
        SEEN.with(|seen| seen.borrow_mut().push((
            which as usize, m.registers.as_ptr() as usize, m.invocation.register_strings, m.call_depth(), clean,
        )));
        // Ensure that the next callback cannot see this internal root.
        m.registers[4] = Some(Value::String("discard".into()));
        if which == 2.0 { uvm_aot_throw(ctx, 2) } else { uvm_aot_return(ctx, 2) }
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    let mut native = NativeState::default();
    let scheduler = &mut native.asynchronous;
    let mut promises = Vec::new();
    let jobs = if asynchronous { 3 } else { 4 };
    for i in 0..jobs {
        let callback = scheduler.callable(Callable::closure(0, &[Some(Value::Number(i as f64))])).unwrap();
        if i == 3 {
            scheduler.timers.add_frame(callback).unwrap();
            scheduler.begin_frame(42.);
        } else {
            let waiting = scheduler.settled_promise(Value::String("ok".into()), false).unwrap();
            let completion = scheduler.promise().unwrap();
            if i == 2 { completion.borrow_mut().mark_handled(); }
            scheduler.reaction(waiting, ReactionAction::Then {
                fulfilled: callback, rejected: Value::Undefined, completion: completion.clone(),
            }).unwrap();
            promises.push(completion);
        }
    }
    poll(&package, &mut [], &mut [], 0, &mut Metrics::default(), &mut 0, &mut native, Some(&abi)).unwrap();
    for (index, promise) in promises.iter().enumerate() {
        match async_state::settlement(promise) {
            Settlement::Fulfilled(Value::String(v)) if index != 2 => assert_eq!(v.as_str(), "ok"),
            Settlement::Rejected(Value::String(v)) if index == 2 => assert_eq!(v.as_str(), "ok"),
            _ => panic!("unexpected owner job outcome"),
        }
    }
    let seen = SEEN.with(|v| v.take());
    assert_eq!(seen.len(), jobs);
    for (i, &(which, _, strings, depth, clean)) in seen.iter().enumerate() {
        assert_eq!((which, strings, depth, clean), (i, if i == 3 { 0 } else { 2 }, 2, true));
    }
    assert_eq!(seen[0].1, seen[1].1);
    assert_eq!(seen[1].1, seen[2].1);
    assert_eq!(native.asynchronous.depth, 0);
    assert!(native.asynchronous.closures.iter().all(|c| c.strong_count() == 0));
}

#[cfg(test)]
#[test]
fn finally_quota_failure_after_a_successful_job_keeps_the_owner_position() {
    use crate::tests::{function, instruction};
    use crate::async_state::{Callable, ReactionAction};
    let mut package = crate::tests::fixture();
    let f = function(vec![instruction(16, 0, 0, 0)], 1);
    let mut callback = function(vec![instruction(16, 0, 0, 0)], 1);
    callback.name = "completed_callback".into();
    callback.captures = 1;
    callback.arity = 1;
    package.functions = vec![f, callback];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        crate::aot::uvm_aot_return(ctx, 0)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry, entry]) };
    let mut native = NativeState::default();
    let scheduler = &mut native.asynchronous;
    let callback = scheduler.callable(Callable::Function {
        function: 1, captures: vec![Value::Number(4.)],
    }).unwrap();
    let waiting = scheduler.settled_promise(Value::Null, false).unwrap();
    let completion = scheduler.promise().unwrap();
    scheduler.reaction(waiting.clone(), ReactionAction::Finally { callback, completion }).unwrap();
    // Root the full quota, including the input which the reaction consumes.
    let _keep = (2..async_state::MAX_ASYNC).map(|_| scheduler.promise().unwrap()).collect::<Vec<_>>();
    let err = poll(&package, &mut [], &mut [], 0, &mut Metrics::default(), &mut 0, &mut native, Some(&abi)).unwrap_err();
    assert!(matches!(err.error, ExecutionError::Trap(ref message) if message.contains("live promise limit")));
    assert_eq!((err.function.as_str(), err.pc), ("test", 0));
    assert_eq!(native.asynchronous.depth, 0);
}

#[cfg(test)]
#[test]
fn sparse_resumes_share_empty_storage_across_completion_and_throw() {
    use crate::tests::{function, instruction};
    thread_local! {
        static SEEN: std::cell::RefCell<Vec<usize>> = const { std::cell::RefCell::new(Vec::new()) };
    }
    let mut f = function(vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)], 20);
    f.is_async = true;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        let m = &*ctx.cast::<Machine<'_>>();
        if m.resume_pc() != 1 || m.registers.iter().flatten().count() != 2
            || m.invocation.register_strings != 4 { return TRAP; }
        SEEN.with(|seen| seen.borrow_mut().push(m.registers.as_ptr() as usize));
        if matches!(m.registers[1], Some(Value::Bool(false))) {
            uvm_aot_throw(ctx, 1)
        } else { uvm_aot_return(ctx, 1) }
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    let mut scratch = EntryScratch::default();
    let spare = Vec::<Option<Value>>::with_capacity(24);
    let address = spare.as_ptr() as usize;
    scratch.save(spare.into(), Vec::new());
    let mut native = NativeState::default();
    let scheduler = &mut native.asynchronous;
    let mut results = Vec::new();
    for (i, result) in [false, true].into_iter().enumerate() {
        let mut values = vec![None; 20];
        values[1] = Some(Value::String("old".into()));
        values[10 + i] = Some(Value::String("live".into()));
        let completion = scheduler.promise().unwrap();
        completion.borrow_mut().mark_handled();
        results.push(completion.clone());
        let waiting = scheduler.settled_promise(Value::Bool(result), false).unwrap();
        let (registered_order, ready_order) = scheduler.register_wait(&waiting);
        scheduler.enqueue_await(async_state::Task {
            function: 0, pc: 1, await_pc: 0, destination: 1, completion,
            registers: async_state::SavedRegisters::suspend(values, true, 7),
            waiting: Some(waiting), registered_order, ready_order,
        });
    }
    poll_with_scratch(&package, &mut [], &mut [], 0, &mut Metrics::default(), &mut 0,
        &mut native, Some(&abi), &mut scratch).unwrap();
    assert_eq!(SEEN.with(|seen| seen.take()), [address, address]);
    let spare = &scratch.0.as_ref().unwrap().slots;
    assert!(spare.is_empty());
    assert_eq!(spare.as_ptr() as usize, address);
    assert!(matches!(async_state::settlement(&results[0]), async_state::Settlement::Rejected(Value::Bool(false))));
    assert!(matches!(async_state::settlement(&results[1]), async_state::Settlement::Fulfilled(Value::Bool(true))));
}

#[cfg(test)]
#[test]
fn timer_owner_reuses_first_ready_await_and_releases_the_callback_before_resume() {
    use crate::tests::{function, instruction};
    thread_local! {
        static SEEN: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }
    let mut f = function(vec![instruction(42, 3, 0, 0), instruction(16, 0, 0, 0)], 4);
    f.is_async = true;
    f.receives_this = true;
    f.captures = 1;
    f.arity = 3;
    let mut package = crate::tests::fixture();
    package.functions = vec![f];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        let m = &*ctx.cast::<Machine<'_>>();
        SEEN.with(|address| address.set(m.registers.as_ptr() as usize));
        if m.call_depth() != 2 || m.native.asynchronous.depth != 1
            || m.native.asynchronous.closures[0].strong_count() != 1
            || !matches!(m.registers[1], Some(Value::Undefined))
            || !matches!((&m.registers[0], &m.registers[2]),
                (Some(Value::Bool(false)), Some(Value::Undefined))
                | (Some(Value::Bool(true)), Some(Value::Number(42.))))
        {
            return TRAP;
        }
        // An animation leaves an extra payload in r2. Exercise both the
        // single-release form and the ordinary table-based timer path.
        let compact = matches!(m.registers[0], Some(Value::Bool(true)));
        let (dest, mask) = if compact {
            (3 | (2 << 8) | (1 << 16), AWAIT_READY_WINDOW as u32)
        } else { (3, 0) };
        if uvm_aot_tick(ctx, 0, 0) != OK
            || uvm_aot_await(ctx, dest, mask, AWAIT_READY_DISCARD as u32) != OK
        {
            return TRAP;
        }
        let m = &*ctx.cast::<Machine<'_>>();
        #[cfg(not(any(feature = "threading", feature = "profiling")))]
        if compact && !m.repeat_admitted {
            return TRAP;
        }
        if compact && (m.registers[2].is_some() || !matches!(m.registers[3], Some(Value::Undefined))) {
            return TRAP;
        }
        if m.call_depth() != 1 || m.native.asynchronous.depth != 0
            || m.native.asynchronous.closures[0].strong_count() != 0
            || !m.native.asynchronous.repeat_ready() || m.turn_jobs != 1022
        {
            return TRAP;
        }
        uvm_aot_return(ctx, 0)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    let mut scratch = EntryScratch::default();
    let slots = Vec::<Option<Value>>::with_capacity(8);
    let address = slots.as_ptr() as usize;
    scratch.save(slots.into(), Vec::new());
    for frame in [false, true] {
        let mut native = NativeState::default();
        let scheduler = &mut native.asynchronous;
        let callback = scheduler.callable(async_state::Callable::Function {
            function: 0, captures: vec![Value::Bool(frame)],
        }).unwrap();
        if frame {
            scheduler.timers.add_frame(callback).unwrap();
            scheduler.begin_frame(42.);
        } else {
            scheduler.timers.add(callback, 1., false).unwrap();
            scheduler.timers.expire();
        }
        poll_with_scratch(&package, &mut [], &mut [], 0, &mut Metrics::default(), &mut 0,
            &mut native, Some(&abi), &mut scratch).unwrap();
        assert_eq!(SEEN.with(|v| v.get()), address);
        let slots = &scratch.0.as_ref().unwrap().slots;
        assert!(slots.is_empty());
        assert_eq!(slots.as_ptr() as usize, address);
        assert!(native.asynchronous.tasks.is_empty());
        assert!(native.asynchronous.timer_root.is_none());
        assert_eq!(native.asynchronous.allocations, 2);
    }
}

#[cfg(test)]
#[test]
fn timer_owner_transfers_slots_on_real_suspension_and_checks_the_live_promise_limit() {
    use crate::tests::{function, instruction};
    let mut timer = function(vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)], 2);
    timer.is_async = true;
    timer.captures = 1;
    timer.arity = 1;
    let mut package = crate::tests::fixture();
    package.functions = vec![timer];
    unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_tick(ctx, 0, 0) != OK { return TRAP; }
            return uvm_aot_await(ctx, 1, 0, 0);
        }
        let m = &*ctx.cast::<Machine<'_>>();
        if !matches!(m.registers[1], Some(Value::Bool(true))) { return TRAP; }
        uvm_aot_return(ctx, 1)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
    for full in [false, true] {
        let mut native = NativeState::default();
        let scheduler = &mut native.asynchronous;
        let pending = scheduler.promise().unwrap();
        let callback = scheduler.callable(async_state::Callable::Function {
            function: 0, captures: vec![Value::Promise(pending.clone())],
        }).unwrap();
        scheduler.timers.add(callback, 1., false).unwrap();
        scheduler.timers.expire();
        let _keep = (1..if full { async_state::MAX_ASYNC } else { 1 })
            .map(|_| scheduler.promise().unwrap()).collect::<Vec<_>>();
        let before = scheduler.allocations;
        let mut scratch = EntryScratch::default();
        scratch.save(Vec::<Option<Value>>::with_capacity(2).into(), Vec::new());
        let outcome = poll_with_scratch(&package, &mut [], &mut [], 0, &mut Metrics::default(),
            &mut 0, &mut native, Some(&abi), &mut scratch);
        assert!(native.asynchronous.timer_root.is_none());
        assert_eq!(native.asynchronous.depth, 0);
        if full {
            assert!(matches!(outcome.unwrap_err().error, ExecutionError::Trap(ref message)
                if message.contains("live promise limit")));
            assert_eq!(native.asynchronous.allocations, before);
            assert!(native.asynchronous.tasks.is_empty());
        } else {
            outcome.unwrap();
            assert_eq!(native.asynchronous.allocations, before + 1);
            assert_eq!(native.asynchronous.tasks.len(), 1);
            // The scheduler owns the detached frame until the Promise settles.
            assert!(scratch.0.is_none());
            async_state::settle(&pending, Value::Bool(true), false);
            poll(&package, &mut [], &mut [], 0, &mut Metrics::default(),
                &mut 0, &mut native, Some(&abi)).unwrap();
            assert!(native.asynchronous.tasks.is_empty());
        }
    }
}

#[cfg(test)]
#[test]
fn private_dense_frames_charge_only_surviving_payloads() {
    use crate::tests::{function, instruction};
    let mut f = function(vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)], 16);
    f.is_async = true;
    f.suspension_masks = vec![aot::SuspendMask { pc: 0, first: 0, dead: 0b101 }].into_boxed_slice();
    let mut native = NativeState::default();
    let parent = native.asynchronous.promise().unwrap();
    assert!(native.asynchronous.start_private(&parent));
    accounting_tests::with_function(&mut native, &[], &[], &[f], |m| {
        m.completion = Some(parent);
        m.retained_storage = Some(0);
        m.set_registers(vec![None; 47].into());
        m.assign(0, Value::Bool(true)).unwrap();
        m.assign(2, Value::String("temporary".into())).unwrap();
        assert!(m.park_dense_pair(1, 0));
        let first = &m.native.asynchronous.tasks[0].registers;
        assert_eq!(first.direct_bytes(), 0);
        assert!(matches!(first, async_state::SavedRegisters::Dense(slots, 0)
            if slots[0].is_none() && slots[2].is_none() && matches!(slots[1], Some(Value::Bool(true)))));
        assert_eq!(m.retained_storage, Some(0));
        assert_eq!(m.invocation.register_strings, 0);

        m.native.asynchronous.join_private();
        m.turn_jobs = 1;
        m.set_registers(vec![None; 16].into());
        m.assign(0, Value::Undefined).unwrap();
        let data = Value::Buffer(Rc::from(vec![1u8; 33_000]));
        for slot in 2..=4 { m.assign(slot, data.clone()).unwrap(); }
        assert!(m.park_dense_pair(1, 0));
        // Two live aliases exceed the dense u16 byte-count sentinel.
        assert_eq!(m.invocation.register_strings, 0);
        assert_eq!(m.retained_storage, Some(66_000));
        assert_eq!(m.native.asynchronous.tasks[1].registers.direct_bytes(), 66_000);
        assert_eq!(m.native.asynchronous.storage_bound(), 66_000);
        assert_eq!(m.native.asynchronous.storage_bytes(), 66_000);
    });
}

#[cfg(test)]
#[test]
fn private_join_uses_one_identity_until_the_child_needs_a_real_result() {
    use crate::tests::{function, instruction};
    let mut parent = function(vec![
        instruction(42, 1, 0, 0), instruction(41, 2, 1, 1 << 16),
        instruction(42, 3, 2, 0), instruction(16, 3, 0, 0),
    ], 4);
    parent.is_async = true;
    parent.arity = 1;
    parent.suspension_masks = vec![
        aot::SuspendMask { pc: 2, first: 0, dead: 1 << 2 },
    ].into_boxed_slice();
    let mut child = function(vec![instruction(42, 1, 0, 0), instruction(16, 1, 0, 0)], 2);
    child.is_async = true;
    child.arity = 1;
    child.suspension_masks = vec![aot::SuspendMask { pc: 0, first: 0, dead: 1 }].into_boxed_slice();
    let mut package = crate::tests::fixture();
    package.functions = vec![parent, child];
    unsafe extern "C" fn run_child(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_tick(ctx, 1, 0) != OK { return TRAP; }
            let m = &mut *ctx.cast::<Machine<'_>>();
            // This test covers the queued transfer of both frames.
            m.native.asynchronous.withhold_turn();
            if matches!(m.registers.first(), Some(Some(Value::Number(_)))) {
                return uvm_aot_return(ctx, 0);
            }
            if m.registers.len() == 47 {
                if m.registers.is_child() || !m.registers.exact_frame() { return TRAP; }
                // Ready-only proof misses on entry. Spilled input must
                // survive in the resume slot even when its source is dead.
                if uvm_aot_await(ctx, 1, 0, AWAIT_READY_ONLY as u32) != SCALAR_DECLINED { return TRAP; }
            } else if m.registers.len() == 54 {
                if !m.registers.is_child() { return TRAP; }
                m.registers[53] = Some(Value::Bool(true));
            }
            return uvm_aot_await(ctx, 1, 0, 0);
        }
        let m = &*ctx.cast::<Machine<'_>>();
        if m.native.asynchronous.tasks.len() != 1 || !m.native.asynchronous.finishing_private(
            m.completion.as_ref().unwrap()) { return TRAP; }
        if m.registers.len() == 54 && !matches!(m.registers[53], Some(Value::Bool(true))) {
            return TRAP;
        }
        // Both spill masks must have run before the child resumes.
        if m.registers.len() == 47 && m.registers[0].is_some() { return TRAP; }
        if matches!(m.registers.len(), 47 | 54) && !matches!(&m.native.asynchronous.tasks[0].registers,
            async_state::SavedRegisters::Dense(slots, _) if slots.len() == 29 && slots[2].is_none())
        { return TRAP; }
        if matches!(m.registers[1], Some(Value::Bool(false))) { uvm_aot_throw(ctx, 1) }
        else { uvm_aot_return(ctx, 1) }
    }
    unsafe extern "C" fn run_parent(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        match uvm_aot_resume_pc(ctx) {
            0 => {
                if uvm_aot_tick(ctx, 0, 0) != OK { return TRAP; }
                uvm_aot_await(ctx, 1, 0, 0)
            }
            1 => {
                // A prior synchronous call can leave enough room for a
                // wide child. Exercise that suffix, one that grows the arena
                // and the owned frame of a child that would outgrow it.
                let m = &mut *ctx.cast::<Machine<'_>>();
                if m.functions[1].registers == 54 {
                    let Ok((caller, _, _)) = m.registers.enter_callback(96) else { return TRAP; };
                    m.registers.leave(caller);
                    m.publish_invocation();
                }
                if uvm_aot_tick(ctx, 0, 1) != OK
                    || uvm_aot_async_call(ctx, 2, PRIVATE_ASYNC_CALL as u32 | 1, 1 << 16) != OK
                    || uvm_aot_tick(ctx, 0, 2) != OK { return TRAP; }
                let m = &*ctx.cast::<Machine<'_>>();
                let jobs = &m.native.asynchronous;
                if !jobs.joining_private() || jobs.promises.len() != 1 || jobs.promise_count() != 2 {
                    return TRAP;
                }
                let frame = jobs.tasks.front().map(|t| &t.registers);
                if m.functions[1].registers == 54 && !matches!(frame,
                    Some(async_state::SavedRegisters::Sparse { last: 53, slots, .. }) if slots.len() == 2)
                { return TRAP; }
                if m.functions[1].registers == 47 && !matches!(frame,
                    Some(async_state::SavedRegisters::Dense(slots, _)) if slots.len() == 47)
                { return TRAP; }
                let result = if m.functions[1].registers == 47 {
                    // Compiled parents also carry a packed immediate window.
                    uvm_aot_await(ctx, 3, 2 | (2 << 8), AWAIT_READY_WINDOW as u32 | (1 << 30))
                } else { uvm_aot_await(ctx, 3, 2, 0) };
                if result == OK { uvm_aot_return(ctx, 3) } else { result }
            }
            3 => uvm_aot_return(ctx, 3),
            _ => TRAP,
        }
    }
    let abi = unsafe { CompiledProgram::new(0, vec![run_parent, run_child]) };
    for (width, input) in [
        (2, Value::Bool(true)), (48, Value::Bool(true)), (48, Value::Bool(false)),
        (2, Value::Number(-0.0)), (48, Value::Number(7.25)),
        (2, Value::String("payload".into())), (48, Value::String("wide".into())),
        (54, Value::Bool(true)), (54, Value::Bool(false)), (54, Value::String("shared".into())),
        (47, Value::Bool(true)), (47, Value::Bool(false)), (47, Value::String("owned".into())),
        (47, Value::Primitive(7, primitives::Bits(9_007_199_254_740_993))),
        (47, Value::Null), (47, Value::Undefined),
    ] {
        package.functions[0].registers = if matches!(width, 47 | 54) { 29 } else { 4 };
        package.functions[1].registers = width;
        let mut native = NativeState::default();
        let mut metrics = Metrics::default();
        execute_arguments(&package.functions, 0, std::slice::from_ref(&input), &[], &[],
            &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi)).unwrap();
        let completion = native.asynchronous.tasks[0].completion.clone();
        let result = poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi));
        assert!(native.asynchronous.tasks.is_empty(), "{result:?}");
        assert_eq!(native.asynchronous.promise_count(), native.asynchronous.promises.len());
        #[cfg(feature = "profiling")]
        {
            let profile = &native.asynchronous.await_profile;
            let [(_, shared), (_, separate)] = profile.private_frames();
            if matches!(&input, Value::Number(_)) {
                assert_eq!((shared.count, separate.count), (0, 0));
                assert_eq!(profile.initial_sites()[2].1, None);
            } else {
                assert_eq!(profile.initial_sites()[2].1, Some((1, 0)));
                let (frame, unused) = if width == 47 { (separate, shared) } else { (shared, separate) };
                assert_eq!((frame.count, frame.later_ticks, unused.count), (1, 0, 0));
                assert_eq!(frame.width, width as u64);
                assert_eq!(frame.occupied, if width == 54 { 2 } else { 1 });
                assert!(frame.capacity >= frame.width);
                let bytes = if width == 54 {
                    2 * std::mem::size_of::<async_state::SavedSlot>()
                } else if width == 48 {
                    usize::from(matches!(&input, Value::String(_))) * std::mem::size_of::<async_state::SavedSlot>()
                } else if width == 47 || matches!(&input, Value::String(_)) {
                    width * std::mem::size_of::<Option<Value>>()
                } else { 0 };
                assert_eq!(frame.saved_bytes, bytes as u64);
            }
        }
        use async_state::Settlement::*;
        match input {
            Value::Number(expected) => {
                result.unwrap();
                assert!(matches!(async_state::settlement(&completion),
                    Fulfilled(Value::Number(value)) if value.to_bits() == expected.to_bits()));
            }
            Value::Primitive(kind, bits) => {
                result.unwrap();
                assert!(matches!(async_state::settlement(&completion),
                    Fulfilled(Value::Primitive(k, v)) if k == kind && v.0 == bits.0));
            }
            Value::Null | Value::Undefined => {
                result.unwrap();
                assert!(matches!((input, async_state::settlement(&completion)),
                    (Value::Null, Fulfilled(Value::Null)) | (Value::Undefined, Fulfilled(Value::Undefined))));
            }
            Value::Bool(false) => assert!(matches!(async_state::settlement(&completion),
                Rejected(Value::Bool(false))), "{result:?}"),
            Value::Bool(true) => {
                result.unwrap();
                assert!(matches!(async_state::settlement(&completion), Fulfilled(Value::Bool(true))));
            }
            Value::String(expected) => {
                result.unwrap();
                assert!(matches!(async_state::settlement(&completion),
                    Fulfilled(Value::String(value)) if value.as_str() == expected.as_str()));
            }
            _ => unreachable!(),
        }
    }
}

// Run package code through the native helpers, as compiled fast code would.
#[cfg(test)]
mod joined_turn {
    use super::*;
    use crate::aot::*;
    use crate::tests::{function, instruction as op};
    use std::cell::{Cell, RefCell};

    #[derive(Clone, Copy, PartialEq, Debug)]
    enum Mode { Ordinary, Withheld, Taken }
    // Function, PC, charged bytes and owners of a root that dies in the caller.
    type Event = (usize, usize, usize, usize);
    thread_local! {
        static MODE: Cell<Mode> = const { Cell::new(Mode::Ordinary) };
        static JOBS: Cell<u16> = const { Cell::new(0) };
        static TAKEN: Cell<usize> = const { Cell::new(0) };
        static TRACE: RefCell<Vec<Event>> = const { RefCell::new(Vec::new()) };
        static ROOT: RefCell<Option<crate::variable::CellRef>> = const { RefCell::new(None) };
        // Whether the arena already had room at each call of the caller, and
        // whether each child then ran in it.
        static ROOM: RefCell<Vec<bool>> = const { RefCell::new(Vec::new()) };
        static SHARED: RefCell<Vec<bool>> = const { RefCell::new(Vec::new()) };
    }
    const TRAP_NOW: u8 = 250;
    const CANCELLED_AWAIT: usize = 99;

    unsafe extern "C" fn run(ctx: *mut Context) -> i32 {
        let mut pc = uvm_aot_resume_pc(ctx) as usize;
        loop {
            let m = &mut *ctx.cast::<Machine<'_>>();
            let functions = m.functions;
            let id = m.function_id;
            let code = &functions[id].code;
            let i = &code[pc];
            m.set_failure(id, pc);
            m.account(1);
            // The caller's await runs earlier in queue order and has no
            // effect of its own there.
            if (id, pc) != (0, 2) {
                let bytes = *m.live_strings + m.invocation.register_strings + m.suspended_strings
                    + m.native.retained_storage_bytes();
                let owners = ROOT.with_borrow(|root| crate::variable::CellRef::strong_count(root.as_ref().unwrap()));
                TRACE.with_borrow_mut(|trace| trace.push((id, pc, bytes, owners)));
            }
            let mode = MODE.get();
            if (id, pc) == (1, 0) {
                SHARED.with_borrow_mut(|frames| frames.push(m.registers.is_child()));
            } else if id == 0 && i.opcode == 41 {
                let room = m.registers.fits_child(m.functions[1].registers);
                ROOM.with_borrow_mut(|calls| calls.push(room));
            }
            let status = match i.opcode {
                41 => {
                    let private = mode != Mode::Ordinary && id == 0;
                    if id == 0 && JOBS.get() != 0 { m.turn_jobs = JOBS.get(); }
                    let flags = if private { PRIVATE_ASYNC_CALL } else { 0 };
                    uvm_aot_async_call(ctx, i.a as u32, (i.b | flags) as u32, i.c as u32)
                }
                42 => {
                    if i.c == CANCELLED_AWAIT { m.native.system.control.cancel(); }
                    if id == 1 && pc == 0 && mode == Mode::Withheld { m.native.asynchronous.withhold_turn(); }
                    let before = m.native.asynchronous.turn_taken();
                    let status = uvm_aot_await(ctx, i.a as u32, i.b as u32, 0);
                    let m = &*ctx.cast::<Machine<'_>>();
                    if !before && m.native.asynchronous.turn_taken() {
                        TAKEN.set(TAKEN.get() + 1);
                        assert!(id == 1 && status != SUSPENDED);
                        assert_eq!((m.base_depth, m.resume), (0, pc + 1));
                    }
                    status
                }
                16 => return uvm_aot_return(ctx, i.a as u32),
                27 => return uvm_aot_throw(ctx, i.a as u32),
                TRAP_NOW => return m.trap("stopped"),
                _ => unreachable!(),
            };
            if status != OK { return status; }
            pc += 1;
        }
    }

    #[derive(Debug, PartialEq)]
    struct Outcome {
        trace: Vec<Event>,
        polls: usize,
        failure: Option<(String, usize)>,
        settled: Option<String>,
        instructions: u64,
        clock: u64,
        allocations: u64,
        owners: usize,
    }

    // The caller holds r0 = 7, r1 = "text", r4 = "live" and r5 = a dead cell.
    fn case(mode: Mode, child: &[crate::Instruction], width: usize, timer: bool, jobs: u16) -> Outcome {
        let mut parent = function(vec![
            op(42, 3, 0, 0), op(41, 2, 1, 2 << 16), op(42, 3, 2, 0), op(16, 3, 0, 0),
        ], 6);
        parent.arity = 6;
        parent.captures = if timer { 6 } else { 0 };
        parent.suspension_masks = vec![SuspendMask { pc: 2, first: 0, dead: 1 << 2 | 1 << 5 }].into_boxed_slice();
        let mut callee = function(child.to_vec(), width);
        callee.arity = 2;
        let mut peer = function(vec![op(42, 0, 0, 0), op(16, 0, 0, 0)], 1);
        peer.arity = 1;
        let mut package = crate::tests::fixture();
        package.functions = vec![parent, callee, peer];
        for f in &mut package.functions { f.is_async = true; }
        let abi = unsafe { CompiledProgram::new(0, vec![run; 3]) };

        let root = crate::variable::CellRef::new(Value::Null);
        ROOT.set(Some(root.clone()));
        MODE.set(mode);
        JOBS.set(jobs);
        TRACE.with_borrow_mut(Vec::clear);
        let inputs = vec![Value::Number(7.), Value::String("text".into()), Value::Null, Value::Null,
            Value::String("live".into()), Value::Cell(root.clone())];
        let (mut native, mut metrics) = (NativeState::default(), Metrics::default());
        let mut completion = None;
        if timer {
            let callback = native.asynchronous
                .callable(async_state::Callable::Function { function: 0, captures: inputs }).unwrap();
            native.asynchronous.timers.add(callback, 1., false).unwrap();
            native.asynchronous.timers.expire();
        } else {
            execute_arguments(&package.functions, 0, &inputs, &[], &[], &mut [], &mut [], 0,
                &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi)).unwrap();
            drop(inputs);
            completion = Some(native.asynchronous.tasks[0].completion.clone());
        }
        let (mut polls, mut failure) = (0, None);
        while failure.is_none() && (polls == 0 || !native.asynchronous.tasks.is_empty()) {
            polls += 1;
            assert!(polls < 16);
            failure = poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi))
                .err().map(|e| (format!("{:?} in {}", e.error, e.function), e.pc));
        }
        assert!(native.asynchronous.timer_root.is_none());
        if failure.is_none() {
            assert_eq!(native.asynchronous.promise_count(), native.asynchronous.promises.len());
        }
        let (allocations, mut clock) = native.asynchronous.counts();
        // A trap ends the mount before the caller's registration tick.
        if failure.as_ref().is_some_and(|(error, _)| error.starts_with("Trap")) { clock = 0; }
        drop(native);
        ROOT.set(None);
        Outcome {
            trace: TRACE.take(), polls, failure,
            settled: completion.map(|p| format!("{:?}", async_state::settlement(&p))),
            instructions: metrics.instructions, clock, allocations, owners: crate::variable::CellRef::strong_count(&root),
        }
    }

    #[test]
    fn joined_child_in_its_callers_turn_matches_the_queued_order() {
        let call = op(41, 3, 2, 1 << 16);
        let programs: [(&str, bool, Vec<crate::Instruction>); 11] = [
            ("scalar", true, vec![op(42, 2, 0, 0), op(42, 2, 2, 0), op(16, 2, 0, 0)]),
            ("throw", true, vec![op(42, 2, 0, 0), op(27, 2, 0, 0)]),
            ("trap", true, vec![op(42, 2, 0, 0), op(42, 2, 2, 0), op(TRAP_NOW, 0, 0, 0)]),
            ("cancel", true, vec![op(42, 2, 0, CANCELLED_AWAIT), op(16, 2, 0, 0)]),
            ("string", true, vec![op(42, 2, 0, 0), op(16, 1, 0, 0)]),
            // The peer is ahead of the child, then behind it.
            ("early peer", false, vec![call.clone(), op(42, 2, 0, 0), op(16, 2, 0, 0)]),
            ("late peer", true, vec![op(42, 2, 0, 0), call.clone(), op(42, 2, 2, 0), op(16, 2, 0, 0)]),
            ("outrun peer", true, vec![op(42, 2, 0, 0), call.clone(), op(16, 2, 0, 0)]),
            ("joined peer", true, vec![op(42, 2, 0, 0), call.clone(), op(42, 2, 3, 0), op(27, 2, 0, 0)]),
            ("adoption", true, vec![op(42, 2, 0, 0), call.clone(), op(16, 3, 0, 0)]),
            // A string operand keeps its quota on the ordinary path.
            ("string operand", false, vec![op(42, 2, 1, 0), op(16, 0, 0, 0)]),
        ];
        for (name, takes, child) in &programs {
            for width in [4, 40] {
                for timer in [false, true] {
                    for jobs in [0, 1, 2, 3] {
                        let what = format!("{name}, {width} slots, timer {timer}, {jobs} jobs");
                        let withheld = case(Mode::Withheld, child, width, timer, jobs);
                        TAKEN.set(0);
                        let taken = case(Mode::Taken, child, width, timer, jobs);
                        assert_eq!(TAKEN.get(), usize::from(*takes), "{what}");
                        assert_eq!(taken, withheld, "{what}");
                        // A real Promise differs only in its managed node.
                        let ordinary = case(Mode::Ordinary, child, width, timer, jobs);
                        assert_eq!((&taken.failure, &taken.settled, taken.polls, taken.instructions, taken.clock),
                            (&ordinary.failure, &ordinary.settled, ordinary.polls, ordinary.instructions,
                                ordinary.clock), "{what}");
                        let order = |o: &Outcome| o.trace.iter().map(|e| (e.0, e.1)).collect::<Vec<_>>();
                        assert_eq!(order(&taken), order(&ordinary), "{what}");
                    }
                }
            }
        }
    }

    // Await a scalar, then join the same child four times. Return what each
    // call found and where each child ran.
    const CALLER: usize = 6;
    fn child_frames(child: &[crate::Instruction], width: usize, jobs: u16) -> (Vec<bool>, Vec<bool>) {
        let mut code = vec![op(42, 3, 0, 0)];
        for _ in 0..4 { code.extend([op(41, 2, 1, 2 << 16), op(42, 3, 2, 0)]); }
        code.push(op(16, 3, 0, 0));
        let mut parent = function(code, CALLER);
        parent.arity = 2;
        parent.suspension_masks = [2, 4, 6, 8].map(|pc| SuspendMask { pc, first: 0, dead: 1 << 2 }).into();
        let mut callee = function(child.to_vec(), width);
        callee.arity = 2;
        callee.suspension_masks = vec![SuspendMask { pc: 0, first: 0, dead: 1 }].into_boxed_slice();
        let mut peer = function(vec![op(42, 0, 0, 0), op(16, 0, 0, 0)], 1);
        peer.arity = 1;
        let mut package = crate::tests::fixture();
        package.functions = vec![parent, callee, peer];
        for f in &mut package.functions { f.is_async = true; }
        let abi = unsafe { CompiledProgram::new(0, vec![run; 3]) };
        ROOT.set(Some(crate::variable::CellRef::new(Value::Null)));
        MODE.set(Mode::Taken);
        JOBS.set(jobs);
        TAKEN.set(0);
        ROOM.with_borrow_mut(Vec::clear);
        SHARED.with_borrow_mut(Vec::clear);
        let (mut native, mut metrics) = (NativeState::default(), Metrics::default());
        execute_arguments(&package.functions, 0, &[Value::Number(7.), Value::Bool(true)], &[], &[],
            &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, &package.assets, Some(&abi)).unwrap();
        let mut polls = 0;
        while !native.asynchronous.tasks.is_empty() {
            polls += 1;
            assert!(polls < 32);
            poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, Some(&abi)).unwrap();
        }
        ROOT.set(None);
        (ROOM.take(), SHARED.take())
    }

    #[test]
    fn a_joined_child_shares_its_callers_arena_up_to_the_recycled_size() {
        let ready = [op(42, 2, 0, 0), op(16, 2, 0, 0)];
        let most = Registers::JOB_SLOT_LIMIT - CALLER;
        for width in [4, 32, 33, 40, most] {
            // While the caller keeps its turn, only the first call grows
            // the arena. With one job per turn it parks after every child.
            let (room, shared) = child_frames(&ready, width, 0);
            assert_eq!((shared, TAKEN.get()), (vec![true; 4], 4), "{width} slots");
            assert_eq!(room[1..], [true; 3], "{width} slots");
            assert_eq!(child_frames(&ready, width, 1).1, [true; 4], "{width} slots");
        }
        // No job may pass on a larger arena, so do not grow it.
        assert_eq!(child_frames(&ready, most + 1, 0), (vec![false; 4], vec![false; 4]));
        assert_eq!(TAKEN.get(), 4);

        // The operand is pending, so the first child parks out of the arena.
        // Its peer's Promise keeps the later calls from joining.
        let waits = [op(41, 3, 2, 1 << 16), op(42, 2, 3, 0), op(16, 2, 0, 0)];
        let (_, shared) = child_frames(&waits, 40, 0);
        assert_eq!((shared, TAKEN.get()), (vec![true, false, false, false], 0));
    }

    #[test]
    fn a_taken_turn_needs_an_idle_queue_and_room_for_both_registrations() {
        let mut native = NativeState::default();
        let s = &mut native.asynchronous;
        let parent = s.promise().unwrap();
        assert!(s.take_turn(&parent).is_none() && !s.turn_taken() && !s.tasks_full());
        assert!(s.start_private(&parent));
        // Not offered, offered without jobs, then to a different owner.
        assert!(s.take_turn(&parent).is_none());
        s.offer_turn(0, 1, 0, None);
        assert!(s.take_turn(&parent).is_none());
        s.offer_turn(0, 1, 5, None);
        let stranger = Rc::new(RefCell::new(async_state::Promise {
            state: async_state::PromiseState::Pending { clock: None, handled: false }, order: 0,
        }));
        assert!(s.take_turn(&stranger).is_none());
        let task = |ready_order| async_state::Task {
            function: 0, registers: Default::default(), pc: 1, await_pc: 0, destination: 0,
            ready_order, registered_order: 1, waiting: Some(stranger.clone()), completion: stranger.clone(),
        };
        s.enqueue_await(task(1));
        assert!(s.take_turn(&parent).is_none());
        s.tasks.clear();
        while s.tasks.len() < async_state::MAX_ASYNC - 2 { s.tasks.push_back(task(0)); }
        s.forget_discard_proof();
        assert!(s.take_turn(&parent).is_none());
        s.tasks.clear();
        assert_eq!(s.take_turn(&parent), Some(5));
        assert!(s.turn_taken() && s.take_turn(&parent).is_none());
        // The waiting caller still occupies one of the task slots.
        while s.tasks.len() < async_state::MAX_ASYNC - 1 {
            assert!(!s.tasks_full());
            s.tasks.push_back(task(0));
        }
        assert!(s.tasks_full());
        assert!(matches!(s.return_turn(), (true, None)));
    }
}

#[cfg(test)]
#[test]
fn private_child_gets_the_first_repeat_only_after_real_suspension() {
    use crate::tests::{function, instruction};
    let mut timer = function(vec![
        instruction(41, 0, 1, 0), instruction(42, 1, 0, 0), instruction(16, 1, 0, 0),
    ], 2);
    timer.is_async = true;
    let mut child = function(vec![instruction(42, 1, 0, 0), instruction(16, 0, 0, 0)], 2);
    child.is_async = true;
    let mut package = crate::tests::fixture();
    package.functions = vec![timer, child];
    unsafe extern "C" fn run_child(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_set_bool(ctx, 0, 1) != OK || uvm_aot_tick(ctx, 1, 0) != OK
                || uvm_aot_await(ctx, 1, 0, AWAIT_READY_DISCARD as u32) != SCALAR_DECLINED
            {
                return TRAP;
            }
            return uvm_aot_await(ctx, 1, 0, 0);
        }
        if uvm_aot_tick(ctx, 1, 0) != OK { return TRAP; }
        let m = &mut *ctx.cast::<Machine<'_>>();
        let jobs = m.turn_jobs;
        let before = m.native.asynchronous.counts();
        m.native.async_due = Some(platform::AsyncCheckpointDue::constant(true));
        if m.await_repeat_fast(1, 0, AWAIT_READY_DISCARD) { return TRAP; }
        m.native.async_due = None;
        if !m.await_repeat_fast(1, 0, AWAIT_READY_DISCARD)
            || m.native.asynchronous.counts() != (before.0, before.1 + 2) || m.turn_jobs + 1 != jobs
        {
            return TRAP;
        }
        uvm_aot_return(ctx, 0)
    }
    unsafe extern "C" fn run_timer(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_async_call(ctx, 0, 1, 0) != OK || uvm_aot_tick(ctx, 0, 1) != OK {
                return TRAP;
            }
            return uvm_aot_await(ctx, 1, 0, 0);
        }
        let m = &*ctx.cast::<Machine<'_>>();
        if !matches!(m.registers[1], Some(Value::Bool(true))) { return TRAP; }
        uvm_aot_return(ctx, 1)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![run_timer, run_child]) };
    let mut native = NativeState::default();
    let scheduler = &mut native.asynchronous;
    let callback = scheduler.callable(async_state::Callable::Function {
        function: 0, captures: Vec::new(),
    }).unwrap();
    scheduler.timers.add(callback, 1., false).unwrap();
    scheduler.timers.expire();
    poll(&package, &mut [], &mut [], 0, &mut Metrics::default(), &mut 0,
        &mut native, Some(&abi)).unwrap();
    assert!(native.asynchronous.tasks.is_empty());
    // The callback and both completions.
    assert_eq!(native.asynchronous.allocations, 3);
}

#[cfg(test)]
#[test]
fn timer_owner_queues_after_an_earlier_child_and_reports_its_own_rejection() {
    use crate::tests::{function, instruction};
    let mut timer = function(vec![
        instruction(41, 1, 1, 0), instruction(42, 2, 0, 0), instruction(27, 0, 0, 0),
    ], 3);
    timer.is_async = true;
    timer.captures = 1;
    timer.arity = 1;
    let mut child = function(vec![instruction(42, 0, 0, 0), instruction(16, 0, 0, 0)], 1);
    child.is_async = true;
    let mut package = crate::tests::fixture();
    package.functions = vec![timer, child];
    unsafe extern "C" fn run_child(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_set_bool(ctx, 0, 1) != OK || uvm_aot_tick(ctx, 1, 0) != OK
                || uvm_aot_await(ctx, 0, 0, AWAIT_READY_ONLY as u32) != SCALAR_DECLINED
            {
                return TRAP;
            }
            return uvm_aot_await(ctx, 0, 0, 0);
        }
        uvm_aot_return(ctx, 0)
    }
    unsafe extern "C" fn run_timer(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        if uvm_aot_resume_pc(ctx) == 0 {
            if uvm_aot_async_call(ctx, 1, 1, 0) != OK || uvm_aot_tick(ctx, 0, 1) != OK
                || uvm_aot_await(ctx, 2, 0, AWAIT_READY_DISCARD as u32) != SCALAR_DECLINED
            {
                return TRAP;
            }
            return uvm_aot_await(ctx, 2, 0, 0);
        }
        let m = &*ctx.cast::<Machine<'_>>();
        let Some(Value::Promise(p)) = &m.registers[1] else { return TRAP };
        if !matches!(async_state::settlement(p), async_state::Settlement::Fulfilled(Value::Bool(true)))
            || m.call_depth() != 1 || m.native.asynchronous.depth != 0
        {
            return TRAP;
        }
        uvm_aot_throw(ctx, 0)
    }
    let abi = unsafe { CompiledProgram::new(0, vec![run_timer, run_child]) };
    let mut native = NativeState::default();
    let scheduler = &mut native.asynchronous;
    let callback = scheduler.callable(async_state::Callable::Function {
        function: 0, captures: vec![Value::Bool(false)],
    }).unwrap();
    scheduler.timers.add(callback, 1., false).unwrap();
    scheduler.timers.expire();
    let error = poll(&package, &mut [], &mut [], 0, &mut Metrics::default(), &mut 0,
        &mut native, Some(&abi)).unwrap_err();
    assert!(matches!(error.error, ExecutionError::Thrown(Value::Bool(false))), "{error:?}");
    assert!(native.asynchronous.tasks.is_empty());
    assert!(native.asynchronous.timer_root.is_none());
}

#[cfg(test)]
fn poll(
    package: &Package, states: &mut [Value], changed: &mut [u64], budget: u64,
    metrics: &mut Metrics, live_strings: &mut usize, native: &mut NativeState,
    compiled: Option<&CompiledProgram>,
) -> JobResult {
    poll_with_scratch(package, states, changed, budget, metrics, live_strings, native, compiled,
        &mut EntryScratch::default())
}

/// The owner's borrowed state for one microtask checkpoint. Every job has its
/// own function, so the common resume neither fetches nor reserves stack for
/// the code of a reaction, an adoption or a timer callback.
struct Turn<'a> {
    package: &'a Package,
    states: &'a mut [Value],
    changed: &'a mut [u64],
    budget: u64,
    metrics: &'a mut Metrics,
    live_strings: &'a mut usize,
    native: &'a mut NativeState,
    compiled: Option<&'a CompiledProgram>,
    // Reuse vacant storage across callbacks and sparse task resumptions
    // in this checkpoint. Only an existing event owner may retain the
    // capped allocation after the turn.
    slots: Vec<Option<Value>>,
    // Bounded so that host recovery stays responsive.
    remaining: u16,
    // The storage bound of the last job if it suspended.
    owner: Option<usize>,
    ran_timer: bool,
    // Observe only adjacent resumed jobs in this turn. Record the identity
    // without retaining the promise, changing use counts or dereferencing it.
    #[cfg(feature = "profiling")]
    last: Option<(*const std::cell::RefCell<async_state::Promise>, bool, AwaitStamp)>,
    #[cfg(feature = "profiling")]
    picked: (AwaitStamp, AwaitStamp),
}

type JobResult<T = ()> = std::result::Result<T, ExecutionFailure>;

impl Turn<'_> {
    const LIMIT: u16 = 1024;

    #[cold]
    #[inline(never)]
    fn fail(&self, error: ExecutionError, function: usize, pc: usize) -> ExecutionFailure {
        ExecutionFailure {
            error,
            function: self.package.functions.get(function).map_or("<async>", |f| f.name.as_ref()).into(),
            pc,
        }
    }

    #[inline(always)]
    fn machine(
        &mut self, function: usize, registers: Registers, strings: usize, pc: usize,
        owner: Option<usize>, turn_jobs: u16, completion: Option<Rc<std::cell::RefCell<async_state::Promise>>>,
    ) -> Machine<'_> {
        let mut machine = Machine {
            assets: &self.package.assets,
            functions: &self.package.functions,
            imports: &self.package.native_imports,
            constants: self.package.constants(),
            states: self.states,
            changed: self.changed,
            budget: self.budget,
            metrics: self.metrics,
            live_strings: self.live_strings,
            native: self.native,
            function_id: function,
            registers,
            retained_storage: owner,
            suspended: Vec::new(),
            suspended_strings: 0,
            dependencies: Vec::new(), // owner turns are never reactive reads
            returned: None,
            error: None,
            invocation: aot::Invocation::new(function, pc, strings),
            resume: pc,
            turn_jobs,
            repeat_admitted: false,
            base_depth: 0,
            compiled: self.compiled,
            completion,
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            generator: None,
        };
        machine.publish_invocation();
        machine
    }

    #[inline(never)]
    fn adopt(&mut self) -> JobResult {
        if let Err(error) = self.native.asynchronous.run_adoption() {
            return Err(self.fail(error.into(), 0, 0));
        }
        self.job_storage()
    }

    // The bound is enough far below the limit.
    fn job_storage(&mut self) -> JobResult {
        if *self.live_strings + self.native.retained_storage_bound(&mut None) > MAX_STRING_STORAGE_BYTES
            && *self.live_strings + self.native.retained_storage_bytes() > MAX_STRING_STORAGE_BYTES
        {
            return Err(self.fail("live string storage exceeds 4 MiB".into(), 0, 0));
        }
        Ok(())
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    #[inline(never)]
    fn react(&mut self, index: usize) -> JobResult {
        let scheduler = &mut self.native.asynchronous;
        let Some(reaction) = scheduler.reactions.remove(index).or_else(|| match scheduler.take_aside() {
            Some(waiters::Waiter::Reaction(reaction)) => Some(reaction),
            _ => None,
        }) else { unreachable!() };
        if self.native.asynchronous.forward_without_callback(&reaction) {
            drop(reaction);
            return self.job_storage();
        }
        let mut slots = std::mem::take(&mut self.slots);
        // The reaction only invokes its callee. No startup frame is executed.
        let mut machine = self.machine(0, Registers::default(), 0, 0, None, 0, None);
        let failure = machine.run_reaction(reaction, &mut slots).err()
            .map(|error| (error, machine.failure_function(), machine.failure_pc()));
        drop(machine);
        self.slots = slots;
        if let Some((error, function, pc)) = failure {
            return Err(self.fail(error, function, pc));
        }
        self.job_storage()
    }

    // Only a job that follows a suspension directly may reuse its bound. A
    // dequeue only sheds roots, while any other job could add some.
    #[inline(never)]
    fn resume(&mut self, index: usize, owner: Option<usize>) -> JobResult {
        let scheduler = &mut self.native.asynchronous;
        let Some(mut task) = scheduler.tasks.remove(index).or_else(|| match scheduler.take_aside() {
            Some(waiters::Waiter::Task(task)) => Some(task),
            _ => None,
        }) else { unreachable!() };
        if owner.is_some() && task.waiting.is_none() && self.compiled.is_some() && self.budget == 0 {
            self.native.asynchronous.note_private_resume(&task.completion);
        }
        #[cfg(feature = "profiling")]
        if let Some((completed, private, since)) = self.last.take() {
            // A joined child carries its parked parent's identity, even
            // when rejection materializes a separate waiting promise.
            let resumed_parent = if private {
                Rc::as_ptr(&task.completion) == completed
            } else {
                task.waiting.as_ref().is_some_and(|p| Rc::as_ptr(p) == completed)
            };
            if resumed_parent {
                // Callee selection to waiter selection. Exclude timer
                // sleep and reuse pick's timestamps for both intervals.
                let profile = &mut self.native.asynchronous.await_profile;
                profile.finish_at(AwaitPhase::HandoffPick, self.picked.0, self.picked.1);
                profile.finish_at(AwaitPhase::HandoffActive, since, self.picked.1);
            }
        }
        let mut write = match task.waiting.as_ref().map(async_state::settlement) {
            None => self.native.asynchronous.take_private_result(&task).map(|value| (task.destination, value)),
            Some(async_state::Settlement::Fulfilled(value)) => Some((task.destination, value)),
            Some(async_state::Settlement::Rejected(value)) => {
                if let Some(handler) =
                    self.package.functions[task.function].exception_handler(task.await_pc)
                {
                    task.pc = handler.catch_pc;
                    Some((handler.register, value))
                } else {
                    self.native.asynchronous.finish_job(&task.completion, value, true);
                    return Ok(());
                }
            }
            _ => unreachable!(),
        };
        let recycle = !matches!(&task.registers, async_state::SavedRegisters::Dense(..));
        let (registers, strings) = match task.registers {
            // A private child already forwarded its operand. A joined
            // parent can only receive a scalar here. Rejections, real
            // promises and frames with charged bytes use resume_into.
            async_state::SavedRegisters::Dense(mut slots, 0) if task.waiting.is_none() => {
                if let Some((destination, value)) = write {
                    debug_assert_eq!(value.string_bytes(), 0);
                    slots[destination] = Some(value);
                }
                debug_assert!(slots.iter().flatten().all(|value| value.string_bytes() == 0));
                (slots.into_vec(), 0)
            }
            saved => match saved.resume_into(write.as_mut_slice(), &mut self.slots) {
                Ok(frame) => frame,
                Err(error) => return Err(self.fail(error.into(), task.function, task.await_pc)),
            },
        };
        #[cfg(feature = "profiling")]
        self.native.asynchronous.await_profile.initial.restored(task.registered_order, self.picked.1);
        let mut slots = std::mem::take(&mut self.slots);
        let turn_jobs = self.remaining;
        let mut machine = self.machine(
            task.function, registers.into(), strings, task.pc, owner, turn_jobs, Some(task.completion),
        );
        let outcome = machine.run_job(&mut slots, recycle);
        drop(machine);
        self.finish(slots, outcome)
    }

    // Queued events have no caller registers. Retain the existing
    // logical owner frame for depth, diagnostics and async ordering.
    #[inline(never)]
    fn callback(&mut self, callback: Value, mut arguments: Option<Value>) -> JobResult {
        let mut slots = std::mem::take(&mut self.slots);
        let turn_jobs = self.remaining;
        let mut machine = self.machine(0, Registers::default(), 0, 0, None, turn_jobs, None);
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-timer-jobs")))]
        let entered = match callback {
            Value::Callable(root) => machine.enter_timer_root(root, &mut arguments, &mut slots)
                .map(|root| root.map(Value::Callable)),
            other => Ok(Some(other)),
        };
        #[cfg(all(target_os = "espidf", feature = "fixed-no-timer-jobs"))]
        let entered: Result<_> = Ok(Some(callback));
        let outcome = match entered {
            Err(error) => Err((error.into(), 0, 0)),
            Ok(None) => machine.run_job(&mut slots, true).map(|end| JobEnd { completed: None, ..end }),
            Ok(Some(callback)) => match machine.invoke_job(callback, arguments.as_mut_slice(), &mut slots) {
                Ok(_) => Ok(JobEnd { remaining: turn_jobs, owner: None, completed: None }),
                Err(error) => Err((error, machine.failure_function(), machine.failure_pc())),
            },
        };
        drop(machine);
        self.finish(slots, outcome)
    }

    #[inline(always)]
    fn finish(
        &mut self, slots: Vec<Option<Value>>,
        outcome: std::result::Result<JobEnd, (ExecutionError, usize, usize)>,
    ) -> JobResult {
        self.slots = slots;
        match outcome {
            Ok(end) => {
                self.remaining = end.remaining;
                self.owner = end.owner;
                #[cfg(feature = "profiling")]
                { self.last = end.completed.map(|(completion, private)| (completion, private, self.picked.1)); }
                Ok(())
            }
            Err((error, function, pc)) => Err(self.fail(error, function, pc)),
        }
    }
}

struct JobEnd {
    remaining: u16,
    owner: Option<usize>,
    // The identity of a completed job and whether its result stayed private.
    #[cfg_attr(not(feature = "profiling"), allow(dead_code))]
    completed: Option<(*const std::cell::RefCell<async_state::Promise>, bool)>,
}

impl Machine<'_> {
    // Run one async activation until it completes or parks. A direct timer
    // root shares this path with an ordinary resumption.
    #[inline(never)]
    fn run_job(
        &mut self, slots: &mut Vec<Option<Value>>, recycle: bool,
    ) -> std::result::Result<JobEnd, (ExecutionError, usize, usize)> {
        let (function, pc) = (self.function_id, self.resume);
        let status = self.run_current();
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-timer-jobs")))]
        if self.base_depth != 0 {
            self.leave_timer_root();
        }
        if status == TRAP {
            return Err((
                self.error.take().unwrap_or_else(|| typed::panic::BAD_ASYNC_COMPLETION.into()),
                self.failure_function(), self.failure_pc(),
            ));
        }
        let mut end = JobEnd { remaining: self.turn_jobs, owner: None, completed: None };
        let Some(completion) = self.completion.take() else { return Ok(end) };
        #[cfg(feature = "profiling")]
        let private = self.native.asynchronous.finishing_private(&completion);
        if status == OK {
            let value = self.returned.take().unwrap_or(Value::Null);
            self.native.asynchronous.finish_job(&completion, value, false);
        } else if status == THROWN {
            let Some(ExecutionError::Thrown(value)) = self.error.take() else {
                return Err((typed::panic::MISSING_ASYNC_THROW.into(), function, pc));
            };
            self.native.asynchronous.finish_job(&completion, value, true);
        } else if status == SUSPENDED {
            end.owner = self.retained_storage;
        } else {
            return Err((typed::panic::BAD_ASYNC_STATUS.into(), function, pc));
        }
        // A suspension owns its detached frame. On completion, clear
        // every root before sharing storage. Leave an undersized spare
        // intact if the task had to allocate a separate register file.
        let parked = status == SUSPENDED && self.registers.has_vacant_arena();
        if slots.capacity() == 0 && (parked || recycle && matches!(status, OK | THROWN)) {
            self.recycle_job_slots(slots);
        }
        #[cfg(feature = "profiling")]
        if matches!(status, OK | THROWN) {
            end.completed = Some((Rc::as_ptr(&completion), private));
        }
        Ok(end)
    }
}

pub(super) fn poll_with_scratch(
    package: &Package,
    states: &mut [Value],
    changed: &mut [u64],
    budget: u64,
    metrics: &mut Metrics,
    live_strings: &mut usize,
    native: &mut NativeState,
    compiled: Option<&CompiledProgram>,
    _scratch: &mut EntryScratch,
) -> JobResult {
    // Drain one microtask checkpoint, with a bounded turn to keep host recovery responsive.
    let mut turn = Turn {
        package, states, changed, budget, metrics, live_strings, native, compiled,
        slots: Vec::new(),
        remaining: Turn::LIMIT,
        owner: None,
        ran_timer: false,
        #[cfg(feature = "profiling")]
        last: None,
        #[cfg(feature = "profiling")]
        picked: (AwaitStamp::start(), AwaitStamp::start()),
    };
    #[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-entry-scratch")))]
    if let Some(buffers) = _scratch.0.as_mut() {
        turn.slots = std::mem::take(&mut buffers.slots);
    }
    let mut jobs = async_state::Microtasks::default();
    // The first pick has no between-job check in this poll.
    #[cfg(feature = "profiling")]
    { turn.native.asynchronous.await_profile.initial.platform = None; }
    while turn.remaining != 0 {
        if turn.remaining != Turn::LIMIT {
            if let Err(error) = between_jobs(turn.native) {
                return Err(turn.fail(error.into(), 0, 0));
            }
        }
        turn.remaining -= 1;
        #[cfg(feature = "profiling")]
        let start = AwaitStamp::start();
        let job = jobs.take(&turn.native.asynchronous);
        let owner = turn.owner.take();
        #[cfg(feature = "profiling")]
        {
            turn.picked = (start, AwaitStamp::start());
            turn.native.asynchronous.await_profile.finish_at(AwaitPhase::Pick, start, turn.picked.1);
        }
        match job {
            Some(async_state::Job::LostWaiter) =>
                return Err(turn.fail("out of memory for another waiting job".into(), 0, 0)),
            Some(async_state::Job::Resume(index)) => {
                turn.resume(index, owner)?;
                continue;
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
            Some(async_state::Job::Reaction(index)) => turn.react(index)?,
            Some(async_state::Job::Adopt) => turn.adopt()?,
            None => {
                if let Some(value) = turn.native.asynchronous.rejected() {
                    return Err(turn.fail(ExecutionError::Thrown(value), 0, 0));
                }
                let Some((callback, arguments)) =
                    turn.native.asynchronous.take_timer(&mut turn.ran_timer) else { break };
                turn.callback(callback, arguments)?;
                continue;
            }
        }
        // A reaction or an adoption ends the pair of adjacent resumed jobs.
        #[cfg(feature = "profiling")]
        { turn.last = None; }
    }
    if let Err(error) = turn.native.asynchronous.check_storage() {
        return Err(turn.fail(error.into(), 0, 0));
    }
    if !turn.native.asynchronous.has_ready_microtask() {
        if let Some(value) = turn.native.asynchronous.rejected() {
            return Err(turn.fail(ExecutionError::Thrown(value), 0, 0));
        }
    }
    // Nested calls may have grown the slot vector. Reapply the combined
    // capacity limit, including any caller storage reserved by a binding.
    #[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-entry-scratch")))]
    if let Some(buffers) = _scratch.0.as_mut() {
        let callers = std::mem::take(&mut buffers.callers);
        _scratch.save(turn.slots.into(), callers);
    }
    Ok(())
}

#[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
impl Machine<'_> {
	fn iterator_type_error(message:&str)->ExecutionError{
		ExecutionError::Thrown(Value::Error(Rc::new(ErrorValue{name:"TypeError",message:message.into(),errors:None})))
	}
    fn is_generator_value(value:&Value)->bool {
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        if matches!(value,Value::Generator(_)){return true;}
        let _=value;false
    }
	fn iterator_method(&mut self,kind:u8,receiver:Value)->std::result::Result<Value,ExecutionError>{
		match kind{
			0=>if matches!(receiver,Value::Iterator(_)) || Self::is_generator_value(&receiver){Ok(receiver)}else{Err(Self::iterator_type_error("Iterator method requires an iterator receiver"))},
			1|2=>{
				let mode=Value::Number(0.0);let args=if kind==1{vec![&receiver,&mode]}else{vec![&receiver]};
				let other=*self.live_strings+self.invocation.register_strings+self.suspended_strings+self.native.retained_storage_bytes().saturating_sub(self.native.values.storage_bytes());
				Ok(self.native.values.operation(if kind==1{173}else{174},&args,other)?)
			}
			_=>Err(crate::typed::panic::BAD_ITERATOR_METHOD.into()),
		}
	}
}
