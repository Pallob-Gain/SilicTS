// SilicTS bounded Promise reactions shared by bytecode and LLVM. No project license selected.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
enum ReactionOutput {
    Scalar(aot::RawScalar),
    Async(Rc<std::cell::RefCell<async_state::Promise>>),
    Managed(Value),
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
impl Machine<'_> {
    fn aggregate_error(values: Value) -> Value {
        Value::Error(Rc::new(ErrorValue {
            name: "AggregateError",
            message: "All promises were rejected".into(),
            errors: Some(values),
        }))
    }
    // Even an aborted registration owns the rejections of its inputs.
    // Observe the unvisited tail without allocating wrappers or firing jobs.
    #[cold]
    fn observe_inputs(array: &std::cell::RefCell<crate::values::Array>, start: usize) {
        for item in &array.borrow().items[start..] {
            if let Some(Value::Promise(source)) = item { source.borrow_mut().mark_handled(); }
        }
    }

    fn promise_operation(
        &mut self,
        kind: usize,
        window: usize,
    ) -> std::result::Result<Value, ExecutionError> {
        use async_state::ReactionAction;
        let args = arguments(window, self.registers.len())
            .filter(|range| valid_promise_operation(kind, range.len()))
            .ok_or("invalid promise argument window")?;
        let source = register(&self.registers, args.start)?;
        let completion = self.native.asynchronous.promise()?;
        if kind <= 1 {
            let Value::Promise(waiting) = source else {
                return Err("Promise method requires a Promise receiver".into());
            };
            let callback = register(&self.registers, args.start + 1)?.clone();
            let action = if kind == 0 {
                ReactionAction::Then {
                    fulfilled: callback,
                    rejected: register(&self.registers, args.start + 2)?.clone(),
                    completion: completion.clone(),
                }
            } else {
                ReactionAction::Finally {
                    callback,
                    completion: completion.clone(),
                }
            };
            if !self.native.asynchronous.try_reaction(waiting.clone(), action)? {
                self.native.asynchronous.reject_reservation(&completion);
            }
        } else {
            let Value::Array(array) = source else {
                return Err("Promise combinator requires an ordinary array".into());
            };
            let input_count = array.borrow().items.len();
            if input_count > async_state::MAX_ASYNC
                || self.native.asynchronous.reaction_count() + input_count > async_state::MAX_ASYNC
            {
                return Err("Promise combinator exceeds pending reaction limit (65535)".into());
            }
            let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
            let other = self.native.storage_beside_values(active);
            // A race has no list of results.
            let values = if kind == 3 {
                Value::Undefined
            } else {
                let mut items = Vec::new();
                if items.try_reserve_exact(input_count).is_err() {
                    Self::observe_inputs(array, 0);
                    self.native.asynchronous.reject_reservation(&completion);
                    return Ok(Value::Promise(completion));
                }
                items.resize_with(input_count, || None);
                self.native.values.new_array(items, other)?
            };
            let group = Rc::new(std::cell::RefCell::new(async_state::Aggregate {
                kind,
                remaining: input_count,
                values: values.clone(),
                completion: completion.clone(),
                blocked: Vec::new(),
            }));
            if input_count == 0 {
                if kind == 5 {
                    async_state::settle(&completion, Self::aggregate_error(values), true);
                } else if kind != 3 {
                    async_state::settle(&completion, values, false);
                }
            }
            // No callback can run during registration. All reaction links
            // and the shared result array are zero-charge references. Only
            // an immediate input's direct payload can grow the owner total.
            // Recheck concurrent producer queues and refresh near quota.
            let mut owner = None;
            let start = self.native.asynchronous.reactions.len();
            for index in 0..input_count {
                let additional = array.borrow().items[index]
                    .as_ref()
                    .map_or(0, Value::string_bytes);
                if active + additional + self.native.retained_storage_bound(&mut owner)
                    > MAX_STRING_STORAGE_BYTES
                    && active + additional + self.native.refresh_retained_storage_bound(&mut owner)
                        > MAX_STRING_STORAGE_BYTES
                {
                    return Err("live string storage exceeds 4 MiB".into());
                }
                let value = array.borrow().items[index]
                    .clone()
                    .unwrap_or(Value::Undefined);
                let Some(waiting) = self.native.asynchronous.try_input(value)? else {
                    Self::observe_inputs(array, index);
                    self.native.asynchronous.rollback_group(&group, start);
                    break;
                };
                owner = owner.map(|bytes| bytes + additional);
                if !self.native.asynchronous.try_reaction(
                    waiting,
                    ReactionAction::Collect {
                        group: group.clone(),
                        index,
                    },
                )? {
                    Self::observe_inputs(array, index + 1);
                    self.native.asynchronous.rollback_group(&group, start);
                    break;
                }
            }
        }
        Ok(Value::Promise(completion))
    }

