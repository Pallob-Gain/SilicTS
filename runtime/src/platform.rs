// uVM physical-platform interface. Project license not yet selected.
//! Hardware operations, with UART output committed at yields and callback completion.
use std::cell::RefCell;
use std::rc::Rc;

pub use super::board_policy::{
    BoardPolicy, ConsoleUart, DriverPolicy, Geometry as DriverGeometry, PinPolicy,
};
pub use super::gpio::GpioMode;
pub use super::hardware::{
    Bus, Connection, Display, DisplayOrientation, DriveConfig, DriveConnection, FlashPartition,
    Gpio, Hardware as HardwareDescription, ResolvedTouch, Touch, TouchConnection, TouchOrientation,
    Uart,
};
pub use super::peripherals::{GpioEvent, GpioInterrupt, Peripheral};

/// Optional stateless clocks, cached after hardware configuration. An
/// infallible source can sample without borrowing the device on every read.
#[derive(Clone, Copy)]
pub struct ClockHook {
    pub monotonic: fn() -> i64,
    pub wall: fn() -> i64,
}

/// Owner-only native readiness check. The private pointer keeps a safe
/// trait implementation from substituting a callback with unmet preconditions.
#[repr(transparent)]
pub struct AsyncCheckpointDue {
    probe: unsafe extern "C" fn() -> i32,
    owner: std::marker::PhantomData<Rc<()>>,
}

impl AsyncCheckpointDue {
    /// # Safety
    /// The callback must be callable on this execution owner throughout
    /// the configured lifetime. It must not unwind, block or dispatch jobs.
    pub unsafe fn new(probe: unsafe extern "C" fn() -> i32) -> Self {
        Self { probe, owner: std::marker::PhantomData }
    }

    #[inline(always)]
    pub(crate) fn due(&self) -> bool {
        // The runtime only calls this after configure and before shutdown.
        unsafe { (self.probe)() != 0 }
    }

    #[cfg(test)]
    pub(crate) fn constant(due: bool) -> Self {
        extern "C" fn yes() -> i32 { 1 }
        extern "C" fn no() -> i32 { 0 }
        Self { probe: if due { yes } else { no }, owner: std::marker::PhantomData }
    }
}

/// An application's exclusively owned hardware backend. All methods run on its
/// execution thread. Configure and shutdown must support repeated reset cycles.
/// Shutdown must also release partially configured hardware after an error.
pub trait PlatformHardware {
    fn configure(&mut self, hardware: &HardwareDescription) -> Result<(), String>;
    fn gpio_read(&mut self, pin: u16) -> Result<bool, String>;
    fn gpio_write(&mut self, pin: u16, value: bool) -> Result<(), String>;
    /// Reconfigure an owned GPIO and return its observed level. `initial` is
    /// the retained output latch, applied before enabling either output mode.
    fn gpio_set_mode(
        &mut self,
        _pin: u16,
        _mode: GpioMode,
        _initial: bool,
    ) -> Result<bool, String> {
        Err("GPIO mode changes are unsupported on this platform".into())
    }
    fn serial_write(&mut self, port: u8, bytes: &[u8]) -> Result<(), String>;
    /// Set a configured display's backlight percentage. A platform may reject
    /// displays that do not have a controllable backlight.
    fn display_brightness(&mut self, _percent: f64) -> Result<(), String> {
        Err("display brightness is unsupported on this platform".into())
    }
    /// Full-duplex synchronous transfer. None is a recoverable timeout/device
    /// failure; Err is a platform invariant failure. Chip select is application GPIO.
    fn spi_transfer(
        &mut self,
        _port: u8,
        _bytes: &[u8],
        _frequency_hz: u32,
        _mode: u8,
    ) -> Result<Option<Vec<u8>>, String> {
        Err("SPI transfers are unsupported on this platform".into())
    }
    /// Write followed by repeated-START read. Empty write/read phases are omitted.
    /// None means NACK/timeout; Some(empty) acknowledges a write-only operation.
    fn i2c_transfer(
        &mut self,
        _port: u8,
        _address: u8,
        _write: &[u8],
        _read_length: usize,
    ) -> Result<Option<Vec<u8>>, String> {
        Err("I2C transfers are unsupported on this platform".into())
    }
    fn adc_read(&mut self, _resource: u16) -> Result<u16, String> {
        Err("ADC is unsupported on this platform".into())
    }
    fn pwm_duty(&mut self, _resource: u16, _duty: f64) -> Result<(), String> {
        Err("PWM is unsupported on this platform".into())
    }
    fn pcnt_read(&mut self, _resource: u16) -> Result<i32, String> {
        Err("PCNT is unsupported on this platform".into())
    }
    fn pcnt_clear(&mut self, _resource: u16) -> Result<(), String> {
        Err("PCNT is unsupported on this platform".into())
    }
    fn rmt_transmit(&mut self, _resource: u16, _bytes: &[u8]) -> Result<(), String> {
        Err("RMT is unsupported on this platform".into())
    }
    fn encoder_generate(
        &mut self,
        _resource: u16,
        _cycles: u32,
        _direction: i32,
    ) -> Result<(), String> {
        Err("encoder generation is unsupported on this platform".into())
    }
    fn encoder_start(&mut self, _resource: u16, _direction: i32) -> Result<(), String> {
        Err("encoder generation is unsupported on this platform".into())
    }
    fn encoder_stop(&mut self, _resource: u16) -> Result<(), String> {
        Err("encoder generation is unsupported on this platform".into())
    }
    fn poll_gpio_events(&mut self) -> Result<Vec<GpioEvent>, String> {
        Ok(Vec::new())
    }
    /// Disable one configured input interrupt and discard its queued events.
    /// Other inputs and the GPIO level itself remain available.
    fn gpio_remove_interrupt(&mut self, _pin: u16) -> Result<(), String> {
        Err("GPIO interrupt removal is unsupported on this platform".into())
    }
    /// Start a trusted asynchronous operation without blocking or reentering the
    /// runtime. The request owns its bytes; only the completion sender may cross
    /// to a worker/task. A failed start must release any partially acquired work.
    ///
    /// Fixed firmware without the completion bridge (`fixed-no-native-async`)
    /// has no provider methods, so its platform vtable links none of them.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
    fn native_async_start(
        &mut self,
        _request: super::native_async::Request,
        _completion: super::native_async::CompletionSender,
    ) -> Result<(), super::native_async::StartError> {
        Err(super::native_async::StartError::Rejected(
            "asynchronous native operation is unavailable on this platform".into(),
        ))
    }
    /// Cancel an accepted operation exactly once. Release its owned request and
    /// platform resources; late completions are rejected by the closed identity.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
    fn native_async_cancel(&mut self, _id: super::native_async::OperationId) {}

