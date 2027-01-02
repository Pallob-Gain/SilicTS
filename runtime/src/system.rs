// uVM execution control and application watchdog. Project license not selected.
// The desktop monitor owns only a clock and atomics, never VM values or callbacks.
use super::{NativeState, Result, Value};
use std::rc::Rc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// Acquire-load a 32-bit flag or counter word without an atomic libcall.
///
/// Xtensa ESP-IDF builds use `-s32c1i`, which turns every atomic
/// operation, even a load, into an `__atomic_*_N` call to ESP-IDF's
/// address-aware helpers. A naturally aligned 32-bit `l32i` is single-copy
/// atomic in internal RAM and PSRAM alike, and `memw` after it orders the
/// later accesses (acquire). Only read-modify-write operations need `s32c1i`
/// or the helpers' critical section, so writers keep the atomic methods.
#[inline(always)]
pub(crate) fn acquire_word(word: &AtomicU32) -> u32 {
    #[cfg(target_arch = "xtensa")]
    // SAFETY: `word` is a live, aligned AtomicU32. The block performs one
    // hardware-atomic 32-bit load followed by a memory barrier and writes no
    // memory. It omits `nomem`/`readonly`, so it is also a compiler barrier.
    unsafe {
        let value: u32;
        core::arch::asm!(
            "l32i {0}, {1}, 0",
            "memw",
            out(reg) value,
            in(reg) word.as_ptr(),
            options(nostack, preserves_flags),
        );
        value
    }
    #[cfg(not(target_arch = "xtensa"))]
    acquire_portable_word(word)
}

const CANCELLED: u32 = 1;
const EXPIRED: u32 = 2;
/// A thread of the application group failed. Only a reason to take the
/// checkpoint helper: the group itself holds the failure.
#[cfg(feature = "threading")]
const ATTENTION: u32 = 4;
#[cfg(not(feature = "threading"))]
const ATTENTION: u32 = 0;

#[derive(Default, Debug)]
struct Control {
    /// `CANCELLED | EXPIRED | ATTENTION`. One word, so every checkpoint
    /// observes all flags with a single inline load. Writers update it with a
    /// compare-exchange loop (Release), so a cancellation and a watchdog
    /// expiry racing from different threads never overwrite each other.
    flags: AtomicU32,
}

impl Control {
    /// Set and clear flag bits atomically. The writers (cancel, reset,
    /// watchdog expiry) are cold, so they use a compare-exchange loop: on
    /// ESP-IDF it calls the `__atomic_compare_exchange_4` helper every image
    /// already links, where `fetch_or`/`fetch_and` would each link two more
    /// IRAM helpers. One out-of-line copy serves every writer.
    #[inline(never)]
    fn update(&self, set: u32, clear: u32) {
        let mut current = acquire_word(&self.flags);
        loop {
            let next = (current | set) & !clear;
            match self.flags.compare_exchange_weak(
                current,
                next,
                Ordering::Release,
                Ordering::Relaxed,
            ) {
                Ok(_) => return,
                Err(actual) => current = actual,
            }
        }
    }
}

/// A host may cancel running interpreted or AOT code from another thread.
/// Cancellation is observed at the next VM instruction or native-call return.
#[derive(Clone, Default, Debug)]
pub struct ExecutionControl(Arc<Control>);

