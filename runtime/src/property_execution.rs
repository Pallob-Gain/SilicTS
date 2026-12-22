// SilicTS direct property reads and writes. No project license selected.
// Included beside async_execution.rs. VALUE_OP 1 and 2 keep one meaning in the
// interpreter and in native code. These paths only shorten a hit on an own data
// field. Every miss, descriptor and error takes the shared operation.

impl Machine<'_> {
    /// An own data field named by a string, found through the cache entry of
    /// this instruction. Shared layouts never hold an accessor.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-get")))]
    #[inline]
    fn own_field(&mut self, window: usize) -> Option<Value> {
        let base = window & 0xffff;
        let [Some(Value::Object(object)), Some(Value::String(key))] =
            self.registers.get(base..base + 2)?
        else {
            return None;
        };
        let object = object.try_borrow().ok()?;
        let position = self.invocation.position;
        let slot = self.native.values.cached_property_slot(
            &object, key, self.function_id as u32, position.pc,
        )?;
        Some(object.properties.get(slot)?.value.into_owned())
    }

    /// The scalar form delivers exact bits and commits the value once. Any
    /// other kind stays in the frame for the caller's checked exit.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-get")))]
    pub(super) fn property_get(
        &mut self, destination: usize, window: usize, result: Option<(u32, &mut u64)>,
    ) -> i32 {
        let destination = self.gc_operand(destination);
        let field = if window >> 16 == 2 { self.own_field(window) } else { None };
        let committed = match field {
            Some(value) => match result {
                Some((tag, out)) => return self.commit_scalar(destination, value, tag, out),
                None => self.assign(destination, value),
            },
            // Arrays, strings, frozen data, prototypes and dictionaries.
            None => self.value_operation(destination, 1, window),
        };
        if let Err(error) = committed {
            return self.trap(error);
        }
        let Some((tag, out)) = result else { return OK };
        let bits = register(&self.registers, destination)
            .expect("a completed read initializes its destination");
        match aot::produced_scalar(bits, tag) {
            Ok(bits) => {
                *out = bits;
                OK
            }
            Err(outcome) => outcome,
        }
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-set")))]
    pub(super) fn property_set(&mut self, destination: usize, window: usize) -> i32 {
        let destination = self.gc_operand(destination);
        let result = match self.store_own_field(destination, window) {
            Some(result) => result,
            None => self.value_operation(destination, 2, window),
        };
        match result {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    /// Replace an own field without changing its layout. The charge uses the
    /// cached upper bounds below the collection threshold, where the exact
    /// total would neither request a collection nor fail. Everything else
    /// declines before any effect and repeats the decision exactly.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-set")))]
    #[inline]
    fn store_own_field(&mut self, destination: usize, window: usize) -> Option<Result<()>> {
        if window >> 16 != 3 {
            return None;
        }
        let base = window & 0xffff;
        let [Some(Value::Object(object)), Some(Value::String(key)), Some(value)] =
            self.registers.get(base..base + 3)?
        else {
            return None;
        };
        let incoming = value.string_bytes();
        if incoming > MAX_STRING_BYTES {
            return None;
        }
        let borrowed = object.try_borrow().ok()?;
        let position = self.invocation.position;
        let slot = self.native.values.cached_property_slot(
            &borrowed, key, self.function_id as u32, position.pc,
        )?;
        if !borrowed.properties.keeps_layout(slot, value) {
            return None;
        }
        let growth = incoming.saturating_sub(borrowed.properties.get(slot)?.value.string_bytes());
        drop(borrowed);
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let used = active + self.native.retained_storage_bound(&mut self.retained_storage);
        if !self.native.values.charge_reserved_row(used, growth) {
            return None;
        }
        if let Some(bound) = &mut self.retained_storage {
            *bound += growth;
        }
        let value = value.clone();
        object.borrow_mut().properties.set_value(slot, value.clone());
        Some(self.assign(destination, value))
    }
}
