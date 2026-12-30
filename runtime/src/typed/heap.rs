// SilicTS closed, scalar-only object bodies. Project license not selected.
//!
//! Each body has an identity and naturally aligned scalar words. Native
//! array construction can group several bodies in one allocation. The block
//! header names an owner-local descriptor with the shared layout and quota
//! counters. No pointer to application data is part of a scalar body.
//! Releasing the last reference immediately returns the logical quota.
//!
//! Each record has one count of its owners. A copy or release touches only
//! that count. The last release of a record settles the totals, and the last
//! record of a block returns the block with its descriptor reference.
use crate::aot::FixedField as Field;
use crate::record_layout::{Layout, LayoutRef};
use crate::{aot, primitives::{Bits, Primitive}, Result, Value};
use std::cell::Cell;
use std::ptr::NonNull;
use std::rc::Rc;

// Generated loads and stores of a body promise at most four bytes too.
const _: () = assert!(std::mem::size_of::<Cell<Bits>>() == 8 && std::mem::align_of::<Cell<Bits>>() == 4);

#[derive(Debug, Default)]
struct Totals {
    bytes: Cell<usize>,
    #[cfg(feature = "scalar-pages")]
    unused: Cell<usize>,
    #[cfg(feature = "scalar-pages")]
    reserved_slack: Cell<usize>,
    live: Cell<usize>,
    // The one page which can still publish slots. Its last record clears
    // this, so the pointer never outlives the page or its contents.
    #[cfg(feature = "scalar-pages")]
    cursor: Cell<Option<NonNull<Header>>>,
    // Spare blocks hold no record and no descriptor, so they cannot form
    // ownership cycles.
    #[cfg(feature = "reuse-scalar-block")]
    spare: std::cell::RefCell<super::reuse::Blocks<Raw>>,
}

impl Totals {
    /// Memory for `words` body words after a new header. A reused block
    /// keeps old scalar bits. Construction writes every field.
    #[inline]
    fn block(&self, words: usize) -> Raw {
        #[cfg(feature = "reuse-scalar-block")]
        if let Some(block) = self.spare.borrow_mut().take(words + 1) { return block; }
        Raw::new(words)
    }
}

/// The start of every block. A page continues with one owner count for each
/// slot, and then its bodies. A single record has its body here.
#[repr(C)]
struct Header {
    // A strong reference, owned by the block while any record is live.
    descriptor: *const Descriptor,
    // The owners of a single record, or the live records of a page.
    live: Cell<usize>,
}

/// Block memory without a live record. Dropping it frees the memory only.
#[derive(Debug)]
pub(super) struct Raw {
    block: NonNull<Header>,
    words: usize,
}

impl Raw {
    fn memory(words: usize) -> std::alloc::Layout {
        std::alloc::Layout::new::<Header>()
            .extend(std::alloc::Layout::array::<Cell<Bits>>(words).unwrap()).unwrap().0
    }

    pub(super) fn new(words: usize) -> Self {
        let memory = Self::memory(words);
        // SAFETY: A header is never empty.
        let block = unsafe { std::alloc::alloc_zeroed(memory) };
        let block = NonNull::new(block).unwrap_or_else(|| std::alloc::handle_alloc_error(memory));
        Self { block: block.cast(), words }
    }

    /// Hand the memory to its first record.
    fn publish(self, descriptor: &Rc<Descriptor>, live: usize) -> NonNull<Header> {
        let block = std::mem::ManuallyDrop::new(self).block;
        // SAFETY: This is an exclusively owned block with room for a header.
        unsafe { block.write(Header { descriptor: Rc::into_raw(descriptor.clone()), live: Cell::new(live) }) };
        block
    }
}

impl Drop for Raw {
    fn drop(&mut self) {
        // SAFETY: Raw owns memory from new() with this same word count, and
        // no record refers to it.
        unsafe { std::alloc::dealloc(self.block.as_ptr().cast(), Self::memory(self.words)) }
    }
}

#[cfg(feature = "reuse-scalar-block")]
impl super::reuse::Block for Raw {
    fn words(&self) -> usize {
        self.words + 1 // the MCU header
    }
}

#[derive(Debug)]
struct Descriptor {
    layout: LayoutRef,
    totals: Rc<Totals>,
    // The layout constant of the native constructions, or NO_CONSTANT.
    // Constants never change, so it stands for a comparison of the layouts.
    constant: Cell<u16>,
    // Final release need not dereference LayoutRef.
    #[cfg(feature = "scalar-pages")]
    bytes: u16,
}

const NO_CONSTANT: u16 = u16::MAX;

/// The short form of a layout constant. The last number never matches.
#[inline]
fn short(constant: usize) -> Option<u16> {
    u16::try_from(constant).ok().filter(|&constant| constant != NO_CONSTANT)
}

// For dense stores, amortize a system heap allocation across eight bodies.
// Single stores warm up at four live records. A proven eight-slot run
// already establishes dense demand, even if the old slots all alias.
// The cursor does not own its page and cannot extend a record's lifetime.
#[cfg(feature = "scalar-pages")]
pub(crate) use crate::aot::SCALAR_RUN_LENGTH as GROUP;
#[cfg(feature = "scalar-pages")]
const MAX_BATCH_WORDS: usize = 6;
#[cfg(feature = "scalar-pages")]
const WARM_LIVE: usize = 4;

// A page has one owner count per slot. A released slot is never published
// again while any other identity on the page survives. The payload starts on
// a whole word even on 32-bit targets. Charge the same logical quota per
// identity as for independently allocated records.
#[cfg(feature = "scalar-pages")]
const COUNT_WORDS: usize = GROUP * std::mem::size_of::<usize>() / 8;
#[cfg(feature = "scalar-pages")]
const _: () = assert!(std::mem::size_of::<[usize; GROUP]>() == COUNT_WORDS * 8);

// A page can keep up to seven empty slots once its other records die, and
// records never move. These are limits on that waste, never an up-front
// allocation. Small heaps may risk 8 KiB. Larger ones may risk the bytes of
// their live records, so that a full page always pays for the next one. A
// sparse prune then retains no more than the program already used at its
// peak. While over an eighth of the live bytes is empty, open no new page.
#[cfg(feature = "scalar-pages")]
const MAX_SLACK: usize = 8 * 1024;
#[cfg(feature = "scalar-pages")]
const MAX_UNUSED: usize = 1024;

#[cfg(feature = "scalar-pages")]
impl Totals {
    #[inline]
    fn admits_slack(&self, slack: usize) -> bool {
        let live = self.bytes.get();
        self.unused.get() + slack <= MAX_UNUSED.max(live / 8)
            && self.reserved_slack.get() + slack <= MAX_SLACK.max(live)
    }
}

#[cfg(feature = "scalar-pages")]
struct Batch {
    descriptor: Rc<Descriptor>,
    // The first unpublished slot of the cursor page.
    next: usize,
    // The layout constant of the last hinted construction. Constants never
    // change, so it names this descriptor's layout without a comparison.
    constant: Option<usize>,
}

#[cfg(feature = "scalar-pages")]
impl Batch {
    // Check both limits before allocating a page.
    fn page(descriptor: &Rc<Descriptor>, live: usize) -> Option<NonNull<Header>> {
        let totals = &descriptor.totals;
        let size = descriptor.charge();
        debug_assert!(size / 8 - 1 <= MAX_BATCH_WORDS);
        let slack = (GROUP - 1) * size;
        if !totals.admits_slack(slack) { return None; }
        let page = totals.block(COUNT_WORDS + GROUP * (size / 8 - 1)).publish(descriptor, live);
        totals.reserved_slack.set(totals.reserved_slack.get() + slack);
        totals.unused.set(totals.unused.get() + (GROUP - live) * size);
        Some(page)
    }

