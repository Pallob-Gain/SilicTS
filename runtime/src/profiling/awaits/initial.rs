// SilicTS initial native await diagnostics. Project license not selected.
use super::{AwaitProfile, Stamp};
use crate::{
    aot,
    async_state::{SavedRegisters, SavedSlot, Task},
};
use std::rc::Rc;

type Site = (usize, usize);

pub(crate) struct Sample {
    pub site: Site,
    pub timer: bool,
    pub private: Option<(bool, usize, usize)>,
    pub start: Stamp,
}

#[repr(usize)]
enum Phase {
    Decline,
    Spill,
    ChildPark,
    ParentPark,
    Platform,
    Restore,
    Entry,
    TimerReady,
    TimerPlatform,
}

const PHASES: [&str; Phase::TimerPlatform as usize + 1] = [
    "decline",
    "spill",
    "child-park",
    "parent-park",
    "child-platform",
    "child-restore",
    "child-entry",
    "timer-ready",
    "timer-platform",
];

#[derive(Default)]
struct Interval {
    first: Option<u64>,
    later: u64,
    total: u64,
}

impl Interval {
    fn add(&mut self, first: bool, elapsed: u64) {
        if first {
            self.first = Some(elapsed);
        } else {
            self.later = self.later.saturating_add(1);
            self.total = self.total.saturating_add(elapsed);
        }
    }
}

/// Totals for a single private child's first real suspension per call.
/// Slot counts include initialized undefined and exclude empty holes.
/// Capacity includes any hidden caller prefix in the backing allocation.
/// Saved bytes count the queued payload outside the task header.
#[derive(Default)]
pub struct PrivateFrames {
    pub count: u64,
    pub occupied: u64,
    pub width: u64,
    pub capacity: u64,
    pub saved_bytes: u64,
    pub first_ticks: u64,
    pub later_ticks: u64,
}

impl PrivateFrames {
    fn record(&mut self, saved: &SavedRegisters, width: usize, capacity: usize, ticks: u64) {
        use std::mem::size_of_val;
        let (occupied, bytes) = match saved {
            SavedRegisters::Dense(data, _) => (data.iter().flatten().count(), size_of_val(&**data)),
            SavedRegisters::Sparse { slots, .. } => {
                // A ready child only transfers individual occupied slots.
                // Runs and word arrays are reserved for pending frames.
                debug_assert!(slots
                    .iter()
                    .all(|s| matches!(s, SavedSlot::Value(a, b, _) if a == b)));
                (slots.len(), size_of_val(&**slots))
            }
            SavedRegisters::Single { kind, .. } => (usize::from(*kind != 0), 0),
            SavedRegisters::Inline { kinds, .. } => {
                (usize::from(*kinds != 0) + usize::from(*kinds >> 4 != 0), 0)
            }
            SavedRegisters::Words { .. } => unreachable!("pending frame in ready child"),
        };
        if self.count == 0 {
            self.first_ticks = ticks;
        } else {
            self.later_ticks = self.later_ticks.saturating_add(ticks);
        }
        self.count = self.count.saturating_add(1);
        self.occupied = self.occupied.saturating_add(occupied as u64);
        self.width = self.width.saturating_add(width as u64);
        self.capacity = self.capacity.saturating_add(capacity as u64);
        self.saved_bytes = self.saved_bytes.saturating_add(bytes as u64);
    }
}

struct Queued {
    order: u64,
    completion: usize,
    first: bool,
    parked: bool,
}

// Follow only one immediate child at a time. A diagnostic must never
// clone a completion (the scheduler observes Rc counts), grow a table,
// or retain references into the active frame. Unrelated jobs still run.
#[derive(Default)]
pub(crate) struct InitialAwaits {
    child: Option<Site>,
    timer: Option<Site>,
    private: Option<Site>,
    frames: [PrivateFrames; 2],
    declined: Option<(Site, u64, Stamp)>,
    queued: Option<Queued>,
    entering: Option<(bool, Stamp)>,
    pub(crate) platform: Option<u64>,
    times: [Interval; PHASES.len()],
}

impl InitialAwaits {
    pub(crate) fn awaiting_parent(&self) -> bool {
        self.queued.as_ref().is_some_and(|q| !q.parked)
    }

