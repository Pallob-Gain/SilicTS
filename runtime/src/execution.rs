// uVM shared interpreter/native execution services. Project license not selected.
use super::aot::{CompiledProgram, Context, OK, SUSPENDED, THROWN, TRAP};
use super::*;

#[cfg(not(target_os = "espidf"))]
impl Package {
    /// Skip repeat value checks only after the safe loader has verified every
    /// register. This never changes type verification or execution semantics.
    pub fn disable_register_checks_for_profiling(&mut self) {
        for function in &mut self.functions {
            // The interpreter decodes final moves using the source register's
            // representation. Unchecked profiling no longer has that table.
            function.final_moves = Box::default();
            function.register_reps = None;
        }
    }
}

#[path = "frame_arena.rs"]
mod frame_arena;
pub(super) use frame_arena::Registers;
pub(super) const CALL_LENT_MASK: u8 = frame_arena::MIXED;

struct SuspendedFrame {
    function: usize,
    base: frame_arena::Caller,
    register_strings: usize,
    destination: u8,
    // Before RETURN, bits 0..6 select caller slots that die on success.
    // After a borrowed return, the high bit marks the selected parameter.
    // Both states fit the high byte of the old destination register.
    owner: u8,
}

// Shares the reservation operand, above its count or register and flag bit.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
const ROW_IS_SET: usize = 1 << 17;
const RETURN_LOAN: u8 = 1 << aot::CALL_OWNER_BITS;
const RETURN_TAKE: u8 = RETURN_LOAN >> 1;
const _: () = assert!(MAX_CALL_ARGUMENTS <= RETURN_TAKE as usize);

/// Fixed ESP-IDF firmware runs only fast native code and has no explicit
/// instruction budget: mount rejects one (`Runtime::mount`).
pub(super) const FIXED_FIRMWARE: bool = cfg!(all(target_os = "espidf", feature = "fixed-aot"));

/// The text bytes of an argument. Most arguments are captured variables,
/// objects or lists, which hold none.
#[inline(always)]
fn string_storage(value: &Value) -> usize {
    match value {
        Value::Cell(_) | Value::Object(_) | Value::Array(_) => 0,
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        Value::Heap(_) => 0,
        value => value.string_bytes(),
    }
}

impl SuspendedFrame {
    #[inline]
    fn returned_parameter(&self) -> Option<usize> {
        (self.owner & RETURN_LOAN != 0).then_some((self.owner & (RETURN_TAKE - 1)) as usize)
    }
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
    registers: Registers,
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
    invocation: aot::Invocation,
    resume: usize,
    // Only an owner-resumed async frame may consume the next microtask in place.
    turn_jobs: u16,
    // The last ready await proved the storage, checkpoint and collector
    // conditions, and a verified scalar repeat cannot change them. This is
    // private to the running owner and never enters a saved task.
    repeat_admitted: bool,
    base_depth: usize,
    compiled: Option<&'a CompiledProgram>,
    completion: Option<Rc<std::cell::RefCell<async_state::Promise>>>,
    #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
    generator: Option<Rc<std::cell::RefCell<generator_state::Generator>>>,
}

#[inline(always)]
fn mask_words(mask: &mut [u64]) -> *mut u64 {
    if mask.is_empty() { std::ptr::null_mut() } else { mask.as_mut_ptr() }
}

/// Let the register `$destination` own the reference `$item` instead of
/// another one of the same variant. No such value has string bytes, so the
/// frame's charge stays. Leave the function with None for every other pair.
macro_rules! replace_owner {
    ($slots:ident, $destination:ident, $item:ident) => {
        replace_owner!($slots, $destination, $item;
            Object Rc::ptr_eq, Array Rc::ptr_eq, ByteView Rc::ptr_eq, Callable Rc::ptr_eq,
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))] List Rc::ptr_eq,
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))] PrimitiveList typed::list::PrimitiveList::same,
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))] Heap typed::heap::ObjRef::same
        )
    };
    ($slots:ident, $destination:ident, $item:ident; $($(#[$gate:meta])* $kind:ident $same:path),*) => {
        match ($item, $slots.get($destination)?) {
            $($(#[$gate])* (Value::$kind(next), Some(Value::$kind(current))) => {
                if !$same(next, current) {
                    let next = next.clone();
                    if let Some(Some(Value::$kind(slot))) = $slots.get_mut($destination) { *slot = next; }
                }
            })*
            _ => return None,
        }
    };
}

impl Machine<'_> {
    #[inline(always)]
    fn constant_slots(&self) -> *const Value {
        self.constants.as_ptr()
    }

    #[inline(always)]
    fn publish_invocation(&mut self) {
        self.invocation.constants = self.constant_slots();
        self.invocation.control = self.native.system.control.poll_word();
        // Neither buffer moves while this machine runs. A child machine
        // borrows the read mask and returns the same allocation.
        self.invocation.states = self.states.as_mut_ptr();
        self.invocation.reads = mask_words(&mut self.dependencies);
        self.invocation.writes = mask_words(self.changed);
        self.registers.publish(&mut self.invocation);
    }

    #[cfg(any(test, debug_assertions))]
    pub(super) fn assert_invocation(&self) {
        self.registers.assert_published(&self.invocation);
        assert_eq!(self.invocation.constants, self.constant_slots());
        assert_eq!(self.invocation.control, self.native.system.control.poll_word());
        let words = |mask: &[u64]| if mask.is_empty() { std::ptr::null() } else { mask.as_ptr() };
        assert_eq!(self.invocation.states.cast_const(), self.states.as_ptr());
        assert_eq!(self.invocation.reads.cast_const(), words(&self.dependencies));
        assert_eq!(self.invocation.writes.cast_const(), words(self.changed));
    }

    /// Exchange ownership, including loans and suspension. This is the
    /// only replacement of a live Machine's register arena.
    #[inline(always)]
    fn set_registers(&mut self, registers: Registers) -> Registers {
        let old = std::mem::replace(&mut self.registers, registers);
        self.registers.publish(&mut self.invocation);
        old
    }

    #[inline(always)]
    fn take_registers(&mut self) -> Registers {
        self.set_registers(Registers::default())
    }

    #[cold]
    #[inline(never)]
    fn trap(&mut self, message: impl Into<String>) -> i32 {
        self.error = Some(ExecutionError::Trap(message.into()));
        TRAP
    }

    #[cold]
    #[inline(never)]
    pub(super) fn scalar_trap(&mut self, message: String) -> i32 {
        self.trap(message)
    }

    pub(super) fn fast_enabled(&self) -> bool {
        self.budget == 0
    }

    pub(super) fn failure_function(&self) -> usize {
        self.invocation.position.function as usize
    }

    pub(super) fn failure_pc(&self) -> usize {
        self.invocation.position.pc as usize
    }

    pub(super) fn set_failure(&mut self, function: usize, pc: usize) {
        self.invocation.position = aot::Position::at(function, pc);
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
        self.invocation.position.function = self.function_id as u32;
    }

    /// The invocation's diagnostic position record. Derived from the raw
    /// context pointer without creating a reference, so generated code can
    /// store through it between helper calls while no Rust borrow is live.
    /// # Safety
    /// `machine` must be the live context pointer of a native invocation.
    pub(super) unsafe fn position(machine: *mut Self) -> *mut aot::Position {
        std::ptr::addr_of_mut!((*machine).invocation).cast()
    }

    /// Add completed instructions whose individual charges native code
    /// deferred. This observes nothing and cannot fail: it runs on exit paths
    /// after a status was already decided, and before strict continuations.
    pub(super) fn account(&mut self, executed: u32) {
        self.metrics.charge(u64::from(executed));
    }

    /// Charge the deferred instructions of an unlimited-budget native frame,
    /// including its RETURN. Both representations have the same limits.
    fn charge_return(&mut self, executed: u32) -> i32 {
        if !FIXED_FIRMWARE {
            if self.budget != 0 {
                return self.trap(typed::panic::CHECKPOINT_BUDGET);
            }
            if executed > aot::MAX_CHECKPOINT_INSTRUCTIONS {
                return self.trap(typed::panic::CHECKPOINT_SIZE);
            }
        }
        self.account(executed);
        OK
    }

    pub(super) fn return_counted(&mut self, register_id: usize, executed: u32) -> i32 {
        if self.charge_return(executed) != OK { return TRAP; }
        self.return_value(register_id)
    }

    /// No managed register was written. The scalar is the frame's only
    /// escaping value. Existing owners still drop on ordinary frame exit.
    pub(super) fn return_scalar_counted(&mut self, kind: u32, bits: u64, executed: u32) -> i32 {
        if self.charge_return(executed) != OK { return TRAP; }
        let value = match kind {
            1..=10 => match primitives::Primitive::new(kind as u8, bits) {
                Ok(value) => Value::primitive(value),
                Err(error) => return self.trap(error),
            },
            11 => Value::Number(f64::from_bits(bits)),
            12 if bits <= 1 => Value::Bool(bits != 0),
            aot::RETURN_UNDEFINED if bits == 0 => Value::Undefined,
            _ => return self.trap(typed::panic::typed_violation()),
        };
        self.returned = Some(value);
        OK
    }

    pub(super) fn call_depth(&self) -> u32 {
        (self.base_depth + self.suspended.len() + 1) as u32
    }

    pub(super) fn call_depth_trap(&mut self, function: usize, pc: usize) -> i32 {
        if self.tick(function, pc) != OK {
            return TRAP;
        }
        self.trap(crate::typed::panic::CALL_DEPTH)
    }

    /// See `uvm_aot_attend`. The function has no frame, so the position goes
    /// back to the one below it.
    pub(super) fn attend(&mut self, function: usize, pc: usize, deep: bool) -> i32 {
        self.set_failure(function, pc);
        if deep { return self.trap(typed::panic::CALL_DEPTH); }
        let status = self.check_control();
        if status == OK { self.reclaim_position(); }
        status
    }

    pub(super) fn checkpoint(&mut self, function: usize, pc: usize, executed: u32) -> i32 {
        self.checkpoint_as::<FIXED_FIRMWARE>(function, pc, executed)
    }

    /// `FIXED` is the fixed ESP-IDF firmware path. Mount rejects explicit
    /// budgets there, the builder-verified code passes constant counts of at
    /// most MAX_CHECKPOINT_INSTRUCTIONS and its own function and verified PCs,
    /// so only the position, the charge and the control check remain. The
    /// checkpoint cadence and every failure observation are unchanged.
    #[inline(always)]
    pub(super) fn checkpoint_as<const FIXED: bool>(
        &mut self,
        function: usize,
        pc: usize,
        executed: u32,
    ) -> i32 {
        self.set_failure(self.function_id, pc);
        if !FIXED {
            if self.budget != 0 {
                return self.trap(typed::panic::CHECKPOINT_BUDGET);
            }
            if executed > aot::MAX_CHECKPOINT_INSTRUCTIONS {
                return self.trap(typed::panic::CHECKPOINT_SIZE);
            }
            if function != self.function_id
                || pc >= self.functions[self.function_id].instruction_count
            {
                return self.trap(typed::panic::BAD_PC);
            }
        }
        // This is retrospective accounting: these pure operations have already
        // completed. The next operation/effect must not begin after a failed
        // checkpoint. A bounded explicit-budget invocation takes the strict path.
        self.metrics.charge(u64::from(executed));
        self.check_control()
    }

    #[inline]
    fn check_control(&mut self) -> i32 {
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

    pub(super) fn closure_function(&self, register_id: usize) -> Option<usize> {
        match self.registers.get(register_id)? {
            Some(Value::Callable(callable)) => callable.closed_function(),
            _ => None,
        }
    }

    /// The closure at an index of an ordinary list. The list keeps it.
    #[inline]
    fn listed(&self, list: usize, index: i32) -> Option<&async_state::Callable> {
        let Some(Value::Array(array)) = self.registers.get(list)? else { return None };
        // SAFETY: Nothing writes to the array while this shared borrow of the
        // machine lives.
        let array = unsafe { array.try_borrow_unguarded() }.ok()?;
        match array.items.get(usize::try_from(index).ok()?)?.as_ref()? {
            Value::Callable(callable) => Some(callable),
            _ => None,
        }
    }

    /// The function of that closure. The register that the read would have
    /// written gives up its old value.
    pub(super) fn list_function(&mut self, register_id: usize, list: usize, index: i32) -> Option<usize> {
        let function = self.listed(list, index)?.closed_function()?;
        if self.registers.get(register_id)?.is_some() { self.release_slots(register_id, 1); }
        Some(function)
    }

    /// CLOSURE_CAPTURE of that closure.
    pub(super) fn list_capture(&mut self, destination: usize, list: usize, index: i32, operand: usize) -> i32 {
        let value = self.listed(list, index).and_then(|callable| callable.capture(operand & 0xffff, operand >> 16));
        let Some(value) = value else { return self.trap(typed::panic::BAD_CAPTURES) };
        // A loop often finds the variable of the turn before.
        if let (Value::Cell(next), Some(Some(Value::Cell(current)))) = (&value, self.registers.get(destination)) {
            if variable::CellRef::ptr_eq(next, current) { return OK; }
        }
        self.assign(destination, value).map_or_else(|error| self.trap(error), |()| OK)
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
            Value::Primitive(k, bits) if *k == kind => Some(bits.0),
            _ => None,
        }
    }

    pub(super) fn set_scalar(&mut self, register_id: usize, value: Value) -> i32 {
        debug_assert!(matches!(
            value,
            Value::Number(_) | Value::Bool(_) | Value::Primitive(..)
        ));
        match self.assign_scalar(register_id, value) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    /// Store a scalar over an empty slot or another scalar. Neither value has
    /// text or shared storage, so the frame charge, the quota and the release
    /// of the old value cannot change. Any other slot takes the full path.
    /// The interpreter keeps it too, as that checks each result kind.
    #[inline(always)]
    fn assign_scalar(&mut self, id: usize, value: Value) -> Result<()> {
        if cfg!(target_os = "espidf") || self.compiled.is_some() {
            if let Some(slot) = self.registers.get_mut(id) {
                if matches!(slot, None | Some(Value::Number(_) | Value::Bool(_) | Value::Primitive(..)
                    | Value::Null | Value::Undefined))
                {
                    std::mem::forget(slot.replace(value));
                    return Ok(());
                }
            }
        }
        self.assign(id, value)
    }

    pub(super) fn release_slots(&mut self, first: usize, mut mask: u32) {
        while mask != 0 {
            let r = first + mask.trailing_zeros() as usize;
            mask &= mask - 1;
            // Drop common aliases directly. These roots have no per-slot
            // byte charge. Rust owns the inline decrement and final drop,
            // including any underlying descriptor or tracked weak entry.
            match self.registers[r].take() {
                Some(Value::Object(root)) => {
                    #[cfg(feature = "reuse-json-block")]
                    if Rc::strong_count(&root) == 1 {
                        self.native.values.recycle_json(root);
                        continue;
                    }
                    drop(root);
                }
                Some(Value::Cell(root)) => drop(root),
                Some(Value::Array(root)) => drop(root),
                #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
                Some(Value::List(root)) => drop(root),
                #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
                Some(Value::PrimitiveList(root)) => drop(root),
                #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                Some(Value::Heap(root)) => drop(root),
                Some(old) => self.invocation.register_strings -= old.string_bytes(),
                None => {}
            }
        }
    }

    #[cfg(not(target_os = "espidf"))]
    fn release_interpreted(&mut self, pc: usize) {
        let rows = &self.functions[self.function_id].releases;
        for row in rows[rows.partition_point(|row| (row.pc as usize) < pc)..].iter()
            .take_while(|row| row.pc as usize == pc) {
            self.release_slots(row.first as usize, row.dead);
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
            return self.trap(typed::panic::INSTRUCTION_LIMIT);
        }
        // This checks bounds and code identity, without fetching an instruction
        // or interpreting an opcode on the native execution path.
        if function != self.function_id || pc >= self.functions[self.function_id].instruction_count
        {
            return self.trap(typed::panic::BAD_PC);
        }
        self.metrics.charge(1);
        OK
    }

    fn assign(&mut self, id: usize, value: Value) -> Result<()> {
        let slot = self.assignment_slot(id, &value)?;
        *slot = Some(value);
        Ok(())
    }

    #[inline]
    fn string_headroom(
        native: &NativeState, bound: &mut Option<usize>, active: usize,
    ) -> Result<usize> {
        let mut retained = native.retained_storage_bound(bound);
        if active + retained > MAX_STRING_STORAGE_BYTES {
            // Replacement may have dropped a retained object's last owner.
            // Never reject an assignment based on a stale upper bound.
            retained = native.refresh_retained_storage_bound(bound);
        }
        MAX_STRING_STORAGE_BYTES.checked_sub(active + retained)
            .ok_or_else(|| "live string storage exceeds 4 MiB".into())
    }

    pub(super) fn grow_register_strings(&mut self, next: usize) -> Result<usize> {
        if next > MAX_STRING_STORAGE_BYTES {
            return Err("live string storage exceeds 4 MiB".into());
        }
        let active = *self.live_strings + self.suspended_strings + next;
        let room = Self::string_headroom(self.native, &mut self.retained_storage, active)?;
        self.invocation.register_strings = next;
        Ok(room)
    }

    fn assignment_slot(&mut self, id: usize, value: &Value) -> Result<&mut Option<Value>> {
        // Arguments, catch slots and resume destinations are opaque in v38.
        // Check each computed value in its owning frame before publishing it.
        #[cfg(not(target_os = "espidf"))]
        if self.compiled.is_none() {
            self.functions[self.function_id].check_register(id, value, self.failure_pc())?;
        }
        let incoming = value.string_bytes();
        if incoming > MAX_STRING_BYTES {
            return Err("produced string exceeds 65536 bytes".into());
        }
        let destination = self.registers.get_mut(id).ok_or(typed::panic::BAD_REGISTER)?;
        let previous = destination.as_ref().map_or(0, Value::string_bytes);
        let next = self.invocation.register_strings - previous + incoming;
        if next > self.invocation.register_strings {
            let active = *self.live_strings + self.suspended_strings + next;
            Self::string_headroom(self.native, &mut self.retained_storage, active)?;
        }
        self.invocation.register_strings = next;
        Ok(destination)
    }

    /// Store a JSON result, together with the following owned MOVE if the
    /// destination names one. Neither store of a value without string bytes
    /// can fail. Text repeats the MOVE exactly, at its own position.
    #[cfg(any(not(target_os = "espidf"), feature = "json-parse", feature = "json-decode"))]
    fn assign_json(&mut self, destination: usize, value: Value) -> Result<()> {
        if destination & aot::JSON_MOVES == 0 { return self.assign(destination, value); }
        let (target, temporary) = (destination & 0xffff, destination >> 16 & 0x7fff);
        let charge = value.string_bytes();
        if charge != 0 {
            self.assign(temporary, value)?;
            self.invocation.position.pc += 1;
            if let Err(error) = self.transfer_value(target, temporary) {
                self.account(1); // The emitter has not counted the MOVE yet.
                return Err(error);
            }
            self.invocation.register_strings -= charge;
            return Ok(());
        }
        if let Some(old) = self.registers.get_mut(temporary).and_then(Option::take) {
            self.invocation.register_strings -= old.string_bytes();
        }
        #[cfg(feature = "reuse-json-block")]
        return self.replace_record(target, value);
        #[cfg(not(feature = "reuse-json-block"))]
        self.assign(target, value)
    }

    /// Store a record in a slot that may hold the last reference to the
    /// previous JSON result. Only retire that one after validation.
    #[cfg(feature = "reuse-json-block")]
    fn replace_record(&mut self, destination: usize, value: Value) -> Result<()> {
        if let Some(Value::Object(old)) = self.assignment_slot(destination, &value)?.replace(value) {
            self.native.values.recycle_json(old);
        }
        Ok(())
    }

    // The source slot is never read, overwritten or suspended again. Its
    // original byte charge stays in register_strings through frame exit.
    // The destination still incurs the exact same charge and checks as a copy.
    fn transfer_value(&mut self, destination: usize, source: usize) -> Result<()> {
        let value = self.registers[source].take().expect("checked move source");
        match self.assignment_slot(destination, &value) {
            Ok(slot) => {
                // This can also drop the last reference to a JSON result.
                #[cfg(feature = "reuse-json-block")]
                if matches!(slot, Some(Value::Object(_))) && matches!(value, Value::Object(_)) {
                    if let Some(Value::Object(old)) = slot.replace(value) {
                        self.native.values.recycle_json(old);
                    }
                    return Ok(());
                }
                *slot = Some(value);
                Ok(())
            }
            Err(error) => {
                self.registers[source] = Some(value);
                Err(error)
            }
        }
    }

    pub(super) fn condition(&mut self, register_id: usize) -> i32 {
        match register(&self.registers, register_id).and_then(Value::boolean) {
            Ok(value) => i32::from(value),
            Err(error) => self.trap(error),
        }
    }

    #[inline]
    fn borrowed_parameter(&self, id: usize) -> bool {
        self.suspended.last().is_some_and(|frame| frame.base.borrows(id))
    }

    pub(super) fn return_value(&mut self, register_id: usize) -> i32 {
        // Keep a loan in its slot until leave() restores the caller. Only
        // then can we see whether that destination already owns the result.
        if let Some(caller) = self.suspended.last_mut().filter(|f| f.base.borrows(register_id)) {
            if self.registers[register_id].is_none() { return self.trap(crate::typed::panic::UNASSIGNED_REGISTER); }
            let take = register_id < aot::CALL_OWNER_BITS && caller.owner & (1 << register_id) != 0;
            caller.owner = RETURN_LOAN | register_id as u8 | if take { RETURN_TAKE } else { 0 };
            return OK;
        }
        match self.registers.get_mut(register_id).and_then(Option::take) {
            Some(value) => {
                self.returned = Some(value);
                OK
            }
            None => self.trap(crate::typed::panic::UNASSIGNED_REGISTER),
        }
    }

    pub(super) fn throw_value(&mut self, operand: usize) -> i32 {
        let slot = operand & !aot::THROW_ESCAPE;
        // A local handler may still read the throwing slot. An escaping
        // loan must also be restored to its owner on the unwind path.
        let result = if operand & aot::THROW_ESCAPE != 0 && !self.borrowed_parameter(slot) {
            self.registers.get_mut(slot).and_then(Option::take)
        } else {
            self.registers.get(slot).and_then(Option::clone)
        };
        let Some(value) = result else { return self.trap(crate::typed::panic::UNASSIGNED_REGISTER); };
        self.error = Some(ExecutionError::Thrown(value));
        THROWN
    }

    pub(super) fn catch_value(&mut self, register_id: usize) -> i32 {
        let Some(ExecutionError::Thrown(value)) = self.error.take() else {
            return self.trap(typed::panic::UNEXPECTED_CATCH);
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
        // Moving between frames only lends or clones existing roots.
        // Retained allocations cannot grow until a callee operation invalidates
        // the bound; dropping a frame can only make this upper bound looser.
        match self.push_frame(callee, destination, window) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    fn checked_arguments(&mut self, callee: usize, destination: usize, window: usize)
        -> Result<(std::ops::Range<usize>, usize)> {
        self.checked_roots(callee, destination, window, false)
    }

    fn checked_roots(&mut self, callee: usize, destination: usize, window: usize, chain: bool)
        -> Result<(std::ops::Range<usize>, usize)> {
        if self.base_depth + self.suspended.len() + 1 >= MAX_CALL_DEPTH {
            return Err(crate::typed::panic::CALL_DEPTH.into());
        }
        let filtered = window & aot::CALL_STORAGE_PROOF != 0;
        let raw = if filtered { window & !(aot::CALL_STORAGE_PROOF | aot::CALL_STORAGE_MASK) } else { window };
        let range = arguments(raw, self.registers.len()).ok_or(typed::panic::BAD_CALL_WINDOW)?;
        let target = self.functions.get(callee).ok_or(typed::panic::BAD_CALL_TARGET)?;
        // A chain scans a common set of caller roots. Its logical argument
        // permutations never populate a callee frame. Real frames still
        // require space for the complete incoming window.
        if destination >= self.registers.len() || (!chain && range.len() > target.registers) {
            return Err(typed::panic::BAD_CALL_WINDOW.into());
        }
        let mut argument_strings = 0;
        if filtered {
            // The host independently verified every reaching definition.
            // Numeric, Boolean and nullish slots cost zero. Only inspect
            // opaque or string roots, in their original argument order.
            let mut mask = (window & aot::CALL_STORAGE_MASK) >> aot::CALL_STORAGE_SHIFT;
            if mask >> range.len().min(8) != 0 {
                return Err(typed::panic::BAD_CALL_WINDOW.into());
            }
            while mask != 0 {
                let id = range.start + mask.trailing_zeros() as usize;
                argument_strings += register(&self.registers, id)?.string_bytes();
                mask &= mask - 1;
            }
        } else {
            for id in range.clone() {
                argument_strings += register(&self.registers, id)?.string_bytes();
            }
        }
        if argument_strings > 0 { self.admit_strings(argument_strings)?; }
        Ok((range, argument_strings))
    }

    /// The texts among the arguments of a new frame count a second time.
    fn admit_strings(&mut self, argument_strings: usize) -> Result<()> {
        let active = *self.live_strings
            + self.suspended_strings
            + self.invocation.register_strings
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
        Ok(())
    }

    fn projection_fits(&mut self, bytes: usize, copies: usize, chain: bool) -> bool {
        if bytes == 0 || copies == 0 { return true; }
        // A sequence may retry only before its first entry. External
        // producers could grow the retained total after that preflight.
        if chain && !self.native.external_storage_stable() { return false; }
        let live = *self.live_strings + self.suspended_strings + self.invocation.register_strings;
        let bound = self.native.retained_storage_bound(&mut self.retained_storage);
        live + bound + bytes * (1 + copies) <= MAX_STRING_STORAGE_BYTES
    }

    /// The compiler proved a direct or conditional RETURN of a parameter.
    /// No callee instruction can mutate or suspend its input window. Keep
    /// its logical quota, call-depth and cancellation checks even though no
    /// physical frame is required. Only the escaping result gets an owner.
    pub(super) fn forward_ref(&mut self, callee: usize, destination: usize, window: usize, operand: usize) -> i32 {
        let parameter = operand & 255;
        let return_pc = ((operand & (aot::FORWARD_TAKE - 1)) >> aot::FORWARD_PC_SHIFT)
            | ((operand >> aot::FORWARD_PAGE_SHIFT) << 4);
        let depth = (operand >> aot::FORWARD_DEPTH_SHIFT) & (aot::FORWARD_LIMIT - 1);
        let copies = (operand >> aot::FORWARD_SCRATCH_SHIFT) & (aot::FORWARD_LIMIT - 1);
        let prefix = window >> aot::FORWARD_PREFIX_SHIFT;
        let chain = window & aot::FORWARD_CHAIN != 0;
        let roots = window & (aot::FORWARD_CHAIN - 1);
        let (args, argument_strings) = match self.checked_roots(callee, destination, roots, chain) {
            Ok(input) => input,
            // A preceding MOVE could have failed before CALL reached a
            // depth or quota limit. Retry that prefix in its original order.
            Err(_) if prefix != 0 => return aot::SCALAR_DECLINED,
            Err(error) => return self.trap(error),
        };
        if return_pc >= aot::FORWARD_LIMIT || depth > return_pc || parameter >= args.len() || self.budget != 0 {
            return self.trap(typed::panic::BAD_PROJECTION);
        }
        if chain && (destination != args.start + parameter || copies != 0 || operand & aot::FORWARD_TAKE != 0) {
            return self.trap(typed::panic::BAD_PROJECTION);
        }
        // Every skipped copy holds at most the string bytes already in
        // the incoming window. Ignore overwrites and releases for this
        // upper bound. Near quota, the original code must perform each
        // assignment in order and report the exact trapping MOVE.
        if !self.projection_fits(argument_strings, copies + prefix, chain) {
            return aot::SCALAR_DECLINED;
        }
        #[cfg(feature = "profiling")]
        self.native.profiler.enter(callee, false, self.call_depth() as usize + 1);
        self.set_failure(callee, 0);
        let status = self.check_control();
        #[cfg(feature = "profiling")]
        self.native.profiler.leave();
        if status != OK {
            return status;
        }
        self.set_failure(callee, return_pc);
        self.account(1 + depth as u32);
        let source = args.start + parameter;
        // Publish at the same logical charge as a copy. A failed store keeps
        // both original roots. A loan from the parent must be returned intact.
        if let Err(error) = self.publish_argument(destination, source, operand & aot::FORWARD_TAKE != 0) {
            return self.trap(error);
        }
        self.reclaim_position();
        OK
    }

    #[inline]
    #[allow(clippy::too_many_arguments)]
    pub(super) fn try_length_call(
        &mut self, wrapper: usize, destination: usize, window: usize, selector: usize,
        call_pc: usize, slot: usize, read_pc: usize, work: u32,
    ) -> i32 {
        self.try_selected_read(wrapper, destination, window, selector, call_pc, slot, read_pc, work,
            |m, source| m.sequence_count(values::sequence::len(register(&m.registers, source)?)?))
    }

    #[inline]
    #[allow(clippy::too_many_arguments)]
    pub(super) fn try_field_call(
        &mut self, wrapper: usize, destination: usize, window: usize, selector: usize,
        call_pc: usize, slot: usize, read_pc: usize, work: u32, operand: usize,
        bits: Option<&mut u64>,
    ) -> i32 {
        self.try_selected_read(wrapper, destination, window, selector, call_pc, slot, read_pc, work,
            |m, source| {
                let value = m.checked_field(source, operand, None)?;
                // The checked reader already established the descriptor's
                // exact kind. Capture its bits before overwriting any alias.
                if let Some(out) = bits { *out = aot::scalar_parts(&value).1; }
                Ok(value)
            })
    }

    /// A verified wrapper reads one scalar, optionally through a selector.
    /// Borrow unchanged caller roots. Decline before any entry checks or
    /// instruction charges. Each reader specializes independently so
    /// length-only builds need no field-access code.
    #[allow(clippy::too_many_arguments)]
    fn try_selected_read(
        &mut self, wrapper: usize, destination: usize, window: usize, selector: usize,
        call_pc: usize, slot: usize, read_pc: usize, work: u32,
        read: impl FnOnce(&mut Self, usize) -> Result<Value>,
    ) -> i32 {
        let depth = self.call_depth() as usize;
        let copies = window >> aot::FORWARD_PREFIX_SHIFT;
        if self.budget != 0 || read_pc >= aot::FORWARD_LIMIT - 1
            || work == 0 || work >= aot::MAX_CHECKPOINT_INSTRUCTIONS
        {
            return aot::SCALAR_DECLINED;
        }
        // checked_arguments checks the wrapper's depth and input charge.
        // A direct projection has no second entry or extra physical frame.
        let prefix = if call_pc == aot::DIRECT_READ_PC {
            if selector != wrapper || copies > read_pc || work > read_pc as u32 + 1 {
                return aot::SCALAR_DECLINED;
            }
            0
        } else {
            if depth + 2 > MAX_CALL_DEPTH || copies == 0 || selector >= self.functions.len()
                || call_pc >= read_pc || work <= call_pc as u32 + 1
            {
                return aot::SCALAR_DECLINED;
            }
            call_pc as u32 + 1
        };
        let roots = window & (aot::FORWARD_CHAIN - 1);
        let Ok((range, bytes)) = self.checked_arguments(wrapper, destination, roots) else {
            return aot::SCALAR_DECLINED;
        };
        if slot >= range.len() || !self.projection_fits(bytes, copies, prefix != 0) {
            return aot::SCALAR_DECLINED;
        }

        #[cfg(feature = "profiling")]
        self.native.profiler.enter(wrapper, false, depth + 1);
        self.set_failure(wrapper, 0);
        let mut status = self.check_control();
        if status == OK && prefix != 0 {
            self.account(prefix);
            #[cfg(feature = "profiling")]
            self.native.profiler.enter(selector, false, depth + 2);
            self.set_failure(selector, 0);
            status = self.check_control();
            #[cfg(feature = "profiling")]
            self.native.profiler.leave();
        }
        #[cfg(feature = "profiling")]
        self.native.profiler.leave();
        if status != OK { return status; }

        // Charge the wrapper RETURN only on success and publish after
        // consuming the owner, even when it aliases the destination.
        self.account(work - prefix);
        self.set_failure(wrapper, read_pc);
        let result = match read(self, range.start + slot) {
            Ok(result) => result,
            Err(error) => return self.trap(error),
        };
        self.account(1);
        self.set_failure(wrapper, read_pc + 1);
        if let Err(error) = self.assign(destination, result) { return self.trap(error); }
        self.reclaim_position();
        OK
    }

    // Both real and projected calls publish only at the caller boundary.
    // transfer_value rolls back a failed store. Deduct the original charge
    // only after successful publication, when the source is physically gone.
    fn publish_argument(&mut self, destination: usize, source: usize, take: bool) -> Result<()> {
        if destination == source { return Ok(()); }
        let value = register(&self.registers, source)?;
        if take && !self.borrowed_parameter(source) {
            let bytes = value.string_bytes();
            self.transfer_value(destination, source)?;
            self.invocation.register_strings -= bytes;
            Ok(())
        } else {
            if let Some(owned) = frame_arena::copy_owner(value, self.registers[destination].as_ref()) {
                self.assign(destination, owned)?;
            }
            Ok(())
        }
    }

    fn push_frame(&mut self, callee: usize, destination: usize, window: usize) -> Result<()> {
        let borrow = window & aot::BORROW_SUFFIX != 0;
        let owners = (window & aot::CALL_OWNER_MASK) >> aot::CALL_OWNER_SHIFT;
        let take_mixed = window & aot::CALL_TAKE_MIXED != 0;
        let raw = window & !(aot::BORROW_SUFFIX | aot::CALL_OWNER_MASK | aot::CALL_TAKE_MIXED);
        let (range, argument_strings) = self.checked_arguments(callee, destination, raw)?;
        if owners >> range.len().min(aot::CALL_OWNER_BITS) != 0 || (take_mixed && (borrow || owners == 0)) {
            return Err(typed::panic::BAD_CALL_WINDOW.into());
        }
        let target = &self.functions[callee];
        // Reserve both halves before switching frames. Once enter succeeds
        // the caller descriptor must be installed without another allocation.
        self.suspended.try_reserve(1).map_err(|_| "call frame allocation failed")?;
        let selected = if borrow { 0 } else { owners as u8 };
        let base = self.registers.enter_window(range, target.registers, borrow, selected)?;
        self.registers.publish(&mut self.invocation);
        self.suspended.push(SuspendedFrame {
            function: self.function_id,
            base,
            register_strings: self.invocation.register_strings,
            destination: destination as u8,
            owner: if borrow || take_mixed { owners as u8 } else { 0 },
        });
        self.suspended_strings += self.invocation.register_strings;
        self.invocation.register_strings = argument_strings;
        self.function_id = callee;
        self.returned = None;
        self.resume = 0;
        self.repeat_admitted = false;
        #[cfg(feature = "profiling")]
        {
            let depth = self.call_depth() as usize;
            self.native.profiler.enter(callee, false, depth);
        }
        Ok(())
    }

    /// Enter a callee whose body takes its scalars as native arguments. The
    /// checks, their order and their positions are those of `prepare_call`,
    /// followed by the check at the entry of the callee. The host verified the
    /// target, the size of its frame, the window and the proofs in `frame`
    /// and `texts` (see `aot::open_frame`).
    #[inline]
    pub(super) fn open_call(&mut self, callee: usize, size: usize, frame: u32, mut texts: u32) -> i32 {
        let depth = self.suspended.len();
        if self.base_depth + depth + 1 >= MAX_CALL_DEPTH { return self.trap(typed::panic::CALL_DEPTH); }
        debug_assert!(!FIXED_FIRMWARE || self.budget == 0);
        debug_assert_eq!(size, self.functions[callee].registers);
        debug_assert_eq!(self.registers.len(), self.functions[self.function_id].registers);
        let [first, lent, destination, owner] = frame.to_le_bytes();
        let mut strings = 0;
        while texts != 0 {
            let lowest = 31 - (texts & texts.wrapping_neg()).leading_zeros();
            // SAFETY: the host verified this window.
            let slot = unsafe { self.registers.slot(first as usize + lowest as usize) };
            debug_assert!(slot.is_some());
            strings += slot.as_ref().map_or(0, string_storage);
            texts &= texts - 1;
        }
        if strings != 0 {
            if let Err(error) = self.admit_strings(strings) { return self.trap(error); }
        }
        // SAFETY: the host verified the window and the body.
        let base = match unsafe { self.registers.share(size, first, lent) } {
            Some(base) if depth != self.suspended.capacity() => base,
            opened => {
                if let Some(base) = opened { unsafe { self.registers.leave_shared(base, [0].as_ptr()) }; }
                if let Err(error) = self.reserve_frame(size) { return self.trap(error); }
                match unsafe { self.registers.share(size, first, lent) } {
                    Some(base) => base,
                    None => return self.trap(typed::panic::BAD_CALL_WINDOW),
                }
            }
        };
        self.registers.publish(&mut self.invocation);
        // SAFETY: the list has room for one more frame.
        unsafe {
            self.suspended.as_mut_ptr().add(depth).write(SuspendedFrame {
                function: self.function_id,
                base,
                register_strings: self.invocation.register_strings,
                destination,
                owner,
            });
            self.suspended.set_len(depth + 1);
        }
        self.suspended_strings += self.invocation.register_strings;
        self.invocation.register_strings = strings;
        self.function_id = callee;
        debug_assert!(self.returned.is_none());
        self.resume = 0;
        self.repeat_admitted = false;
        #[cfg(feature = "profiling")]
        self.native.profiler.enter(callee, false, self.base_depth + depth + 2);
        self.set_failure(callee, 0);
        // The callee observes a stop request at its first instruction, as
        // `uvm_aot_enter` does.
        // SAFETY: the word lives as long as the control of this owner.
        if unsafe { (*self.invocation.control).load(std::sync::atomic::Ordering::Relaxed) } != 0 {
            let status = self.checkpoint(callee, 0, 0);
            if status != OK { return self.finish_call(status); }
        }
        OK
    }

    /// Room for one more frame, in the order of `push_frame`.
    #[cold]
    #[inline(never)]
    fn reserve_frame(&mut self, size: usize) -> Result<()> {
        self.suspended.try_reserve(1).map_err(|_| "call frame allocation failed")?;
        self.registers.reserve(size)
    }

    /// The arguments of the frame that `open_call` has just opened and that
    /// its caller does not lend.
    pub(super) fn own_arguments(&mut self, mut arguments: u32) {
        let Some(caller) = self.suspended.last() else { return };
        while arguments != 0 {
            // SAFETY: the host verified the window.
            unsafe { self.registers.own_argument(caller.base, arguments.trailing_zeros() as usize); }
            arguments &= arguments - 1;
        }
    }

    /// Leave a callee that ended well and delivered its scalar, or nothing,
    /// to the native code of its caller. `owned` counts and names the
    /// registers of the callee that can own something.
    pub(super) fn close_call(&mut self, executed: u32, owned: *const u8) {
        self.leave_call(executed, owned);
        self.reclaim_position();
    }

    #[inline(always)]
    fn leave_call(&mut self, executed: u32, owned: *const u8) -> Option<SuspendedFrame> {
        self.account(executed);
        let Some(caller) = self.suspended.pop() else {
            debug_assert!(false, "a closed call has a caller");
            return None;
        };
        #[cfg(feature = "profiling")]
        self.native.profiler.leave();
        debug_assert!(self.returned.is_none());
        self.suspended_strings -= caller.register_strings;
        // SAFETY: the host verified the list.
        unsafe { self.registers.leave_shared(caller.base, owned); }
        self.registers.publish(&mut self.invocation);
        self.invocation.register_strings = caller.register_strings;
        self.function_id = caller.function;
        Some(caller)
    }

    /// The same for a callee that ended well with the managed value in its
    /// register `from`. The value moves straight to the caller.
    #[inline]
    pub(super) fn close_value(&mut self, executed: u32, owned: *const u8, from: usize, destination: usize) -> i32 {
        // A lent argument still belongs to the caller. It is copied once the
        // caller has its frame back.
        let lent = self.borrowed_parameter(from);
        let value = if lent { None } else { self.registers[from].take() };
        let Some(caller) = self.leave_call(executed, owned) else { return self.trap(typed::panic::UNEXPECTED_RETURN) };
        let published = match value {
            Some(value) if string_storage(&value) == 0 => {
                let slot = &mut self.registers[destination];
                let previous = slot.as_ref().map_or(0, string_storage);
                *slot = Some(value);
                self.invocation.register_strings -= previous;
                self.reclaim_position();
                return OK;
            }
            Some(value) => self.assign(destination, value),
            None if !lent => return self.trap(typed::panic::UNASSIGNED_REGISTER),
            None => {
                let take = from < aot::CALL_OWNER_BITS && caller.owner & (1 << from) != 0;
                self.publish_argument(destination, caller.base.source(from), take)
            }
        };
        match published {
            Ok(()) => {
                self.reclaim_position();
                OK
            }
            Err(error) => self.trap(error),
        }
    }

    // Read the produced value before finish_call moves it into the caller.
    // Publish bits only after the frame has been restored and assignment
    // succeeded. A mismatch still completes the call exactly once.
    #[inline]
    pub(super) fn finish_call_scalar(&mut self, status: i32, tag: u32, out: &mut u64) -> i32 {
        let result = self.returned.as_ref().or_else(|| {
            let slot = self.suspended.last()?.returned_parameter()?;
            self.registers[slot].as_ref()
        });
        let bits = result.map_or(Err(aot::SCALAR_MISMATCH), |value| aot::produced_scalar(value, tag));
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
        self.complete_frame::<false>(status)
    }

    // Native-only specialization for a checked, never-readable immediate
    // result. Still pop the same frame and propagate failure and loans.
    #[inline]
    pub(super) fn complete_frame<const DISCARD: bool>(&mut self, status: i32) -> i32 {
        let Some(caller) = self.suspended.pop() else {
            return self.trap(typed::panic::UNEXPECTED_RETURN);
        };
        #[cfg(feature = "profiling")]
        self.native.profiler.leave();
        self.suspended_strings -= caller.register_strings;
        self.registers.leave(caller.base);
        self.registers.publish(&mut self.invocation);
        self.invocation.register_strings = caller.register_strings;
        self.function_id = caller.function;
        match status {
            OK => {
                let destination = caller.destination as usize;
                let result = if let Some(slot) = caller.returned_parameter() {
                    self.publish_argument(destination, caller.base.source(slot), caller.owner & RETURN_TAKE != 0)
                } else if let Some(value) = self.returned.take() {
                    if DISCARD { Ok(()) } else { self.assign(destination, value) }
                } else {
                    return self.trap(typed::panic::NO_RESULT);
                };
                match result {
                    Ok(()) => {
                        self.reclaim_position();
                        OK
                    }
                    Err(error) => self.trap(error),
                }
            }
            THROWN if matches!(self.error, Some(ExecutionError::Thrown(_))) => THROWN,
            TRAP if matches!(self.error, Some(ExecutionError::Trap(_))) => TRAP,
            _ => self.trap(typed::panic::CALL_STATUS),
        }
    }

    /// Native entry to opcode 41. A callee without an await always completes
    /// here, so its body can use the frame of an ordinary call. Its Promise is
    /// only made for a caller that can observe one. Its slot is taken before the
    /// body starts, so the body meets the Promise limit where the interpreter
    /// does. Close to the limit the general path makes each Promise as before.
    pub(super) fn async_call(&mut self, a: usize, b: usize, c: usize) -> i32 {
        if b & aot::PLAIN_ASYNC_CALL == 0 {
            return self.perform::<41>(a, b, c);
        }
        let private = b & aot::PRIVATE_ASYNC_CALL != 0;
        let callee = b & !(aot::PLAIN_ASYNC_CALL | aot::PRIVATE_ASYNC_CALL);
        let body = self.compiled.filter(|_| self.budget == 0
            && self.native.asynchronous.has_room_for_plain_call()).map(|code| code.functions[callee]);
        let Some(body) = body else {
            return self.perform::<41>(a, b & !aot::PLAIN_ASYNC_CALL, aot::plain_window(c));
        };
        if self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
        }
        // The caller's own position in a loop of awaits is still valid.
        let (resume, admitted) = (self.resume, self.repeat_admitted);
        // Nothing has moved when the frame or its texts do not fit. The general
        // path then fails at the same instruction as the interpreter.
        if self.push_frame(callee, a, c).is_err() {
            return self.perform::<41>(a, b & !aot::PLAIN_ASYNC_CALL, aot::plain_window(c));
        }
        self.native.asynchronous.plain_calls += 1;
        let context = (self as *mut Machine<'_>).cast::<Context>();
        // As in run_current: the body only reaches this owner through ctx.
        let status = unsafe { body(context) };
        self.native.asynchronous.plain_calls -= 1;
        let status = self.finish_async_call(status, private);
        self.resume = resume;
        self.repeat_admitted = admitted;
        status
    }

    fn finish_async_call(&mut self, status: i32, private: bool) -> i32 {
        let thrown = status == THROWN && matches!(self.error, Some(ExecutionError::Thrown(_)));
        if status != OK && !thrown { return self.finish_call(status); }
        let lent = self.suspended.last().and_then(SuspendedFrame::returned_parameter);
        let result = lent.map_or(self.returned.as_ref(), |slot| self.registers[slot].as_ref());
        // An await gives a plain value the same turn as a fulfilled Promise.
        // A returned Promise is adopted first, which takes further turns.
        if status == OK && private && !matches!(result, Some(Value::Promise(_))) {
            return self.finish_call(OK);
        }
        let value = if thrown {
            match self.error.take() { Some(ExecutionError::Thrown(value)) => Some(value), _ => None }
        } else if lent.is_some() {
            result.cloned()
        } else {
            self.returned.take()
        };
        // End the frame with an empty result, then publish the Promise.
        if let Some(frame) = self.suspended.last_mut() { frame.owner = 0; }
        self.returned = value.is_some().then_some(Value::Undefined);
        let destination = self.suspended.last().map_or(0, |frame| frame.destination as usize);
        let status = self.finish_call(OK);
        let Some(value) = value.filter(|_| status == OK) else { return status; };
        if thrown || matches!(value, Value::Promise(_)) || value.string_bytes() != 0 {
            self.retained_storage = None;
        }
        let promise = match self.native.asynchronous.promise() {
            Ok(promise) => promise,
            Err(error) => return self.trap(error),
        };
        super::async_state::settle(&promise, value, thrown);
        match self.assign(destination, Value::Promise(promise)) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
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
        if (matches!(OPCODE, 35..=59 | 72) || (OPCODE == 84 && c >> 16 == 1)
            || (cfg!(any(not(target_os = "espidf"), feature = "rooted-fields"))
                && matches!(OPCODE, 73 | 74) && (c >> 16) as u8 == 13))
            && self.native.collect_cycles_if_needed()
        {
            self.retained_storage = None;
        }
        if OPCODE == 42 {
            return self.await_operation(a, b, c, false);
        }
        #[cfg(feature = "threading")]
        {
            if self.native.threading.worker() && matches!(OPCODE, 1 | 2 | 19..=22 | 29..=32 | 34) {
                return self
                    .trap(typed::panic::WORKER_RESOURCES);
            }
            if OPCODE == 35 {
                let Some(import) = self.imports.get(b).copied() else {
                    return self.trap(typed::panic::BAD_IMPORT);
                };
                if let native::Import::Thread(operation) = import {
                    self.retained_storage = None;
                    let args = arguments(c, self.registers.len())
                        .ok_or_else(|| crate::typed::panic::BAD_THREAD_WINDOW.to_string())
                        .and_then(|range| {
                            range
                                .map(|i| register(&self.registers, i).cloned())
                                .collect::<Result<Vec<_>>>()
                        });
                    return match args
                        .and_then(|args| threading::invoke(operation, &args, self.native))
                        .and_then(|value| {
                            if *self.live_strings
                                + self.invocation.register_strings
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
                        typed::panic::WORKER_IMPORT,
                    );
                }
            }
        }
        // The worker check above also applies to borrowed native callbacks.
        // Only selected firmware contains this branch and its trampoline.
        #[cfg(any(not(target_os = "espidf"), feature = "native-callbacks"))]
        if OPCODE == 35 {
            if let Some(native::Import::External(binding)) = self.imports.get(b).copied() {
                if binding.parameters.last().is_some_and(|t| t.is_callback()) {
                    self.retained_storage = None;
                    let result = self.call_with_callback(binding, c);
                    self.retained_storage = None;
                    return match result.and_then(|value| self.assign(a, value)) {
                        Ok(()) => OK,
                        Err(message) => self.trap(message),
                    };
                }
            }
        }
        // Clock reads return a scalar and cannot add owner-managed payload.
        // External completion/network/thread bytes are still checked separately
        // by retained_storage_bound, including arrivals during a platform read.
        let fixed_native_storage = matches!(OPCODE, 48 | 49)
            || OPCODE == 35 && matches!(self.imports.get(b), Some(native::Import::ClockMicroseconds));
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
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if OPCODE == 72 && (cfg!(target_os = "espidf") || self.compiled.is_some())
            && matches!(self.registers.get(a), Some(Some(Value::Object(_) | Value::Heap(_))))
            && self.renew_record(a, b, c, None)
        {
            return OK;
        }
        // This is shared by the interpreter and every AOT opcode helper. Only
        // operations already classified as unable to grow retained storage can
        // keep the cached bound. Calls/async/native operations default to dirty.
        if matches!(OPCODE, 35..=59 | 72)
            && !fixed_native_storage
            // Cell reads charge copies on assignment. The write path
            // invalidates both bounds before testing a larger payload.
            && !matches!(OPCODE, 38 | 39)
            // call_inputs transfers the bound through the callee's guards.
            // Adoption, rejection, charged settlements,
            // rest packing and resolvers all invalidate it explicitly.
            && !matches!(OPCODE, 40 | 41 | 56..=58)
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
        #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
        // The AOT stack planner charges opcode 55 once. Never invoke an
        // application function here or in value_operation. Callback dispatch
        // must be a separate instruction visible to the call graph.
        if OPCODE == 55 && matches!(b, 209 | 210) {
            let Some(args) = arguments(c, self.registers.len()).filter(|range| range.len() == 2) else {
                return self.trap(typed::panic::BAD_JSON_ARGUMENTS);
            };
            return self.json_schema(a, b, args.start, args.start + 1);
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

    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    pub(super) fn number_window(&self, receiver: usize) -> Option<(*mut f64, u32)> {
        let Value::List(list) = register(&self.registers, receiver).ok()? else { return None };
        Some(list.window())
    }

    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    pub(super) fn machine_list_window(&self, receiver: usize, kind: u32) -> Option<(*const u8, u32)> {
        let Value::PrimitiveList(list) = register(&self.registers, receiver).ok()? else { return None };
        list.read_window(kind)
    }

    /// Run a list literal whose elements the image holds in order. Normally
    /// the list borrows them. Near a storage limit the original instructions
    /// run one by one instead, with their own PCs, charges and collections.
    /// # Safety
    /// See `uvm_aot_list_table`. `value` and `length` are registers without
    /// storage that nothing reads before their next definition.
    #[cfg(any(not(target_os = "espidf"), feature = "flash-lists"))]
    pub(super) unsafe fn list_table(&mut self, table: &aot::ListTable, list: usize, value: usize, length: usize) -> i32 {
        let (kind, count) = (table.kind as u8, table.length as usize);
        // The constructor serves an earlier collection request first.
        if self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
        }
        let other = *self.live_strings
            + self.invocation.register_strings
            + self.suspended_strings
            + self.native.non_value_storage_bytes();
        if let Some(borrowed) = self.native.values.list_table(kind, table.words, count, other) {
            self.retained_storage = None;
            return match self.assign(list, borrowed) {
                Ok(()) => OK,
                Err(error) => self.trap(error),
            };
        }
        let polls = if table.poll_count == 0 { &[] } else {
            std::slice::from_raw_parts(table.polls, table.poll_count as usize)
        };
        let status = self.build_list(table, polls, list, value, length);
        if status != OK {
            // The caller charges a completed literal, never part of one.
            self.account(self.invocation.position.pc - table.pc + 1);
        }
        status
    }

    #[cfg(any(not(target_os = "espidf"), feature = "flash-lists"))]
    unsafe fn build_list(
        &mut self, table: &aot::ListTable, mut polls: &[u32], list: usize, value: usize, length: usize,
    ) -> i32 {
        let (kind, function) = (table.kind as u8, self.function_id);
        if let Err(error) = self.assign(value, Value::Primitive(kind, primitives::Bits(0))) {
            return self.trap(error);
        }
        let status = self.perform::<55>(list, 219, 1 << 16 | value);
        if status != OK { return status; }
        let mut pc = table.pc;
        for index in 0..table.length as usize {
            // One constant and one push, each after any polls.
            for _ in 0..2 {
                pc += 1;
                while let Some((_, rest)) = polls.split_first().filter(|(poll, _)| **poll == pc) {
                    let status = self.checkpoint(function, pc as usize, 0);
                    if status != OK { return status; }
                    polls = rest;
                    pc += 1;
                }
            }
            let word = typed::list::table_word(kind, table.words, index);
            if let Err(error) = self.assign(value, Value::Primitive(kind, primitives::Bits(word))) {
                return self.trap(error);
            }
            self.set_failure(function, pc as usize);
            let status = self.perform::<84>(length, list, 1 << 16 | (value + 1));
            if status != OK { return status; }
        }
        OK
    }

    // ABI2 receives a borrowed window containing exactly its verified inputs.
    // Keep opcode 35's collection, thread, quota and trap order on this path.
    #[inline(always)]
    pub(super) fn exact_call<const N: usize, const BUFFERS: usize>(
        &mut self, destination: usize, first: usize, entry: native::ExactBinding,
    ) -> i32 {
        if self.native.collect_cycles_if_needed() { self.retained_storage = None; }
        #[cfg(feature = "threading")]
        if self.native.threading.worker() {
            return self.trap(typed::panic::WORKER_IMPORT);
        }
        self.retained_storage = None;
        let Some(args) = self.registers.get(first..first.saturating_add(N)) else {
            return self.trap(typed::panic::BAD_ARGUMENTS);
        };
        let machine = crate::machine_numbers(self.functions);
        let result = if machine {
            native::exact::direct::<N, BUFFERS, true>(entry, args, &mut self.native.external_states)
        } else {
            native::exact::direct::<N, BUFFERS, false>(entry, args, &mut self.native.external_states)
        };
        match result.and_then(|value| self.assign(destination, value)) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    // Decode only compiler-created native operands. On a checked host a
    // forged hint outside typed AOT remains an invalid slot. Fixed firmware
    // accepts only the trusted generated functions linked by the builder.
    #[inline(always)]
    pub(super) fn gc_operand(&mut self, operand: usize) -> usize {
        if operand & aot::GC_FRESH != 0 {
            #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
            if !self.compiled.is_some_and(CompiledProgram::typed_native) {
                return operand;
            }
            return operand & !aot::GC_FRESH;
        }
        if self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
        }
        operand
    }

    // Only publish to native storage. The generated caller decides when a
    // managed consumer needs a register write. Trap before publishing on error.
    #[inline]
    pub(super) fn read_clock_i64<const WALL: bool>(&mut self, poll: bool, out: &mut i64) -> i32 {
        if self.gc_operand(if poll { 0 } else { aot::GC_FRESH }) != 0 {
            return self.trap(crate::typed::panic::UNVERIFIED_CLOCK);
        }
        let sample = if WALL {
            self.native.wall_time_ms_i64()
        } else {
            self.native.monotonic_us_i64()
        };
        match sample {
            Ok(time) => {
                *out = time;
                OK
            }
            Err(message) => self.trap(message),
        }
    }

    pub(super) fn byte_window(&self, receiver: usize) -> Option<(*const u8, u32)> {
        buffers::byte_window(register(&self.registers, receiver).ok()?)
    }

    pub(super) fn machine_view_window(&self, receiver: usize, kind: u32) -> Option<(*const u8, u32)> {
        buffers::machine_view_window(register(&self.registers, receiver).ok()?, kind)
    }

    pub(super) fn packed_window(&self, receiver: usize, kind: u32) -> Option<(*const u8, u32)> {
        buffers::packed_window(register(&self.registers, receiver).ok()?, kind)
    }

    pub(super) fn packed_windows(
        &self, src: usize, dst: usize, kinds: u32,
    ) -> Option<(*mut u8, *mut u8, u32, u32)> {
        buffers::packed_windows(register(&self.registers, src).ok()?,
            register(&self.registers, dst).ok()?, kinds)
    }

    pub(super) fn packed_mix(
        &self, left: usize, right: usize, dst: usize, kinds: u32,
    ) -> Option<([*mut u8; 3], [u32; 3])> {
        let view = |i| register(&self.registers, i).ok();
        buffers::packed_mix(view(left)?, view(right)?, view(dst)?, kinds)
    }

    pub(super) fn numeric_window(&self, receiver: usize, kind: u32) -> Option<(*mut u8, u32)> {
        buffers::numeric_window(register(&self.registers, receiver).ok()?, kind)
    }

    pub(super) fn byte_store_window(&self, receiver: usize) -> Option<(*mut u8, u32)> {
        buffers::byte_store_window(register(&self.registers, receiver).ok()?)
    }

    // Numeric array writes need no temporary key or argument window. As with
    // VALUE_OP/SET, only an existing scalar slot can bypass the growth check.
    fn sequence_set(&mut self, a: usize, b: usize, c: usize) -> Result<()> {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        let c = if c & aot::ARRAY_MOVE_SOURCE as usize != 0 {
            let source = c & !((aot::ARRAY_MOVE_SOURCE | aot::ARRAY_INDEX_I32) as usize);
            if c & aot::ARRAY_INDEX_I32 as usize != 0 {
                if self.store_fresh_record(a, b, source) { return Ok(()); }
                // Growth and invalid indices keep the checked sequence operation
                // and the original signed spelling in diagnostics.
                let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
                let value = register(&self.registers, source)?;
                let other = Self::growth_budget(self.native, active, &mut self.retained_storage,
                    Some(values::append_growth(value))).unwrap_or(0);
                self.native.values.sequence_set(register(&self.registers, a)?,
                    &Value::Primitive(6, primitives::Bits(b as u32 as u64)), value, other)?;
                self.registers[source] = None;
                return Ok(());
            }
            if let Some(index) = self.registers.get(b).and_then(Option::as_ref)
                .and_then(values::numeric_array_index) {
                if self.store_fresh_record(a, index, source) { return Ok(()); }
            }
            source
        } else { c };
        let target = register(&self.registers, a)?;
        let index = register(&self.registers, b)?;
        let value = register(&self.registers, c)?;
        // An element of a typed list is replaced in place. Nothing can grow.
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        if let Some(stored) = values::overwrite_list_element(target, index, value) {
            return stored;
        }
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        if let Some(store) = values::scalar_array_store(&[target, index, value]) {
            let retained = self.native.retained_storage_bound(&mut self.retained_storage);
            if active + retained <= MAX_STRING_STORAGE_BYTES {
                store.commit_no_result();
                return Ok(());
            }
        }
        let other = Self::growth_budget(self.native, active, &mut self.retained_storage,
            Some(values::append_growth(value))).unwrap_or(0);
        self.native.values.sequence_set(target, index, value, other)
    }

    // Transfer the only temporary owner into an existing slot. Validate
    // everything before consuming it. Growth, holes outside the array,
    // wrong receivers and pressure use the original checked sequence path.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    fn store_fresh_record(&mut self, a: usize, index: usize, source: usize) -> bool {
        let Ok([Some(Value::Array(array)), value]) = self.registers.get_disjoint_mut([a, source]) else {
            return false;
        };
        if !matches!(value, Some(Value::Heap(_))) { return false; }
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        if active + self.native.retained_storage_bound(&mut self.retained_storage) > MAX_STRING_STORAGE_BYTES {
            return false;
        }
        let mut array = array.borrow_mut();
        let Some(slot) = array.items.get_mut(index) else { return false };
        *slot = value.take();
        true
    }

    // A verified adjacent STRUCT_NEW / SEQ_SET can initialize an occupied
    // array slot in place. Decline *before* allocation if any observable
    // boundary, collection or exact quota check could be required. There
    // is no second external storage sample unless outside queues can grow.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn try_emplace_scalar(
        &mut self, dst: usize, layout_id: usize, array: usize, index: usize,
    ) -> Option<*mut u8> {
        if self.registers.get(dst)?.is_some() || !self.native.gc_quiet()
            || !self.native.external_storage_stable()
        {
            return None;
        }
        let Value::Array(owner) = self.registers.get(array)?.as_ref()? else { return None };
        // Do not hold a RefMut over the debug accounting scan. Only scalar
        // bodies can be retired here, with no roots, effects or text charge.
        if !matches!(owner.try_borrow_mut().ok()?.items.get(index)?, Some(Value::Heap(_))) {
            return None;
        }
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let used = active.saturating_add(self.native.retained_storage_bound(&mut self.retained_storage));
        #[cfg(feature = "reuse-scalar-block")]
        let open = self.native.values.try_open_slot(layout_id, used);
        #[cfg(not(feature = "reuse-scalar-block"))]
        let open = None;
        let (record, charge) = match open {
            Some(record) => record,
            None => {
                let Value::RecordLayout(layout) = self.constants.get(layout_id)? else { return None };
                let record = self.native.values.try_reserve_bounded_struct(layout, used, Some(layout_id))?;
                (record, typed::heap::charge(layout))
            }
        };
        self.retained_storage = self.retained_storage.map(|n| n + charge);
        // The reservation cannot re-enter the owner. Keep the old record
        // alive through the quota check and allocate a distinct identity.
        let address = record.init_address();
        owner.borrow_mut().items[index] = Some(Value::Heap(record));
        Some(address)
    }

    // Scalar leaves do not advance the cycle collector's allocation
    // counter. The registry also checks all eight slots and all eight
    // charges against pressure before publishing the first identity.
    #[cfg(feature = "scalar-pages")]
    pub(super) fn try_emplace_run(
        &mut self, dst: usize, layout_id: usize, array: usize, index: usize, stride: usize,
    ) -> Option<*mut u8> {
        if self.registers.get(dst)?.is_some() || !self.native.gc_quiet()
            || !self.native.external_storage_stable()
        {
            return None;
        }
        let Value::RecordLayout(layout) = self.constants.get(layout_id)? else { return None };
        let Value::Array(owner) = self.registers.get(array)?.as_ref()? else { return None };
        // The accounting scan may read this array. Decline on a conflicting
        // borrow and release our probe before sampling storage.
        drop(owner.try_borrow_mut().ok()?);
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let mut bound = self.retained_storage;
        let used = self.native.retained_storage_bound(&mut bound);
        let address = self.native.values.try_emplace_run(
            layout, active.saturating_add(used), owner, index, stride,
        )?;
        self.retained_storage = bound.map(|n| n + typed::heap::GROUP * typed::heap::charge(layout));
        Some(address)
    }

    // No user code, call, yield or safepoint between allocation and the
    // fixed emitter's stores. The old destination stays live through quota
    // checks, exactly as it does for the interpreter's STRUCT_NEW.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline(always)]
    pub(super) fn alloc_scalar(&mut self, dst: usize, layout_id: usize, batch: bool, retired: bool) -> Result<*mut u8> {
        if let Some(address) = self.quick_scalar(dst, layout_id, batch) { return Ok(address); }
        // Near a limit the old value must be gone before the first check.
        if retired { self.release_slots(dst, 1); }
        self.admit_scalar(dst, layout_id, batch.then_some(layout_id))
    }

    /// The owner bound and all bytes in use, if no collection is due.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline(always)]
    fn quiet_storage(&self) -> Option<(usize, usize)> {
        if !self.native.gc_quiet() { return None; }
        let bound = self.retained_storage?;
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        Some((bound, active.saturating_add(bound + self.native.external_retained_storage_bytes())))
    }

    /// STRUCT_NEW without a layout, a scan or a text charge. Decline before
    /// any effect if a collection, a limit or the old destination value needs
    /// attention. The checked path then decides everything again.
    ///
    /// The slot can hold the last owner of a record with the same layout. No
    /// code can still reach that one, so the new record takes its memory. This
    /// needs the room for both records, as the checked path does.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline(always)]
    fn quick_scalar(&mut self, dst: usize, layout_id: usize, batch: bool) -> Option<*mut u8> {
        let (bound, used) = self.quiet_storage()?;
        let values = &mut self.native.values;
        match self.registers.get(dst)? {
            Some(Value::Heap(old)) => if let Some(charge) = old.renewable(layout_id) {
                return values.admits_scalar(used, charge).then(|| old.init_address());
            },
            None => {}
            _ => return None,
        }
        #[cfg(feature = "reuse-scalar-block")]
        #[cfg(debug_assertions)]
        if values.record_page_open(layout_id) {
            let Some(Value::RecordLayout(layout)) = self.constants.get(layout_id) else { return None };
            debug_assert!(values.record_page_serves(layout));
        }
        // Records that join an array usually find a page with free slots.
        #[cfg(feature = "reuse-scalar-block")]
        let paged = if batch { Some(values.try_open_slot(layout_id, used)?) } else { None };
        #[cfg(not(feature = "reuse-scalar-block"))]
        let (paged, _) = (None, batch);
        let (record, charge) = match paged {
            Some(record) => record,
            None => {
                let charge = values.known_charge(layout_id)?;
                if !values.admits_scalar(used, charge) { return None; }
                (values.take_known(charge)?, charge)
            }
        };
        self.retained_storage = Some(bound + charge);
        let address = record.init_address();
        match &mut self.registers[dst] {
            Some(Value::Heap(old)) => *old = record,
            // An empty slot has no text charge and nothing to release.
            empty => std::mem::forget(empty.replace(Value::Heap(record))),
        }
        Some(address)
    }

    /// STRUCT_NEW and the store of its only copy in a captured variable
    /// (`field` is `PLACE_IN_VARIABLE`) or a managed field, if that place
    /// holds a scalar record. The new record takes the memory of the old one
    /// if nothing else owns it. None has no visible effect. Both instructions
    /// then run on their own.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn place_scalar(
        &mut self, dst: usize, layout_id: usize, owner: usize, field: usize,
    ) -> Option<*mut u8> {
        let (bound, used) = self.quiet_storage()?;
        if !matches!(self.registers.get(dst)?, None | Some(Value::Heap(_))) { return None; }
        let charge = self.native.values.known_charge(layout_id)?;
        if !self.native.values.admits_scalar(used, charge) { return None; }
        // STRUCT_NEW overwrites the temporary. It often holds the old record
        // too. After the check above, no order of these releases can fail.
        drop(self.registers[dst].take());
        let values = &mut self.native.values;
        let mut place = |held: &mut Value| {
            let Value::Heap(old) = held else { return None };
            if old.renewable(layout_id).is_some() { return Some((old.init_address(), 0)); }
            let record = values.take_known(charge)?;
            let address = record.init_address();
            *old = record;
            Some((address, charge))
        };
        let holder = self.registers.get(owner)?.as_ref()?;
        let (address, growth) = Self::in_place(self.constants, holder, field, &mut place)??;
        self.retained_storage = Some(bound + growth);
        Some(address)
    }

    /// Run `action` on the value of a captured variable or a managed field.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline(always)]
    fn in_place<T>(
        _constants: &[Value], holder: &Value, field: usize, action: impl FnOnce(&mut Value) -> T,
    ) -> Option<T> {
        match holder {
            Value::Cell(cell) if field == aot::PLACE_IN_VARIABLE => Some(action(&mut *cell.try_borrow_mut().ok()?)),
            #[cfg(any(not(target_os = "espidf"), feature = "rooted-fields"))]
            Value::Object(object) if field != aot::PLACE_IN_VARIABLE => {
                let Some(Value::String(key)) = _constants.get(field & 0xffff) else { return None };
                let mut object = object.try_borrow_mut().ok()?;
                let crate::object_shapes::Properties::Mixed(body) = &mut object.properties else { return None };
                let index = body.root_index(key, field >> 24)?;
                Some(action(body.root_mut(index)?))
            }
            _ => None,
        }
    }

    /// STRUCT_NEW with a prototype, in the memory of the record that it
    /// replaces in the variable or field of place_scalar(). Native code then
    /// writes every field. None has no visible effect.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn place_fields(
        &mut self, dst: usize, layout_id: usize, prototype: usize, owner: usize, field: usize,
    ) -> Option<*mut u8> {
        if !self.native.gc_quiet() { return None; }
        let Value::RecordLayout(layout) = self.constants.get(layout_id)? else { return None };
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let used = active.saturating_add(self.native.retained_storage_bound(&mut self.retained_storage));
        // STRUCT_NEW overwrites the temporary. It often holds the old record too.
        match self.registers.get_mut(dst)? {
            None => {}
            slot @ Some(Value::Object(_) | Value::Heap(_)) => drop(slot.take()),
            _ => return None,
        }
        let prototype = if prototype == aot::NO_PROTOTYPE { &Value::Undefined } else { self.registers.get(prototype)?.as_ref()? };
        let holder = self.registers.get(owner)?.as_ref()?;
        let values = &mut self.native.values;
        Self::in_place(self.constants, holder, field, |held| values.renewable_record(held, layout, prototype, used))?
    }

    /// The fields of the record in a captured variable, without another owner.
    /// See uvm_aot_cell_view.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn cell_view(&self, cell: usize, want: u32) -> Option<*mut u8> {
        let Value::Cell(cell) = self.registers.get(cell)?.as_ref()? else { return None };
        let held = cell.try_borrow().ok()?;
        Self::record_body(self.constants, &held, want)
    }

    /// STRUCT_NEW with scalar fields from the frame, in the memory of the
    /// record that it replaces: in the variable or field of place_scalar(), or
    /// in the destination itself. False has no visible effect.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn renew_record(
        &mut self, dst: usize, layout_id: usize, inputs: usize, place: Option<(usize, usize)>,
    ) -> bool {
        if !self.native.gc_quiet() { return false; }
        let Some(Value::RecordLayout(layout)) = self.constants.get(layout_id) else { return false };
        let Some(inputs) = struct_inputs(inputs, self.registers.len()).filter(|inputs| !inputs.contains(&dst)) else {
            return false;
        };
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let used = active.saturating_add(self.native.retained_storage_bound(&mut self.retained_storage));
        // STRUCT_NEW overwrites the temporary. It often holds the old record too.
        if place.is_some() {
            match self.registers.get_mut(dst) {
                Some(slot @ (None | Some(Value::Object(_) | Value::Heap(_)))) => drop(slot.take()),
                _ => return false,
            }
        }
        let Some(Some(prototype)) = self.registers.get(inputs.start) else { return false };
        let fields = &self.registers[inputs.start + 1..inputs.end];
        let values = &mut self.native.values;
        let renew = |held: &mut Value| values.renew_record(held, layout, prototype, fields, used);
        match place {
            Some((owner, field)) => {
                let Some(Some(holder)) = self.registers.get(owner) else { return false };
                Self::in_place(self.constants, holder, field, renew).unwrap_or(false)
            }
            None => matches!(self.registers.get(dst), Some(Some(old))
                if values.renew_record(old, layout, prototype, fields, used)),
        }
    }

    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline(never)]
    fn admit_scalar(&mut self, dst: usize, layout_id: usize, batch: Option<usize>) -> Result<*mut u8> {
        let Some(Value::RecordLayout(layout)) = self.constants.get(layout_id) else {
            return Err(typed::panic::typed_violation());
        };
        if self.native.collect_cycles_if_needed() { self.retained_storage = None; }
        let charge = typed::heap::charge(layout);
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let bound = self.native.retained_storage_bound(&mut self.retained_storage);
        // A scalar body contains no dynamic references. Grow the cached
        // owner bound by its exact charge, refreshing queues on each call.
        let record = if let Some(record) = self.native.values.try_reserve_bounded_struct(
            layout, active.saturating_add(bound), batch,
        ) {
            self.retained_storage = self.retained_storage.map(|n| n + charge);
            record
        } else {
            self.retained_storage = None;
            let other = active.saturating_add(self.native.non_value_storage_bytes());
            self.native.values.reserve_native_struct(layout, other, batch)?
        };
        record.name(layout_id);
        let address = record.init_address();
        self.assign(dst, Value::Heap(record))?;
        Ok(address)
    }

    /// SEQ_GET whose index never reaches the frame. See `uvm_aot_seq_get_open`.
    /// `target` is the destination with its flags.
    #[inline]
    pub(super) fn open_element(
        &mut self, target: u32, receiver: usize, index: u32, want: u32, out: &mut aot::OpenElement,
    ) -> i32 {
        let destination = (target & !(aot::OPEN_UNSIGNED | aot::OPEN_OPTIONAL)) as usize;
        if let Some(opened) = self.replace_reference(destination, receiver, aot::open_index(target, index), want) {
            *out = opened;
            return OK;
        }
        self.open_other(target, receiver, index, want, out)
    }

    /// Scalars, texts, new owners and traps. The step from row to row stays
    /// small without them.
    #[inline(never)]
    fn open_other(&mut self, target: u32, receiver: usize, index: u32, want: u32, out: &mut aot::OpenElement) -> i32 {
        let destination = (target & !(aot::OPEN_UNSIGNED | aot::OPEN_OPTIONAL)) as usize;
        let index = aot::open_index(target, index);
        let stored = match self.replace_leaf(destination, receiver, index) {
            Some(stored) => stored,
            None => register(&self.registers, receiver)
                .and_then(|owner| values::sequence::read(owner, &aot::index_value(index, 0), target & aot::OPEN_OPTIONAL != 0))
                .and_then(|value| self.assign(destination, value)),
        };
        *out = match self.registers.get(destination) {
            Some(Some(value)) if stored.is_ok() => Self::opened(self.constants, value, want),
            _ => aot::OpenElement::NONE,
        };
        stored.map_or_else(|error| self.trap(error), |()| OK)
    }

    /// Move a register from one element of an array to another one of the same
    /// variant. Only the reference changes, not the slot around it. A loop
    /// often reads the same row again, which changes nothing at all.
    #[inline]
    fn replace_reference(
        &mut self, destination: usize, receiver: usize, index: i64, want: u32,
    ) -> Option<aot::OpenElement> {
        let constants = self.constants;
        let slots: &mut [Option<Value>] = &mut self.registers;
        let Some(Value::Array(array)) = slots.get(receiver)? else { return None };
        // SAFETY: Nothing writes to the array or drops a value while this
        // shared borrow lives. It ends with the last use of `item`.
        let array = unsafe { array.try_borrow_unguarded() }.ok()?;
        let item = array.items.get(usize::try_from(index).ok()?)?.as_ref()?;
        let opened = Self::opened(constants, item, want);
        replace_owner!(slots, destination, item);
        Some(opened)
    }

    /// FIELD_GET of a reference. See `uvm_aot_field_get_open`.
    #[cfg(any(not(target_os = "espidf"), feature = "rooted-fields"))]
    #[inline]
    pub(super) fn open_field(
        &mut self, destination: usize, receiver: usize, operand: usize, want: u32, out: &mut aot::OpenElement,
    ) -> i32 {
        if let Some(opened) = self.replace_field(destination, receiver, operand, want) {
            *out = opened;
            return OK;
        }
        let status = self.perform::<73>(destination, receiver, operand);
        *out = match self.registers.get(destination) {
            Some(Some(value)) if status == OK => Self::opened(self.constants, value, want),
            _ => aot::OpenElement::NONE,
        };
        status
    }

    /// Move a register from the field of one record to that of another one.
    #[cfg(any(not(target_os = "espidf"), feature = "rooted-fields"))]
    #[inline]
    fn replace_field(
        &mut self, destination: usize, receiver: usize, operand: usize, want: u32,
    ) -> Option<aot::OpenElement> {
        let constants = self.constants;
        let slots: &mut [Option<Value>] = &mut self.registers;
        let (Value::String(key), Value::Object(owner)) = (constants.get(operand & 0xffff)?, slots.get(receiver)?.as_ref()?)
            else { return None };
        // SAFETY: Nothing writes to the record or drops a value while this
        // shared borrow lives. It ends with the last use of `item`.
        let object = unsafe { owner.try_borrow_unguarded() }.ok()?;
        let crate::object_shapes::Properties::Mixed(body) = &object.properties else { return None };
        let item = body.traced_roots().get(body.root_index(key, operand >> 24)?)?;
        let opened = Self::opened(constants, item, want);
        replace_owner!(slots, destination, item);
        Some(opened)
    }

    /// The same for a scalar over a scalar, which changes no owner and no
    /// charge, and for a text over a text. None declines every other element
    /// without an effect.
    #[inline]
    fn replace_leaf(&mut self, destination: usize, receiver: usize, index: i64) -> Option<Result<()>> {
        let slots: &mut [Option<Value>] = &mut self.registers;
        let Some(Value::Array(array)) = slots.get(receiver)? else { return None };
        // SAFETY: The copy of the element is made before any write or call.
        let array = unsafe { array.try_borrow_unguarded() }.ok()?;
        let item = array.items.get(usize::try_from(index).ok()?)?.as_ref()?;
        match (item, slots.get(destination)?) {
            (Value::String(next), Some(Value::String(current))) => {
                if next.same(current) { return Some(Ok(())); }
                let (next, before) = (next.clone(), current.byte_len());
                Some(self.store_text(destination, before, next))
            }
            (Value::Number(_) | Value::Bool(_) | Value::Primitive(..) | Value::Null | Value::Undefined,
                None | Some(Value::Number(_) | Value::Bool(_) | Value::Primitive(..) | Value::Null | Value::Undefined)) => {
                let item = item.clone();
                std::mem::forget(slots[destination].replace(item));
                Some(Ok(()))
            }
            _ => None,
        }
    }

    /// Replace the text of a register that holds `before` bytes of text.
    #[inline]
    fn store_text(&mut self, destination: usize, before: usize, next: text::Str) -> Result<()> {
        let charge = self.invocation.register_strings;
        let total = charge - before + next.byte_len();
        if total > charge {
            let active = *self.live_strings + self.suspended_strings + total;
            Self::string_headroom(self.native, &mut self.retained_storage, active)?;
        }
        self.invocation.register_strings = total;
        self.registers[destination] = Some(Value::String(next));
        Ok(())
    }

    /// What `want` asks for in a value that a register is about to own.
    #[inline]
    fn opened(constants: &[Value], value: &Value, want: u32) -> aot::OpenElement {
        if want == 0 { return aot::OpenElement::NONE; }
        match value {
            Value::ByteView(_) if want & (aot::OPEN_LANES | aot::OPEN_VIEW) == aot::OPEN_VIEW => {
                let kind = want & 0xff;
                let window = if want & aot::OPEN_WRITE != 0 {
                    buffers::numeric_window(value, kind)
                } else {
                    buffers::machine_view_window(value, kind).map(|(address, length)| (address.cast_mut(), length))
                };
                window.map_or(aot::OpenElement::NONE, |(address, length)| aot::OpenElement { address, length })
            }
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            Value::List(list) if want == aot::OPEN_LANES | 10 => {
                let (address, length) = list.window();
                aot::OpenElement { address: address.cast(), length }
            }
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            Value::PrimitiveList(list) if want & aot::OPEN_LANES != 0 => list.read_window(want & 0xff)
                .map_or(aot::OpenElement::NONE, |(address, length)| aot::OpenElement { address: address.cast_mut(), length }),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Value::Heap(_) | Value::Object(_) if want & (aot::OPEN_LANES | aot::OPEN_VIEW) == 0 => {
                let address = Self::record_body(constants, value, want).unwrap_or(std::ptr::null_mut());
                aot::OpenElement { address, length: 0 }
            }
            _ => aot::OpenElement::NONE,
        }
    }

    // The register owns the record, so a sealed body outlives every operation
    // which leaves this slot alone. An ordinary object can replace its body
    // at any write of a property. `open` states that the caller drops the
    // address there. See uvm_aot_record_view.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline]
    pub(super) fn record_view(&self, receiver: usize, want: u32) -> Option<*mut u8> {
        Self::record_body(self.constants, self.registers.get(receiver)?.as_ref()?, want)
    }

    /// The slots of a list that stores values. See `uvm_aot_value_window`.
    pub(super) fn value_window(&self, receiver: usize) -> Option<(*const u8, u32)> {
        let Value::Array(array) = self.registers.get(receiver)?.as_ref()? else { return None };
        let array = array.try_borrow().ok()?;
        Some((array.items.as_ptr().cast(), u32::try_from(array.items.len()).ok()?))
    }

    /// See `uvm_aot_hold`.
    pub(super) fn hold(&mut self, destination: usize, element: &Option<Value>) {
        debug_assert!(element.as_ref().is_some_and(|value| value.string_bytes() == 0), "a borrowed value has no charge");
        let element = element.clone();
        if let Some(old) = std::mem::replace(&mut self.registers[destination], element) {
            self.invocation.register_strings -= old.string_bytes();
        }
    }

    /// See `uvm_aot_slot_view`.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(super) fn slot_view(&self, element: &Option<Value>, want: u32) -> Option<*mut u8> {
        Self::record_body(self.constants, element.as_ref()?, want)
    }

    /// See `uvm_aot_slot_open`.
    pub(super) fn slot_open(&self, element: &Option<Value>, want: u32) -> aot::OpenElement {
        element.as_ref().map_or(aot::OpenElement::NONE, |value| Self::opened(self.constants, value, want))
    }

    /// The fields of a record with the layout that `want` names. Its bits are
    /// the layout constant, the number of fields to compare and RECORD_VIEW_OPEN.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    #[inline]
    fn record_body(constants: &[Value], record: &Value, want: u32) -> Option<*mut u8> {
        use crate::object_shapes::Properties;
        let Value::RecordLayout(layout) = constants.get(want as usize & 0xffff)? else { return None };
        let fields = (want >> 16 & 0xff) as usize;
        // Words are aligned, so the bit is free. See RECORD_VIEW_ROOTS.
        let elsewhere = usize::from(want & aot::RECORD_VIEW_ROOTS != 0);
        match record {
            Value::Heap(record) => record.view(layout, fields).map(|words| words.wrapping_add(elsewhere)),
            Value::Object(object) if want & aot::RECORD_VIEW_OPEN != 0 => match &mut object.try_borrow_mut().ok()?.properties {
                Properties::Packed(body) => body.view(layout, fields).map(|words| words.wrapping_add(elsewhere)),
                Properties::Mixed(body) => {
                    let moved = elsewhere != 0 && !body.has_places(layout);
                    body.view(layout, fields).map(|words| words.wrapping_add(usize::from(moved)))
                }
                _ => None,
            },
            _ => None,
        }
    }

    // A successful lease is scoped to a native region with an invariant
    // receiver and no other heap operations. See uvm_aot_scalar_field_slot.
    pub(super) fn scalar_field_slot(&self, receiver: usize, operand: usize) -> Option<*mut u8> {
        let kind = (operand >> 16) as u8;
        if operand >> 24 > MAX_RECORD_FIELDS { return None; }
        let Value::String(key) = self.constants.get(operand & 0xffff)? else { return None };
        let value = self.registers.get(receiver)?.as_ref()?;
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Value::Heap(record) = value {
            return record.slot(key, operand >> 16);
        }
        let Value::Object(object) = value else { return None };
        let mut object = object.try_borrow_mut().ok()?;
        let properties = &mut object.properties;
        let index = properties.field_position(key, operand >> 24).or_else(|| properties.find(key))?;
        use crate::object_shapes::Properties;
        let slot = match properties {
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Properties::Packed(fields) => return fields.scalar_slot(index, kind),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Properties::Mixed(fields) => return fields.scalar_slot(index, kind),
            Properties::Shaped { slots, .. } => slots.get_mut(index)?,
            #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
            Properties::Record(fields) => fields.value_mut(index)?,
            Properties::Dictionary(fields) => {
                let field = fields.get_mut(index)?;
                if field.accessor || !field.writable { return None; }
                &mut field.value
            }
        };
        match slot {
            Value::Number(value) if kind == 11 => Some(std::ptr::from_mut(value).cast()),
            Value::Bool(value) if kind == 12 => Some(std::ptr::from_mut(value).cast()),
            Value::Primitive(k, payload) if *k == kind => {
                // Primitive payloads are canonical (unused high bits zero).
                // Modify just the low bytes, with native byte order, leaving
                // the upper bytes and the discriminant unchanged.
                // Form a raw pointer directly. MCU slots guarantee word
                // alignment, which need not be Rust's full u64 alignment.
                let bits = (&raw mut payload.0).cast::<u8>();
                #[cfg(target_endian = "big")]
                let bits = bits.wrapping_add(8 - primitives::width(kind)? as usize / 8);
                Some(bits)
            }
            _ => None,
        }
    }

    // Rooted fields carry full Values. Resolve their verified position before
    // touching the body and preflight string growth before replacing the old
    // owner. Do not hold a mutable borrow across an accounting scan.
    #[cfg(any(not(target_os = "espidf"), feature = "rooted-fields"))]
    fn rooted_field(&mut self, receiver: usize, operand: usize, store: Option<usize>) -> Result<Value> {
        use crate::object_shapes::Properties;
        use typed::panic::typed_violation;
        let Some(Value::String(key)) = self.constants.get(operand & 0xffff) else {
            return Err(typed_violation());
        };
        let Value::Object(owner) = register(&self.registers, receiver)? else { return Err(typed_violation()) };
        let Some(source) = store else {
            let object = owner.try_borrow().map_err(|_| typed_violation())?;
            let Properties::Mixed(body) = &object.properties else { return Err(typed_violation()) };
            let index = body.root_index(key, operand >> 24).ok_or_else(typed_violation)?;
            return body.traced_roots().get(index).cloned().ok_or_else(typed_violation);
        };
        let value = register(&self.registers, source)?;
        let mut object = owner.try_borrow_mut().map_err(|_| typed_violation())?;
        let Properties::Mixed(body) = &mut object.properties else { return Err(typed_violation()) };
        let index = body.root_index(key, operand >> 24).ok_or_else(typed_violation)?;
        let current = body.root_mut(index).ok_or_else(typed_violation)?;
        let growth = value.string_bytes().saturating_sub(current.string_bytes());
        if growth == 0 {
            // A reference replacement needs a single borrow and no scan.
            *current = value.clone();
            return Ok(Value::Undefined);
        }
        drop(object);
        self.retained_storage = None;
        let other = self.native.storage_beside_values(
            *self.live_strings + self.invocation.register_strings + self.suspended_strings);
        self.native.values.check_growth(growth, other)?;
        // Accounting cannot run application code or change the layout.
        let mut object = owner.try_borrow_mut().map_err(|_| typed_violation())?;
        let Properties::Mixed(body) = &mut object.properties else { return Err(typed_violation()) };
        *body.root_mut(index).ok_or_else(typed_violation)? = value.clone();
        Ok(Value::Undefined)
    }

    /// Read a text field into a register that holds text, as a loop over
    /// records does. Only the reference and its charge change. False declines
    /// every other case, and each failure, without an effect.
    #[cfg(any(not(target_os = "espidf"), feature = "rooted-fields"))]
    #[inline]
    fn replace_text(&mut self, destination: usize, receiver: usize, operand: usize) -> Result<bool> {
        let slots: &mut [Option<Value>] = &mut self.registers;
        let (Some(Value::String(key)), Some(Some(Value::Object(owner))), Some(Some(Value::String(current)))) =
            (self.constants.get(operand & 0xffff), slots.get(receiver), slots.get(destination)) else { return Ok(false) };
        // SAFETY: The copy of the text is made before any write or call.
        let Ok(object) = (unsafe { owner.try_borrow_unguarded() }) else { return Ok(false) };
        let crate::object_shapes::Properties::Mixed(body) = &object.properties else { return Ok(false) };
        let Some(Value::String(next)) = body.root_index(key, operand >> 24)
            .and_then(|index| body.traced_roots().get(index)) else { return Ok(false) };
        let (next, before) = (next.clone(), current.byte_len());
        self.store_text(destination, before, next)?;
        Ok(true)
    }

    // FIELD_GET and FIELD_SET never walk the prototype, invoke an accessor
    // or change the shape. A missing or incompatible field is a fatal trap.
    #[cfg(all(feature = "ownership-audit", not(target_os = "espidf")))]
    fn checked_field(&mut self, receiver: usize, operand: usize, store: Option<usize>) -> Result<Value> {
        // Observe the real read from the compiled code without retaining a
        // second owner. The probe and production emitter supply the same PC.
        let before = self.shadow_owner(receiver);
        let result = self.checked_field_body(receiver, operand, store);
        if self.compiled.is_some() && store.is_none() && result.is_ok() {
            let after = self.shadow_owner(receiver);
            assert_eq!(before, after, "D7 changed ownership while reading");
            if let Some((_, count)) = after {
                eprintln!("D7 native function={} read={} owner={receiver} operand={} count={count}",
                    self.function_id, self.failure_pc(), operand & 0xff_ffff);
            }
        }
        result
    }

    #[cfg(not(all(feature = "ownership-audit", not(target_os = "espidf"))))]
    #[inline]
    fn checked_field(&mut self, receiver: usize, operand: usize, store: Option<usize>) -> Result<Value> {
        self.checked_field_body(receiver, operand, store)
    }

    #[cfg_attr(all(feature = "ownership-audit", not(target_os = "espidf")), inline(never))]
    fn checked_field_body(&mut self, receiver: usize, operand: usize, store: Option<usize>) -> Result<Value> {
        let Some(Value::String(key)) = self.constants.get(operand & 0xffff) else {
            return Err(typed::panic::typed_violation());
        };
        let kind = (operand >> 16) as u8;
        let target = register(&self.registers, receiver)?;
        let incoming = if let Some(id) = store {
            let value = register(&self.registers, id)?;
            let bits = aot::scalar_bits(value, kind.into()).ok_or_else(typed::panic::typed_violation)?;
            // A verified same-kind scalar replacement never allocates,
            // releases a reference or changes the object's logical size.
            // Only growth operations have to consult external queue totals.
            Some((value, bits))
        } else {
            None
        };
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Value::Heap(record) = target {
            return record.access(key, operand >> 16, incoming.map(|(_, bits)| bits));
        }
        let Value::Object(target) = target else { return Err(typed::panic::typed_violation()) };
        let mut target = target.try_borrow_mut().map_err(|_| typed::panic::typed_violation())?;
        let slot = if let Some(slot) = target.properties.field_position(key, operand >> 24) {
            slot
        } else {
            self.native.values.cached_property_slot(
                // A projected read runs in its caller's physical frame.
                &target, key, self.invocation.position.function, self.invocation.position.pc,
            ).or_else(|| target.properties.find(key)).ok_or_else(typed::panic::typed_violation)?
        };
        // A verified fixed slot has a plain data descriptor. Read its
        // checked width directly instead of constructing a generic property
        // and inspecting its tag again. Traced fields, changed shapes and
        // mismatched descriptors must still use the guarded path below.
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if incoming.is_none() {
            if let Some(bits) = target.properties.native_scalar_at(slot, kind) {
                return Ok(match kind {
                    11 => Value::Number(f64::from_bits(bits)),
                    12 => Value::Bool(bits != 0),
                    _ => Value::primitive(primitives::Primitive { kind, bits }),
                });
            }
        }
        if let Some((_, bits)) = incoming {
            if target.properties.is_packed() || target.properties.scalar_kind_at(slot, kind) {
                if !target.properties.set_native_scalar_at(slot, kind, bits) {
                    return Err(typed::panic::typed_violation());
                }
                return Ok(Value::Undefined);
            }
        }
        let field = target.properties.get(slot).ok_or_else(typed::panic::typed_violation)?;
        if field.accessor || (incoming.is_some() && !field.writable)
            || aot::scalar_bits(&field.value, kind.into()).is_none()
        {
            return Err(typed::panic::typed_violation());
        }
        if let Some((value, _)) = incoming {
            target.properties.set_value(slot, value.clone());
            Ok(Value::Undefined)
        } else {
            Ok(field.value.into_owned())
        }
    }

    // Keep operand decoding and trap order identical for ordinary execution
    // and direct result delivery. Binary operations read the right slot first.
    #[inline]
    fn primitive_result(
        machine: bool,
        registers: &[Option<Value>],
        b: usize,
        c: usize,
    ) -> Result<Value> {
        if machine {
            let op = (c >> 8) & 255;
            let right = if typed::numeric_bytecode::unary(op) { None }
                else { Some(register(registers, c >> 16)?) };
            return primitives::machine::apply((c & 255) as u8, op, register(registers, b)?, right);
        }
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
        if matches!(value, Value::Null) {
            Value::Undefined
        } else {
            value
        }
    }

    /// A private scalar result cannot be observed in a managed frame on
    /// success. On a mismatch preserve the exact value for the adjacent
    /// UNBOX diagnostic, including a nullish optional result. Never retry.
    #[inline]
    pub(super) fn indexed_read<const OP: u8>(
        &mut self, receiver: usize, index: Value, flags: u32, out: &mut u64,
    ) -> i32 {
        let tag = flags & 0x1ff;
        let dst = (flags >> 16 & 0xff) as usize;
        #[cfg(feature = "profiling")]
        let sample = match OP {
            36 => self.native.profiler.buffer_reads.begin(0),
            26 => self.native.profiler.buffer_reads.begin(1),
            _ => None,
        };
        let receiver = if OP == 81 { receiver } else { self.gc_operand(receiver) };
        #[cfg(feature = "profiling")]
        let checked = sample.as_ref().map(|_| crate::profiling::awaits::Stamp::start());
        let result = register(&self.registers, receiver).and_then(|owner| match OP {
            36 => buffers::read_index(owner, &index, true),
            26 => buffers::read_numeric_at(owner, (flags >> 10 & 15) as usize, &index, flags & (1 << 14) != 0),
            81 => values::sequence::read(owner, &index, tag & aot::SCALAR_OPTIONAL != 0),
            _ => unreachable!(),
        });
        let value = match result {
            Ok(value) => value,
            Err(error) => return self.trap(error),
        };
        #[cfg(feature = "profiling")]
        let read = sample.as_ref().map(|_| crate::profiling::awaits::Stamp::start());
        let status = match aot::produced_scalar(&value, tag) {
            Ok(bits) => {
                *out = bits;
                OK
            }
            Err(status) => match self.assign(dst, value) {
                Ok(()) => status,
                Err(error) => self.trap(error),
            },
        };
        #[cfg(feature = "profiling")]
        if status != TRAP {
            self.native.profiler.buffer_reads.finish(sample, checked, read);
        }
        status
    }

    // The verified selector fixes the exact arity. Fetch both inputs
    // before converting either and before replacing an aliased destination.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math")))]
    #[inline(always)]
    pub(super) fn fixed_math<const OP: usize>(
        &mut self, destination: usize, first: usize, second: usize,
    ) -> i32 {
        let dst = self.gc_operand(destination);
        #[allow(unused_mut)]
        let mut compute = || -> Result<Value> {
            let left = register(&self.registers, first)?;
            let pair;
            let args = if matches!(OP, 110 | 114) {
                pair = [left, register(&self.registers, second)?];
                &pair[..]
            } else {
                std::slice::from_ref(&left)
            };
            #[cfg(feature = "threading")]
            if matches!(left, Value::Frozen(_)) {
                // The general error path may need to materialize a frozen receiver.
                return self.native.values.operation(OP, args, 0);
            }
            values::math_value(OP, args)
        };
        // These fixed entries bypass value_operation. Publish the same
        // verified result kind before a native consumer reads the slot.
        match compute().and_then(|value| self.assign_builtin(dst, OP, value)) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    // The selector is constant in each fixed entry. Buffer accesses do
    // not allocate and never require a general argument window.
    #[inline(always)]
    fn fixed_read_value<const OP: u8>(&self, b: usize, c: usize) -> Result<Value> {
        let slots = &self.registers;
        let base = c & 0xffff;
        match (OP, b) {
            (54, 3) if c >> 16 == 1 => {
                let receiver = register(slots, base)?;
                // The fixed AOT entry bypasses buffer_operation. Keep its length
                // representation identical to the interpreter for this package.
                if crate::machine_numbers(self.functions) {
                    return buffers::numeric_load(3, &[receiver]);
                }
                let length = buffers::element_length(receiver)?;
                let bound = u32::try_from(length).map_err(|_| typed::panic::typed_violation())?;
                Ok(Value::Number(f64::from(bound)))
            }
            (54, 4 | 5 | 19 | 58..=77) if crate::machine_numbers(self.functions) => {
                let receiver = register(slots, base)?;
                match c >> 16 {
                    1 => buffers::numeric_load(b, &[receiver]),
                    2 => buffers::numeric_load(b, &[receiver, register(slots, base + 1)?]),
                    3 => buffers::numeric_load(
                        b,
                        &[
                            receiver,
                            register(slots, base + 1)?,
                            register(slots, base + 2)?,
                        ],
                    ),
                    _ => Err(typed::panic::BAD_BUFFER_ARITY.into()),
                }
            }
            (54, 26) if c >> 16 == 4 => buffers::read_numeric(
                register(slots, base)?, register(slots, base + 1)?,
                register(slots, base + 2)?, register(slots, base + 3)?,
            ),
            (54, 7 | 36 | 38..=46) => {
                let args = arguments(c, slots.len()).ok_or(typed::panic::BAD_BUFFER_WINDOW)?;
                if args.len() != 2 {
                    return Err(typed::panic::BAD_BUFFER_ARITY.into());
                }
                let value = buffers::read_index(
                    register(slots, base)?, register(slots, base + 1)?, b != 7,
                )?;
                Ok(self.buffer_result(value))
            }
            #[cfg(any(not(target_os = "espidf"), feature = "string-switch"))]
            (55, 211) => self.switch_result(c),
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            (55, 213) => self.number_pop_or(c),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id")))]
            (55, 218) if c >> 16 == 1 => values::class_tag(register(slots, base)?),
            #[cfg(any(not(target_os = "espidf"), feature = "numeric-parse"))]
            (55, 226..=235) => {
                let text = register(slots, base)?;
                let kind = (b - 225) as u8;
                match c >> 16 {
                    1 => primitives::parse_value(kind, &[text]),
                    2 if kind <= 8 => primitives::parse_value(kind, &[text, register(slots, base + 1)?]),
                    _ => Err(typed::panic::BAD_SCALAR_OPERATION.into()),
                }
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
            (55, 161 | 163 | 169) if c >> 16 == 2 => {
                let owner = register(slots, base)?;
                let key = register(slots, base + 1)?;
                match b {
                    161 => collections::lookup::<161>(owner, key),
                    163 => collections::lookup::<163>(owner, key),
                    _ => collections::lookup::<169>(owner, key),
                }
            }
            _ => Err(typed::panic::BAD_SCALAR_OPERATION.into()),
        }
    }

    #[inline(always)]
    pub(super) fn fixed_read<const OP: u8, const SELECTOR: usize>(
        &mut self, dst: usize, window: usize, #[allow(unused_mut)] mut result: Option<(u32, &mut u64)>,
    ) -> i32 {
        #[cfg(feature = "profiling")]
        let sample = if OP == 54 { self.native.profiler.buffer_reads.begin(2) } else { None };
        let dst = self.gc_operand(dst);
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
        if OP == 55 && matches!(SELECTOR, 161 | 163 | 169) && window >> 16 == 2 {
            let source = window & 0xffff;
            if let (Some((tag, out)), Some(Some(owner)), Some(Some(key))) =
                (&mut result, self.registers.get(source), self.registers.get(source + 1))
            {
                let found = collections::scalar_lookup::<SELECTOR>(owner, |table| collections::find_key(table, key));
                if let Some(status) = found.and_then(|found| self.publish_flat(dst, found, *tag, out)) { return status; }
            }
        }
        #[cfg(feature = "profiling")]
        let checked = sample.as_ref().map(|_| crate::profiling::awaits::Stamp::start());
        let value = self.fixed_read_value::<OP>(SELECTOR, window);
        #[cfg(feature = "profiling")]
        let read = sample.as_ref().map(|_| crate::profiling::awaits::Stamp::start());
        let status = match value {
            Err(error) => self.trap(error),
            Ok(value) => match result {
                Some((tag, out)) => self.commit_scalar(dst, value, tag, out),
                None => match self.assign(dst, value) {
                    Ok(()) => OK,
                    Err(error) => self.trap(error),
                },
            },
        };
        #[cfg(feature = "profiling")]
        if status != TRAP {
            self.native.profiler.buffer_reads.finish(sample, checked, read);
        }
        status
    }

    #[inline]
    fn checked_unbox(value: &Value, rep: usize) -> Result<&Value> {
        if rep == 0 || usize::from(typed::Rep::of(value).id()) != rep {
            return Err(typed::panic::typed_violation());
        }
        Ok(value)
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
        // Keep the original BUFFER_OP and VALUE_OP collection points.
        #[cfg(feature = "profiling")]
        let sample = if OPCODE == 54 { self.native.profiler.buffer_reads.begin(3) } else { None };
        let a = if matches!(OPCODE, 54 | 55) { self.gc_operand(a) } else { a };
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
        if OPCODE == 55 && b == 214 && c >> 16 == 1 {
            if let Some(bits) = self.repeat_cursor_word(a, c & 0xffff, tag) {
                *out = bits;
                return OK;
            }
        }
        #[cfg(feature = "profiling")]
        let checked = sample.as_ref().map(|_| crate::profiling::awaits::Stamp::start());
        let mut compute = || -> Result<Value> {
            if OPCODE == 73 {
                return self.checked_field(b, c, None);
            }
            // Advancing is observable, including on a nullish or mismatched
            // result. Use the very same quota checks and single cursor step
            // as the ordinary read. commit_scalar retains the original value
            // in the frame for the present arm's checked conversion.
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
            if OPCODE == 55 && b == 214 && c >> 16 == 1 {
                return self.collection_value::<214>(c & 0xffff, 0);
            }
            let slots = &self.registers;
            match OPCODE {
                60 => Self::primitive_result(crate::machine_numbers(self.functions), slots, b, c),
                70 => Self::checked_unbox(register(slots, b)?, c).cloned(),
                54 | 55 => self.fixed_read_value::<OPCODE>(b, c),
                84 if c == 0 && crate::machine_numbers(self.functions) =>
                    self.sequence_count(values::sequence::len(register(slots, b)?)?),
                81 | 83 => values::sequence::read(register(slots, b)?, register(slots, c)?, OPCODE == 83),
                _ => Err(typed::panic::BAD_SCALAR_OPERATION.into()),
            }
        };
        let value = match compute() {
            Ok(value) => value,
            Err(error) => return self.trap(error),
        };
        #[cfg(feature = "profiling")]
        let read = sample.as_ref().map(|_| crate::profiling::awaits::Stamp::start());
        let status = self.commit_scalar(a, value, tag, out);
        #[cfg(feature = "profiling")]
        if status != TRAP {
            self.native.profiler.buffer_reads.finish(sample, checked, read);
        }
        status
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    pub(super) fn dense_window(&self, source: usize, selector: usize) -> Option<(*const u8, u32, u32)> {
        collections::dense_window(self.registers.get(source)?.as_ref()?, selector)
    }

    // The first projection can initialize an empty slot and subsequent
    // projections update its bits. Neither operation drops an owner or
    // changes register_strings. Every refusal
    // precedes cursor movement, including a miss on a newly widened table.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline]
    fn repeat_cursor_word(&mut self, dst: usize, source: usize, tag: u32) -> Option<u64> {
        #[cfg(not(target_os = "espidf"))]
        if self.compiled.is_none() && self.functions[self.function_id].register_reps.is_some() {
            return None; // Keep the checked interpreter's assignment validation.
        }
        let [Some(owner), slot] =
            self.registers.get_disjoint_mut([source, dst]).ok()? else { return None };
        let wanted = tag & !aot::SCALAR_OPTIONAL;
        let lane = match (slot.as_ref(), wanted) {
            (Some(Value::Primitive(kind @ 1..=9, _)), k) if k == u32::from(*kind) => *kind,
            (None, k @ 1..=9) => k as u8,
            (None | Some(Value::Number(_)), 11) => 10, // ABI Number vs table f64
            _ => return None,
        };
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let bound = self.native.retained_storage_bound(&mut self.retained_storage);
        if active.saturating_add(bound) > MAX_STRING_STORAGE_BYTES { return None; }
        let word = collections::cursor_word(owner, lane)?;
        match slot {
            Some(Value::Primitive(_, bits)) => bits.0 = word,
            Some(Value::Number(n)) => *n = f64::from_bits(word),
            None if lane == 10 => *slot = Some(Value::Number(f64::from_bits(word))),
            None => *slot = Some(Value::Primitive(lane, primitives::Bits(word))),
            _ => unreachable!(),
        }
        Some(word)
    }

    /// Fuse the first checked projection with the range proof. No collection,
    /// allocation or owner release may occur in a borrowed window. On a
    /// refusal the original scalar operation still owns the entire step.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    pub(super) fn cursor_window(&mut self, source: usize, dst: usize, count: usize, alias: usize) -> Option<*const u32> {
        #[cfg(not(target_os = "espidf"))]
        if self.compiled.is_none() && self.functions[self.function_id].register_reps.is_some() {
            return None;
        }
        if !matches!(self.registers.get(dst)?, None | Some(Value::Primitive(6, _)))
            || !self.native.external_storage_stable() || !self.native.gc_quiet()
        { return None; }
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        // Avoid entering the full owner scan on a cached bound. External
        // bytes are still sampled before advancing a single row.
        let bound = match self.retained_storage {
            Some(cached) => cached + self.native.external_retained_storage_bytes(),
            None => self.native.retained_storage_bound(&mut self.retained_storage),
        };
        if active.saturating_add(bound) > MAX_STRING_STORAGE_BYTES { return None; }
        let (ptr, word) = collections::cursor_window_with_alias(&self.registers, source, count, alias)?;
        // Keep the same first scalar as the unfused register handoff.
        // The optional-read proof excludes managed reads on later trips.
        // The preflight above permits only an empty slot or an i32, and
        // the window borrows the register slice immutably. Updating just
        // the payload avoids a generic managed destructor on first access.
        match &mut self.registers[dst] {
            Some(Value::Primitive(6, bits)) => bits.0 = u64::from(word),
            empty @ None => *empty = Some(Value::from(word as i32)),
            _ => unreachable!(),
        }
        Some(ptr)
    }

    /// Lend the rows of a proven traversal in place of creating its iterator.
    /// Every refusal precedes the first effect and leaves the creation, with
    /// its exact quota and errors, to the ordinary path. Near a limit that
    /// path decides alone. The slots that an iterator and its steps would
    /// replace lose their owners here.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    pub(super) fn table_rows(&mut self, flags: u32, scratch: u64) -> Option<(*const u8, i32, i32)> {
        let source = (flags >> 16) as u8 as usize;
        let rows = collections::table_rows(
            self.registers.get(source)?.as_ref()?, self.registers.get(source + 1)?.as_ref()?, flags as u16)?;
        if !self.native.values.spare_slot() { return None; }
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let mut cached = self.retained_storage;
        if Self::growth_budget(self.native, active, &mut cached, Some(std::mem::size_of::<collections::Iterator>())).is_some() {
            return None;
        }
        self.native.values.allocations += 1;
        // The first step after a creation polls. The argument slot roots the
        // table and collection never moves its rows.
        self.gc_operand(0);
        let bytes = scratch.to_le_bytes();
        for &reg in bytes[1..].get(..usize::from(bytes[0]))? {
            let reg = usize::from(reg);
            if !matches!(self.registers.get(reg)?,
                None | Some(Value::Number(_) | Value::Bool(_) | Value::Primitive(..) | Value::Null | Value::Undefined))
            { self.assign(reg, Value::Undefined).ok()?; }
        }
        Some(rows)
    }

    /// One whole step of a for-of iterator over a table: advance, project and
    /// check the kinds. The destinations receive plain values. The raw
    /// projections and the exhausted flag, which only that step would read,
    /// keep their earlier plain values. No write here can change an owner or
    /// a charge, so a stable external charge replaces the quota test. Rows
    /// with other values, or after one that a slot still keeps, take
    /// `cursor_entry`.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    pub(super) fn cursor_row(&mut self, flags: u32, slots: u64) -> Option<[u64; 2]> {
        let flags = self.gc_operand(flags as usize) as u32;
        if !self.native.external_storage_stable() { return None; }
        // The destinations lead the list of slots that must hold plain
        // values. Only an ordinary value can replace an owner, and nothing
        // is written for a column that the loop does not read.
        let slots = slots.to_le_bytes();
        let lanes = [flags as u8 & 15, flags as u8 >> 4];
        let mut owned = false;
        for (i, &reg) in slots.get(..(flags >> 9) as usize & 7)?.iter().enumerate() {
            let slot = self.registers.get(usize::from(reg))?;
            let plain = matches!(slot,
                None | Some(Value::Number(_) | Value::Bool(_) | Value::Primitive(..) | Value::Null | Value::Undefined));
            match lanes.get(i) {
                Some(0) => {}
                Some(&collections::ANY_LANE) => owned = true,
                Some(&collections::KEPT_LANE) => owned |= !plain,
                _ => if !plain { return None },
            }
        }
        let source = (flags >> 16) as u8 as usize;
        if owned { return self.cursor_entry(flags, slots); }
        let row = match collections::cursor_row(self.registers.get(source)?.as_ref()?, flags as u16) {
            Ok(row) => row,
            Err(true) => return self.cursor_entry(flags, slots),
            Err(false) => return None,
        };
        let mut write = |reg: u8, lane: u8, bits: u64| {
            let value = match lane {
                0 | collections::KEPT_LANE => return,
                10 => Value::Number(f64::from_bits(bits)),
                kind => Value::Primitive(kind, primitives::Bits(bits)),
            };
            std::mem::forget(self.registers[usize::from(reg)].replace(value));
        };
        write(slots[0], lanes[0], row[0]);
        write(slots[1], lanes[1], row[1]);
        Some(row)
    }

    /// The same step for a row with text or an object. The slots were checked.
    /// Text that reaches the pressure threshold is left to the ordinary path,
    /// which requests a collection there and alone reports the quota error.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    fn cursor_entry(&mut self, flags: u32, slots: [u8; 8]) -> Option<[u64; 2]> {
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let bound = self.native.retained_storage_bound(&mut self.retained_storage);
        let room = (MAX_STRING_STORAGE_BYTES * 3 / 4).saturating_sub(active.saturating_add(bound));
        let source = (flags >> 16) as u8 as usize;
        let row = collections::cursor_entry(self.registers.get(source)?.as_ref()?, flags as u16, room)?;
        let mut bits = [0; 2];
        for (i, lane) in [flags as u8 & 15, flags as u8 >> 4].into_iter().enumerate() {
            if lane == 0 { continue; }
            // Move each value once, straight to its slot. An unread value
            // keeps its owner and its charge there, like the ordinary step.
            let value = collections::cursor_column(self.registers[source].as_ref()?, flags as u16, row, i == 1);
            match &value {
                Value::Number(n) => bits[i] = n.to_bits(),
                Value::Primitive(_, word) => bits[i] = word.0,
                _ => {}
            }
            let charge = value.string_bytes();
            let old = self.registers[usize::from(slots[i])].replace(value);
            self.invocation.register_strings += charge;
            self.invocation.register_strings -= old.map_or(0, |old| old.string_bytes());
        }
        Some(bits)
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    pub(super) fn cursor_numbers(
        &mut self, slots: u32, scratch: u64, values: &mut [f64; 3],
    ) -> Option<*mut f64> {
        let slots = self.gc_operand(slots as usize) as u32;
        if slots >> 25 != 0 || !self.native.external_storage_stable() { return None; }
        let source = slots as u8 as usize;
        let input = (slots >> 8) as u8 as usize;
        let output = (slots >> 16) as u8 as usize;
        let pair = slots >> 24 != 0;
        // A successful projection replaces only an existing numeric slot.
        // External charges are stable until the borrower returns.
        let Value::Number(acc) = self.registers.get(input)?.as_ref()? else { return None };
        if input != output && !matches!(self.registers.get(output)?, Some(Value::Number(_))) { return None; }
        // The low byte counts up to seven one-byte register IDs. Walk
        // them directly, avoiding a two-word shift per slot on Xtensa.
        let bytes = scratch.to_le_bytes();
        for &reg in bytes[1..].get(..usize::from(bytes[0]))? {
            if !matches!(self.registers.get(usize::from(reg))?,
                None | Some(Value::Number(_) | Value::Bool(_) | Value::Null | Value::Undefined))
            { return None; }
        }
        let (first, second) = collections::cursor_numbers(self.registers.get(source)?.as_ref()?, pair)?;
        *values = [first, second, *acc];
        let Some(Value::Number(slot)) = self.registers[output].as_mut() else { unreachable!() };
        Some(std::ptr::from_mut(slot))
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline]
    pub(super) fn number_lookup<const OP: usize>(
        &mut self, dst: usize, source: usize, key: f64, tag: u32, out: &mut u64,
    ) -> i32 {
        // Preserve VALUE_OP's collection point before borrowing the receiver.
        let dst = self.gc_operand(dst);
        if let Some(Some(owner)) = self.registers.get(source) {
            let found = collections::scalar_lookup::<OP>(owner, |table| collections::find_number(table, key));
            if let Some(status) = found.and_then(|found| self.publish_flat(dst, found, tag, out)) { return status; }
        }
        let value = register(&self.registers, source)
            .and_then(|owner| collections::lookup_number::<OP>(owner, key));
        match value {
            Ok(value) => self.commit_scalar(dst, value, tag, out),
            Err(error) => self.trap(error),
        }
    }

    /// Publish the outcome of `scalar_lookup` over a slot that holds no owner.
    /// Such a write changes neither a reference count nor the string charge,
    /// so it needs none of the checks of a general assignment. The lookup had
    /// no effect and lent nothing, so the slot may be one of its operands. A
    /// slot with an owner declines and the general path repeats the lookup.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline]
    fn publish_flat(&mut self, dst: usize, (found, bits): (u8, u64), tag: u32, out: &mut u64) -> Option<i32> {
        let slot = self.registers.get_mut(dst)?;
        if !matches!(slot, None | Some(Value::Undefined | Value::Null | Value::Bool(_) | Value::Number(_) | Value::Primitive(..))) {
            return None;
        }
        let value = match found {
            0 => Value::Undefined,
            11 => Value::Number(f64::from_bits(bits)),
            12 => Value::Bool(bits != 0),
            kind => Value::Primitive(kind, primitives::Bits(bits)),
        };
        std::mem::forget(slot.replace(value));
        Some(if u32::from(found) == tag & !aot::SCALAR_OPTIONAL && found != 0 {
            *out = bits;
            OK
        } else if found == 0 && tag & aot::SCALAR_OPTIONAL != 0 {
            aot::SCALAR_NULLISH
        } else {
            aot::SCALAR_MISMATCH
        })
    }

    // The generated caller proved that this is the final use of a native
    // key temporary. Consume its raw bits without a frame store or f64 cast.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline]
    pub(super) fn word_lookup<const OP: usize>(
        &mut self, dst: usize, source: usize, bits: u32, flags: u32, out: &mut u64,
    ) -> i32 {
        let dst = self.gc_operand(dst);
        let kind = flags >> 16;
        if matches!(kind, 5 | 6) {
            if let Some(Some(owner)) = self.registers.get(source) {
                let found = collections::scalar_lookup::<OP>(owner, |table| collections::find_word(table, kind as u8, bits));
                if let Some(status) = found.and_then(|found| self.publish_flat(dst, found, flags & 0xffff, out)) { return status; }
            }
        }
        if !matches!(kind, 1..=6 | 9) {
            return self.trap(typed::panic::BAD_SCALAR_OPERATION);
        }
        let key = Value::Primitive(kind as u8, primitives::Bits(bits as u64));
        match register(&self.registers, source).and_then(|owner| collections::lookup::<OP>(owner, &key)) {
            Ok(value) => self.commit_scalar(dst, value, flags & 0xffff, out),
            Err(error) => self.trap(error),
        }
    }

    #[inline]
    fn commit_scalar(&mut self, a: usize, value: Value, tag: u32, out: &mut u64) -> i32 {
        let bits = aot::produced_scalar(&value, tag);
        let assigned = if bits.is_ok() { self.assign_scalar(a, value) } else { self.assign(a, value) };
        if let Err(error) = assigned {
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
        let range = arguments(window, self.registers.len()).ok_or(typed::panic::BAD_BUFFER_WINDOW)?;
        let count = range.len();
        let mut slots = [&Value::Undefined; MAX_CALL_ARGUMENTS];
        for (slot, id) in slots.iter_mut().zip(range) {
            *slot = register(&self.registers, id)?;
        }
        let args = &slots[..count];
        if crate::machine_numbers(self.functions) {
            let value = match operation {
                3..=5 | 19 | 58..=80 => Some(buffers::numeric_load(operation, args)?),
                8 | 37 | 47..=55 | 57 => Some(buffers::numeric_store(operation, args)?),
                _ => None,
            };
            if let Some(value) = value {
                return self.assign(destination, value);
            }
        }
        let needs_storage_budget = buffers::Registry::needs_storage_budget(operation, args);
        let value = if needs_storage_budget {
            // Every other retained payload, bounded without walking the heap.
            // The registry asks for the exact figure only near a quota
            // threshold. Detached, it adds nothing to either figure, so both
            // count every other payload once. The bound is fresh rather than
            // the cached owner figure, which an earlier operation may have
            // left behind. Nothing else changes during the operation, so one
            // scan serves all of its checks.
            let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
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
            let other = buffers::Other::bounded(bound, &exact);
            let value = if crate::machine_numbers(self.functions) && matches!(operation, 2 | 11 | 12 | 31) {
                registry.numeric_copy(operation, args, other)
            } else {
                registry.operation_with(operation, args, other)
            };
            self.native.buffers = registry;
            value?
        } else {
            self.native.buffers.operation(operation, args, 0)?
        };
        self.assign(destination, self.buffer_result(value))
    }

    // STRUCT_NEW whose record has exactly one use, the JSON.stringify that
    // follows it. Below every quota and collector limit neither instruction
    // can observe whether the record exists, so leave it out and mark the
    // slot. Undefined can never be a construction result. In every other
    // state, build the record with its original checks and errors.
    #[cfg(any(not(target_os = "espidf"), all(feature = "json-stringify", feature = "packed-records")))]
    pub(super) fn json_literal(&mut self, destination: usize, layout: usize, window: usize) -> i32 {
        if !self.json_literal_unobserved(layout, window) {
            return self.perform::<72>(destination, layout, window);
        }
        match self.assign(destination, Value::Undefined) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    #[cfg(any(not(target_os = "espidf"), all(feature = "json-stringify", feature = "packed-records")))]
    fn json_literal_unobserved(&mut self, layout: usize, window: usize) -> bool {
        let Some(Value::RecordLayout(layout)) = self.constants.get(layout) else { return false };
        let Some(range) = struct_inputs(window, self.registers.len()) else { return false };
        // Class instances and prototypes keep the ordinary constructor.
        let [Some(Value::Null), fields @ ..] = &self.registers[range] else { return false };
        if layout.class_id != 0 || !layout.json_ordered || fields.len() != layout.len()
            || fields.iter().any(Option::is_none)
        { return false; }
        // The record's own strings are register values as well. Reserve
        // their full size once for the object and the longest result.
        let active = *self.live_strings + 2 * self.invocation.register_strings + self.suspended_strings;
        let growth = values::literal_charge(layout) + MAX_STRING_BYTES;
        self.native.values.literal_room()
            && active + growth + self.native.retained_storage_bound(&mut self.retained_storage)
                < MAX_STRING_STORAGE_BYTES * 3 / 4
    }

    // The JSON.stringify half. Its operands name the unchanged initializer
    // window, which stays valid if the record was left out.
    #[cfg(any(not(target_os = "espidf"), all(feature = "json-stringify", feature = "packed-records")))]
    pub(super) fn json_record(&mut self, registers: usize, layout: usize, window: usize) -> i32 {
        if self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
        }
        let (destination, record) = (registers & 0xffff, registers >> 16);
        let result = match register(&self.registers, record) {
            Ok(Value::Undefined) => match (self.constants.get(layout), struct_inputs(window, self.registers.len())) {
                (Some(Value::RecordLayout(layout)), Some(range)) =>
                    values::json_encode::literal(layout, &self.registers[range.start + 1..range.end]),
                _ => Err(typed::panic::typed_violation()),
            },
            Ok(value) => values::stringify(value),
            Err(error) => Err(error),
        };
        match result.and_then(|value| self.assign(destination, value)) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    // Direct calls omit the general VALUE_OP argument window. Preserve its
    // collection point before borrowing any register, including on failure.
    #[cfg(any(not(target_os = "espidf"), feature = "json-parse", feature = "json-decode", feature = "json-stringify"))]
    #[inline]
    pub(super) fn json_native<const OP: usize>(
        &mut self, destination: usize, input: usize, _schema: usize,
    ) -> i32 {
        if self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
        }
        #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
        if OP == 209 || OP == 210 {
            return self.json_schema(destination, OP, input, _schema);
        }
        #[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
        if OP == 129 {
            return match self.json_raw(destination, input) {
                Ok(()) => OK,
                Err(error) => self.trap(error),
            };
        }
        #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
        if OP == 128 {
            let result = register(&self.registers, input).and_then(values::stringify);
            return match result.and_then(|value| self.assign(destination, value)) {
                Ok(()) => OK,
                Err(error) => self.trap(error),
            };
        }
        self.trap(typed::panic::BAD_JSON_OPERATION)
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
    fn json_raw(&mut self, destination: usize, source: usize) -> Result<()> {
        let Value::String(text) = register(&self.registers, source)? else {
            return Err("expected a string".into());
        };
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let growth = values::raw_json_growth(text.len());
        let room = MAX_STRING_STORAGE_BYTES * 3 / 4;
        // As with a typed root, only omit the owner scan when every
        // intermediate state is below pressure. Refresh concurrent queues
        // on every call. Long inputs fall back before counting them twice.
        let other = if growth < room && active + growth +
            self.native.retained_storage_bound(&mut self.retained_storage) < room {
            self.retained_storage = self.retained_storage.map(|n| n + growth);
            0
        } else {
            self.retained_storage = None;
            active + self.native.non_value_storage_bytes()
        };
        match self.native.values.parse_json(text, other) {
            Ok(value) => self.assign_json(destination, value),
            Err(error) => {
                self.retained_storage = None;
                Err(error)
            }
        }
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    #[inline]
    fn json_schema(&mut self, destination: usize, op: usize, source: usize, schema: usize) -> i32 {
        let mut linked = true;
        if op == 209 {
            match self.linked_json(source, schema, &mut linked) {
                Some(Ok(value)) => return match self.assign_json(destination, value) {
                    Ok(()) => OK,
                    Err(error) => self.trap(error),
                },
                Some(Err(error)) => return self.trap(error),
                None => {}
            }
        }
        match self.decode_json(op, source, schema, linked) {
            Ok(Some(value)) => match self.assign_json(destination, value) {
                Ok(()) => OK,
                Err(error) => self.trap(error),
            },
            Ok(None) => THROWN,
            Err(error) => self.trap(error),
        }
    }

    /// Preserve the collection point of json_native and deliver the checked
    /// projection from the decoded value before moving it into its frame slot.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    #[inline]
    pub(super) fn json_scalar(
        &mut self, destination: usize, source: usize, schema: usize, tag: u32, out: &mut u64,
    ) -> i32 {
        if self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
        }
        let mut linked = true;
        match self.linked_json(source, schema, &mut linked) {
            Some(Ok(value)) => return self.commit_scalar(destination, value, tag, out),
            Some(Err(error)) => return self.trap(error),
            None => {}
        }
        match self.decode_json(209, source, schema, linked) {
            Ok(Some(value)) => self.commit_scalar(destination, value, tag, out),
            Ok(None) => THROWN,
            Err(error) => self.trap(error),
        }
    }

    /// The usual typed parse. One comparison admits the whole transaction,
    /// then the generated reader publishes a completely validated result. In
    /// every other state decode_json starts again at byte zero. It skips the
    /// reader if this entry has already run it, which `linked` reports.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    #[inline]
    fn linked_json(&mut self, source: usize, schema: usize, linked: &mut bool) -> Option<Result<Value>> {
        let Some(Some(Value::String(text))) = self.registers.get(source) else { return None };
        let schema = self.registers.get(schema)?.as_ref()?.schema(self.assets)?;
        let growth = schema.flat_growth(text.len())?;
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let bound = self.native.retained_storage_bound(&mut self.retained_storage);
        if active + bound + growth + MAX_STRING_BYTES >= MAX_STRING_STORAGE_BYTES * 3 / 4 { return None; }
        *linked = false;
        let result = schema.decode_linked(text, &mut self.native.values, 0)?;
        self.retained_storage = match result {
            Ok(_) => self.retained_storage.map(|bytes| bytes + growth),
            Err(_) => None,
        };
        Some(result)
    }

    // The decoder never re-enters application code. Only a schema or input
    // failure can reach a catch block. Budget failures remain terminal traps.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    fn decode_json(
        &mut self, op: usize, source: usize, schema: usize, linked: bool,
    ) -> Result<Option<Value>> {
        let input = register(&self.registers, source)?;
        let Some(schema) = register(&self.registers, schema)?.schema(self.assets) else {
            return Err("JSON decoding requires a verified schema".into());
        };
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        // On a verified flat parse, bound the entire synchronous transaction
        // once. Include the maximum SyntaxError text on failure. Keep the
        // exact path near pressure, for nested data, and for decode results.
        let reserve = match input {
            Value::String(text) if op == 209 => schema.flat_growth(text.len()),
            _ => None,
        };
        let mut other = if let Some(growth) = reserve.filter(|growth| {
            let bound = self.native.retained_storage_bound(&mut self.retained_storage);
            active + bound + growth + MAX_STRING_BYTES < MAX_STRING_STORAGE_BYTES * 3 / 4
        }) {
            self.retained_storage = self.retained_storage.map(|bytes| bytes + growth);
            0
        } else {
            self.retained_storage = None;
            active + self.native.non_value_storage_bytes()
        };
        let registry = &mut self.native.values;
        // Borrow only the selected view for this synchronous decode. No
        // staging String, callbacks or mutations of the source backing. Drop
        // the borrow before publishing the result, even when slots overlap.
        let result = match input {
            Value::String(text) => schema.decode_with(text, registry, &mut self.native.buffers, &mut other, linked),
            _ if op == 210 => {
                let bytes = crate::buffers::bytes(input)?;
                schema.utf8(bytes.as_ref()).and_then(|text| {
                    schema.decode_with(text, registry, &mut self.native.buffers, &mut other, linked)
                })
            }
            _ => return Err("JSON.parse input must be text".into()),
        };
        let decoded = match result {
            Ok(value) if op == 209 => return Ok(Some(value)),
            Err(error) => {
                self.retained_storage = None;
                if let Some(fatal) = error.fatal {
                    return Err(fatal);
                }
                if op == 209 {
                    let message = format!("JSON {} at {} (byte {})", error.code, error.path, error.offset);
                    if message.len() > MAX_STRING_BYTES {
                        return Err("JSON error path exceeds string budget".into());
                    }
                    registry.check_growth(message.len(), other)?;
                    self.error = Some(ExecutionError::Thrown(Value::Error(Rc::new(ErrorValue {
                        name: "SyntaxError",
                        message,
                        errors: None,
                    }))));
                    return Ok(None); // The syntax error has been published.
                }
                Err(error)
            }
            Ok(value) => Ok(value),
        };
        let result = registry.with_storage_scope(|registry| {
            let record = registry.new_object(None, other)?;
            let Value::Object(object) = &record else { unreachable!() };
            registry.put_data(object, "ok", Value::Bool(decoded.is_ok()), other)?;
            match decoded {
                Ok(value) => registry.put_data(object, "value", value, other)?,
                Err(error) => {
                    registry.put_data(object, "code", Value::String(error.code.into()), other)?;
                    registry.put_data(object, "path", Value::String(error.path.into()), other)?;
                    // Input and its byte offsets fit the SDK's signed int.
                    registry.put_data(object, "offset", Value::from(error.offset as i32), other)?;
                }
            }
            Ok(record)
        })?;
        Ok(Some(result))
    }

    #[cfg(any(not(target_os = "espidf"), feature = "string-switch"))]
    fn switch_result(&self, window: usize) -> Result<Value> {
        let range = arguments(window, self.registers.len()).ok_or(typed::panic::BAD_VALUE_WINDOW)?;
        if range.len() != 2 { return Err(typed::panic::BAD_SWITCH_WINDOW.into()); }
        super::string_switch::select(
            register(&self.registers, range.start)?,
            register(&self.registers, range.start + 1)?,
            self.constants,
        )
    }

    // A balanced native push/pop changes no live bytes. Still count the
    // transient element and current external queues. Under pressure the
    // ordinary pair performs exact checks, collection and PC attribution.
    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    pub(super) fn list_pair_room(&mut self, poll: bool) -> bool {
        // A refresh is a new external quota observation, even when the
        // owner-side collection point is provably redundant.
        if !poll && self.gc_operand(aot::GC_FRESH) != 0 { return false; }
        if poll && self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
            return false;
        }
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let bound = self.native.retained_storage_bound(&mut self.retained_storage);
        active.saturating_add(bound).saturating_add(std::mem::size_of::<f64>()) < MAX_STRING_STORAGE_BYTES * 3 / 4
    }

    // Length, push and projected length calls share the same checked
    // result. Native i32 lengths never make a round trip through f64.
    #[inline]
    fn sequence_count(&self, n: usize) -> Result<Value> {
        if crate::machine_numbers(self.functions) {
            let count = i32::try_from(n).map_err(|_| typed::panic::typed_violation())?;
            return Ok(Value::Primitive(6, primitives::Bits(count as u64)));
        }
        Ok(Value::Number(n as f64))
    }

    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    fn push_number(&mut self, receiver: usize, source: usize) -> Result<Value> {
        let count = self.push_item(|registers| {
            let item = register(registers, source)?;
            typed::list::PendingPush::prepare(register(registers, receiver)?, item)
        })?;
        self.sequence_count(count)
    }

    /// The same push of a value that never reached the frame.
    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    pub(super) fn push_bits(&mut self, receiver: usize, kind: u32, bits: u64) -> i32 {
        if self.native.collect_cycles_if_needed() {
            self.retained_storage = None;
        }
        match self.push_item(|registers| {
            typed::list::PendingPush::native(register(registers, receiver)?, kind, bits)
        }) {
            Ok(_) => OK,
            Err(error) => self.trap(error),
        }
    }

    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    #[inline]
    fn push_item(
        &mut self,
        prepare: impl FnOnce(&[Option<Value>]) -> Result<typed::list::PendingPush<'_>>,
    ) -> Result<usize> {
        let push = prepare(&self.registers)?;
        const GROWTH: usize = std::mem::size_of::<f64>();
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let bound = self.native.retained_storage_bound(&mut self.retained_storage);
        // If even the combined bound cannot reach collection pressure, the
        // registry only needs to charge itself. Re-read external queues at
        // every push. A failed reservation may overstate, never understate.
        let other = if active + bound + GROWTH < MAX_STRING_STORAGE_BYTES * 3 / 4 {
            self.retained_storage = self.retained_storage.map(|n| n + GROWTH);
            0
        } else {
            self.retained_storage = None;
            active + self.native.non_value_storage_bytes()
        };
        push.commit(&self.native.values, other)
    }

    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    fn number_pop_or(&self, window: usize) -> Result<Value> {
        let base = window & 0xffff;
        if window >> 16 != 2 {
            return Err(typed::panic::BAD_LIST_WINDOW.into());
        }
        match (register(&self.registers, base)?, register(&self.registers, base + 1)?) {
            (Value::List(list), Value::Number(fallback)) => Ok(match list.pop() {
                Value::Undefined => Value::Number(*fallback),
                item => item,
            }),
            (Value::PrimitiveList(list), fallback) => list.pop_or(fallback),
            _ => Err(typed::panic::typed_violation()),
        }
    }

    // Match the VALUE_OP collection point without building a generic
    // argument window or copying any part of the receiver.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id")))]
    #[inline]
    pub(super) fn class_id(&mut self, source: usize) -> u32 {
        let source = self.gc_operand(source);
        match register(&self.registers, source).and_then(super::values::class_id) {
            Ok(id) => id,
            Err(error) => { self.trap(error); 0 }
        }
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id")))]
    #[inline]
    pub(super) fn class_tag(&mut self, destination: usize, source: usize) -> i32 {
        let destination = self.gc_operand(destination);
        let result = register(&self.registers, source)
            .and_then(super::values::class_tag)
            .and_then(|value| self.assign(destination, value));
        match result {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    // External producers are sampled afresh. Near pressure the registry
    // gets the exact remainder instead of the invocation's upper bound.
    #[inline]
    fn growth_budget(
        native: &NativeState, active: usize, cached: &mut Option<usize>, growth: Option<usize>,
    ) -> Option<usize> {
        if let Some(bytes) = growth {
            let total = active.saturating_add(native.retained_storage_bound(cached));
            #[cfg(test)]
            assert!(total >= active + native.retained_storage_bytes(), "the cached storage bound is too low");
            if total.saturating_add(bytes) < MAX_STRING_STORAGE_BYTES * 3 / 4 {
                *cached = cached.map(|n| n + bytes);
                return None;
            }
        }
        *cached = None;
        Some(native.storage_beside_values(active))
    }

    // Keep a single native body for Map.set and Set.add, including their
    // dense growth, promotion and quota retries. Do not specialize this
    // large block by selector or argument origin. The receiver is already
    // checked by the caller. Return the updated bound even on failure.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline(never)]
    fn insert_table(
        &self, table: &Rc<std::cell::RefCell<collections::Table>>, key: &Value, item: &Value, hint: usize,
    ) -> (Result<()>, Option<usize>) {
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let mut cached = self.retained_storage;
        let result = self.native.values.table_set_budgeted(table, key, item,
            |growth| Self::growth_budget(self.native, active, &mut cached, growth),
            || self.table_hint(hint));
        (result, cached)
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline]
    fn table_hint(&self, hint: usize) -> usize {
        if hint & 0x10000 == 0 { return hint; }
        match self.registers.get(hint & 0xffff).and_then(Option::as_ref) {
            Some(Value::Primitive(5 | 6, bits)) if bits.0 <= i32::MAX as u64 => bits.0 as usize,
            _ => 0,
        }
    }

    // The verified opcode selects the receiver and arguments at compile time.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline(always)]
    fn build_collection_hint<const OP: usize>(
        &mut self, destination: usize, source: usize, hint: usize, direct: Option<(&Value, &Value)>,
    ) -> Result<()> {
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let native = &mut *self.native;
        let cached = &mut self.retained_storage;
        let mut budget = |growth| Self::growth_budget(native, active, cached, growth);
        let value = if matches!(OP, 160 | 167) {
            let other = budget(Some(std::mem::size_of::<collections::Table>())).unwrap_or(0);
            native.values.new_table(OP == 167, other)?
        } else {
            let receiver = register(&self.registers, source)?;
            let key = match direct {
                Some((key, _)) => key,
                None => register(&self.registers, source + 1)?,
            };
            // Thread snapshots have distinct conversion and error rules.
            #[cfg(feature = "threading")]
            if matches!(receiver, Value::Frozen(_)) {
                if let Some((key, item)) = direct {
                    self.assign(source + 1, key.clone())?;
                    if OP == 162 { self.assign(source + 2, item.clone())?; }
                }
                let count = if OP == 162 { 3 } else { 2 };
                return self.value_operation(destination, OP, (count << 16) | source);
            }
            if OP == 173 {
                let other = budget(Some(std::mem::size_of::<collections::Iterator>() + receiver.string_bytes())).unwrap_or(0);
                native.values.new_iterator(receiver, key, other)?
            } else {
                let item = match direct {
                    Some((_, item)) => item,
                    None if OP == 162 => register(&self.registers, source + 2)?,
                    None => &Value::Undefined,
                };
                let table = match (OP, receiver) {
                    (162, Value::Map(table)) | (168, Value::Set(table)) => table,
                    (162, _) => return Err("Map operation requires a Map receiver".into()),
                    _ => return Err("Set operation requires a Set receiver".into()),
                };
                let (result, updated) = self.insert_table(table, key, item, hint);
                self.retained_storage = updated;
                result?;
                // Repeated mutation returns the same receiver. Only elide
                // the assignment when the slot already owns that identity.
                if let Some(Some(prior)) = self.registers.get(destination) {
                    if let (Value::Map(a), Value::Map(b)) | (Value::Set(a), Value::Set(b)) = (prior, receiver) {
                        if std::rc::Rc::ptr_eq(a, b) { return Ok(()); }
                    }
                }
                receiver.clone()
            }
        };
        self.assign(destination, value)
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[cfg(test)]
    fn build_collection<const OP: usize>(&mut self, dst: usize, source: usize) -> Result<()> {
        self.build_collection_hint::<OP>(dst, source, 0, None)
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    pub(super) fn collection_build<const OP: usize>(&mut self, dst: usize, source: usize, hint: usize) -> i32 {
        let dst = self.gc_operand(dst);
        match self.build_collection_hint::<OP>(dst, source, hint, None) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    // Each encoded slot must still refer to the receiver. Distinct slot
    // indices account for distinct Rc owners, including the first result.
    // Even one owner outside this frame could observe a cancellation.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    pub(super) fn private_i32_run(&mut self, slots: u32, count: usize, stride: u32) -> Option<()> {
        let cached = self.retained_storage?;
        if !(2..=256).contains(&count) || !self.native.external_storage_stable()
            || !self.native.gc_quiet() { return None; }
        let is_set = slots >> 30 == 1;
        let owner = |index: u32| match (is_set, self.registers.get((index & 1023) as usize)?) {
            (true, Some(Value::Set(t))) | (false, Some(Value::Map(t))) => Some(t),
            _ => None,
        };
        let table = owner(slots)?;
        let [a, b, c] = [slots & 1023, (slots >> 10) & 1023, (slots >> 20) & 1023];
        if slots >> 30 > 1 || is_set && stride != 0
            || Rc::strong_count(table) != 1 + usize::from(b != a) + usize::from(c != a && c != b)
            || !Rc::ptr_eq(table, owner(b)?) || !Rc::ptr_eq(table, owner(c)?)
        { return None; }
        let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
        let used = active.saturating_add(cached).saturating_add(self.native.external_retained_storage_bytes());
        let growth = table.borrow_mut().fill_private_i32(
            &self.native.values, used, count, stride, is_set,
        )?;
        self.retained_storage = Some(cached + growth);
        Some(())
    }

    // Both arguments are private, single-use i32 temporaries in the
    // verified function. No register spill or dynamic conversion is needed.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline]
    pub(super) fn collection_insert_i32<const OP: usize>(
        &mut self, dst: usize, source: usize, key: u32, item: u32, hint: usize,
    ) -> i32 {
        #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
        if !self.compiled.is_some_and(CompiledProgram::typed_native) {
            if dst & aot::SAME_RECEIVER != 0 {
                return self.trap(crate::typed::panic::BAD_COLLECTION_FLAG);
            }
            if dst & aot::GC_FRESH != 0 { return self.insert_i32_checked::<OP>(dst, source, key, item, hint); }
        }
        let status = self.insert_i32_row::<OP>(dst, source, key, item, hint);
        if status != aot::SCALAR_DECLINED { return status; }
        self.insert_i32_checked::<OP>(dst & !aot::SAME_RECEIVER, source, key, item, hint)
    }

    // The repeated insertions of a Map or Set, under the cached storage
    // bound. Each entry point holds its own copy, so replacing an existing
    // row makes no further call. A refusal changes no row, owner or bound
    // and leaves a due collection to the checked path, which then performs
    // the whole insertion once.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline(always)]
    fn insert_i32_row<const OP: usize>(
        &mut self, dst: usize, source: usize, key: u32, item: u32, hint: usize,
    ) -> i32 {
        if dst & aot::GC_FRESH == 0 && !self.native.gc_quiet() { return aot::SCALAR_DECLINED; }
        // The fixed emitter proves identical owners across every incoming
        // edge. Retain the source slot even then for snapshot fallback.
        let same = cfg!(all(target_os = "espidf", feature = "fixed-aot")) && dst & aot::SAME_RECEIVER != 0;
        let dst = dst & !(aot::SAME_RECEIVER | aot::GC_FRESH);
        let Some(cached) = self.retained_storage else { return aot::SCALAR_DECLINED };
        let owner = |slot: usize| match (OP, self.registers.get(slot)) {
            (162, Some(Some(Value::Map(table)))) | (168, Some(Some(Value::Set(table)))) => Some(table),
            _ => None,
        };
        let Some(table) = owner(source) else { return aot::SCALAR_DECLINED };
        // Repeated mutation returns the same receiver, already published.
        if same || owner(dst).is_some_and(|prior| Rc::ptr_eq(prior, table)) {
            let used = *self.live_strings + self.invocation.register_strings + self.suspended_strings
                + cached + self.native.external_retained_storage_bytes();
            let Ok(mut rows) = table.try_borrow_mut() else { return aot::SCALAR_DECLINED };
            if let Some(growth) = rows.append_i32(&self.native.values, used, key, item, OP == 168) {
                drop(rows);
                self.retained_storage = Some(cached + growth);
                return OK;
            }
        }
        self.insert_i32_general(dst, source, key, item, hint | if OP == 168 { ROW_IS_SET } else { 0 })
    }

    // First rows, physical growth and probed keys, still without a Value.
    // The caller has polled and found a cached bound and the receiver.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline(never)]
    fn insert_i32_general(&mut self, dst: usize, source: usize, key: u32, item: u32, hint: usize) -> i32 {
        const DECLINED: i32 = aot::SCALAR_DECLINED;
        let is_set = hint & ROW_IS_SET != 0;
        let Some(cached) = self.retained_storage else { return DECLINED };
        let Some(Some(Value::Map(table) | Value::Set(table))) = self.registers.get(source) else { return DECLINED };
        if dst >= self.registers.len() { return DECLINED; }
        let used = *self.live_strings + self.invocation.register_strings + self.suspended_strings
            + cached + self.native.external_retained_storage_bytes();
        let hint = if key == 0 && table.try_borrow().is_ok_and(|table| table.fresh()) {
            self.table_hint(hint & !ROW_IS_SET)
        } else { 0 };
        let Ok(mut rows) = table.try_borrow_mut() else { return DECLINED };
        let Some(growth) = rows.insert_i32(&self.native.values, used, key, item, is_set, hint) else { return DECLINED };
        drop(rows);
        self.retained_storage = Some(cached + growth);
        // Publish the receiver after the insertion, like the checked path.
        if let Some(Value::Map(prior) | Value::Set(prior)) = &self.registers[dst] {
            if Rc::ptr_eq(prior, table) { return OK; }
        }
        let table = Rc::clone(table);
        let receiver = if is_set { Value::Set(table) } else { Value::Map(table) };
        match &mut self.registers[dst] {
            // An empty slot has neither an owner nor a string charge.
            slot @ None => { std::mem::forget(slot.replace(receiver)); OK }
            _ => match self.assign(dst, receiver) {
                Ok(()) => OK,
                Err(error) => self.trap(error),
            },
        }
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[cold]
    #[inline(never)]
    fn insert_i32_checked<const OP: usize>(
        &mut self, dst: usize, source: usize, key: u32, item: u32, hint: usize,
    ) -> i32 {
        let dst = self.gc_operand(dst);
        let key = Value::from(key as i32);
        let item = if OP == 162 { Value::from(item as i32) } else { Value::Undefined };
        match self.build_collection_hint::<OP>(dst, source, hint, Some((&key, &item))) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    // Fixed LLVM binds each read to a concrete collection entry point.
    // Match VALUE_OP's collection point and assignment quotas without
    // creating a 32-argument window or invoking the general dispatcher.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline]
    pub(super) fn collection_read<const OP: usize>(
        &mut self, destination: usize, source: usize, key: usize,
    ) -> i32 {
        let destination = self.gc_operand(destination);
        match self.read_collection::<OP>(destination, source, key) {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline]
    fn read_collection<const OP: usize>(
        &mut self, destination: usize, source: usize, key: usize,
    ) -> Result<()> {
        if matches!(OP, 166 | 172) {
            let count = collections::table_len(register(&self.registers, source)?, OP == 172)?;
            return self.assign(destination, self.sequence_count(count)?);
        }
        if matches!(OP, 164 | 165 | 170 | 171 | 174..=179) {
            let owner = register(&self.registers, source)?;
            let binary = matches!(OP, 164 | 170);
            // Preserve the generic thread path's shallow-copy diagnostics.
            #[cfg(feature = "threading")]
            if owner.is_frozen() {
                return self.value_operation(destination, OP, ((1 + usize::from(binary)) << 16) | source);
            }
            let key = if binary { register(&self.registers, key)? } else { &Value::Undefined };
            let args = [owner, key];
            let other = if values::needs_storage_budget(OP) {
                self.retained_storage = None;
                self.native.storage_beside_values(
                    *self.live_strings + self.invocation.register_strings + self.suspended_strings)
            } else { 0 };
            let value = self.native.values.collection_operation(OP, &args[..1 + usize::from(binary)], other)?;
            return self.assign_builtin(destination, OP, value);
        }
        let value = self.collection_value::<OP>(source, key)?;
        self.assign(destination, value)
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    #[inline]
    fn collection_value<const OP: usize>(&mut self, source: usize, key: usize) -> Result<Value> {
        let owner = register(&self.registers, source)?;
        if matches!(OP, 161 | 163 | 169) {
            collections::lookup::<OP>(owner, register(&self.registers, key)?)
        } else {
            // A numeric table step or an existing container alias adds no
            // retained bytes. Check the combined bound before advancing. Any
            // miss leaves the cursor intact for exact preflight below.
            if matches!(OP, 214 | 216) {
                let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
                let bound = self.native.retained_storage_bound(&mut self.retained_storage);
                if active.saturating_add(bound) <= MAX_STRING_STORAGE_BYTES {
                    if let Some(item) = collections::scalar_cursor::<OP>(owner) {
                        return Ok(item);
                    }
                }
            }
            let other = if values::needs_storage_budget(OP) {
                self.retained_storage = None;
                self.native.storage_beside_values(
                    *self.live_strings + self.invocation.register_strings + self.suspended_strings)
            } else {
                0
            };
            self.native.values.cursor::<OP>(owner, other)
        }
    }

    /// The typed constructor has one required operand and at most one length.
    /// Keep both live through allocation even when the destination aliases one.
    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    pub(super) fn primitive_list_new(&mut self, destination: usize, source: usize, length: usize) -> i32 {
        let destination = self.gc_operand(destination);
        let mut create = || -> Result<()> {
            let exemplar = register(&self.registers, source)?;
            #[cfg(feature = "threading")]
            if exemplar.is_frozen() {
                // Preserve the thread receiver's shallow-copy diagnostics.
                let count = if length == 0 { 1 } else { 2 };
                return self.value_operation(destination, 219, (count << 16) | source);
            }
            let size = if length == 0 { None } else { Some(register(&self.registers, length)?) };
            let growth = match size {
                Some(value) => values::allocation_growth(219, &[exemplar, value]),
                None => values::allocation_growth(219, &[exemplar]),
            };
            let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
            let other = Self::growth_budget(self.native, active, &mut self.retained_storage, growth).unwrap_or(0);
            let value = self.native.values.compact_list(Some(exemplar), size, other)?;
            self.assign(destination, value)
        };
        match create() {
            Ok(()) => OK,
            Err(error) => self.trap(error),
        }
    }

    fn value_operation(
        &mut self,
        destination: usize,
        operation: usize,
        window: usize,
    ) -> Result<()> {
        #[cfg(any(not(target_os = "espidf"), feature = "string-switch"))]
        if operation == 211 {
            let value = self.switch_result(window)?;
            return self.assign(destination, value);
        }
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        if operation == 213 {
            return self.assign(destination, self.number_pop_or(window)?);
        }
        let range =
            arguments(window, self.registers.len()).ok_or(typed::panic::BAD_VALUE_WINDOW)?;
        let count = range.len();
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
        match (operation, count) {
            (161, 2) => return self.read_collection::<161>(destination, range.start, range.start + 1),
            (163, 2) => return self.read_collection::<163>(destination, range.start, range.start + 1),
            (166 | 172, 1) => {
                let n = collections::table_len(register(&self.registers, range.start)?, operation == 172)?;
                return self.assign(destination, self.sequence_count(n)?);
            }
            (169, 2) => return self.read_collection::<169>(destination, range.start, range.start + 1),
            (214, 1) => return self.read_collection::<214>(destination, range.start, 0),
            (215, 1) => return self.read_collection::<215>(destination, range.start, 0),
            (216, 1) => return self.read_collection::<216>(destination, range.start, 0),
            (217, 1) => return self.read_collection::<217>(destination, range.start, 0),
            _ => {}
        }
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        if (operation == 6 && count == 2) || (operation == 7 && count == 1) {
            // Keep the exact list element tag on pop. A push uses the same
            // preflight and cached quota bound as the direct SEQ_OP path.
            let result = match register(&self.registers, range.start)? {
                Value::List(list) if operation == 7 => Some(list.pop()),
                Value::PrimitiveList(list) if operation == 7 => Some(list.pop()),
                Value::List(_) | Value::PrimitiveList(_) =>
                    Some(self.push_number(range.start, range.start + 1)?),
                _ => None,
            };
            if let Some(value) = result {
                return self.assign(destination, value);
            }
        }
        #[cfg(any(not(target_os = "espidf"), feature = "json-parse"))]
        if operation == 129 && count == 1 {
            return self.json_raw(destination, range.start);
        }
        let mut slots = [&Value::Undefined; MAX_CALL_ARGUMENTS];
        for (slot, id) in slots.iter_mut().zip(range) {
            *slot = register(&self.registers, id)?;
        }
        let args = &slots[..count];
        if crate::machine_numbers(self.functions) && matches!(operation, 12 | 13 | 225) {
            let value = values::machine_search(operation, args)?;
            return self.assign(destination, value);
        }
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-set")))]
        if operation == 2 {
            let array_store = values::scalar_array_store(args);
            let object_store = values::existing_data_store(args);
            if array_store.is_some() || object_store.is_some() {
                let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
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
        let other = if needs_budget {
            let active = *self.live_strings + self.invocation.register_strings + self.suspended_strings;
            Self::growth_budget(self.native, active, &mut self.retained_storage,
                values::allocation_growth(operation, args)).unwrap_or(0)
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
            return self.assign_builtin(destination, operation, value);
        }
        let value = self.native.values.operation(operation, args, other)?;
        self.assign_builtin(destination, operation, value)
    }

    #[inline]
    fn assign_builtin(&mut self, destination: usize, operation: usize, value: Value) -> Result<()> {
        let value = if crate::machine_numbers(self.functions) {
            primitives::machine::result(55, operation, 0, value)?
        } else { value };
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
        let register_strings = self.invocation.register_strings;
        let suspended_strings = self.suspended_strings;
        let function = &self.functions[self.function_id];
        let imports = self.imports;
        let result = match OPCODE {
            0 => {
                let value = &constants[b];
                if let Value::String(text) = value {
                    if matches!(registers[a].as_ref(), Some(Value::String(old)) if old == text) {
                        return Ok(());
                    }
                }
                Some(value.clone())
            }
            1 => {
                // Only a reactive binding consumes the read mask. Callback
                // and async machines still report every changed state.
                if !dependencies.is_empty() {
                    set_bit(dependencies, b);
                }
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
                    if !changed.is_empty() {
                        set_bit(changed, b);
                    }
                }
                None
            }
            3 => {
                let source = register(&registers, b)?;
                if c == aot::MOVE_OWNED && a != b {
                    let charge = source.string_bytes();
                    self.transfer_value(a, b)?;
                    self.invocation.register_strings -= charge;
                    return Ok(());
                }
                // An opaque slot may contain a handle, closure or cycle root.
                // Only transfer leaf storage. Views retain their backing, and
                // the verifier keeps this destination alive through frame exit.
                let can_transfer = || a != b && !self.suspended.last().is_some_and(|f| f.base.borrows(b));
                if c == aot::MOVE_LAST_LEAF && can_transfer() {
                    match source {
                        Value::String(_) | Value::Buffer(_) | Value::ArrayBuffer(_)
                        | Value::ByteView(_) | Value::Date(_) => return self.transfer_value(a, b),
                        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                        Value::Heap(_) => return self.transfer_value(a, b),
                        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
                        Value::List(_) => return self.transfer_value(a, b),
                        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
                        Value::PrimitiveList(_) => return self.transfer_value(a, b),
                        #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                        Value::BigInt(_) => return self.transfer_value(a, b),
                        _ => {}
                    }
                }
                // Strings are immutable. An identical string already in the
                // destination has the same verified tag and live-byte charge.
                if let Value::String(text) = source {
                    if c == aot::MOVE_LAST_STRING && can_transfer() {
                        return self.transfer_value(a, b);
                    }
                    if let Some(Value::String(old)) = registers[a].as_ref() {
                        if old.same(text) { return Ok(()); }
                        // The interpreter checks the kind of each result as it stores it.
                        if cfg!(target_os = "espidf") || self.compiled.is_some() {
                            let (text, before) = (text.clone(), old.byte_len());
                            return self.store_text(a, before, text);
                        }
                    }
                }
                // A receiver copy often outlives its record by one iteration.
                // Its replacement is then what drops the previous result.
                #[cfg(feature = "reuse-json-block")]
                if let (Value::Object(root), Some(Value::Object(old))) = (source, registers[a].as_ref()) {
                    if Rc::strong_count(old) == 1 && !Rc::ptr_eq(root, old) {
                        let value = Value::Object(Rc::clone(root));
                        return self.replace_record(a, value);
                    }
                }
                frame_arena::copy_owner(source, registers[a].as_ref())
            }
            4 => {
                let left = register(&registers, b)?;
                let right = register(&registers, c)?;
                #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                if matches!(left, Value::Symbol(_)) || matches!(right, Value::Symbol(_)) {
                    return Err("cannot implicitly convert a Symbol for arithmetic".into());
                }
                if matches!(left, Value::String(_)) || matches!(right, Value::String(_)) {
                    return crate::kernel::strings::add_into(registers, a, b, c, |_string, previous, len| {
                        // The result is a String. Check its verified representation
                        // before changing a slot or its live byte charge.
                        #[cfg(not(target_os = "espidf"))]
                        if self.compiled.is_none() {
                            function.check_register(a, _string, self.invocation.position.pc as usize)?;
                        }
                        let next = register_strings - previous + len;
                        if next > register_strings {
                            let active = *live_strings + suspended_strings + next;
                            Self::string_headroom(native, &mut self.retained_storage, active)?;
                        }
                        self.invocation.register_strings = next;
                        Ok(())
                    });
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
                let left = register(&registers, b)?;
                let right = register(&registers, c)?;
                // A BigInt union may carry two machine values on this call.
                // Preserve all integer bits even beyond binary64 precision.
                let result = match (left, right) {
                    (Value::Number(a), Value::Number(b)) => {
                        if OPCODE == 10 { a < b } else { a <= b }
                    }
                    (Value::Number(_) | Value::Primitive(..), Value::Number(_) | Value::Primitive(..)) => {
                        let order = super::primitives::compare(left, right);
                        order == Some(std::cmp::Ordering::Less)
                            || (OPCODE == 11 && order == Some(std::cmp::Ordering::Equal))
                    }
                    _ => return Err("expected a number".into()),
                };
                Some(Value::Bool(result))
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
            17 => Some(values::display_text(register(&registers, b)?)),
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
                    .map_or(Value::Null, |byte| if crate::machine_numbers(self.functions) {
                        Value::from(byte)
                    } else {
                        Value::Number(f64::from(byte))
                    }),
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
                    Value::Primitive(1, bits) => {
                        byte = [bits.0 as u8];
                        &byte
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
                    message: message.to_string(),
                    errors: None,
                })))
            }
            24 | 25 => {
                let Value::Error(error) = register(&registers, b)? else {
                    return Err("Error property access requires an Error value".into());
                };
                Some(Value::String(if OPCODE == 24 {
                    crate::Str::from(&error.message)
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
                    30 if crate::machine_numbers(self.functions) => Value::from(buffer.len() as i32),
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
                        let byte = buffer[index as usize];
                        if crate::machine_numbers(self.functions) { Value::from(byte) }
                        else { Value::Number(f64::from(byte)) }
                    }
                    _ if c == 0 => Value::String(String::from_utf8_lossy(buffer).as_ref().into()),
                    _ => {
                        let mut text = String::with_capacity(buffer.len() * 2);
                        for byte in buffer.iter() {
                            let _ = write!(text, "{byte:02x}");
                        }
                        Value::String(text.into())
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
                    arguments(c, function.registers).ok_or(typed::panic::BAD_ARGUMENTS)?;
                let count = range.len();
                let mut slots = [&Value::Undefined; MAX_CALL_ARGUMENTS];
                for (slot, id) in slots.iter_mut().zip(range) {
                    *slot = register(&registers, id)?;
                }
                let import = *imports.get(b).ok_or(typed::panic::BAD_IMPORT)?;
                if import == native::Import::SsrSnapshot {
                    if count != 1 {
                        return Err(typed::panic::IMPORT_ARITY.into());
                    }
                    let other = *live_strings
                        + register_strings
                        + suspended_strings
                        + native.non_value_storage_bytes();
                    Some(native.values.snapshot(slots[0], other)?)
                } else if import == native::Import::ResourceInfo {
                    if count != 1 {
                        return Err(typed::panic::IMPORT_ARITY.into());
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
                    let arguments = &slots[..count];
                    Some(match import {
                        native::Import::External(binding) if crate::machine_numbers(self.functions) =>
                            native::machine_external(binding, arguments, &mut native.external_states)?,
                        _ => native::invoke(import, arguments, native)?,
                    })
                }
            }
            60 => Some(Self::primitive_result(crate::machine_numbers(self.functions), registers, b, c)?),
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
            85 => Some(Value::Bool(matches!(register(registers, b)?,
                Value::Callable(callable) if callable.is_closure_of(c)))),
            86 => {
                let Value::Callable(callable) = register(registers, b)? else {
                    return Err(typed::panic::BAD_CAPTURES.into());
                };
                Some(callable.capture(c & 0xffff, c >> 16).ok_or(typed::panic::BAD_CAPTURES)?)
            }
            70 => {
                let value = Self::checked_unbox(register(registers, b)?, c)?;
                // In-place validation keeps the existing root and string charge.
                (a != b).then(|| value.clone())
            }
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            72 => {
                let Some(Value::RecordLayout(layout)) = constants.get(b) else {
                    return Err(typed::panic::typed_violation());
                };
                let args = struct_inputs(c, registers.len())
                    .filter(|args| args.len() == layout.len() + 1)
                    .ok_or_else(typed::panic::typed_violation)?;
                let other = native.storage_beside_values(*live_strings + register_strings + suspended_strings);
                Some(native.values.new_struct(
                    layout, register(registers, args.start)?, &registers[args.start + 1..args.end], other,
                )?)
            }
            #[cfg(any(not(target_os = "espidf"), feature = "rooted-fields"))]
            73 if (c >> 16) as u8 == 13 => {
                // The interpreter checks the kind of each result as it stores it.
                let compiled = cfg!(target_os = "espidf") || self.compiled.is_some();
                if compiled && self.replace_text(a, b, c)? { return Ok(()); }
                Some(self.rooted_field(b, c, None)?)
            }
            #[cfg(any(not(target_os = "espidf"), feature = "rooted-fields"))]
            74 if (c >> 16) as u8 == 13 => {
                self.rooted_field(b, c, Some(a))?;
                None
            }
            73 => Some(self.checked_field(b, c, None)?),
            74 => {
                self.checked_field(b, c, Some(a))?;
                None
            }
            81 | 83 => Some(values::sequence::read(
                register(registers, b)?,
                register(registers, c)?,
                OPCODE == 83,
            )?),
            84 => {
                #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
                if c >> 16 == 1 {
                    let source = (c & 0xffff).checked_sub(1).ok_or(typed::panic::BAD_NUMERIC_SOURCE)?;
                    let value = self.push_number(b, source)?;
                    return self.assign(a, value);
                }
                let target = register(registers, b)?;
                if c == 0 {
                    let length = values::sequence::len(target)?;
                    let count = self.sequence_count(length)?;
                    return self.assign(a, count);
                }
                Some(values::sequence::truncate(target, register(registers, c - 1)?)?)
            }
            _ => return Err(typed::panic::BAD_OPCODE.into()),
        };
        if let Some(value) = result {
            let value = if crate::machine_numbers(self.functions) && OPCODE == 84 {
                primitives::machine::result(OPCODE, b, c, value)?
            } else { value };
            self.assign(a, value)?;
        }
        Ok(())
    }

    #[cfg(all(target_os = "espidf", feature = "fixed-aot"))]
    #[inline(always)]
    fn interpret(&mut self) -> i32 {
        // Mount rejects missing compiled registration; retain a defensive trap
        // for internal callers without linking any interpreter opcode dispatch.
        self.trap(typed::panic::REQUIRE_NATIVE)
    }

    // Audit builds run the original checked interpreter. Compare a shadow
    // count (the count without the proposed copy) with real Rc counts at
    // both ends of the loan. Observations themselves never own a reference.
    #[cfg(all(not(target_os = "espidf"), feature = "ownership-audit"))]
    fn shadow_owner(&self, slot: usize) -> Option<(usize, usize)> {
        match self.registers.get(slot)?.as_ref()? {
            Value::Object(root) => Some((Rc::as_ptr(root) as usize, Rc::strong_count(root))),
            Value::Heap(root) => Some(root.shadow_refcount()),
            _ => None,
        }
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
    fn interpret(&mut self) -> i32 {
        let mut pc = self.resume;
        #[cfg(all(not(target_os = "espidf"), feature = "ownership-audit"))]
        let mut pending: Option<(usize, usize, usize, usize, usize)> = None;
        // Use the same arithmetic window when finding and following a copy.
        // This observer remains independent of either compiler proof.
        #[cfg(all(not(target_os = "espidf"), feature = "ownership-audit"))]
        let preserves_loan = |op: &Instruction, temp: usize, owner: usize| {
            op.opcode == 60 && op.b != temp && op.b != owner && match (op.c >> 8) & 255 {
                1..=3 | 7..=9 => op.c >> 16 != temp && op.c >> 16 != owner,
                // A unary instruction has no second input. Slot zero can
                // itself be the retained owner.
                6 | 15 => op.c >> 16 == 0,
                _ => false,
            }
        };
        loop {
            if self.tick(self.function_id, pc) != OK {
                return TRAP;
            }
            #[cfg(not(target_os = "espidf"))]
            self.release_interpreted(pc);
            let Instruction { opcode, a, b, c } = self.functions[self.function_id].code[pc];
            // Follow actual interpreter executions independently of the
            // proposed loans. Observe every retained receiver before its
            // field read, after any release masks on the way into this PC.
            #[cfg(all(not(target_os = "espidf"), feature = "ownership-audit"))]
            let shadow_read = pending.and_then(|(start, temp, owner, key, shadow)| {
                if start < pc && pc - start < 10 && a != owner {
                    if opcode == 73 && b == temp && (1..=12).contains(&((c >> 16) & 255)) {
                        if a == temp { pending = None; }
                        let (current, present) = self.shadow_owner(owner)?;
                        assert_eq!(current, key, "D7 changed owner before read");
                        assert!(present > 1 && present <= shadow + 1, "D7 invalid retained count");
                        assert_eq!(self.shadow_owner(temp), Some((key, present)), "D7 missing copy");
                        return Some((start, temp, owner, key, present));
                    }
                    let arithmetic = preserves_loan(&self.functions[self.function_id].code[pc], temp, owner);
                    if a != temp && (opcode == 0 || opcode == 3 && b != temp && b != owner || arithmetic) {
                        return None;
                    }
                }
                pending = None;
                None
            });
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
                    // Keep normal publication for interpreter debug checks.
                    // The independently verified native path may skip it.
                    if self.prepare_call(b, a, c & !crate::CALL_DISCARD) != OK {
                        return TRAP;
                    }
                    let status = self.interpret();
                    self.finish_call(status)
                }
                0 => self.perform::<0>(a, b, c),
                1 => self.perform::<1>(a, b, c),
                2 => self.perform::<2>(a, b, c),
                // BOX changes the proof, but has MOVE's managed value semantics.
                3 | 69 => {
                    #[cfg(not(target_os = "espidf"))]
                    let c = self.functions[self.function_id].move_operand(pc);
                    #[cfg(all(not(target_os = "espidf"), feature = "ownership-audit"))]
                    let before = if opcode == 3 && c == 0 && a != b && self.registers[a].is_none()
                        && self.functions[self.function_id].code[pc + 1..].iter().take(9)
                            .take_while(|op| matches!(op.opcode, 0 | 3 | 73)
                                || preserves_loan(op, a, b))
                            .any(|op| op.opcode == 73 && op.b == a && op.a != b && (1..=12).contains(&((op.c >> 16) & 255)))
                    {
                        self.shadow_owner(b)
                    } else { None };
                    let status = self.perform::<3>(a, b, c);
                    #[cfg(all(not(target_os = "espidf"), feature = "ownership-audit"))]
                    if status == OK {
                        if let Some((key, shadow)) = before {
                            assert_eq!(self.shadow_owner(a), Some((key, shadow + 1)), "D7 retained copy");
                            assert_eq!(self.shadow_owner(b), Some((key, shadow + 1)), "D7 owner identity");
                            pending = Some((pc, a, b, key, shadow));
                        }
                    }
                    status
                }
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
                #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                72 => self.perform::<72>(a, b, c),
                73 => self.perform::<73>(a, b, c),
                74 => self.perform::<74>(a, b, c),
                81 => self.perform::<81>(a, b, c),
                82 => self.perform::<82>(a, b, c),
                83 => self.perform::<83>(a, b, c),
                84 => self.perform::<84>(a, b, c),
                85 => self.perform::<85>(a, b, c),
                86 => self.perform::<86>(a, b, c),

                _ => self.trap(typed::panic::BAD_OPCODE),
            };
            #[cfg(all(not(target_os = "espidf"), feature = "ownership-audit"))]
            if let Some((start, temp, owner, key, present)) = shadow_read.filter(|_| status == OK) {
                let (current, count) = self.shadow_owner(owner).expect("D7 lost owner");
                assert_eq!(current, key, "D7 changed owner");
                let extra = usize::from(a != temp);
                assert!(count > extra && count <= present - 1 + extra, "D7 invalid read count");
                if extra != 0 { assert_eq!(self.shadow_owner(temp), Some((key, count))); }
                eprintln!("D7 shadow function={} pc={start} read={pc} present={present} loaned={} after={count}",
                    self.function_id, present - 1);
            }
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
        constants: package.constants(),
        states: &mut states,
        changed: &mut changed,
        budget,
        metrics: &mut metrics,
        live_strings: &mut live_strings,
        native,
        function_id: 0,
        registers: Registers::default(),
        retained_storage: None,
        suspended: Vec::new(),
        suspended_strings: 0,
        dependencies: Vec::new(),
        returned: None,
        error: None,
        invocation: aot::Invocation::new(0, 0, 0),
        resume: 0,
        turn_jobs: 0,
        repeat_admitted: false,
        base_depth: 0,
        compiled,
        completion: None,
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        generator: None,
    };
    machine.publish_invocation();
    let result = machine.invoke_values(callback, Vec::new());
    machine.native.values.finish_json_turn();
    result
}

#[cfg(test)]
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

#[cfg(test)]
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
    let dependencies = vec![0; states.len().div_ceil(64)];
    execute_bound(functions, entry, Inputs { arguments, dependencies, ..Inputs::default() },
        imports, constants, states, changed, budget, metrics, live_strings, native, assets, compiled)
}

// Common typed event values and live cell handles have no direct storage
// charge. Keep the generic clone and accounting path for other aliases.
fn immediate_callback_input(value: &Value) -> Option<Value> {
    Some(match value {
        Value::Number(n) => Value::Number(*n),
        Value::Bool(b) => Value::Bool(*b),
        Value::Primitive(k, bits) => Value::Primitive(*k, *bits),
        Value::Cell(cell) => Value::Cell(cell.clone()),
        _ => return None,
    })
}

// One lazily allocated spare per runtime, shared by external synchronous
// callbacks and binding refreshes. Never store a Value or a suspended frame
// between entries. An active machine owns its vectors exclusively.
#[cfg(all(target_os = "espidf", feature = "fixed-no-entry-scratch"))]
pub(super) type EntryScratch = ();
#[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-entry-scratch")))]
#[derive(Default)]
pub(super) struct EntryScratch(Option<Box<EntryBuffers>>);

#[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-entry-scratch")))]
#[derive(Default)]
struct EntryBuffers {
    slots: Vec<Option<Value>>,
    callers: Vec<SuspendedFrame>,
}

#[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-entry-scratch")))]
impl EntryBuffers {
    // An empty entry has no old values to drop. Install uncharged inputs
    // directly while filling the vacant slots. From the first charged
    // argument on, preserve the normal assignment and failure order.
    fn take_frame(
        &mut self, count: usize, compiled: bool, captures: &[Value], arguments: &[Value],
    ) -> (Registers, Vec<SuspendedFrame>, usize) {
        debug_assert!(self.slots.is_empty() && self.callers.is_empty());
        self.slots.reserve_exact(count);
        if compiled {
            for value in captures.iter().chain(arguments).take(count) {
                let input = match immediate_callback_input(value) {
                    Some(input) => input,
                    None if value.string_bytes() == 0 => value.clone(),
                    None => break,
                };
                self.slots.push(Some(input));
            }
        }
        let bound = self.slots.len();
        self.slots.resize_with(count, || None);
        (std::mem::take(&mut self.slots).into(), std::mem::take(&mut self.callers), bound)
    }
}

#[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-entry-scratch")))]
impl EntryScratch {
    const LIMIT: usize = 2048;

    fn eligible(f: &Function) -> bool {
        !f.is_async && !f.is_generator
            && f.registers <= Self::LIMIT / std::mem::size_of::<Option<Value>>()
    }

    fn save(&mut self, registers: Registers, callers: Vec<SuspendedFrame>) {
        debug_assert!(callers.is_empty());
        let slots = registers.into_empty();
        let bytes = slots.capacity() * std::mem::size_of::<Option<Value>>()
            + callers.capacity() * std::mem::size_of::<SuspendedFrame>();
        if bytes > Self::LIMIT || bytes == 0 {
            self.0 = None;
        } else {
            **self.0.get_or_insert_with(Default::default) = EntryBuffers { slots, callers };
        }
    }
}

// Keep the closure owner alive while copying directly into the callee.
// Captures precede the user arguments, just like the compiler's arity table.
#[derive(Default)]
pub(super) struct Inputs<'a> {
    pub captures: &'a [Value],
    pub arguments: &'a [Value],
    pub dependencies: Vec<u64>,
    pub scratch: Option<&'a mut EntryScratch>,
}

pub(super) fn execute_bound(
    functions: &[Function],
    entry: usize,
    inputs: Inputs<'_>,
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
    let Inputs { captures, arguments, dependencies, scratch } = inputs;
    if captures.len() != functions[entry].captures
        || captures.len() + arguments.len() != functions[entry].arity
    {
        return Err(ExecutionFailure {
            error: "application callback argument count mismatch".into(),
            function: functions[entry].name.to_string(),
            pc: 0,
        });
    }
    let count = functions[entry].registers;
    #[cfg(all(target_os = "espidf", feature = "fixed-no-entry-scratch"))]
    let (registers, suspended, bound) = {
        let _ = scratch;
        (vec![None; count].into(), Vec::new(), 0)
    };
    #[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-entry-scratch")))]
    let mut scratch = scratch.filter(|_| EntryScratch::eligible(&functions[entry]));
    #[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-entry-scratch")))]
    let (registers, suspended, bound) =
        if let Some(owner) = scratch.as_deref_mut() {
            // Use the same input transfer on the first eligible event. A
            // suspended or oversized entry never borrows this owner's buffers.
            owner.0.get_or_insert_with(Default::default)
                .take_frame(count, compiled.is_some(), captures, arguments)
        } else {
            (vec![None; count].into(), Vec::new(), 0)
        };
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
        registers,
        retained_storage: None,
        suspended,
        suspended_strings: 0,
        dependencies,
        returned: None,
        error: None,
        invocation: aot::Invocation::new(entry, 0, 0),
        resume: 0,
        turn_jobs: 0,
        repeat_admitted: false,
        base_depth: 0,
        compiled,
        completion: None,
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        generator: None,
    };
    machine.publish_invocation();
    if bound < functions[entry].arity {
        for (register, value) in captures.iter().chain(arguments).enumerate().skip(bound) {
            if let Err(error) = machine.assign(register, value.clone()) {
                return Err(ExecutionFailure {
                    error: error.into(),
                    function: functions[entry].name.to_string(),
                    pc: 0,
                });
            }
        }
    }
    if functions[entry].is_async {
        match machine.native.asynchronous.promise() {
            Ok(promise) => machine.completion = Some(promise),
            Err(error) => {
                return Err(ExecutionFailure {
                    error: error.into(),
                    function: functions[entry].name.to_string(),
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
    machine.native.values.finish_json_turn();
    if status == SUSPENDED && machine.error.is_none() {
        return Ok((
            Value::Null,
            machine.dependencies,
            machine.invocation.position.pc as usize,
        ));
    }
    if let Some(promise) = &machine.completion {
        if status == THROWN {
            if let Some(ExecutionError::Thrown(value)) = machine.error.take() {
                async_state::settle(promise, value, true);
                return Ok((
                    Value::Null,
                    machine.dependencies,
                    machine.invocation.position.pc as usize,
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
            #[cfg(any(not(target_os = "espidf"), not(feature = "fixed-no-entry-scratch")))]
            if let Some(scratch) = scratch {
                scratch.save(machine.registers, machine.suspended);
            }
            return Ok((value, machine.dependencies, machine.invocation.position.pc as usize));
        }
    }
    Err(ExecutionFailure {
        error: machine
            .error
            .take()
            .unwrap_or_else(|| ExecutionError::Trap(typed::panic::BAD_COMPLETION.into())),
        function: functions[machine.failure_function()].name.to_string(),
        pc: machine.failure_pc(),
    })
}
#[cfg(any(not(target_os = "espidf"), feature = "generators"))]
include!("generator_execution.rs");
include!("async_execution.rs");
#[cfg(any(not(target_os = "espidf"), feature = "native-callbacks"))]
#[path = "native_callback.rs"]
mod native_callback;
include!("closure_calls.rs");
include!("property_execution.rs");
include!("promise_execution.rs");
#[cfg(test)]
#[path = "entry_scratch_tests.rs"]
mod entry_scratch_tests;
#[cfg(test)]
#[path = "aot_property_tests.rs"]
mod aot_property_tests;
#[cfg(test)]
#[path = "aot_scalar_tests.rs"]
mod aot_scalar_tests;
#[cfg(test)]
#[path = "aot_refs_tests.rs"]
mod aot_refs_tests;
#[cfg(test)]
#[path = "closure_calls_tests.rs"]
mod closure_calls_tests;
#[cfg(test)]
#[path = "aot_reuse_tests.rs"]
mod aot_reuse_tests;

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
        with_constants(native, imports, &[], test)
    }

    fn with_constants(
        native: &mut NativeState,
        imports: &[native::Import],
        constants: &[Value],
        test: impl FnOnce(&mut Machine<'_>),
    ) {
        let functions = [function(vec![instruction(16, 0, 0, 0)], 16)];
        with_function(native, imports, constants, &functions, test)
    }

    pub(super) fn with_function(
        native: &mut NativeState,
        imports: &[native::Import],
        constants: &[Value],
        functions: &[Function],
        test: impl FnOnce(&mut Machine<'_>),
    ) {
        let assets = Assets::default();
        let mut metrics = Metrics::default();
        let mut live_strings = 0;
        let mut machine = Machine {
            assets: &assets,
            functions,
            imports,
            constants,
            states: &mut [],
            changed: &mut [],
            budget: 0,
            metrics: &mut metrics,
            live_strings: &mut live_strings,
            native,
            function_id: 0,
            registers: vec![None; 16].into(),
            retained_storage: None,
            suspended: Vec::new(),
            suspended_strings: 0,
            dependencies: Vec::new(),
            returned: None,
            error: None,
            invocation: aot::Invocation::new(0, 0, 0),
            resume: 0,
            turn_jobs: 0,
            repeat_admitted: false,
            base_depth: 0,
            compiled: None,
            completion: None,
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            generator: None,
        };
        machine.publish_invocation();
        test(&mut machine);
    }

    #[test]
    fn machine_numeric_window_delivers_exact_tags_and_keeps_legacy_results_separate() {
        let mut native = NativeState::default();
        for machine in [false, true] {
            let mut f = function(vec![instruction(16, 0, 0, 0)], 16);
            f.machine_numbers = machine;
            with_function(&mut native, &[], &[], &[f], |m| {
                m.assign(0, Value::String("a😀".into())).unwrap();
                m.operation::<84>(1, 0, 0).unwrap();
                m.value_operation(2, 64, 1 << 16).unwrap();
                let len = if machine {
                    Value::primitive(primitives::Primitive::new(6, 3).unwrap())
                } else {
                    Value::Number(3.0)
                };
                assert_eq!(m.registers[1], Some(len.clone()));
                assert_eq!(m.registers[2], Some(len));
                m.assign(3, Value::Number(-1.5)).unwrap();
                if machine {
                    m.operation::<60>(4, 3, 1 | (16 << 8)).unwrap();
                    assert_eq!(m.registers[4], Some(Value::primitive(primitives::Primitive::new(1, 255).unwrap())));
                    m.operation::<60>(5, 3, 1 | (19 << 8)).unwrap();
                    assert_eq!(m.registers[5], Some(Value::Bool(false)));
                    assert!(m.operation::<60>(6, 3, 1).is_err());
                    assert!(m.registers[6].is_none());
                } else {
                    assert!(m.operation::<60>(4, 3, 1 | (16 << 8)).is_err());
                }
            });
        }
    }

    #[test]
    fn constant_lists_match_their_ordinary_construction() {
        // PCs: 1 constructor, 2 value, 3 push, 4 poll, 5 value, 6 push,
        // 7 value, 8 push, 9 value, 10 poll, 11 push.
        const POLLS: [u32; 2] = [4, 10];
        let run = |kind: u8, words: *const u8, raw: [u64; 4], used: usize, lists: usize, ordinary: bool| {
            let mut native = NativeState::default();
            let code = (0..16).map(|_| instruction(16, 0, 0, 0)).collect();
            let mut result = None;
            with_function(&mut native, &[], &[], &[function(code, 16)], |m| {
                let zero = Value::Primitive(kind, primitives::Bits(0));
                let kept: Vec<_> = (0..lists)
                    .map(|_| m.native.values.operation(219, &[&zero], 0).unwrap()).collect();
                m.native.values.gc_requested.set(false);
                *m.live_strings = used;
                m.set_failure(0, 1);
                let status = if ordinary {
                    m.assign(5, zero).unwrap();
                    let mut status = m.perform::<55>(3, 219, 1 << 16 | 5);
                    let mut charged = 1;
                    for (word, push) in raw.into_iter().zip([3, 6, 8, 11]) {
                        if status != OK { break; }
                        m.assign(5, Value::Primitive(kind, primitives::Bits(word))).unwrap();
                        m.set_failure(0, push);
                        status = m.perform::<84>(6, 3, 1 << 16 | 6);
                        charged = push as u32;
                    }
                    m.account(charged);
                    status
                } else {
                    let table = aot::ListTable {
                        words, polls: POLLS.as_ptr(), length: 4, poll_count: 2, pc: 1, kind: kind.into(),
                    };
                    // SAFETY: words holds four lanes of the kind for this call.
                    let status = unsafe { m.list_table(&table, 3, 5, 6) };
                    if status == OK { m.account(11); }
                    status
                };
                let list = match &m.registers[3] {
                    Some(Value::PrimitiveList(list)) => Some((0..list.len()).map(|i| format!("{:?}", list.get(i).unwrap())).collect::<Vec<_>>()),
                    None => None,
                    other => panic!("expected a list, found {other:?}"),
                };
                let window = match &m.registers[3] {
                    Some(Value::PrimitiveList(list)) => list.read_window(kind.into()).map(|(pointer, _)| pointer),
                    _ => None,
                };
                let position = (status != OK).then(|| m.invocation.position.pc);
                let requested = m.native.values.gc_requested.get();
                let (slots, bytes) = (m.native.values.container_slots(), m.native.values.storage_bytes());
                m.registers[3] = None;
                let released = (m.native.values.container_slots(), m.native.values.storage_bytes());
                drop(kept);
                result = Some(((status, format!("{:?}", m.error), position, m.metrics.instructions, requested,
                    list, slots, bytes, released), window == Some(words)));
            });
            result.unwrap()
        };
        let words = [1u32, 0x8000_0000, 7, u32::MAX];
        let bytes = [1u8, 128, 7, 255];
        let wide = [1u64, 1 << 63, 7, u64::MAX];
        let cases: [(u8, *const u8, [u64; 4]); 4] = [
            (6, words.as_ptr().cast(), words.map(u64::from)),
            (9, words.as_ptr().cast(), words.map(u64::from)),
            (2, bytes.as_ptr(), bytes.map(u64::from)),
            (8, wide.as_ptr().cast(), wide),
        ];
        let (limit, list) = (MAX_STRING_STORAGE_BYTES, typed::list::cost(4));
        for (kind, pointer, raw) in cases {
            let mut borrowed = 0;
            // Far from a limit, around the collection threshold, and with
            // room for only a part of the list.
            for used in [0, limit * 3 / 4 - list - 1, limit * 3 / 4 - list, limit * 3 / 4, limit - list,
                limit - list + 1, limit - list + 9, limit - list + 32, limit] {
                let (table, flash) = run(kind, pointer, raw, used, 0, false);
                assert_eq!(table, run(kind, pointer, raw, used, 0, true).0, "kind {kind}, {used} bytes used");
                borrowed += usize::from(flash);
            }
            assert_eq!(borrowed, 2);
        }
        let (kind, pointer, raw) = cases[0];
        for lists in gc::CONTAINER_PRESSURE - 3..=gc::CONTAINER_PRESSURE + 1 {
            assert_eq!(run(kind, pointer, raw, 0, lists, false).0, run(kind, pointer, raw, 0, lists, true).0, "{lists} lists");
        }
    }

    #[test]
    fn primitive_list_constructor_matches_checked_windows() {
        for (length, success) in [(None, true), (Some(0), true), (Some(5), true), (Some(-1), false), (Some(65537), false)] {
            for exemplar in [0u64, 1] {
                for destination in [0, 1, 2] {
                    let run = |direct: bool, free: usize| {
                        let mut native = NativeState::default();
                        let mut f = function(vec![instruction(16, 0, 0, 0)], 16);
                        f.machine_numbers = true;
                        let mut result = None;
                        with_function(&mut native, &[], &[], &[f], |m| {
                            *m.live_strings = MAX_STRING_STORAGE_BYTES - free;
                            m.assign(0, Value::from(exemplar)).unwrap();
                            if let Some(n) = length { m.assign(1, Value::from(n)).unwrap(); }
                            let extra = usize::from(length.is_some());
                            let status = if direct {
                                m.primitive_list_new(destination, 0, extra)
                            } else {
                                match m.value_operation(destination, 219, (1 + extra) << 16) {
                                    Ok(()) => OK,
                                    Err(error) => m.trap(error),
                                }
                            };
                            let cost = typed::list::cost(length.unwrap_or(0).max(0) as usize);
                            assert_eq!(status == OK, success && exemplar == 0 && free >= cost);
                            result = Some((status, format!("{:?}", m.error), m.native.retained_storage_bytes()));
                            if status == OK {
                                assert!(matches!(&m.registers[destination], Some(Value::PrimitiveList(list))
                                    if list.len() == length.unwrap_or(0) as usize && list.read_window(7).is_some()));
                                let alias = m.registers[destination].clone().unwrap();
                                m.assign(destination, Value::Undefined).unwrap();
                                assert_eq!(m.native.retained_storage_bytes(), cost);
                                drop(alias);
                            } else {
                                assert!(!matches!(&m.registers[destination], Some(Value::PrimitiveList(_))));
                            }
                            assert_eq!(m.native.retained_storage_bytes(), 0);
                        });
                        result.unwrap()
                    };
                    let bytes = typed::list::cost(length.unwrap_or(0).max(0) as usize);
                    for free in [bytes - 1, bytes, MAX_STRING_STORAGE_BYTES] {
                        assert_eq!(run(true, free), run(false, free));
                    }
                }
            }
        }
    }

    #[test]
    fn machine_list_fast_paths_preserve_exact_values_and_empty_pop() {
        let mut native = NativeState::default();
        let mut f = function(vec![instruction(16, 0, 0, 0)], 16);
        f.machine_numbers = true;
        with_function(&mut native, &[], &[], &[f], |m| {
            m.assign(0, Value::from(2i32)).unwrap();
            m.value_operation(1, 212, 1 << 16).unwrap();
            assert!(matches!(&m.registers[1], Some(Value::List(list)) if list.len() == 2));
            m.assign(0, Value::from(-1i32)).unwrap();
            assert!(m.value_operation(2, 212, 1 << 16).is_err());
            assert!(m.registers[2].is_none());
            m.assign(0, Value::from(0u64)).unwrap();
            m.value_operation(2, 219, 1 << 16).unwrap();
            let wide = (1u64 << 53) + 1;
            m.assign(3, Value::from(wide)).unwrap();
            m.value_operation(4, 6, (2 << 16) | 2).unwrap();
            assert!(matches!(&m.registers[4], Some(Value::Primitive(6, bits)) if bits.0 == 1));
            m.assign(3, Value::from(1i32)).unwrap();
            assert!(m.value_operation(4, 6, (2 << 16) | 2).is_err());
            m.value_operation(5, 7, (1 << 16) | 2).unwrap();
            assert!(matches!(&m.registers[5], Some(Value::Primitive(7, bits)) if bits.0 == wide));
            m.value_operation(5, 7, (1 << 16) | 2).unwrap();
            assert!(matches!(&m.registers[5], Some(Value::Undefined)));
        });
    }

    // A receiver copy keeps the previous result alive past the next parse.
    // Its replacement then retires the record, unless something still holds it.
    #[cfg(feature = "reuse-json-block")]
    #[test]
    fn receiver_copies_retire_the_previous_json_result() {
        let mut native = NativeState::default();
        with_accounting_machine(&mut native, &[], |m| {
            let mut retired = None;
            let mut kept = Vec::new();
            for i in 0..12 {
                m.assign(0, Value::String(format!(r#"{{"id":{i},"name":"n{i}"}}"#).into())).unwrap();
                assert_eq!(m.json_native::<129>(1, 0, 0), OK);
                m.operation::<3>(2, 1, aot::MOVE_OWNED).unwrap();
                let Some(Value::Object(new)) = m.registers[2].clone() else { panic!() };
                let old = m.registers[3].clone();
                let address = match &old { Some(Value::Object(old)) => Some(Rc::as_ptr(old)), _ => None };
                // Every third result escapes and must keep its own contents.
                let escapes = i % 3 == 0;
                if escapes { kept.push((i - 1, old.clone())); }
                drop(old);
                if let Some(expected) = retired.take() { assert_eq!(Rc::as_ptr(&new), expected); }
                drop(new);
                m.operation::<3>(3, 2, 0).unwrap();
                m.operation::<3>(3, 3, 0).unwrap();
                m.operation::<3>(3, 2, 0).unwrap();
                assert_eq!(m.native.values.json_spare_ready(), !escapes);
                if !escapes { retired = address; }
                let text = m.native.values.operation(128, &[m.registers[3].as_ref().unwrap()], 0).unwrap();
                assert_eq!(text, Value::String(format!(r#"{{"id":{i},"name":"n{i}"}}"#).into()));
            }
            for (i, value) in kept.into_iter().skip(1) {
                let text = m.native.values.operation(128, &[value.as_ref().unwrap()], 0).unwrap();
                assert_eq!(text, Value::String(format!(r#"{{"id":{i},"name":"n{i}"}}"#).into()));
            }
        });
    }

    // The merged store against the parse and MOVE it replaces, with every
    // observable result and the position and count of a failure.
    #[test]
    fn merged_json_moves_match_the_two_instructions_they_replace() {
        let run = |merged: bool, input: &str, stale: &Value, old: &Value, free: Option<usize>| {
            let mut native = NativeState::default();
            let mut seen = None;
            with_accounting_machine(&mut native, &[], |m| {
                m.assign(0, Value::String(input.into())).unwrap();
                m.assign(1, stale.clone()).unwrap();
                m.assign(2, old.clone()).unwrap();
                m.invocation.position.pc = 7;
                if let Some(free) = free {
                    *m.live_strings = MAX_STRING_STORAGE_BYTES - m.invocation.register_strings - free;
                }
                let before = m.metrics.instructions;
                let status = if merged {
                    m.json_native::<129>(aot::JSON_MOVES | 1 << 16 | 2, 0, 0)
                } else {
                    let status = m.json_native::<129>(1, 0, 0);
                    if status == OK {
                        // The emitter stores the position, then counts.
                        m.invocation.position.pc = 8;
                        let status = m.perform::<3>(2, 1, aot::MOVE_OWNED);
                        if status != OK { m.account(1); }
                        status
                    } else { status }
                };
                let pc = if status == OK { 0 } else { m.invocation.position.pc };
                let error = m.error.take().map(|error| format!("{error:?}"));
                let value = m.registers[2].clone().unwrap();
                let text = match &value {
                    Value::Object(_) | Value::Array(_) => m.native.values.operation(128, &[&value], 0).unwrap(),
                    other => other.clone(),
                };
                seen = Some((status, pc, error, text, m.registers[1].is_none(), m.invocation.register_strings,
                    m.metrics.instructions - before, m.native.values.storage_bytes()));
            });
            seen.unwrap()
        };
        let text = |n: usize| Value::String("t".repeat(n).into());
        let long = format!("\"{}\"", "s".repeat(300));
        let mut failed_move = false;
        for input in [r#"{"a":1,"b":"two"}"#, "[1,2]", "true", "null", "7", r#""""#, r#""ab""#, &long, "{", ""] {
            for stale in [Value::Undefined, text(3), text(400)] {
                for old in [Value::Undefined, text(2), text(500)] {
                    for free in [None, Some(100_000), Some(700), Some(350), Some(299), Some(100), Some(0)] {
                        let expected = run(false, input, &stale, &old, free);
                        assert_eq!(run(true, input, &stale, &old, free), expected, "{input} {stale:?} {old:?} {free:?}");
                        failed_move |= expected.0 == TRAP && expected.1 == 8;
                    }
                }
            }
        }
        // A text root is counted twice until its MOVE ends.
        assert!(failed_move);
    }

    #[test]
    fn linked_parse_entry_matches_the_checked_decoder_in_every_state() {
        use crate::aot::{FixedJsonAction as Action, FixedJsonNode as N, FixedJsonSchema as S};
        use crate::typed::decode::Schema;
        static WIRE: &[u8] = &[
            1,0,4,0, 3,4,1,1, 15,3,0,
            1,0,b'a',0,0,131, 1,0,b'b',1,1,4, 1,0,b'c',2,2,133,
        ];
        static NODES: &[N] = &[
            N::Text, N::Primitive(1), N::Bool,
            N::Object { fields: &[
                S::field("a",0,0,128,Action::Text),
                S::field("b",1,1,0,Action::Primitive),
                S::field("c",2,2,128,Action::Bool),
            ], direct: Some((3,0,1,false)), layout: None },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 3, NODES).optional(Some(3), |reader| {
            reader.field::<13, 1, true, true>()?;
            reader.field::<1, 1, true, false>()?;
            reader.field::<12, 1, true, true>()?;
            Some(())
        });
        // Everything a later instruction or the host can observe. The
        // destination first holds a value that a failure must leave alone.
        let run = |schema: Schema, input: &Value, live: Option<usize>| {
            let mut native = NativeState::default();
            let mut seen = None;
            with_accounting_machine(&mut native, &[], |m| {
                m.assign(0, input.clone()).unwrap();
                m.assign(1, Value::JsonSchema(Rc::new(schema))).unwrap();
                m.assign(2, Value::String("previous".into())).unwrap();
                if let Some(free) = live {
                    *m.live_strings = MAX_STRING_STORAGE_BYTES - m.invocation.register_strings - free;
                }
                let status = m.json_schema(2, 209, 0, 1);
                let error = m.error.take().map(|error| format!("{error:?}"));
                let value = m.registers[2].clone().unwrap();
                let text = match &value {
                    Value::Object(_) => m.native.values.operation(128, &[&value], 0).unwrap(),
                    other => other.clone(),
                };
                let direct = m.linked_json(0, 1, &mut true).is_some();
                seen = Some((
                    (status, error, text, m.invocation.register_strings, m.native.values.storage_bytes()),
                    direct,
                ));
            });
            seen.unwrap()
        };
        let text = |text: &str| Value::String(text.into());
        let long = format!(r#"{{"a":"{}","b":1}}"#, "s".repeat(4000));
        // Free quota: ample, above and below the admission limit, too small
        // for the record, and none at all.
        for live in [None, Some(MAX_STRING_STORAGE_BYTES / 2), Some(100_000), Some(2_000), Some(40), Some(0)] {
            for (input, linked) in [
                (text(r#"{"a":"aa","b":1,"c":true}"#), true),
                (text(r#" { "b" : 2 } "#), true),
                (text(&long), true),
                (text(r#"{"c":false,"b":2}"#), false),
                (text(r#"{"\u0062":2}"#), false),
                (text(r#"{"b":256}"#), false),
                (text(r#"{"b":1,"b":2}"#), false),
                (text(r#"{"a":"s"}"#), false),
                (text(""), false),
                (Value::Number(1.), false),
            ] {
                let (expected, unlinked) = run(Schema::parse(WIRE).unwrap(), &input, live);
                let (actual, direct) = run(PLAN.instantiate(), &input, live);
                assert_eq!(actual, expected, "{input:?} {live:?}");
                assert!(!unlinked);
                assert_eq!(direct, linked && live.is_none_or(|free| free > MAX_STRING_STORAGE_BYTES / 4 + 100_000),
                    "{input:?} {live:?}");
            }
        }
    }

    #[test]
    fn native_string_add_checks_live_quota_before_publishing_and_refreshes_the_bound() {
        let mut native = NativeState::default();
        with_accounting_machine(&mut native, &[], |m| {
            m.assign(1, Value::String("example".into())).unwrap();
            m.assign(2, Value::Number(-23.0)).unwrap();
            let retained = m.native.retained_storage_bytes();
            *m.live_strings = MAX_STRING_STORAGE_BYTES - retained - 10;
            m.retained_storage = Some(retained + 100);
            m.operation::<4>(1, 1, 2).unwrap();
            assert_eq!(m.invocation.register_strings, 10);
            assert_eq!(m.registers[1], Some(Value::String("example-23".into())));
            assert_eq!(m.operation::<4>(1, 1, 2).unwrap_err(), "live string storage exceeds 4 MiB");
            assert_eq!(m.invocation.register_strings, 10);
            assert_eq!(m.registers[1], Some(Value::String("example-23".into())));
            m.assign(2, Value::Symbol(1)).unwrap();
            assert_eq!(m.operation::<4>(1, 1, 2).unwrap_err(),
                "cannot implicitly convert a Symbol for arithmetic");
            assert_eq!(m.invocation.register_strings, 10);
            assert_eq!(m.registers[1], Some(Value::String("example-23".into())));
        });
    }

    #[test]
    fn borrowed_argument_escapes_keep_aliases_and_restore_after_traps() {
        let mut child = function(vec![instruction(16, 1, 0, 0)], 3);
        child.arity = 2;
        let functions = [function(vec![instruction(16, 0, 0, 0)], 16), child];
        for first in [1, 14] {
            for hint in [aot::MOVE_LAST_LEAF, aot::MOVE_LAST_STRING] {
                let mut native = NativeState::default();
                with_function(&mut native, &[], &[], &functions, |m| {
                    let root = crate::variable::CellRef::new(Value::Number(1.));
                    let held = Value::String("held".into());
                    m.assign(first, Value::Cell(root.clone())).unwrap();
                    m.assign(first + 1, held.clone()).unwrap();
                    let window = aot::BORROW_SUFFIX | (2 << 16) | first;
                    m.push_frame(1, 0, window).unwrap();
                    assert_eq!(crate::variable::CellRef::strong_count(&root), 2);
                    assert_eq!(m.perform::<3>(2, 1, hint), OK);
                    assert_eq!(m.registers[1].as_ref(), Some(&held));
                    assert_eq!(m.invocation.register_strings, 8);
                    assert_eq!(m.return_value(0), OK);
                    assert_eq!(m.finish_call(OK), OK);
                    assert_eq!(crate::variable::CellRef::strong_count(&root), 3);
                    assert_eq!(m.registers[first + 1].as_ref(), Some(&held));
                    m.push_frame(1, first, window).unwrap();
                    assert_eq!(m.return_value(1), OK);
                    assert_eq!(m.finish_call(OK), OK);
                    assert_eq!(crate::variable::CellRef::strong_count(&root), 2);
                    assert_eq!(m.registers[first].as_ref(), Some(&held));
                    assert_eq!((m.invocation.register_strings, m.suspended_strings), (8, 0));
                    *m.live_strings = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes() - 16;
                    m.push_frame(1, first, window).unwrap();
                    assert_eq!(m.perform::<3>(2, 1, hint), TRAP);
                    assert_eq!(m.finish_call(TRAP), TRAP);
                    assert_eq!(m.registers[first + 1].as_ref(), Some(&held));
                    assert_eq!((m.invocation.register_strings, m.suspended_strings), (8, 0));
                });
            }
        }
    }

    #[test]
    fn borrowed_projection_preserves_argument_budget_depth_and_caller_position() {
        let mut child = function(vec![instruction(16, 1, 0, 0)], 2);
        child.arity = 2;
        let functions = [function(vec![instruction(16, 0, 0, 0)], 16), child];
        for (room, depth, expected) in [(16, 0, OK), (15, 0, TRAP), (16, MAX_CALL_DEPTH - 1, TRAP)] {
            let mut native = NativeState::default();
            with_function(&mut native, &[], &[], &functions, |m| {
                m.assign(1, Value::String("left".into())).unwrap();
                m.assign(2, Value::String("held".into())).unwrap();
                m.base_depth = depth;
                *m.live_strings = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes() - room;
                m.set_failure(0, 3);
                assert_eq!(m.forward_ref(1, 1, (2 << 16) | 1, 1), expected);
                assert_eq!(m.failure_function(), 0);
                assert_eq!(m.failure_pc(), if expected == OK { 0 } else { 3 });
                assert_eq!(m.metrics.instructions, u64::from(expected == OK));
                let result = if expected == OK { "held" } else { "left" };
                assert_eq!(m.registers[1], Some(Value::String(result.into())));
                assert_eq!(m.registers[2], Some(Value::String("held".into())));
                assert_eq!((m.invocation.register_strings, m.suspended_strings), (8, 0));
                assert!(m.suspended.is_empty());
            });
        }
    }

    #[test]
    fn verified_argument_storage_preserves_borrowed_values_and_live_quota() {
        let mut child = function(vec![instruction(16, 1, 0, 0)], 3);
        child.arity = 3;
        let functions = [function(vec![instruction(16, 0, 0, 0)], 4), child];
        let mut native = NativeState::default();
        with_function(&mut native, &[], &[], &functions, |m| {
            let root = Value::String("held".into());
            m.assign(1, Value::Number(123.)).unwrap();
            m.assign(2, root.clone()).unwrap();
            m.assign(3, Value::Bool(true)).unwrap();
            let raw = (3 << 16) | 1;
            let hint = raw | aot::CALL_STORAGE_PROOF | (2 << aot::CALL_STORAGE_SHIFT);
            assert_eq!(m.checked_arguments(1, 0, hint).unwrap(), (1..4, 4));
            assert!(m.checked_arguments(1, 0, hint | (8 << aot::CALL_STORAGE_SHIFT)).is_err());
            let room = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes();
            *m.live_strings = room - 7;
            assert_eq!(m.checked_arguments(1, 0, hint).unwrap_err(), m.checked_arguments(1, 0, raw).unwrap_err());
            *m.live_strings = room - 8;
            m.push_frame(1, 0, hint | aot::BORROW_SUFFIX).unwrap();
            assert_eq!(m.invocation.register_strings, 4);
            assert_eq!(m.registers[0], Some(Value::Number(123.)));
            assert_eq!(m.registers[2], Some(Value::Bool(true)));
            assert_eq!(m.return_value(1), OK);
            assert_eq!(m.finish_call(OK), OK);
            assert_eq!(m.registers[0], Some(root.clone()));
            assert_eq!(m.registers[2], Some(root));
            assert_eq!(m.invocation.register_strings, 8);
        });
    }

    #[test]
    fn direct_reads_borrow_at_the_depth_limit_and_charge_only_one_entry() {
        let functions = [
            function(vec![instruction(16, 0, 0, 0)], 4),
            function(vec![instruction(16, 0, 0, 0); 4], 4),
        ];
        let mut native = NativeState::default();
        with_function(&mut native, &[], &[], &functions, |m| {
            m.assign(1, Value::String("held".into())).unwrap();
            m.assign(2, Value::Bool(true)).unwrap();
            let direct = aot::DIRECT_READ_PC;
            let window = (2 << 16) | 1;
            let copied = window | (1 << aot::FORWARD_PREFIX_SHIFT);
            let room = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes();
            m.set_failure(0, 3);
            m.base_depth = MAX_CALL_DEPTH - 1;
            assert_eq!(m.try_length_call(1, 0, window, 1, direct, 0, 0, 1), aot::SCALAR_DECLINED);
            m.base_depth -= 1;
            assert_eq!(m.try_length_call(1, 0, window, 0, direct, 0, 0, 1), aot::SCALAR_DECLINED);
            assert_eq!(m.try_length_call(1, 0, window, 1, direct, 0, 0, 2), aot::SCALAR_DECLINED);
            assert_eq!(m.try_length_call(1, 0, copied, 1, direct, 0, 0, 1), aot::SCALAR_DECLINED);
            *m.live_strings = room - 8;
            assert_eq!(m.try_length_call(1, 0, copied, 1, direct, 0, 2, 3), aot::SCALAR_DECLINED);
            assert_eq!(m.metrics.instructions, 0);
            assert_eq!((m.failure_function(), m.failure_pc()), (0, 3));
            assert!(m.registers[0].is_none());
            assert_eq!(m.try_length_call(1, 0, window, 1, direct, 0, 0, 1), OK);
            assert_eq!(m.metrics.instructions, 2);
            assert_eq!(m.registers[0], Some(Value::Number(4.)));
            *m.live_strings = room - 12;
            assert_eq!(m.try_length_call(1, 1, copied, 1, direct, 0, 2, 3), OK);
            assert_eq!(m.metrics.instructions, 6);
            assert_eq!(m.registers[1], Some(Value::Number(4.)));
            assert_eq!(m.invocation.register_strings, 0);
            assert!(m.suspended.is_empty());
            assert_eq!(m.try_length_call(1, 0, window, 1, direct, 1, 2, 2), TRAP);
            assert_eq!(m.metrics.instructions, 8);
            assert_eq!((m.failure_function(), m.failure_pc()), (1, 2));
            assert_eq!(m.registers[0], Some(Value::Number(4.)));
        });
    }

    #[test]
    fn projected_length_preflights_both_frames_and_charges_the_read_before_return() {
        let functions = [
            function(vec![instruction(16, 0, 0, 0)], 4),
            function(vec![instruction(16, 0, 0, 0); 8], 4),
            function(vec![instruction(16, 0, 0, 0)], 1),
        ];
        let mut native = NativeState::default();
        with_function(&mut native, &[], &[], &functions, |m| {
            m.assign(1, Value::String("held".into())).unwrap();
            m.assign(2, Value::Bool(true)).unwrap();
            let window = (4 << aot::FORWARD_PREFIX_SHIFT) | (2 << 16) | 1;
            let room = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes();
            m.set_failure(0, 3);
            *m.live_strings = room - 23;
            assert_eq!(m.try_length_call(1, 0, window, 2, 2, 0, 6, 8), aot::SCALAR_DECLINED);
            *m.live_strings = room - 24;
            m.base_depth = MAX_CALL_DEPTH - 2;
            assert_eq!(m.try_length_call(1, 0, window, 2, 2, 0, 6, 8), aot::SCALAR_DECLINED);
            m.base_depth -= 1;
            assert_eq!(m.try_length_call(1, 0, window, 2, 2, 2, 6, 8), aot::SCALAR_DECLINED);
            assert_eq!(m.metrics.instructions, 0);
            assert_eq!((m.failure_function(), m.failure_pc()), (0, 3));
            assert!(m.registers[0].is_none());
            assert_eq!(m.try_length_call(1, 0, window, 2, 2, 0, 6, 8), OK);
            assert_eq!(m.metrics.instructions, 9);
            assert_eq!(m.registers[0], Some(Value::Number(4.)));
            assert_eq!(m.invocation.register_strings, 4);
            assert_eq!(m.try_length_call(1, 0, window, 2, 2, 1, 6, 7), TRAP);
            assert_eq!(m.metrics.instructions, 16);
            assert_eq!((m.failure_function(), m.failure_pc()), (1, 6));
            assert_eq!(m.registers[0], Some(Value::Number(4.)));
            assert_eq!(m.registers[1], Some(Value::String("held".into())));
        });
    }

    #[test]
    fn projected_field_call_preflights_both_frames_and_publishes_only_on_success() {
        let functions = [
            function(vec![instruction(16, 0, 0, 0)], 4),
            function(vec![instruction(16, 0, 0, 0); 8], 4),
            function(vec![instruction(16, 0, 0, 0)], 1),
        ];
        let keys = [Value::String("unused".into()), Value::String("n".into())];
        let mut native = NativeState::default();
        with_function(&mut native, &[], &keys, &functions, |m| {
            let object = m.native.values.new_object(None, 0).unwrap();
            let Value::Object(ref cell) = object else { unreachable!() };
            let mut field = values::Property::data("n".into(),
                Value::primitive(primitives::Primitive::new(7, u64::MAX).unwrap()));
            field.writable = false;
            m.native.values.put(cell, field, 0).unwrap();
            m.assign(1, Value::String("held".into())).unwrap();
            m.assign(2, object).unwrap();
            m.assign(3, Value::Bool(true)).unwrap();
            let window = (4 << aot::FORWARD_PREFIX_SHIFT) | aot::CALL_STORAGE_PROOF
                | (3 << aot::CALL_STORAGE_SHIFT) | (3 << 16) | 1;
            let operand = (1 << 24) | (7 << 16) | 1;
            let read = |m: &mut Machine<'_>, dst, descriptor, out: *mut u64| {
                let ctx = (m as *mut Machine<'_>).cast::<Context>();
                // SAFETY: both frames select the same active physical
                // window. The optional output lives outside the arena.
                unsafe { aot::uvm_aot_try_field_call(ctx, 1, dst, window as u32, 2, 2, 1, 6, 8, descriptor, out) }
            };

            m.set_failure(0, 3);
            let mut bits = 17;
            m.budget = 10;
            assert_eq!(read(m, 0, operand, &mut bits), aot::SCALAR_DECLINED);
            m.budget = 0;
            *m.live_strings = MAX_STRING_STORAGE_BYTES - 16;
            assert_eq!(read(m, 0, operand, &mut bits), aot::SCALAR_DECLINED);
            *m.live_strings = 0;
            m.base_depth = MAX_CALL_DEPTH - 2;
            assert_eq!(read(m, 0, operand, &mut bits), aot::SCALAR_DECLINED);
            m.base_depth -= 1;
            assert_eq!(bits, 17);
            assert_eq!(m.metrics.instructions, 0);
            assert_eq!((m.failure_function(), m.failure_pc()), (0, 3));
            assert!(m.registers[0].is_none());

            assert_eq!(read(m, 0, operand, std::ptr::null_mut()), OK);
            assert_eq!(m.try_primitive(0, 7), Some(u64::MAX));
            assert_eq!(m.metrics.instructions, 9);
            assert_eq!((m.failure_function(), m.failure_pc()), (0, 7));
            assert_eq!(m.invocation.register_strings, 4);
            assert!(m.suspended.is_empty());

            // A wrong field kind fails at the wrapper's read. No
            // destination, result bits or RETURN charge may escape.
            assert_eq!(read(m, 3, 11 << 16 | 1, &mut bits), TRAP);
            assert_eq!(bits, 17);
            assert_eq!(m.registers[3], Some(Value::Bool(true)));
            assert_eq!(m.metrics.instructions, 17);
            assert_eq!((m.failure_function(), m.failure_pc()), (1, 6));
        });
    }

    #[test]
    fn projected_field_call_can_replace_its_receiver_and_preserve_signed_zero() {
        let functions = [
            function(vec![instruction(16, 0, 0, 0)], 2),
            function(vec![instruction(16, 0, 0, 0); 4], 2),
            function(vec![instruction(16, 0, 0, 0)], 1),
        ];
        let mut native = NativeState::default();
        with_function(&mut native, &[], &[Value::String("n".into())], &functions, |m| {
            let object = m.native.values.new_object(None, 0).unwrap();
            let Value::Object(ref cell) = object else { unreachable!() };
            m.native.values.put(cell, values::Property::data("n".into(), Value::Number(-0.0)), 0).unwrap();
            m.assign(0, object).unwrap();
            let window = (3 << aot::FORWARD_PREFIX_SHIFT) | (1 << 16);
            let ctx = (m as *mut Machine<'_>).cast::<Context>();
            let mut bits = 0;
            // SAFETY: one initialized root, with independent scalar storage.
            let status = unsafe {
                aot::uvm_aot_try_field_call(ctx, 1, 0, window, 2, 0, 0, 2, 4, 11 << 16, &mut bits)
            };
            assert_eq!(status, OK);
            assert_eq!(bits, (-0.0f64).to_bits());
            assert_eq!(m.get_number(0).unwrap().to_bits(), bits);
            assert_eq!(m.metrics.instructions, 5);
            assert_eq!((m.failure_function(), m.failure_pc()), (0, 3));
        });
    }

    #[test]
    fn projected_chain_reserves_all_copies_before_entry_and_never_lends_a_wide_frame() {
        let mut child = function(vec![instruction(16, 0, 0, 0)], 1);
        child.arity = 1;
        let functions = [function(vec![instruction(16, 0, 0, 0)], 4), child];
        let mut native = NativeState::default();
        with_function(&mut native, &[], &[], &functions, |m| {
            m.assign(0, Value::String("held".into())).unwrap();
            m.assign(1, Value::String("x".into())).unwrap();
            let roots = 2 << 16;
            assert!(m.checked_arguments(1, 1, roots).is_err());
            let sequence = roots | aot::FORWARD_CHAIN;
            let first = sequence | (4 << aot::FORWARD_PREFIX_SHIFT);
            m.set_failure(0, 3);
            let room = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes();
            // Five bytes already owned plus at most five logical copies.
            *m.live_strings = room - 29;
            assert_eq!(m.forward_ref(1, 1, first, 1), aot::SCALAR_DECLINED);
            assert_eq!(m.metrics.instructions, 0);
            assert_eq!((m.failure_function(), m.failure_pc()), (0, 3));
            *m.live_strings = room - 30;
            assert_eq!(m.forward_ref(1, 1, first, 1), OK);
            assert_eq!(m.forward_ref(1, 0, sequence, 0), OK);
            assert_eq!(m.metrics.instructions, 2);
            assert_eq!(m.invocation.register_strings, 5);
            assert_eq!(m.registers[0], Some(Value::String("held".into())));
            assert_eq!(m.registers[1], Some(Value::String("x".into())));
            assert_eq!(m.forward_ref(1, 0, sequence, 1), TRAP);
            assert_eq!(m.metrics.instructions, 2);
        });
    }

    #[test]
    fn projected_field_keeps_read_only_fallback_and_reports_failures_at_the_read() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[Value::String("n".into())], |m| {
            let object = m.native.values.new_object(None, 0).unwrap();
            let Value::Object(ref cell) = object else { unreachable!() };
            let mut field = values::Property::data("n".into(), Value::Number(-0.0));
            field.writable = false;
            cell.borrow_mut().properties = object_shapes::Properties::Dictionary(vec![field]);
            m.assign(0, object).unwrap();
            m.set_failure(0, 7);
            let ctx = (m as *mut Machine<'_>).cast::<Context>();
            // SAFETY: the borrowed pointer never leaves the immediate check.
            unsafe {
                assert!(aot::uvm_aot_try_scalar_field(ctx, 0, 11 << 16).is_null());
                assert!(m.error.is_none());
                assert_eq!(aot::uvm_aot_field_get(ctx, 1, 0, 11 << 16), OK);
                assert_eq!(m.get_number(1).unwrap().to_bits(), (-0.0f64).to_bits());
                assert!(aot::uvm_aot_try_scalar_field(ctx, 0, 12 << 16).is_null());
                assert_eq!(aot::uvm_aot_field_get(ctx, 1, 0, 12 << 16), TRAP);
            }
            assert_eq!((m.failure_function(), m.failure_pc()), (0, 7));
            assert_eq!(m.metrics.instructions, 0);
        });
    }

    #[test]
    fn virtual_prefix_declines_before_depth_or_copy_limits() {
        let mut child = function(vec![instruction(16, 0, 0, 0)], 2);
        child.arity = 2;
        let functions = [function(vec![instruction(16, 0, 0, 0)], 4), child];
        let mut native = NativeState::default();
        with_function(&mut native, &[], &[], &functions, |m| {
            m.assign(0, Value::String("full".into())).unwrap();
            m.assign(1, Value::String("!".into())).unwrap();
            let projected = (3 << aot::FORWARD_PREFIX_SHIFT) | (2 << 16);
            m.set_failure(0, 3);
            m.base_depth = MAX_CALL_DEPTH - 1;
            assert_eq!(m.forward_ref(1, 3, projected, 1), aot::SCALAR_DECLINED);
            m.base_depth = 0;
            let room = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes();
            *m.live_strings = room - 24;
            assert_eq!(m.forward_ref(1, 3, projected, 1), aot::SCALAR_DECLINED);
            assert_eq!((m.failure_function(), m.failure_pc()), (0, 3));
            assert_eq!(m.metrics.instructions, 0);
            assert_eq!(m.invocation.register_strings, 5);
            *m.live_strings = room - 25;
            assert_eq!(m.forward_ref(1, 3, projected, 1), OK);
            assert_eq!(m.invocation.register_strings, 6);
            assert_eq!(m.registers[3], Some(Value::String("!".into())));
            assert_eq!(m.registers[1], m.registers[3]);
        });
    }

    #[test]
    fn aliased_projection_checks_scratch_before_entry_and_preserves_position_on_decline() {
        let mut child = function(vec![instruction(16, 0, 0, 0); 33], 3);
        child.arity = 1;
        let functions = [function(vec![instruction(16, 0, 0, 0)], 4), child];
        let mut native = NativeState::default();
        with_function(&mut native, &[], &[], &functions, |m| {
            m.assign(0, Value::String("held".into())).unwrap();
            m.assign(1, Value::String("old".into())).unwrap();
            let hint = (2 << aot::FORWARD_PAGE_SHIFT) | (18 << aot::FORWARD_DEPTH_SHIFT)
                | (2 << aot::FORWARD_SCRATCH_SHIFT) | aot::FORWARD_TAKE;
            let room = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes();
            // Seven caller bytes, four parameter bytes, two four-byte temporaries.
            *m.live_strings = room - 18;
            m.set_failure(0, 4);
            assert_eq!(m.forward_ref(1, 1, 1 << 16, hint), aot::SCALAR_DECLINED);
            assert_eq!((m.failure_function(), m.failure_pc()), (0, 4));
            assert_eq!(m.metrics.instructions, 0);
            assert_eq!(m.invocation.register_strings, 7);
            assert_eq!(m.registers[0], Some(Value::String("held".into())));
            assert_eq!(m.registers[1], Some(Value::String("old".into())));
            *m.live_strings = room - 19;
            assert_eq!(m.forward_ref(1, 1, 1 << 16, hint), OK);
            assert_eq!(m.metrics.instructions, 19);
            assert_eq!(m.invocation.register_strings, 4);
            assert_eq!(m.failure_pc(), 32);
            assert!(m.registers[0].is_none());
            assert_eq!(m.registers[1], Some(Value::String("held".into())));
        });
    }

    #[test]
    fn selected_reference_returns_transfer_only_owned_dead_slots() {
        let mut child = function(vec![instruction(16, 1, 0, 0); 3], 3);
        child.arity = 2;
        let functions = [function(vec![instruction(16, 0, 0, 0)], 16), child];
        let mut native = NativeState::default();
        with_function(&mut native, &[], &[], &functions, |m| {
            let hint = aot::FORWARD_TAKE | (2 << aot::FORWARD_PC_SHIFT)
                | (1 << aot::FORWARD_DEPTH_SHIFT) | 1;
            m.assign(0, Value::String("old".into())).unwrap();
            m.assign(1, Value::String("new".into())).unwrap();
            let args = 2 << 16;
            m.push_frame(1, 4, args | aot::BORROW_SUFFIX).unwrap();
            assert_eq!(m.forward_ref(1, 2, args, hint), OK);
            assert_eq!(m.metrics.instructions, 2);
            assert_eq!(m.registers[1], m.registers[2]);
            assert_eq!(m.invocation.register_strings, 9);
            assert_eq!(m.return_value(2), OK);
            assert_eq!(m.finish_call(OK), OK);
            assert_eq!(m.registers[4], m.registers[1]);
            assert_eq!(m.forward_ref(1, 0, args, hint), OK);
            assert_eq!(m.registers[0], Some(Value::String("new".into())));
            assert!(m.registers[1].is_none());
            assert_eq!(m.invocation.register_strings, 6);
            assert_eq!(m.metrics.instructions, 4);
            assert_eq!(m.failure_pc(), 2);
        });
    }

    #[test]
    fn projected_path_charges_only_its_taken_tests_and_reports_the_selected_return() {
        let mut child = function(vec![instruction(16, 0, 0, 0); 15], 2);
        child.arity = 2;
        let functions = [function(vec![instruction(16, 0, 0, 0)], 4), child];
        let mut native = NativeState::default();
        with_function(&mut native, &[], &[], &functions, |m| {
            m.assign(0, Value::String("a".into())).unwrap();
            m.assign(1, Value::String("b".into())).unwrap();
            for (pc, depth, source, charged) in [(1, 1, 0, 2), (14, 7, 1, 10), (6, 3, 0, 14)] {
                let hint = source | (pc << aot::FORWARD_PC_SHIFT) | (depth << aot::FORWARD_DEPTH_SHIFT);
                assert_eq!(m.forward_ref(1, 2, 2 << 16, hint), OK);
                assert_eq!(m.metrics.instructions, charged);
                assert_eq!(m.failure_pc(), pc);
                assert_eq!(m.registers[2], m.registers[source]);
                assert_eq!(m.invocation.register_strings, 3);
                assert!(m.suspended.is_empty());
            }
        });
    }

    #[test]
    fn borrowed_argument_charge_and_caller_survive_an_exception() {
        let mut child = function(vec![instruction(16, 2, 0, 0)], 3);
        child.arity = 2;
        let functions = [function(vec![instruction(16, 0, 0, 0)], 16), child];
        let mut native = NativeState::default();
        let root = crate::variable::CellRef::new(Value::Number(1.));
        with_function(&mut native, &[], &[], &functions, |m| {
            m.assign(14, Value::Cell(root.clone())).unwrap();
            m.assign(15, Value::String("held".into())).unwrap();
            let window = aot::BORROW_SUFFIX | (2 << 16) | 14;
            m.push_frame(1, 14, window).unwrap();
            assert_eq!(crate::variable::CellRef::strong_count(&root), 2);
            assert_eq!((m.invocation.register_strings, m.suspended_strings), (4, 4));
            assert_eq!(m.throw_value(1), THROWN);
            assert_eq!(m.finish_call(THROWN), THROWN);
            assert_eq!(m.catch_value(2), OK);
            assert_eq!((m.invocation.register_strings, m.suspended_strings), (8, 0));
            assert!(matches!(&m.registers[14], Some(Value::Cell(c)) if crate::variable::CellRef::ptr_eq(c, &root)));
            assert_eq!(m.registers[15], Some(Value::String("held".into())));
        });
        assert_eq!(crate::variable::CellRef::strong_count(&root), 1);
    }

    #[test]
    fn frame_arena_failure_and_nested_async_interruption_keep_the_caller_intact() {
        let ret = || instruction(16, 0, 0, 0);
        let mut sync = function(vec![ret()], 8);
        sync.arity = 2;
        let args = 2 << 16;
        let mut child = function(vec![
            instruction(33, 2, 1, args), // grow and leave the child's own arena
            instruction(42, 2, 1, 0),
            ret(),
        ], 3);
        child.arity = 2;
        child.is_async = true;
        // Force a deterministic capacity error without actually exhausting RAM.
        let mut too_large = function(vec![ret()], 1);
        too_large.registers = usize::MAX;
        let functions = [function(vec![ret()], 16), sync, child, too_large];
        let mut native = NativeState::default();
        let root = crate::variable::CellRef::new(Value::Number(1.));
        with_function(&mut native, &[], &[], &functions, |m| {
            m.assign(0, Value::Cell(root.clone())).unwrap();
            m.assign(1, Value::String("held".into())).unwrap();
            assert_eq!(m.push_frame(3, 0, args).unwrap_err(), "call frame allocation failed");
            assert_eq!((m.call_depth(), m.registers.len(), m.invocation.register_strings), (1, 16, 4));
            assert_eq!(crate::variable::CellRef::strong_count(&root), 2);

            m.push_frame(1, 0, args).unwrap();
            let values = m.registers[..2].iter().flatten().cloned().collect();
            assert!(matches!(m.call_values(2, values, true), Ok(Value::Promise(_))));
            assert_eq!((m.call_depth(), m.registers.len(), m.suspended_strings), (2, 8, 4));
            assert_eq!(m.throw_value(1), THROWN);
            assert_eq!(m.finish_call(THROWN), THROWN);
            assert_eq!(m.catch_value(2), OK);
            assert_eq!((m.call_depth(), m.registers.len(), m.suspended_strings), (1, 16, 0));
            assert_eq!(m.invocation.register_strings, 8);
            assert!(matches!(&m.registers[0], Some(Value::Cell(c)) if crate::variable::CellRef::ptr_eq(c, &root)));
            let task = m.native.asynchronous.tasks.pop_front().unwrap();
            let saved = task.registers.restore().unwrap();
            assert_eq!(saved.len(), 3);
            assert!(matches!(&saved[0], Some(Value::Cell(c)) if crate::variable::CellRef::ptr_eq(c, &root)));
        });
        assert_eq!(crate::variable::CellRef::strong_count(&root), 1);
    }

    #[test]
    fn uvm38_heap_rooted_fields_preserve_owners_and_check_growth_before_publication() {
        let mut native = NativeState::default();
        let layout = record_layout::Layout::checked(vec![("n".into(), 11), ("label".into(), 13)], 42).unwrap();
        let args = [Some(Value::Number(5.0)), Some(Value::String("a".into()))];
        let record = native.values.new_struct(&record_layout::LayoutRef::new(layout), &Value::Null, &args, 0).unwrap();
        let constants = [Value::String("label".into()), Value::String("n".into())];
        with_constants(&mut native, &[], &constants, |m| {
            m.assign(0, record.clone()).unwrap();
            m.assign(1, record).unwrap();
            m.assign(2, Value::String("four".into())).unwrap();
            let field = (13 << 16) | (2 << 24);
            let initial = m.native.retained_storage_bytes();
            *m.live_strings = MAX_STRING_STORAGE_BYTES - initial - m.invocation.register_strings - 2;
            assert!(m.rooted_field(0, field, Some(2)).is_err());
            assert_eq!(m.rooted_field(1, field, None).unwrap(), Value::String("a".into()));
            *m.live_strings -= 1;
            assert_eq!(m.perform::<74>(2, 0, field), OK);
            *m.live_strings = 0;
            assert_eq!(m.native.retained_storage_bytes(), initial + 3);
            // A stale position hint must resolve the key again. A scalar
            // at the hinted position is never a legal rooted destination.
            assert_eq!(m.perform::<73>(3, 1, (13 << 16) | (1 << 24)), OK);
            assert_eq!(m.registers[3], m.registers[2]);
            assert!(m.rooted_field(1, field | 1, Some(2)).is_err());
            assert_eq!(m.checked_field(1, (11 << 16) | 1, None).unwrap(), Value::Number(5.0));
            // The ordinal hint incorrectly points at "label". Resolve the
            // real key, preserve exact signed zero and reject the wrong width.
            let stale = (2 << 24) | (11 << 16) | 1;
            m.assign(2, Value::Number(-0.0)).unwrap();
            m.checked_field(0, stale, Some(2)).unwrap();
            let Value::Number(n) = m.checked_field(1, stale, None).unwrap() else { panic!() };
            assert_eq!(n.to_bits(), (-0.0_f64).to_bits());
            assert!(m.checked_field(1, (6 << 16) | 1, None).is_err());
            assert!(m.checked_field(1, 11 << 16, None).is_err());
            assert_eq!(values::class_id(register(&m.registers, 0).unwrap()).unwrap(), 42);
        });
    }

    #[test]
    fn a_replaced_text_is_what_field_get_stores() {
        let mut native = NativeState::default();
        let layout = record_layout::Layout::checked(vec![("n".into(), 11), ("label".into(), 13), ("next".into(), 13)], 0).unwrap();
        let layout = record_layout::LayoutRef::new(layout);
        let long: Value = Value::String("a text with its own storage record".into());
        let constants = [Value::String("label".into()), Value::String("n".into()), Value::String("next".into())];
        for label in [Value::String("ab".into()), Value::String("".into()), long.clone(), Value::Undefined] {
            let args = [Some(Value::Number(5.0)), Some(label.clone()), Some(long.clone())];
            let record = native.values.new_struct(&layout, &Value::Null, &args, 0).unwrap();
            with_constants(&mut native, &[], &constants, |m| {
                m.assign(0, record).unwrap();
                // A wrong position, another key and a scalar field.
                for operand in [13 << 16 | 2 << 24, 13 << 16 | 1 << 24, 13 << 16 | 3 << 24 | 2, 13 << 16 | 1 << 24 | 1] {
                    for prior in [Value::Undefined, Value::String("previous".into()), long.clone(), Value::Bool(true)] {
                        m.assign(1, prior.clone()).unwrap();
                        m.assign(2, prior.clone()).unwrap();
                        let start = m.invocation.register_strings;
                        let stored = m.replace_text(1, 0, operand).unwrap();
                        let charge = m.invocation.register_strings;
                        let status = m.perform::<73>(2, 0, operand);
                        m.error = None;
                        let texts = matches!(prior, Value::String(_)) && matches!(&m.registers[2], Some(Value::String(_)));
                        assert_eq!(stored, texts && status == OK, "{operand:x} {prior:?}");
                        if !stored { assert_eq!((charge, &m.registers[1]), (start, &Some(prior))); continue; }
                        assert_eq!(m.registers[1], m.registers[2]);
                        assert_eq!(m.invocation.register_strings + start, 2 * charge);
                    }
                }
                // Growth past the limit fails before anything changes.
                if label.string_bytes() < 3 { return; }
                m.assign(1, Value::String("x".into())).unwrap();
                *m.live_strings = MAX_STRING_STORAGE_BYTES;
                assert!(m.replace_text(1, 0, 13 << 16 | 2 << 24).is_err());
                assert_eq!(m.registers[1], Some(Value::String("x".into())));
                *m.live_strings = 0;
            });
        }
    }

    #[test]
    fn uvm38_heap_preserves_aliases_prototypes_exact_bits_and_storage_charges() {
        let layout = record_layout::Layout::new(vec![("wide".into(), 7), ("flag".into(), 12)]).unwrap();
        let mut native = NativeState::default();
        let prototype = native.values.new_object(None, 0).unwrap();
        let wide = Value::primitive(primitives::Primitive::new(7, u64::MAX).unwrap());
        let constants = [
            Value::RecordLayout(record_layout::LayoutRef::new(layout)),
            Value::String("wide".into()),
            prototype.clone(),
            wide.clone(),
            Value::Bool(true),
        ];
        let operand = (7 << 16) | 1;
        let instance = run(vec![
            instruction(0, 0, 2, 0), instruction(0, 1, 3, 0), instruction(0, 2, 4, 0),
            instruction(72, 0, 0, 3 << 16), // overwrite the prototype register
            instruction(16, 0, 0, 0),
        ], &constants, &mut native).unwrap();
        let Value::Object(object) = &instance else { panic!() };
        assert!(object.borrow().properties.is_packed());
        assert_eq!(Value::Object(object.borrow().prototype.clone().unwrap()), prototype);
        let charged = native.values.storage_bytes();
        with_constants(&mut native, &[], &constants, |m| {
            m.assign(0, instance.clone()).unwrap();
            m.assign(1, instance.clone()).unwrap();
            m.assign(2, Value::String("drop".into())).unwrap();
            let mut bits = 0;
            assert_eq!(m.produce_scalar::<73>(2, 0, operand, 7, &mut bits), OK);
            assert_eq!(bits, u64::MAX);
            assert_eq!(m.invocation.register_strings, 0);
            let next = Value::primitive(primitives::Primitive::new(7, 9_007_199_254_740_993).unwrap());
            m.assign(3, next.clone()).unwrap();
            assert_eq!(m.perform::<74>(3, 0, operand), OK);
            assert_eq!(m.perform::<73>(1, 1, operand), OK);
            assert_eq!(m.registers[1], Some(next));
            assert_eq!(m.native.values.storage_bytes(), charged);
            m.assign(3, Value::Number(7.0)).unwrap();
            assert_eq!(m.perform::<74>(3, 0, operand), TRAP);
            assert_eq!(object.borrow().properties.native_scalar("wide", 7), Some(9_007_199_254_740_993));
        });
        let Value::RecordLayout(layout) = &constants[0] else { panic!() };
        let fields = [Some(wide), Some(Value::Bool(true))];
        let mut empty = values::Registry::default();
        let trial = empty.new_struct(layout, &Value::Null, &fields, 0).unwrap();
        let available = MAX_STRING_STORAGE_BYTES - empty.storage_bytes();
        drop(trial);
        assert!(empty.new_struct(layout, &Value::Null, &fields, available + 1).is_err());
        empty.new_struct(layout, &Value::Null, &fields, available).unwrap();
    }

    #[test]
    fn first_word_does_not_publish_on_pressure_or_restart_after_clear() {
        for (is_set, key) in [false, true].into_iter()
            .flat_map(|is_set| [0, 1, -1, 12345, i32::MIN, i32::MAX].map(|key| (is_set, key)))
        {
            let mut native = NativeState::default();
            with_constants(&mut native, &[], &[], |m| {
                if is_set { m.build_collection::<167>(0, 0).unwrap(); }
                else { m.build_collection::<160>(0, 0).unwrap(); }
                let row = |m: &mut Machine<'_>, item: u32| if is_set {
                    m.insert_i32_row::<168>(1, 0, key as u32, item, 0x10006)
                } else {
                    m.insert_i32_row::<162>(1, 0, key as u32, item, 0x10006)
                };
                let insert = |m: &mut Machine<'_>| if is_set {
                    m.collection_insert_i32::<168>(1, 0, key as u32, 0, 0x10006)
                } else {
                    m.collection_insert_i32::<162>(1, 0, key as u32, u32::MAX, 0x10006)
                };
                m.assign(1, Value::String("kept".into())).unwrap();
                m.assign(6, Value::from(8i32)).unwrap();
                m.native.collect_cycles_if_needed();
                m.native.retained_storage_bound(&mut m.retained_storage);
                let before = m.native.retained_storage_bytes();
                // The exact row still fails one byte above the quota.
                let entry = collections::ROW_CHARGE;
                let exact = entry + m.invocation.register_strings;
                *m.live_strings = MAX_STRING_STORAGE_BYTES - before - exact + 1;
                assert_eq!(row(m, u32::MAX), aot::SCALAR_DECLINED);
                assert_eq!(insert(m), TRAP);
                assert_eq!(m.registers[1], Some(Value::String("kept".into())));
                assert_eq!(m.invocation.register_strings, 4);
                assert_eq!(m.native.retained_storage_bytes(), before);
                // The retry may use the last byte, which needs the checked path.
                *m.live_strings -= 1;
                assert_eq!(insert(m), OK);
                assert_eq!(m.registers[0], m.registers[1]);
                assert_eq!(m.invocation.register_strings, 0);
                assert_eq!(m.native.retained_storage_bytes(), before + entry);
                let owner = m.registers[0].clone().unwrap();
                let read = |key: i32| if is_set {
                    collections::lookup::<169>(&owner, &Value::from(key))
                } else {
                    collections::lookup::<161>(&owner, &Value::from(key))
                }.unwrap();
                assert_eq!(read(key), if is_set { Value::Bool(true) } else { Value::from(-1i32) });
                assert_eq!(read(key ^ 1), if is_set { Value::Bool(false) } else { Value::Undefined });
                *m.live_strings = 0;
                let (Value::Map(table) | Value::Set(table)) = &owner else { unreachable!() };
                table.borrow_mut().clear_storage();
                assert!(!table.borrow().fresh());
                assert_eq!(row(m, 0), aot::SCALAR_DECLINED);
            });
        }
    }

    #[test]
    fn flat_rows_match_the_checked_insertion_for_every_key_order() {
        // xorshift only picks the scenario; both paths receive the same one.
        let mut seed = 0x9e37_79b9u32;
        let mut next = move |n: u32| {
            seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5;
            seed % n
        };
        for case in 0..240 {
            let is_set = case % 2 == 1;
            let shape = case / 2 % 6;
            let count = 1 + next(70);
            let keys: Vec<i32> = (0..count).map(|i| match shape {
                0 => i as i32,
                1 => i as i32 + 5,
                2 => (count - i) as i32,
                3 => next(24) as i32,
                4 => (next(9) as i32 - 4).wrapping_mul(0x1234_5677),
                _ => [i32::MIN, -1, 0, 1, i32::MAX, 65535, 65536][next(7) as usize],
            }).collect();
            let deletion = next(5);
            let mut flat = NativeState::default();
            let mut checked = NativeState::default();
            let run = |native: &mut NativeState, direct: bool| -> (Vec<(Value, Value)>, usize, usize) {
                let mut result = None;
                with_constants(native, &[], &[], |m| {
                    let mut taken = 0;
                    if is_set { m.build_collection::<167>(0, 0).unwrap(); }
                    else { m.build_collection::<160>(0, 0).unwrap(); }
                    m.native.collect_cycles_if_needed();
                    for (i, &key) in keys.iter().enumerate() {
                        let item = (i as u32).wrapping_mul(0x9e37_79b1);
                        m.native.retained_storage_bound(&mut m.retained_storage);
                        if direct {
                            let status = if is_set { m.insert_i32_row::<168>(2, 0, key as u32, item, 0) }
                                else { m.insert_i32_row::<162>(2, 0, key as u32, item, 0) };
                            taken += usize::from(status == OK);
                        }
                        // After the direct attempt this is an overwrite with
                        // the same value, so both sides stay comparable.
                        m.assign(4, Value::from(key)).unwrap();
                        m.assign(5, Value::from(item as i32)).unwrap();
                        m.assign(3, m.registers[0].clone().unwrap()).unwrap();
                        if is_set { m.build_collection::<168>(6, 3).unwrap(); }
                        else { m.build_collection::<162>(6, 3).unwrap(); }
                        if deletion == 1 && i % 7 == 3 {
                            m.assign(4, Value::from(keys[i / 2])).unwrap();
                            let op = m.registers[4].clone().unwrap();
                            let owner = m.registers[0].clone().unwrap();
                            let op = if is_set { (170, op) } else { (164, op) };
                            m.native.values.collection_operation(op.0, &[&owner, &op.1], 0).unwrap();
                        }
                        assert!(m.retained_storage.is_none_or(|n| n >= m.native.retained_storage_bytes()));
                        assert!(!direct || taken == 0 || m.registers[2] == m.registers[0]);
                    }
                    let owner = m.registers[0].as_ref().unwrap();
                    let (Value::Map(table) | Value::Set(table)) = owner else { unreachable!() };
                    let mut rows = Vec::new();
                    let bytes = {
                        let table = table.borrow();
                        for (key, value) in table.rows() { rows.push((key, value)); }
                        table.storage_bytes()
                    };
                    for (key, value) in &rows {
                        if is_set {
                            assert_eq!(collections::lookup::<169>(owner, key).unwrap(), Value::Bool(true));
                        } else {
                            assert_eq!(collections::lookup::<161>(owner, key).unwrap(), *value);
                        }
                    }
                    result = Some((rows, bytes, taken));
                });
                result.unwrap()
            };
            let (rows, bytes, taken) = run(&mut flat, true);
            let (expected, exact, _) = run(&mut checked, false);
            assert_eq!(rows, expected, "{keys:?}");
            assert_eq!(bytes, exact, "{keys:?}");
            // Without deletions only the insertion that builds an index and
            // the ones it replaces at a doubling need the checked path.
            if deletion != 1 { assert!(taken + 5 >= keys.len(), "{taken} of {keys:?}"); }
        }
    }

    #[test]
    fn private_integer_runs_require_all_owners_capacity_and_a_quiet_budget() {
        for count in [2, 4, 8, 17, 64, 120, 256] {
            let mut native = NativeState::default();
            with_constants(&mut native, &[], &[], |m| {
                m.build_collection::<160>(0, 0).unwrap();
                m.build_collection::<167>(3, 0).unwrap();
                assert_eq!(m.collection_insert_i32::<162>(1, 0, 0, 5, count), OK);
                assert_eq!(m.collection_insert_i32::<168>(4, 3, 0, 0, count), OK);
                let map = 1 << 10;
                let set = 3 | 4 << 10 | 3 << 20 | 1 << 30;
                m.native.collect_cycles_if_needed();
                let prior = m.retained_storage;
                let alias = m.registers[1].clone();
                assert!(m.private_i32_run(map, count, 2).is_none());
                drop(alias);
                assert!(m.private_i32_run(map, 257, 2).is_none());
                assert!(m.private_i32_run(map, 1, 2).is_none());
                assert!(m.private_i32_run(set, count, 2).is_none());
                *m.live_strings = MAX_STRING_STORAGE_BYTES * 3 / 4;
                assert!(m.private_i32_run(map, count, 2).is_none());
                *m.live_strings = 0;
                assert_eq!(m.retained_storage, prior);
                assert!(m.private_i32_run(map, count, 2).is_some());
                assert!(m.private_i32_run(map, count, 2).is_none());
                assert!(m.private_i32_run(set, count, 0).is_some());
                assert!(m.retained_storage.unwrap() >= m.native.retained_storage_bytes());
                m.assign(1, Value::from((count - 1) as i32)).unwrap();
                assert_eq!(m.collection_read::<161>(6, 0, 1), OK);
                assert_eq!(m.registers[6], Some(Value::from(5 + 2 * (count - 1) as i32)));
            });
        }
    }

    #[test]
    fn fixed_word_insertions_preserve_cached_charges_and_quota_failures() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            m.build_collection::<160>(0, 0).unwrap();
            m.build_collection::<167>(3, 0).unwrap();
            m.assign(6, Value::from(8i32)).unwrap();
            for i in 0..8 {
                assert_eq!(m.collection_insert_i32::<162>(1, 0, i, i + 1, 0x10006), OK);
                assert_eq!(m.collection_insert_i32::<168>(4, 3, i, 0, 0x10006), OK);
                assert!(m.retained_storage.unwrap() >= m.native.retained_storage_bytes());
            }
            assert_eq!(m.registers[1], m.registers[0]);
            assert_eq!(m.registers[4], m.registers[3]);
            let key = Value::from(8i32);
            *m.live_strings = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes();
            for op in [162, 168] {
                let result = if op == 162 {
                    m.build_collection_hint::<162>(2, 0, 0, Some((&key, &key)))
                } else {
                    m.build_collection_hint::<168>(2, 3, 0, Some((&key, &Value::Undefined)))
                };
                assert!(result.unwrap_err().contains("storage"));
                assert_eq!(m.retained_storage, None);
                assert!(m.registers[2].is_none());
            }
        });
    }

    #[test]
    fn fixed_collection_builders_charge_growth_and_refresh_at_quota() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            m.build_collection::<160>(0, 0).unwrap();
            for i in 0..80 {
                m.assign(1, Value::Number(i as f64)).unwrap();
                m.assign(2, Value::String("payload".into())).unwrap();
                m.build_collection::<162>(3, 0).unwrap();
                assert!(m.retained_storage.unwrap() >= m.native.retained_storage_bytes());
            }
            m.assign(1, Value::Number(1.)).unwrap();
            m.build_collection::<173>(3, 0).unwrap();
            assert!(m.retained_storage.unwrap() >= m.native.retained_storage_bytes());
            let room = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes() - m.invocation.register_strings;
            *m.live_strings = room;
            m.assign(1, Value::Number(80.)).unwrap();
            assert!(m.build_collection::<162>(3, 0).unwrap_err().contains("storage"));
            assert!(m.retained_storage.is_none());
            assert!(matches!(m.registers[3], Some(Value::Iterator(_))));
            m.read_collection::<163>(4, 0, 1).unwrap();
            assert_eq!(m.registers[4], Some(Value::Bool(false)));
            m.assign(1, Value::Number(1.)).unwrap();
            assert!(m.build_collection::<173>(3, 0).is_err());
            m.read_collection::<214>(4, 3, 0).unwrap();
            assert_eq!(m.registers[4], Some(Value::Number(0.)));
            *m.live_strings = 0;
            m.build_collection::<167>(0, 0).unwrap();
            m.assign(1, Value::Number(-0.)).unwrap();
            m.build_collection::<168>(1, 0).unwrap();
            assert_eq!(m.registers[1], m.registers[0]);
            m.assign(1, Value::Number(9.)).unwrap();
            m.build_collection::<168>(3, 0).unwrap();
            assert!(m.retained_storage.is_none());
        });
    }

    #[test]
    fn counted_cursor_reserves_the_first_word_only_after_full_admission() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            m.build_collection::<160>(0, 0).unwrap();
            for key in [-3, 17, 19] {
                m.assign(1, Value::from(key as i32)).unwrap();
                m.assign(2, Value::from(99i32)).unwrap();
                m.build_collection::<162>(6, 0).unwrap();
            }
            m.assign(1, Value::Number(1.)).unwrap();
            m.build_collection::<173>(3, 0).unwrap();
            m.native.collect_cycles_if_needed();
            m.assign(4, Value::String("kept".into())).unwrap();
            assert!(m.cursor_window(3, 4, 2, 3).is_none());
            assert_eq!(m.invocation.register_strings, 4);
            m.assign(4, Value::from(42i32)).unwrap();
            assert!(m.cursor_window(3, 3, 2, 3).is_none());
            assert!(m.cursor_window(3, 4, 4, 3).is_none());
            *m.live_strings = MAX_STRING_STORAGE_BYTES;
            assert!(m.cursor_window(3, 4, 2, 3).is_none());
            *m.live_strings = 0;
            m.native.asynchronous.gc_requested.set(true);
            assert!(m.cursor_window(3, 4, 2, 3).is_none());
            m.native.asynchronous.gc_requested.set(false);
            assert_eq!(m.registers[4], Some(Value::from(42i32)));
            let ptr = m.cursor_window(3, 4, 2, 3).unwrap();
            // SAFETY: the cursor retains both compact rows until the next step.
            unsafe {
                assert_eq!(*ptr as i32, -3);
                assert_eq!(*ptr.add(4), 17);
            }
            assert_eq!(m.registers[4], Some(Value::from(-3i32)));
            assert_eq!(m.repeat_cursor_word(4, 3, 6), Some(19));
            // Fresh cursor with a known local alias, empty destination
            // and an uncached bound. A second window reuses the bound.
            m.build_collection::<173>(3, 0).unwrap();
            m.assign(5, m.registers[3].clone().unwrap()).unwrap();
            assert!(m.registers[7].is_none());
            m.retained_storage = None;
            assert!(m.cursor_window(3, 7, 2, 5).is_some());
            assert_eq!(m.registers[7], Some(Value::from(-3i32)));
            assert!(m.retained_storage.is_some());
            assert!(m.cursor_window(5, 7, 1, 3).is_some());
            assert_eq!(m.registers[7], Some(Value::from(19i32)));
        });
    }

    #[test]
    fn a_table_is_lent_only_while_its_iterator_would_need_no_limit_check() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            const PAIR: u32 = 0x166;
            // Slots 3 to 5 stand for the cursor, its flag and a projection.
            let scratch = u64::from_le_bytes([3, 3, 4, 5, 0, 0, 0, 0]);
            m.build_collection::<160>(0, 0).unwrap();
            for key in [-3, 17] {
                m.assign(1, Value::from(key as i32)).unwrap();
                m.assign(2, Value::from(99i32)).unwrap();
                m.build_collection::<162>(6, 0).unwrap();
            }
            m.assign(1, Value::Number(0.)).unwrap();
            // An earlier traversal left its iterator and a text behind.
            m.build_collection::<173>(3, 0).unwrap();
            m.assign(4, Value::String("kept".into())).unwrap();
            m.assign(5, Value::from(8i32)).unwrap();
            let refused = |m: &mut Machine<'_>, flags: u32| {
                let count = m.native.values.allocations;
                assert!(m.table_rows(flags, scratch).is_none());
                assert_eq!(m.native.values.allocations, count);
                assert!(matches!(m.registers[3], Some(Value::Iterator(_))));
                assert_eq!(m.registers[4], Some(Value::String("kept".into())));
            };
            refused(m, 0x165);
            refused(m, PAIR | 3 << 16);
            refused(m, PAIR | 200 << 16);
            *m.live_strings = MAX_STRING_STORAGE_BYTES * 3 / 4;
            refused(m, PAIR);
            *m.live_strings = 0;
            let mut keep = Vec::new();
            while m.native.values.spare_slot() {
                keep.push(m.native.values.new_table(false, 0).unwrap());
            }
            refused(m, PAIR);
            drop(keep);
            // Only the ordinary creation prunes the registry.
            refused(m, PAIR);
            m.build_collection::<173>(3, 0).unwrap();
            let count = m.native.values.allocations;
            let (base, rows, stride) = m.table_rows(PAIR, scratch).unwrap();
            assert_eq!((rows, stride), (2, 16));
            assert_eq!(m.native.values.allocations, count + 1);
            // SAFETY: slot 0 owns the unchanged table.
            unsafe {
                assert_eq!(*base.cast::<i32>(), -3);
                assert_eq!(*base.add(20).cast::<i32>(), 99);
            }
            assert_eq!(m.registers[3], Some(Value::Undefined));
            assert_eq!(m.registers[4], Some(Value::Undefined));
            assert_eq!(m.registers[5], Some(Value::from(8i32)));
            assert_eq!(m.invocation.register_strings, 0);
        });
    }

    #[test]
    fn public_word_cursor_reuses_slot_across_aliases_deletion_clear_and_exhaustion() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            let insert = |m: &mut Machine<'_>, key: i32| {
                m.assign(1, Value::from(key)).unwrap();
                m.assign(2, Value::from(99i32)).unwrap();
                m.build_collection::<162>(6, 0).unwrap();
            };
            m.build_collection::<160>(0, 0).unwrap();
            for key in [1, 2, 3] { insert(m, key); }
            m.assign(1, Value::Number(1.)).unwrap();
            m.build_collection::<173>(3, 0).unwrap();
            m.assign(5, m.registers[3].clone().unwrap()).unwrap();
            let tag = 6 | aot::SCALAR_OPTIONAL;
            let mut bits = 0;
            let step = |m: &mut Machine<'_>, source: usize, bits: &mut u64|
                m.produce_scalar::<55>(4, 214, (1 << 16) | source, tag, bits);
            assert!(m.registers[4].is_none());
            assert_eq!(m.repeat_cursor_word(4, 3, 5), None); // wrong kind, still fresh
            assert_eq!(m.repeat_cursor_word(4, 3, tag), Some(1));
            assert_eq!(m.registers[4], Some(Value::from(1i32)));
            m.assign(1, Value::from(1i32)).unwrap();
            m.value_operation(6, 164, 2 << 16).unwrap();
            insert(m, 1);
            assert_eq!(m.repeat_cursor_word(4, 5, 5), None);
            *m.live_strings = MAX_STRING_STORAGE_BYTES;
            assert_eq!(m.repeat_cursor_word(4, 5, tag), None);
            *m.live_strings = 0;
            assert_eq!(m.repeat_cursor_word(4, 5, tag), Some(2));
            assert_eq!(m.registers[4], Some(Value::from(2i32)));
            assert_eq!(step(m, 3, &mut bits), OK);
            assert_eq!(bits, 3);
            assert_eq!(step(m, 5, &mut bits), OK);
            assert_eq!(bits, 1);
            m.value_operation(6, 165, 1 << 16).unwrap();
            insert(m, 7);
            assert_eq!(m.repeat_cursor_word(4, 3, tag), Some(7));
            assert_eq!(step(m, 5, &mut bits), aot::SCALAR_NULLISH);
            assert_eq!(m.registers[4], Some(Value::Undefined));
            insert(m, 8);
            assert_eq!(step(m, 3, &mut bits), aot::SCALAR_NULLISH);
            assert_eq!(bits, 1);
        });
    }

    #[test]
    fn public_word_cursor_updates_exact_value_bits_and_rechecks_quota() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            for (previous, next, tag, bits) in [
                (Value::from(0i32), Value::from(-1i32), 6, u64::from(u32::MAX)),
                (Value::from(0u64), Value::from(u64::MAX), 7, u64::MAX),
                (Value::from(0i64), Value::from(i64::MIN), 8, i64::MIN as u64),
                (Value::Number(0.), Value::Number(-0.), 11, (-0f64).to_bits()),
            ] {
                m.build_collection::<160>(0, 0).unwrap();
                m.assign(1, Value::from(1i32)).unwrap();
                m.assign(2, next).unwrap();
                m.build_collection::<162>(6, 0).unwrap();
                m.assign(1, Value::Number(2.)).unwrap(); // values()
                m.build_collection::<173>(3, 0).unwrap();
                m.assign(4, previous).unwrap();
                let wanted = tag | aot::SCALAR_OPTIONAL;
                assert_eq!(m.repeat_cursor_word(4, 3, 5), None);
                *m.live_strings = MAX_STRING_STORAGE_BYTES;
                assert_eq!(m.repeat_cursor_word(4, 3, wanted), None);
                *m.live_strings = 0;
                assert_eq!(m.repeat_cursor_word(4, 3, wanted), Some(bits));
                assert_eq!(aot::scalar_bits(m.registers[4].as_ref().unwrap(), tag), Some(bits));
                assert_eq!(m.repeat_cursor_word(4, 3, wanted), None);
                assert_eq!(m.collection_value::<214>(3, 0).unwrap(), Value::Undefined);
            }
        });
    }

    #[test]
    fn public_word_cursor_observes_mutation_mismatch_and_quota_before_advancing() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            let key = Value::Primitive(6, primitives::Bits(7));
            let text = Value::String("next".into());
            m.build_collection::<160>(0, 0).unwrap();
            m.assign(1, key.clone()).unwrap();
            m.assign(2, Value::Bool(true)).unwrap();
            m.build_collection::<162>(4, 0).unwrap();
            m.assign(1, Value::Number(1.0)).unwrap(); // keys()
            m.build_collection::<173>(3, 0).unwrap();
            let mut bits = 0;
            let step = |m: &mut Machine<'_>, bits: &mut u64|
                m.produce_scalar::<55>(4, 214, (1 << 16) | 3, 6 | aot::SCALAR_OPTIONAL, bits);
            assert_eq!(step(m, &mut bits), OK);
            assert_eq!(bits, 7);
            assert_eq!(m.registers[4], Some(key));

            // A key of another width upgrades compact storage. At quota,
            // copying its text must fail without consuming the entry.
            m.assign(1, text.clone()).unwrap();
            m.build_collection::<162>(4, 0).unwrap();
            *m.live_strings = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes()
                - m.invocation.register_strings;
            assert!(m.collection_value::<214>(3, 0).unwrap_err().contains("storage"));
            *m.live_strings = 0;
            assert_eq!(step(m, &mut bits), aot::SCALAR_MISMATCH);
            assert_eq!(m.registers[4], Some(text));
            assert_eq!(bits, 7);
            assert_eq!(step(m, &mut bits), aot::SCALAR_NULLISH);
            assert_eq!(m.registers[4], Some(Value::Undefined));
            m.read_collection::<215>(4, 3, 0).unwrap();
            assert_eq!(m.registers[4], Some(Value::Bool(true)));
        });
    }

    #[test]
    fn numeric_cursor_preserves_lifetimes_and_checks_quota_on_the_next_growth() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            m.value_operation(0, 160, 0).unwrap();
            m.assign(1, Value::Number(4.0)).unwrap();
            m.assign(2, Value::Number(9.0)).unwrap();
            m.value_operation(3, 162, 3 << 16).unwrap();
            m.assign(1, Value::Number(3.0)).unwrap();
            m.value_operation(3, 173, 2 << 16).unwrap();
            let slots = 3 | (2 << 8) | (2 << 16) | (1 << 24);
            let scratch = 1 | (4 << 8);
            let mut numbers = [0.; 3];
            // Every rejected preflight must leave the first entry unread.
            assert!(m.cursor_numbers(slots | (1 << 31), scratch, &mut numbers).is_none());
            assert!(m.cursor_numbers(slots | (1 << 25), scratch, &mut numbers).is_none());
            assert!(m.cursor_numbers(slots, 8, &mut numbers).is_none());
            assert!(m.cursor_numbers(slots, 1 | (255 << 8), &mut numbers).is_none());
            m.assign(4, Value::String("held".into())).unwrap();
            let last_held = 7 | (4u64 << 56) | 0x0001_0101_0101_0100;
            assert!(m.cursor_numbers(slots, last_held, &mut numbers).is_none());
            assert!(m.cursor_numbers(slots, scratch, &mut numbers).is_none());
            assert_eq!(m.invocation.register_strings, 4);
            m.assign(4, Value::Null).unwrap();
            let room = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes();
            // Even with the quota fully occupied, a numeric projection
            // should not need a bound. An actual one-byte increase must fail.
            *m.live_strings = room;
            m.retained_storage = None;
            let result = m.cursor_numbers(slots, scratch, &mut numbers).unwrap();
            assert_eq!(numbers, [4., 9., 9.]);
            // SAFETY: the live register slot has neither moved nor been
            // observed since the successful projection.
            unsafe { result.write(numbers[2] + numbers[0] * numbers[1]); }
            assert_eq!(m.registers[2], Some(Value::Number(45.)));
            assert_eq!(m.retained_storage, None);
            assert!(m.assign(4, Value::String("x".into())).unwrap_err().contains("4 MiB"));
            *m.live_strings = 0;
            assert!(m.cursor_numbers(slots, scratch, &mut numbers).is_none());
            m.read_collection::<215>(4, 3, 0).unwrap();
            assert_eq!(m.registers[4], Some(Value::Bool(false)));
            m.read_collection::<216>(4, 3, 0).unwrap();
            assert_eq!(m.registers[4], Some(Value::Undefined));
            m.read_collection::<215>(4, 3, 0).unwrap();
            assert_eq!(m.registers[4], Some(Value::Bool(true)));
        });
    }

    #[test]
    fn a_fused_row_step_refuses_before_it_advances_and_writes_only_plain_slots() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            let put = |m: &mut Machine<'_>, key: Value, value: Value| {
                m.assign(1, key).unwrap();
                m.assign(2, value).unwrap();
                m.build_collection::<162>(6, 0).unwrap();
            };
            // Cursor 3, exhausted flag 4, destinations 5 and 7.
            const CURSOR: u32 = 3 << 16 | 3 << 9;
            const PAIR: u32 = 0x166 | CURSOR;
            let slots = u64::from_le_bytes([5, 7, 4, 0, 0, 0, 0, 0]);
            m.build_collection::<160>(0, 0).unwrap();
            for key in [-3i32, 17, 19, 23] { put(m, Value::from(key), Value::from(key * 2)); }
            m.assign(1, Value::Number(0.)).unwrap();
            m.build_collection::<173>(3, 0).unwrap();
            for held in [4, 5, 7] {
                m.assign(held, Value::String("held".into())).unwrap();
                assert!(m.cursor_row(PAIR, slots).is_none());
                assert_eq!(m.invocation.register_strings, 4);
                m.assign(held, Value::Undefined).unwrap();
            }
            // Another lane, a single column, a slot outside the frame, no iterator.
            for flags in [0x165 | CURSOR, 0x156 | CURSOR, 6 | CURSOR, PAIR | 200 << 16, 0x166 | 3 << 9] {
                assert!(m.cursor_row(flags, slots).is_none());
            }
            assert!(m.cursor_row(PAIR, slots & !0xff | 200).is_none());
            *m.live_strings = MAX_STRING_STORAGE_BYTES;
            assert_eq!(m.cursor_row(PAIR, slots), Some([u64::from(-3i32 as u32), u64::from(-6i32 as u32)]));
            *m.live_strings = 0;
            assert_eq!(m.registers[5], Some(Value::from(-3i32)));
            assert_eq!(m.registers[7], Some(Value::from(-6i32)));
            assert_eq!(m.registers[4], Some(Value::Undefined));
            // Each step finds the live row after a deletion, and a new lane
            // leaves the cursor to the checked step.
            m.assign(1, Value::from(17i32)).unwrap();
            m.read_collection::<164>(6, 0, 1).unwrap();
            assert_eq!(m.cursor_row(PAIR, slots), Some([19, 38]));
            put(m, Value::from(29i32), Value::Number(0.5));
            assert_eq!(m.cursor_row(0x106 | CURSOR, slots), Some([23, 0]));
            assert!(m.cursor_row(PAIR, slots).is_none());
            assert_eq!(m.cursor_row(0x1a6 | CURSOR, slots), Some([29, 0.5f64.to_bits()]));
            // Text in a column that nobody reads still has its quota check.
            put(m, Value::String("key".into()), Value::Number(-0.));
            *m.live_strings = MAX_STRING_STORAGE_BYTES;
            assert!(m.cursor_row(0x1a0 | CURSOR, slots).is_none());
            *m.live_strings = 0;
            m.assign(1, Value::String("key".into())).unwrap();
            m.read_collection::<164>(6, 0, 1).unwrap();
            assert!(m.cursor_row(0x100 | CURSOR, slots).is_none());
            m.read_collection::<215>(4, 3, 0).unwrap();
            assert_eq!(m.registers[4], Some(Value::Bool(false)));
            m.read_collection::<216>(4, 3, 0).unwrap();
            m.read_collection::<215>(4, 3, 0).unwrap();
            assert_eq!(m.registers[4], Some(Value::Bool(true)));
            put(m, Value::from(31i32), Value::from(1i32));
            assert!(m.cursor_row(0x100 | CURSOR, slots).is_none());
            // A small set with a hole serves only its key column.
            m.build_collection::<167>(0, 0).unwrap();
            for key in 0..4i32 {
                m.assign(1, Value::from(key)).unwrap();
                m.build_collection::<168>(6, 0).unwrap();
            }
            m.assign(1, Value::from(1i32)).unwrap();
            m.read_collection::<170>(6, 0, 1).unwrap();
            m.assign(1, Value::Number(0.)).unwrap();
            m.build_collection::<173>(3, 0).unwrap();
            assert!(m.cursor_row(PAIR, slots).is_none());
            for key in [0, 2, 3] { assert_eq!(m.cursor_row(6 | CURSOR, slots).unwrap()[0], key); }
            assert!(m.cursor_row(6 | CURSOR, slots).is_none());
        });
    }

    #[test]
    fn a_fused_row_step_moves_text_and_objects_with_their_charge() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            let put = |m: &mut Machine<'_>, key: Value, value: Value| {
                m.assign(1, key).unwrap();
                m.assign(2, value).unwrap();
                m.build_collection::<162>(6, 0).unwrap();
            };
            // Cursor 3, exhausted flag 4. A column with any value uses lane 15.
            const CURSOR: u32 = 3 << 16 | 3 << 9 | 0x100;
            let slots = u64::from_le_bytes([5, 7, 4, 0, 0, 0, 0, 0]);
            m.build_collection::<160>(0, 0).unwrap();
            let owner = m.native.values.new_table(true, 0).unwrap();
            put(m, Value::String("one".into()), Value::from(1i32));
            put(m, Value::String("fourth".into()), Value::from(4i32));
            put(m, Value::from(9i32), owner.clone());
            put(m, Value::Bool(true), Value::Number(-0.));
            put(m, Value::String("x".into()), Value::from(1i32));
            put(m, Value::from(7i32), Value::from(2i32));
            put(m, Value::from(8i32), Value::from(3i32));
            m.assign(1, Value::Number(0.)).unwrap();
            m.assign(2, Value::Undefined).unwrap();
            m.build_collection::<173>(3, 0).unwrap();
            m.assign(5, Value::String("previous".into())).unwrap();
            let refused = |m: &mut Machine<'_>, flags: u32| {
                assert!(m.cursor_row(flags | CURSOR, slots).is_none());
                assert_eq!(m.registers[5], Some(Value::String("previous".into())));
                assert_eq!(m.invocation.register_strings, 8);
            };
            // The value has another lane, and there is no room for the text.
            refused(m, 0x7f);
            *m.live_strings = MAX_STRING_STORAGE_BYTES * 3 / 4 - m.native.retained_storage_bytes() - 8 - 3;
            refused(m, 0x6f);
            *m.live_strings -= 1;
            assert_eq!(m.cursor_row(0x6f | CURSOR, slots), Some([0, 1]));
            assert_eq!(m.registers[5], Some(Value::String("one".into())));
            assert_eq!(m.registers[7], Some(Value::from(1i32)));
            assert_eq!(m.invocation.register_strings, 3);
            *m.live_strings = 0;
            // The slot of an unread column keeps its text, with the charge.
            assert_eq!(m.cursor_row(0x6e | CURSOR, slots), Some([0, 4]));
            assert_eq!(m.registers[5], Some(Value::String("fourth".into())));
            assert_eq!(m.invocation.register_strings, 6);
            let Value::Set(table) = &owner else { unreachable!() };
            let count = std::rc::Rc::strong_count(table);
            assert_eq!(m.cursor_row(0xf6 | CURSOR, slots), None, "slot 5 owns text");
            m.assign(5, Value::Undefined).unwrap();
            assert_eq!(m.cursor_row(0xf6 | CURSOR, slots), Some([9, 0]));
            assert_eq!(std::rc::Rc::strong_count(table), count + 1);
            assert_eq!(m.invocation.register_strings, 0);
            // The next row gives the object back.
            assert_eq!(m.cursor_row(0xff | CURSOR, slots), Some([0, (-0f64).to_bits()]));
            assert_eq!(std::rc::Rc::strong_count(table), count);
            assert_eq!(m.registers[5], Some(Value::Bool(true)));
            // An unread plain key replaces an owner. Otherwise it is omitted.
            assert_eq!(m.cursor_row(0x6e | CURSOR, slots), Some([0, 1]));
            assert_eq!(m.invocation.register_strings, 1);
            assert_eq!(m.cursor_row(0x6e | CURSOR, slots), Some([7, 2]));
            assert_eq!((&m.registers[5], m.invocation.register_strings), (&Some(Value::from(7i32)), 0));
            assert_eq!(m.cursor_row(0x6e | CURSOR, slots), Some([0, 3]));
            assert_eq!(m.registers[5], Some(Value::from(7i32)));
            assert!(m.cursor_row(0xff | CURSOR, slots).is_none());
            m.read_collection::<215>(4, 3, 0).unwrap();
            assert_eq!(m.registers[4], Some(Value::Bool(false)));
            m.read_collection::<216>(4, 3, 0).unwrap();
            m.read_collection::<215>(4, 3, 0).unwrap();
            assert_eq!(m.registers[4], Some(Value::Bool(true)));
        });
    }

    #[test]
    fn collection_scalar_cursor_checks_combined_quota_before_advancing() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            m.value_operation(0, 160, 0).unwrap(); // new Map()
            m.assign(1, Value::Number(4.0)).unwrap();
            m.assign(2, Value::Number(9.0)).unwrap();
            m.value_operation(3, 162, 3 << 16).unwrap();
            m.assign(1, Value::Number(3.0)).unwrap(); // entries
            m.value_operation(3, 173, 2 << 16).unwrap();
            let room = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes();
            *m.live_strings = room + 1;
            assert!(m.read_collection::<216>(2, 3, 0).unwrap_err().contains("storage"));
            assert_eq!(m.registers[2], Some(Value::Number(9.0)));
            *m.live_strings = room;
            m.read_collection::<216>(2, 3, 0).unwrap();
            assert_eq!(m.registers[2], Some(Value::Number(4.0)));
            assert!(m.retained_storage.is_some());
            m.read_collection::<217>(2, 3, 0).unwrap();
            assert_eq!(m.registers[2], Some(Value::Number(9.0)));
        });
    }

    #[test]
    fn word_lookups_preserve_signed_keys_and_unsigned_results() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            let optional_u32 = (6 << 16) | 5 | aot::SCALAR_OPTIONAL;
            let key = (-2i32) as u32;
            let mut bits = 0;
            m.value_operation(0, 160, 0).unwrap();
            m.assign(1, Value::from(-2i32)).unwrap();
            m.assign(2, Value::from(u32::MAX)).unwrap();
            m.value_operation(3, 162, 3 << 16).unwrap();
            assert_eq!(m.word_lookup::<161>(2, 0, key, optional_u32, &mut bits), OK);
            assert_eq!(bits, u64::from(u32::MAX));
            assert_eq!(m.word_lookup::<163>(2, 0, key, (6 << 16) | 12, &mut bits), OK);
            assert_eq!(bits, 1);
            assert_eq!(m.word_lookup::<161>(2, 0, 0, optional_u32, &mut bits), aot::SCALAR_NULLISH);
            assert_eq!(m.registers[2], Some(Value::Undefined));
        });
    }

    #[test]
    fn collection_scalar_reads_keep_nullish_and_mismatched_values_without_retry() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            let optional_number = 11 | aot::SCALAR_OPTIONAL;
            let mut bits = 0;
            m.value_operation(0, 160, 0).unwrap(); // new Map()
            m.assign(1, Value::Number(1.0)).unwrap();
            assert_eq!(m.produce_scalar::<55>(2, 161, 2 << 16, optional_number, &mut bits), aot::SCALAR_NULLISH);
            assert_eq!(m.registers[2], Some(Value::Undefined));
            m.assign(2, Value::Number(-0.0)).unwrap();
            m.value_operation(3, 162, 3 << 16).unwrap();
            assert_eq!(m.number_lookup::<163>(2, 0, 1.0, 12, &mut bits), OK);
            assert_eq!(bits, 1);
            assert_eq!(m.number_lookup::<161>(2, 0, -0.0, optional_number, &mut bits), aot::SCALAR_NULLISH);
            assert_eq!(m.registers[2], Some(Value::Undefined));
            assert_eq!(m.number_lookup::<161>(2, 0, 1.0, optional_number, &mut bits), OK);
            assert_eq!(bits, (-0.0f64).to_bits());
            assert_eq!(m.produce_scalar::<55>(2, 163, 2 << 16, 12, &mut bits), OK);
            assert_eq!(bits, 1);
            assert_eq!(m.produce_scalar::<55>(2, 161, 2 << 16, optional_number, &mut bits), OK);
            assert_eq!(bits, (-0.0f64).to_bits());
            m.assign(2, Value::Bool(false)).unwrap();
            m.value_operation(3, 162, 3 << 16).unwrap();
            assert_eq!(m.number_lookup::<161>(2, 0, 1.0, optional_number, &mut bits), aot::SCALAR_MISMATCH);
            assert_eq!(m.registers[2], Some(Value::Bool(false)));
            // Destination overwrites the key. A fallback must consume the
            // delivered value rather than retrying with the overwritten key.
            assert_eq!(m.produce_scalar::<55>(1, 161, 2 << 16, optional_number, &mut bits), aot::SCALAR_MISMATCH);
            assert_eq!(m.registers[1], Some(Value::Bool(false)));
            m.value_operation(0, 167, 0).unwrap(); // new Set()
            m.value_operation(3, 168, 2 << 16).unwrap();
            assert_eq!(m.number_lookup::<169>(2, 0, 0.0, 12, &mut bits), OK);
            assert_eq!(bits, 0); // false is a distinct key
            assert_eq!(m.produce_scalar::<55>(0, 169, 2 << 16, 12, &mut bits), OK);
            assert_eq!(bits, 1);
            assert_eq!(m.registers[0], Some(Value::Bool(true)));
            assert_eq!(m.produce_scalar::<55>(0, 169, 2 << 16, 12, &mut bits), TRAP);
        });
    }

    #[test]
    fn flat_lookups_replace_only_a_scalar_slot_and_otherwise_keep_the_assignment() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[], |m| {
            let (wanted, i32_flags) = (6 | aot::SCALAR_OPTIONAL, 6 << 16);
            let word = |n: i32| Value::from(n);
            let mut bits = 0;
            m.value_operation(0, 160, 0).unwrap(); // new Map()
            for (key, value) in [(word(-7919), word(41)), (word(12), Value::Undefined), (word(90), Value::Number(2.5)),
                (Value::String("id".into()), word(-3)), (word(4), Value::String("text".into()))] {
                m.assign(1, key).unwrap();
                m.assign(2, value).unwrap();
                m.value_operation(3, 162, 3 << 16).unwrap();
            }
            m.assign(3, Value::Null).unwrap();
            let charged = m.invocation.register_strings;
            for (key, expected) in [(-7919, OK), (12, aot::SCALAR_NULLISH), (5, aot::SCALAR_NULLISH), (90, aot::SCALAR_MISMATCH)] {
                // The old string leaves with its charge on the general path.
                m.assign(3, Value::String("previous owner".into())).unwrap();
                for _ in 0..2 {
                    assert_eq!(m.word_lookup::<161>(3, 0, key as u32, i32_flags | wanted, &mut bits), expected);
                    assert_eq!(m.invocation.register_strings, charged);
                    if expected == OK { assert_eq!(bits, 41); }
                }
            }
            assert_eq!(m.registers[3], Some(Value::Number(2.5)));
            // A string value is published by the general path only.
            assert_eq!(m.word_lookup::<161>(3, 0, 4, i32_flags | wanted, &mut bits), aot::SCALAR_MISMATCH);
            assert_eq!(m.registers[3], Some(Value::String("text".into())));
            assert_eq!(m.invocation.register_strings, charged + 4);
            m.assign(1, Value::String("id".into())).unwrap();
            for _ in 0..2 {
                assert_eq!(m.fixed_read::<55, 161>(3, 2 << 16, Some((wanted, &mut bits))), OK);
                assert_eq!((bits, &m.registers[3]), (u64::from(-3i32 as u32), &Some(word(-3))));
                assert_eq!(m.fixed_read::<55, 163>(3, 2 << 16, Some((12, &mut bits))), OK);
                assert_eq!((bits, &m.registers[3]), (1, &Some(Value::Bool(true))));
            }
            // The destination may be the receiver or the key.
            assert_eq!(m.fixed_read::<55, 163>(1, 2 << 16, Some((12, &mut bits))), OK);
            assert_eq!(m.registers[1], Some(Value::Bool(true)));
            assert_eq!(m.word_lookup::<163>(0, 0, 12, i32_flags | 12, &mut bits), OK);
            assert_eq!(m.registers[0], Some(Value::Bool(true)));
            assert_eq!(m.word_lookup::<163>(3, 0, 12, i32_flags | 12, &mut bits), TRAP);
        });
    }

    #[test]
    fn string_switch_scalar_preserves_destination_and_checks_the_table() {
        let mut native = NativeState::default();
        let table = [1, 4, 0, 0, 4, 4, 0, 0, 1, 1, 1, 0, 1, 2, 2, 0, 1, 3, 3, 0, 1,
            b'd', b'a', b'b', b'c'];
        let constants = [Value::String(String::from_utf8(table.to_vec()).unwrap().into())];
        with_constants(&mut native, &[], &constants, |m| {
            let byte = |bits| Value::primitive(primitives::Primitive { kind: 1, bits });
            m.assign(1, Value::primitive(primitives::Primitive { kind: 3, bits: 0 })).unwrap();
            let mut bits = 0;
            for (key, expected) in [("c", 2), ("g", 255)] {
                m.assign(0, Value::String(key.into())).unwrap();
                assert_eq!(m.produce_scalar::<55>(2, 211, 2 << 16, 1, &mut bits), OK);
                assert_eq!(bits, expected);
                assert_eq!(m.registers[2], Some(byte(expected)));
            }
            m.assign(1, Value::Number(0.0)).unwrap();
            assert_eq!(m.produce_scalar::<55>(2, 211, 2 << 16, 1, &mut bits), TRAP);
            assert_eq!(m.registers[2], Some(byte(255)));
        });
    }

    #[test]
    fn uvm38_heap_uses_only_own_data_even_after_a_layout_miss() {
        let mut native = NativeState::default();
        let layout = record_layout::LayoutRef::new(record_layout::Layout::new(vec![("x".into(), 1)]).unwrap());
        let prototype = native.values.new_object(None, 0).unwrap();
        let Value::Object(parent) = &prototype else { panic!() };
        native.values.put_data(parent, "y", Value::Number(8.0), 0).unwrap();
        let instance = native.values.new_struct(
            &layout, &prototype, &[Some(Value::Number(3.25))], 0,
        ).unwrap();
        let Value::Object(object) = &instance else { panic!() };
        assert!(object.borrow().properties.shape_id().is_some());
        let constants = [Value::String("x".into()), Value::String("y".into())];
        let operand = 11 << 16;
        with_constants(&mut native, &[], &constants, |m| {
            m.assign(0, instance.clone()).unwrap();
            m.assign(1, Value::Number(4.5)).unwrap();
            assert_eq!(m.perform::<73>(2, 0, operand), OK);
            assert_eq!(m.try_number(2), Some(3.25));
            assert_eq!(m.perform::<74>(1, 0, operand), OK);
            assert_eq!(m.perform::<73>(2, 0, operand), OK);
            assert_eq!(m.try_number(2), Some(4.5));
        });
        let trap = |native: &mut NativeState, op, key| {
            let failure = run(vec![
                instruction(0, 0, 2, 0), instruction(0, 1, 3, 0),
                instruction(op, 1, 0, key), instruction(16, 1, 0, 0),
            ], &[constants[0].clone(), constants[1].clone(), instance.clone(), Value::Number(2.0)], native).unwrap_err();
            assert_eq!(failure.pc, 2);
            assert!(matches!(failure.error, ExecutionError::Trap(s) if s == "panic: typed violation"));
        };
        trap(&mut native, 73, 1 << 16); // same width as the hint, different live kind
        trap(&mut native, 73, operand | 1); // a prototype property is not an own slot
        trap(&mut native, 74, operand | 1);
        object.borrow_mut().properties.dictionary()[0].writable = false;
        trap(&mut native, 74, operand);
        object.borrow_mut().properties.dictionary()[0].accessor = true;
        trap(&mut native, 73, operand);
        trap(&mut native, 74, operand);
    }

    #[test]
    fn fixed_math_publishes_machine_integer_results_before_in_place_reuse() {
        let mut f = function(vec![instruction(16, 0, 0, 0)], 4);
        f.machine_numbers = true;
        with_function(&mut NativeState::default(), &[], &[], &[f], |m| {
            for x in [0u32, 1, 9, 0x8000_0000, u32::MAX] {
                m.assign(0, Value::from(x)).unwrap();
                assert_eq!(m.fixed_math::<111>(0, 0, 0), OK);
                assert_eq!(m.registers[0], Some(Value::from(x.leading_zeros() as i32)));
                m.assign(0, Value::from(x as i32)).unwrap();
                m.assign(1, Value::from(-2i32)).unwrap();
                assert_eq!(m.fixed_math::<110>(1, 0, 1), OK);
                assert_eq!(m.registers[1], Some(Value::from((x as i32).wrapping_mul(-2))));
            }
        });
    }

    #[test]
    fn fixed_math_preserves_argument_order_and_original_result_bits() {
        type Entry = unsafe extern "C" fn(*mut aot::Context, u32, u32, u32) -> i32;
        let cases: &[(usize, Entry)] = &[
            (99, aot::uvm_aot_math_round),
            (103, aot::uvm_aot_math_sqrt),
            (104, aot::uvm_aot_math_sign),
            (105, aot::uvm_aot_math_sin),
            (106, aot::uvm_aot_math_cos),
            (107, aot::uvm_aot_math_tan),
            (108, aot::uvm_aot_math_log),
            (109, aot::uvm_aot_math_exp),
            (110, aot::uvm_aot_math_imul),
            (111, aot::uvm_aot_math_clz32),
            (114, aot::uvm_aot_math_parse_int),
            (115, aot::uvm_aot_math_parse_float),
        ];
        for &(op, entry) in cases {
            let arity = if matches!(op, 110 | 114) { 2 } else { 1 };
            assert!(values::valid_value_operation(op, arity));
            assert!(!values::needs_storage_budget(op));
            for input in [
                Value::Number(-0.0), Value::Number(-0.5), Value::Number(1.25),
                Value::Number(f64::from_bits(0x7ff8000000000001)), Value::Number(f64::INFINITY),
                Value::String("-42.125".into()), Value::Bool(false),
            ] {
                with_accounting_machine(&mut NativeState::default(), &[], |machine| {
                    machine.assign(0, input.clone()).unwrap();
                    machine.assign(1, Value::Number(10.0)).unwrap();
                    let expected = machine.perform::<55>(2, op, arity << 16);
                    let failure = machine.error.take();
                    let actual = unsafe { entry((machine as *mut Machine<'_>).cast(), 0, 0, 1) };
                    assert_eq!(actual, expected, "selector {op}");
                    if expected == OK {
                        let bits = |v: &Option<Value>| match v {
                            Some(Value::Number(n)) => n.to_bits(),
                            _ => panic!("math returned a non-number"),
                        };
                        assert_eq!(bits(&machine.registers[0]), bits(&machine.registers[2]), "selector {op}");
                    } else {
                        assert!(matches!((failure, machine.error.take()),
                            (Some(ExecutionError::Trap(a)), Some(ExecutionError::Trap(b))) if a == b));
                    }
                });
            }
        }
    }

    #[test]
    fn scalar_index_i64_preserves_width_and_rejects_incorrect_view_tags() {
        with_accounting_machine(&mut NativeState::default(), &[], |machine| {
            let wide = 9_007_199_254_740_993u64;
            let packed = machine.native.buffers.copy_bytes(&wide.to_ne_bytes(), 17, 0).unwrap();
            machine.assign(0, packed).unwrap();
            let mut bits = 0;
            let view = |machine: &mut Machine<'_>, index, kind, tag, bits: &mut u64| unsafe {
                aot::uvm_aot_view_read(
                    (machine as *mut Machine<'_>).cast(), 0, index,
                    aot::index_flags(2, tag, 0, false, kind), bits,
                )
            };
            assert_eq!(view(machine, 0, 7, 7, &mut bits), OK);
            assert_eq!(bits, wide);
            assert!(machine.registers[2].is_none());
            bits = 77;
            assert_eq!(view(machine, 0, 8, 11, &mut bits), aot::SCALAR_MISMATCH);
            assert_eq!(bits, 77);
            assert_eq!(machine.try_primitive(2, 7), Some(wide));
            for (index, kind) in [
                (-1, 0), (1 << 31, 0), ((1 << 32) - 1, 0), (1 << 32, 0), (wide as i64, 7),
                (i64::MAX, 8), (i64::MIN, 8), (i64::MIN, 7), (-1, 7),
            ] {
                assert_eq!(view(machine, index, kind, 7, &mut bits), TRAP);
                let expected = if kind == 0 {
                    typed::panic::index(index as f64, 1)
                } else {
                    typed::panic::wide_index(crate::primitives::Primitive { kind, bits: index as u64 }, 1)
                };
                assert!(matches!(machine.error.take(), Some(ExecutionError::Trap(msg)) if msg == expected));
                assert_eq!(bits, 77);
                assert_eq!(machine.try_primitive(2, 7), Some(wide));
            }
        });
    }

    #[test]
    fn an_opened_element_stores_what_seq_get_and_seq_at_store() {
        use crate::primitives::Primitive;
        use record_layout::{Layout, LayoutRef};
        let layout = LayoutRef::new(Layout::new(vec![("x".into(), 6), ("y".into(), 9)]).unwrap());
        let constants = [Value::RecordLayout(layout.clone())];
        with_constants(&mut NativeState::default(), &[], &constants, |machine| {
            let word = |kind, bits| Value::primitive(Primitive { kind, bits });
            machine.assign(5, word(6, 0)).unwrap();
            assert_eq!(machine.perform::<55>(4, 219, 1 << 16 | 5), OK);
            for n in [7u64, 8, 9] {
                machine.assign(5, word(6, n)).unwrap();
                machine.push_number(4, 5).unwrap();
            }
            let lanes = machine.registers[4].clone().unwrap();
            let fields = [Some(word(6, 1)), Some(word(9, 0))];
            let record = machine.native.values.new_struct(&layout, &Value::Undefined, &fields, 0).unwrap();
            // An ordinary object can have the same fields. Only an open view admits it.
            let plain = machine.native.values.new_struct(&layout, &Value::Null, &fields, 0).unwrap();
            assert!(matches!((&record, &plain), (Value::Heap(_), Value::Object(_))));
            const OPEN: u32 = 2 << 16 | aot::RECORD_VIEW_OPEN;
            let mut view = |kind, bytes| machine.native.buffers.copy_bytes(&[1u8; 8][..bytes], kind, 0).unwrap();
            let views = [view(1, 8), view(2, 8), view(5, 8), view(5, 0), view(10, 8)];
            let priors = [lanes.clone(), record.clone(), plain.clone(), machine.native.values.new_array(Vec::new(), 0).unwrap(),
                views[2].clone()];
            let mut items = vec![Some(lanes), Some(record), Some(Value::String("text".into())), None, Some(plain)];
            // Both sides can be a scalar, or a text that is shorter, equal or longer.
            items.extend([Value::String("a longer text with its own storage".into()), Value::String("previous".into()),
                Value::Undefined, Value::Null, Value::Bool(true), Value::Number(-0.0), word(9, 0x7fc0_1234)].map(Some));
            items.push(None);
            items.extend(views.map(Some));
            let list = machine.native.values.new_array(items, 0).unwrap();
            machine.assign(0, list).unwrap();
            let mut out = aot::OpenElement { address: std::ptr::null_mut(), length: 1 };
            let indexes = (0..18).chain([u32::MAX, u32::MAX - 5, u32::MAX - 20, 1 << 31]);
            for (index, optional) in indexes.flat_map(|index| [(index, false), (index, true)]) {
                for (kind, prior) in [5u8, 6].into_iter().flat_map(|kind| (0..10).map(move |prior| (kind, prior))) {
                    // The slot is empty, holds text or a reference, or the element itself.
                    let prior = match prior {
                        0 => Value::Undefined,
                        1 => Value::String("previous".into()),
                        2..=6 => priors[prior - 2].clone(),
                        7 => Value::Number(1.5),
                        8 => word(6, 77),
                        _ => Value::Bool(false),
                    };
                    machine.assign(1, word(kind, u64::from(index))).unwrap();
                    machine.assign(2, prior.clone()).unwrap();
                    machine.assign(3, prior.clone()).unwrap();
                    let before = machine.invocation.register_strings;
                    let status = if optional { machine.perform::<83>(2, 0, 1) } else { machine.perform::<81>(2, 0, 1) };
                    let failure = machine.error.take();
                    let charge = machine.invocation.register_strings as isize - before as isize;
                    const WRITE: u32 = aot::OPEN_VIEW | aot::OPEN_WRITE;
                    for want in [0, 2 << 16, OPEN, aot::OPEN_LANES | 6, aot::OPEN_LANES | 9, aot::OPEN_LANES | 10,
                        aot::OPEN_VIEW | 1, aot::OPEN_VIEW | 6, WRITE | 2, WRITE | 5] {
                        machine.assign(3, prior.clone()).unwrap();
                        let before = machine.invocation.register_strings;
                        let flag = if kind == 5 { aot::OPEN_UNSIGNED } else { 0 } | if optional { aot::OPEN_OPTIONAL } else { 0 };
                        let ctx = (machine as *mut Machine<'_>).cast();
                        assert_eq!(unsafe { aot::uvm_aot_seq_get_open(ctx, 3 | flag, 0, index, want, &mut out) }, status);
                        assert_eq!(format!("{:?}", machine.error.take()), format!("{failure:?}"), "{index} {kind}");
                        // Only SEQ_AT counts from the end.
                        let at = if optional && kind == 6 && index as i32 == -1 { 17 } else { index };
                        let found = match (at, want) {
                            (0, want) if want == aot::OPEN_LANES | 6 => 3,
                            // Each kind of byte view reads alike, but only its own window may write.
                            (13 | 14 | 17, want) if want == aot::OPEN_VIEW | 1 => 8,
                            (14, want) if want == WRITE | 2 => 8,
                            (15, want) if want == aot::OPEN_VIEW | 6 || want == WRITE | 5 => 2,
                            _ => 0,
                        };
                        assert_eq!(out.length, found);
                        let record = matches!((index, want), (1, 0x2_0000 | OPEN) | (4, OPEN));
                        assert_eq!(out.address.is_null(), found == 0 && !record, "{index} {want}");
                        // The address is the one a separate view gives.
                        if record { assert_eq!(machine.record_view(3, want), Some(out.address)); }
                        assert_eq!(machine.invocation.register_strings as isize - before as isize, charge);
                        // A trap stores nothing. Any other result is the same value.
                        let (stored, expected) = (&machine.registers[3], &machine.registers[2]);
                        assert!(stored == expected || matches!(stored, Some(Value::Primitive(9, _))));
                        assert_eq!(format!("{stored:?}"), format!("{expected:?}"));
                        if index == 0 && found != 0 { assert_eq!(unsafe { *out.address.cast::<[u32; 3]>() }, [7, 8, 9]); }
                        if at >= 13 && found != 0 { assert_eq!(unsafe { *out.address.cast::<[u8; 8]>() }, [1; 8]); }
                    }
                }
            }
        });
    }

    #[test]
    fn an_opened_field_stores_what_field_get_stores() {
        use crate::primitives::Primitive;
        use record_layout::{Layout, LayoutRef};
        let point = LayoutRef::new(Layout::new(vec![("x".into(), 6)]).unwrap());
        let shape = |keys: [&str; 3]| LayoutRef::new(Layout::new(
            keys.map(|key| (key.into(), if key == "n" { 6 } else { 13 })).to_vec()).unwrap());
        let (ordered, turned) = (shape(["n", "a", "b"]), shape(["b", "n", "a"]));
        let constants = [Value::String("a".into()), Value::String("b".into()), Value::RecordLayout(point.clone())];
        with_constants(&mut NativeState::default(), &[], &constants, |machine| {
            let word = Value::primitive(Primitive { kind: 6, bits: 3 });
            let values = &mut machine.native.values;
            let row = values.new_struct(&point, &Value::Undefined, &[Some(word.clone())], 0).unwrap();
            let list = values.new_array(vec![Some(word.clone())], 0).unwrap();
            let mut view = |kind| machine.native.buffers.copy_bytes(&[1u8; 8], kind, 0).unwrap();
            let held = [view(5), view(2), row, list, Value::String("text".into()), Value::Null, word.clone()];
            let mut owners = vec![Value::Null, held[0].clone(), word.clone()];
            for (n, value) in held.iter().enumerate() {
                let other = held[(n + 1) % held.len()].clone();
                let by_name = |key: &str| Some(match key { "n" => word.clone(), "a" => value.clone(), _ => other.clone() });
                for (layout, keys) in [(&ordered, ["n", "a", "b"]), (&turned, ["b", "n", "a"])] {
                    let record = machine.native.values.new_struct(layout, &Value::Null, &keys.map(by_name), 0).unwrap();
                    owners.push(record);
                }
                // This record has lost its layout.
                let changed = machine.native.values.new_struct(&ordered, &Value::Null, &["n", "a", "b"].map(by_name), 0).unwrap();
                machine.native.values.set_key(&changed, "n", Value::String("dynamic".into()), 0).unwrap();
                owners.push(changed);
            }
            let ctx = (machine as *mut Machine<'_>).cast();
            let mut opened = [0; 5];
            for (owner, prior) in owners.iter().flat_map(|owner| held.iter().chain([owner]).map(move |prior| (owner, prior))) {
                for operand in [2 << 24 | 13 << 16, 3 << 24 | 13 << 16 | 1] {
                    machine.assign(0, owner.clone()).unwrap();
                    machine.assign(2, prior.clone()).unwrap();
                    let before = machine.invocation.register_strings;
                    let status = machine.perform::<73>(2, 0, operand);
                    let failure = format!("{:?}", machine.error.take());
                    let charge = machine.invocation.register_strings as isize - before as isize;
                    const WRITE: u32 = aot::OPEN_VIEW | aot::OPEN_WRITE;
                    for (n, want) in [0, 1 << 16 | aot::RECORD_VIEW_OPEN | 2, aot::OPEN_VIEW | 6, WRITE | 5, WRITE | 2].into_iter().enumerate() {
                        machine.assign(3, prior.clone()).unwrap();
                        let before = machine.invocation.register_strings;
                        let mut out = aot::OpenElement { address: std::ptr::null_mut(), length: 1 };
                        assert_eq!(unsafe { aot::uvm_aot_field_get_open(ctx, 3, 0, operand as u32, want, &mut out) }, status);
                        assert_eq!(format!("{:?}", machine.error.take()), failure);
                        assert_eq!(format!("{:?}", machine.registers[3]), format!("{:?}", machine.registers[2]));
                        assert_eq!(machine.invocation.register_strings as isize - before as isize, charge);
                        // A separate request finds the same window.
                        let mut length = 0;
                        let address = match n {
                            _ if n == 0 || status != OK => std::ptr::null_mut(),
                            1 => machine.record_view(3, want).unwrap_or(std::ptr::null_mut()),
                            2 => unsafe { aot::uvm_aot_machine_view_window(ctx, 3, 6, &mut length) }.cast_mut(),
                            _ => unsafe { aot::uvm_aot_numeric_window(ctx, 3, want & 255, &mut length) },
                        };
                        assert_eq!((out.address, out.length), (address, if address.is_null() { 0 } else { length }));
                        opened[n] += usize::from(!address.is_null());
                    }
                }
            }
            assert!(opened[0] == 0 && opened[1..].iter().all(|&count| count > 0), "{opened:?}");
        });
    }

    #[test]
    fn a_native_push_stores_what_seq_op_stores() {
        use crate::primitives::Primitive;
        let word = |kind: u8, bits: u64| match kind {
            10 => Value::Number(f64::from_bits(bits)),
            kind => Value::primitive(Primitive { kind, bits }),
        };
        let bits = |kind: u8| match kind {
            1 | 2 => 0xfe,
            3 | 4 => 0xfffe,
            5 | 6 | 9 => 0x7fc0_1234,
            _ => 0x7ff8_0000_0000_1234u64,
        };
        with_accounting_machine(&mut NativeState::default(), &[], |machine| {
            for list in 1..=10u8 {
                for kind in 1..=10u8 {
                    let mut lists = [0, 1].map(|target| {
                        // An f64 list takes its length and the others their kind.
                        let (operation, input) = if list == 10 { (212, word(6, 0)) } else { (219, word(list, 0)) };
                        machine.assign(5, input).unwrap();
                        assert_eq!(machine.perform::<55>(target, operation, 1 << 16 | 5), OK);
                        target
                    }).into_iter();
                    let (checked, native) = (lists.next().unwrap(), lists.next().unwrap());
                    // Truncation of a wider ABI kind must never turn a bad
                    // request into a valid push. Both lists stay empty here.
                    if list == kind {
                        let ctx = (machine as *mut Machine<'_>).cast();
                        let invalid = u32::from(kind) + 256;
                        assert_ne!(unsafe { aot::uvm_aot_seq_push_bits(ctx, native as u32, invalid, bits(kind)) }, OK);
                        assert!(machine.error.take().is_some());
                    }
                    machine.assign(5, word(kind, bits(kind))).unwrap();
                    let status = machine.perform::<84>(2, checked, 1 << 16 | 6);
                    let failure = format!("{:?}", machine.error.take());
                    let ctx = (machine as *mut Machine<'_>).cast();
                    let pushed = unsafe { aot::uvm_aot_seq_push_bits(ctx, native as u32, kind.into(), bits(kind)) };
                    assert_eq!((pushed, format!("{:?}", machine.error.take())), (status, failure), "{list} {kind}");
                    assert_eq!(status == OK, list == kind);
                    for index in [0, 1] {
                        machine.assign(4, word(6, index)).unwrap();
                        let read = [checked, native].map(|owner| {
                            let status = machine.perform::<81>(3, owner, 4);
                            // Formatting a NaN would hide a change to its payload.
                            let lane = (status == OK).then(|| match machine.registers[3].as_ref().unwrap() {
                                Value::Number(n) => (10, n.to_bits()),
                                Value::Primitive(k, bits) => (*k, bits.0),
                                _ => panic!("expected a numeric lane"),
                            });
                            (status, machine.error.take().is_some(), lane)
                        });
                        assert_eq!(read[0], read[1]);
                        assert_eq!(read[0].0 == OK, list == kind && index == 0);
                        if read[0].0 == OK { assert_eq!(read[0].2, Some((kind, bits(kind)))); }
                    }
                }
            }
            // Any other receiver traps like the checked operation.
            machine.assign(0, Value::String("text".into())).unwrap();
            machine.assign(5, word(6, 1)).unwrap();
            let status = machine.perform::<84>(2, 0, 1 << 16 | 6);
            let failure = format!("{:?}", machine.error.take());
            let ctx = (machine as *mut Machine<'_>).cast();
            assert_eq!(unsafe { aot::uvm_aot_seq_push_bits(ctx, 0, 6, 1) }, status);
            assert_ne!(status, OK);
            assert_eq!(format!("{:?}", machine.error.take()), failure);
        });
    }

    #[test]
    fn scalar_index_i64_at_keeps_signed_relative_and_unsigned_out_of_range_distinct() {
        with_accounting_machine(&mut NativeState::default(), &[], |machine| {
            let list = machine.native.values.new_array(vec![Some(Value::Bool(true))], 0).unwrap();
            machine.assign(0, list).unwrap();
            let mut bits = 0;
            let at = |machine: &mut Machine<'_>, kind, bits: &mut u64| unsafe {
                aot::uvm_aot_sequence_read(
                    (machine as *mut Machine<'_>).cast(), 0, -1,
                    aot::index_flags(2, 12 | aot::SCALAR_OPTIONAL, 0, false, kind), bits,
                )
            };
            assert_eq!(at(machine, 8, &mut bits), OK);
            assert_eq!(bits, 1);
            assert_eq!(at(machine, 7, &mut bits), aot::SCALAR_NULLISH);
            assert_eq!(bits, 1);
            assert!(machine.is_undefined(2));
        });
    }

    #[test]
    fn scalar_index_dataview_checks_endian_and_offset_before_returning_number_bits() {
        with_accounting_machine(&mut NativeState::default(), &[], |machine| {
            let view = machine.native.buffers.copy_bytes(&[4, 1, 2], 10, 0).unwrap();
            machine.assign(0, view).unwrap();
            let mut bits = 0;
            for (offset, little, status, expected) in [
                (1, true, OK, 513.0f64), (1, false, OK, 258.0),
                (2, true, TRAP, 258.0),
            ] {
                let result = unsafe {
                    aot::uvm_aot_dataview_get(
                        (machine as *mut Machine<'_>).cast(), 0, offset,
                        aot::index_flags(2, 11, 3, little, 0), &mut bits,
                    )
                };
                assert_eq!(result, status);
                assert_eq!(bits, expected.to_bits());
                assert!(machine.registers[2].is_none());
            }
            assert!(matches!(machine.error.take(), Some(ExecutionError::Trap(msg)) if msg == "numeric buffer offset is out of bounds"));
        });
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
            assert_eq!(machine.invocation.register_strings, 0);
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
                    - machine.invocation.register_strings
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
    fn cached_accounting_keeps_cell_reads_and_charges_cell_writes() {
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
                // A write may retain a new payload and must charge it at once.
                assert_eq!(machine.perform::<39>(0, 1, 0), OK);
                assert_eq!(machine.retained_storage, cached.map(|bytes| bytes + 6));
                assert!(machine.retained_storage >= Some(machine.native.owner_retained_storage_bytes()));
            });
        }
    }

    #[cfg(not(target_os = "espidf"))]
    #[test]
    fn verified_leaf_move_preserves_quota_old_roots_and_aliases() {
        let mut f = function(vec![instruction(3, 1, 0, 0), instruction(16, 1, 0, 0)], 16);
        f.arity = 2;
        f.register_reps = Some(vec![typed::Rep::Dyn; 16].into_boxed_slice());
        f.prepare_final_moves();
        assert_eq!(f.move_operand(0), aot::MOVE_LAST_LEAF);
        for path in ["interpreter", "v9", "copy"] {
            for short in [0, 1] {
                let mut native = NativeState::default();
                let old = native.values.new_object(None, 0).unwrap();
                let Value::Object(root) = &old else { panic!() };
                let weak = Rc::downgrade(root);
                with_function(&mut native, &[], &[], std::slice::from_ref(&f), |m| {
                    let bytes: Rc<[u8]> = Rc::from([1, 2, 3, 4]);
                    m.assign(0, Value::Buffer(bytes.clone())).unwrap();
                    m.assign(1, old).unwrap();
                    *m.live_strings = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes() - 8 + short;
                    let status = if path == "interpreter" {
                        m.interpret()
                    } else {
                        let flag = if path == "v9" { f.move_operand(0) } else { 0 };
                        let ctx = (m as *mut Machine<'_>).cast();
                        // SAFETY: same active frame and operands as the verified body.
                        unsafe {
                            let status = aot::uvm_aot_move(ctx, 1, 0, flag as u32);
                            if status == OK { aot::uvm_aot_return(ctx, 1) } else { status }
                        }
                    };
                    if short != 0 {
                        assert_eq!(status, TRAP);
                        assert_eq!(m.invocation.register_strings, 4);
                        assert!(weak.upgrade().is_some());
                        assert!(matches!(&m.registers[0], Some(Value::Buffer(root)) if Rc::ptr_eq(root, &bytes)));
                        assert!(matches!(&m.error, Some(ExecutionError::Trap(e)) if e.contains("4 MiB")));
                    } else {
                        assert_eq!(status, OK);
                        assert_eq!(m.invocation.register_strings, 8);
                        assert!(weak.upgrade().is_none());
                        assert!(matches!(&m.returned, Some(Value::Buffer(root)) if Rc::ptr_eq(root, &bytes)));
                        assert_eq!(Rc::strong_count(&bytes), if path == "copy" { 3 } else { 2 });
                    }
                });
            }
        }
    }

    #[cfg(not(target_os = "espidf"))]
    #[test]
    fn verified_leaf_moves_keep_views_pinned_and_leave_graph_roots_in_place() {
        let mut f = function(vec![
            instruction(3, 1, 0, 0),
            instruction(69, 2, 1, 0),
            instruction(16, 2, 0, 0),
        ], 16);
        f.arity = 1;
        f.register_reps = Some(vec![typed::Rep::Dyn; 16].into_boxed_slice());
        f.prepare_final_moves();
        for pc in 0..2 {
            assert_eq!(f.move_operand(pc), aot::MOVE_LAST_LEAF);
        }
        for aot in [false, true] {
            for kind in ["view", "record", "list", "graph"] {
                let mut native = NativeState::default();
                let value = match kind {
                    "view" => native.buffers.copy_bytes(&[7, 8], 1, 0).unwrap(),
                    "record" => {
                        let layout = record_layout::Layout::new(vec![("x".into(), 11)]).unwrap();
                        native.values.new_struct(
                            &record_layout::LayoutRef::new(layout), &Value::Undefined, &[Some(Value::Number(42.0))], 0,
                        ).unwrap()
                    }
                    "list" => native.values.operation(212, &[&Value::Number(2.0)], 0).unwrap(),
                    _ => native.values.new_object(None, 0).unwrap(),
                };
                let weak = match &value {
                    Value::ByteView(v) => Some(Rc::downgrade(v)),
                    _ => None,
                };
                let charge = native.retained_storage_bytes();
                with_function(&mut native, &[], &[], std::slice::from_ref(&f), |m| {
                    m.assign(0, value).unwrap();
                    let original = m.byte_window(0);
                    assert_eq!(original.is_some(), kind == "view");
                    let status = if aot {
                        let ctx = (m as *mut Machine<'_>).cast();
                        // SAFETY: these are the same verified operations as above.
                        unsafe {
                            assert_eq!(aot::uvm_aot_move(ctx, 1, 0, f.move_operand(0) as u32), OK);
                            assert_eq!(aot::uvm_aot_move(ctx, 2, 1, f.move_operand(1) as u32), OK);
                            aot::uvm_aot_return(ctx, 2)
                        }
                    } else {
                        m.interpret()
                    };
                    assert_eq!(status, OK);
                    assert_eq!(m.native.retained_storage_bytes(), charge);
                    assert_eq!(buffers::byte_window(m.returned.as_ref().unwrap()), original);
                    for slot in &m.registers[..2] {
                        assert_eq!(slot.is_none(), kind != "graph");
                        if kind == "graph" {
                            assert_eq!(slot, &m.returned);
                        }
                    }
                    if let Some(weak) = &weak {
                        assert_eq!(weak.strong_count(), 1);
                    }
                });
                if let Some(weak) = weak {
                    assert!(weak.upgrade().is_none());
                }
                assert_eq!(native.retained_storage_bytes(), 0);
            }
        }
    }

    #[cfg(not(target_os = "espidf"))]
    #[test]
    fn verified_string_move_transfers_allocation_with_identical_quota_traps() {
        use aot::{uvm_aot_const, uvm_aot_move, uvm_aot_return, uvm_aot_tick};
        let mut f = function(vec![
            instruction(3, 1, 0, 0),
            instruction(0, 2, 0, 0),
            instruction(16, 1, 0, 0),
        ], 16);
        f.arity = 1;
        f.register_reps = Some(vec![typed::Rep::String; 16].into_boxed_slice());
        f.prepare_final_moves();
        assert!(f.transfers_string(0));
        for path in ["interpreter", "v9", "copy"] {
            // Shorter texts lie inside their slot and share no record.
            const TEXT: &str = "an owned text";
            let first = 2 * TEXT.len() - 1;
            for available in first..=first + 2 {
                let mut native = NativeState::default();
                let constants = [Value::String("x".into())];
                with_function(&mut native, &[], &constants, std::slice::from_ref(&f), |m| {
                    let text = crate::Str::from(TEXT);
                    let ptr = text.as_ptr();
                    m.assign(0, Value::String(text)).unwrap();
                    m.assign(1, Value::String("z".into())).unwrap();
                    *m.live_strings = MAX_STRING_STORAGE_BYTES - available;
                    let status = if path == "interpreter" {
                        m.interpret()
                    } else {
                        let flag = if path == "v9" { aot::MOVE_LAST_STRING } else { 0 };
                        let ctx = (m as *mut Machine<'_>).cast();
                        // Mirror the strict AOT body using the exported operations.
                        unsafe {
                            let mut status = OK;
                            for pc in 0..3 {
                                assert_eq!(uvm_aot_tick(ctx, 0, pc), OK);
                                status = match pc {
                                    0 => uvm_aot_move(ctx, 1, 0, flag as u32),
                                    1 => uvm_aot_const(ctx, 2, 0, 0),
                                    _ => uvm_aot_return(ctx, 1),
                                };
                                if status != OK { break; }
                            }
                            status
                        }
                    };
                    if available < first + 2 {
                        assert_eq!(status, TRAP);
                        assert_eq!(m.failure_pc(), available - first);
                        assert!(matches!(&m.error, Some(ExecutionError::Trap(e)) if e.contains("4 MiB")));
                    } else {
                        assert_eq!(status, OK);
                        let Some(Value::String(result)) = &m.returned else { panic!("missing result") };
                        assert_eq!(result, TEXT);
                        assert_eq!(result.as_ptr(), ptr); // Copies also share immutable UTF-8.
                    }
                    assert_eq!(m.invocation.register_strings, if available == first { TEXT.len() + 1 } else { available });
                    if available == first {
                        assert_eq!(m.registers[1], Some(Value::String("z".into())));
                        assert!(matches!(&m.registers[0], Some(Value::String(s)) if s.as_ptr() == ptr));
                    } else {
                        assert_eq!(m.registers[0].is_none(), path != "copy");
                    }
                });
            }
        }
    }

    #[cfg(not(target_os = "espidf"))]
    #[test]
    fn verified_string_move_into_opaque_slot_drops_previous_root_only_on_success() {
        let mut f = function(vec![instruction(69, 1, 0, 0), instruction(16, 1, 0, 0)], 16);
        f.arity = 2;
        let mut reps = vec![typed::Rep::Dyn; 16];
        reps[0] = typed::Rep::String;
        f.register_reps = Some(reps.into_boxed_slice());
        f.prepare_final_moves();
        assert!(f.transfers_string(0));
        for path in ["interpreter", "v9", "copy"] {
            for short in [0, 1] {
                let mut native = NativeState::default();
                let old = native.values.new_object(None, 0).unwrap();
                let Value::Object(root) = &old else { panic!() };
                let weak = Rc::downgrade(root);
                with_function(&mut native, &[], &[], std::slice::from_ref(&f), |m| {
                    const TEXT: &str = "é, moved";
                    let text = crate::Str::from(TEXT);
                    let ptr = text.as_ptr();
                    m.assign(0, Value::String(text)).unwrap();
                    m.assign(1, old).unwrap();
                    *m.live_strings = MAX_STRING_STORAGE_BYTES - m.native.retained_storage_bytes() - 2 * TEXT.len() + short;
                    let status = if path == "interpreter" {
                        m.interpret()
                    } else {
                        let ctx = (m as *mut Machine<'_>).cast();
                        let flag = if path == "v9" { aot::MOVE_LAST_STRING } else { 0 };
                        unsafe {
                            let status = aot::uvm_aot_move(ctx, 1, 0, flag as u32);
                            if status == OK { aot::uvm_aot_return(ctx, 1) } else { status }
                        }
                    };
                    if short != 0 {
                        assert_eq!(status, TRAP);
                        assert_eq!(m.invocation.register_strings, TEXT.len());
                        assert!(weak.upgrade().is_some());
                        assert!(matches!(&m.registers[0], Some(Value::String(s)) if s.as_ptr() == ptr));
                    } else {
                        assert_eq!(status, OK);
                        assert_eq!(m.invocation.register_strings, 2 * TEXT.len());
                        assert!(weak.upgrade().is_none());
                        let Some(Value::String(result)) = &m.returned else { panic!() };
                        assert_eq!(result, TEXT);
                        assert_eq!(result.as_ptr(), ptr); // Copies also share immutable UTF-8.
                    }
                });
            }
        }
    }

    #[test]
    fn immediate_await_respects_initial_suspension_and_the_owner_job_limit() {
        let mut code = vec![instruction(42, 0, 0, 0); 1026];
        code.push(instruction(16, 0, 0, 0));
        let mut f = function(code, 1);
        f.arity = 1;
        f.is_async = true;
        let mut package = crate::tests::fixture();
        package.functions = vec![f];
        unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
            use crate::aot::*;
            for pc in uvm_aot_resume_pc(ctx)..=1026 {
                let tick = uvm_aot_tick(ctx, 0, pc);
                if tick != OK { return tick; }
                if pc == 1026 { return uvm_aot_return(ctx, 0); }
                let status = uvm_aot_await(ctx, 0, 0, aot::AWAIT_READY_ONLY as u32);
                if status == aot::SCALAR_DECLINED {
                    return uvm_aot_await(ctx, 0, 0, 0);
                }
                if status != OK { return status; }
            }
            TRAP
        }
        let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
        for compiled in [None, Some(&abi)] {
            let mut native = NativeState::default();
            let mut metrics = Metrics::default();
            execute_arguments(
                &package.functions, 0, &[Value::Number(-0.0)], &[], &[], &mut [], &mut [],
                0, &mut metrics, &mut 0, &mut native, &package.assets, compiled,
            ).unwrap();
            assert_eq!(native.asynchronous.tasks[0].pc, 1);
            let completion = native.asynchronous.tasks[0].completion.clone();
            poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, compiled).unwrap();
            assert_eq!(native.asynchronous.tasks.len(), 1);
            assert_eq!(native.asynchronous.tasks[0].pc, 1025);
            assert!(matches!(async_state::settlement(&completion), async_state::Settlement::Pending));
            poll(&package, &mut [], &mut [], 0, &mut metrics, &mut 0, &mut native, compiled).unwrap();
            assert!(native.asynchronous.tasks.is_empty());
            assert!(matches!(async_state::settlement(&completion),
                async_state::Settlement::Fulfilled(Value::Number(n)) if n.to_bits() == (-0.0f64).to_bits()));
        }
    }

    #[test]
    fn sparse_await_preserves_high_registers_and_exact_resume_quota_in_both_engines() {
        // Fulfilment overwrites r255, rejection overwrites r254. The other
        // payload survives and must still be charged when the MOVE copies it.
        let mut f = function(vec![
            instruction(0, 254, 0, 0),
            instruction(0, 255, 1, 0),
            instruction(42, 255, 0, 0),
            instruction(3, 1, 254, 0),
            instruction(16, 1, 0, 0),
            instruction(3, 1, 255, 0),
            instruction(16, 1, 0, 0),
        ], 256);
        f.arity = 1;
        f.is_async = true;
        f.handlers.push(crate::Handler { start: 2, end: 3, catch_pc: 5, register: 254 });
        prepare_handlers(&mut f).unwrap();
        verify_function_full(&f, 2, 0, None, 1, &[None], &[]).unwrap();
        let mut package = crate::tests::fixture();
        package.functions = vec![f];
        package.constants = vec![Value::String("éé".into()), Value::String("catch".into())];
        // Trusted native fixture with the same instructions and resume PCs.
        unsafe extern "C" fn entry(ctx: *mut Context) -> i32 {
            use crate::aot::*;
            for pc in uvm_aot_resume_pc(ctx)..7 {
                let tick = uvm_aot_tick(ctx, 0, pc);
                if tick != OK { return tick; }
                let status = match pc {
                    0 | 1 => uvm_aot_const(ctx, 254 + pc, pc, 0),
                    2 => return uvm_aot_await(ctx, 255, 0, 0),
                    3 => uvm_aot_move(ctx, 1, 254, 0),
                    5 => uvm_aot_move(ctx, 1, 255, 0),
                    _ => return uvm_aot_return(ctx, 1),
                };
                if status != OK { return status; }
            }
            TRAP
        }
        let abi = unsafe { CompiledProgram::new(0, vec![entry]) };
        for compiled in [None, Some(&abi)] {
            for pending in [false, true] {
                for (reject, pc, expected) in [(false, 3, "éé"), (true, 5, "catch")] {
                    for short in [0, 1] {
                        let mut native = NativeState::default();
                        let waiting = native.asynchronous.promise().unwrap();
                        let settle = || async_state::settle(&waiting, Value::String("r".into()), reject);
                        if !pending { settle(); }
                        let mut metrics = Metrics::default();
                        execute_arguments(
                            &package.functions, 0, &[Value::Promise(waiting.clone())],
                            &[], &package.constants, &mut [], &mut [], 0, &mut metrics,
                            &mut 0, &mut native, &package.assets, compiled,
                        ).unwrap();
                        let task = &native.asynchronous.tasks[0];
                        let completion = task.completion.clone();
                        assert_eq!(matches!(&task.registers, async_state::SavedRegisters::Sparse { .. }), pending);
                        assert_eq!(native.asynchronous.storage_bytes(), 9 + usize::from(!pending));
                        if pending { settle(); }
                        // The result "r" lives once in the promise and once
                        // in the resumed register. All charges use UTF-8 bytes.
                        let mut live = MAX_STRING_STORAGE_BYTES - 2 - 2 * expected.len() + short;
                        let result = poll(&package, &mut [], &mut [], 0, &mut metrics, &mut live, &mut native, compiled);
                        assert!(native.asynchronous.tasks.is_empty());
                        if short == 0 {
                            result.unwrap();
                            assert!(matches!(async_state::settlement(&completion),
                                async_state::Settlement::Fulfilled(Value::String(s)) if s == expected));
                        } else {
                            let failure = result.unwrap_err();
                            assert_eq!(failure.pc, pc);
                            assert!(matches!(failure.error, ExecutionError::Trap(s) if s.contains("4 MiB")));
                        }
                    }
                }
            }
        }
    }

    #[cfg(not(target_os = "espidf"))]
    #[test]
    fn transferred_string_charge_survives_nested_call_and_its_unwind() {
        use crate::aot::*;
        let mut caller = function(vec![
            instruction(3, 1, 0, 0),
            instruction(33, 2, 1, (1 << 16) | 1),
            instruction(16, 1, 0, 0),
            instruction(16, 3, 0, 0),
        ], 16);
        caller.arity = 1;
        caller.handlers.push(crate::Handler { start: 1, end: 2, catch_pc: 3, register: 3 });
        prepare_handlers(&mut caller).unwrap();
        verify_function_full(&caller, 1, 0, None, 1, &[None, Some(1)], &[]).unwrap();
        let mut reps = vec![typed::Rep::Dyn; 16];
        reps[0..2].fill(typed::Rep::String);
        caller.register_reps = Some(reps.into_boxed_slice());
        caller.prepare_final_moves();
        assert!(caller.transfers_string(0));
        let mut child = function(vec![instruction(0, 1, 0, 0), instruction(27, 1, 0, 0)], 2);
        child.arity = 1;
        let functions = [caller, child];
        let constants = [Value::String("x".into())];
        for flag in [0, MOVE_LAST_STRING as u32] {
            for available in 14..=16 {
                let mut native = NativeState::default();
                with_function(&mut native, &[], &constants, &functions, |m| {
                    m.assign(0, Value::String("owned".into())).unwrap();
                    *m.live_strings = MAX_STRING_STORAGE_BYTES - available;
                    let ctx = (m as *mut Machine<'_>).cast();
                    // Synchronous caller keeps the ten-byte logical charge
                    // even if the source String allocation has moved away.
                    unsafe {
                        assert_eq!(uvm_aot_move(ctx, 1, 0, flag), OK);
                        assert_eq!(m.invocation.register_strings, 10);
                        let status = uvm_aot_prepare_call(ctx, 1, 2, (1 << 16) | 1);
                        if available == 14 {
                            assert_eq!(status, TRAP);
                            assert!(m.suspended.is_empty());
                            return;
                        }
                        assert_eq!(status, OK);
                        assert_eq!((m.suspended_strings, m.invocation.register_strings), (10, 5));
                        let status = uvm_aot_const(ctx, 1, 0, 0);
                        let status = if status == OK { uvm_aot_throw(ctx, 1) } else { status };
                        let status = uvm_aot_finish_call(ctx, status);
                        assert_eq!((m.suspended_strings, m.invocation.register_strings), (0, 10));
                        if available == 15 {
                            assert_eq!(status, TRAP);
                        } else {
                            assert_eq!(status, THROWN);
                            assert_eq!(uvm_aot_catch(ctx, 3), OK);
                            assert_eq!(m.invocation.register_strings, 11);
                            assert_eq!(m.registers[3], Some(Value::String("x".into())));
                        }
                    }
                });
            }
        }
    }

    #[test]
    fn repeated_text_writes_preserve_storage_and_change_only_on_new_bytes() {
        let mut native = NativeState::default();
        with_constants(&mut native, &[], &[Value::String("hé".into())], |m| {
            let ptr = |m: &Machine<'_>, r: usize| match &m.registers[r] {
                Some(Value::String(text)) => text.as_ptr(),
                _ => panic!("missing text"),
            };
            m.operation::<0>(0, 0, 0).unwrap();
            m.operation::<3>(1, 0, 0).unwrap();
            m.operation::<4>(2, 0, 1).unwrap();
            let first = [ptr(m, 0), ptr(m, 1), ptr(m, 2)];
            m.operation::<0>(0, 0, 0).unwrap();
            m.operation::<3>(1, 0, 0).unwrap();
            m.operation::<4>(2, 0, 1).unwrap();
            assert_eq!(first, [ptr(m, 0), ptr(m, 1), ptr(m, 2)]);
            assert_eq!(m.invocation.register_strings, 12);
            m.assign(0, Value::String("new".into())).unwrap();
            m.operation::<3>(1, 0, 0).unwrap();
            m.operation::<4>(2, 0, 1).unwrap();
            assert_eq!(m.registers[2], Some(Value::String("newnew".into())));
            m.assign(3, Value::Number(42.0)).unwrap();
            m.operation::<4>(2, 2, 3).unwrap();
            assert_eq!(m.registers[2], Some(Value::String("newnew42".into())));
            assert_eq!(m.invocation.register_strings, 14);
            m.assign(0, Value::String("x".repeat(MAX_STRING_BYTES).into())).unwrap();
            assert!(m.operation::<4>(2, 0, 1).is_err());
            assert_eq!(m.registers[2], Some(Value::String("newnew42".into())));
        });
    }

    #[test]
    fn cached_accounting_cell_reads_still_charge_copied_strings() {
        let mut native = NativeState::default();
        let _roots = almost_full(&mut native, 6000);
        let cell = native
            .asynchronous
            .cell(Value::String("x".repeat(4000).into()))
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
    fn native_clock_reads_preserve_samples_and_trap_before_publishing_on_failure() {
        use crate::platform::{HardwareDescription, PlatformHardware};
        use std::cell::RefCell;
        use std::rc::Rc;
        struct Clock(Rc<RefCell<Vec<&'static str>>>);
        impl PlatformHardware for Clock {
            fn configure(&mut self, _: &HardwareDescription) -> Result<()> { unreachable!() }
            fn gpio_read(&mut self, _: u16) -> Result<bool> { unreachable!() }
            fn gpio_write(&mut self, _: u16, _: bool) -> Result<()> { unreachable!() }
            fn serial_write(&mut self, _: u8, _: &[u8]) -> Result<()> { unreachable!() }
            fn shutdown(&mut self) {}
            fn wall_time_ms(&mut self) -> Result<f64> {
                let mut events = self.0.borrow_mut();
                events.push("wall");
                if events.len() == 5 { return Err("wall clock unavailable".into()); }
                Ok(-1_234.0)
            }
            fn monotonic_us(&mut self) -> Result<f64> {
                self.0.borrow_mut().push("mono");
                Ok(9_876_543.0)
            }
        }
        for compiled in [false, true] {
            let events = Rc::new(RefCell::new(Vec::new()));
            let mut native = NativeState::default();
            native.platform = Some(Rc::new(RefCell::new(Box::new(Clock(events.clone())))));
            with_accounting_machine(&mut native, &[native::Import::ClockMicroseconds], |m| {
                m.assign(0, Value::String("old".into())).unwrap();
                let mut sample = 0;
                for (pc, op) in [48, 49, 35, 48, 48].into_iter().enumerate() {
                    m.set_failure(0, pc);
                    let reg = usize::from(pc == 4);
                    let status = if compiled {
                        sample = 42;
                        let ctx = (m as *mut Machine<'_>).cast();
                        let flags = aot::CLOCK_POLL | if op == 48 { aot::CLOCK_WALL } else { 0 };
                        let status = unsafe { aot::uvm_aot_clock_i64(ctx, flags, &mut sample) };
                        if status == OK {
                            if pc == 0 {
                                assert!(matches!(m.registers[reg], Some(Value::String(_))));
                            }
                            unsafe { aot::uvm_aot_set_number(ctx, reg as u32, sample as f64) }
                        } else {
                            status
                        }
                    } else {
                        match op {
                            48 => m.perform::<48>(reg, 0, 0),
                            49 => m.perform::<49>(reg, 0, 0),
                            _ => m.perform::<35>(reg, 0, 0),
                        }
                    };
                    if pc == 4 {
                        assert_eq!(status, TRAP);
                        assert_eq!(m.failure_pc(), pc);
                        assert!(matches!(&m.error, Some(ExecutionError::Trap(e)) if e == "wall clock unavailable"));
                        assert!(m.registers[reg].is_none());
                        if compiled { assert_eq!(sample, 42); }
                    } else {
                        assert_eq!(status, OK);
                        let expected = if op == 48 { -1_234.0 } else { 9_876_543.0 };
                        assert_eq!(m.registers[reg], Some(Value::Number(expected)));
                        assert_eq!(m.invocation.register_strings, 0);
                        if compiled { assert_eq!(sample as f64, expected); }
                    }
                }
            });
            assert_eq!(*events.borrow(), ["wall", "mono", "mono", "wall", "wall"]);
        }
    }

    #[test]
    fn clock_samples_are_exact_or_trap_at_the_original_pc_in_both_executors() {
        use crate::platform::{ClockHook, HardwareDescription, PlatformHardware};
        use std::{cell::RefCell, rc::Rc};
        struct Sample(f64);
        impl PlatformHardware for Sample {
            fn configure(&mut self, _: &HardwareDescription) -> Result<()> { unreachable!() }
            fn gpio_read(&mut self, _: u16) -> Result<bool> { unreachable!() }
            fn gpio_write(&mut self, _: u16, _: bool) -> Result<()> { unreachable!() }
            fn serial_write(&mut self, _: u8, _: &[u8]) -> Result<()> { unreachable!() }
            fn shutdown(&mut self) {}
            fn wall_time_ms(&mut self) -> Result<f64> { Ok(self.0) }
            fn monotonic_us(&mut self) -> Result<f64> { Ok(self.0) }
        }

        const LIMIT: f64 = 8_640_000_000_000_000.0;
        for (wall, value, valid) in [
            (false, 0.0, true),
            (false, 2_147_483_648.0, true),
            (false, 4_294_967_296.0, true),
            (false, 9_007_199_254_740_991.0, true),
            (false, 9_007_199_254_740_992.0, false),
            (false, -1.0, false),
            (false, 123.5, false),
            (false, f64::INFINITY, false),
            (false, f64::NAN, false),
            (true, -LIMIT, true),
            (true, LIMIT, true),
            (true, -LIMIT - 1.0, false),
            (true, LIMIT + 1.0, false),
            (true, -7.25, false),
        ] {
            for compiled in [false, true] {
                let mut native = NativeState::default();
                native.platform = Some(Rc::new(RefCell::new(Box::new(Sample(value)))));
                with_accounting_machine(&mut native, &[], |m| {
                    m.set_failure(0, 7);
                    let mut result = 123;
                    let status = if compiled {
                        let flags = aot::CLOCK_POLL | if wall { aot::CLOCK_WALL } else { 0 };
                        let ctx = (m as *mut Machine<'_>).cast();
                        unsafe { aot::uvm_aot_clock_i64(ctx, flags, &mut result) }
                    } else if wall {
                        m.perform::<48>(0, 0, 0)
                    } else {
                        m.perform::<49>(0, 0, 0)
                    };
                    if !valid {
                        assert_eq!(status, TRAP);
                        assert_eq!(m.failure_pc(), 7);
                        assert!(matches!(&m.error, Some(ExecutionError::Trap(e))
                            if e == "platform clock returned an out-of-range value"));
                        assert_eq!(result, 123);
                        assert!(m.registers[0].is_none());
                    } else {
                        assert_eq!(status, OK);
                        if compiled {
                            assert_eq!(result as f64, value);
                            assert!(m.registers[0].is_none());
                        } else {
                            assert_eq!(m.registers[0], Some(Value::Number(value)));
                        }
                    }
                });
            }
        }

        let mut native = NativeState::default();
        native.clock_hook = Some(ClockHook { monotonic: || 1 << 53, wall: || i64::MIN });
        assert!(native.monotonic_us_i64().is_err());
        assert!(native.wall_time_ms().is_err());
        native.clock_hook = Some(ClockHook { monotonic: || 1 << 32, wall: || -42 });
        assert_eq!(native.monotonic_us().unwrap(), 4_294_967_296.0);
        assert_eq!(native.wall_time_ms_i64().unwrap(), -42);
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
                        .assign(3, Value::String("x".repeat(2000).into()))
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
                machine.assign(0, Value::String("x".repeat(1500).into())).unwrap();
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
                text: Default::default(),
                style: Default::default(),
                style_revision: 0,
                visible: None,
                progress: None,
                enabled: true,
                control: Some(
                    widgets::parse(16, &tests_package::control::canvas2d(4, 32, 32)).unwrap(),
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
                Value::String("x".repeat(2000).into()),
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
                Value::String("x".repeat(2000).into()),
                Value::Undefined,
                Value::String("y".repeat(4000).into()),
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
    fn machine_list_direct_push_and_length_are_i32() {
        let mut native = NativeState::default();
        let mut f = function(vec![instruction(16, 0, 0, 0)], 16);
        f.machine_numbers = true;
        with_function(&mut native, &[], &[], &[f], |m| {
            let value = |kind, bits| Value::primitive(primitives::Primitive::new(kind, bits).unwrap());
            m.assign(0, value(7, 0)).unwrap();
            m.value_operation(1, 219, 1 << 16).unwrap();
            m.assign(0, value(7, u64::MAX)).unwrap();
            m.operation::<84>(2, 1, 0x10001).unwrap();
            m.operation::<84>(3, 1, 0).unwrap();
            assert_eq!(m.registers[2], Some(value(6, 1)));
            assert_eq!(m.registers[3], Some(value(6, 1)));
            m.assign(4, value(6, 0)).unwrap();
            m.operation::<81>(5, 1, 4).unwrap();
            assert_eq!(m.registers[5], Some(value(7, u64::MAX)));
        });
    }

    #[test]
    fn dense_push_checks_pressure_and_actual_growth_before_mutation() {
        let mut native = NativeState::default();
        let list = native.values.operation(212, &[], 0).unwrap();
        with_accounting_machine(&mut native, &[], |machine| {
            machine.assign(0, list.clone()).unwrap();
            machine.assign(1, Value::Number(42.0)).unwrap();
            let before = machine.native.owner_retained_storage_bytes();
            assert_eq!(machine.perform::<84>(2, 0, 0x10002), OK);
            assert_eq!(machine.retained_storage, Some(before + 8));
            let Value::List(ref items) = list else { unreachable!() };
            assert_eq!(items.pop(), Value::Number(42.0));
            assert!(machine.list_pair_room(true));
            assert_eq!(machine.retained_storage, Some(before + 8));
            assert_eq!(items.len(), 0);
            *machine.live_strings = MAX_STRING_STORAGE_BYTES * 3 / 4 - before - 16;
            assert!(!machine.list_pair_room(true), "transient element reaches collection pressure");
            // The cached bound still includes the popped element. At the
            // boundary an exact check must allow one push and reject the next.
            *machine.live_strings = MAX_STRING_STORAGE_BYTES - before - 8;
            assert!(!machine.list_pair_room(true));
            assert_eq!(machine.push_number(0, 1).unwrap(), Value::Number(1.0));
            assert!(machine.push_number(0, 1).unwrap_err().contains("4 MiB"));
            assert_eq!(items.len(), 1);
            *machine.live_strings = 0;
        });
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
                    &Value::String("x".repeat(1000).into()),
                ],
                0,
            )
            .unwrap();
        with_accounting_machine(&mut native, &[], |machine| {
            machine.assign(0, object).unwrap();
            machine.assign(1, Value::String("value".into())).unwrap();
            machine.assign(2, Value::String("y".repeat(1000).into())).unwrap();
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
                Value::String("x".repeat(1300).into()),
                Value::Undefined,
                Value::String("y".repeat(4000).into()),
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
                    Value::String("x".repeat(2000).into()),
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
    fn fixed_checkpoints_keep_position_charge_and_failure_observation() {
        let functions = [function(vec![instruction(16, 0, 0, 0); 4], 16)];
        let mut native = NativeState::default();
        with_function(&mut native, &[], &[], &functions, |m| {
            // The fixed path records the position and charges exactly.
            assert_eq!(m.checkpoint_as::<true>(0, 3, 7), OK);
            assert_eq!((m.invocation.position.function, m.invocation.position.pc), (0, 3));
            assert_eq!(m.metrics.instructions, 7);
            assert_eq!(m.charge_return(2), OK);
            assert_eq!(m.metrics.instructions, 9);
            // The checked path still rejects what verified fixed code and
            // fixed mount rule out: oversized counts, foreign PCs, budgets.
            assert_eq!(
                m.checkpoint_as::<false>(0, 3, aot::MAX_CHECKPOINT_INSTRUCTIONS + 1),
                TRAP
            );
            assert_eq!(m.checkpoint_as::<false>(0, 4, 1), TRAP);
            m.budget = 5;
            assert_eq!(m.checkpoint_as::<false>(0, 0, 1), TRAP);
            m.budget = 0;
            m.error = None;
            assert_eq!(m.metrics.instructions, 9);
            // Cancellation and watchdog expiry are observed at every fixed
            // checkpoint, at the checkpoint's own position, watchdog first.
            m.native.system.control.cancel();
            assert_eq!(m.checkpoint_as::<true>(0, 2, 1), TRAP);
            assert_eq!(m.invocation.position.pc, 2);
            assert!(
                matches!(m.error.take(), Some(ExecutionError::Trap(message)) if message == "application execution cancelled")
            );
            m.native.system.control.expire();
            assert_eq!(m.checkpoint_as::<true>(0, 1, 1), TRAP);
            assert!(
                matches!(m.error.take(), Some(ExecutionError::Trap(message)) if message == "application watchdog timeout")
            );
            m.native.system.control.clear_watchdog();
            m.native.system.control.clear_cancelled();
            assert_eq!(m.checkpoint_as::<true>(0, 1, 1), OK);
        });
    }

    #[cfg(feature = "threading")]
    #[test]
    fn fixed_checkpoints_observe_fatal_worker_failures() {
        let functions = [function(vec![instruction(16, 0, 0, 0)], 16)];
        let mut native = NativeState::default();
        native.threading.fail_for_test("worker failed");
        with_function(&mut native, &[], &[], &functions, |m| {
            assert_eq!(m.checkpoint_as::<true>(0, 0, 0), TRAP);
            assert!(
                matches!(m.error.take(), Some(ExecutionError::Trap(message)) if message == "worker failed")
            );
        });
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
                Value::String("x".repeat(65536).into()),
            ],
            &mut native,
        )
        .unwrap();
        assert_eq!(value.string_bytes(), 65536);
    }
}
