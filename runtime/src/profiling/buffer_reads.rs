// SilicTS buffer diagnostics. Project license not selected.
// Only profiling builds keep these per-owner counters.
use super::awaits::Stamp;

const PATHS: [&str; 4] = ["index", "data-view", "register", "general"];

#[derive(Default)]
struct Counter {
    calls: u64,
    samples: u64,
    elapsed: [u64; 3],
}

#[derive(Default)]
pub(crate) struct BufferReads([Counter; PATHS.len()]);

pub(crate) struct Sample {
    path: usize,
    start: Stamp,
}

impl BufferReads {
    #[inline]
    pub(crate) fn begin(&mut self, path: usize) -> Option<Sample> {
        let count = &mut self.0[path].calls;
        let sample = *count & 63 == 0;
        *count = count.saturating_add(1);
        sample.then(|| Sample {
            path,
            start: Stamp::start(),
        })
    }

    // Take all timestamps before updating the totals. A trap counts as an
    // attempt but cannot publish a partial sample for the earlier phases.
    #[inline]
    pub(crate) fn finish(
        &mut self,
        sample: Option<Sample>,
        checked: Option<Stamp>,
        read: Option<Stamp>,
    ) {
        if let (Some(sample), Some(checked), Some(read)) = (sample, checked, read) {
            let end = Stamp::start();
            let counter = &mut self.0[sample.path];
            counter.samples = counter.samples.saturating_add(1);
            let times = [
                sample.start.elapsed_at(checked),
                checked.elapsed_at(read),
                read.elapsed_at(end),
            ];
            for (elapsed, delta) in counter.elapsed.iter_mut().zip(times) {
                *elapsed = elapsed.saturating_add(delta);
            }
        }
    }

    // The board protocol has a fixed row per path, including unused paths.
    // This distinguishes a valid zero count from a lost serial line.
    pub(crate) fn rows(&self) -> impl Iterator<Item = (&'static str, u64, u64, [u64; 3])> + '_ {
        PATHS
            .into_iter()
            .zip(&self.0)
            .map(|(path, c)| (path, c.calls, c.samples, c.elapsed))
    }
}

impl crate::Runtime {
    /// Attempts, completed samples and phase totals in target cycles (host ns).
    pub fn buffer_read_profile(
        &self,
    ) -> impl Iterator<Item = (&'static str, u64, u64, [u64; 3])> + '_ {
        self.native.profiler.buffer_reads.rows()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sampled_reads_keep_attempts_separate_and_reset_all_phases() {
        let mut profile = super::super::State::default();
        let reads = &mut profile.buffer_reads;
        for _ in 0..129 {
            let sample = reads.begin(1);
            let checked = sample.as_ref().map(|_| Stamp::start());
            let read = sample.as_ref().map(|_| Stamp::start());
            reads.finish(sample, checked, read);
        }
        let _failed = reads.begin(2);
        let counts = reads
            .rows()
            .map(|(key, calls, n, _)| (key, calls, n))
            .collect::<Vec<_>>();
        assert_eq!(counts, [("index", 0, 0), ("data-view", 129, 3), ("register", 1, 0), ("general", 0, 0)]);
        profile.reset();
        assert_eq!(
            profile.buffer_reads.rows().collect::<Vec<_>>(),
            super::PATHS.map(|path| (path, 0, 0, [0; 3])),
        );
    }
}