    pub(crate) fn finish(&mut self, sample: Sample, mode: usize, status: i32, task: Option<&Task>) {
        let end = Stamp::start();
        let Sample {
            site,
            timer,
            private,
            start,
        } = sample;
        // The only permitted retry of a scalar decline is the ordinary
        // await at the same PC. Take timestamps before updating counters.
        let prior = self.declined.take();
        if timer && status == aot::OK && self.timer.is_none_or(|old| old == site) {
            let first = self.timer.is_none();
            self.timer = Some(site);
            self.times[Phase::TimerReady as usize].add(first, start.elapsed_at(end));
            if let Some(ticks) = self.platform {
                self.times[Phase::TimerPlatform as usize].add(first, ticks);
            }
        }
        if status == aot::SCALAR_DECLINED
            && !timer
            && self.queued.is_none()
            && self.child.is_none_or(|old| old == site)
        {
            self.declined = Some((site, start.elapsed_at(end), Stamp::start()));
            return;
        }
        let Some(task) = task.filter(|_| status == aot::SUSPENDED) else {
            return;
        };
        // Classify by the original arena, never by how the payload was
        // packed. Count direct awaits as well as retries after a decline.
        // Read saved storage after the park timestamp, without cloning roots.
        if let Some((shared, width, capacity)) = private {
            if task.waiting.is_none()
                && task.ready_order != 0
                && (task.function, task.await_pc) == site
                && self.private.is_none_or(|old| old == site)
            {
                self.private = Some(site);
                self.frames[usize::from(!shared)].record(
                    &task.registers,
                    width,
                    capacity,
                    start.elapsed_at(end),
                );
            }
        }
        if let Some(child) = &mut self.queued {
            // A private join shares completion identity. A regular waiter
            // instead has a waiting reference to the child's promise.
            if !child.parked
                && task.ready_order == 0
                && Rc::as_ptr(task.waiting.as_ref().unwrap_or(&task.completion)) as usize
                    == child.completion
            {
                child.parked = true;
                self.times[Phase::ParentPark as usize].add(child.first, start.elapsed_at(end));
            }
            return;
        }
        let Some((old, decline, spill)) = prior else {
            return;
        };
        if mode != 0
            || old != site
            || task.waiting.is_some()
            || task.ready_order == 0
            || task.registered_order == u64::MAX
        {
            return;
        }
        let first = self.child.is_none();
        self.child = Some(site);
        self.queued = Some(Queued {
            order: task.registered_order,
            completion: Rc::as_ptr(&task.completion) as usize,
            first,
            parked: false,
        });
        self.times[Phase::Decline as usize].add(first, decline);
        self.times[Phase::Spill as usize].add(first, spill.elapsed_at(start));
        self.times[Phase::ChildPark as usize].add(first, start.elapsed_at(end));
    }

    pub(crate) fn restored(&mut self, task_order: u64, picked: Stamp) {
        if !self.queued.as_ref().is_some_and(|q| q.order == task_order) {
            return;
        }
        let restored = Stamp::start();
        let child = self.queued.take().unwrap();
        self.times[Phase::Restore as usize].add(child.first, picked.elapsed_at(restored));
        if let Some(ticks) = self.platform {
            self.times[Phase::Platform as usize].add(child.first, ticks);
        }
        self.entering = Some((child.first, Stamp::start()));
    }

    pub(crate) fn entered(&mut self, function: usize, pc: usize) {
        if let Some((first, started)) = self.entering.take() {
            if self.child == pc.checked_sub(1).map(|await_pc| (function, await_pc)) {
                self.times[Phase::Entry as usize].add(first, started.elapsed_at(Stamp::start()));
            }
        }
    }
}

impl AwaitProfile {
    /// First scalar decline followed by suspension, initial ready timer,
    /// and private ready child since reset. Each selects its own site.
    pub fn initial_sites(&self) -> [(&'static str, Option<(usize, usize)>); 3] {
        [
            ("child", self.initial.child),
            ("timer", self.initial.timer),
            ("private", self.initial.private),
        ]
    }

    /// First and later private park ticks overlap the ordinary child-park
    /// interval when the caller retries a declined scalar await.
    pub fn private_frames(&self) -> [(&'static str, &PrivateFrames); 2] {
        [
            ("shared", &self.initial.frames[0]),
            ("separate", &self.initial.frames[1]),
        ]
    }

    /// First sample, later sample count and later ticks. Missing phases
    /// stay absent, including a platform checkpoint that was not due.
    pub fn initial_timings(
        &self,
    ) -> impl Iterator<Item = (&'static str, Option<u64>, u64, u64)> + '_ {
        PHASES
            .into_iter()
            .zip(&self.initial.times)
            .map(|(name, t)| (name, t.first, t.later, t.total))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::async_state::Scheduler;

    #[test]
    fn initial_profile_rejects_unmatched_retries_and_tracks_one_child_across_peers() {
        let mut profile = AwaitProfile::default();
        let mut queue = Scheduler::default();
        let mut task = Task {
            function: 1,
            registers: Default::default(),
            pc: 4,
            await_pc: 3,
            destination: 0,
            ready_order: 2,
            registered_order: 2,
            waiting: None,
            completion: queue.promise().unwrap(),
        };
        let sample = |pc| Sample {
            site: (1, pc),
            timer: false,
            private: None,
            start: Stamp::start(),
        };
        let decline = |p: &mut InitialAwaits| {
            p.finish(
                sample(3),
                aot::AWAIT_READY_DISCARD,
                aot::SCALAR_DECLINED,
                None,
            )
        };
        let p = &mut profile.initial;
        decline(p);
        p.finish(sample(5), 0, aot::SUSPENDED, Some(&task));
        assert!(p.child.is_none());
        decline(p);
        let refs = Rc::strong_count(&task.completion);
        p.finish(sample(3), 0, aot::SUSPENDED, Some(&task));
        assert_eq!(refs, Rc::strong_count(&task.completion));

        // An unrelated waiter cannot park this child. A peer picked
        // before the child cannot consume its pending restoration.
        task.ready_order = 0;
        task.registered_order = 3;
        task.waiting = Some(queue.promise().unwrap());
        p.finish(sample(6), 0, aot::SUSPENDED, Some(&task));
        assert!(p.awaiting_parent());
        task.waiting = Some(task.completion.clone());
        task.completion = queue.promise().unwrap();
        p.finish(sample(7), 0, aot::SUSPENDED, Some(&task));
        assert!(!p.awaiting_parent());
        p.platform = Some(123);
        p.restored(1, Stamp::start());
        p.platform = None;
        p.restored(2, Stamp::start());
        p.entered(1, 4);
        assert!(p.times[Phase::Platform as usize].first.is_none());
        assert!(p.times[Phase::Entry as usize].first.is_some());
    }
}
