// SilicTS owner-local small block reuse. Project license not selected.
// Each pool is owned by one registry. No cross-thread pointers or locks.
use std::cell::Cell;
#[cfg(feature = "reuse-scalar-block")]
use std::rc::Rc;

pub(super) const MAX_WORDS: usize = 256 / 8;

pub(super) trait Block {
    fn words(&self) -> usize;
}

#[cfg(feature = "reuse-scalar-block")]
impl Block for Rc<[Cell<u64>]> {
    fn words(&self) -> usize {
        self.len() + 1 // two MCU Rc counters
    }
}

#[cfg(feature = "reuse-list-block")]
impl Block for Vec<Cell<f64>> {
    fn words(&self) -> usize {
        self.capacity()
    }
}

/// Two exact-fit blocks share the previous single-block byte cap. The common
/// repeated-size path takes the first slot. No metadata allocation or search.
#[derive(Debug)]
pub(super) struct Blocks<T> {
    recent: Option<T>,
    second: Option<T>,
}

impl<T> Default for Blocks<T> {
    fn default() -> Self {
        Self { recent: None, second: None }
    }
}

impl<T: Block> Blocks<T> {
    #[inline]
    pub fn take(&mut self, size: usize) -> Option<T> {
        if self.recent.as_ref().is_some_and(|b| b.words() == size) {
            return self.recent.take();
        }
        if self.second.as_ref().is_some_and(|b| b.words() == size) {
            return self.second.take();
        }
        // Avoid keeping a large idle block when it could never coexist
        // with the next freed block of this class under our budget.
        if size <= MAX_WORDS {
            self.trim(size);
        }
        None
    }

    #[cfg(feature = "reuse-list-block")]
    pub fn take_any(&mut self) -> Option<T> {
        self.recent.take().or_else(|| self.second.take())
    }

    fn trim(&mut self, incoming: usize) {
        if self.recent.as_ref().is_some_and(|b| b.words() + incoming > MAX_WORDS) {
            self.recent = None;
        }
        if self.second.as_ref().is_some_and(|b| b.words() + incoming > MAX_WORDS) {
            self.second = None;
        }
    }

    #[cfg(feature = "reuse-list-block")]
    #[inline]
    pub fn put(&mut self, block: T) {
        // Growable vectors retain the newest capacity in each size class.
        self.put_with::<false>(block.words(), || block);
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[inline]
    pub fn put_clone(&mut self, block: &T)
    where
        T: Clone,
    {
        self.put_with::<true>(block.words(), || block.clone());
    }

    #[inline]
    fn put_with<const PAIRS: bool>(&mut self, size: usize, take: impl FnOnce() -> T) {
        debug_assert!((1..=MAX_WORDS).contains(&size));
        if let Some(last) = &self.recent {
            // Pairs of equally sized objects often die together. Keep both
            // when possible, then avoid cloning or evicting either one during
            // a bulk release of a large array of the same record type.
            if PAIRS && last.words() == size
                && (size * 2 > MAX_WORDS || self.second.as_ref().is_some_and(|b| b.words() == size))
            {
                return;
            }
            if PAIRS || last.words() != size {
                self.second = self.recent.take();
            }
        }
        if self.second.as_ref().is_some_and(|b| (!PAIRS && b.words() == size) || b.words() + size > MAX_WORDS) {
            self.second = None;
        }
        self.recent = Some(take());
    }

    #[cfg(test)]
    pub fn retained(&self) -> usize {
        self.recent.as_ref().map_or(0, Block::words)
            + self.second.as_ref().map_or(0, Block::words)
    }

    #[cfg(all(test, feature = "reuse-list-block"))]
    pub fn recent(&self) -> &T {
        self.recent.as_ref().unwrap()
    }
}