    /// Name one slot and give it its first owner.
    ///
    /// # Safety
    /// The page belongs to a descriptor with this body length. The slot is
    /// in range, has no owner and already counts as live in the header.
    #[inline]
    unsafe fn slot(page: NonNull<Header>, slot: usize, bytes: usize) -> ObjRef {
        debug_assert!(slot < GROUP);
        let counts = page.add(1).cast::<Cell<usize>>();
        let count = counts.add(slot);
        count.write(Cell::new(1));
        let body = counts.cast::<u8>().add(COUNT_WORDS * 8 + slot * bytes).cast();
        ObjRef { body, count, block: page }
    }

    // Take the next slot of a live partial page, or open a page.
    fn take(&mut self) -> Option<ObjRef> {
        let totals = &self.descriptor.totals;
        let page = match totals.cursor.get() {
            Some(page) => {
                // SAFETY: The last record of a page clears the cursor.
                let live = unsafe { &page.as_ref().live };
                live.set(live.get() + 1);
                totals.unused.set(totals.unused.get() - self.descriptor.charge());
                page
            }
            None => {
                let page = Self::page(&self.descriptor, 1)?;
                self.next = 0;
                page
            }
        };
        let slot = self.next;
        self.next += 1;
        totals.cursor.set((self.next < GROUP).then_some(page));
        totals.live.set(totals.live.get() + 1);
        totals.bytes.set(totals.bytes.get() + self.descriptor.charge());
        // SAFETY: Only this batch publishes slots of the cursor page, each
        // once and in order, and the page was built for its descriptor.
        Some(unsafe { Self::slot(page, slot, self.descriptor.byte_len()) })
    }
}

// Cache repeated layouts outside Totals to avoid an Rc cycle. The speed
// profile keeps a second descriptor for alternating known classes.
#[derive(Default)]
pub(crate) struct Heap(
    Option<Rc<Descriptor>>,
    #[cfg(feature = "scalar-pages")] Option<Rc<Descriptor>>,
    #[cfg(feature = "scalar-pages")] Option<Batch>,
);

/// One owner of a record. The count belongs to this record alone. A single
/// record counts its owners in the block header itself.
#[derive(Debug)]
#[repr(C)]
pub(crate) struct ObjRef {
    body: NonNull<Bits>,
    count: NonNull<Cell<usize>>,
    block: NonNull<Header>,
}

// The published value layouts assume at most three machine words.
const _: () = assert!(std::mem::size_of::<ObjRef>() == 3 * std::mem::size_of::<usize>());

pub(crate) fn charge(layout: &Layout) -> usize {
    // Logical quotas are independent of host pointer size. An ESP32-S3
    // block stores a 32-bit pointer and counter before the payload.
    charge_bytes(layout.byte_len())
}

#[inline]
fn charge_bytes(bytes: usize) -> usize { 8 + bytes }

impl Descriptor {
    #[inline]
    fn byte_len(&self) -> usize {
        #[cfg(feature = "scalar-pages")]
        { usize::from(self.bytes) }
        #[cfg(not(feature = "scalar-pages"))]
        { self.layout.byte_len() }
    }

    #[inline]
    fn charge(&self) -> usize { charge_bytes(self.byte_len()) }
}

impl Heap {
    // Keep the accounting counter alive, never the application storage.
    #[cfg(not(target_os = "espidf"))]
    pub(crate) fn disposal_probe(&self) -> impl Fn() -> (usize, usize) + 'static {
        let owner = self.0.as_ref().map(|d| d.totals.clone());
        move || owner.as_ref().map_or((0, 0), |c| (c.live.get(), c.bytes.get()))
    }

    pub(crate) fn bytes(&self) -> usize {
        self.0.as_ref().map_or(0, |d| d.totals.bytes.get())
    }
    pub(crate) fn live(&self) -> usize {
        self.0.as_ref().map_or(0, |d| d.totals.live.get())
    }

    // The registry reserves a container and charge(layout) bytes first.
    pub(crate) fn allocate(
        &mut self,
        layout: &LayoutRef,
        fields: &[Option<Value>],
    ) -> Result<ObjRef> {
        if fields.len() != layout.len() {
            return Err(super::panic::typed_violation());
        }
        let record = self.reserve(layout);
        for (field, value) in layout.fields().iter().zip(fields) {
            let value = value.as_ref().ok_or(crate::typed::panic::UNASSIGNED_REGISTER)?;
            let bits = aot::scalar_bits(value, field.kind.into())
                .ok_or_else(super::panic::typed_violation)?;
            record.write(field, bits);
        }
        Ok(record)
    }

    // The fixed emitter writes every field before the next service boundary.
    pub(crate) fn reserve(&mut self, layout: &LayoutRef) -> ObjRef {
        self.reserve_for(layout, None)
    }

    // A full page has no unpublished slots and needs no cursor. Reuse
    // the warmed descriptor without consuming or replacing a partial page.
    #[cfg(feature = "scalar-pages")]
    pub(crate) fn try_emplace_run(
        &mut self, layout: &LayoutRef, stride: usize, entries: &mut [Option<Value>; GROUP],
    ) -> Option<*mut u8> {
        // The first full run can start directly from a single descriptor.
        // In the speed build, reserve_for also handles layout changes on
        // the single-store fallback. The baseline has no partial pages
        // and must switch its full-page descriptor here.
        let seed = self.0.as_ref()?;
        let current = self.2.as_ref();
        #[cfg(not(feature = "reuse-scalar-block"))]
        let current = current.filter(|batch| batch.descriptor.layout.same(layout));
        let first = current.map_or(seed, |batch| &batch.descriptor);
        if !first.layout.same(layout) || layout.mixed() || stride == 0
            || stride != first.byte_len() || stride > MAX_BATCH_WORDS * 8
        {
            return None;
        }
        // Check every old body before reserving. Keep the discriminant
        // and drop only ObjRef on replacement, including aliased bodies.
        if !entries.iter().all(|entry| matches!(entry, Some(Value::Heap(_)))) { return None; }
        let size = first.charge();
        let page = Batch::page(first, GROUP)?;
        let descriptor = match current {
            Some(batch) => &batch.descriptor,
            None => &self.2.insert(Batch { descriptor: seed.clone(), next: GROUP, constant: None }).descriptor,
        };
        let totals = &descriptor.totals;
        totals.live.set(totals.live.get() + GROUP);
        totals.bytes.set(totals.bytes.get() + GROUP * size);
        for (slot, entry) in entries.iter_mut().enumerate() {
            // SAFETY: Every entry holds a body, as checked above. This new
            // page has GROUP live slots of this length and its totals are
            // complete, so an old body can go before the next slot is named.
            unsafe {
                let Some(Value::Heap(body)) = entry else { std::hint::unreachable_unchecked() };
                *body = Batch::slot(page, slot, stride);
            }
        }
        // SAFETY: The bodies follow the header and the counts of the page.
        Some(unsafe { page.add(1).cast::<u8>().add(COUNT_WORDS * 8) }.as_ptr())
    }

    /// The charge of one more record with this layout constant, if a page
    /// for it is open. take_open() then cannot fail or allocate.
    #[cfg(feature = "reuse-scalar-block")]
    #[inline(always)]
    pub(crate) fn open_charge(&self, constant: usize) -> Option<usize> {
        let batch = self.2.as_ref()?;
        (batch.constant == Some(constant) && batch.descriptor.totals.cursor.get().is_some())
            .then(|| batch.descriptor.charge())
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[inline(always)]
    pub(crate) fn take_open(&mut self) -> Option<ObjRef> {
        self.2.as_mut()?.take()
    }

    #[cfg(all(feature = "reuse-scalar-block", debug_assertions))]
    pub(crate) fn opened_for(&self, layout: &LayoutRef) -> bool {
        self.2.as_ref().is_some_and(|batch| batch.descriptor.layout.same(layout))
    }

    /// The charge of a record with this layout constant, if one of the last
    /// descriptors belongs to it. take_known() then needs no layout.
    #[inline]
    pub(crate) fn known_charge(&mut self, constant: usize) -> Option<usize> {
        let constant = short(constant)?;
        let matches = |known: &Option<Rc<Descriptor>>| known.as_ref().is_some_and(|d| d.constant.get() == constant);
        if !matches(&self.0) {
            #[cfg(feature = "scalar-pages")]
            if matches(&self.1) { std::mem::swap(&mut self.0, &mut self.1); } else { return None; }
            #[cfg(not(feature = "scalar-pages"))]
            return None;
        }
        self.0.as_ref().map(|d| d.charge())
    }

    /// A single record for the constant that known_charge() has just found.
    #[inline]
    pub(crate) fn take_known(&self) -> Option<ObjRef> {
        self.0.as_ref().map(Self::single)
    }

    fn single(descriptor: &Rc<Descriptor>) -> ObjRef {
        let totals = &descriptor.totals;
        let words = descriptor.byte_len() / 8;
        let block = totals.block(words).publish(descriptor, 1);
        totals.bytes.set(totals.bytes.get() + descriptor.charge());
        totals.live.set(totals.live.get() + 1);
        // SAFETY: The block has a header and `words` body words after it.
        unsafe {
            let count = NonNull::new_unchecked(&raw mut (*block.as_ptr()).live);
            ObjRef { body: block.add(1).cast(), count, block }
        }
    }

    /// `batch` names the layout constant of a record that joins an array.
    pub(crate) fn reserve_for(&mut self, layout: &LayoutRef, batch: Option<usize>) -> ObjRef {
        // A grouped page owns its descriptors. Take the common path before
        // touching the independent two-layout cache or cloning a single-slot
        // descriptor. An interleaved layout must not evict a live partial page.
        #[cfg(not(feature = "scalar-pages"))]
        let _ = batch;
        #[cfg(feature = "scalar-pages")]
        let start_batch = cfg!(feature = "reuse-scalar-block") && batch.is_some() && match self.2.as_mut() {
            Some(open) if open.descriptor.layout.same(layout) => {
                if open.descriptor.totals.live.get() >= WARM_LIVE {
                    open.constant = batch;
                    if let Some(value) = open.take() { return value; }
                }
                false
            }
            Some(open) => open.descriptor.totals.cursor.get().is_none(),
            None => true,
        };
        if self.0.as_ref().is_none_or(|d| !d.layout.same(layout)) {
            #[cfg(feature = "scalar-pages")]
            std::mem::swap(&mut self.0, &mut self.1);
            if self.0.as_ref().is_none_or(|d| !d.layout.same(layout)) {
                #[cfg(feature = "scalar-pages")]
                let previous = &self.1;
                #[cfg(not(feature = "scalar-pages"))]
                let previous = &self.0;
                let totals = previous.as_ref().map(|d| d.totals.clone()).unwrap_or_default();
                self.0 = Some(Rc::new(Descriptor {
                    layout: layout.clone(), totals,
                    constant: Cell::new(NO_CONSTANT),
                    #[cfg(feature = "scalar-pages")]
                    bytes: layout.byte_len() as u16,
                }));
            }
        }
        let descriptor = self.0.as_ref().unwrap();
        #[cfg(feature = "scalar-pages")]
        if start_batch && descriptor.byte_len() / 8 <= MAX_BATCH_WORDS && descriptor.totals.live.get() >= WARM_LIVE {
            let mut open = Batch { descriptor: descriptor.clone(), next: GROUP, constant: batch };
            if let Some(record) = open.take() {
                self.2 = Some(open);
                return record;
            }
        }
        Self::single(descriptor)
    }
}

