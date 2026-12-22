// SilicTS native object storage. Project license not selected.
//! Owner-local objects shared with generated code. Flash headers remain read-only.
use std::alloc::{alloc, dealloc, Layout};
use std::ffi::c_void;
use std::marker::PhantomData;
use std::mem::{align_of, size_of};
use std::ptr::{self, NonNull};

pub mod layout;
pub(crate) mod strings;

pub const IMMORTAL: u32 = 1 << 31;
pub const STRING: u16 = 1;
pub const HASH_PENDING: u16 = 1;
// Only a validated unescaped JSON body may set this on an owned string.
// Every payload mutation clears it, including C's in-place builder.
pub const JSON_PLAIN: u16 = 2;

#[repr(C)]
pub struct Header {
    pub rc: u32,
    pub kind: u16,
    pub flags: u16,
}

#[repr(C)]
pub struct StrHeader {
    pub header: Header,
    pub len: u32,
    pub units: u32,
    pub hash: u32,
}

// Bits 2..15 encode the complete allocation in eight-byte steps,
// including the header and padding, independently of the current length.
const STEP: usize = 8;
// The header holds only u32 and u16 fields. Asking for its own alignment
// keeps the request on the platform's plain allocation path: ESP-IDF
// serves anything above four bytes through its slower aligned search.
const ALIGN: usize = align_of::<StrHeader>();
const _: () = assert!(ALIGN == 4 && STEP % ALIGN == 0);
const fn string_bytes(payload: usize) -> usize {
    (size_of::<StrHeader>() + payload).next_multiple_of(STEP)
}
const _: () = assert!(string_bytes(crate::MAX_STRING_BYTES) / STEP <= (u16::MAX >> 2) as usize);

pub const fn allocation_bytes(flags: u16) -> usize {
    (flags >> 2) as usize * STEP
}

/// # Safety
/// The first field must be a Header at offset zero. The final release
/// must be fully handled by uvm_kernel_free for this object's kind.
pub unsafe trait KernelObject: 'static {}

// SAFETY: StrHeader has the common prefix and only trailing UTF-8 bytes.
unsafe impl KernelObject for StrHeader {}

/// One counted owner. The marker prevents sending or sharing the handle
/// across threads. No reference to the underlying header is ever formed.
#[repr(transparent)]
pub struct KRef<T: KernelObject>(NonNull<T>, PhantomData<*const ()>);

impl<T: KernelObject> KRef<T> {
    /// Adopt one reference without incrementing the count.
    ///
    /// # Safety
    /// The pointer must carry provenance for a live allocation of T. It
    /// must be either immutable and immortal or owned by this thread with
    /// one reference transferred to this handle. All owners must obey the
    /// header counting protocol. No outstanding borrow may alias a write.
    #[inline]
    pub const unsafe fn from_raw(ptr: NonNull<T>) -> Self {
        Self(ptr, PhantomData)
    }

    #[inline]
    pub fn as_ptr(&self) -> *mut T {
        self.0.as_ptr()
    }

    #[inline]
    pub fn into_raw(self) -> NonNull<T> {
        let ptr = self.0;
        std::mem::forget(self);
        ptr
    }

    /// A count of one is necessary for editing, but the caller must also
    /// exclude borrowed views of the payload before any in-place write.
    #[inline]
    pub fn is_unique(&self) -> bool {
        // SAFETY: rc is the first word of every live object.
        unsafe { self.0.cast::<u32>().as_ptr().read() == 1 }
    }
}

// A corrupt or exhausted mortal count must never change the allocation
// into flash storage. Check this even with overflow checks disabled.
#[inline]
fn retained(rc: u32) -> Option<u32> {
    if rc.wrapping_sub(1) < IMMORTAL - 2 { Some(rc + 1) } else { None }
}

