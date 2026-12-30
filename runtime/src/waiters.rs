// SilicTS waiters that no queue of the scheduler holds. Project license not selected.
use super::async_state::{self, Job, Promise, Task};
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
use super::async_state::{Aggregate, Reaction, ReactionAction};
use std::cell::RefCell;
use std::mem::replace;
use std::rc::Rc;

/// A queue holds blocked waiters only while it is this short. A longer search
/// would cost more than the way through a chain.
pub(super) const SHORT: usize = 8;

#[derive(Debug)]
pub(super) enum Waiter {
    Task(Task),
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    Reaction(Reaction),
    /// A Promise that follows another one, and the time of its last step.
    Adopter(Rc<RefCell<Promise>>, u64),
}

#[derive(Debug)]
struct Place {
    waiter: Option<Waiter>,
    next: u32,
    // Detach a blocked reaction without walking every other waiter of a
    // shared Promise. Ready jobs only leave the front of their queue.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    previous: u32,
}

/// Each chain is a ring, named by the link to its last place. So it grows at
/// its end and joins another one in constant time. A link is the index of a
/// place plus one.
#[derive(Debug, Default)]
pub(super) struct Waiters {
    places: Vec<Place>,
    /// Unused places. This chain is no ring and ends with zero.
    free: u32,
    /// The waiters whose Promise has settled, in the order of their jobs.
    pub ready: u32,
    pub count: usize,
    pub reactions: usize,
    /// There was no memory for a waiter. The program ends at its next job.
    pub lost: bool,
    #[cfg(test)]
    pub fail_next: bool,
}

impl Waiters {
    /// On failure neither the chain nor the active counts change. A newly
    /// allocated free place can be reused if the aggregate index failed.
    pub fn append(&mut self, chain: u32, waiter: Waiter) -> Option<u32> {
        #[cfg(test)]
        if std::mem::take(&mut self.fail_next) { return None; }
        if self.free == 0 {
            self.places.try_reserve(1).ok()?;
            self.places.push(Place {
                waiter: None,
                next: 0,
                #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
                previous: 0,
            });
            self.free = self.places.len() as u32;
        }
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        if let Waiter::Reaction(Reaction { action: ReactionAction::Collect { group, .. }, .. }) = &waiter {
            let mut group = group.borrow_mut();
            if matches!(group.kind, 2 | 3 | 5) {
                group.blocked.try_reserve(1).ok()?;
                group.blocked.push(self.free);
            }
        }
        self.count += 1;
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        if matches!(waiter, Waiter::Reaction(_)) { self.reactions += 1; }
        let link = self.free;
        let place = self.place(link);
        place.waiter = Some(waiter);
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        { place.previous = link; }
        self.free = replace(&mut self.place(link).next, link);
        Some(self.join(chain, link))
    }

    fn place(&mut self, link: u32) -> &mut Place { &mut self.places[link as usize - 1] }

    pub fn join(&mut self, first: u32, second: u32) -> u32 {
        if first != 0 {
            let next = self.place(second).next;
            let start = replace(&mut self.place(first).next, next);
            self.place(second).next = start;
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
            {
                self.place(next).previous = first;
                self.place(start).previous = second;
            }
        }
        second
    }

    pub fn has_ready(&self) -> bool { self.ready != 0 || self.lost }

    /// The next job and its place in the order of all jobs.
    pub fn first(&self) -> Option<(Job, (u64, u64))> {
        let last = self.places.get((self.ready as usize).wrapping_sub(1))?;
        let waiter = self.places[last.next as usize - 1].waiter.as_ref()?;
        waiter.key().map(|key| (waiter.job(), key))
    }

    pub fn pop(&mut self) -> Option<Waiter> {
        let last = self.ready;
        if self.lost || last == 0 { return None; }
        let link = self.place(last).next;
        let (tail, waiter) = self.unlink(last, last, link);
        self.ready = tail;
        waiter
    }

    /// Drop only still blocked, internal reactions of a completed group.
    /// An earlier settlement may already have consumed and reused the slot.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    pub fn detach(&mut self, group: &Rc<RefCell<Aggregate>>, links: impl IntoIterator<Item = u32>) {
        for link in links {
            let Some(place) = self.places.get(link as usize - 1) else { continue };
            let Some(Waiter::Reaction(Reaction {
                action: ReactionAction::Collect { group: current, .. }, waiting, ..
            })) = &place.waiter else { continue };
            if !Rc::ptr_eq(current, group) || waiting.borrow().ready() { continue; }
            let promise = waiting.clone();
            let mut pending = promise.borrow_mut();
            let (tail, _) = self.unlink(pending.order as u32, place.previous, link);
            pending.order = tail.into();
        }
    }

    // allSettled does not normally need an index of blocked siblings.
    // Only an interrupted registration needs to look for them.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
    #[cold]
    pub fn rollback(&mut self, group: &Rc<RefCell<Aggregate>>) {
        self.detach(group, 1..=self.places.len() as u32);
    }

    fn unlink(&mut self, last: u32, previous: u32, link: u32) -> (u32, Option<Waiter>) {
        let free = self.free;
        let place = self.place(link);
        let waiter = place.waiter.take();
        let next = replace(&mut place.next, free);
        self.free = link;
        let tail = if link == next { 0 } else {
            self.place(previous).next = next;
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
            { self.place(next).previous = previous; }
            if last == link { previous } else { last }
        };
        self.count -= 1;
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        if matches!(waiter, Some(Waiter::Reaction(_))) { self.reactions -= 1; }
        // The last waiter gives back the memory of a long list.
        if self.count == 0 && self.places.len() > 8 * SHORT { self.clear(); }
        (tail, waiter)
    }

    #[inline(never)]
    pub fn clear(&mut self) { *self = Self { lost: self.lost, ..Self::default() }; }

    pub fn iter(&self) -> impl Iterator<Item = &Waiter> {
        self.places.iter().filter_map(|place| place.waiter.as_ref())
    }
}

/// Stands for the index of a job that is not in its queue.
pub(super) const ASIDE: usize = usize::MAX;

impl Waiter {
    pub fn job(&self) -> Job {
        match self {
            Self::Task(_) => Job::Resume(ASIDE),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
            Self::Reaction(_) => Job::Reaction(ASIDE),
            Self::Adopter(..) => Job::Adopt,
        }
    }

    /// None while the waiter is blocked.
    pub fn key(&self) -> Option<(u64, u64)> {
        match self {
            Self::Task(task) => async_state::ready_order(task),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
            Self::Reaction(reaction) => async_state::reaction_order(reaction),
            Self::Adopter(promise, order) => async_state::adoption_order(&promise.borrow(), *order),
        }
    }
}
