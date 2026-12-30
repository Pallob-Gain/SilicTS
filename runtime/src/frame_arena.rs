// SilicTS synchronous call-frame storage. Project license not selected.
use super::{variable::CellRef, Result, Value};
use std::rc::Rc;

/// Retain only when the destination does not already own this identity.
/// Compare the owner, never the contents of a mutable reference. Use Rc's
/// inline increment, leaving its private layout and overflow check in Rust.
#[inline]
pub(super) fn copy_owner(value: &Value, old: Option<&Value>) -> Option<Value> {
    macro_rules! retain {
        ($kind:ident, $owner:expr) => {
            if matches!(old, Some(Value::$kind(prior)) if Rc::ptr_eq($owner, prior)) {
                None
            } else {
                Some(Value::$kind(Rc::clone($owner)))
            }
        };
    }
    match value {
        Value::Cell(root) => match old {
            Some(Value::Cell(prior)) if CellRef::ptr_eq(root, prior) => None,
            _ => Some(Value::Cell(root.clone())),
        },
        Value::Object(root) => retain!(Object, root),
        Value::Array(root) => retain!(Array, root),
        Value::Buffer(root) => retain!(Buffer, root),
        Value::ByteView(root) => retain!(ByteView, root),
        Value::ArrayBuffer(root) => retain!(ArrayBuffer, root),
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::List(root) => retain!(List, root),
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::PrimitiveList(root) => {
            if matches!(old, Some(Value::PrimitiveList(prior)) if prior.same(root)) {
                None
            } else {
                Some(Value::PrimitiveList(root.clone()))
            }
        }
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        Value::Heap(root) => {
            if matches!(old, Some(Value::Heap(prior)) if root.same(prior)) {
                None
            } else {
                Some(Value::Heap(root.clone()))
            }
        }
        _ => Some(value.clone()),
    }
}

/// Whether a slot holds nothing or a scalar. Such a slot owns no storage:
/// its bytes can be copied or forgotten without a look at the payload.
#[inline(always)]
fn owns_nothing(slot: &Option<Value>) -> bool {
    matches!(slot, None | Some(Value::Number(_) | Value::Bool(_) | Value::Null | Value::Undefined
        | Value::Primitive(..)))
}

/// The arguments that a caller lends: a count, or a mask above MIXED.
#[inline(always)]
fn each_lent(lent: u8, mut visit: impl FnMut(usize)) {
    if lent & MIXED == 0 {
        for index in 0..lent as usize { visit(index); }
    } else {
        let (mut mask, mut index) = (lent & !MIXED, 0);
        while mask != 0 {
            if mask & 1 != 0 { visit(index); }
            mask >>= 1;
            index += 1;
        }
    }
}

/// Frames grow in one owner-local vector. Each frame has a stable *index*,
/// never a borrowed pointer across a call. Caller roots remain alive during
/// a callee, including during callback re-entry and exception unwinding.
#[derive(Default)]
pub(crate) struct Registers {
    slots: Vec<Option<Value>>,
    base: usize,
    /// The slots from the length up to here are initialized and own nothing.
    /// They keep the numbers of earlier frames. A native body can take them
    /// as its frame at once, because it writes every register before it
    /// reads it.
    clean: usize,
}

// At most 33 frames of 256 registers. Saved offsets plus two bytes
// for the result slot and its ownership keep the Xtensa frame at 16 bytes.
#[derive(Clone, Copy)]
pub(super) struct Caller {
    start: u16,
    end: u16,
    first: u8,
    // Count for whole windows. The high bit selects a sparse mask for
    // mixed parameters, without increasing the saved frame size.
    borrowed: u8,
}

pub(crate) const MIXED: u8 = 1 << crate::aot::CALL_OWNER_BITS;
/// In `start`: the callee holds copies of its lent arguments, and the caller
/// has kept the owners. Nothing returns to the caller, so leaving the frame
/// forgets these slots.
const SHARED: u16 = 1 << 15;
const _: () = assert!((crate::MAX_CALL_DEPTH + 1) * 256 < SHARED as usize);
const _: () = assert!(crate::MAX_CALL_ARGUMENTS < MIXED as usize);

