// SilicTS captured variables. Project license not selected.
//! A captured variable has one allocation, which its declaring frame and every
//! closure over it share. The handle points at the variable itself and the
//! value comes first in it, so native code can read and write a variable of a
//! proven type in place (see `kernel/layout.rs`). A borrow never spans native
//! code, because every runtime call returns its guards.
use crate::{release, Value};
use std::cell::{BorrowError, BorrowMutError, Ref, RefCell, RefMut, UnsafeCell};
use std::mem::{offset_of, size_of, ManuallyDrop};
use std::ptr::NonNull;
use std::rc::{Rc, Weak};

#[derive(Debug)]
#[repr(C)]
pub(crate) struct Variable {
    value: UnsafeCell<Value>,
    guard: RefCell<()>,
}

/// Where the handle of a slot finds the tagged value.
pub(crate) const VALUE_OFFSET: usize = offset_of!(Variable, value);
const _: () = assert!(size_of::<CellRef>() == size_of::<usize>());

impl Drop for Variable {
    #[inline]
    fn drop(&mut self) { release::contents(|release| release.slot(self.value.get_mut())); }
}

impl Variable {
    pub fn new(value: Value) -> Self {
        Self { value: UnsafeCell::new(value), guard: RefCell::new(()) }
    }

    #[inline]
    pub fn try_borrow(&self) -> Result<Ref<'_, Value>, BorrowError> {
        // SAFETY: the guard admits no writer while a reader is live.
        Ok(Ref::map(self.guard.try_borrow()?, |_| unsafe { &*self.value.get() }))
    }

    #[inline]
    pub fn try_borrow_mut(&self) -> Result<RefMut<'_, Value>, BorrowMutError> {
        // SAFETY: the guard admits no other reader or writer.
        Ok(RefMut::map(self.guard.try_borrow_mut()?, |_| unsafe { &mut *self.value.get() }))
    }

    #[inline]
    #[track_caller]
    pub fn borrow(&self) -> Ref<'_, Value> {
        self.try_borrow().expect("captured variable is being written")
    }

    #[inline]
    #[track_caller]
    pub fn borrow_mut(&self) -> RefMut<'_, Value> {
        self.try_borrow_mut().expect("captured variable is in use")
    }
}

/// One owner of a captured variable: an `Rc` without its private header.
#[repr(transparent)]
pub(crate) struct CellRef(NonNull<Variable>);

impl CellRef {
    pub fn new(value: Value) -> Self { Self::from(Rc::new(Variable::new(value))) }

    #[inline]
    fn owner(&self) -> ManuallyDrop<Rc<Variable>> {
        // SAFETY: the pointer came from `Rc::into_raw` and this handle holds
        // the count that the returned value would release.
        ManuallyDrop::new(unsafe { Rc::from_raw(self.0.as_ptr()) })
    }

    pub fn as_ptr(this: &Self) -> *const Variable { this.0.as_ptr() }
    pub fn ptr_eq(this: &Self, other: &Self) -> bool { this.0 == other.0 }
    pub fn strong_count(this: &Self) -> usize { Rc::strong_count(&this.owner()) }
    pub fn downgrade(this: &Self) -> Weak<Variable> { Rc::downgrade(&this.owner()) }
    pub fn upgrade(weak: &Weak<Variable>) -> Option<Self> { weak.upgrade().map(Self::from) }
}

impl From<Rc<Variable>> for CellRef {
    #[inline]
    fn from(owner: Rc<Variable>) -> Self {
        // SAFETY: `into_raw` never returns null.
        Self(unsafe { NonNull::new_unchecked(Rc::into_raw(owner).cast_mut()) })
    }
}

impl Clone for CellRef {
    #[inline]
    fn clone(&self) -> Self { Self::from(Rc::clone(&self.owner())) }
}

impl Drop for CellRef {
    #[inline]
    fn drop(&mut self) { drop(ManuallyDrop::into_inner(self.owner())) }
}

impl std::ops::Deref for CellRef {
    type Target = Variable;
    #[inline]
    fn deref(&self) -> &Variable {
        // SAFETY: this handle owns the variable.
        unsafe { self.0.as_ref() }
    }
}

impl std::fmt::Debug for CellRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { (**self).fmt(f) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_handle_counts_like_an_rc_and_points_at_the_value() {
        let cell = CellRef::new(Value::Number(1.5));
        let weak = CellRef::downgrade(&cell);
        let other = cell.clone();
        assert!(CellRef::ptr_eq(&cell, &other) && CellRef::strong_count(&cell) == 2);
        *other.borrow_mut() = Value::Number(2.5);
        assert_eq!(*cell.borrow(), Value::Number(2.5));
        assert_eq!(CellRef::as_ptr(&cell).cast::<u8>(), (&raw const *cell.borrow()).cast::<u8>());
        let reader = cell.borrow();
        assert!(cell.try_borrow().is_ok() && cell.try_borrow_mut().is_err());
        drop((reader, other));
        assert_eq!(CellRef::upgrade(&weak).map(|c| CellRef::strong_count(&c)), Some(2));
        drop(cell);
        assert!(CellRef::upgrade(&weak).is_none());
    }
}
