// SilicTS native calls of function values. Project license not selected.
// The general call of a function value builds a child Machine. A function
// whose native code has a `ClosureEntry` can use a frame of the arena
// instead, like a direct call. Every check of the general call that can fail
// before the first instruction of the callee comes first here, and a call
// that would fail any of them is declined with nothing changed. The general
// call then reports the failure at its own position.
impl Machine<'_> {
    /// Open the frame of the function value in register `callable`, or
    /// decline. `window` and `destination` are those of INVOKE, or of
    /// INVOKE_METHOD with `aot::CLOSURE_METHOD`.
    #[inline]
    pub(super) fn open_closure(&mut self, callable: usize, window: usize, destination: usize) -> Option<aot::ClosureBody> {
        let depth = self.suspended.len();
        if !FIXED_FIRMWARE && self.budget != 0 || self.base_depth + depth + 1 >= MAX_CALL_DEPTH { return None; }
        let Some(Value::Callable(root)) = self.registers.get(callable)? else { return None };
        // The register keeps this function value for the whole call. Only the
        // slots of the arena can move.
        let root = Rc::as_ptr(root);
        // SAFETY: see above.
        let root = unsafe { &*root };
        let (function, captures) = root.signature()?;
        let entry = self.compiled?.closures.get(function)?;
        debug_assert_eq!(captures, entry.captures as usize);
        // SAFETY: the word lives as long as the control of this owner.
        if unsafe { (*self.invocation.control).load(std::sync::atomic::Ordering::Relaxed) } != 0 { return None; }

        // The frame starts with the captured variables, then `this` if the
        // function reads it, then the arguments.
        let method = usize::from(destination & aot::CLOSURE_METHOD != 0);
        let this = usize::from(entry.receives_this());
        let window = arguments(window, self.registers.len())?;
        let (start, given) = (window.start + method, window.len().checked_sub(method)?);
        let prefix = captures + this;
        if prefix + given > MAX_CALL_ARGUMENTS { return None; }
        let (arity, registers) = (entry.arity as usize, entry.registers as usize);
        // The slots with a value of the caller. INVOKE has no receiver.
        let filled = captures + (this & !method)..(prefix + given).min(arity);
        // Slot `s` holds register `first + s`, counted in one byte.
        let first = (start as u8).wrapping_sub(prefix as u8);
        let mut strings = match root {
            async_state::Callable::Function { captures, .. } => captures.iter().map(string_storage).sum(),
            _ => 0,
        };
        for slot in filled.clone() {
            strings += string_storage(self.registers[usize::from(first.wrapping_add(slot as u8))].as_ref()?);
        }
        if self.registers[window].iter().any(Option::is_none) { return None; }

        if self.native.collect_cycles_if_needed() { self.retained_storage = None; }
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        if active + strings + self.native.retained_storage_bound(&mut self.retained_storage) > MAX_STRING_STORAGE_BYTES {
            return None;
        }
        if depth == self.suspended.capacity() || !self.registers.fits_shared(registers) {
            let reserved = self.reserve_frame(registers);
            self.registers.publish(&mut self.invocation);
            if reserved.is_err() { return None; }
        }
        // SAFETY: the host verified the window, the frame and the lent slots.
        let base = unsafe { self.registers.share_callback(registers, first, filled.clone(), entry.lent())? };
        self.registers.publish(&mut self.invocation);
        // The body reads only its parameters before it writes them.
        // SAFETY: these slots of the new frame own nothing, and nothing else
        // refers to them. The function value has as many captures.
        unsafe {
            let frame = self.registers.as_mut_ptr();
            match root {
                async_state::Callable::Cells { first, second, .. } => {
                    frame.write(Some(Value::Cell(first.clone())));
                    if let Some(cell) = second { frame.add(1).write(Some(Value::Cell(cell.clone()))); }
                }
                async_state::Callable::Function { captures, .. } => {
                    for (slot, value) in captures.iter().enumerate() { frame.add(slot).write(Some(value.clone())); }
                }
                async_state::Callable::Scalar { kind, bits, .. } => {
                    let mut values = [const { None }; 2];
                    let count = async_state::Callable::unpack_captures(*kind, *bits, &mut values,
                        |tag, word| Some(async_state::restore_scalar(tag, word)));
                    for (slot, value) in values.into_iter().take(count).enumerate() { frame.add(slot).write(value); }
                }
                _ => unreachable!("a function value with a signature"),
            }
            for slot in (captures..filled.start).chain(filled.end..arity) {
                frame.add(slot).write(Some(Value::Undefined));
            }
        }
        self.suspended.push(SuspendedFrame {
            function: self.function_id,
            base,
            register_strings: self.invocation.register_strings,
            destination: destination as u8,
            owner: 0,
        });
        self.suspended_strings += self.invocation.register_strings;
        self.invocation.register_strings = strings;
        self.function_id = function;
        debug_assert!(self.returned.is_none());
        #[cfg(feature = "profiling")]
        self.native.profiler.enter(function, false, self.base_depth + depth + 2);
        self.set_failure(function, 0);
        Some(entry.body)
    }

    /// Leave the frame of a function value and store its result. `status` is
    /// that of the body, with its charges above the low byte.
    /// # Safety
    /// `open_closure` has opened the current frame and the body has ended.
    #[inline]
    pub(super) unsafe fn close_closure(&mut self, status: u32, result: *const u64, pc: u32) -> i32 {
        let Some(entry) = self.compiled.and_then(|code| code.closures.get(self.function_id)) else {
            return self.trap(typed::panic::UNEXPECTED_RETURN);
        };
        let managed = entry.result >= aot::CLOSURE_SOURCE;
        if status & 0xff != if managed { aot::RETURN_SLOT } else { OK as u32 } {
            return self.end_closure(status, entry.owned, pc);
        }
        // Everything that can fail from here on belongs to the call.
        self.invocation.position.pc = pc;
        let executed = status >> 8;
        if !managed {
            let value = match u32::from(entry.result) {
                11 => Value::Number(f64::from_bits(*result)),
                12 => Value::Bool(*result != 0),
                aot::RETURN_UNDEFINED => Value::Undefined,
                _ => Value::primitive(primitives::Primitive { kind: entry.result, bits: *result }),
            };
            return self.deliver_closure(executed, entry.owned, Some(value), 0);
        }
        let from = if entry.result == aot::CLOSURE_SOURCE { usize::from(entry.source) } else { *result as usize };
        // A lent argument still belongs to the caller, as in `close_value`.
        let value = if self.borrowed_parameter(from) { None } else { self.registers[from].take() };
        self.deliver_closure(executed, entry.owned, value, from)
    }

    #[inline(always)]
    fn deliver_closure(&mut self, executed: u32, owned: *const u8, value: Option<Value>, from: usize) -> i32 {
        let Some(caller) = self.leave_call(executed, owned) else { return self.trap(typed::panic::UNEXPECTED_RETURN) };
        self.reclaim_position();
        // The general call compares the storage once more before it stores
        // the result. The callee can have grown it.
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        if let Err(error) = Self::string_headroom(self.native, &mut self.retained_storage, active) {
            return self.trap(error);
        }
        let destination = caller.destination as usize;
        let stored = match value {
            Some(value) => self.assign(destination, value),
            None if caller.base.borrows(from) => self.publish_argument(destination, caller.base.source(from), false),
            None => Err(typed::panic::UNASSIGNED_REGISTER.into()),
        };
        match stored {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    /// Every other end. After a merged call the result can lie in the
    /// runtime. An exception continues at the call, and a failure keeps the
    /// position where it happened.
    #[cold]
    #[inline(never)]
    fn end_closure(&mut self, status: u32, owned: *const u8, pc: u32) -> i32 {
        if status == OK as u32 {
            self.invocation.position.pc = pc;
            let from = self.suspended.last().and_then(SuspendedFrame::returned_parameter);
            let value = self.returned.take();
            return self.deliver_closure(0, owned, value, from.unwrap_or(usize::MAX));
        }
        let status = self.finish_call(status as i32);
        if status == THROWN { self.set_failure(self.function_id, pc as usize); }
        status
    }

    /// A direct call clears what the scheduler has recorded about the last
    /// await of this body. A child Machine never did, so the caller of a
    /// function value keeps both around it.
    pub(super) fn save_turn(&self) -> u32 {
        (self.resume.min(aot::TURN_SITE as usize)) as u32 | u32::from(self.repeat_admitted) << 31
    }

    pub(super) fn restore_turn(&mut self, turn: u32) {
        let site = turn & aot::TURN_SITE;
        self.resume = if site == aot::TURN_SITE { usize::MAX } else { site as usize };
        self.repeat_admitted = turn >> 31 != 0;
    }
}
