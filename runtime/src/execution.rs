// uVM shared interpreter/native execution services. Project license not selected.
use super::aot::{CompiledProgram, Context, OK, SUSPENDED, THROWN, TRAP};
use super::*;

#[cfg(not(target_os = "espidf"))]
impl Package {
    /// Skip repeat value checks only after the safe loader has verified every
    /// register. This never changes type verification or execution semantics.
    pub fn disable_register_checks_for_profiling(&mut self) {
        for function in &mut self.functions {
            function.register_reps = None;
        }
    }
}

struct SuspendedFrame {
    function: usize,
    registers: Vec<Option<Value>>,
    register_strings: usize,
    destination: usize,
}

pub(super) struct Machine<'a> {
    assets: &'a Assets,
    functions: &'a [Function],
    imports: &'a [native::Import],
    constants: &'a [Value],
    states: &'a mut [Value],
    changed: &'a mut [u64],
    budget: u64,
    metrics: &'a mut Metrics,
    live_strings: &'a mut usize,
    native: &'a mut NativeState,
    function_id: usize,
    registers: Vec<Option<Value>>,
    register_strings: usize,
    // Invocation-local upper bound. Reads can release values, but cannot grow
    // the retained heap; every potentially mutating operation invalidates it.
    // Upper bound for owner-local retained payload only; external queues and
    // thread transfer storage are read freshly at every combined quota check.
    retained_storage: Option<usize>,
    suspended: Vec<SuspendedFrame>,
    suspended_strings: usize,
    dependencies: Vec<u64>,
    returned: Option<Value>,
    error: Option<ExecutionError>,
    // Diagnostic position of the last charged instruction. Ticks and
    // checkpoints write it here; unlimited-budget native code stores it
    // directly through the pointer returned by `uvm_aot_enter`.
    failure: aot::Position,
    resume: usize,
    base_depth: usize,
    compiled: Option<&'a CompiledProgram>,
    completion: Option<Rc<std::cell::RefCell<async_state::Promise>>>,
    #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
    generator: Option<Rc<std::cell::RefCell<generator_state::Generator>>>,
}