impl<T: KernelObject> Clone for KRef<T> {
    #[inline]
    fn clone(&self) -> Self {
        // SAFETY: only the local owner can update a mortal object's count.
        // Register and container quotas bound the number of live references.
        unsafe {
            let count = self.0.cast::<u32>().as_ptr();
            let rc = count.read();
            if let Some(next) = retained(rc) {
                count.write(next);
            } else if rc & IMMORTAL == 0 {
                std::process::abort();
            }
            Self(self.0, PhantomData)
        }
    }
}

impl<T: KernelObject> Drop for KRef<T> {
    #[inline]
    fn drop(&mut self) {
        // SAFETY: this handle accounts for exactly one live reference.
        // No other owner can access the allocation after the last release.
        unsafe {
            let header = self.0.cast::<Header>().as_ptr();
            let count = header.cast::<u32>();
            let rc = count.read();
            if rc > 1 {
                if rc & IMMORTAL == 0 {
                    count.write(rc - 1);
                }
            } else if rc == 1 {
                // The final owner consumes this allocation. No observer can
                // read the count again, and the deallocator uses only metadata.
                let kind = ptr::addr_of!((*header).kind).read();
                let flags = ptr::addr_of!((*header).flags).read();
                uvm_kernel_free(header.cast(), kind, flags);
            } else {
                std::process::abort();
            }
        }
    }
}

/// Allocate one private string builder, or null. The hint requests extra
/// payload bytes. Initialize UTF-8 bytes, units and hash before publication.
/// The caller checks the live-string quota before allocating.
#[no_mangle]
pub extern "C" fn uvm_kernel_alloc_str(
    _ctx: *mut c_void,
    len: u32,
    spare_hint: u32,
) -> *mut StrHeader {
    if len as usize > crate::MAX_STRING_BYTES {
        return ptr::null_mut();
    }
    let wanted = (len as usize)
        .saturating_add(spare_hint as usize)
        .min(crate::MAX_STRING_BYTES);
    alloc_str(len, wanted)
}

// Infallible Rust conversions can construct an invalid temporary *before*
// register assignment rejects it, for example lossy UTF-8 expands each bad
// byte to three. Preserve that error path and its true byte length. Never
// allow this exception through the generated builder or an application slot.
#[inline]
pub(crate) fn private_str(len: usize) -> KRef<StrHeader> {
    growing_str(len, 0)
}

#[inline]
pub(crate) fn growing_str(len: usize, spare: usize) -> KRef<StrHeader> {
    assert!(len <= isize::MAX as usize - size_of::<StrHeader>() - (STEP - 1));
    let len = u32::try_from(len).expect("string exceeds the addressable ABI length");
    let raw = if len as usize > crate::MAX_STRING_BYTES {
        alloc_str(len, len as usize)
    } else {
        uvm_kernel_alloc_str(ptr::null_mut(), len, spare.min(crate::MAX_STRING_BYTES) as u32)
    };
    let Some(ptr) = NonNull::new(raw) else {
        std::alloc::handle_alloc_error(Layout::from_size_align(string_bytes(len as usize), ALIGN).unwrap())
    };
    // SAFETY: this new allocation holds one count and an initialized header.
    // The caller must initialize UTF-8 and metrics before publishing a Str.
    unsafe { KRef::from_raw(ptr) }
}

