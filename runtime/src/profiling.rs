// SilicTS optional invocation profiling. Project license not yet selected.
//! Inclusive elapsed time while functions execute on their runtime owner.
//! Await suspension and host idle are excluded; synchronous waits and OS
//! preemption remain included. These are not thread CPU-cycle measurements.

#[cfg(feature = "profiling")]
pub mod awaits;
#[cfg(feature = "profiling")]
mod buffer_reads;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FunctionProfile {
    pub function: usize,
    pub name: String,
    /// Logical invocations; resuming an existing async function is not a call.
    pub calls: u64,
    /// Active execution slices, including resumed async continuations.
    pub segments: u64,
    pub active_ns: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProfileSnapshot {
    pub enabled: bool,
    pub functions: Vec<FunctionProfile>,
    /// Maximum observed managed/dynamic depth. Private inlined leaves have no
    /// separate profiler entry and remain attributed to their caller.
    pub max_call_depth: usize,
    pub inlined_calls_attributed_to_caller: bool,
}

#[cfg(feature = "profiling")]
use std::time::Instant;

#[cfg(feature = "profiling")]
#[derive(Default)]
struct Counters {
    calls: u64,
    segments: u64,
    active_ns: u64,
}

#[cfg(feature = "profiling")]
struct Activation {
    function: usize,
    started: Instant,
}

#[cfg(feature = "profiling")]
#[derive(Default)]
pub(super) struct State {
    pub(crate) buffer_reads: buffer_reads::BufferReads,
    counters: Vec<Counters>,
    active: Vec<Activation>,
    max_depth: usize,
}

#[cfg(feature = "profiling")]
impl State {
    fn counters(&mut self, function: usize) -> Option<&mut Counters> {
        // Package verification already imposes this limit; retain the bound in
        // diagnostics so malformed trusted instrumentation cannot grow forever.
        if function >= 4096 {
            return None;
        }
        self.counters
            .resize_with(self.counters.len().max(function + 1), Counters::default);
        self.counters.get_mut(function)
    }

    pub(super) fn enter(&mut self, function: usize, resumed: bool, depth: usize) -> usize {
        self.enter_at(function, resumed, depth, Instant::now())
    }

    fn enter_at(&mut self, function: usize, resumed: bool, depth: usize, now: Instant) -> usize {
        let mark = self.active.len();
        if mark >= super::MAX_CALL_DEPTH {
            return mark;
        }
        let Some(counters) = self.counters(function) else {
            return mark;
        };
        counters.calls = counters.calls.saturating_add(u64::from(!resumed));
        counters.segments = counters.segments.saturating_add(1);
        self.max_depth = self.max_depth.max(depth);
        self.active.push(Activation {
            function,
            started: now,
        });
        mark
    }

    pub(super) fn leave(&mut self) {
        self.leave_to(self.active.len().saturating_sub(1));
    }

    pub(super) fn leave_to(&mut self, mark: usize) {
        self.leave_to_at(mark, Instant::now());
    }

    fn leave_to_at(&mut self, mark: usize, now: Instant) {
        while self.active.len() > mark {
            let activation = self.active.pop().unwrap();
            let elapsed = now
                .saturating_duration_since(activation.started)
                .as_nanos()
                .min(u64::MAX as u128) as u64;
            let counters = &mut self.counters[activation.function];
            counters.active_ns = counters.active_ns.saturating_add(elapsed);
        }
    }

    pub(super) fn scalar(&mut self, function: usize, depth: usize, started: Instant) {
        self.scalar_at(function, depth, started, Instant::now());
    }

    fn scalar_at(&mut self, function: usize, depth: usize, started: Instant, now: Instant) {
        let Some(counters) = self.counters(function) else {
            return;
        };
        counters.calls = counters.calls.saturating_add(1);
        counters.segments = counters.segments.saturating_add(1);
        let elapsed = now
            .saturating_duration_since(started)
            .as_nanos()
            .min(u64::MAX as u128) as u64;
        counters.active_ns = counters.active_ns.saturating_add(elapsed);
        self.max_depth = self.max_depth.max(depth);
    }

    fn reset(&mut self) {
        self.buffer_reads = Default::default();
        for counters in &mut self.counters {
            *counters = Counters::default();
        }
        let now = Instant::now();
        for activation in &mut self.active {
            activation.started = now;
        }
        self.max_depth = self.active.len();
    }
}

impl super::Runtime {
    /// Runtime-owner counters only. Explicit worker runtimes own separate
    /// counters; this snapshot does not aggregate them across threads.
    pub fn profile_snapshot(&self) -> ProfileSnapshot {
        #[cfg(feature = "profiling")]
        {
            let profile = &self.native.profiler;
            ProfileSnapshot {
                enabled: true,
                functions: profile
                    .counters
                    .iter()
                    .enumerate()
                    .filter(|(_, counts)| counts.segments != 0)
                    .map(|(function, counts)| FunctionProfile {
                        function,
                        name: self
                            .package
                            .functions
                            .get(function)
                            .map(|function| function.name.to_string())
                            .unwrap_or_default(),
                        calls: counts.calls,
                        segments: counts.segments,
                        active_ns: counts.active_ns,
                    })
                    .collect(),
                max_call_depth: profile.max_depth,
                inlined_calls_attributed_to_caller: true,
            }
        }
        #[cfg(not(feature = "profiling"))]
        ProfileSnapshot {
            enabled: false,
            functions: Vec::new(),
            max_call_depth: 0,
            inlined_calls_attributed_to_caller: true,
        }
    }