impl Machine<'_> {
    fn trap(&mut self, message: impl Into<String>) -> i32 {
        self.error = Some(ExecutionError::Trap(message.into()));
        TRAP
    }

    pub(super) fn scalar_trap(&mut self, message: String) -> i32 {
        self.trap(message)
    }

    pub(super) fn fast_enabled(&self) -> bool {
        self.budget == 0
    }

    pub(super) fn failure_function(&self) -> usize {
        self.failure.function as usize
    }

    pub(super) fn failure_pc(&self) -> usize {
        self.failure.pc as usize
    }

    pub(super) fn set_failure(&mut self, function: usize, pc: usize) {
        self.failure = aot::Position::at(function, pc);
    }

    /// Return the diagnostic position's function to the current frame after
    /// a nested frame or property kernel completed on this Machine (a
    /// successful call or kernel, or an exception caught here). Unlimited-
    /// budget native code then stores only the PC before each effect; ticks
    /// overwrite both fields anyway. The PC stays the nested one, exactly as
    /// after an interpreted call, until the frame's next store or tick.
    /// Failing paths keep the nested position, which is the one the
    /// interpreter reports. (Callback scalar kernels restore the caller's
    /// whole position instead, and child Machines never change it except to
    /// report a trap or a generator's throw.)
    pub(super) fn reclaim_position(&mut self) {
        self.failure.function = self.function_id as u32;
    }

    /// The invocation's diagnostic position record. Derived from the raw
    /// context pointer without creating a reference, so generated code can
    /// store through it between helper calls while no Rust borrow is live.
    /// # Safety
    /// `machine` must be the live context pointer of a native invocation.
    pub(super) unsafe fn position(machine: *mut Self) -> *mut aot::Position {
        std::ptr::addr_of_mut!((*machine).failure)
    }

    /// Add completed instructions whose individual charges native code
    /// deferred. This observes nothing and cannot fail: it runs on exit paths
    /// after a status was already decided, and before strict continuations.
    pub(super) fn account(&mut self, executed: u32) {
        self.metrics.instructions = self
            .metrics
            .instructions
            .saturating_add(u64::from(executed));
    }

    /// Charge the deferred instructions of an unlimited-budget native frame,
    /// including its RETURN, then return like `return_value`.
    pub(super) fn return_counted(&mut self, register_id: usize, executed: u32) -> i32 {
        if self.budget != 0 {
            return self
                .trap("optimized native checkpoints require an unlimited instruction budget");
        }
        if executed > aot::MAX_CHECKPOINT_INSTRUCTIONS {
            return self.trap("native checkpoint exceeds 256 instructions");
        }
        self.account(executed);
        self.return_value(register_id)
    }

    pub(super) fn call_depth(&self) -> u32 {
        (self.base_depth + self.suspended.len() + 1) as u32
    }

    pub(super) fn call_depth_trap(&mut self, function: usize, pc: usize) -> i32 {
        if self.tick(function, pc) != OK {
            return TRAP;
        }
        self.trap("call stack depth exceeds 32 frames")
    }

    pub(super) fn checkpoint(&mut self, function: usize, pc: usize, executed: u32) -> i32 {
        self.set_failure(self.function_id, pc);
        if self.budget != 0 {
            return self
                .trap("optimized native checkpoints require an unlimited instruction budget");
        }
        if executed > aot::MAX_CHECKPOINT_INSTRUCTIONS {
            return self.trap("native checkpoint exceeds 256 instructions");
        }
        if function != self.function_id || pc >= self.functions[self.function_id].instruction_count
        {
            return self.trap("instruction pointer out of bounds");
        }
        // This is retrospective accounting: these pure operations have already
        // completed. The next operation/effect must not begin after a failed
        // checkpoint. A bounded explicit-budget invocation takes the strict path.
        self.metrics.instructions = self
            .metrics
            .instructions
            .saturating_add(u64::from(executed));
        #[cfg(feature = "threading")]
        if let Some(error) = self.native.threading.fatal() {
            return self.trap(error);
        }
        if let Some(error) = self.native.system.control.failure() {
            return self.trap(error);
        }
        OK
    }

    pub(super) fn get_number(&self, register_id: usize) -> Result<f64> {
        register(&self.registers, register_id)?.number()
    }

    pub(super) fn register_initialized(&self, register_id: usize) -> bool {
        self.registers.get(register_id).is_some_and(Option::is_some)
    }

    pub(super) fn is_undefined(&self, register_id: usize) -> bool {
        matches!(
            self.registers.get(register_id),
            Some(Some(Value::Undefined))
        )
    }

    #[inline]
    pub(super) fn input_scalar(&self, register_id: usize) -> (u8, u64) {
        self.registers.get(register_id).and_then(Option::as_ref)
            .map_or((0, 0), aot::scalar_parts)
    }

    pub(super) fn try_number(&self, register_id: usize) -> Option<f64> {
        match self.registers.get(register_id)?.as_ref()? {
            Value::Number(value) => Some(*value),
            _ => None,
        }
    }

    pub(super) fn try_bool(&self, register_id: usize) -> Option<bool> {
        match self.registers.get(register_id)?.as_ref()? {
            Value::Bool(value) => Some(*value),
            _ => None,
        }
    }

    pub(super) fn try_primitive(&self, register_id: usize, kind: u8) -> Option<u64> {
        match self.registers.get(register_id)?.as_ref()? {
            Value::Primitive(value) if value.kind == kind => Some(value.bits),
            _ => None,
        }
    }

    pub(super) fn set_scalar(&mut self, register_id: usize, value: Value) -> i32 {
        debug_assert!(matches!(
            value,
            Value::Number(_) | Value::Bool(_) | Value::Primitive(_)
        ));
        match self.assign(register_id, value) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    pub(super) fn tick(&mut self, function: usize, pc: usize) -> i32 {
        self.set_failure(self.function_id, pc);
        #[cfg(feature = "threading")]
        if let Some(error) = self.native.threading.fatal() {
            return self.trap(error);
        }
        if let Some(error) = self.native.system.control.failure() {
            return self.trap(error);
        }
        if self.budget != 0 && self.metrics.instructions >= self.budget {
            return self.trap("instruction budget exhausted");
        }
        // This checks bounds and code identity, without fetching an instruction
        // or interpreting an opcode on the native execution path.
        if function != self.function_id || pc >= self.functions[self.function_id].instruction_count
        {
            return self.trap("instruction pointer out of bounds");
        }
        self.metrics.instructions = self.metrics.instructions.saturating_add(1);
        OK
    }

    fn assign(&mut self, id: usize, value: Value) -> Result<()> {
        // Arguments, catch slots and resume destinations are opaque in v38.
        // Check each computed value in its owning frame before publishing it.
        #[cfg(not(target_os = "espidf"))]
        if self.compiled.is_none() {
            self.functions[self.function_id].check_register(id, &value, self.failure_pc())?;
        }
        if value.string_bytes() > MAX_STRING_BYTES {
            return Err("produced string exceeds 65536 bytes".into());
        }
        let destination = self.registers.get_mut(id).ok_or("invalid register")?;
        let previous = destination.as_ref().map_or(0, Value::string_bytes);
        let next = self.register_strings - previous + value.string_bytes();
        if next > self.register_strings {
            let active = *self.live_strings + self.suspended_strings + next;
            let retained = self
                .native
                .retained_storage_bound(&mut self.retained_storage);
            if active + retained > MAX_STRING_STORAGE_BYTES {
                // Register replacements may have dropped the last reference to
                // a retained object. A stale upper bound must not reject a
                // program which is actually within its exact quota.
                let retained = self
                    .native
                    .refresh_retained_storage_bound(&mut self.retained_storage);
                if active + retained > MAX_STRING_STORAGE_BYTES {
                    return Err("live string storage exceeds 4 MiB".into());
                }
            }
        }
        self.register_strings = next;
        *destination = Some(value);
        Ok(())
    }

    pub(super) fn condition(&mut self, register_id: usize) -> i32 {
        match register(&self.registers, register_id).and_then(Value::boolean) {
            Ok(value) => i32::from(value),
            Err(error) => self.trap(error),
        }
    }

    pub(super) fn return_value(&mut self, register_id: usize) -> i32 {
        match self.registers.get_mut(register_id).and_then(Option::take) {
            Some(value) => {
                self.returned = Some(value);
                OK
            }
            None => self.trap("uninitialized register"),
        }
    }

    pub(super) fn throw_value(&mut self, register_id: usize) -> i32 {
        match register(&self.registers, register_id) {
            Ok(value) => {
                self.error = Some(ExecutionError::Thrown(value.clone()));
                THROWN
            }
            Err(error) => self.trap(error),
        }
    }

    pub(super) fn catch_value(&mut self, register_id: usize) -> i32 {
        let Some(ExecutionError::Thrown(value)) = self.error.take() else {
            return self.trap("native catch without an application exception");
        };
        match self.assign(register_id, value) {
            Ok(()) => {
                self.reclaim_position();
                OK
            }
            Err(error) => self.trap(error),
        }
    }

    pub(super) fn prepare_call(&mut self, callee: usize, destination: usize, window: usize) -> i32 {
        // Moving between frames on this Machine only clones existing roots.
        // Retained allocations cannot grow until a callee operation invalidates
        // the bound; dropping a frame can only make this upper bound looser.
        match self.push_frame(callee, destination, window) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    fn push_frame(&mut self, callee: usize, destination: usize, window: usize) -> Result<()> {
        if self.base_depth + self.suspended.len() + 1 >= MAX_CALL_DEPTH {
            return Err("call stack depth exceeds 32 frames".into());
        }
        let range = arguments(window, self.registers.len()).ok_or("invalid call arguments")?;
        let target = self.functions.get(callee).ok_or("invalid call target")?;
        if destination >= self.registers.len() || range.len() > target.registers {
            return Err("invalid call arguments".into());
        }
        let mut argument_strings = 0;
        for id in range.clone() {
            argument_strings += register(&self.registers, id)?.string_bytes();
        }
        if argument_strings > 0 {
            let active = *self.live_strings
                + self.suspended_strings
                + self.register_strings
                + argument_strings;
            let retained = self
                .native
                .retained_storage_bound(&mut self.retained_storage);
            if active + retained > MAX_STRING_STORAGE_BYTES {
                let retained = self
                    .native
                    .refresh_retained_storage_bound(&mut self.retained_storage);
                if active + retained > MAX_STRING_STORAGE_BYTES {
                    return Err("live string storage exceeds 4 MiB".into());
                }
            }
        }
        // Reuse the smallest emptied vector that already fits (see
        // SPARE_REGISTERS); otherwise allocate exactly as without spares, so
        // nothing is copied or grown.
        let registers = target.registers;
        let spares = &mut self.native.spare_registers;
        let mut fit: Option<(usize, usize)> = None;
        if SPARE_REGISTERS.contains(&registers) {
            for (index, spare) in spares.iter().enumerate() {
                let capacity = spare.capacity();
                if capacity >= registers && fit.map_or(true, |(_, best)| capacity < best) {
                    fit = Some((index, capacity));
                }
            }
        }
        let mut parameters = match fit {
            Some((index, _)) => spares.remove(index),
            None => Vec::with_capacity(registers),
        };
        parameters.resize(target.registers, None);
        for (parameter, id) in range.enumerate() {
            parameters[parameter] = Some(register(&self.registers, id)?.clone());
        }
        self.suspended.push(SuspendedFrame {
            function: self.function_id,
            registers: std::mem::replace(&mut self.registers, parameters),
            register_strings: self.register_strings,
            destination,
        });
        self.suspended_strings += self.register_strings;
        self.register_strings = argument_strings;
        self.function_id = callee;
        self.returned = None;
        self.resume = 0;
        #[cfg(feature = "profiling")]
        {
            let depth = self.call_depth() as usize;
            self.native.profiler.enter(callee, false, depth);
        }
        Ok(())
    }

    // Read the produced value before finish_call moves it into the caller.
    // Publish bits only after the frame has been restored and assignment
    // succeeded. A mismatch still completes the call exactly once.
    #[inline]
    pub(super) fn finish_call_scalar(&mut self, status: i32, tag: u32, out: &mut u64) -> i32 {
        let bits = self.returned.as_ref().map_or(Err(aot::SCALAR_MISMATCH), |value| {
            aot::produced_scalar(value, tag)
        });
        match self.finish_call(status) {
            OK => match bits {
                Ok(bits) => {
                    *out = bits;
                    OK
                }
                Err(outcome) => outcome,
            },
            error => error,
        }
    }

    pub(super) fn finish_call(&mut self, status: i32) -> i32 {
        let Some(caller) = self.suspended.pop() else {
            return self.trap("native return without a caller");
        };
        #[cfg(feature = "profiling")]
        self.native.profiler.leave();
        self.suspended_strings -= caller.register_strings;
        let mut spent = std::mem::replace(&mut self.registers, caller.registers);
        spent.clear();
        if SPARE_REGISTERS.contains(&spent.capacity()) {
            // Oldest first: a full pool drops the spare unused the longest, so
            // vectors that startup calls left behind make room for hot callees.
            if self.native.spare_registers.len() == SPARE_REGISTER_VECTORS {
                self.native.spare_registers.remove(0);
            }
            self.native.spare_registers.push(spent);
        }
        self.register_strings = caller.register_strings;
        self.function_id = caller.function;
        match status {
            OK => {
                let Some(value) = self.returned.take() else {
                    return self.trap("native function returned without a value");
                };
                match self.assign(caller.destination, value) {
                    Ok(()) => {
                        self.reclaim_position();
                        OK
                    }
                    Err(error) => self.trap(error),
                }
            }
            THROWN if matches!(self.error, Some(ExecutionError::Thrown(_))) => THROWN,
            TRAP if matches!(self.error, Some(ExecutionError::Trap(_))) => TRAP,
            _ => self.trap("invalid native function status"),
        }
    }

    // Each native entry monomorphizes this method with one fixed opcode. There
    // is no opcode argument or bytecode dispatch in generated native functions.
    // The interpreter chooses the same specializations in its dispatch loop.
    #[inline]
    pub(super) fn perform<const OPCODE: u8>(&mut self, a: usize, b: usize, c: usize) -> i32 {
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        if (61..=64).contains(&OPCODE) {
            if self.native.collect_cycles_if_needed() {
                self.retained_storage = None;
            }
            return self.generator_operation::<OPCODE>(a, b, c);
        }
        if (35..=59).contains(&OPCODE) && self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
        }
        #[cfg(feature = "threading")]
        {
            if self.native.threading.worker() && matches!(OPCODE, 1 | 2 | 19..=22 | 29..=32 | 34) {
                return self
                    .trap("mounted application resources cannot be accessed from a worker thread");
            }
            if OPCODE == 42 && self.native.threading.holds_lock() {
                return self
                    .trap("cannot await while holding a thread mutex or Shared update lock");
            }
            if OPCODE == 35 {
                let Some(import) = self.imports.get(b).copied() else {
                    return self.trap("invalid native import");
                };
                if let native::Import::Thread(operation) = import {
                    self.retained_storage = None;
                    let args = arguments(c, self.registers.len())
                        .ok_or_else(|| "invalid thread arguments".to_string())
                        .and_then(|range| {
                            range
                                .map(|i| register(&self.registers, i).cloned())
                                .collect::<Result<Vec<_>>>()
                        });
                    return match args
                        .and_then(|args| threading::invoke(operation, &args, self.native))
                        .and_then(|value| {
                            if *self.live_strings
                                + self.register_strings
                                + self.suspended_strings
                                + self.native.retained_storage_bytes()
                                > MAX_STRING_STORAGE_BYTES
                            {
                                return Err("live value storage exceeds 4 MiB".into());
                            }
                            self.assign(a, value)
                        }) {
                        Ok(()) => OK,
                        Err(error) => self.trap(error),
                    };
                }
                if self.native.threading.worker()
                    && !matches!(
                        import,
                        native::Import::ClockMicroseconds
                            | native::Import::SchedulerYield
                            | native::Import::SsrSnapshot
                    )
                {
                    return self.trap(
                        "native binding is not transferable to an application worker thread",
                    );
                }
            }
        }
        // Clock reads return a scalar and cannot add owner-managed payload.
        // External completion/network/thread bytes are still checked separately
        // by retained_storage_bound, including arrivals during a platform read.
        let fixed_native_storage =
            OPCODE == 35 && matches!(self.imports.get(b), Some(native::Import::ClockMicroseconds));
        // Canvas commands append into capacity charged and reserved at acquire.
        // They cannot grow the command/save-stack allocations; mounted only reads
        // a capability. Other native imports remain conservatively dirty.
        #[cfg(feature = "canvas2d")]
        let fixed_native_storage = fixed_native_storage
            || (OPCODE == 35
                && matches!(
                    self.imports.get(b),
                    Some(native::Import::Canvas(
                        canvas::Operation::Command
                            | canvas::Operation::Mounted
                            | canvas::Operation::StrokeLines
                    ))
                ));
        // Video lookup/marker scanning only borrow existing bytes and return
        // scalars. Acquisition/submission still invalidate the retained bound.
        #[cfg(feature = "native-widgets")]
        let fixed_native_storage = fixed_native_storage
            || (OPCODE == 35
                && matches!(
                    self.imports.get(b),
                    Some(native::Import::Video(
                        video::Operation::FindMarker | video::Operation::Mounted
                    ))
                ));
        // This is shared by the interpreter and every AOT opcode helper. Only
        // operations already classified as unable to grow retained storage can
        // keep the cached bound. Calls/async/native operations default to dirty.
        if (35..=59).contains(&OPCODE)
            && !fixed_native_storage
            // Reading a captured cell only clones existing roots. A returned
            // string is still charged by assign; cell writes remain dirty.
            && OPCODE != 38
            // Synchronous invocation transfers the bound through the callee's
            // mutation guards; async/rest/resolver paths invalidate it before
            // allocating scheduler or rest storage.
            && !matches!(OPCODE, 40 | 56..=58)
            // Buffer/value handlers classify argument-dependent aliases and
            // existing-slot stores, invalidating all other growing operations.
            && !matches!(OPCODE, 54 | 55)
        {
            self.retained_storage = None;
        }
        if OPCODE == 82 {
            return match self.sequence_set(a, b, c) {
                Ok(()) => OK,
                Err(error) => self.trap(error),
            };
        }
        if OPCODE == 54 {
            return match self.buffer_operation(a, b, c) {
                Ok(()) => OK,
                Err(error) => self.trap(error),
            };
        }
        if OPCODE == 55 {
            return match self.value_operation(a, b, c) {
                Ok(()) => OK,
                Err(error) => self.trap(error),
            };
        }
        if (36..=59).contains(&OPCODE) {
            return self.async_operation::<OPCODE>(a, b, c);
        }
        match self.operation::<OPCODE>(a, b, c) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    // Numeric array writes need no temporary key or argument window. As with
    // VALUE_OP/SET, only an existing scalar slot can bypass the growth check.
    fn sequence_set(&mut self, a: usize, b: usize, c: usize) -> Result<()> {
        let target = register(&self.registers, a)?;
        let index = register(&self.registers, b)?;
        let value = register(&self.registers, c)?;
        let active = *self.live_strings + self.register_strings + self.suspended_strings;
        if let Some(store) = values::scalar_array_store(&[target, index, value]) {
            let retained = self.native.retained_storage_bound(&mut self.retained_storage);
            if active + retained <= MAX_STRING_STORAGE_BYTES {
                store.commit_no_result();
                return Ok(());
            }
        }
        self.retained_storage = None;
        let other = active + self.native.non_value_storage_bytes();
        self.native.values.sequence_set(target, index, value, other)
    }

    // Keep operand decoding and trap order identical for ordinary execution
    // and direct result delivery. Binary operations read the right slot first.
    #[inline]
    fn primitive_result(registers: &[Option<Value>], b: usize, c: usize) -> Result<Value> {
        let kind = (c & 255) as u8;
        let op = (c >> 8) & 255;
        let right = if primitives::unary(op) {
            None
        } else {
            Some(register(registers, c >> 16)?)
        };
        primitives::operation(kind, op, register(registers, b)?, right)
    }

    #[inline]
    fn buffer_result(&self, value: Value) -> Value {
        if matches!(value, Value::Null) && self.functions[self.function_id].modern_values {
            Value::Undefined
        } else {
            value
        }
    }

    /// Deliver scalar bits from the result itself. Commit the managed value
    /// once on both success and mismatch, even if it replaces an operand.
    #[inline]
    pub(super) fn produce_scalar<const OPCODE: u8>(
        &mut self,
        a: usize,
        b: usize,
        c: usize,
        tag: u32,
        out: &mut u64,
    ) -> i32 {
        // Only buffer reads have a collection point. They do not grow a
        // backing or need the general buffer argument scratch array.
        if OPCODE == 54 && self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
        }
        let compute = || -> Result<Value> {
            let slots = &self.registers;
            match OPCODE {
                60 => Self::primitive_result(slots, b, c),
                81 | 83 => values::sequence::read(register(slots, b)?, register(slots, c)?, OPCODE == 83),
                54 if matches!(b, 7 | 36) => {
                    let args = arguments(c, slots.len()).ok_or("invalid buffer arguments")?;
                    if args.len() != 2 {
                        return Err("invalid buffer operation arguments".into());
                    }
                    let value = buffers::read_index(
                        register(slots, args.start)?,
                        register(slots, args.start + 1)?,
                        b == 36,
                    )?;
                    Ok(self.buffer_result(value))
                }
                _ => Err("invalid scalar operation".into()),
            }
        };
        let value = match compute() {
            Ok(value) => value,
            Err(error) => return self.trap(error),
        };
        let bits = aot::produced_scalar(&value, tag);
        if let Err(error) = self.assign(a, value) {
            return self.trap(error);
        }
        match bits {
            Ok(bits) => {
                *out = bits;
                OK
            }
            Err(outcome) => outcome,
        }
    }

    fn buffer_operation(
        &mut self,
        destination: usize,
        operation: usize,
        window: usize,
    ) -> Result<()> {
        let range = arguments(window, self.registers.len()).ok_or("invalid buffer arguments")?;
        let count = range.len();
        let mut slots = [&Value::Undefined; MAX_CALL_ARGUMENTS];
        for (slot, id) in slots.iter_mut().zip(range) {
            *slot = register(&self.registers, id)?;
        }
        let args = &slots[..count];
        let needs_storage_budget = buffers::Registry::needs_storage_budget(operation, args);
        let value = if needs_storage_budget {
            // Every other retained payload, bounded without walking the heap.
            // The registry asks for the exact figure only near a quota
            // threshold. Detached, it adds nothing to either figure, so both
            // count every other payload once. The bound is fresh rather than
            // the cached owner figure, which an earlier operation may have
            // left behind. Nothing else changes during the operation, so one
            // scan serves all of its checks.
            let active = *self.live_strings + self.register_strings + self.suspended_strings;
            self.retained_storage = None;
            let mut registry = std::mem::take(&mut self.native.buffers);
            let native = &*self.native;
            let bound = active + native.retained_storage_bound(&mut None);
            let scanned = std::cell::Cell::new(None);
            let exact = || {
                scanned.get().unwrap_or_else(|| {
                    let bytes = active + native.retained_storage_bytes();
                    scanned.set(Some(bytes));
                    bytes
                })
            };
            let value =
                registry.operation_with(operation, args, buffers::Other::bounded(bound, &exact));
            self.native.buffers = registry;
            value?
        } else {
            self.native.buffers.operation(operation, args, 0)?
        };
        self.assign(destination, self.buffer_result(value))
    }

    fn value_operation(
        &mut self,
        destination: usize,
        operation: usize,
        window: usize,
    ) -> Result<()> {
        let range =
            arguments(window, self.registers.len()).ok_or("invalid ordinary value arguments")?;
        let count = range.len();
        let mut slots = [&Value::Undefined; MAX_CALL_ARGUMENTS];
        for (slot, id) in slots.iter_mut().zip(range) {
            *slot = register(&self.registers, id)?;
        }
        let args = &slots[..count];
        if operation == 2 {
            let array_store = values::scalar_array_store(args);
            let object_store = values::existing_data_store(args);
            if array_store.is_some() || object_store.is_some() {
                let active = *self.live_strings + self.register_strings + self.suspended_strings;
                let mut retained = self
                    .native
                    .retained_storage_bound(&mut self.retained_storage);
                if active + retained > MAX_STRING_STORAGE_BYTES {
                    retained = self
                        .native
                        .refresh_retained_storage_bound(&mut self.retained_storage);
                }
                if active + retained <= MAX_STRING_STORAGE_BYTES {
                    let value = if let Some(store) = array_store {
                        store.commit()
                    } else {
                        object_store.unwrap().commit()
                    };
                    // A copied string result still goes through assign's active
                    // register quota check, even when retained bytes did not grow.
                    return self.assign(destination, value);
                }
                // Preserve the generic mutation's exact quota accounting and
                // error if this conservative combined bound cannot prove room.
            }
        }
        let needs_budget = values::needs_storage_budget(operation);
        #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
        let needs_budget =
            needs_budget || (operation == 1 && self.native.values.protocol_read_needs_budget(args));
        if needs_budget {
            self.retained_storage = None;
        }
        let other = if needs_budget {
            *self.live_strings
                + self.register_strings
                + self.suspended_strings
                + self.native.non_value_storage_bytes()
        } else {
            0
        };
        #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
        if operation == 193 || operation == 194 {
            let system = &self.native.system;
            #[cfg(feature = "threading")]
            let threading = &self.native.threading;
            let value = self
                .native
                .values
                .regexp_operation(operation, args, other, || {
                    #[cfg(feature = "threading")]
                    if let Some(error) = threading.fatal() {
                        return Err(error.into());
                    }
                    if let Some(error) = system.control.failure() {
                        return Err(error.into());
                    }
                    Ok(())
                })?;
            return self.assign(destination, value);
        }
        #[cfg(any(not(target_os = "espidf"), feature = "regexp-strings"))]
        if (200..=207).contains(&operation) {
            let system = &self.native.system;
            #[cfg(feature = "threading")]
            let threading = &self.native.threading;
            let value =
                self.native
                    .values
                    .regexp_string_operation(operation, args, other, || {
                        #[cfg(feature = "threading")]
                        if let Some(error) = threading.fatal() {
                            return Err(error.into());
                        }
                        if let Some(error) = system.control.failure() {
                            return Err(error.into());
                        }
                        Ok(())
                    })?;
            return self.assign(destination, value);
        }
        let value = self.native.values.operation(operation, args, other)?;
        self.assign(destination, value)
    }

    fn operation<const OPCODE: u8>(&mut self, a: usize, b: usize, c: usize) -> Result<()> {
        let constants = self.constants;
        let states = &mut *self.states;
        let changed = &mut *self.changed;
        let dependencies = &mut self.dependencies;
        let live_strings = &mut *self.live_strings;
        let native = &mut *self.native;
        let registers = &mut self.registers;
        let register_strings = self.register_strings;
        let suspended_strings = self.suspended_strings;
        let function = &self.functions[self.function_id];
        let imports = self.imports;
        let result = match OPCODE {
            0 => Some(constants[b].clone()),
            1 => {
                set_bit(dependencies, b);
                Some(states[b].clone())
            }
            2 => {
                let value = register(&registers, a)?;
                if matches!(
                    value,
                    Value::Buffer(_) | Value::ArrayBuffer(_) | Value::ByteView(_)
                ) {
                    return Err("buffers cannot be stored in state".into());
                }
                if matches!(value, Value::Gpio(_) | Value::Peripheral(_) | Value::Io(_)) {
                    return Err("GPIO handles cannot be stored in state".into());
                }
                if matches!(value, Value::Watchdog(_)) {
                    return Err("watchdog handles cannot be stored in state".into());
                }
                if matches!(value, Value::Object(_) | Value::Array(_)) {
                    return Err("objects and arrays cannot be stored in scalar state".into());
                }
                if !states[b].same_type(value) {
                    return Err("state assignment changes its scalar type".into());
                }
                if !states[b].same_value(value) {
                    let next = *live_strings - states[b].string_bytes() + value.string_bytes();
                    if next > *live_strings
                        && next
                            + register_strings
                            + suspended_strings
                            + native.retained_storage_bytes()
                            > MAX_STRING_STORAGE_BYTES
                    {
                        return Err("live string storage exceeds 4 MiB".into());
                    }
                    states[b] = value.clone();
                    *live_strings = next;
                    set_bit(changed, b);
                }
                None
            }
            3 => Some(register(&registers, b)?.clone()),
            4 => {
                let left = register(&registers, b)?;
                let right = register(&registers, c)?;
                #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                if matches!(left, Value::Symbol(_)) || matches!(right, Value::Symbol(_)) {
                    return Err("cannot implicitly convert a Symbol for arithmetic".into());
                }
                if matches!(left, Value::String(_)) || matches!(right, Value::String(_)) {
                    let mut text = left.display();
                    let suffix = right.display();
                    if text.len() + suffix.len() > MAX_STRING_BYTES {
                        return Err("produced string exceeds 65536 bytes".into());
                    }
                    text.push_str(&suffix);
                    Some(Value::String(text))
                } else {
                    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                    let bigint =
                        matches!(left, Value::BigInt(_)) || matches!(right, Value::BigInt(_));
                    #[cfg(not(any(not(target_os = "espidf"), feature = "bigint")))]
                    let bigint = false;
                    if bigint {
                        #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                        {
                            Some(super::bigint::binary(4, left, right)?)
                        }
                        #[cfg(not(any(not(target_os = "espidf"), feature = "bigint")))]
                        {
                            unreachable!()
                        }
                    } else {
                        Some(Value::Number(left.number()? + right.number()?))
                    }
                }
            }
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            5..=8
                if matches!(register(&registers, b)?, Value::BigInt(_))
                    || matches!(register(&registers, c)?, Value::BigInt(_)) =>
            {
                Some(super::bigint::binary(
                    OPCODE as usize,
                    register(&registers, b)?,
                    register(&registers, c)?,
                )?)
            }
            5..=8 => {
                let left = register(&registers, b)?.number()?;
                let right = register(&registers, c)?.number()?;
                Some(Value::Number(match OPCODE {
                    5 => left - right,
                    6 => left * right,
                    7 => left / right,
                    _ => left % right,
                }))
            }
            9 => Some(Value::Bool(
                register(&registers, b)? == register(&registers, c)?,
            )),
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            10 | 11
                if matches!(register(&registers, b)?, Value::BigInt(_))
                    || matches!(register(&registers, c)?, Value::BigInt(_)) =>
            {
                let order = super::bigint::compare_values(
                    register(&registers, b)?,
                    register(&registers, c)?,
                )?;
                Some(Value::Bool(
                    order == Some(std::cmp::Ordering::Less)
                        || (OPCODE == 11 && order == Some(std::cmp::Ordering::Equal)),
                ))
            }
            10 | 11 => {
                let left = register(&registers, b)?.number()?;
                let right = register(&registers, c)?.number()?;
                Some(Value::Bool(if OPCODE == 10 {
                    left < right
                } else {
                    left <= right
                }))
            }
            12 => Some(Value::Bool(!register(&registers, b)?.boolean()?)),
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            13 if matches!(register(&registers, b)?, Value::BigInt(_)) => {
                let Value::BigInt(value) = register(&registers, b)? else {
                    unreachable!()
                };
                Some(Value::BigInt(value.neg()?))
            }
            13 => Some(Value::Number(-register(&registers, b)?.number()?)),
            17 => Some(Value::String(register(&registers, b)?.display())),
            18 | 28 => {
                let text = register(&registers, a)?.display();
                #[cfg(feature = "threading")]
                if native.thread_log(if OPCODE == 28 { "error" } else { "log" }, text.clone())? {
                    return Ok(());
                }
                if native.logs.len() >= 256 || native.log_bytes + text.len() > 65536 {
                    return Err("command log limit exceeded (256 entries / 65536 bytes)".into());
                }
                if *live_strings
                    + register_strings
                    + suspended_strings
                    + text.len()
                    + native.retained_storage_bytes()
                    > MAX_STRING_STORAGE_BYTES
                {
                    return Err("live string storage exceeds 4 MiB".into());
                }
                native.log_bytes += text.len();
                *live_strings += text.len();
                native.logs.push(text);
                native
                    .log_levels
                    .push(if OPCODE == 28 { "error" } else { "log" });
                None
            }
            19 => {
                let value = register(&registers, a)?.boolean()?;
                native.gpio_write(b, value)?;
                None
            }
            20 => Some(Value::Bool(native.gpio_read(b)?)),
            21 => Some(
                native
                    .serial
                    .get_mut(b)
                    .ok_or("UART resource is unavailable")?
                    .rx
                    .pop_front()
                    .map_or(Value::Null, |byte| Value::Number(f64::from(byte))),
            ),
            22 => {
                let byte;
                let borrowed;
                let bytes: &[u8] = match register(&registers, a)? {
                    Value::String(text) => text.as_bytes(),
                    Value::Buffer(buffer) => buffer,
                    value @ (Value::ArrayBuffer(_) | Value::ByteView(_)) => {
                        borrowed = buffers::bytes(value)?;
                        borrowed.as_ref()
                    }
                    Value::Number(value)
                        if value.is_finite()
                            && (0.0..=255.0).contains(value)
                            && value.fract() == 0.0 =>
                    {
                        byte = [*value as u8];
                        &byte
                    }
                    _ => {
                        return Err(
                            "serial.write requires a string, serial buffer, or an integer byte (0..255)".into()
                        )
                    }
                };
                if bytes.len() > MAX_SERIAL_TX_BYTES - native.serial_tx_bytes {
                    return Err("command serial TX limit exceeded (65536 bytes)".into());
                }
                native
                    .serial
                    .get_mut(b)
                    .ok_or("UART resource is unavailable")?
                    .tx
                    .extend_from_slice(bytes);
                native.serial_tx_bytes += bytes.len();
                None
            }
            23 => {
                let Value::String(message) = register(&registers, b)? else {
                    return Err("new Error requires a string message".into());
                };
                Some(Value::Error(Rc::new(ErrorValue {
                    name: "Error",
                    message: message.clone(),
                    errors: None,
                })))
            }
            24 | 25 => {
                let Value::Error(error) = register(&registers, b)? else {
                    return Err("Error property access requires an Error value".into());
                };
                Some(Value::String(if OPCODE == 24 {
                    error.message.clone()
                } else {
                    error.name.into()
                }))
            }
            26 => Some(Value::Bool(matches!(
                register(&registers, b)?,
                Value::Error(_)
            ))),
            29 => Some(Value::Buffer(
                native
                    .serial_data
                    .as_ref()
                    .ok_or("serial data is unavailable outside its callback")?
                    .clone(),
            )),
            30..=32 => {
                let Value::Buffer(buffer) = register(&registers, b)? else {
                    return Err("buffer operation requires a serial buffer".into());
                };
                Some(match OPCODE {
                    30 => Value::Number(buffer.len() as f64),
                    31 => {
                        let index = register(&registers, c)?.number()?;
                        if !index.is_finite()
                            || index.fract() != 0.0
                            || index < 0.0
                            || index >= buffer.len() as f64
                        {
                            return Err(
                                "serial buffer index must be an integer within its length".into()
                            );
                        }
                        Value::Number(f64::from(buffer[index as usize]))
                    }
                    _ if c == 0 => Value::String(String::from_utf8_lossy(buffer).into_owned()),
                    _ => {
                        let mut text = String::with_capacity(buffer.len() * 2);
                        for byte in buffer.iter() {
                            let _ = write!(text, "{byte:02x}");
                        }
                        Value::String(text)
                    }
                })
            }
            34 => Some(Value::Gpio(
                native
                    .gpio_handles
                    .get(b)
                    .ok_or("GPIO handle is unavailable")?
                    .clone(),
            )),
            35 => {
                let range =
                    arguments(c, function.registers).ok_or("invalid native call arguments")?;
                let count = range.len();
                let mut slots = [&Value::Undefined; MAX_CALL_ARGUMENTS];
                for (slot, id) in slots.iter_mut().zip(range) {
                    *slot = register(&registers, id)?;
                }
                let import = *imports.get(b).ok_or("invalid native import")?;
                if import == native::Import::SsrSnapshot {
                    if count != 1 {
                        return Err("native call argument count mismatch".into());
                    }
                    let other = *live_strings
                        + register_strings
                        + suspended_strings
                        + native.non_value_storage_bytes();
                    Some(native.values.snapshot(slots[0], other)?)
                } else if import == native::Import::ResourceInfo {
                    if count != 1 {
                        return Err("native call argument count mismatch".into());
                    }
                    let Value::String(route) = slots[0] else {
                        return Err("resource route must be a string".into());
                    };
                    let other = *live_strings
                        + register_strings
                        + suspended_strings
                        + native.non_value_storage_bytes();
                    // Firmware links typed native data only when a package imports it.
                    #[cfg(any(not(target_os = "espidf"), feature = "native-data"))]
                    let info = self
                        .assets
                        .resource_info(route)
                        .into_managed(&mut native.values, other)?;
                    #[cfg(all(target_os = "espidf", not(feature = "native-data")))]
                    let info: Value = Err::<Value, String>(format!(
                        "resource info for {route} requires native-data ({other} bytes in use)"
                    ))?;
                    Some(info)
                } else if import == native::Import::ResourceReadOwned {
                    let bytes = native::read_resource(&slots[..count], self.assets)?;
                    // Native reads own at most one bounded chunk while pending
                    // adoption. Include every other retained owner/worker payload
                    // before transferring it into the tracked mutable registry.
                    let other = *live_strings
                        + register_strings
                        + suspended_strings
                        + native
                            .retained_storage_bytes()
                            .saturating_sub(native.buffers.storage_bytes());
                    Some(native.buffers.adopt_bytes(bytes, other)?)
                } else {
                    Some(native::invoke(
                        import,
                        &slots[..count],
                        native,
                        self.assets,
                    )?)
                }
            }
            60 => Some(Self::primitive_result(registers, b, c)?),
            66 => return Err(typed::panic::error(a as u8)),
            67 => {
                // Check in place. Never clone a string, allocate, or move a root on success.
                if matches!(register(registers, a)?, Value::Null | Value::Undefined) {
                    return Err(typed::panic::error(typed::panic::UNWRAP));
                }
                None
            }
            68 => {
                let tag = typed::Rep::of(register(registers, b)?).id();
                Some(Value::Bool(c & (1usize << tag) != 0))
            }
            70 => {
                let value = register(registers, b)?;
                if c == 0 || usize::from(typed::Rep::of(value).id()) != c {
                    return Err(typed::panic::typed_violation());
                }
                // In-place validation keeps the existing root and string charge.
                (a != b).then(|| value.clone())
            }
            81 | 83 => Some(values::sequence::read(
                register(registers, b)?,
                register(registers, c)?,
                OPCODE == 83,
            )?),
            84 => {
                let target = register(registers, b)?;
                Some(if c == 0 {
                    values::sequence::length(target)?
                } else {
                    values::sequence::truncate(target, register(registers, c - 1)?)?
                })
            }
            _ => return Err("invalid opcode".into()),
        };
        if let Some(value) = result {
            self.assign(a, value)?;
        }
        Ok(())
    }

    #[cfg(all(target_os = "espidf", feature = "fixed-aot"))]
    #[inline(always)]
    fn interpret(&mut self) -> i32 {
        // Mount rejects missing compiled registration; retain a defensive trap
        // for internal callers without linking any interpreter opcode dispatch.
        self.trap("fixed AOT firmware requires native execution")
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
    fn interpret(&mut self) -> i32 {
        let mut pc = self.resume;
        loop {
            if self.tick(self.function_id, pc) != OK {
                return TRAP;
            }
            let Instruction { opcode, a, b, c } = self.functions[self.function_id].code[pc];
            let status = match opcode {
                14 => {
                    pc = c;
                    continue;
                }
                15 => match self.condition(a) {
                    0 => {
                        pc = c;
                        continue;
                    }
                    1 => OK,
                    _ => return TRAP,
                },
                16 => return self.return_value(a),
                27 => self.throw_value(a),
                33 => {
                    if self.prepare_call(b, a, c) != OK {
                        return TRAP;
                    }
                    let status = self.interpret();
                    self.finish_call(status)
                }
                0 => self.perform::<0>(a, b, c),
                1 => self.perform::<1>(a, b, c),
                2 => self.perform::<2>(a, b, c),
                // BOX changes the proof, but has MOVE's managed copy semantics.
                3 | 69 => self.perform::<3>(a, b, c),
                4 => self.perform::<4>(a, b, c),
                5 => self.perform::<5>(a, b, c),
                6 => self.perform::<6>(a, b, c),
                7 => self.perform::<7>(a, b, c),
                8 => self.perform::<8>(a, b, c),
                9 => self.perform::<9>(a, b, c),
                10 => self.perform::<10>(a, b, c),
                11 => self.perform::<11>(a, b, c),
                12 => self.perform::<12>(a, b, c),
                13 => self.perform::<13>(a, b, c),
                17 => self.perform::<17>(a, b, c),
                18 => self.perform::<18>(a, b, c),
                19 => self.perform::<19>(a, b, c),
                20 => self.perform::<20>(a, b, c),
                21 => self.perform::<21>(a, b, c),
                22 => self.perform::<22>(a, b, c),
                23 => self.perform::<23>(a, b, c),
                24 => self.perform::<24>(a, b, c),
                25 => self.perform::<25>(a, b, c),
                26 => self.perform::<26>(a, b, c),
                28 => self.perform::<28>(a, b, c),
                29 => self.perform::<29>(a, b, c),
                30 => self.perform::<30>(a, b, c),
                31 => self.perform::<31>(a, b, c),
                32 => self.perform::<32>(a, b, c),
                34 => self.perform::<34>(a, b, c),
                35 => self.perform::<35>(a, b, c),
                36 => self.perform::<36>(a, b, c),
                37 => self.perform::<37>(a, b, c),
                38 => self.perform::<38>(a, b, c),
                39 => self.perform::<39>(a, b, c),
                40 => self.perform::<40>(a, b, c),
                41 => self.perform::<41>(a, b, c),
                42 => self.perform::<42>(a, b, c),
                43 => self.perform::<43>(a, b, c),
                44 => self.perform::<44>(a, b, c),
                45 => self.perform::<45>(a, b, c),
                46 => self.perform::<46>(a, b, c),
                47 => self.perform::<47>(a, b, c),
                48 => self.perform::<48>(a, b, c),
                49 => self.perform::<49>(a, b, c),
                50 => self.perform::<50>(a, b, c),
                51 => self.perform::<51>(a, b, c),
                52 => self.perform::<52>(a, b, c),
                53 => self.perform::<53>(a, b, c),
                54 => self.perform::<54>(a, b, c),
                55 => self.perform::<55>(a, b, c),
                56 => self.perform::<56>(a, b, c),
                57 => self.perform::<57>(a, b, c),
                58 => self.perform::<58>(a, b, c),
                59 => self.perform::<59>(a, b, c),
                60 => self.perform::<60>(a, b, c),
                #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
                61 => self.perform::<61>(a, b, c),
                #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
                62 => self.perform::<62>(a, b, c),
                #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
                63 => self.perform::<63>(a, b, c),
                #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
                64 => self.perform::<64>(a, b, c),
                65 => OK, // POLL has already paid its ordinary instruction tick.
                66 => self.perform::<66>(a, b, c),
                67 => self.perform::<67>(a, b, c),
                68 => self.perform::<68>(a, b, c),
                70 => self.perform::<70>(a, b, c),
                81 => self.perform::<81>(a, b, c),
                82 => self.perform::<82>(a, b, c),
                83 => self.perform::<83>(a, b, c),
                84 => self.perform::<84>(a, b, c),

                _ => self.trap("invalid opcode"),
            };
            if status == THROWN {
                let function = &self.functions[self.function_id];
                let Some(handler) = function.exception_handler(pc) else {
                    return THROWN;
                };
                let catch_pc = handler.catch_pc;
                if self.catch_value(handler.register) != OK {
                    return TRAP;
                }
                pc = catch_pc;
            } else if status != OK {
                return status;
            } else {
                pc += 1;
            }
        }
    }
}

