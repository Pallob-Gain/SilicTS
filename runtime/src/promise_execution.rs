// SilicTS bounded Promise reactions shared by bytecode and LLVM. No project license selected.
impl Machine<'_> {
    fn ordinary(&mut self, operation: usize, args: &[Value]) -> Result<Value> {
        let other = *self.live_strings
            + self.register_strings
            + self.suspended_strings
            + self.native.asynchronous.storage_bytes()
            + self.native.buffers.storage_bytes()
            + self.native.io.storage_bytes();
        self.native
            .values
            .operation(operation, &args.iter().collect::<Vec<_>>(), other)
    }
    fn resolved_promise(
        &mut self,
        value: Value,
    ) -> Result<Rc<std::cell::RefCell<async_state::Promise>>> {
        if let Value::Promise(promise) = value {
            return Ok(promise);
        }
        let promise = self.native.asynchronous.promise()?;
        async_state::settle(&promise, value, false);
        Ok(promise)
    }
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
        args: Vec<Value>,
    ) -> std::result::Result<Value, ExecutionError> {
        use async_state::ReactionAction;
        let completion = self.native.asynchronous.promise()?;
        if kind <= 1 {
            let Value::Promise(waiting) = &args[0] else {
                return Err("Promise method requires a Promise receiver".into());
            };
            let action = if kind == 0 {
                ReactionAction::Then {
                    fulfilled: args[1].clone(),
                    rejected: args[2].clone(),
                    completion: completion.clone(),
                }
            } else {
                ReactionAction::Finally {
                    callback: args[1].clone(),
                    completion: completion.clone(),
                }
            };
            self.native.asynchronous.reaction(waiting.clone(), action)?;
        } else {
            let Value::Array(array) = &args[0] else {
                return Err("Promise combinator requires an ordinary array".into());
            };
            let input_count = array.borrow().items.len();
            if input_count > async_state::MAX_ASYNC
                || self.native.asynchronous.reactions.len() + input_count > async_state::MAX_ASYNC
            {
                return Err("Promise combinator exceeds pending reaction limit (256)".into());
            }
            let values = self.ordinary(5, &[])?;
            self.ordinary(
                2,
                &[
                    values.clone(),
                    Value::String("length".into()),
                    Value::Number(input_count as f64),
                ],
            )?;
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
            for index in 0..input_count {
                let additional = array.borrow().items[index]
                    .as_ref()
                    .map_or(0, Value::string_bytes);
                if *self.live_strings
                    + self.register_strings
                    + self.suspended_strings
                    + self.native.retained_storage_bytes()
                    + additional
                    > MAX_STRING_STORAGE_BYTES
                {
                    return Err("live string storage exceeds 4 MiB".into());
                }
                let value = array.borrow().items[index]
                    .clone()
                    .unwrap_or(Value::Undefined);
                let waiting = self.resolved_promise(value)?;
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
    fn run_reaction(
        &mut self,
        reaction: async_state::Reaction,
    ) -> std::result::Result<(), ExecutionError> {
        use async_state::{ReactionAction, Settlement};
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
                    match self.invoke_values(callback, vec![value]) {
                        Ok(result) => async_state::settle(&completion, result, false),
                        Err(ExecutionError::Thrown(error)) => {
                            async_state::settle(&completion, error, true)
                        }
                        Err(error) => return Err(error),
                    }
                }
            }
            ReactionAction::Finally {
                callback,
                completion,
            } => {
                if !matches!(callback, Value::Callable(_)) {
                    async_state::settle(&completion, value, rejected);
                } else {
                    match self.invoke_values(callback, Vec::new()) {
                        Ok(result) => {
                            // PromiseResolve(result).then(valueThunk/thrower) is adopted by
                            // the outer reaction; these are distinct JS microtasks.
                            let waiting = self.resolved_promise(result)?;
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
                if !matches!(async_state::settlement(&completion), Settlement::Pending) {
                    return Ok(());
                }
                if kind == 3 || (kind == 2 && rejected) || (kind == 5 && !rejected) {
                    async_state::settle(&completion, value, rejected);
                    return Ok(());
                }
                let stored = if kind == 4 {
                    let object = self.ordinary(0, &[Value::Null])?;
                    self.ordinary(
                        2,
                        &[
                            object.clone(),
                            Value::String("status".into()),
                            Value::String(if rejected { "rejected" } else { "fulfilled" }.into()),
                        ],
                    )?;
                    self.ordinary(
                        2,
                        &[
                            object.clone(),
                            Value::String(if rejected { "reason" } else { "value" }.into()),
                            value,
                        ],
                    )?;
                    object
                } else {
                    value
                };
                self.ordinary(2, &[values.clone(), Value::Number(index as f64), stored])?;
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