impl ExecutionControl {
    pub fn cancel(&self) {
        self.0.update(CANCELLED, 0);
    }
    pub fn is_cancelled(&self) -> bool {
        acquire_word(&self.0.flags) & CANCELLED != 0
    }
    /// A watchdog expiry takes precedence over cancellation.
    #[inline]
    pub fn failure(&self) -> Option<&'static str> {
        let flags = acquire_word(&self.0.flags);
        #[cfg(all(target_os = "espidf", feature = "test-control"))]
        if flags & (CANCELLED | EXPIRED) != 0 {
            extern "C" {
                fn uvm_test_control_observe(address: usize, word: u32);
            }
            // The test-only observer records the first failing owner read.
            // It accepts the address as an identity and never dereferences it.
            unsafe { uvm_test_control_observe(self.test_address(), flags) };
        }
        if flags & EXPIRED != 0 {
            Some("application watchdog timeout")
        } else if flags & CANCELLED != 0 {
            Some("application execution cancelled")
        } else {
            None
        }
    }
    #[cfg(feature = "test-control")]
    pub fn test_expire(&self) {
        self.expire();
    }
    #[cfg(feature = "test-control")]
    pub fn test_word(&self) -> u32 {
        acquire_word(&self.0.flags)
    }
    #[cfg(feature = "test-control")]
    pub fn test_address(&self) -> usize {
        self.0.flags.as_ptr() as usize
    }
    /// Only the execution owner may clear cancellation, after execution has
    /// stopped and immediately before an explicit reset. Other hosts should
    /// replace the token so delayed cancellation cannot affect the next run.
    pub fn clear_cancelled(&self) {
        self.0.update(0, CANCELLED);
    }
    pub(super) fn clear_watchdog(&self) {
        self.0.update(0, EXPIRED | ATTENTION);
    }
    /// The word native countdown checkpoints poll. Zero means that neither
    /// `failure` nor the thread group can stop this owner. The address stays
    /// valid while any clone of this control lives.
    pub(super) fn poll_word(&self) -> *const AtomicU32 {
        &self.0.flags
    }
    /// Make every countdown checkpoint of this owner take the helper until
    /// the next reset. A late or stale request costs time only.
    #[cfg(feature = "threading")]
    pub(super) fn interrupt(&self) {
        self.0.update(ATTENTION, 0);
    }
    #[cfg(feature = "threading")]
    pub(super) fn downgrade(&self) -> WeakControl {
        WeakControl(Arc::downgrade(&self.0))
    }
    /// The watchdog writer: the desktop monitor thread or an owner check.
    pub(crate) fn expire(&self) {
        self.0.update(EXPIRED, 0);
    }
}

/// A thread group's reference to one of its owners' controls.
#[cfg(feature = "threading")]
#[derive(Debug)]
pub(super) struct WeakControl(std::sync::Weak<Control>);

#[cfg(feature = "threading")]
impl WeakControl {
    pub(super) fn upgrade(&self) -> Option<ExecutionControl> {
        self.0.upgrade().map(ExecutionControl)
    }
}

#[derive(Debug)]
pub(super) struct WatchdogHandle;

struct Clock {
    deadline: Instant,
    stopped: bool,
}

struct Monitor {
    clock: Arc<(Mutex<Clock>, Condvar)>,
    thread: Option<JoinHandle<()>>,
    timeout: Duration,
    control: ExecutionControl,
}

impl Monitor {
    fn start(timeout_ms: u32, control: ExecutionControl) -> Result<Self> {
        let timeout = Duration::from_millis(u64::from(timeout_ms));
        let clock = Arc::new((
            Mutex::new(Clock {
                deadline: Instant::now() + timeout,
                stopped: false,
            }),
            Condvar::new(),
        ));
        let worker_clock = clock.clone();
        let worker_control = control.clone();
        let thread = std::thread::Builder::new()
            .name("uvm-watchdog".into())
            .spawn(move || {
                let (lock, wake) = &*worker_clock;
                let mut state = lock.lock().unwrap_or_else(|error| error.into_inner());
                loop {
                    if state.stopped {
                        break;
                    }
                    let now = Instant::now();
                    if now >= state.deadline {
                        worker_control.expire();
                        break;
                    }
                    let wait = state.deadline - now;
                    state = wake
                        .wait_timeout(state, wait)
                        .unwrap_or_else(|error| error.into_inner())
                        .0;
                }
            })
            .map_err(|error| format!("cannot start application watchdog: {error}"))?;
        Ok(Self {
            clock,
            thread: Some(thread),
            timeout,
            control,
        })
    }
    fn check(&self) -> Result<()> {
        let state = self
            .clock
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if Instant::now() >= state.deadline {
            self.control.expire();
        }
        self.control
            .failure()
            .map_or(Ok(()), |error| Err(error.into()))
    }
    fn feed(&self) -> Result<()> {
        let (lock, wake) = &*self.clock;
        let mut state = lock.lock().unwrap_or_else(|error| error.into_inner());
        let now = Instant::now();
        if now >= state.deadline {
            self.control.expire();
        }
        if let Some(error) = self.control.failure() {
            return Err(error.into());
        }
        state.deadline = now + self.timeout;
        wake.notify_one();
        Ok(())
    }
    fn stop_checked(&self) -> Result<()> {
        let (lock, wake) = &*self.clock;
        let mut state = lock.lock().unwrap_or_else(|error| error.into_inner());
        if Instant::now() >= state.deadline {
            self.control.expire();
        }
        if let Some(error) = self.control.failure() {
            return Err(error.into());
        }
        // Validate and disarm under the same lock: scheduling between a check
        // and Drop must not allow an already expired deadline to be cancelled.
        state.stopped = true;
        wake.notify_one();
        Ok(())
    }
}