impl Caller {
    #[inline]
    pub(super) fn borrows(self, slot: usize) -> bool {
        if self.borrowed & MIXED != 0 {
            slot < crate::aot::CALL_OWNER_BITS && self.borrowed & (1 << slot) != 0
        } else {
            slot < self.borrowed as usize
        }
    }

    #[inline]
    pub(super) fn source(self, slot: usize) -> usize {
        debug_assert!(self.borrows(slot));
        // The first argument of a function value follows the captured
        // variables, so `first` can lie before register 0.
        usize::from(self.first.wrapping_add(slot as u8))
    }

    #[inline(always)]
    fn base(self) -> usize { (self.start & !SHARED) as usize }
}

impl From<Vec<Option<Value>>> for Registers {
    fn from(slots: Vec<Option<Value>>) -> Self {
        Self { base: 0, clean: slots.len(), slots }
    }
}

impl std::ops::Deref for Registers {
    type Target = [Option<Value>];
    #[inline]
    fn deref(&self) -> &Self::Target {
        &self.slots[self.base..]
    }
}

impl std::ops::DerefMut for Registers {
    #[inline]
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.slots[self.base..]
    }
}

impl Registers {
    /// Arena address and logical window for this owner only. No slice is
    /// borrowed while native code is in control.
    #[inline(always)]
    pub(super) fn publish(&mut self, invocation: &mut crate::aot::Invocation) {
        invocation.slots = self.slots.as_mut_ptr();
        invocation.base = self.base as u32;
    }

    #[cfg(any(test, debug_assertions))]
    pub(super) fn assert_published(&self, invocation: &crate::aot::Invocation) {
        assert_eq!(invocation.slots.cast_const(), self.slots.as_ptr());
        assert_eq!(invocation.base as usize, self.base);
    }

    /// The verifier and push_frame have already bounded depth, argument
    /// window, number of registers and logical storage. Grow only at a new
    /// high water mark, without geometric over-allocation on the device.
    pub(super) fn enter(&mut self, args: std::ops::Range<usize>, size: usize, borrow: bool) -> Result<Caller> {
        self.enter_window(args, size, borrow, 0)
    }

    pub(super) fn enter_window(
        &mut self, args: std::ops::Range<usize>, size: usize, borrow: bool, selected: u8,
    ) -> Result<Caller> {
        assert!(args.start <= args.end && args.end <= self.len() && args.len() <= size);
        // SAFETY: just checked.
        unsafe { self.open(args, size, borrow, selected) }
    }

    /// Reserve and fill the window of a callee.
    /// # Safety
    /// The arguments lie in the current frame and fit in the new one.
    #[inline(always)]
    pub(super) unsafe fn open(
        &mut self, args: std::ops::Range<usize>, size: usize, borrow: bool, selected: u8,
    ) -> Result<Caller> {
        debug_assert!(args.start <= args.end && args.end <= self.len() && args.len() <= size);
        debug_assert!(selected == 0 || (!borrow && selected < MIXED));
        let end = self.slots.len();
        // A joined child restarts its depth when it takes over the turn of
        // its parent, whose frame then stays below the 32 counted ones.
        debug_assert!(end <= (crate::MAX_CALL_DEPTH + 1) * 256);
        let caller = Caller {
            start: self.base as u16,
            end: end as u16,
            first: args.start as u8,
            borrowed: if borrow { args.len() as u8 } else if selected != 0 { MIXED | selected } else { 0 },
        };
        let overlap = if borrow && args.end == end - self.base { args.len() } else { 0 };
        let next = end - overlap;
        if self.slots.capacity() - end < size - overlap {
            self.grow(size - overlap)?;
        }
        // Reservation above is the last fallible step.
        // SAFETY: the arena has room for every slot below next + size. The
        // arguments lie in the initialized part, below the first new slot.
        // Every new slot is written once before the length covers it.
        unsafe {
            let slots = self.slots.as_mut_ptr();
            let mut slot = slots.add(end);
            if overlap == 0 {
                let source = slots.add(self.base + args.start);
                for index in 0..args.len() {
                    let argument = source.add(index);
                    // Non-suffix arguments have other live caller slots after
                    // them. Lend the actual roots until leave(), with no retain,
                    // release or borrowed address across possible arena growth.
                    slot.write(if borrow || selected != 0 && caller.borrows(index) {
                        (*argument).take()
                    } else if owns_nothing(&*argument) {
                        std::ptr::read(argument)
                    } else {
                        (*argument).clone()
                    });
                    slot = slot.add(1);
                }
            }
            let last = slots.add(next + size);
            while slot != last {
                slot.write(None);
                slot = slot.add(1);
            }
            self.slots.set_len(next + size);
        }
        self.clean = self.clean.max(next + size);
        self.base = next;
        Ok(caller)
    }

