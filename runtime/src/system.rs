// uVM execution control and application watchdog. Project license not selected.
// The desktop monitor owns only a clock and atomics, never VM values or callbacks.
use super::{NativeState, Result, Value};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

#[derive(Default, Debug)]
struct Control {
    cancelled: AtomicBool,
    expired: AtomicBool,
}

/// A host may cancel running interpreted or AOT code from another thread.
/// Cancellation is observed at the next VM instruction or native-call return.
#[derive(Clone, Default, Debug)]
pub struct ExecutionControl(Arc<Control>);

impl ExecutionControl {
    pub fn cancel(&self) {
        self.0.cancelled.store(true, Ordering::Release);
    }
    pub fn is_cancelled(&self) -> bool {
        self.0.cancelled.load(Ordering::Acquire)
    }
    pub fn failure(&self) -> Option<&'static str> {
        if self.0.expired.load(Ordering::Acquire) {
            Some("application watchdog timeout")
        } else if self.is_cancelled() {
            Some("application execution cancelled")
        } else {
            None
        }
    }
    /// Only the execution owner may clear cancellation, after execution has
    /// stopped and immediately before an explicit reset. Other hosts should
    /// replace the token so delayed cancellation cannot affect the next run.
    pub fn clear_cancelled(&self) {
        self.0.cancelled.store(false, Ordering::Release);
    }
    pub(super) fn clear_watchdog(&self) {
        self.0.expired.store(false, Ordering::Release);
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
                        worker_control.0.expired.store(true, Ordering::Release);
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
            self.control.0.expired.store(true, Ordering::Release);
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
            self.control.0.expired.store(true, Ordering::Release);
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
            self.control.0.expired.store(true, Ordering::Release);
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