impl Clone for ObjRef {
    #[inline]
    fn clone(&self) -> Self {
        // SAFETY: This owner keeps its record and block alive.
        let count = unsafe { self.count.as_ref() };
        let owners = count.get().wrapping_add(1);
        // Leaked owners could wrap the count. Stop as Rc does.
        if owners == 0 { std::process::abort(); }
        count.set(owners);
        Self { body: self.body, count: self.count, block: self.block }
    }
}

impl Drop for ObjRef {
    #[inline]
    fn drop(&mut self) {
        // SAFETY: This owner keeps its record and block alive.
        let count = unsafe { self.count.as_ref() };
        let owners = count.get() - 1;
        count.set(owners);
        if owners == 0 { self.release(); }
    }
}

/// Where a block names the layout of its records. Two blocks with the same
/// address there hold records of the same layout.
pub(crate) const FORM: usize = std::mem::offset_of!(Header, descriptor);

impl ObjRef {
    // Generated code reads these two words of a list element.
    pub(crate) const BODY: usize = std::mem::offset_of!(ObjRef, body);
    pub(crate) const BLOCK: usize = std::mem::offset_of!(ObjRef, block);

    /// Settle a record whose last owner just left.
    #[inline(never)]
    fn release(&mut self) {
        let block = self.block;
        // SAFETY: The block and its descriptor live until its last record
        // is gone, which can only happen below.
        let (descriptor, live) = unsafe {
            let header = block.as_ref();
            (&*header.descriptor, &header.live)
        };
        let totals = &descriptor.totals;
        let size = descriptor.charge();
        totals.bytes.set(totals.bytes.get() - size);
        totals.live.set(totals.live.get() - 1);
        let words = descriptor.byte_len() / 8;
        #[cfg(feature = "scalar-pages")]
        let words = if self.count == NonNull::from(live) { words } else {
            live.set(live.get() - 1);
            let unused = totals.unused.get() + size;
            if live.get() != 0 {
                totals.unused.set(unused);
                return;
            }
            totals.unused.set(unused - GROUP * size);
            totals.reserved_slack.set(totals.reserved_slack.get() - (GROUP - 1) * size);
            if totals.cursor.get() == Some(block) { totals.cursor.set(None); }
            COUNT_WORDS + GROUP * words
        };
        debug_assert_eq!(live.get(), 0);
        // SAFETY: No record is left. The block's own reference ends here,
        // before its memory can hold another header.
        let descriptor = unsafe { Rc::from_raw(block.as_ref().descriptor) };
        let raw = Raw { block, words };
        // No owner can see the old address any more. The 256-byte combined
        // cap includes the MCU headers.
        #[cfg(feature = "reuse-scalar-block")]
        if words < super::reuse::MAX_WORDS {
            descriptor.totals.spare.borrow_mut().put_pair(raw);
            return;
        }
        drop((raw, descriptor));
    }

    #[inline]
    fn descriptor(&self) -> &Descriptor {
        // SAFETY: The block owns a reference while this record is live.
        unsafe { &*self.block.as_ref().descriptor }
    }