    /// Take the next slots as the frame of a native body and copy the lent
    /// arguments into it. Their owners stay in the caller, which cannot run
    /// before the callee ends. None asks for `reserve` first.
    /// # Safety
    /// The host verified the window, the size of the frame and that the body
    /// writes every other register before a read. The callee never releases,
    /// replaces or takes a lent argument.
    #[inline(always)]
    pub(super) unsafe fn share(&mut self, size: usize, first: u8, lent: u8) -> Option<Caller> {
        let end = self.slots.len();
        if self.clean - end < size { return None; }
        let caller = Caller { start: self.base as u16 | SHARED, end: end as u16, first, borrowed: lent };
        // SAFETY: see above. The slots below `clean` are initialized.
        unsafe {
            let slots = self.slots.as_mut_ptr();
            // A callback's base can wrap below register zero. Only the
            // actual lent slots are guaranteed to be in the caller.
            let start = self.base + first as usize;
            each_lent(lent, |index| std::ptr::copy_nonoverlapping(slots.add(start + index), slots.add(end + index), 1));
            self.slots.set_len(end + size);
        }
        self.base = end;
        Some(caller)
    }

    /// Whether `share` finds room for this frame.
    #[inline(always)]
    pub(super) fn fits_shared(&self, size: usize) -> bool { self.clean - self.slots.len() >= size }

    /// `share` for a function value, whose frame starts with its captured
    /// variables. The slots of `filled` get the values of the caller: slot
    /// `s` holds register `first + s`, counted in one byte. Those of `lent`
    /// are copies, and the others have an owner of their own.
    /// # Safety
    /// As for `share`. The registers belong to the frame of the caller, and
    /// the caller of this function writes every other parameter.
    #[inline(always)]
    pub(super) unsafe fn share_callback(
        &mut self, size: usize, first: u8, filled: std::ops::Range<usize>, lent: u8,
    ) -> Option<Caller> {
        let mut caller = self.share(size, first, 0)?;
        let slots = self.slots.as_mut_ptr();
        let mut mask = MIXED;
        for slot in filled {
            let source = slots.add(caller.base() + usize::from(first.wrapping_add(slot as u8)));
            let target = slots.add(self.base + slot);
            if slot < crate::aot::CALL_OWNER_BITS && lent & (1 << slot) != 0 {
                mask |= 1 << slot;
                std::ptr::copy_nonoverlapping(source, target, 1);
            } else {
                target.write((*source).clone());
            }
        }
        caller.borrowed = mask;
        Some(caller)
    }

    /// Make room for a frame that `share` can take.
    #[cold]
    #[inline(never)]
    pub(super) fn reserve(&mut self, size: usize) -> Result<()> {
        let end = self.slots.len();
        if self.clean - end >= size { return Ok(()); }
        if self.slots.capacity() - end < size { self.grow(size)?; }
        for slot in &mut self.slots.spare_capacity_mut()[self.clean - end..size] { slot.write(None); }
        self.clean = end + size;
        Ok(())
    }

    /// An argument that the caller does not lend gets an owner of its own.
    /// # Safety
    /// As for `share`, which has just opened this frame.
    pub(super) unsafe fn own_argument(&mut self, caller: Caller, index: usize) {
        let value = self.slots[caller.base() + caller.first as usize + index].clone();
        self.slots.as_mut_ptr().add(self.base + index).write(value);
    }

