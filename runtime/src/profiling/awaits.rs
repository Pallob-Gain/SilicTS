// SilicTS ready-await diagnostics. Project license not selected.
// Compiled only with profiling. All counters belong to one async owner.
mod initial;
pub use initial::PrivateFrames;
pub(crate) use initial::Sample;

#[derive(Clone, Copy)]
#[repr(usize)]
pub(crate) enum Outcome {
    RepeatFast,
    RepeatGeneral,
    NewSite,
    NoTurn,
    NoCompletion,
    Suspended,
    Capacity,
    Budget,
    ReadyJob,
    Pending,
    Rejected,
    String,
    Unsupported,
}

const OUTCOMES: [&str; Outcome::Unsupported as usize + 1] = [
    "repeat-fast", "repeat-general", "new-site", "turn", "completion", "suspended",
    "capacity", "budget", "ready-job", "pending", "rejected", "string", "unsupported",
];

#[derive(Clone, Copy)]
#[repr(usize)]
pub(crate) enum Phase {
    Consume,
    Prune,
    Release,
    BetweenJobs,
    Collector,
    Storage,
    Pick,
    HandoffPick,
    HandoffActive,
}

const PHASES: [&str; Phase::HandoffActive as usize + 1] = [
    "consume", "prune", "release", "between-jobs", "collector", "storage", "pick",
    "handoff-pick", "handoff-active",
];

#[derive(Default)]
pub struct AwaitProfile {
    pub(crate) initial: initial::InitialAwaits,
    outcomes: [u64; OUTCOMES.len()],
    timings: [(u64, u64); PHASES.len()],
}

impl AwaitProfile {
    pub(crate) fn record(&mut self, outcome: Outcome) {
        let count = &mut self.outcomes[outcome as usize];
        *count = count.saturating_add(1);
    }

    #[inline]
    pub(crate) fn finish(&mut self, phase: Phase, start: Stamp) {
        self.finish_at(phase, start, Stamp::start());
    }

    pub(crate) fn finish_at(&mut self, phase: Phase, start: Stamp, end: Stamp) {
        let elapsed = start.elapsed_at(end);
        let (count, total) = &mut self.timings[phase as usize];
        *count = count.saturating_add(1);
        *total = total.saturating_add(elapsed);
    }

    pub fn outcomes(&self) -> impl Iterator<Item = (&'static str, u64)> + '_ {
        OUTCOMES.into_iter().zip(self.outcomes.iter().copied())
    }

    /// Inclusive intervals in ESP core cycles or host nanoseconds. Private
    /// wait pruning is nested in consumption. A handoff pick is included in
    /// both pick and handoff-active. Do not add those intervals.
    pub fn timings(&self) -> impl Iterator<Item = (&'static str, u64, u64)> + '_ {
        PHASES.into_iter().zip(&self.timings).map(|(phase, &(count, ticks))| (phase, count, ticks))
    }
}

#[cfg(target_os = "espidf")]
unsafe extern "C" {
    fn uvm_profile_cycle_count() -> u32;
}

#[derive(Clone, Copy)]
pub(crate) struct Stamp {
    #[cfg(target_os = "espidf")]
    start: u32,
    #[cfg(not(target_os = "espidf"))]
    start: std::time::Instant,
}

impl Stamp {
    #[inline]
    pub(crate) fn start() -> Self {
        Self {
            #[cfg(target_os = "espidf")]
            start: unsafe { uvm_profile_cycle_count() },
            #[cfg(not(target_os = "espidf"))]
            start: std::time::Instant::now(),
        }
    }

    #[inline]
    pub(crate) fn elapsed_at(self, end: Self) -> u64 {
        #[cfg(target_os = "espidf")]
        {
            // Individual synchronous intervals are shorter than a full wrap.
            u64::from(end.start.wrapping_sub(self.start))
        }
        #[cfg(not(target_os = "espidf"))]
        {
            end.start.duration_since(self.start).as_nanos().min(u64::MAX as u128) as u64
        }
    }
}

impl crate::Runtime {
    pub fn await_profile(&self) -> &AwaitProfile {
        &self.native.asynchronous.await_profile
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn ready_profiles_distinguish_private_pruning_and_verified_repeat() {
        let mut queue = crate::async_state::Scheduler::default();
        assert!(queue.consume_repeated_discard().unwrap());
        assert!(queue.consume_repeated_discard().unwrap());
        queue.register_private_wait().unwrap(); // Queued wait, outside consume.
        let count = |name| queue.await_profile.outcomes().find(|row| row.0 == name).unwrap().1;
        // Both calls used the general scheduler, even the one with no prune.
        assert_eq!(count("repeat-general"), 2);
        assert_eq!(count("repeat-fast"), 0);
        let spans = |name| queue.await_profile.timings().find(|row| row.0 == name).unwrap().1;
        assert_eq!(spans("consume"), 2);
        assert_eq!(spans("prune"), 1);
    }
}