#[cfg(feature = "threading")]
pub(super) fn invoke_thread(
    package: &Package,
    callback: Value,
    native: &mut NativeState,
    compiled: Option<&CompiledProgram>,
    budget: u64,
) -> std::result::Result<Value, ExecutionError> {
    let mut states = Vec::new();
    let mut changed = Vec::new();
    let mut metrics = Metrics::default();
    let mut live_strings = 0;
    let mut machine = Machine {
        assets: &package.assets,
        functions: &package.functions,
        imports: &package.native_imports,
        constants: &package.constants,
        states: &mut states,
        changed: &mut changed,
        budget,
        metrics: &mut metrics,
        live_strings: &mut live_strings,
        native,
        function_id: 0,
        registers: vec![None; package.functions[0].registers],
        register_strings: 0,
        retained_storage: None,
        suspended: Vec::new(),
        suspended_strings: 0,
        dependencies: Vec::new(),
        returned: None,
        error: None,
        failure: aot::Position::at(0, 0),
        resume: 0,
        base_depth: 0,
        compiled,
        completion: None,
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        generator: None,
    };
    machine.invoke_values(callback, Vec::new())
}

pub(super) fn execute(
    functions: &[Function],
    entry: usize,
    imports: &[native::Import],
    constants: &[Value],
    states: &mut [Value],
    changed: &mut [u64],
    budget: u64,
    metrics: &mut Metrics,
    live_strings: &mut usize,
    native: &mut NativeState,
    assets: &Assets,
    compiled: Option<&CompiledProgram>,
) -> std::result::Result<(Value, Vec<u64>, usize), ExecutionFailure> {
    execute_arguments(
        functions,
        entry,
        &[],
        imports,
        constants,
        states,
        changed,
        budget,
        metrics,
        live_strings,
        native,
        assets,
        compiled,
    )
}