    /// Clear diagnostics without changing application values, instruction
    /// budgets, pending async tasks, or the watchdog policy.
    pub fn reset_profile(&mut self) {
        #[cfg(feature = "profiling")]
        {
            self.native.profiler.reset();
            self.native.asynchronous.await_profile = Default::default();
        }
    }
}

#[cfg(all(test, feature = "profiling"))]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn nested_time_is_inclusive_and_suspended_time_is_excluded() {
        let mut state = State::default();
        let start = Instant::now();
        let parent = state.enter_at(0, false, 1, start);
        let child = state.enter_at(1, false, 2, start + Duration::from_nanos(10));
        state.leave_to_at(child, start + Duration::from_nanos(30));
        state.leave_to_at(parent, start + Duration::from_nanos(40));
        let resumed = state.enter_at(0, true, 1, start + Duration::from_secs(1));
        state.leave_to_at(
            resumed,
            start + Duration::from_secs(1) + Duration::from_nanos(5),
        );
        assert_eq!(state.counters[0].calls, 1);
        assert_eq!(state.counters[0].segments, 2);
        assert_eq!(state.counters[0].active_ns, 45);
        assert_eq!(state.counters[1].calls, 1);
        assert_eq!(state.counters[1].active_ns, 20);
        assert_eq!(state.max_depth, 2);
    }

    #[test]
    fn scalar_adapters_and_reset_are_bounded_and_independent_of_execution() {
        let mut state = State::default();
        let start = Instant::now();
        state.scalar_at(3, 4, start, start + Duration::from_nanos(20));
        assert_eq!(state.counters[3].calls, 1);
        assert_eq!(state.counters[3].active_ns, 20);
        assert_eq!(state.max_depth, 4);
        state.scalar_at(4096, 5, start, start);
        assert_eq!(state.counters.len(), 4);
        state.reset();
        assert_eq!(state.counters[3].calls, 0);
        assert_eq!(state.counters[3].active_ns, 0);
        assert_eq!(state.max_depth, 0);
    }

    #[test]
    fn execution_hooks_count_nested_calls_without_changing_instruction_metrics() {
        use crate::tests::{function, instruction};
        let mut functions = vec![
            function(
                vec![
                    instruction(0, 0, 0, 0),
                    instruction(33, 1, 1, 1 << 16),
                    instruction(16, 1, 0, 0),
                ],
                2,
            ),
            function(
                vec![
                    instruction(0, 1, 0, 0),
                    instruction(4, 1, 0, 1),
                    instruction(16, 1, 0, 0),
                ],
                2,
            ),
        ];
        functions[1].arity = 1;
        let mut native = crate::NativeState::default();
        let mut metrics = crate::Metrics::default();
        let result = crate::execution::execute_arguments(
            &functions,
            0,
            &[],
            &[],
            &[crate::Value::Number(7.0)],
            &mut [],
            &mut [],
            0,
            &mut metrics,
            &mut 0,
            &mut native,
            &crate::Assets::default(),
            None,
        )
        .unwrap();
        assert_eq!(result.0, crate::Value::Number(14.0));
        assert_eq!(metrics.instructions, 6);
        assert_eq!(native.profiler.counters[0].calls, 1);
        assert_eq!(native.profiler.counters[1].calls, 1);
        assert_eq!(native.profiler.max_depth, 2);
        assert!(native.profiler.counters[0].active_ns >= native.profiler.counters[1].active_ns);
        assert!(native.profiler.active.is_empty());
    }

    #[test]
    fn public_snapshot_reset_and_disposal_preserve_application_behavior() {
        let mut runtime = crate::Runtime::new(crate::tests::fixture(), 0).unwrap();
        let initial = runtime.profile_snapshot();
        assert!(initial.enabled);
        assert!(!initial.functions.is_empty());
        assert!(initial.inlined_calls_attributed_to_caller);
        assert!(runtime.native.asynchronous.consume_repeated_discard().unwrap());
        assert!(runtime.await_profile().outcomes().any(|(_, n)| n != 0));
        runtime.native.asynchronous.await_profile.initial.finish(
            awaits::Sample { site: (0, 1), timer: true, private: None, start: awaits::Stamp::start() },
            crate::aot::AWAIT_READY_DISCARD, crate::aot::OK, None,
        );
        assert_eq!(runtime.await_profile().initial_sites()[1].1, Some((0, 1)));
        runtime.reset_profile();
        assert!(runtime.await_profile().initial_sites().iter().all(|(_, site)| site.is_none()));
        assert!(runtime.await_profile().private_frames().iter().all(|(_, f)| f.count == 0));
        assert!(runtime.await_profile().initial_timings().all(|(_, first, n, ticks)| (first, n, ticks) == (None, 0, 0)));
        assert!(runtime.await_profile().outcomes().all(|(_, n)| n == 0));
        assert!(runtime.await_profile().timings().all(|(_, n, ticks)| (n, ticks) == (0, 0)));
        assert!(runtime.profile_snapshot().functions.is_empty());
        runtime.command("click 2").unwrap();
        let clicked = runtime.profile_snapshot();
        assert!(!clicked.functions.is_empty());
        assert!(clicked.functions.iter().all(|function| function.calls > 0));
        assert!(runtime.native.asynchronous.consume_repeated_discard().unwrap());
        runtime.command("dispose").unwrap();
        assert!(runtime.await_profile().outcomes().any(|(_, n)| n != 0));
        assert_eq!(runtime.profile_snapshot(), clicked);
        runtime.command("reset").unwrap();
        let reset = runtime.profile_snapshot();
        assert!(!reset.functions.is_empty());
        assert!(reset.functions.iter().all(|function| function.calls == 1));
    }

    unsafe extern "C" fn profiled_caller(ctx: *mut crate::aot::Context) -> i32 {
        use crate::aot::*;
        for pc in 0..4 {
            let tick = uvm_aot_tick(ctx, 0, pc);
            if tick != OK {
                return tick;
            }
            let status = match pc {
                0 => uvm_aot_closure(ctx, 0, 1, 0),
                1 => uvm_aot_const(ctx, 1, 0, 0),
                2 => uvm_aot_invoke(ctx, 2, 0, (1 << 16) | 1),
                _ => uvm_aot_return(ctx, 2),
            };
            if status != OK {
                return status;
            }
        }
        OK
    }
    unsafe extern "C" fn profiled_leaf(ctx: *mut crate::aot::Context) -> i32 {
        let tick = crate::aot::uvm_aot_tick(ctx, 1, 0);
        if tick != crate::aot::OK {
            return tick;
        }
        crate::aot::uvm_aot_return(ctx, 0)
    }
    unsafe extern "C" fn profiled_adapter(
        arguments: *const crate::aot::RawScalar,
        result: *mut crate::aot::RawScalar,
    ) -> i32 {
        *result = *arguments;
        crate::aot::OK
    }

    #[test]
    fn exact_dynamic_native_adapter_has_its_own_profile_without_a_managed_frame() {
        use crate::aot::*;
        use crate::tests::{function, instruction};
        let mut functions = vec![
            function(
                vec![
                    instruction(36, 0, 1, 0),
                    instruction(0, 1, 0, 0),
                    instruction(40, 2, 0, (1 << 16) | 1),
                    instruction(16, 2, 0, 0),
                ],
                3,
            ),
            function(vec![instruction(16, 0, 0, 0)], 1),
        ];
        functions[1].arity = 1;
        // SAFETY: both native functions and the scalar adapter implement exactly
        // the verified operations constructed above, with a Number-only guard.
        let compiled = unsafe {
            CompiledProgram::new_with_scalar_kernels(
                0,
                vec![profiled_caller, profiled_leaf],
                vec![
                    None,
                    Some(ScalarKernel {
                        version: SCALAR_KERNEL_VERSION,
                        parameters: &[11],
                        result: 11,
                        instructions: 1,
                        return_pc: 0,
                        depth: 1,
                        invoke: profiled_adapter,
                    }),
                ],
            )
        };
        let mut native = crate::NativeState::default();
        let mut metrics = crate::Metrics::default();
        let result = crate::execution::execute_arguments(
            &functions,
            0,
            &[],
            &[],
            &[crate::Value::Number(42.0)],
            &mut [],
            &mut [],
            0,
            &mut metrics,
            &mut 0,
            &mut native,
            &crate::Assets::default(),
            Some(&compiled),
        )
        .unwrap();
        assert_eq!(result.0, crate::Value::Number(42.0));
        assert_eq!(metrics.instructions, 5);
        assert_eq!(native.profiler.counters[0].calls, 1);
        assert_eq!(native.profiler.counters[1].calls, 1);
        assert_eq!(native.profiler.max_depth, 2);
        assert!(native.profiler.active.is_empty());
    }
}

#[cfg(all(test, not(feature = "profiling")))]
mod disabled_tests {
    #[test]
    fn default_build_has_disabled_empty_profile_api() {
        let mut runtime = crate::Runtime::new(crate::tests::fixture(), 0).unwrap();
        assert!(!runtime.profile_snapshot().enabled);
        assert!(runtime.profile_snapshot().functions.is_empty());
        runtime.reset_profile();
        assert_eq!(runtime.profile_snapshot().max_call_depth, 0);
    }
}