    // A scalar reaction reads the selected settlement and immutable captures
    // directly. Both the waiting Promise and the callback stay rooted until
    // the adapter finishes, including a possible async adoption.
    fn try_scalar_then(
        &mut self,
        reaction: &async_state::Reaction,
        spare: &mut Vec<Option<Value>>,
    ) -> std::result::Result<bool, ExecutionError> {
        use async_state::{PromiseState, ReactionAction};
        let ReactionAction::Then { fulfilled, rejected, completion } = &reaction.action
            else { return Ok(false) };
        if self.compiled.is_none() || !self.fast_enabled() { return Ok(false); }

        // Tag zero only admits a callback that ignores its argument. Release
        // the borrow before reserving a completion or scanning retained roots.
        let raw = |kind: u8, bits| aot::RawScalar { tag: u32::from(kind), bits, reserved: 0 };
        let waiting = reaction.waiting.borrow();
        let (callback, input) = match &waiting.state {
            PromiseState::Pending { .. } | PromiseState::Adopt { .. } => return Ok(false),
            PromiseState::Rejected { value, .. } => {
                let (kind, bits) = aot::scalar_parts(value);
                (rejected, raw(kind, bits))
            }
            PromiseState::Number { value, .. } => (fulfilled, raw(11, value.to_bits())),
            PromiseState::Bool { value, .. } => (fulfilled, raw(12, u64::from(*value))),
            PromiseState::Primitive { value, .. } => (fulfilled, raw(value.kind, value.bits)),
            _ => (fulfilled, raw(0, 0)),
        };
        // A missing handler propagates the settled state in this same job.
        // In particular, a Promise used as a rejection reason is never adopted.
        if !matches!(callback, Value::Callable(_)) {
            async_state::forward_settlement(completion, &waiting);
            return Ok(true);
        }
        drop(waiting);
        match self.try_scalar_reaction(callback, Some(input), spare) {
            Ok(None) => return Ok(false),
            Ok(Some(ReactionOutput::Scalar(value))) => async_state::settle_scalar(completion, value),
            Ok(Some(ReactionOutput::Async(inner))) => async_state::adopt(completion, inner),
            Ok(Some(ReactionOutput::Managed(value))) => async_state::settle(completion, value, false),
            Err(error) => Self::finish_then(completion, Err(error))?,
        }
        Ok(true)
    }