    /// Leave a frame of `share`. `owned` counts and then names the registers
    /// of the callee that can own something, except for lent arguments.
    /// # Safety
    /// The host verified this list and that the frame is the current one.
    #[inline(always)]
    pub(super) unsafe fn leave_shared(&mut self, caller: Caller, owned: *const u8) {
        debug_assert!(caller.start & SHARED != 0);
        let end = caller.end as usize;
        // SAFETY: see above. The shorter length comes first, so nothing can
        // reach the slots a second time.
        unsafe {
            #[cfg(debug_assertions)]
            let last = self.slots.len();
            self.slots.set_len(end);
            let frame = self.slots.as_mut_ptr().add(end);
            each_lent(caller.borrowed, |index| frame.add(index).write(None));
            for index in 1..=*owned as usize {
                let slot = frame.add(*owned.add(index) as usize);
                if !owns_nothing(&*slot) {
                    std::ptr::drop_in_place(slot);
                    slot.write(None);
                }
            }
            #[cfg(debug_assertions)]
            for index in 0..last - end {
                assert!(owns_nothing(&*frame.add(index)), "register {index} still owns a value");
            }
        }
        self.base = caller.base();
    }

    /// A slot of the current frame.
    /// # Safety
    /// The host verified that the frame has this slot.
    #[inline(always)]
    pub(super) unsafe fn slot(&self, index: usize) -> &Option<Value> {
        debug_assert!(index < self.len());
        &*self.slots.as_ptr().add(self.base + index)
    }

    #[cold]
    #[inline(never)]
    fn grow(&mut self, slots: usize) -> Result<()> {
        // A new allocation takes only the slots of the present frames along.
        self.clean = self.slots.len();
        self.slots.try_reserve_exact(slots).map_err(|_| "call frame allocation failed".into())
    }

    /// A callback can combine captures, a receiver and a caller window.
    /// Reserve first, then expose disjoint slices only while filling its
    /// arguments. Neither slice survives a nested call or arena growth.
    pub(super) fn enter_callback(
        &mut self, size: usize,
    ) -> Result<(Caller, &[Option<Value>], &mut [Option<Value>])> {
        let caller = self.enter(0..0, size, false)?;
        let (prefix, frame) = self.slots.split_at_mut(self.base);
        Ok((caller, &prefix[caller.base()..], frame))
    }

    /// Drop every local before writing the result into the restored caller.
    /// The backing allocation remains available to all subsequent calls.
    pub(super) fn leave(&mut self, caller: Caller) {
        if caller.start & SHARED != 0 {
            // SAFETY: only `share` sets this mark. The arguments are copies.
            each_lent(caller.borrowed, |index| unsafe {
                self.slots.as_mut_ptr().add(caller.end as usize + index).write(None);
            });
        } else if caller.borrowed != 0 && self.base == caller.end as usize {
            let first = caller.start as usize + caller.first as usize;
            let mut restore = |index: usize| {
                debug_assert!(self.slots[first + index].is_none());
                debug_assert!(self.slots[self.base + index].is_some());
                self.slots[first + index] = self.slots[self.base + index].take();
            };
            if caller.borrowed & MIXED == 0 {
                for index in 0..caller.borrowed as usize { restore(index); }
            } else {
                let mut mask = caller.borrowed & !MIXED;
                while mask != 0 {
                    restore(mask.trailing_zeros() as usize);
                    mask &= mask - 1;
                }
            }
        }
        let (first, last) = (caller.end as usize, self.slots.len());
        debug_assert!(first <= last);
        if first < last {
            // SAFETY: the slots of this frame are initialized. The shorter
            // length comes first, so nothing can reach them a second time.
            unsafe {
                self.slots.set_len(first);
                let slots = self.slots.as_mut_ptr();
                for index in first..last {
                    let slot = slots.add(index);
                    if !owns_nothing(&*slot) {
                        std::ptr::drop_in_place(slot);
                        slot.write(None);
                    }
                }
            }
        }
        self.base = caller.base();
    }

