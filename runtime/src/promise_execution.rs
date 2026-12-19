// SilicTS bounded Promise reactions shared by bytecode and LLVM. No project license selected.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
impl Machine<'_> {
    fn aggregate_error(values: Value) -> Value {
        Value::Error(Rc::new(ErrorValue {
            name: "AggregateError",
            message: "All promises were rejected".into(),
            errors: Some(values),
        }))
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
            self.native.asynchronous.reaction(waiting.clone(), action)?;
        } else {
            let Value::Array(array) = source else {
                return Err("Promise combinator requires an ordinary array".into());
            };
            let input_count = array.borrow().items.len();
            if input_count > async_state::MAX_ASYNC
                || self.native.asynchronous.reactions.len() + input_count > async_state::MAX_ASYNC
            {
                return Err("Promise combinator exceeds pending reaction limit (256)".into());
            }
            let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
            let other = active + self.native.non_value_storage_bytes();
            let values = self.native.values.new_array(vec![None; input_count], other)?;
            let group = Rc::new(std::cell::RefCell::new(async_state::Aggregate {
                kind,
                remaining: input_count,
                values: values.clone(),
                completion: completion.clone(),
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
                let waiting = self.native.asynchronous.settled_promise(value, false)?;
                owner = owner.map(|bytes| bytes + additional);
                self.native.asynchronous.reaction(
                    waiting,
                    ReactionAction::Collect {
                        group: group.clone(),
                        index,
                    },
                )?;
            }
        }
        Ok(Value::Promise(completion))
    }

    // A proven scalar .then callback can consume both the inline environment
    // and the fulfillment directly. Keep the reaction and its completion
    // rooted for the whole call, including a possible async adoption.
    fn try_scalar_then(
        &mut self,
        reaction: &async_state::Reaction,
        spare: &mut Vec<Option<Value>>,
    ) -> std::result::Result<bool, ExecutionError> {
        use async_state::{Callable, PromiseState, ReactionAction};
        let ReactionAction::Then { fulfilled: Value::Callable(callback), completion, .. }
            = &reaction.action else { return Ok(false) };
        let Some(compiled) = self.compiled else { return Ok(false) };
        if !self.fast_enabled() {
            return Ok(false);
        }
        let function = match &**callback {
            Callable::Function { function, captures } if captures.is_empty() => *function,
            Callable::Scalar { function, .. } => *function,
            _ => return Ok(false),
        };
        // The registered proof excludes receivers, rest, generators, effects
        // and suspension. Check actual tags on this dynamic call edge.
        let Some(kernel) = compiled.scalar_kernels.get(function) else { return Ok(false) };
        let raw = |kind: u8, bits| aot::RawScalar { tag: u32::from(kind), bits, reserved: 0 };
        let mut inputs = [aot::RawScalar::default(); 3];
        let count = match &**callback {
            Callable::Scalar { kind, bits, .. } => Callable::unpack_captures(*kind, *bits, &mut inputs, raw),
            _ => 0,
        };
        if kernel.parameters.len() != count + 1 {
            return Ok(false);
        }
        // Release the RefCell borrow before the scheduler can prune promises
        // or inspect the owner's retained storage.
        inputs[count] = match &reaction.waiting.borrow().state {
            PromiseState::Number { value, .. } => raw(11, value.to_bits()),
            PromiseState::Bool { value, .. } => raw(12, u64::from(*value)),
            PromiseState::Primitive { value, .. } => raw(value.kind, value.bits),
            _ => return Ok(false),
        };
        let inputs = &inputs[..=count];
        if inputs.iter().zip(kernel.parameters).any(|(arg, tag)| arg.tag != *tag) {
            return Ok(false);
        }
        let inner = if self.functions[function].is_async {
            self.retained_storage = None;
            Some(self.native.asynchronous.promise()?)
        } else {
            None
        };
        if let Some(result) = self.invoke_raw_scalar_kernel(function, kernel, inputs) {
            async_state::settle_scalar(inner.as_ref().unwrap_or(completion), result?);
            if let Some(promise) = inner {
                async_state::settle(completion, Value::Promise(promise), false);
            }
        } else {
            // An adapter can decline without effects. Enter the original body
            // once, with the same completion, without probing the adapter again.
            let mut slots = [const { Value::Undefined }; 2];
            let (_, captures) = callback.function(&mut slots).unwrap();
            let input = inputs[count];
            let mut args = [async_state::restore_scalar(input.tag as u8, input.bits)];
            let result = self.run_job_frame(function, captures, false, &mut args, spare, inner);
            Self::finish_then(completion, result)?;
        }
        Ok(true)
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
                    Self::finish_then(&completion, self.invoke_job(callback, &mut [value], spare))?;
                }
            }
            ReactionAction::Finally {
                callback,
                completion,
            } => {
                if !matches!(callback, Value::Callable(_)) {
                    async_state::settle(&completion, value, rejected);
                } else {
                    match self.invoke_job(callback, &mut [], spare) {
                        Ok(result) => {
                            // PromiseResolve(result).then(valueThunk/thrower) is adopted by
                            // the outer reaction; these are distinct JS microtasks.
                            let waiting = self.native.asynchronous.settled_promise(result, false)?;
                            let inner = self.native.asynchronous.promise()?;
                            self.native.asynchronous.reaction(
                                waiting,
                                ReactionAction::Preserve {
                                    value,
                                    rejected,
                                    completion: inner.clone(),
                                },
                            )?;
                            async_state::settle(&completion, Value::Promise(inner), false);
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
                // Reactions remain attached to every input even after early completion,
                // so later rejections are observed and no user work is cancelled.
                if completion.borrow().ready() {
                    return Ok(());
                }
                if kind == 3 || (kind == 2 && rejected) || (kind == 5 && !rejected) {
                    async_state::settle(&completion, value, rejected);
                    return Ok(());
                }
                let other = *self.live_strings + self.invocation.register_strings + self.suspended_strings
                    + self.native.non_value_storage_bytes();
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
