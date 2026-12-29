// SilicTS waiters that no queue of the scheduler holds. Project license not selected.
use super::async_state::{self, Job, Promise, Task};
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
use super::async_state::Reaction;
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
    ready: u32,
    pub count: usize,
    pub reactions: usize,
    /// There was no memory for a waiter. The program ends at its next job.
    pub lost: bool,
}

impl Waiters {
    /// The new end of the chain.
    pub fn append(&mut self, chain: u32, waiter: Waiter) -> u32 {
        if self.free == 0 {
            if self.places.try_reserve(1).is_err() {
                self.lost = true;
                return chain;
            }
            self.places.push(Place { waiter: None, next: 0 });
            self.free = self.places.len() as u32;
        }
        self.count += 1;
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        if matches!(waiter, Waiter::Reaction(_)) { self.reactions += 1; }
        let link = self.free;
        let place = self.place(link);
        place.waiter = Some(waiter);
        self.free = replace(&mut self.place(link).next, link);
        self.join(chain, link)
    }

    fn place(&mut self, link: u32) -> &mut Place { &mut self.places[link as usize - 1] }

    fn join(&mut self, first: u32, second: u32) -> u32 {
        if first != 0 {
            let next = self.place(second).next;
            let start = replace(&mut self.place(first).next, next);
            self.place(second).next = start;
        }
        second
    }

    /// The Promise of these waiters has settled.
    pub fn wake(&mut self, chain: u32) { self.ready = self.join(self.ready, chain); }

    pub fn push_ready(&mut self, waiter: Waiter) { self.ready = self.append(self.ready, waiter); }

    pub fn has_ready(&self) -> bool { self.ready != 0 || self.lost }

    /// The next job and its place in the order of all jobs.
    pub fn first(&self) -> Option<(Job, (u64, u64))> {
        if self.lost { return Some((Job::Adopt, (0, 0))); }
        let last = self.places.get((self.ready as usize).wrapping_sub(1))?;
        let waiter = self.places[last.next as usize - 1].waiter.as_ref()?;
        waiter.key().map(|key| (waiter.job(), key))
    }

    pub fn pop(&mut self) -> Option<Waiter> {
        let last = self.ready;
        if last == 0 { return None; }
        let link = self.place(last).next;
        let free = self.free;
        let place = self.place(link);
        let waiter = place.waiter.take();
        let next = replace(&mut place.next, free);
        self.free = link;
        if link == last { self.ready = 0; } else { self.place(last).next = next; }
        self.count -= 1;
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-reactions")))]
        if matches!(waiter, Some(Waiter::Reaction(_))) { self.reactions -= 1; }
        // The last waiter gives back the memory of a long list.
        if self.count == 0 && self.places.len() > 8 * SHORT {
            self.places = Vec::new();
            self.free = 0;
        }
        waiter
    }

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