    /// Drain owned native completions on the runtime owner, never in an ISR.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
    fn native_async_poll(&mut self) -> Result<(), String> {
        Ok(())
    }
    /// Optional owner-only readiness probe cached after configuration.
    /// Returning false promises that async_checkpoint would have no effect.
    /// This must never dispatch events, block or change application state.
    fn async_checkpoint_due(&self) -> Option<AsyncCheckpointDue> {
        None
    }
    /// Let native OS tasks progress between completed async jobs. This must not
    /// reenter application code, settle native completions, or feed a watchdog.
    /// Hosts may throttle the work by elapsed time; ordinary synchronous code
    /// and its explicit yielding policy are unaffected.
    fn async_checkpoint(&mut self) -> Result<(), String> {
        Ok(())
    }
    /// Cooperatively service platform work without reentering application code.
    fn scheduler_yield(&mut self) -> Result<(), String> {
        std::thread::sleep(std::time::Duration::from_millis(1));
        Ok(())
    }
    fn watchdog_start(&mut self, _timeout_ms: u32) -> Result<(), String> {
        Err("application watchdog is unsupported on this platform".into())
    }
    fn watchdog_feed(&mut self) -> Result<(), String> {
        Err("application watchdog is not active".into())
    }
    fn watchdog_stop(&mut self) -> Result<(), String> {
        Err("application watchdog is not active".into())
    }
    fn wall_time_ms(&mut self) -> Result<f64, String> {
        Ok(wall_time_ms() as f64)
    }
    fn monotonic_us(&mut self) -> Result<f64, String> {
        Ok(monotonic_us() as f64)
    }
    fn wall_time_ms_i64(&mut self) -> Result<i64, String> {
        integral_sample(self.wall_time_ms()?)
    }
    fn monotonic_us_i64(&mut self) -> Result<i64, String> {
        integral_sample(self.monotonic_us()?)
    }
    fn clock_hook(&self) -> Option<ClockHook> {
        None
    }
    fn shutdown(&mut self);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn yield_commits_only_new_serial_bytes_and_never_duplicates_final_flush() {
        #[derive(Default)]
        struct Observed {
            bytes: Vec<u8>,
            yields: usize,
        }
        struct Host(Rc<RefCell<Observed>>);
        impl PlatformHardware for Host {
            fn configure(&mut self, _: &HardwareDescription) -> Result<(), String> {
                Ok(())
            }
            fn gpio_read(&mut self, _: u16) -> Result<bool, String> {
                Ok(false)
            }
            fn gpio_write(&mut self, _: u16, _: bool) -> Result<(), String> {
                Ok(())
            }
            fn serial_write(&mut self, port: u8, bytes: &[u8]) -> Result<(), String> {
                assert_eq!(port, 1);
                self.0.borrow_mut().bytes.extend_from_slice(bytes);
                Ok(())
            }
            fn scheduler_yield(&mut self) -> Result<(), String> {
                self.0.borrow_mut().yields += 1;
                Ok(())
            }
            fn shutdown(&mut self) {}
        }
        let observed = Rc::new(RefCell::new(Observed::default()));
        let mut native = crate::NativeState::default();
        native.platform = Some(Rc::new(RefCell::new(Box::new(Host(observed.clone())))));
        native.serial_ports = vec![1];
        native.serial = vec![crate::SerialState::default()];
        native.serial[0].tx.extend_from_slice(b"first");
        native.scheduler_yield().unwrap();
        native.scheduler_yield().unwrap();
        native.serial[0].tx.extend_from_slice(b"second");
        native.commit_serial().unwrap();
        native.commit_serial().unwrap();
        assert_eq!(observed.borrow().bytes, b"firstsecond");
        assert_eq!(observed.borrow().yields, 2);
        assert_eq!(native.serial[0].tx, b"firstsecond"); // Snapshot still describes the command.
    }
}

