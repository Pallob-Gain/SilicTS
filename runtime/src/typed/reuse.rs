// SilicTS owner-local small block reuse. Project license not selected.
// Each pool is owned by one registry. No cross-thread pointers or locks.
#[cfg(feature = "reuse-scalar-block")]
use crate::primitives::Bits;
use std::cell::Cell;
#[cfg(feature = "reuse-scalar-block")]
use std::rc::Rc;

pub(super) const MAX_WORDS: usize = 256 / 8;

pub(super) trait Block {
    fn words(&self) -> usize;
}

#[cfg(feature = "reuse-scalar-block")]
impl Block for Rc<[Cell<Bits>]> {
    fn words(&self) -> usize {
        self.len() + 1 // two MCU Rc counters
    }
}

#[cfg(feature = "reuse-list-block")]
impl Block for Vec<Cell<u64>> {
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
        let keep_recent = if let Some(last) = &self.recent {
            let words = last.words();
            // Pairs of equally sized objects often die together. Keep both
            // when possible, then avoid cloning or evicting either one during
            // a bulk release of a large array of the same record type.
            if PAIRS && words == size
                && (size * 2 > MAX_WORDS || self.second.as_ref().is_some_and(|b| b.words() == size))
            {
                return;
            }
            // Decide before overwriting the older slot. A large recent
            // block can be incompatible while the older one still fits.
            (PAIRS || words != size) && words + size <= MAX_WORDS
        } else {
            false
        };
        if keep_recent {
            self.second = self.recent.take();
        } else if self.second.as_ref().is_some_and(|b| {
            (!PAIRS && b.words() == size) || b.words() + size > MAX_WORDS
        }) {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn mixed_releases<T: Block>(
        fresh: impl Fn(usize) -> T,
        recycle: impl Fn(&mut Blocks<T>, T),
    ) {
        let mut pool = Blocks::default();
        let mut allocations = 0;
        for _ in 0..64 {
            let mut reserve = |size| pool.take(size).unwrap_or_else(|| {
                allocations += 1;
                fresh(size)
            });
            let small = reserve(4);
            let medium = reserve(24);
            let large = reserve(28);
            // Both larger layouts fit with the small block, never together.
            recycle(&mut pool, small);
            recycle(&mut pool, large);
            assert!(pool.retained() <= MAX_WORDS);
            recycle(&mut pool, medium);
            assert!(pool.retained() <= MAX_WORDS);
        }
        // Three cold allocations, then only the large block on each pass.
        assert_eq!(allocations, 3 + 63);
        assert_eq!(pool.retained(), 4 + 24);
    }

    #[cfg(feature = "reuse-list-block")]
    #[test]
    fn mixed_list_releases_keep_the_compatible_capacity() {
        mixed_releases(Vec::<Cell<u64>>::with_capacity, Blocks::put);
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn mixed_record_releases_keep_the_compatible_body() {
        mixed_releases(
            |size| (1..size).map(|_| Cell::new(Bits(0))).collect::<Rc<[_]>>(),
            |pool, body| pool.put_clone(&body),
        );
    }
}