    /// Only a completed root can be reused by another event. Drop the
    /// complete set of values before exposing the allocation to the owner.
    pub(super) fn into_empty(mut self) -> Vec<Option<Value>> {
        debug_assert_eq!(self.base, 0);
        self.slots.clear();
        self.slots
    }

    #[inline]
    pub(super) fn fits_child(&self, len: usize) -> bool {
        self.slots.capacity() - self.slots.len() >= len
    }

    /// The next job may reuse the arena after it has grown for this frame.
    pub(super) fn keeps_child(&self, len: usize) -> bool {
        self.slots.len() + len <= Self::JOB_SLOT_LIMIT
    }

    pub(super) fn is_child(&self) -> bool {
        self.base != 0
    }

    #[cfg(feature = "profiling")]
    pub(super) fn profile_capacity(&self) -> usize {
        self.slots.capacity()
    }

    /// The hidden frame of a joined child's caller. The caller is an owner
    /// activation, so its window starts the arena.
    pub(super) fn caller_prefix(&mut self) -> &mut [Option<Value>] {
        &mut self.slots[..self.base]
    }

    pub(super) const JOB_SLOT_LIMIT: usize = 2048 / std::mem::size_of::<Option<Value>>();

    pub(super) fn exact_frame(&self) -> bool {
        self.slots.capacity() == self.slots.len()
    }

    pub(super) fn can_recycle_for(&self, len: usize) -> bool {
        !self.is_child() && (len..=Self::JOB_SLOT_LIMIT).contains(&self.slots.capacity())
    }

    pub(super) fn has_vacant_arena(&self) -> bool {
        self.slots.is_empty() && self.slots.capacity() != 0
    }

    // Packed jobs have taken all surviving owners. Preserve the hidden
    // caller prefix, if any. A parked root can hand its vacant allocation
    // to a ready child, without retaining a large synchronous high-water mark.
    pub(super) fn discard_packed(&mut self) {
        self.slots.truncate(self.base);
        self.clean = self.base;
    }

    /// Most async callees complete on their initial call. They can share
    /// the owner arena with synchronous callers up to their first await.
    /// At a true suspension only the active suffix belongs to the job.
    pub(super) fn detach_await(&mut self) -> Result<Vec<Option<Value>>> {
        if self.base == 0 {
            self.clean = 0;
            return Ok(std::mem::take(&mut self.slots));
        }
        let mut frame = Vec::new();
        frame.try_reserve_exact(self.len()).map_err(|_| "await frame allocation failed")?;
        frame.extend(self.slots.drain(self.base..));
        self.clean = self.base;
        Ok(frame)
    }