pub(super) type SharedHardware = Rc<RefCell<Box<dyn PlatformHardware>>>;

impl super::NativeState {
    pub(super) fn commit_serial(&mut self) -> Result<(), String> {
        let Some(platform) = &self.platform else {
            return Ok(());
        };
        let mut platform = platform.borrow_mut();
        for (port, serial) in self.serial_ports.iter().zip(&mut self.serial) {
            if serial.committed < serial.tx.len() {
                platform.serial_write(*port, &serial.tx[serial.committed..])?;
                serial.committed = serial.tx.len();
            }
        }
        Ok(())
    }
    pub(super) fn gpio_read(&mut self, resource: usize) -> Result<bool, String> {
        let value = self
            .gpio_values
            .get_mut(resource)
            .ok_or("GPIO resource is unavailable")?;
        if let Some(platform) = &self.platform {
            let pin = *self
                .gpio_pins
                .get(resource)
                .ok_or("GPIO pin is unavailable")?;
            *value = platform.borrow_mut().gpio_read(pin)?;
        }
        Ok(*value)
    }

    pub(super) fn gpio_write(&mut self, resource: usize, value: bool) -> Result<(), String> {
        if !self.gpio_mode(resource)?.is_output() {
            return Err("native GPIO write requires an output handle in its current mode".into());
        }
        let output = self
            .gpio_values
            .get_mut(resource)
            .ok_or("GPIO resource is unavailable")?;
        if let Some(platform) = &self.platform {
            let pin = *self
                .gpio_pins
                .get(resource)
                .ok_or("GPIO pin is unavailable")?;
            platform.borrow_mut().gpio_write(pin, value)?;
        }
        *output = value;
        self.gpio_latches[resource] = value;
        Ok(())
    }
}

const INVALID_SAMPLE: &str = "platform clock returned an out-of-range value";

fn integral_sample(sample: f64) -> Result<i64, String> {
    let integer = sample as i64;
    if integer as f64 == sample {
        Ok(integer)
    } else {
        Err(INVALID_SAMPLE.into())
    }
}

fn wall_time_ms() -> i64 {
    let now = std::time::SystemTime::now();
    match now.duration_since(std::time::UNIX_EPOCH) {
        Ok(d) => i64::try_from(d.as_millis()).unwrap_or(i64::MAX),
        Err(e) => -i64::try_from(e.duration().as_millis()).unwrap_or(i64::MAX),
    }
}

fn monotonic_us() -> i64 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    let elapsed = START.get_or_init(std::time::Instant::now).elapsed();
    i64::try_from(elapsed.as_micros()).unwrap_or(i64::MAX)
}

impl super::NativeState {
    // Both executors enforce the same bounds before any generated code
    // uses the sample as an exact integer, even for direct platform hooks.
    #[inline]
    pub(super) fn wall_time_ms_i64(&mut self) -> Result<i64, String> {
        let sample = if let Some(hook) = self.clock_hook {
            (hook.wall)()
        } else if let Some(platform) = &self.platform {
            platform.borrow_mut().wall_time_ms_i64()?
        } else {
            wall_time_ms()
        };
        if sample.unsigned_abs() > 8_640_000_000_000_000 {
            return Err(INVALID_SAMPLE.into());
        }
        Ok(sample)
    }

    #[inline]
    pub(super) fn monotonic_us_i64(&mut self) -> Result<i64, String> {
        let sample = if let Some(hook) = self.clock_hook {
            (hook.monotonic)()
        } else if let Some(platform) = &self.platform {
            platform.borrow_mut().monotonic_us_i64()?
        } else {
            monotonic_us()
        };
        if !(0..1 << 53).contains(&sample) {
            return Err(INVALID_SAMPLE.into());
        }
        Ok(sample)
    }

    pub(super) fn wall_time_ms(&mut self) -> Result<f64, String> {
        self.wall_time_ms_i64().map(|x| x as f64)
    }

    pub(super) fn monotonic_us(&mut self) -> Result<f64, String> {
        self.monotonic_us_i64().map(|x| x as f64)
    }
}