impl Drop for Monitor {
    fn drop(&mut self) {
        self.clock
            .0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .stopped = true;
        self.clock.1.notify_one();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[derive(Default)]
pub(super) struct SystemState {
    pub control: ExecutionControl,
    watchdog: Option<Rc<WatchdogHandle>>,
    monitor: Option<Monitor>,
}

impl SystemState {
    pub fn with_control(control: ExecutionControl) -> Self {
        Self {
            control,
            ..Self::default()
        }
    }
    pub fn check(&self) -> Result<()> {
        self.control
            .failure()
            .map_or(Ok(()), |error| Err(error.into()))
    }
    fn handle(&self, value: &Value) -> Result<()> {
        self.check()?;
        let Value::Watchdog(handle) = value else {
            return Err("operation requires an opaque watchdog handle".into());
        };
        if !self
            .watchdog
            .as_ref()
            .is_some_and(|active| Rc::ptr_eq(active, handle))
        {
            return Err(
                "watchdog handle is stopped, stale or belongs to another application".into(),
            );
        }
        if let Some(monitor) = &self.monitor {
            monitor.check()?;
        }
        Ok(())
    }
}

impl NativeState {
    pub(super) fn scheduler_yield(&mut self) -> Result<Value> {
        self.system.check()?;
        self.commit_serial()?;
        if let Some(platform) = &self.platform {
            platform.borrow_mut().scheduler_yield()?;
        } else {
            // The VM runs on a worker in the GUI. Blocking that worker briefly
            // gives the host time to poll transports/UI without reentrant calls.
            std::thread::sleep(Duration::from_millis(1));
        }
        self.system.check()?;
        Ok(Value::Null)
    }

    pub(super) fn watchdog_start(&mut self, timeout: &Value) -> Result<Value> {
        self.system.check()?;
        let timeout = timeout.number()?;
        if !timeout.is_finite()
            || timeout.fract() != 0.0
            || !(1.0..=1073741823.0).contains(&timeout)
        {
            return Err("watchdog timeoutMs must be an integer from 1 to 1073741823".into());
        }
        if self.system.watchdog.is_some() {
            return Err("application watchdog is already active".into());
        }
        if let Some(platform) = &self.platform {
            // Hardware monitoring must expire independently of VM instructions.
            platform.borrow_mut().watchdog_start(timeout as u32)?;
        } else {
            self.system.monitor =
                Some(Monitor::start(timeout as u32, self.system.control.clone())?);
        }
        let handle = Rc::new(WatchdogHandle);
        self.system.watchdog = Some(handle.clone());
        Ok(Value::Watchdog(handle))
    }
    pub(super) fn watchdog_feed(&mut self, handle: &Value) -> Result<Value> {
        self.system.handle(handle)?;
        if let Some(platform) = &self.platform {
            platform.borrow_mut().watchdog_feed()?;
        }
        if let Some(monitor) = &self.system.monitor {
            monitor.feed()?;
        }
        Ok(Value::Null)
    }
    pub(super) fn watchdog_stop(&mut self, handle: &Value) -> Result<Value> {
        self.system.handle(handle)?;
        if let Some(platform) = &self.platform {
            platform.borrow_mut().watchdog_stop()?;
        }
        if let Some(monitor) = &self.system.monitor {
            monitor.stop_checked()?;
        }
        self.system.monitor = None;
        self.system.watchdog = None;
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_control_word_keeps_watchdog_precedence_and_independent_clears() {
        let control = ExecutionControl::default();
        assert_eq!(control.failure(), None);
        control.cancel();
        assert!(control.is_cancelled());
        assert_eq!(control.failure(), Some("application execution cancelled"));
        control.expire();
        assert_eq!(control.failure(), Some("application watchdog timeout"));
        // Clearing one flag leaves the other observable.
        control.clear_cancelled();
        assert!(!control.is_cancelled());
        assert_eq!(control.failure(), Some("application watchdog timeout"));
        control.cancel();
        control.clear_watchdog();
        assert_eq!(control.failure(), Some("application execution cancelled"));
        control.clear_cancelled();
        assert_eq!(control.failure(), None);
        let word = AtomicU32::new(7);
        assert_eq!(acquire_word(&word), 7);
    }

    #[test]
    fn concurrent_cancellation_and_watchdog_expiry_are_both_observed() {
        // Writers use read-modify-write on the shared word, so neither
        // thread's flag can overwrite the other's, in either order.
        for _ in 0..64 {
            let control = ExecutionControl::default();
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let (watchdog, gate) = (control.clone(), barrier.clone());
            let expire = std::thread::spawn(move || {
                gate.wait();
                watchdog.expire();
            });
            barrier.wait();
            control.cancel();
            expire.join().unwrap();
            assert!(control.is_cancelled());
            assert_eq!(control.failure(), Some("application watchdog timeout"));
            control.clear_watchdog();
            assert_eq!(control.failure(), Some("application execution cancelled"));
        }
    }

    #[test]
    fn compare_exchange_writers_never_lose_the_other_flag() {
        // Each thread sets and clears only its own bit; the loop must retry
        // when the other thread changed the word, so both final sets remain.
        for _ in 0..16 {
            let control = ExecutionControl::default();
            let barrier = Arc::new(std::sync::Barrier::new(2));
            let (watchdog, gate) = (control.clone(), barrier.clone());
            let expire = std::thread::spawn(move || {
                gate.wait();
                for _ in 0..2_000 {
                    watchdog.expire();
                    watchdog.clear_watchdog();
                }
                watchdog.expire();
            });
            barrier.wait();
            for _ in 0..2_000 {
                control.cancel();
                control.clear_cancelled();
            }
            control.cancel();
            expire.join().unwrap();
            assert_eq!(acquire_word(&control.0.flags), CANCELLED | EXPIRED);
        }
    }

    #[test]
    fn monitor_expires_without_vm_execution_and_cannot_be_fed_late() {
        let control = ExecutionControl::default();
        let monitor = Monitor::start(20, control.clone()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while control.failure().is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(control.failure(), Some("application watchdog timeout"));
        assert!(monitor.feed().is_err());
        assert!(monitor.stop_checked().is_err());
    }
    #[test]
    fn stopping_monitor_cancels_deadline_and_handles_cannot_be_reused() {
        let mut native = NativeState::default();
        let handle = native.watchdog_start(&Value::Number(100.0)).unwrap();
        assert!(native.watchdog_start(&Value::Number(100.0)).is_err());
        native.watchdog_feed(&handle).unwrap();
        native.watchdog_stop(&handle).unwrap();
        let next = native.watchdog_start(&Value::Number(100.0)).unwrap();
        assert!(native.watchdog_feed(&handle).is_err());
        native.watchdog_stop(&next).unwrap();
        std::thread::sleep(Duration::from_millis(110));
        assert!(native.system.control.failure().is_none());
    }
}

#[cfg(not(target_arch = "xtensa"))]
#[inline(always)]
fn acquire_portable_word(word: &AtomicU32) -> u32 {
    #[cfg(all(target_arch = "riscv32", target_os = "espidf"))]
    // SAFETY: AtomicU32 supplies a live, naturally aligned word in ordinary
    // shared memory. RV32 guarantees a single-copy atomic aligned LW even
    // without the A extension. FENCE R,RW gives the acquire ordering across
    // harts, and omitting nomem/readonly also barriers compiler memory access.
    // Keep release updates and all read-modify-write operations atomic.
    unsafe {
        let value: u32;
        core::arch::asm!(
            "lw {0}, 0({1})",
            "fence r, rw",
            out(reg) value,
            in(reg) word.as_ptr(),
            options(nostack),
        );
        value
    }
    #[cfg(not(all(target_arch = "riscv32", target_os = "espidf")))]
    word.load(Ordering::Acquire)
}