pub(super) fn execute_arguments(
    functions: &[Function],
    entry: usize,
    arguments: &[Value],
    imports: &[native::Import],
    constants: &[Value],
    states: &mut [Value],
    changed: &mut [u64],
    budget: u64,
    metrics: &mut Metrics,
    live_strings: &mut usize,
    native: &mut NativeState,
    assets: &Assets,
    compiled: Option<&CompiledProgram>,
) -> std::result::Result<(Value, Vec<u64>, usize), ExecutionFailure> {
    if arguments.len() != functions[entry].arity {
        return Err(ExecutionFailure {
            error: "application callback argument count mismatch".into(),
            function: functions[entry].name.clone(),
            pc: 0,
        });
    }
    let dependencies = vec![0; states.len().div_ceil(64)];
    let mut machine = Machine {
        assets,
        functions,
        imports,
        constants,
        states,
        changed,
        budget,
        metrics,
        live_strings,
        native,
        function_id: entry,
        registers: vec![None; functions[entry].registers],
        register_strings: 0,
        retained_storage: None,
        suspended: Vec::new(),
        suspended_strings: 0,
        dependencies,
        returned: None,
        error: None,
        failure: aot::Position::at(entry, 0),
        resume: 0,
        base_depth: 0,
        compiled,
        completion: None,
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        generator: None,
    };
    for (register, value) in arguments.iter().enumerate() {
        if let Err(error) = machine.assign(register, value.clone()) {
            return Err(ExecutionFailure {
                error: error.into(),
                function: functions[entry].name.clone(),
                pc: 0,
            });
        }
    }
    if functions[entry].is_async {
        match machine.native.asynchronous.promise() {
            Ok(promise) => machine.completion = Some(promise),
            Err(error) => {
                return Err(ExecutionFailure {
                    error: error.into(),
                    function: functions[entry].name.clone(),
                    pc: 0,
                })
            }
        }
    }
    #[cfg(feature = "profiling")]
    let profile_mark = machine.native.profiler.enter(entry, false, 1);
    let status = if let Some(compiled) = compiled {
        let context = (&mut machine as *mut Machine<'_>).cast::<Context>();
        // SAFETY: CompiledProgram's constructor requires trusted ABI-compatible
        // code; Runtime checked that its identity matches this verified package.
        unsafe { (compiled.functions[entry])(context) }
    } else {
        machine.interpret()
    };
    #[cfg(feature = "profiling")]
    machine.native.profiler.leave_to(profile_mark);
    if status == SUSPENDED && machine.error.is_none() {
        return Ok((
            Value::Null,
            machine.dependencies,
            machine.failure.pc as usize,
        ));
    }
    if let Some(promise) = &machine.completion {
        if status == THROWN {
            if let Some(ExecutionError::Thrown(value)) = machine.error.take() {
                async_state::settle(promise, value, true);
                return Ok((
                    Value::Null,
                    machine.dependencies,
                    machine.failure.pc as usize,
                ));
            }
        }
        if status == OK {
            async_state::settle(
                promise,
                machine.returned.clone().unwrap_or(Value::Null),
                false,
            );
        }
    }
    if status == OK && machine.error.is_none() && machine.suspended.is_empty() {
        if let Some(value) = machine.returned.take() {
            return Ok((value, machine.dependencies, machine.failure.pc as usize));
        }
    }
    Err(ExecutionFailure {
        error: machine
            .error
            .take()
            .unwrap_or_else(|| ExecutionError::Trap("invalid native execution completion".into())),
        function: functions[machine.failure_function()].name.clone(),
        pc: machine.failure_pc(),
    })
}
#[cfg(any(not(target_os = "espidf"), feature = "generators"))]
include!("generator_execution.rs");
include!("async_execution.rs");
include!("promise_execution.rs");
#[cfg(test)]
#[path = "aot_property_tests.rs"]
mod aot_property_tests;
#[cfg(test)]
#[path = "aot_scalar_tests.rs"]
mod aot_scalar_tests;

#[cfg(test)]
mod accounting_tests {
    use super::*;
    use crate::tests::{function, instruction};

    fn run(
        code: Vec<Instruction>,
        constants: &[Value],
        native: &mut NativeState,
    ) -> std::result::Result<Value, ExecutionFailure> {
        crate::execute(
            &function(code, 12),
            constants,
            &mut [],
            &mut [],
            0,
            &mut Metrics::default(),
            &mut 0,
            native,
        )
        .map(|value| value.0)
    }

    fn almost_full(native: &mut NativeState, spare: usize) -> Vec<Value> {
        (0..4)
            .map(|index| {
                native
                    .buffers
                    .operation(
                        0,
                        &[&Value::Number(
                            (buffers::MAX_BUFFER_BYTES - if index == 3 { spare } else { 0 }) as f64,
                        )],
                        0,
                    )
                    .unwrap()
            })
            .collect()
    }

    fn with_accounting_machine(
        native: &mut NativeState,
        imports: &[native::Import],
        test: impl FnOnce(&mut Machine<'_>),
    ) {
        let assets = Assets::default();
        let functions = [function(vec![instruction(16, 0, 0, 0)], 16)];
        let mut metrics = Metrics::default();
        let mut live_strings = 0;
        let mut machine = Machine {
            assets: &assets,
            functions: &functions,
            imports,
            constants: &[],
            states: &mut [],
            changed: &mut [],
            budget: 0,
            metrics: &mut metrics,
            live_strings: &mut live_strings,
            native,
            function_id: 0,
            registers: vec![None; 16],
            register_strings: 0,
            retained_storage: None,
            suspended: Vec::new(),
            suspended_strings: 0,
            dependencies: Vec::new(),
            returned: None,
            error: None,
            failure: aot::Position::at(0, 0),
            resume: 0,
            base_depth: 0,
            compiled: None,
            completion: None,
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            generator: None,
        };
        test(&mut machine);
    }

    #[test]
    fn scalar_index_returns_exact_bits_and_preserves_the_aliased_frame_slot() {
        with_accounting_machine(&mut NativeState::default(), &[], |machine| {
            let wide = 9_007_199_254_740_993u64;
            let packed = machine.native.buffers.copy_bytes(&wide.to_ne_bytes(), 17, 0).unwrap();
            machine.assign(0, packed).unwrap();
            machine.assign(1, Value::Number(0.0)).unwrap();
            let mut bits = 0;
            assert_eq!(machine.produce_scalar::<54>(0, 36, 2 << 16, 7, &mut bits), OK);
            assert_eq!(bits, wide);
            assert_eq!(machine.try_primitive(0, 7), Some(wide));
        });
    }

    #[test]
    fn scalar_index_distinguishes_mismatch_from_holes_and_releases_strings() {
        with_accounting_machine(&mut NativeState::default(), &[], |machine| {
            let list = machine.native.values.new_array(
                vec![Some(Value::Undefined), Some(Value::Bool(true)), None], 0,
            ).unwrap();
            machine.assign(0, list).unwrap();
            machine.assign(1, Value::Number(0.0)).unwrap();
            machine.assign(2, Value::String("old".into())).unwrap();
            let mut bits = 77;
            assert_eq!(
                machine.produce_scalar::<81>(2, 0, 1, 11, &mut bits),
                aot::SCALAR_MISMATCH
            );
            assert!(machine.is_undefined(2));
            assert_eq!(machine.register_strings, 0);
            assert_eq!(bits, 77);
            machine.assign(1, Value::Number(1.0)).unwrap();
            assert_eq!(machine.produce_scalar::<81>(2, 0, 1, 12, &mut bits), OK);
            assert_eq!(bits, 1);
            machine.assign(1, Value::Number(2.0)).unwrap();
            assert_eq!(machine.produce_scalar::<81>(2, 0, 1, 12, &mut bits), TRAP);
            assert_eq!(machine.try_bool(2), Some(true));
            assert_eq!(bits, 1);
        });
    }

    #[test]
    #[cfg(any(not(target_os = "espidf"), feature = "ssr"))]
    fn snapshot_accounts_active_suspended_and_non_value_storage_at_exact_quota() {
        for aot in [false, true] {
            let mut native = NativeState::default();
            let backing = native
                .buffers
                .operation(0, &[&Value::Number(4096.)], 0)
                .unwrap();
            let cell = native
                .asynchronous
                .cell(Value::String("retained async text".into()))
                .unwrap();
            let source = native
                .values
                .operation(
                    129,
                    &[&Value::String("{\"a\":[1,2],\"text\":\"copy\"}".into())],
                    0,
                )
                .unwrap();
            let before = native.values.storage_bytes();
            let trial = native.values.snapshot(&source, 0).unwrap();
            let growth = native.values.storage_bytes() - before;
            drop(trial);
            assert_eq!(
                native.non_value_storage_bytes() + native.values.storage_bytes(),
                native.retained_storage_bytes()
            );
            with_accounting_machine(&mut native, &[native::Import::SsrSnapshot], |machine| {
                machine.assign(0, source).unwrap();
                machine
                    .assign(1, Value::String("active frame".into()))
                    .unwrap();
                machine.suspended_strings = 19;
                *machine.live_strings = MAX_STRING_STORAGE_BYTES
                    - machine.native.retained_storage_bytes()
                    - growth
                    - machine.register_strings
                    - machine.suspended_strings;
                let invoke = |machine: &mut Machine<'_>| {
                    if aot {
                        unsafe {
                            aot::uvm_aot_native_call(
                                (machine as *mut Machine<'_>).cast(),
                                2,
                                0,
                                1 << 16,
                            )
                        }
                    } else {
                        machine.perform::<35>(2, 0, 1 << 16)
                    }
                };
                assert_eq!(invoke(machine), OK);
                assert!(matches!(machine.registers[2], Some(Value::Object(_))));
                machine.assign(2, Value::Undefined).unwrap();
                *machine.live_strings += 1;
                assert_eq!(invoke(machine), TRAP);
                assert!(
                    matches!(&machine.error, Some(ExecutionError::Trap(message)) if message.contains("4 MiB"))
                );
                assert_eq!(machine.native.values.storage_bytes(), before);
                *machine.live_strings = 0;
            });
            drop((backing, cell));
        }
    }

    #[test]
    fn cached_accounting_keeps_cell_reads_but_invalidates_cell_writes() {
        for aot in [false, true] {
            let mut native = NativeState::default();
            let cell = native.asynchronous.cell(Value::Number(17.0)).unwrap();
            with_accounting_machine(&mut native, &[], |machine| {
                machine.assign(0, cell).unwrap();
                machine.assign(1, Value::String("handle".into())).unwrap();
                let cached = machine.retained_storage;
                assert!(cached.is_some());
                let status = if aot {
                    // Exercise the same exported entry used by emitted LLVM.
                    unsafe {
                        crate::aot::uvm_aot_cell_get((machine as *mut Machine<'_>).cast(), 2, 0, 0)
                    }
                } else {
                    machine.perform::<38>(2, 0, 0)
                };
                assert_eq!(status, OK);
                assert_eq!(machine.registers[2], Some(Value::Number(17.0)));
                assert_eq!(machine.retained_storage, cached);
                // A write may retain a new payload and must never keep the bound.
                assert_eq!(machine.perform::<39>(0, 1, 0), OK);
                assert!(machine.retained_storage.is_none());
            });
        }
    }

    #[test]
    fn cached_accounting_cell_reads_still_charge_copied_strings() {
        let mut native = NativeState::default();
        let _roots = almost_full(&mut native, 6000);
        let cell = native
            .asynchronous
            .cell(Value::String("x".repeat(4000)))
            .unwrap();
        with_accounting_machine(&mut native, &[], |machine| {
            machine.assign(0, cell).unwrap();
            machine.assign(1, Value::String("warm".into())).unwrap();
            assert!(machine.retained_storage.is_some());
            // The cell's existing string fits; retaining a register copy does not.
            assert_eq!(machine.perform::<38>(2, 0, 0), TRAP);
            assert!(
                matches!(&machine.error, Some(ExecutionError::Trap(message)) if message.contains("4 MiB"))
            );
            assert!(machine.registers[2].is_none());
        });
    }

    #[test]
    fn cached_accounting_keeps_clock_reads_and_still_rejects_payload_growth() {
        for aot in [false, true] {
            let mut native = NativeState::default();
            let _roots = almost_full(&mut native, 10000);
            // Process pressure requested by fixture setup before priming the
            // cache; a real collection must still invalidate the cached bound.
            native.collect_cycles_if_needed();
            with_accounting_machine(
                &mut native,
                &[native::Import::ClockMicroseconds],
                |machine| {
                    machine.assign(14, Value::String("warm".into())).unwrap();
                    let cached = machine.retained_storage;
                    assert_eq!(cached, Some(machine.native.owner_retained_storage_bytes()));
                    for _ in 0..16 {
                        let status = if aot {
                            unsafe {
                                crate::aot::uvm_aot_native_call(
                                    (machine as *mut Machine<'_>).cast(),
                                    15,
                                    0,
                                    0,
                                )
                            }
                        } else {
                            machine.perform::<35>(15, 0, 0)
                        };
                        assert_eq!(status, OK);
                        assert!(
                            matches!(machine.registers[15], Some(Value::Number(value)) if value.is_finite() && value >= 0.0)
                        );
                        assert_eq!(machine.retained_storage, cached);
                        assert_eq!(Some(machine.native.owner_retained_storage_bytes()), cached);
                    }
                    // A later allocation must invalidate the bound despite all
                    // preceding clock reads having preserved it.
                    machine.assign(1, Value::Number(9000.0)).unwrap();
                    assert_eq!(machine.perform::<54>(2, 0, (1 << 16) | 1), OK);
                    assert!(machine.retained_storage.is_none());
                    assert_eq!(machine.perform::<35>(15, 0, 0), OK);
                    assert!(machine
                        .assign(3, Value::String("x".repeat(2000)))
                        .unwrap_err()
                        .contains("4 MiB"));
                    assert!(machine.registers[3].is_none());
                },
            );
        }
    }

    #[test]
    fn cached_accounting_buffer_from_alias_preserves_bound_but_copies_invalidate() {
        for aot in [false, true] {
            let mut native = NativeState::default();
            let backing = native
                .buffers
                .operation(0, &[&Value::Number(4096.0)], 0)
                .unwrap();
            with_accounting_machine(&mut native, &[], |machine| {
                let invoke = |machine: &mut Machine<'_>| {
                    if aot {
                        unsafe {
                            crate::aot::uvm_aot_buffer_op(
                                (machine as *mut Machine<'_>).cast(),
                                3,
                                16,
                                3 << 16,
                            )
                        }
                    } else {
                        machine.perform::<54>(3, 16, 3 << 16)
                    }
                };
                machine.assign(0, backing.clone()).unwrap();
                machine.assign(1, Value::Number(8.0)).unwrap();
                machine.assign(2, Value::Number(32.0)).unwrap();
                machine.assign(14, Value::String("warm".into())).unwrap();
                let cached = machine.retained_storage;
                assert_eq!(invoke(machine), OK);
                assert_eq!(machine.retained_storage, cached);
                let alias = machine.registers[3].clone().unwrap();
                let (Value::ArrayBuffer(owner), Value::ByteView(view)) = (&backing, &alias) else {
                    unreachable!()
                };
                assert!(std::rc::Rc::ptr_eq(owner, &view.backing));
                assert_eq!(view.offset, 8);
                assert_eq!(view.length, 32);
                assert_eq!(machine.native.buffers.storage_bytes(), 4096);
                // Buffer.from(Buffer) is a copy, even when its input aliases.
                machine.assign(0, alias).unwrap();
                machine.assign(1, Value::Null).unwrap();
                machine.assign(2, Value::Null).unwrap();
                assert_eq!(invoke(machine), OK);
                assert!(machine.retained_storage.is_none());
                assert_eq!(machine.native.buffers.storage_bytes(), 4096 + 32);
                let Value::ByteView(copy) = machine.registers[3].as_ref().unwrap() else {
                    unreachable!()
                };
                assert!(!std::rc::Rc::ptr_eq(owner, &copy.backing));
                // String overloads must also retain the full budget path.
                machine.assign(0, Value::String("copied".into())).unwrap();
                assert!(machine.retained_storage.is_some());
                assert_eq!(invoke(machine), OK);
                assert!(machine.retained_storage.is_none());
                assert_eq!(
                    buffers::bytes(machine.registers[3].as_ref().unwrap())
                        .unwrap()
                        .as_ref(),
                    b"copied"
                );
            });
        }
    }

    #[test]
    fn cached_accounting_buffer_from_alias_keeps_bounds_and_copy_quotas() {
        for aot in [false, true] {
            let mut native = NativeState::default();
            let roots = almost_full(&mut native, 2048);
            native.collect_cycles_if_needed();
            with_accounting_machine(&mut native, &[], |machine| {
                let invoke = |machine: &mut Machine<'_>| {
                    if aot {
                        unsafe {
                            crate::aot::uvm_aot_buffer_op(
                                (machine as *mut Machine<'_>).cast(),
                                3,
                                16,
                                3 << 16,
                            )
                        }
                    } else {
                        machine.perform::<54>(3, 16, 3 << 16)
                    }
                };
                machine.assign(0, roots[0].clone()).unwrap();
                machine.assign(1, Value::Number(0.0)).unwrap();
                machine.assign(2, Value::Number(4096.0)).unwrap();
                machine.assign(14, Value::String("warm".into())).unwrap();
                let cached = machine.retained_storage;
                assert_eq!(invoke(machine), OK, "an alias needs no extra backing quota");
                assert_eq!(machine.retained_storage, cached);
                let alias = machine.registers[3].clone().unwrap();
                machine
                    .assign(1, Value::Number((buffers::MAX_BUFFER_BYTES + 1) as f64))
                    .unwrap();
                assert_eq!(invoke(machine), TRAP);
                assert!(
                    matches!(&machine.error, Some(ExecutionError::Trap(message)) if message.contains("offset"))
                );
                machine.error = None;
                machine.assign(0, alias).unwrap();
                machine.assign(1, Value::Null).unwrap();
                machine.assign(2, Value::Null).unwrap();
                assert_eq!(
                    invoke(machine),
                    TRAP,
                    "copying the alias exceeds available backing quota"
                );
                assert!(
                    matches!(&machine.error, Some(ExecutionError::Trap(message)) if message.contains("4 MiB"))
                );
                machine.error = None;
                machine.assign(0, Value::String("x".repeat(1500))).unwrap();
                assert_eq!(
                    invoke(machine),
                    TRAP,
                    "string encoding must retain scratch/allocation checks"
                );
                assert!(
                    matches!(&machine.error, Some(ExecutionError::Trap(message)) if message.contains("4 MiB"))
                );
                assert_eq!(
                    machine.native.buffers.storage_bytes(),
                    MAX_STRING_STORAGE_BYTES - 2048
                );
            });
        }
    }

    #[cfg(feature = "canvas2d")]
    #[test]
    fn cached_accounting_keeps_preallocated_canvas_commands_and_mounted_reads() {
        use canvas::Operation;
        for aot in [false, true] {
            let mut native = NativeState::default();
            native.canvas = canvas::State::configure(&[Widget {
                kind: 16,
                parent: None,
                text: String::new(),
                style: "{}".into(),
                style_revision: 0,
                visible: None,
                progress: None,
                enabled: true,
                control: Some(
                    widgets::parse_json(
                        16,
                        r#"{"mode":"2d","width":32,"height":32,"capacity":4}"#.into(),
                    )
                    .unwrap(),
                ),
            }]);
            let imports = [
                native::Import::Canvas(Operation::Acquire),
                native::Import::Canvas(Operation::Command),
                native::Import::Canvas(Operation::Mounted),
                native::Import::SchedulerYield,
            ];
            with_accounting_machine(&mut native, &imports, |machine| {
                machine.assign(0, Value::Number(0.0)).unwrap();
                machine.assign(14, Value::String("warm".into())).unwrap();
                let before = machine.native.canvas.storage_bytes();
                let before_bound = machine.retained_storage.unwrap();
                assert_eq!(machine.perform::<35>(0, 0, 1 << 16), OK);
                // The returned handle is charged by assign(), refreshing the
                // invalidated bound after the native allocations have completed.
                assert_eq!(
                    machine.retained_storage,
                    Some(machine.native.owner_retained_storage_bytes())
                );
                assert!(machine.retained_storage.unwrap() > before_bound);
                let allocated = machine.native.canvas.storage_bytes();
                assert!(allocated >= before + 4 * std::mem::size_of::<canvas::Command>());
                machine.assign(14, Value::String("handle".into())).unwrap();
                let cached = machine.retained_storage;
                assert!(cached.is_some());
                for register in 1..12 {
                    machine.assign(register, Value::Number(0.0)).unwrap();
                }
                for opcode in [0.0, 14.0, 15.0, 10.0] {
                    machine.assign(1, Value::Number(opcode)).unwrap();
                    let status = if aot {
                        unsafe {
                            crate::aot::uvm_aot_native_call(
                                (machine as *mut Machine<'_>).cast(),
                                15,
                                1,
                                12 << 16,
                            )
                        }
                    } else {
                        machine.perform::<35>(15, 1, 12 << 16)
                    };
                    assert_eq!(status, OK);
                    assert_eq!(machine.retained_storage, cached);
                    assert_eq!(
                        machine.native.canvas.storage_bytes(),
                        allocated,
                        "queued commands and saved states must fit acquired capacity"
                    );
                }
                assert_eq!(machine.perform::<35>(15, 2, 1 << 16), OK);
                assert_eq!(machine.registers[15], Some(Value::Bool(true)));
                assert_eq!(machine.retained_storage, cached);
                machine.native.canvas.publish(|_| {});
                assert_eq!(machine.native.canvas.view(0).commands.len(), 4);
                assert_eq!(machine.perform::<35>(15, 1, 12 << 16), TRAP);
                assert!(
                    matches!(&machine.error, Some(ExecutionError::Trap(message)) if message.contains("capacity"))
                );
                assert_eq!(machine.native.canvas.storage_bytes(), allocated);
                assert_eq!(machine.native.canvas.view(0).commands.len(), 4);
                machine.error = None;
                // Native imports outside the narrow allowlist stay conservative.
                assert_eq!(machine.perform::<35>(15, 3, 0), OK);
                assert!(machine.retained_storage.is_none());
            });
        }
    }

    #[test]
    fn cached_accounting_invalidates_after_buffer_growth() {
        let mut native = NativeState::default();
        let _roots = almost_full(&mut native, 10000);
        let failure = run(
            vec![
                instruction(0, 0, 0, 0), // warm retained bound with a string
                instruction(0, 0, 1, 0), // release that register payload
                instruction(0, 1, 2, 0),
                instruction(54, 2, 0, (1 << 16) | 1), // retain another 9000 bytes
                instruction(0, 0, 3, 0),              // exact heap now has only 1000 bytes free
                instruction(16, 0, 0, 0),
            ],
            &[
                Value::String("warm".into()),
                Value::Undefined,
                Value::Number(9000.0),
                Value::String("x".repeat(2000)),
            ],
            &mut native,
        )
        .unwrap_err();
        assert_eq!(failure.pc, 4);
        assert!(
            matches!(failure.error, ExecutionError::Trap(message) if message.contains("4 MiB"))
        );
    }

    #[test]
    fn cached_accounting_invalidates_shared_cell_mutation() {
        let mut native = NativeState::default();
        let _roots = almost_full(&mut native, 5000);
        let cell = native.asynchronous.cell(Value::Undefined).unwrap();
        let failure = run(
            vec![
                instruction(0, 0, 0, 0),
                instruction(0, 1, 1, 0), // 2000-byte string warms retained bound
                instruction(39, 0, 1, 0), // shared cell retains a separate payload
                instruction(0, 1, 2, 0), // release source register
                instruction(0, 2, 3, 0),
                instruction(16, 2, 0, 0),
            ],
            &[
                cell,
                Value::String("x".repeat(2000)),
                Value::Undefined,
                Value::String("y".repeat(4000)),
            ],
            &mut native,
        )
        .unwrap_err();
        assert_eq!(failure.pc, 4);
        assert!(
            matches!(failure.error, ExecutionError::Trap(message) if message.contains("4 MiB"))
        );
    }

    #[test]
    fn cached_accounting_keeps_existing_object_data_stores_and_rechecks_growth() {
        for aot in [false, true] {
            let mut native = NativeState::default();
            let object = native.values.new_object(None, 0).unwrap();
            native
                .values
                .operation(
                    2,
                    &[
                        &object,
                        &Value::String("color".into()),
                        &Value::String("#8673ff".into()),
                    ],
                    0,
                )
                .unwrap();
            with_accounting_machine(&mut native, &[], |machine| {
                machine.assign(0, object.clone()).unwrap();
                machine.assign(1, Value::String("color".into())).unwrap();
                machine.assign(2, Value::String("#cfc8f0".into())).unwrap();
                let cached = machine.retained_storage.unwrap();
                let status = if aot {
                    unsafe {
                        crate::aot::uvm_aot_value_op(
                            (machine as *mut Machine<'_>).cast(),
                            3,
                            2,
                            3 << 16,
                        )
                    }
                } else {
                    machine.perform::<55>(3, 2, 3 << 16)
                };
                assert_eq!(status, OK);
                assert_eq!(machine.retained_storage, Some(cached));
                assert_eq!(machine.registers[3], Some(Value::String("#cfc8f0".into())));
                let longer = Value::String("rgba(1,2,3,0.5)".into());
                machine.assign(2, longer.clone()).unwrap();
                assert_eq!(machine.perform::<55>(3, 2, 3 << 16), OK);
                assert!(machine.retained_storage.unwrap() > cached);
                assert_eq!(
                    machine.retained_storage,
                    Some(machine.native.owner_retained_storage_bytes())
                );
                assert_eq!(
                    machine
                        .native
                        .values
                        .operation(1, &[&object, &Value::String("color".into())], 0)
                        .unwrap(),
                    longer
                );
            });
        }
    }

    #[test]
    fn cached_accounting_non_growing_object_store_still_checks_returned_string_quota() {
        let mut native = NativeState::default();
        let _roots = almost_full(&mut native, 2600);
        let object = native.values.new_object(None, 0).unwrap();
        native
            .values
            .operation(
                2,
                &[
                    &object,
                    &Value::String("value".into()),
                    &Value::String("x".repeat(1000)),
                ],
                0,
            )
            .unwrap();
        with_accounting_machine(&mut native, &[], |machine| {
            machine.assign(0, object).unwrap();
            machine.assign(1, Value::String("value".into())).unwrap();
            machine.assign(2, Value::String("y".repeat(1000))).unwrap();
            assert_eq!(machine.perform::<55>(3, 2, 3 << 16), TRAP);
            assert!(
                matches!(&machine.error, Some(ExecutionError::Trap(message)) if message.contains("4 MiB"))
            );
            assert!(machine.registers[3].is_none());
        });
    }

    #[test]
    fn cached_accounting_invalidates_object_mutation() {
        let mut native = NativeState::default();
        let _roots = almost_full(&mut native, 5000);
        let object = native.values.operation(0, &[&Value::Undefined], 0).unwrap();
        let failure = run(
            vec![
                instruction(0, 0, 0, 0),
                instruction(0, 1, 1, 0),
                instruction(0, 2, 2, 0),
                instruction(55, 3, 2, 3 << 16), // shared object gains a string
                instruction(0, 2, 3, 0),
                instruction(0, 3, 3, 0),
                instruction(0, 4, 4, 0),
                instruction(16, 4, 0, 0),
            ],
            &[
                object,
                Value::String("value".into()),
                Value::String("x".repeat(1300)),
                Value::Undefined,
                Value::String("y".repeat(4000)),
            ],
            &mut native,
        )
        .unwrap_err();
        assert_eq!(failure.pc, 6);
        assert!(
            matches!(failure.error, ExecutionError::Trap(message) if message.contains("4 MiB"))
        );
    }

    unsafe extern "C" fn native_allocate(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        let status = uvm_aot_tick(ctx, 1, 0);
        if status != OK {
            return status;
        }
        let status = uvm_aot_buffer_op(ctx, 1, 0, 1 << 16);
        if status != OK {
            return status;
        }
        let status = uvm_aot_tick(ctx, 1, 1);
        if status != OK {
            return status;
        }
        uvm_aot_return(ctx, 1)
    }

    unsafe extern "C" fn native_caller(ctx: *mut Context) -> i32 {
        use crate::aot::*;
        for pc in 0..6 {
            let status = uvm_aot_tick(ctx, 0, pc);
            if status != OK {
                return status;
            }
            let status = match pc {
                0 => uvm_aot_const(ctx, 0, 0, 0),
                1 => uvm_aot_const(ctx, 0, 1, 0),
                2 => uvm_aot_const(ctx, 1, 2, 0),
                3 => {
                    let status = uvm_aot_prepare_call(ctx, 1, 2, (1 << 16) | 1);
                    if status != OK {
                        return status;
                    }
                    let status = native_allocate(ctx);
                    uvm_aot_finish_call(ctx, status)
                }
                4 => uvm_aot_const(ctx, 0, 3, 0),
                _ => return uvm_aot_return(ctx, 0),
            };
            if status != OK {
                return status;
            }
        }
        unreachable!()
    }

    #[test]
    fn cached_accounting_invalidates_calls_in_interpreter_and_aot_helpers() {
        let caller = function(
            vec![
                instruction(0, 0, 0, 0),
                instruction(0, 0, 1, 0),
                instruction(0, 1, 2, 0),
                instruction(33, 2, 1, (1 << 16) | 1),
                instruction(0, 0, 3, 0),
                instruction(16, 0, 0, 0),
            ],
            3,
        );
        let mut callee = function(
            vec![instruction(54, 1, 0, 1 << 16), instruction(16, 1, 0, 0)],
            2,
        );
        callee.arity = 1;
        let functions = [caller, callee];
        // The two trusted test functions above implement these exact instructions
        // through the same ABI helpers called by LLVM-generated machine code.
        let compiled = unsafe { CompiledProgram::new(0, vec![native_caller, native_allocate]) };
        for compiled in [None, Some(&compiled)] {
            let mut native = NativeState::default();
            let _roots = almost_full(&mut native, 10000);
            let failure = execute_arguments(
                &functions,
                0,
                &[],
                &[],
                &[
                    Value::String("warm".into()),
                    Value::Undefined,
                    Value::Number(9000.0),
                    Value::String("x".repeat(2000)),
                ],
                &mut [],
                &mut [],
                0,
                &mut Metrics::default(),
                &mut 0,
                &mut native,
                &Assets::default(),
                compiled,
            )
            .unwrap_err();
            assert_eq!(failure.pc, 4);
            assert!(
                matches!(failure.error, ExecutionError::Trap(message) if message.contains("4 MiB"))
            );
        }
    }

    #[test]
    fn cached_accounting_rechecks_after_last_reference_drops() {
        let mut native = NativeState::default();
        let mut code = vec![instruction(0, 0, 0, 0)];
        for register in 1..4 {
            code.push(instruction(54, register, 0, 1 << 16));
        }
        code.extend([
            instruction(0, 0, 1, 0),
            instruction(54, 4, 0, 1 << 16),
            instruction(0, 5, 2, 0), // caches almost-full retained heap
            instruction(0, 4, 3, 0), // drops last reference to the fourth backing
            instruction(0, 5, 4, 0), // stale upper bound would incorrectly reject
            instruction(16, 5, 0, 0),
        ]);
        let value = run(
            code,
            &[
                Value::Number(buffers::MAX_BUFFER_BYTES as f64),
                Value::Number((buffers::MAX_BUFFER_BYTES - 1024) as f64),
                Value::String("warm".into()),
                Value::Undefined,
                Value::String("x".repeat(65536)),
            ],
            &mut native,
        )
        .unwrap();
        assert_eq!(value.string_bytes(), 65536);
    }
}