    #[cfg(all(not(target_os = "espidf"), feature = "ownership-audit"))]
    pub(crate) fn shadow_refcount(&self) -> (usize, usize) {
        // Two records on the same page can have unrelated lifetimes. Each
        // has its own count, and the count's address identifies it.
        (self.count.as_ptr() as usize, unsafe { self.count.as_ref().get() })
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id")))]
    #[inline]
    pub(crate) fn class_id(&self) -> u16 {
        self.descriptor().layout.class_id
    }

    /// Name the layout constant of this record for later constructions.
    #[inline]
    pub(crate) fn name(&self, constant: usize) {
        if let Some(constant) = short(constant) { self.descriptor().constant.set(constant); }
    }

    /// The charge of a record that nothing else owns, if it has the layout of
    /// this constant. A new record can then use its memory.
    #[inline]
    pub(crate) fn renewable(&self, constant: usize) -> Option<usize> {
        // SAFETY: This owner keeps its record alive.
        if unsafe { self.count.as_ref() }.get() != 1 { return None; }
        let descriptor = self.descriptor();
        (Some(descriptor.constant.get()) == short(constant)).then(|| descriptor.charge())
    }

    /// The same for a layout that has no number.
    pub(crate) fn renewable_as(&self, layout: &LayoutRef) -> Option<usize> {
        let descriptor = self.descriptor();
        // SAFETY: This owner keeps its record alive.
        let is_only = unsafe { self.count.as_ref() }.get() == 1;
        (is_only && descriptor.layout.same(layout)).then(|| descriptor.charge())
    }

    /// Give the record the fields of a new one. False changes nothing.
    pub(crate) fn renew(&self, fields: &[Option<Value>]) -> bool {
        let own = self.descriptor().layout.fields();
        let bits = |field: &Field, value: &Option<Value>| value.as_ref()
            .and_then(|value| aot::scalar_bits(value, field.kind.into()));
        if own.len() != fields.len() || own.iter().zip(fields).any(|(field, value)| bits(field, value).is_none()) {
            return false;
        }
        for (field, value) in own.iter().zip(fields) {
            if let Some(bits) = bits(field, value) { self.write(field, bits); }
        }
        true
    }

    pub(crate) fn init_address(&self) -> *mut u8 {
        self.body.as_ptr().cast()
    }

    #[inline]
    pub(crate) fn same(&self, other: &Self) -> bool {
        self.count == other.count
    }

    fn find(&self, key: &str, descriptor: usize) -> Option<&Field> {
        let fields = self.descriptor().layout.fields();
        let matches = |f: &&Field| f.kind == descriptor as u8 && &*f.key == key;
        // A native ordinal identifies a candidate descriptor, never a
        // byte offset supplied by the program. Verify the candidate even
        // for hand-edited IR. The interpreter uses the zero-ordinal path.
        match descriptor >> 8 {
            0 => fields.iter().find(matches),
            position => fields.get(position - 1).filter(matches),
        }
    }
    fn address(&self, field: &Field) -> *mut u8 {
        let offset = usize::from(field.offset);
        debug_assert!(offset < self.descriptor().byte_len());
        self.init_address().wrapping_add(offset)
    }
    pub(crate) fn view(&self, expected: &LayoutRef, fields: usize) -> Option<*mut u8> {
        self.descriptor().layout.starts_like(expected, fields).then(|| self.init_address())
    }
    // AOT can keep this pointer only for an effect-free region with a live,
    // invariant receiver. A field cannot change its offset, width or kind.
    pub(crate) fn slot(&self, key: &str, descriptor: usize) -> Option<*mut u8> {
        self.find(key, descriptor).map(|field| self.address(field))
    }
    fn write(&self, field: &Field, bits: u64) {
        let ptr = self.address(field);
        // SAFETY: Layout computes alignment and bounds, and fields never
        // cross a word. A body is only aligned to four bytes, so wide fields
        // use the packed type. The owner-local Cell permits mutation.
        unsafe {
            match field.kind {
                1 | 2 | 12 => ptr.write(bits as u8),
                3 | 4 => ptr.cast::<u16>().write(bits as u16),
                5 | 6 | 9 => ptr.cast::<u32>().write(bits as u32),
                _ => ptr.cast::<Bits>().write(Bits(bits)),
            }
        }
    }
    pub(crate) fn access(&self, key: &str, descriptor: usize, incoming: Option<u64>) -> Result<Value> {
        let kind = descriptor as u8;
        let field = self
            .find(key, descriptor)
            .ok_or_else(super::panic::typed_violation)?;
        if let Some(bits) = incoming {
            self.write(field, bits);
            return Ok(Value::Undefined);
        }
        let ptr = self.address(field);
        // SAFETY: same bounds as write(). Construction initializes all words.
        let bits = unsafe {
            match kind {
                1 | 2 | 12 => u64::from(ptr.read()),
                3 | 4 => u64::from(ptr.cast::<u16>().read()),
                5 | 6 | 9 => u64::from(ptr.cast::<u32>().read()),
                _ => ptr.cast::<Bits>().read().0,
            }
        };
        Ok(match kind {
            11 => Value::Number(f64::from_bits(bits)),
            12 => Value::Bool(bits != 0),
            _ => Value::primitive(Primitive { kind, bits }),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    impl ObjRef {
        fn owners(&self) -> usize { unsafe { self.count.as_ref() }.get() }

        /// The slot on a page, or None for a block with a single record.
        #[cfg(feature = "reuse-scalar-block")]
        fn place(&self) -> Option<usize> {
            let first = unsafe { self.block.add(1) }.cast::<Cell<usize>>();
            let single = self.count == unsafe { NonNull::from(&self.block.as_ref().live) };
            (!single).then(|| unsafe { self.count.offset_from(first) as usize })
        }
    }

    #[test]
    fn a_view_needs_every_requested_leading_field_in_place() {
        let layout = |fields: &[(&str, u8)]| {
            LayoutRef::new(Layout::new(fields.iter().map(|&(k, kind)| (k.into(), kind)).collect()).unwrap())
        };
        let mut heap = Heap::default();
        let own = layout(&[("a", 1), ("b", 6), ("c", 11)]);
        let record = heap.reserve(&own);
        let base = Some(record.init_address());
        assert_eq!(record.view(&own, 3), base);
        // Another class with the same prefix, up to the requested field.
        let longer = layout(&[("a", 1), ("b", 6), ("d", 11)]);
        assert_eq!(record.view(&longer, 2), base);
        assert_eq!(record.view(&longer, 3), None);
        for other in [
            layout(&[("a", 2), ("b", 6)]),              // same width, another kind
            layout(&[("b", 6), ("a", 1)]),              // another order
            layout(&[("x", 1), ("b", 6)]),              // another name
            layout(&[("a", 1)]),                        // too few fields
        ] {
            assert_eq!(record.view(&other, 2), None);
        }
        let shorter = heap.reserve(&layout(&[("a", 1)]));
        assert_eq!(shorter.view(&own, 2), None);
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn reuse_is_bounded_excludes_live_aliases_and_reinitializes_every_field() {
        let mut heap = Heap::default();
        let l = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        let values = [Some(Value::Number(12.5))];
        let a = heap.allocate(&l, &values).unwrap();
        let old = a.slot("x", 11).unwrap();
        let alias = a.clone();
        drop(a);
        let b = heap.allocate(&l, &values).unwrap();
        assert_ne!(b.slot("x", 11).unwrap(), old);
        drop(alias);
        assert_eq!(heap.live(), 1);
        let other = LayoutRef::new(Layout::new(vec![("a".into(), 12), ("b".into(), 12)]).unwrap());
        let c = heap.allocate(&other, &[Some(Value::Bool(true)), Some(Value::Bool(false))]).unwrap();
        assert_eq!(c.slot("a", 12).unwrap(), old);
        assert_eq!(c.access("a", 12, None).unwrap(), Value::Bool(true));
        assert_eq!(c.access("b", 12, None).unwrap(), Value::Bool(false));
        assert_eq!(b.access("x", 11, None).unwrap(), Value::Number(12.5));
        drop((b, c));
        assert_eq!(heap.live(), 0);
        assert_eq!(heap.bytes(), 0);
        let wide = LayoutRef::new(Layout::new(vec![("l".into(), 11), ("r".into(), 11)]).unwrap());
        let d = heap.allocate(&wide, &[values[0].clone(), values[0].clone()]).unwrap();
        assert_eq!(d.descriptor().byte_len(), 16);
        assert_eq!(heap.bytes(), 24);
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn paired_bodies_reuse_both_blocks_without_evicting_them_on_bulk_release() {
        let mut heap = Heap::default();
        let shape = |n| LayoutRef::new(Layout::new((0..n).map(|i| (i.to_string(), 11)).collect()).unwrap());
        let point = shape(3);
        let a = heap.reserve(&point);
        let b = heap.reserve(&point);
        let c = heap.reserve(&point);
        let old = [a.init_address(), b.init_address()];
        let owner = a.descriptor().totals.clone();
        drop((a, b, c));
        assert_eq!(owner.spare.borrow().retained(), 8);
        for _ in 0..16 {
            let first = heap.reserve(&point);
            let second = heap.reserve(&point);
            assert!(old.contains(&first.init_address()));
            assert!(old.contains(&second.init_address()));
            assert!(!first.same(&second));
            assert_eq!(owner.spare.borrow().retained(), 0);
            assert_eq!(heap.bytes(), 64);
        }
        let wide = shape(16);
        let pair = (heap.reserve(&wide), heap.reserve(&wide));
        drop(pair);
        // One 17-word block fits together with the remaining small block.
        assert_eq!(owner.spare.borrow().retained(), 17 + 4);
        assert_eq!(heap.live(), 0);
        assert_eq!(heap.bytes(), 0);
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn alternating_layouts_reuse_descriptors_and_blocks_within_one_budget() {
        let mut heap = Heap::default();
        let shape = |n| LayoutRef::new(Layout::new((0..n).map(|i| (i.to_string(), 11)).collect()).unwrap());
        let small = shape(1);
        let wide = shape(5);
        let mut allocate = |layout: &LayoutRef| {
            let a = heap.reserve(layout);
            let pair = (&raw const *a.descriptor(), a.block);
            let owner = a.descriptor().totals.clone();
            drop(a);
            assert_eq!(owner.live.get(), 0);
            assert!(owner.spare.borrow().retained() <= super::super::reuse::MAX_WORDS);
            pair
        };
        let first = allocate(&small);
        let second = allocate(&wide);
        for _ in 0..16 {
            assert_eq!(allocate(&small), first);
            assert_eq!(allocate(&wide), second);
        }
        allocate(&shape(31));
        allocate(&shape(16));
        assert_eq!(heap.bytes(), 0);
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn grouped_records_release_per_identity_and_bound_fragmentation() {
        let mut heap = Heap::default();
        let shape = |n| LayoutRef::new(Layout::new((0..n).map(|i| (i.to_string(), 11)).collect()).unwrap());
        let point = shape(3);
        let initial: Vec<_> = (0..GROUP).map(|_| heap.reserve(&point)).collect();
        let a = heap.reserve_for(&point, Some(0));
        let b = heap.reserve_for(&point, Some(0));
        assert!(a.block == b.block);
        assert!(!a.same(&b));
        let alias = a.clone();
        let owner = a.descriptor().totals.clone();
        #[cfg(all(not(target_os = "espidf"), feature = "ownership-audit"))]
        {
            assert_eq!(a.shadow_refcount(), alias.shadow_refcount());
            assert_eq!(a.shadow_refcount(), (a.count.as_ptr() as usize, 2));
            assert_eq!(b.shadow_refcount(), (b.count.as_ptr() as usize, 1));
            assert_ne!(a.shadow_refcount().0, b.shadow_refcount().0);
        }
        a.access("2", 11, Some(3.5f64.to_bits())).unwrap();
        b.access("0", 11, Some(8.0f64.to_bits())).unwrap();
        drop(a);
        assert_eq!(heap.live(), GROUP + 2);
        assert_eq!(alias.access("2", 11, None).unwrap(), Value::Number(3.5));
        assert_eq!(b.access("0", 11, None).unwrap(), Value::Number(8.0));
        drop(b);
        assert_eq!(heap.bytes(), (GROUP + 1) * 32);
        let wide = shape(6);
        let mut pinned = Vec::new();
        for i in 0..80 {
            let l = if i % 2 == 0 { &wide } else { &point };
            pinned.push(heap.reserve_for(l, Some(0)));
            assert!(owner.unused.get() <= 1024);
        }
        assert_eq!(pinned[0].place(), None);
        assert!(pinned[1].block == alias.block);
        assert!(pinned.iter().any(|v| v.place().is_some()));
        drop((pinned, initial, alias));
        assert_eq!((heap.live(), heap.bytes(), owner.unused.get()), (0, 0, 0));
        assert_eq!(owner.reserved_slack.get(), 0);

        // Aliased survivors of a sparse prune hold the waste at its limit.
        let mut all: Vec<_> = (0..512).map(|_| heap.reserve_for(&point, Some(0))).collect();
        all.retain(|v| v.place() == Some(0));
        assert!(owner.unused.get() > MAX_UNUSED);
        // Finish the partial page, then stop opening new ones.
        let fill: Vec<_> = (0..GROUP).map(|_| heap.reserve_for(&point, Some(0))).collect();
        assert_eq!(fill.last().unwrap().place(), None);
        drop(fill);
        // A different layout cannot start another page under pressure.
        // Keep the existing descriptor so it can be reused after release.
        let slots = heap.2.as_ref().unwrap().descriptor.clone();
        let standalone = heap.reserve_for(&wide, Some(0));
        assert_eq!(standalone.place(), None);
        assert!(Rc::ptr_eq(&heap.2.as_ref().unwrap().descriptor, &slots));
        drop(standalone);
        assert_eq!(owner.unused.get(), all.len() * (GROUP - 1) * 32);
        drop(all);
        assert_eq!((owner.reserved_slack.get(), owner.unused.get()), (0, 0));
    }

    #[cfg(all(feature = "scalar-pages", not(feature = "reuse-scalar-block")))]
    #[test]
    fn emplace_run_switches_completed_layouts_without_changing_survivors() {
        let layout = |class| LayoutRef::new(Layout::checked(vec![("x".into(), 6)], class).unwrap());
        let (a, b) = (layout(17), layout(18));
        let mut heap = Heap::default();
        let mut entries = std::array::from_fn(|_| Some(Value::Heap(heap.reserve(&a))));
        heap.try_emplace_run(&a, 8, &mut entries).unwrap();
        let survivor = entries[0].clone();
        let seed = heap.reserve(&b);
        assert!(heap.try_emplace_run(&b, 16, &mut entries).is_none());
        assert_eq!(heap.2.as_ref().unwrap().descriptor.layout.class_id, 17);
        heap.try_emplace_run(&b, 8, &mut entries).unwrap();
        let Some(Value::Heap(old)) = &survivor else { unreachable!() };
        assert_eq!(old.class_id(), 17);
        assert!(entries.iter().all(|entry| matches!(entry, Some(Value::Heap(record)) if record.class_id() == 18)));
        drop((survivor, entries, seed));
        assert_eq!((heap.bytes(), heap.live()), (0, 0));
    }

    #[cfg(feature = "scalar-pages")]
    #[test]
    fn emplace_run_can_start_from_a_single_aliased_identity() {
        let layout = LayoutRef::new(Layout::checked(vec![("x".into(), 6)], 17).unwrap());
        let size = charge(&layout);
        let mut heap = Heap::default();
        let seed = heap.reserve(&layout);
        let totals = seed.descriptor().totals.clone();
        seed.access("x", 6, Some(73)).unwrap();
        let mut entries = std::array::from_fn(|_| Some(Value::Heap(seed.clone())));
        assert!(heap.try_emplace_run(&layout, 16, &mut entries).is_none());
        entries[GROUP - 1] = Some(Value::Null);
        assert!(heap.try_emplace_run(&layout, 8, &mut entries).is_none());
        assert!(heap.2.is_none());
        assert_eq!((heap.live(), heap.bytes(), totals.reserved_slack.get()), (1, size, 0));
        entries[GROUP - 1] = Some(Value::Heap(seed.clone()));
        let base = heap.try_emplace_run(&layout, 8, &mut entries).unwrap();
        for (i, slot) in entries.iter().enumerate() {
            let Some(Value::Heap(obj)) = slot else { panic!("missing record") };
            assert_eq!(obj.init_address(), base.wrapping_add(i * 8));
            obj.access("x", 6, Some(i as u64)).unwrap();
        }
        assert_eq!(seed.access("x", 6, None).unwrap(), Value::primitive(Primitive::new(6, 73).unwrap()));
        assert_eq!((heap.live(), heap.bytes(), totals.unused.get()), (GROUP + 1, (GROUP + 1) * size, 0));
        drop((entries, seed));
        assert_eq!((heap.live(), heap.bytes(), totals.reserved_slack.get()), (0, 0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn emplace_run_returns_adjacent_bodies_and_retains_old_and_new_aliases() {
        fn body(slot: &Option<Value>) -> &ObjRef {
            let Some(Value::Heap(body)) = slot else { panic!("missing scalar record") };
            body
        }
        let layout = LayoutRef::new(Layout::checked(vec![
            ("x".into(), 6), ("y".into(), 6), ("z".into(), 6),
        ], 17).unwrap());
        let size = charge(&layout);
        let mut heap = Heap::default();
        let mut entries = std::array::from_fn(|_| Some(Value::Heap(heap.reserve(&layout))));
        let partial = heap.reserve_for(&layout, Some(0));
        let totals = partial.descriptor().totals.clone();
        let old = body(&entries[3]).clone();
        old.access("x", 6, Some(77)).unwrap();
        let pointer = heap.try_emplace_run(&layout, 16, &mut entries).unwrap();
        for (i, entry) in entries.iter().enumerate() {
            let obj = body(entry);
            assert_eq!(obj.init_address(), pointer.wrapping_add(16 * i));
            assert!(!obj.same(&old));
            assert!(!obj.same(body(&entries[(i + 1) % GROUP])));
            assert_eq!(obj.class_id(), 17);
            obj.access("x", 6, Some(i as u64)).unwrap();
        }
        assert_eq!(old.access("x", 6, None).unwrap(), Value::primitive(Primitive::new(6, 77).unwrap()));
        assert_eq!((heap.live(), heap.bytes()), (GROUP + 2, (GROUP + 2) * size));
        let next = heap.reserve_for(&layout, Some(0));
        assert!(partial.block == next.block);
        assert!(!partial.same(&next));
        let retained = body(&entries[3]).clone();
        drop((entries, old, partial, next));
        assert_eq!((heap.live(), heap.bytes()), (1, size));
        assert_eq!(totals.unused.get(), (GROUP - 1) * size);
        assert_eq!(retained.access("x", 6, None).unwrap(), Value::primitive(Primitive::new(6, 3).unwrap()));
        drop(retained);
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
        assert_eq!((totals.unused.get(), totals.reserved_slack.get()), (0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn emplace_run_declines_without_partial_publication_or_excess_page_slack() {
        let shape = || LayoutRef::new(Layout::new((0..6).map(|i| (i.to_string(), 11)).collect()).unwrap());
        let layout = shape();
        let mut heap = Heap::default();
        let mut entries = std::array::from_fn(|_| Some(Value::Heap(heap.reserve(&layout))));
        let partial = heap.reserve_for(&layout, Some(0));
        let totals = partial.descriptor().totals.clone();
        let old = entries.clone();
        assert!(heap.try_emplace_run(&shape(), 48, &mut entries).is_none());
        assert!(heap.try_emplace_run(&layout, 40, &mut entries).is_none());
        for invalid in [None, Some(Value::Null)] {
            entries[GROUP - 1] = invalid;
            assert!(heap.try_emplace_run(&layout, 48, &mut entries).is_none());
        }
        entries[GROUP - 1] = old[GROUP - 1].clone();
        assert_eq!(entries, old);
        assert_eq!(heap.live(), GROUP + 1);
        assert_eq!(totals.reserved_slack.get(), (GROUP - 1) * charge(&layout));
        heap.try_emplace_run(&layout, 48, &mut entries).unwrap();
        let survivor = entries[2].clone();
        heap.try_emplace_run(&layout, 48, &mut entries).unwrap();
        let snapshot = entries.clone();
        let before = (heap.live(), heap.bytes(), totals.unused.get(), totals.reserved_slack.get());
        assert!(heap.try_emplace_run(&layout, 48, &mut entries).is_none());
        assert_eq!(entries, snapshot);
        assert_eq!((heap.live(), heap.bytes(), totals.unused.get(), totals.reserved_slack.get()), before);
        drop((survivor, snapshot, entries, partial, old));
        assert_eq!((heap.live(), totals.unused.get(), totals.reserved_slack.get()), (0, 0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn dense_i32_points_use_32_pages_for_256_distinct_identities() {
        let mut heap = Heap::default();
        let shape = LayoutRef::new(Layout::checked(vec![
            ("x".into(), 6), ("y".into(), 6), ("z".into(), 6),
        ], 17).unwrap());
        let warm: Vec<_> = (0..WARM_LIVE).map(|_| heap.reserve(&shape)).collect();
        let mut pages = std::collections::HashSet::new();
        let mut points = Vec::new();
        let mut aliases = Vec::new();
        for i in 0..256 {
            let point = heap.reserve_for(&shape, Some(0));
            pages.insert(point.block);
            assert!(point.place().is_some());
            assert_eq!(point.init_address() as usize % std::mem::align_of::<Header>(), 0);
            point.access("x", 6, Some(i)).unwrap();
            point.access("y", 6, Some(1)).unwrap();
            point.access("z", 6, Some(2)).unwrap();
            for _ in 0..i % 5 {
                aliases.push(point.clone());
            }
            points.push(point);
        }
        assert_eq!(pages.len(), 32);
        drop((warm, aliases));
        assert_eq!(heap.live(), 256);
        assert_eq!(heap.bytes(), 256 * 24);
        for (i, p) in points.iter().enumerate() {
            assert_eq!(p.class_id(), 17);
            assert_eq!(p.access("x", 6, None).unwrap(),
                Value::primitive(Primitive::new(6, i as u64).unwrap()));
            assert!(!p.same(&points[(i + 1) % points.len()]));
        }
        drop(points);
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn retained_records_stay_on_pages_and_a_sparse_prune_has_a_bound() {
        for (fields, count) in [(1, 256), (1, 390), (1, 1000), (3, 1000), (3, 5000), (6, 1000)] {
            let mut heap = Heap::default();
            let layout = LayoutRef::new(
                Layout::new((0..fields).map(|i| (i.to_string(), 11)).collect()).unwrap(),
            );
            let mut all: Vec<_> = (0..count).map(|_| heap.reserve_for(&layout, Some(0))).collect();
            let totals = all[0].descriptor().totals.clone();
            // Only the warmup records have blocks of their own.
            assert_eq!(all.iter().filter(|v| v.place().is_none()).count(), WARM_LIVE);
            let peak = heap.bytes();
            assert_eq!(peak, count * charge(&layout));
            assert!(totals.reserved_slack.get() <= MAX_SLACK.max(peak));
            all.retain(|v| v.place() == Some(5));
            assert_eq!(heap.bytes(), all.len() * charge(&layout));
            assert!(totals.unused.get() <= MAX_SLACK.max(peak));
            assert_eq!(totals.unused.get(), totals.reserved_slack.get());
            // The waste does not grow while the survivors pin it.
            let before = totals.unused.get();
            let more: Vec<_> = (0..64).map(|_| heap.reserve_for(&layout, Some(0))).collect();
            assert!(totals.unused.get() <= before.max(MAX_UNUSED));
            if before > MAX_UNUSED { assert!(more.iter().all(|v| v.place().is_none())); }
            drop((all, more));
            assert_eq!((heap.live(), heap.bytes()), (0, 0));
            assert_eq!((totals.unused.get(), totals.reserved_slack.get()), (0, 0));
        }
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn churn_never_leaves_more_empty_slots_than_the_admitted_slack() {
        let mut heap = Heap::default();
        let layout = LayoutRef::new(Layout::new((0..3).map(|i| (i.to_string(), 11)).collect()).unwrap());
        let mut all: Vec<_> = (0..4000).map(|_| heap.reserve_for(&layout, Some(0))).collect();
        let totals = all[0].descriptor().totals.clone();
        // Replace one record in 20, spread over all pages.
        for round in 0..50 {
            let at = (round * 37) % 20;
            for slot in all.iter_mut().skip(at).step_by(20) { *slot = heap.reserve_for(&layout, Some(0)); }
            assert!(totals.reserved_slack.get() <= heap.bytes().max(MAX_SLACK));
            assert!(totals.unused.get() <= totals.reserved_slack.get() + charge(&layout));
        }
        assert_eq!(heap.live(), 4000);
        drop(all);
        assert_eq!((totals.unused.get(), totals.reserved_slack.get(), heap.bytes()), (0, 0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn grouped_pages_share_the_exact_size_pool_after_the_last_alias_drops() {
        let mut heap = Heap::default();
        let point = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        let warm: Vec<_> = (0..GROUP).map(|_| heap.reserve(&point)).collect();
        let owner = warm[0].descriptor().totals.clone();
        let count = COUNT_WORDS + GROUP * point.byte_len() / 8;
        let wide = LayoutRef::new(
            Layout::new((0..count).map(|i| (i.to_string(), 11)).collect()).unwrap(),
        );
        let values = vec![Some(Value::Number(-1.0)); count];
        let mut ptr = None;
        for _ in 0..64 {
            let page: Vec<_> = (0..GROUP).map(|_| heap.reserve_for(&point, Some(0))).collect();
            let address = page[0].block;
            assert_eq!(*ptr.get_or_insert(address), address);
            assert_eq!(owner.spare.borrow().retained(), 0);
            for (i, slot) in page.iter().enumerate() {
                assert_eq!(slot.place(), Some(i));
                slot.access("x", 11, Some((i as f64).to_bits())).unwrap();
            }
            let alias = page[1].clone();
            drop(page);
            assert_eq!(owner.spare.borrow().retained(), 0);
            assert_eq!(alias.access("x", 11, None).unwrap(), Value::Number(1.0));
            assert_eq!(heap.live(), GROUP + 1);
            drop(alias);
            assert_eq!(owner.spare.borrow().retained(), count + 1);
            assert_eq!((owner.unused.get(), owner.reserved_slack.get()), (0, 0));

            // Every slot count in the next page starts out as nonzero
            // number bits. A slot must set its count before use.
            let body = heap.allocate(&wide, &values).unwrap();
            assert_eq!(body.block, address);
            let words = unsafe { std::slice::from_raw_parts(body.body.as_ptr(), count) };
            assert!(words.iter().all(|w| { w.0 } == (-1.0f64).to_bits()));
            assert_eq!(heap.bytes(), GROUP * charge(&point) + charge(&wide));
            drop(body);
            assert_eq!(owner.spare.borrow().retained(), count + 1);
        }
        drop(warm);
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
    }

    #[cfg(all(not(target_os = "espidf"), feature = "reuse-scalar-block"))]
    #[test]
    fn grouped_aliases_outlive_heap_and_retire_only_their_own_charge() {
        let mut heap = Heap::default();
        let layout = LayoutRef::new(Layout::new(vec![("id".into(), 11)]).unwrap());
        let charge = charge(&layout);
        let warm: Vec<_> = (0..WARM_LIVE).map(|_| heap.reserve(&layout)).collect();
        let probe = heap.disposal_probe();
        let mut groups = Vec::new();
        for slot in 0..GROUP {
            let value = heap.reserve_for(&layout, Some(0));
            assert_eq!(value.place(), Some(slot));
            value.access("id", 11, Some((slot as f64).to_bits())).unwrap();
            let aliases = vec![value.clone(); slot + 1];
            drop(value);
            groups.push(aliases);
        }
        drop((warm, layout, heap));
        while let Some(mut copies) = groups.pop() {
            let remaining = groups.len();
            while let Some(value) = copies.pop() {
                assert_eq!(probe(), (remaining + 1, charge * (remaining + 1)));
                assert_eq!(value.access("id", 11, None).unwrap(), Value::Number(remaining as f64));
                assert_eq!(value.owners(), copies.len() + 1);
                #[cfg(feature = "ownership-audit")]
                assert_eq!(value.shadow_refcount(), (value.count.as_ptr() as usize, copies.len() + 1));
            }
            assert_eq!(probe(), (remaining, charge * remaining));
        }
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn partial_pages_cannot_be_revived_by_the_spare_pool() {
        let mut heap = Heap::default();
        let point = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        let warm: Vec<_> = (0..GROUP).map(|_| heap.reserve(&point)).collect();
        let owner = warm[0].descriptor().totals.clone();
        let partial = heap.reserve_for(&point, Some(0));
        assert_eq!(partial.place(), Some(0));
        let block = partial.block;
        assert_eq!(owner.cursor.get(), Some(block));
        drop(partial);
        // The page is an ordinary spare block now. An unrelated record can
        // take it, and the next page must not publish slots inside.
        assert_eq!(owner.cursor.get(), None);
        assert_eq!(owner.spare.borrow().retained(), COUNT_WORDS + GROUP + 1);
        let count = COUNT_WORDS + GROUP;
        let wide = LayoutRef::new(
            Layout::new((0..count).map(|i| (i.to_string(), 11)).collect()).unwrap(),
        );
        let other = heap.allocate(&wide, &vec![Some(Value::Number(2.5)); count]).unwrap();
        assert_eq!(other.block, block);
        assert_eq!((owner.unused.get(), owner.reserved_slack.get()), (0, 0));
        let next = heap.reserve_for(&point, Some(0));
        assert_eq!(next.place(), Some(0));
        assert_ne!(next.block, block);
        next.access("x", 11, Some(0)).unwrap();
        for i in 0..count {
            assert_eq!(other.access(&i.to_string(), 11, None).unwrap(), Value::Number(2.5));
        }
        drop((next, other, warm));
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn grouped_hits_preserve_both_interleaved_layout_descriptors() {
        let mut heap = Heap::default();
        let shape = |name: &str| LayoutRef::new(Layout::new(vec![(name.into(), 11)]).unwrap());
        let (a, b, c) = (shape("a"), shape("b"), shape("c"));
        let warm: Vec<_> = (0..GROUP).map(|_| heap.reserve(&a)).collect();
        let first = heap.reserve_for(&a, Some(0));
        let other = [heap.reserve_for(&b, Some(0)), heap.reserve_for(&c, Some(0))];
        let next = heap.reserve_for(&a, Some(0));
        assert!(first.block == next.block);
        assert!(std::ptr::eq(&**heap.0.as_ref().unwrap(), other[1].descriptor()));
        assert!(std::ptr::eq(&**heap.1.as_ref().unwrap(), other[0].descriptor()));
        drop((warm, first, next, other));
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn sparse_drops_preserve_grouped_slot_addresses_and_values() {
        let mut heap = Heap::default();
        let layout = LayoutRef::new(
            Layout::new(vec![("flag".into(), 12), ("tick".into(), 7), ("x".into(), 11)]).unwrap(),
        );
        let warm: Vec<_> = (0..GROUP).map(|_| heap.reserve(&layout)).collect();
        let mut addresses = std::collections::HashSet::new();
        let mut survivors = Vec::new();
        let mut dense = Vec::new();
        for i in 0..GROUP * 8 {
            let item = heap.reserve_for(&layout, Some(0));
            let base = item.init_address();
            assert!(item.place().is_some() && addresses.insert(base));
            assert_eq!(item.slot("tick", 2 << 8 | 7), Some(base.wrapping_add(8)));
            assert_eq!(item.slot("x", 3 << 8 | 11), Some(base.wrapping_add(16)));
            item.access("flag", 12, Some((i % 2) as u64)).unwrap();
            item.access("tick", 7, Some(u64::MAX - i as u64)).unwrap();
            item.access("x", 11, Some((i as f64).to_bits())).unwrap();
            // Leave one alias in a different slot on each successive page.
            if i % GROUP == (i / GROUP) % GROUP {
                survivors.push((i, base, item.clone()));
            }
            dense.push(item);
        }
        let owner = warm[0].descriptor().totals.clone();
        drop((dense, warm));
        assert!(owner.unused.get() > 0);
        assert_eq!(heap.live(), survivors.len());
        assert_eq!(heap.bytes(), survivors.len() * charge(&layout));

        // Replacing the page cursor must leave retained slot identities intact.
        let other = LayoutRef::new(Layout::new(vec![("different".into(), 11)]).unwrap());
        drop(heap.reserve_for(&other, Some(0)));
        while let Some((i, base, item)) = survivors.pop() {
            assert_eq!(item.init_address(), base);
            assert_eq!(item.access("flag", 12, None).unwrap(), Value::Bool(i % 2 == 1));
            assert_eq!(
                item.access("tick", 7, None).unwrap(),
                Value::primitive(Primitive::new(7, u64::MAX - i as u64).unwrap())
            );
            assert_eq!(item.access("x", 11, None).unwrap(), Value::Number(i as f64));
            drop(item);
            assert_eq!(heap.live(), survivors.len());
            assert_eq!(heap.bytes(), survivors.len() * charge(&layout));
        }
        assert_eq!(owner.unused.get(), 0);
    }

    #[test]
    fn full_record_window_accounts_for_the_final_field_and_does_not_widen_calls() {
        let count = crate::MAX_RECORD_FIELDS;
        let window = (count + 1) << 16 | 191;
        assert_eq!(crate::struct_inputs(window, 256), Some(191..256));
        assert!(crate::arguments(window, 256).is_none());
        assert!(crate::struct_inputs(window, 255).is_none());
        assert!(crate::struct_inputs((count + 2) << 16, 256).is_none());
        assert!(crate::struct_inputs(1 << 16, 256).is_none());
        let mut heap = Heap::default();
        let layout = LayoutRef::new(Layout::new((0..count)
            .map(|i| (i.to_string(), 11)).collect()).unwrap());
        let mut fields = vec![Some(Value::Number(1.0)); count];
        fields[count - 1] = Some(Value::Number(63.5));
        let record = heap.allocate(&layout, &fields).unwrap();
        assert_eq!(record.access("63", count << 8 | 11, None).unwrap(), Value::Number(63.5));
        assert_eq!(record.slot("63", count << 8 | 11), Some(record.init_address().wrapping_add(504)));
        assert!(record.slot("62", count << 8 | 11).is_none());
        fields[count - 1] = None;
        assert!(heap.allocate(&layout, &fields).is_err());
        assert_eq!((heap.live(), heap.bytes()), (1, 520));
        drop(record);
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
    }

    #[test]
    fn one_count_follows_every_owner_of_a_record() {
        let mut heap = Heap::default();
        let layout = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        let a = heap.allocate(&layout, &[Some(Value::Number(4.0))]).unwrap();
        let descriptor = heap.0.as_ref().unwrap();
        // The cache and the block own the descriptor, never the aliases.
        assert_eq!(Rc::strong_count(descriptor), 2);
        let mut copies = vec![a.clone(); 5];
        assert_eq!((a.owners(), Rc::strong_count(descriptor)), (6, 2));
        copies.truncate(2);
        assert_eq!(a.owners(), 3);
        drop((copies, a));
        assert_eq!(Rc::strong_count(descriptor), 1);
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
    }

    #[test]
    fn records_outlive_their_heap_and_free_the_descriptor_last() {
        let layout = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        let mut heap = Heap::default();
        let a = heap.allocate(&layout, &[Some(Value::Number(9.0))]).unwrap();
        let totals = Rc::downgrade(&a.descriptor().totals);
        drop((heap, layout));
        let b = a.clone();
        drop(a);
        assert_eq!(b.access("x", 11, None).unwrap(), Value::Number(9.0));
        assert_eq!(totals.upgrade().unwrap().live.get(), 1);
        drop(b);
        assert!(totals.upgrade().is_none());
    }

    #[test]
    fn aliases_share_a_single_body_and_release_the_exact_charge() {
        let mut heap = Heap::default();
        let layout = LayoutRef::new(
            Layout::new(vec![("a".into(), 1), ("flag".into(), 12), ("n".into(), 7)]).unwrap(),
        );
        let inputs = [
            Some(Value::primitive(Primitive::new(1, 7).unwrap())),
            Some(Value::Bool(true)),
            Some(Value::primitive(Primitive::new(7, u64::MAX).unwrap())),
        ];
        let a = heap.allocate(&layout, &inputs).unwrap();
        let alias = a.clone();
        assert!(a.same(&alias));
        assert_eq!(heap.bytes(), 24);
        assert_eq!(heap.live(), 1);
        alias.access("a", 1, Some(255)).unwrap();
        assert_eq!(
            a.access("a", 1, None).unwrap(),
            Value::primitive(Primitive::new(1, 255).unwrap())
        );
        assert_eq!(a.access("flag", 12, None).unwrap(), Value::Bool(true));
        assert_eq!(a.access("n", 7, None).unwrap(), inputs[2].clone().unwrap());
        assert!(a.slot("n", 11).is_none());
        assert_eq!(a.slot("n", 3 << 8 | 7), a.slot("n", 7));
        assert!(a.slot("n", 2 << 8 | 7).is_none());
        assert!(a.slot("n", 4 << 8 | 7).is_none());
        assert!(a.access("a", 2 << 8 | 1, Some(0)).is_err());
        assert!(a.access("a", 12, Some(0)).is_err());
        let other = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        assert!(heap.allocate(&other, &inputs[..1]).is_err());
        assert_eq!(heap.live(), 1);
        let b = heap.allocate(&other, &[Some(Value::Number(-0.0))]).unwrap();
        assert_eq!(heap.bytes(), 40);
        drop(a);
        assert_eq!(heap.live(), 2);
        drop(alias);
        assert_eq!(heap.bytes(), 16);
        drop(b);
        assert_eq!(heap.bytes(), 0);
        assert_eq!(heap.live(), 0);
    }
}
