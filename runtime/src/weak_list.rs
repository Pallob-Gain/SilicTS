// SilicTS registries of nodes that only their owners keep alive. Project license not selected.
use std::ops::Deref;
use std::rc::Weak;

/// Old entries that one registration pays for. A list is cleaned completely
/// when its registrations have paid for every entry. So a list of up to SHARE
/// entries is always clean, a longer one costs no more per registration, and
/// at most one entry in SHARE waits for the next cleaning.
pub(super) const SHARE: usize = 8;

/// The weak entries of one kind of node. A dead entry has released its values
/// but still holds the memory block of the node.
#[derive(Debug)]
pub(super) struct WeakList<T> {
    entries: Vec<Weak<T>>,
    paid: usize,
}

impl<T> Default for WeakList<T> {
    fn default() -> Self { Self { entries: Vec::new(), paid: 0 } }
}

impl<T> Deref for WeakList<T> {
    type Target = [Weak<T>];
    #[inline]
    fn deref(&self) -> &Self::Target { &self.entries }
}

impl<T> WeakList<T> {
    /// Drops every dead entry.
    pub fn clean(&mut self) {
        self.paid = 0;
        self.entries.retain(|entry| entry.strong_count() != 0);
        give_back(&mut self.entries);
    }

    /// Reserves the place of one more entry. False without memory for it.
    #[inline]
    pub fn reserve(&mut self) -> bool {
        // Most nodes die young, in the opposite order of their creation.
        while self.entries.last().is_some_and(|entry| entry.strong_count() == 0) {
            self.entries.pop();
        }
        self.paid += SHARE;
        if self.paid >= self.entries.len() { self.clean(); }
        self.entries.try_reserve(1).is_ok()
    }

    /// The caller has reserved the place.
    #[inline]
    pub fn push(&mut self, entry: Weak<T>) { self.entries.push(entry); }

    #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
    pub fn take(&mut self) -> Vec<Weak<T>> { std::mem::take(&mut self.entries) }

    pub fn clear(&mut self) { self.entries.clear(); }
}

/// The error of a list without a place for one more entry.
#[cold]
#[inline(never)]
pub(super) fn full(message: &'static str) -> String { message.into() }

/// A long list gives most of its memory back after its entries are gone.
#[inline]
pub(super) fn give_back<T>(entries: &mut Vec<T>) {
    if entries.capacity() > 64 && entries.len() < entries.capacity() / 8 {
        entries.shrink_to(entries.len() * 2);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::rc::Rc;

    fn add(list: &mut WeakList<u32>, value: u32) -> Rc<u32> {
        assert!(list.reserve());
        let node = Rc::new(value);
        list.push(Rc::downgrade(&node));
        node
    }

    #[test]
    fn a_short_list_is_always_clean_and_a_long_one_keeps_few_dead_entries() {
        let mut list = WeakList::default();
        let mut live = Vec::new();
        for i in 0..SHARE as u32 {
            drop(add(&mut list, i));
            live.push(add(&mut list, i));
            assert_eq!(list.len(), live.len());
        }
        live.extend((0..1000).map(|i| add(&mut list, i)));
        // A dead node at the end leaves at once, any other one soon.
        for i in 0..2000 {
            let node = add(&mut list, i);
            let last = add(&mut list, i);
            drop((node, last));
            assert!(list.len() <= live.len() + live.len() / (SHARE - 1) + 2, "{} at {i}", list.len());
        }
        let weak: Vec<_> = live.iter().map(Rc::downgrade).collect();
        list.clean();
        assert!(list.len() == weak.len() && list.iter().zip(&weak).all(|(a, b)| a.ptr_eq(b)));
        let capacity = list.entries.capacity();
        live.truncate(3);
        list.clean();
        assert_eq!(list.len(), 3);
        assert!(list.entries.capacity() < capacity / 8);
    }

    #[test]
    fn registrations_pay_for_a_bounded_number_of_visits() {
        let mut list = WeakList::default();
        let mut live = Vec::new();
        let mut cleanings = 0;
        for i in 0..20_000 {
            live.push(add(&mut list, i));
            cleanings += usize::from(list.paid == 0 && list.len() > 1);
        }
        // Each pass visits SHARE entries for every registration since the last one.
        assert!(cleanings < SHARE * 12, "{cleanings}");
    }
}