    pub(super) fn suspend(self) -> Vec<Option<Value>> {
        // Only a root await or yield may suspend. SavedRegisters compacts a
        // suspended frame to its live storage, excluding unused capacity.
        debug_assert_eq!(self.base, 0);
        self.slots
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn async_child_private_ready_reuses_a_vacant_parent_arena() {
        use crate::async_state::SavedRegisters;
        let cell = crate::variable::CellRef::new(Value::Bool(true));
        let oversized = Registers::from(Vec::with_capacity(388));
        assert!(!oversized.can_recycle_for(54));
        let mut registers = Registers::from(Vec::with_capacity(63));
        registers.slots.resize_with(9, || None);
        registers[0] = Some(Value::Cell(cell.clone()));
        registers[1] = Some(Value::Cell(cell.clone()));
        registers[6] = Some(Value::Number(-0.));
        let (caller, _, frame) = registers.enter_callback(54).unwrap();
        frame[0] = Some(Value::Cell(cell.clone()));
        for index in [2, 24, 29, 33, 34] { frame[index] = Some(Value::Number(index as f64)); }
        frame[38] = Some(Value::String("ready".into()));
        let child = SavedRegisters::pack_ready(frame, 5, false).unwrap();
        assert!(matches!(&child, SavedRegisters::Sparse { slots, .. } if slots.len() == 7));
        assert!(frame.iter().all(Option::is_none));
        registers.discard_packed();
        registers.leave(caller);
        assert_eq!(registers.len(), 9);
        let parent = SavedRegisters::pack_ready(&mut registers, 0, false).unwrap();
        assert!(matches!(&parent, SavedRegisters::Sparse { slots, .. } if slots.len() == 3));
        assert!(registers.can_recycle_for(54));
        registers.discard_packed();
        assert_eq!(crate::variable::CellRef::strong_count(&cell), 4);
        let mut spare = registers.into_empty();
        assert_eq!(spare.capacity(), 63);
        let ptr = spare.as_ptr();
        let (mut child, bytes) = child.resume_into(&mut [], &mut spare).unwrap();
        assert_eq!((child.as_ptr(), child.len(), bytes), (ptr, 54, 5));
        assert!(matches!(&child[0], Some(Value::Cell(v)) if crate::variable::CellRef::ptr_eq(v, &cell)));
        assert_eq!(child[34], Some(Value::Number(34.)));
        assert!(child[37].is_none() && child[53].is_none());
        child.clear();
        assert_eq!(crate::variable::CellRef::strong_count(&cell), 3);
        let (parent, bytes) = parent.resume_into(&mut [(1, Value::Bool(false))], &mut child).unwrap();
        assert_eq!((parent.as_ptr(), parent.len(), bytes), (ptr, 9, 0));
        assert_eq!(crate::variable::CellRef::strong_count(&cell), 2);
        assert!(matches!(parent[6], Some(Value::Number(x)) if x.to_bits() == (-0.0f64).to_bits()));
        drop(parent);
        assert_eq!(crate::variable::CellRef::strong_count(&cell), 1);
    }

    #[test]
    fn nested_async_suspension_detaches_only_child_and_preserves_owner_capacity() {
        let mut regs = Registers::from(vec![Some(Value::Bool(true)), Some(Value::Null)]);
        let parent = regs.enter_callback(4).unwrap().0;
        regs[2] = Some(Value::Bool(false));
        let inner = regs.enter_callback(2).unwrap().0;
        regs[1] = Some(Value::Number(42.0));
        let high_water = regs.slots.capacity();
        let child = regs.detach_await().unwrap();
        assert_eq!(child.len(), 2);
        assert!(matches!(child[1], Some(Value::Number(x)) if x == 42.0));
        regs.leave(inner);
        assert_eq!(regs.len(), 4);
        assert!(matches!(regs[2], Some(Value::Bool(false))));
        let outer = regs.detach_await().unwrap();
        regs.leave(parent);
        assert_eq!(outer.len(), 4);
        assert_eq!(regs.slots.capacity(), high_water);
        assert!(matches!(regs[0], Some(Value::Bool(true))));
        assert!(matches!(regs[1], Some(Value::Null)));
        let root = regs.detach_await().unwrap();
        assert_eq!(root.len(), 2);
        assert!(regs.is_empty());
    }

    #[cfg(panic = "unwind")]
    #[test]
    fn unwind_drops_all_active_frames_even_without_explicit_leave() {
        let root = crate::variable::CellRef::new(Value::Null);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut regs = Registers::from(vec![Some(Value::Cell(root.clone()))]);
            regs.enter(0..1, 5, false).unwrap();
            regs.enter(0..1, 8, false).unwrap();
            panic!("interrupt nested calls");
        }));
        assert!(result.is_err());
        assert_eq!(crate::variable::CellRef::strong_count(&root), 1);
    }

    #[test]
    fn middle_window_lends_roots_through_nested_borrow_and_failure() {
        let root = crate::variable::CellRef::new(Value::Null);
        let mut regs = Registers::from(vec![Some(Value::Bool(false)), Some(Value::Cell(root.clone())),
            Some(Value::Number(17.)), Some(Value::Bool(true))]);
        assert!(regs.enter(1..3, usize::MAX, true).is_err());
        assert!(regs[1].is_some());
        let outer = regs.enter(1..3, 4, true).unwrap();
        assert!(outer.borrows(1));
        assert!(!outer.borrows(2));
        let nested = regs.enter(0..1, 256, true).unwrap();
        assert_eq!(crate::variable::CellRef::strong_count(&root), 2);
        assert!(matches!(&regs[0], Some(Value::Cell(c)) if crate::variable::CellRef::ptr_eq(c, &root)));
        regs.leave(nested);
        assert_eq!(regs[1], Some(Value::Number(17.)));
        regs.leave(outer);
        assert_eq!(regs[0], Some(Value::Bool(false)));
        assert!(matches!(&regs[1], Some(Value::Cell(c)) if crate::variable::CellRef::ptr_eq(c, &root)));
        assert_eq!(regs[2], Some(Value::Number(17.)));
        assert_eq!(regs[3], Some(Value::Bool(true)));
        drop(regs);
        assert_eq!(crate::variable::CellRef::strong_count(&root), 1);
    }

    #[test]
    fn borrowed_suffix_keeps_one_root_across_nested_growth_and_exit() {
        let cell = crate::variable::CellRef::new(Value::Null);
        let mut regs = Registers::from(vec![None, Some(Value::Cell(cell.clone()))]);
        let outer = regs.enter(1..2, 4, true).unwrap();
        assert_eq!(regs.slots.len(), 5);
        assert_eq!(crate::variable::CellRef::strong_count(&cell), 2);
        let inner = regs.enter(0..1, 256, false).unwrap();
        assert_eq!(crate::variable::CellRef::strong_count(&cell), 3);
        regs.leave(inner);
        regs.leave(outer);
        assert_eq!(regs.len(), 2);
        assert!(matches!(&regs[1], Some(Value::Cell(v)) if crate::variable::CellRef::ptr_eq(v, &cell)));
        assert_eq!(crate::variable::CellRef::strong_count(&cell), 2);
    }

    #[test]
    fn callback_windows_reuse_capacity_and_preserve_a_borrowed_parent() {
        let root = crate::variable::CellRef::new(Value::Number(17.));
        let mut regs = Registers::from(vec![None, Some(Value::Cell(root.clone())), None]);
        let parent = regs.enter(1..2, 4, true).unwrap();
        assert!(regs.enter_callback(usize::MAX).is_err());
        assert_eq!(regs.len(), 4);
        let mut allocation = None;
        for _ in 0..2 {
            let (caller, source, frame) = regs.enter_callback(12).unwrap();
            assert_eq!(source.len(), 4);
            assert!(frame.iter().all(Option::is_none));
            frame[3] = source[0].clone();
            let (inner, source, frame) = regs.enter_callback(20).unwrap();
            frame[0] = source[3].clone();
            assert_eq!(crate::variable::CellRef::strong_count(&root), 4);
            regs.leave(inner);
            regs.leave(caller);
            assert_eq!(crate::variable::CellRef::strong_count(&root), 2);
            assert_eq!(regs.len(), 4);
            let ptr = regs.slots.as_ptr();
            assert_eq!(*allocation.get_or_insert(ptr), ptr);
        }
        regs.leave(parent);
        assert!(matches!(&regs[1], Some(Value::Cell(c)) if crate::variable::CellRef::ptr_eq(c, &root)));
    }

    #[test]
    fn nested_frames_reuse_storage_drop_roots_and_suspend_only_the_parent() {
        let mut regs = Registers::from(vec![Some(Value::Number(5.)), None]);
        let outer = regs.enter(0..1, 30, false).unwrap();
        let text = crate::Str::from("a child frame");
        regs[1] = Some(Value::String(text.clone()));
        let inner = regs.enter(1..2, 7, false).unwrap();
        let pointer = regs.slots.as_ptr();
        assert!(matches!(&regs[0], Some(Value::String(s)) if s.as_ptr() == text.as_ptr()));
        regs[1] = Some(Value::Bool(true));
        regs.leave(inner);
        assert_eq!(regs.len(), 30);
        assert!(matches!(regs[1], Some(Value::String(_))));
        regs.leave(outer);
        assert_eq!(&*regs, &[Some(Value::Number(5.)), None]);
        let caller = regs.enter(0..0, 35, false).unwrap();
        assert_eq!(regs.slots.as_ptr(), pointer);
        assert!(regs.iter().all(Option::is_none));
        regs.leave(caller);
        assert_eq!(std::mem::take(&mut regs).suspend(), vec![Some(Value::Number(5.)), None]);
        assert!(regs.is_empty());
    }
}