/// Change the capacity of a builder's block and keep its first bytes. A
/// larger block falls back to the required size. A smaller one that the heap
/// cannot provide leaves the block as it was.
///
/// # Safety
/// The caller must hold the only owner and no view of the payload. The new
/// length, at most MAX_STRING_BYTES, must cover every byte still in use.
#[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
pub(crate) unsafe fn resize_str(block: KRef<StrHeader>, len: usize, spare: usize) -> KRef<StrHeader> {
    debug_assert!(block.is_unique() && len <= crate::MAX_STRING_BYTES);
    let ptr = block.into_raw();
    // SAFETY: the sole owner transferred this live allocation. Its flags
    // hold the layout it was created with.
    unsafe {
        let flags = (*ptr.as_ptr()).header.flags;
        let layout = Layout::from_size_align_unchecked(allocation_bytes(flags), ALIGN);
        let required = string_bytes(len);
        let mut bytes = string_bytes(len.saturating_add(spare).min(crate::MAX_STRING_BYTES));
        loop {
            let raw = std::alloc::realloc(ptr.as_ptr().cast(), layout, bytes).cast::<StrHeader>();
            if let Some(new) = NonNull::new(raw) {
                (*raw).header.flags = ((bytes / STEP) << 2) as u16 | flags & (HASH_PENDING | JSON_PLAIN);
                return KRef::from_raw(new);
            }
            if required <= layout.size() { return KRef::from_raw(ptr); }
            if bytes == required {
                std::alloc::handle_alloc_error(Layout::from_size_align_unchecked(required, ALIGN));
            }
            bytes = required;
        }
    }
}

#[inline]
fn alloc_str(len: u32, wanted: usize) -> *mut StrHeader {
    let mut bytes = string_bytes(wanted);
    let required = string_bytes(len as usize);
    loop {
        let layout = Layout::from_size_align(bytes, ALIGN).expect("invalid text allocation");
        // SAFETY: this layout covers at least one complete header.
        let ptr = unsafe { alloc(layout) }.cast::<StrHeader>();
        if !ptr.is_null() {
            // An over-limit temporary is exact-sized, never edited, and
            // always rejected before publication. Zero denotes this case.
            let flags = if len as usize > crate::MAX_STRING_BYTES {
                0
            } else {
                ((bytes / STEP) << 2) as u16
            };
            // SAFETY: the fresh block is aligned and holds at least StrHeader.
            unsafe {
                ptr.write(StrHeader {
                    header: Header {
                        rc: 1,
                        kind: STRING,
                        flags,
                    },
                    len,
                    units: 0,
                    hash: 2_166_136_261,
                });
            }
            return ptr;
        }
        if bytes == required {
            return ptr::null_mut();
        }
        bytes = required;
    }
}

#[cfg(test)]
thread_local! { static FREES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }

/// # Safety
/// The pointer must be null or the original base of a mortal kernel
/// allocation on this owner, with matching kind and flags. Only the last
/// release may call this function, after all payload borrows have ended.
#[no_mangle]
pub unsafe extern "C" fn uvm_kernel_free(ptr: *mut c_void, kind: u16, flags: u16) {
    if ptr.is_null() || kind != STRING {
        return;
    }
    let mut bytes = allocation_bytes(flags);
    if bytes == 0 {
        // SAFETY: an exact over-limit temporary never changes length.
        // Immortal records cannot reach the last-owner free path.
        let len = unsafe { (*ptr.cast::<StrHeader>()).len as usize };
        if len <= crate::MAX_STRING_BYTES {
            return;
        }
        bytes = string_bytes(len);
    }
    if bytes < size_of::<StrHeader>() {
        return;
    }
    // SAFETY: the caller supplies the original capacity flags, so the
    // layout matches even after a shrinking rebuild or lazy hash update.
    unsafe { dealloc(ptr.cast(), Layout::from_size_align_unchecked(bytes, ALIGN)) };
    #[cfg(test)]
    FREES.set(FREES.get() + 1);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retain_never_resurrects_or_sets_the_flash_bit() {
        assert_eq!(retained(0), None);
        assert_eq!(retained(1), Some(2));
        assert_eq!(retained(IMMORTAL - 2), Some(IMMORTAL - 1));
        for rc in [IMMORTAL - 1, IMMORTAL, u32::MAX] {
            assert_eq!(retained(rc), None);
        }
    }

    #[test]
    fn nested_owners_and_raw_transfer_free_only_on_the_final_release() {
        let before = FREES.get();
        let root = private_str(37);
        let mut owners = vec![root.clone(); 257];
        let moved = owners.swap_remove(127).into_raw();
        drop(root);
        while owners.len() > 1 {
            drop(owners.pop());
        }
        assert!(!owners[0].is_unique());
        drop(owners);
        assert_eq!(FREES.get(), before);
        // SAFETY: the raw count was transferred out of the vector exactly once.
        let last = unsafe { KRef::from_raw(moved) };
        assert!(last.is_unique());
        drop(last);
        assert_eq!(FREES.get(), before + 1);
    }

    #[test]
    fn immortal_clones_leave_static_header_untouched() {
        static EMPTY: StrHeader = StrHeader {
            header: Header {
                rc: IMMORTAL,
                kind: STRING,
                flags: 0,
            },
            len: 0,
            units: 0,
            hash: 2_166_136_261,
        };
        let before = FREES.get();
        let ptr = NonNull::new(ptr::addr_of!(EMPTY).cast_mut()).unwrap();
        // SAFETY: this complete static object lives forever in read-only memory.
        let value = unsafe { KRef::from_raw(ptr) };
        assert!(!value.is_unique());
        for _ in 0..100_000 {
            drop(std::hint::black_box(value.clone()));
        }
        drop(value);
        // SAFETY: the immutable object is still live.
        let h = unsafe { ptr.as_ptr().read() };
        assert_eq!(
            (h.header.rc, h.header.kind, h.header.flags),
            (IMMORTAL, STRING, 0)
        );
        assert_eq!(FREES.get(), before);
    }

    #[test]
    fn last_owner_releases_the_original_capacity_once() {
        let before = FREES.get();
        let ptr = uvm_kernel_alloc_str(ptr::null_mut(), 13, 8);
        assert!(!ptr.is_null());
        assert_eq!(ptr as usize % ALIGN, 0);
        // SAFETY: the builder is private, initialized here before sharing.
        let owner = unsafe {
            ptr.add(1).cast::<u8>().write_bytes(b'a', 13);
            (*ptr).units = 13;
            (*ptr).header.flags |= HASH_PENDING;
            KRef::from_raw(NonNull::new(ptr).unwrap())
        };
        assert!(owner.is_unique());
        let other = owner.clone();
        assert!(!owner.is_unique());
        drop(other);
        assert!(owner.is_unique());
        assert_eq!(FREES.get(), before);
        let raw = owner.into_raw();
        // SAFETY: sole outstanding reference, no payload borrows.
        unsafe {
            assert_eq!(allocation_bytes((*ptr).header.flags), 48);
            (*ptr).len = 1;
            (*ptr).units = 1;
            drop(KRef::from_raw(raw));
        }
        assert_eq!(FREES.get(), before + 1);
    }

    #[test]
    fn allocation_bounds_and_large_hints_cannot_wrap() {
        let limit = crate::MAX_STRING_BYTES as u32;
        for len in [0, 4, 5, limit] {
            let ptr = uvm_kernel_alloc_str(ptr::null_mut(), len, 0);
            assert!(!ptr.is_null());
            // SAFETY: inspect the initialized header and discard the private builder.
            unsafe {
                let flags = (*ptr).header.flags;
                assert_eq!(flags & 3, 0);
                assert_eq!(allocation_bytes(flags), string_bytes(len as usize));
                uvm_kernel_free(ptr.cast(), STRING, flags);
            }
        }
        assert!(uvm_kernel_alloc_str(ptr::null_mut(), limit + 1, 0).is_null());
        assert!(uvm_kernel_alloc_str(ptr::null_mut(), u32::MAX, 1).is_null());
        let ptr = uvm_kernel_alloc_str(ptr::null_mut(), 1, u32::MAX);
        assert!(!ptr.is_null());
        // SAFETY: discard the private builder with its actual allocation flags.
        unsafe {
            let flags = (*ptr).header.flags;
            assert_eq!(allocation_bytes(flags), string_bytes(limit as usize));
            uvm_kernel_free(ptr.cast(), STRING, flags);
        }
    }
}