    // None leaves the ordinary invocation untouched. Once a completion
    // is reserved this function owns both the fast call and its fallback.
    fn try_scalar_reaction(
        &mut self,
        callback: &Value,
        input: Option<aot::RawScalar>,
        spare: &mut Vec<Option<Value>>,
    ) -> std::result::Result<Option<ReactionOutput>, ExecutionError> {
        use async_state::Callable;
        let Some(compiled) = self.compiled else { return Ok(None) };
        if !self.fast_enabled() { return Ok(None); }
        let Value::Callable(callback) = callback else { return Ok(None) };
        let raw = |kind: u8, bits| aot::RawScalar { tag: u32::from(kind), bits, reserved: 0 };
        let mut inputs = [aot::RawScalar::default(); 3];
        let (function, count, borrowed) = match &**callback {
            Callable::Function { function, captures } => (*function, captures.len(), &captures[..]),
            Callable::Scalar { function, kind, bits } =>
                (*function, Callable::unpack_captures(*kind, *bits, &mut inputs, raw), &[][..]),
            _ => return Ok(None),
        };
        // The registered proof excludes receivers, rest, generators, effects
        // and suspension. Count the argument to then/catch even if unused.
        // A finally callback receives no argument.
        let Some(kernel) = compiled.scalar_kernels.get(function) else { return Ok(None) };
        if count + usize::from(input.is_some()) > MAX_CALL_ARGUMENTS { return Ok(None); }
        let input = match kernel.parameters.get(count..) {
            Some([]) => None,
            Some([tag]) if input.is_some_and(|value| *tag == value.tag) => input,
            _ => return Ok(None),
        };
        let inner = if self.functions[function].is_async {
            self.retained_storage = None;
            Some(self.native.asynchronous.promise()?)
        } else {
            None
        };
        let result = if kernel.parameters.len() <= inputs.len() {
            for (slot, value) in inputs.iter_mut().zip(borrowed) {
                let (kind, bits) = aot::scalar_parts(value);
                *slot = raw(kind, bits);
            }
            if let Some(arg) = input { inputs[count] = arg; }
            let args = &inputs[..kernel.parameters.len()];
            // The argument tag was checked before reserving the completion.
            if args[..count].iter().zip(kernel.parameters).all(|(arg, tag)| arg.tag == *tag) {
                self.invoke_raw_scalar_kernel(function, kernel, args)
            } else {
                None
            }
        } else {
            self.invoke_wide_reaction(function, kernel, borrowed, input)
        };
        if let Some(result) = result {
            let result = result?;
            Ok(Some(if let Some(promise) = inner {
                async_state::settle_scalar(&promise, result);
                ReactionOutput::Async(promise)
            } else {
                ReactionOutput::Scalar(result)
            }))
        } else {
            // A capture mismatch or effect-free decline uses the same reserved
            // completion. Do not re-probe the adapter or replay the body.
            let mut args = input.map(|v| async_state::restore_scalar(v.tag as u8, v.bits));
            let value = self.run_job_frame(function, callback, false, args.as_mut_slice(), spare, inner)?;
            Ok(Some(ReactionOutput::Managed(value)))
        }
    }

    // Only a non-inline closure can have more than three arguments. Keep the
    // maximum-size scratch frame off the common path and drop it before fallback.
    #[inline(never)]
    fn invoke_wide_reaction(
        &mut self,
        function: usize,
        kernel: &aot::ScalarKernel,
        captures: &[Value],
        input: Option<aot::RawScalar>,
    ) -> Option<std::result::Result<aot::RawScalar, ExecutionError>> {
        let mut arguments = [aot::RawScalar::default(); MAX_CALL_ARGUMENTS];
        let args = arguments.get_mut(..kernel.parameters.len())?;
        debug_assert_eq!(args.len(), captures.len() + usize::from(input.is_some()));
        for ((slot, value), &tag) in args.iter_mut().zip(captures).zip(kernel.parameters) {
            *slot = Self::scalar_argument(value, tag)?;
        }
        if let Some(input) = input { args[captures.len()] = input; }
        self.invoke_raw_scalar_kernel(function, kernel, args)
    }

    fn finish_then(
        completion: &Rc<std::cell::RefCell<async_state::Promise>>,
        result: std::result::Result<Value, ExecutionError>,
    ) -> std::result::Result<(), ExecutionError> {
        match result {
            Ok(result) => async_state::settle(completion, result, false),
            Err(ExecutionError::Thrown(error)) => async_state::settle(completion, error, true),
            Err(error) => return Err(error),
        }
        Ok(())
    }

    fn run_reaction(
        &mut self,
        reaction: async_state::Reaction,
        spare: &mut Vec<Option<Value>>,
    ) -> std::result::Result<(), ExecutionError> {
        use async_state::{ReactionAction, Settlement};
        if self.try_scalar_then(&reaction, spare)? {
            return Ok(());
        }
        let (value, rejected) = match async_state::settlement(&reaction.waiting) {
            Settlement::Fulfilled(value) => (value, false),
            Settlement::Rejected(value) => (value, true),
            _ => return Err("Promise reaction was scheduled before settlement".into()),
        };
        match reaction.action {
            ReactionAction::Then {
                fulfilled,
                rejected: on_rejected,
                completion,
            } => {
                let callback = if rejected { on_rejected } else { fulfilled };
                if !matches!(callback, Value::Callable(_)) {
                    async_state::settle(&completion, value, rejected);
                } else {
                    Self::finish_then(&completion, self.dispatch_job(callback, &mut [value], spare, false))?;
                }
            }
            ReactionAction::Finally {
                callback,
                completion,
            } => {
                if !matches!(callback, Value::Callable(_)) {
                    async_state::settle(&completion, value, rejected);
                } else {
                    let result = match self.try_scalar_reaction(&callback, None, spare) {
                        Ok(Some(output)) => Ok(output),
                        Ok(None) => self.dispatch_job(callback, &mut [], spare, false).map(ReactionOutput::Managed),
                        Err(error) => Err(error),
                    };
                    match result {
                        Ok(result) => {
                            // A synchronous result first acquires an identity here.
                            // An async callback already owns its Promise. Preserve
                            // both the value/thrower job and the adoption turn.
                            let waiting = match result {
                                ReactionOutput::Async(promise) => promise,
                                ReactionOutput::Managed(value) =>
                                    self.native.asynchronous.settled_promise(value, false)?,
                                ReactionOutput::Scalar(value) =>
                                    self.native.asynchronous.settled_scalar(value)?,
                            };
                            let inner = self.native.asynchronous.promise()?;
                            if !self.native.asynchronous.try_reaction(
                                waiting,
                                ReactionAction::Preserve {
                                    value,
                                    rejected,
                                    completion: inner.clone(),
                                },
                            )? {
                                self.native.asynchronous.reject_reservation(&inner);
                            }
                            async_state::adopt(&completion, inner);
                        }
                        Err(ExecutionError::Thrown(error)) => {
                            async_state::settle(&completion, error, true)
                        }
                        Err(error) => return Err(error),
                    }
                }
            }
            ReactionAction::Preserve {
                value: original,
                rejected: original_rejected,
                completion,
            } => {
                if rejected {
                    async_state::settle(&completion, value, true);
                } else {
                    async_state::settle(&completion, original, original_rejected);
                }
            }
            ReactionAction::Collect { group, index } => {
                let (kind, values, completion) = {
                    let group = group.borrow();
                    (group.kind, group.values.clone(), group.completion.clone())
                };
                // Already queued reactions still drain in order. Every input
                // was marked handled at registration, including late rejections.
                if completion.borrow().ready() {
                    return Ok(());
                }
                if kind == 3 || (kind == 2 && rejected) || (kind == 5 && !rejected) {
                    self.native.asynchronous.finish_group(&group);
                    async_state::settle(&completion, value, rejected);
                    return Ok(());
                }
                let other = self.native.storage_beside_values(
                    *self.live_strings + self.invocation.register_strings + self.suspended_strings);
                let stored = if kind == 4 {
                    // allSettled exposes a fresh record with own data fields.
                    let object = self.native.values.new_object(None, other)?;
                    let Value::Object(target) = &object else { unreachable!() };
                    let status = if rejected { "rejected" } else { "fulfilled" };
                    self.native.values.put_data(target, "status", Value::String(status.into()), other)?;
                    let key = if rejected { "reason" } else { "value" };
                    self.native.values.put_data(target, key, value, other)?;
                    object
                } else {
                    value
                };
                let Value::Array(target) = &values else { unreachable!() };
                // The aggregate reserves exactly one hole per input. The
                // array cannot escape before all applicable reactions finish.
                self.native.values.check_growth(stored.string_bytes(), other)?;
                let mut array = target.borrow_mut();
                let slot = array.items.get_mut(index).ok_or("invalid Promise result index")?;
                debug_assert!(slot.is_none());
                *slot = Some(stored);
                drop(array);
                group.borrow_mut().remaining -= 1;
                if group.borrow().remaining == 0 {
                    if kind == 5 {
                        async_state::settle(&completion, Self::aggregate_error(values), true);
                    } else {
                        async_state::settle(&completion, values, false);
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "promise_scalar_tests.rs"]
mod promise_scalar_tests;
