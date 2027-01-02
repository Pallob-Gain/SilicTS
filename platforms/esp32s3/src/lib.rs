// uVM physical ESP32-S3 host. Project license not yet selected.
// The application is verified bytecode or genuine LLVM functions; no source evaluation.
#[cfg(any(uvm_app_uart, feature = "console-input"))]
use std::collections::VecDeque;
use std::{
    cell::RefCell,
    io::{self, Read},
    rc::Rc,
};
#[cfg(feature = "gui")]
use uvm_lvgl::{PixelFormat, Renderer};
#[cfg(not(feature = "gui"))]
type Renderer = ();
#[cfg(feature = "gui")]
use uvm_runtime::platform::Connection;
#[cfg(any(uvm_app_spi, uvm_app_i2c))]
use uvm_runtime::platform::Bus;
#[cfg(uvm_app_gpio)]
use uvm_runtime::platform::GpioMode;
#[cfg(uvm_app_gpio_interrupt)]
use uvm_runtime::platform::GpioEvent;
use uvm_runtime::{
    platform::{AsyncCheckpointDue, ClockHook, HardwareDescription, PlatformHardware},
    ExecutionControl, ExternalAssetSource, Runtime, DEFAULT_BUDGET,
};
#[cfg(uvm_filesystem)]
mod filesystem;
#[cfg(uvm_audio)]
mod audio;
#[cfg(uvm_video)]
mod video;
#[cfg(any(uvm_network, uvm_filesystem, uvm_audio, uvm_video))]
mod native_transport;
#[cfg(uvm_network)]
mod network;
#[cfg(feature = "test-control")]
mod test_control;
mod application {
    include!(concat!(env!("OUT_DIR"), "/app.rs"));
}
include!(concat!(env!("OUT_DIR"), "/assets.rs"));

#[cfg(all(feature = "gui", uvm_touch_profile, any(feature = "profiling", feature = "touch-profiling")))]
#[repr(C)]
#[derive(Default)]
struct TouchProfile {
    samples: u64,
    down: u64,
    movement: u64,
    up: u64,
    errors: u64,
    max_gap_us: u64,
    max_read_us: u64,
}

extern "C" {
    #[cfg(all(feature = "gui", feature = "profiling"))]
    fn uvm_display_benchmark(iterations: u32, metrics: *mut u64) -> i32;
    #[cfg(all(feature = "gui", uvm_touch_profile, any(feature = "profiling", feature = "touch-profiling")))]
    fn uvm_touch_profile_read(profile: *mut TouchProfile);
    #[cfg(all(feature = "gui", uvm_touch_profile, any(feature = "profiling", feature = "touch-profiling")))]
    fn uvm_touch_profile_reset();
    #[cfg(all(feature = "gui", uvm_touch_profile, any(feature = "profiling", feature = "touch-profiling")))]
    fn uvm_touch_worker_stack_free() -> u32;
    fn uvm_board_id() -> *const std::ffi::c_char;
    #[cfg(all(feature = "gui", uvm_touch))]
    fn uvm_touch_poll(x: *mut u32, y: *mut u32) -> i32;
    #[cfg(all(feature = "gui", uvm_touch))]
    fn uvm_touch_open(
        port: u32,
        sda: u32,
        scl: u32,
        hz: u32,
        address: u32,
        reset: i32,
        interrupt: i32,
        width: u32,
        height: u32,
        rotation: i32,
        calibration_flags: u32,
    ) -> i32;
    #[cfg(all(feature = "gui", uvm_touch))]
    fn uvm_touch_close();
    #[cfg(uvm_app_gpio)]
    fn uvm_gpio_open(pin: u32, output: u32, initial: u32, pull: u32) -> i32;
    #[cfg(uvm_app_gpio)]
    fn uvm_gpio_set_mode(pin: u32, mode: u32, initial: u32) -> i32;
    #[cfg(uvm_app_gpio)]
    fn uvm_gpio_read(pin: u32) -> i32;
    #[cfg(uvm_app_gpio)]
    fn uvm_gpio_write(pin: u32, value: u32) -> i32;
    #[cfg(uvm_app_gpio)]
    fn uvm_gpio_close(pin: u32);
    #[cfg(uvm_app_gpio_interrupt)]
    fn uvm_gpio_interrupt_open(pin: u32, edge: u32) -> i32;
    #[cfg(uvm_app_gpio_interrupt)]
    fn uvm_gpio_interrupt_remove(pin: u32) -> i32;
    #[cfg(uvm_app_gpio_interrupt)]
    fn uvm_gpio_interrupt_next(pin: *mut u32, level: *mut u32, timestamp_us: *mut u64) -> i32;
    #[cfg(uvm_app_adc)]
    fn uvm_adc_open(id: u32, pin: u32, attenuation: u32) -> i32;
    #[cfg(uvm_app_adc)]
    fn uvm_adc_read(id: u32, raw: *mut u32) -> i32;
    #[cfg(uvm_app_ledc)]
    fn uvm_ledc_open(id: u32, pin: u32, channel: u32, frequency: u32, bits: u32, duty: f64) -> i32;
    #[cfg(uvm_app_mcpwm)]
    fn uvm_mcpwm_open(id: u32, pin: u32, group: u32, frequency: u32, duty: f64) -> i32;
    #[cfg(any(uvm_app_ledc, uvm_app_mcpwm))]
    fn uvm_pwm_set_duty(id: u32, duty: f64) -> i32;
    #[cfg(uvm_app_pcnt)]
    fn uvm_pcnt_open(id: u32, pin: u32, edge: u32, glitch_ns: u32) -> i32;
    #[cfg(uvm_app_encoder)]
    fn uvm_pcnt_encoder_open(id: u32, pin_a: u32, pin_b: u32, glitch_ns: u32) -> i32;
    #[cfg(any(uvm_app_pcnt, uvm_app_encoder))]
    fn uvm_pcnt_read(id: u32, count: *mut i32) -> i32;
    #[cfg(any(uvm_app_pcnt, uvm_app_encoder))]
    fn uvm_pcnt_clear(id: u32) -> i32;
    #[cfg(uvm_app_rmt)]
    fn uvm_rmt_open(id: u32, pin: u32, resolution_hz: u32) -> i32;
    #[cfg(uvm_app_rmt)]
    fn uvm_rmt_transmit(id: u32, bytes: *const u8, length: u32) -> i32;
    #[cfg(uvm_app_encoder_generator)]
    fn uvm_rmt_encoder_open(id: u32, pin_a: u32, pin_b: u32, frequency_hz: u32) -> i32;
    #[cfg(uvm_app_encoder_generator)]
    fn uvm_encoder_generate(id: u32, cycles: u32, direction: i32) -> i32;
    #[cfg(uvm_app_encoder_generator)]
    fn uvm_encoder_start(id: u32, direction: i32) -> i32;
    #[cfg(uvm_app_encoder_generator)]
    fn uvm_encoder_stop(id: u32) -> i32;
    #[cfg(uvm_app_peripherals)]
    fn uvm_peripherals_close_all();
    #[cfg(all(uvm_app_gpio_interrupt, not(uvm_app_peripherals)))]
    fn uvm_gpio_interrupt_close_all();
    #[cfg(uvm_app_uart)]
    fn uvm_uart_open(
        port: u32,
        tx: u32,
        rx: u32,
        baud: u32,
        bits: u32,
        parity: u32,
        stop: u32,
    ) -> i32;
    #[cfg(uvm_app_uart)]
    fn uvm_uart_read(port: u32, bytes: *mut u8, len: u32) -> i32;
    #[cfg(uvm_app_uart)]
    fn uvm_uart_write_some(port: u32, bytes: *const u8, len: u32) -> i32;
    #[cfg(uvm_app_uart)]
    fn uvm_uart_close(port: u32);
    #[cfg(uvm_app_spi)]
    fn uvm_spi_transfer(
        port: u32,
        sck: i32,
        mosi: i32,
        miso: i32,
        hz: u32,
        mode: u32,
        tx: *const u8,
        rx: *mut u8,
        length: u32,
    ) -> i32;
    #[cfg(uvm_app_i2c)]
    fn uvm_i2c_transfer(
        port: u32,
        sda: u32,
        scl: u32,
        hz: u32,
        address: u32,
        tx: *const u8,
        tx_length: u32,
        rx: *mut u8,
        rx_length: u32,
    ) -> i32;
    #[cfg(any(uvm_app_spi, uvm_app_i2c, uvm_audio, feature = "gui"))]
    fn uvm_buses_close();
    #[cfg(feature = "gui")]
    fn uvm_display_open(
        driver: u32,
        port: u32,
        width: u32,
        height: u32,
        sck: i32,
        mosi: i32,
        miso: i32,
        cs: i32,
        dc: i32,
        reset: i32,
        hz: u32,
        mode: u32,
        rotation: i32,
        mirrors: u32,
        color_order: u32,
        invert_color: u32,
    ) -> i32;
    #[cfg(feature = "gui")]
    fn uvm_display_flush(x1: i32, y1: i32, x2: i32, y2: i32, pixels: *const u8, len: u32) -> i32;
    #[cfg(feature = "gui")]
    fn uvm_display_busy() -> i32;
    #[cfg(feature = "gui")]
    fn uvm_display_close();
    #[cfg(feature = "gui")]
    fn uvm_display_set_brightness(percent: f64) -> i32;
    fn uvm_asset_read(offset: u32, bytes: *mut u8, len: u32) -> i32;
    #[cfg(feature = "gui")]
    fn uvm_asset_map(offset: u32, len: u32, bytes: *mut *const u8, handle: *mut u32) -> i32;
    #[cfg(feature = "gui")]
    fn uvm_asset_unmap(handle: u32);
    #[cfg(uvm_audio)]
    fn uvm_audio_prepare() -> i32;
    /// Test and profiling builds only: production firmware reads no console input.
    #[cfg(feature = "console-input")]
    fn uvm_console_read(bytes: *mut u8, len: u32) -> i32;
    #[cfg(feature = "test-mode")]
    fn uvm_console_write(bytes: *const u8, len: u32) -> i32;
    fn uvm_scheduler_yield();
    fn uvm_wall_time_ms_i64() -> i64;
    fn uvm_monotonic_us_i64() -> i64;
    /// Only the console `profile` command reads it.
    #[cfg(any(feature = "profiling", feature = "touch-profiling", feature = "test-mode"))]
    fn uvm_memory_profile(values: *mut u32);
    fn uvm_watchdog_start(timeout_ms: u32) -> i32;
    fn uvm_watchdog_feed() -> i32;
    fn uvm_watchdog_stop() -> i32;
    fn uvm_owner_initialize();
    fn uvm_owner_checkpoint_due() -> i32;
    #[cfg(feature = "async-idle-ack")]
    fn uvm_owner_idle_ack() -> i32;
    fn uvm_owner_record_rest();
    /// Sleep until notified or for at most `microseconds`; see uvm_owner_events.h.
    fn uvm_owner_sleep(microseconds: u32);
    #[cfg(feature = "threading")]
    fn uvm_owner_notify();
    #[cfg(feature = "console-input")]
    fn uvm_reboot();
}
fn checked(code: i32, operation: &str) -> Result<(), String> {
    if code == 0 {
        Ok(())
    } else {
        Err(format!("{operation}: ESP-IDF error {code:#x}"))
    }
}
#[cfg(feature = "touch-profiling")]
#[derive(Default)]
struct OwnerPhase {
    count: u64,
    total_us: u64,
    max_us: u64,
}
#[cfg(feature = "touch-profiling")]
impl OwnerPhase {
    fn record(&mut self, started: u64) {
        let elapsed = (unsafe { uvm_monotonic_us_i64() } as u64).saturating_sub(started);
        self.count = self.count.saturating_add(1);
        self.total_us = self.total_us.saturating_add(elapsed);
        self.max_us = self.max_us.max(elapsed);
    }
}
#[cfg(feature = "touch-profiling")]
#[derive(Default)]
struct OwnerProfile {
    poll_events: OwnerPhase,
    refresh: OwnerPhase,
    present: OwnerPhase,
}
#[cfg(uvm_app_uart)]
const TX_LIMIT: usize = 65536;
/// UART output without a completion wakeup is retried this often while queued.
#[cfg(uvm_app_uart)]
const TX_RETRY_MICROS: u64 = 1_000;
/// Longest owner sleep. Every source wakes the owner or names its own retry
/// time; this only bounds the delay a missed wakeup could cause.
const IDLE_LIMIT_MICROS: u64 = 1_000_000;
/// Shortest time between animation frames: at most 60 a second.
#[cfg(feature = "gui")]
const FRAME_MICROS: f64 = 16_667.0;
/// Microseconds from now until a monotonic deadline, 0 when it has passed.
#[cfg(feature = "gui")]
fn micros_until(deadline: f64) -> u64 {
    let remaining = deadline - unsafe { uvm_monotonic_us_i64() } as f64;
    if remaining > 0.0 {
        remaining.ceil() as u64
    } else {
        0
    }
}
#[derive(Default)]
struct Device {
    #[cfg(feature = "touch-profiling")]
    owner_profile: OwnerProfile,
    #[cfg(uvm_network)]
    network: network::Network,
    #[cfg(uvm_filesystem)]
    filesystem: filesystem::Filesystem,
    #[cfg(uvm_audio)]
    audio: audio::Audio,
    #[cfg(uvm_video)]
    video: video::Video,
    #[cfg(uvm_app_gpio)]
    gpios: Vec<u16>,
    #[cfg(any(uvm_app_spi, uvm_app_i2c))]
    buses: Vec<Bus>,
    #[cfg(uvm_app_uart)]
    ports: Vec<u8>,
    #[cfg(uvm_app_uart)]
    tx: [VecDeque<u8>; 3],
    #[cfg(feature = "gui")]
    display: Option<(u32, u32)>,
    generation: u64,
}
impl Device {
    /// Native completions left over by a bounded turn, or waiting for room
    /// in the runtime's queue: the owner serves them without sleeping.
    fn backlog(&self) -> bool {
        #[allow(unused_mut)]
        let mut backlog = false;
        #[cfg(uvm_audio)]
        {
            backlog |= self.audio.backlog();
        }
        #[cfg(uvm_video)]
        {
            backlog |= self.video.backlog();
        }
        #[cfg(uvm_filesystem)]
        {
            backlog |= self.filesystem.backlog();
        }
        #[cfg(uvm_network)]
        {
            backlog |= self.network.backlog();
        }
        backlog
    }
}
/// Console command lines (reset, dispose, reboot and the build's diagnostics).
/// Only test and profiling builds read console input; production firmware has
/// no command reader at all.
#[cfg(feature = "console-input")]
#[derive(Default)]
struct Console {
    line: Vec<u8>,
    overflow: bool,
    pending: VecDeque<String>,
    /// The last read filled its buffer, so more input may be waiting.
    more: bool,
}
#[cfg(feature = "console-input")]
impl Console {
    fn poll(&mut self, control: &ExecutionControl) -> Result<(), String> {
        let mut bytes = [0u8; 256];
        let count = unsafe { uvm_console_read(bytes.as_mut_ptr(), bytes.len() as u32) };
        if count < 0 {
            return Err("Console read failed".into());
        }
        self.more = count as usize == bytes.len();
        for byte in &bytes[..count as usize] {
            if *byte == b'\n' || *byte == b'\r' {
                if self.overflow {
                    println!("console.error: Console command exceeds 1023 bytes");
                } else if !self.line.is_empty() {
                    if let Ok(line) = std::str::from_utf8(&self.line) {
                        let line = line.trim();
                        if matches!(line, "reset" | "dispose" | "reboot") {
                            // Recovery takes priority over stale queued input,
                            // including when that input has filled the queue.
                            self.pending.clear();
                            self.pending.push_back(line.to_owned());
                        } else if self.pending.len() < 16 {
                            self.pending.push_back(line.to_owned());
                        } else {
                            println!("console.error: Console command queue is full");
                        }
                    } else {
                        println!("console.error: Console command must be UTF-8");
                    }
                }
                self.line.clear();
                self.overflow = false;
            } else if self.line.len() < 1023 && !self.overflow {
                self.line.push(*byte);
            } else {
                self.overflow = true;
            }
        }
        // Host commands are processed only after execution unwinds. Never
        // borrow or reenter the VM while its native call is still running.
        if self
            .pending
            .iter()
            .any(|line| matches!(line.as_str(), "reset" | "dispose" | "reboot"))
        {
            control.cancel();
        }
        Ok(())
    }
}
#[cfg(uvm_app_uart)]
fn drain_tx(device: &mut Device) -> Result<(), String> {
    for port in &device.ports {
        let queue = &mut device.tx[usize::from(*port)];
        let (front, back) = queue.as_slices();
        let slice = if front.is_empty() { back } else { front };
        let written = unsafe {
            uvm_uart_write_some((*port).into(), slice.as_ptr(), slice.len().min(256) as u32)
        };
        if written < 0 {
            return Err(format!("UART{port} transmitter failed; reset required"));
        }
        queue.drain(..written as usize);
    }
    Ok(())
}
/// Console commands, and the control a reset, dispose or reboot command
/// cancels running execution with. Production firmware has none.
#[cfg(feature = "console-input")]
type ConsoleInput = (ExecutionControl, Rc<RefCell<Console>>);
#[cfg(not(feature = "console-input"))]
type ConsoleInput = ();
struct Hardware(
    Rc<RefCell<Device>>,
    ConsoleInput,
);
impl Hardware {
    fn new(device: Rc<RefCell<Device>>, console: ConsoleInput) -> Self {
        Self(device, console)
    }
    fn service_owner(&mut self) -> Result<(), String> {
        #[cfg(uvm_app_uart)]
        drain_tx(&mut self.0.borrow_mut())?;
        // Test and profiling builds read console commands here, so a reset,
        // dispose or reboot cancels a long-running callback. Production
        // firmware has no console input to read.
        #[cfg(feature = "console-input")]
        {
            let (control, console) = &self.1;
            console.borrow_mut().poll(control)?;
        }
        Ok(())
    }
}
impl PlatformHardware for Hardware {
    #[cfg(all(
        any(uvm_network, uvm_filesystem, uvm_audio, uvm_video),
        not(feature = "fixed-no-native-async")
    ))]
    fn native_async_start(
        &mut self,
        request: uvm_runtime::native_async::Request,
        completion: uvm_runtime::native_async::CompletionSender,
    ) -> Result<(), uvm_runtime::native_async::StartError> {
        #[cfg(uvm_video)]
        if request.operation.starts_with("silicts.video.") {return self.0.borrow_mut().video.start(request,completion);}
        #[cfg(uvm_audio)]
        if request.operation.starts_with("silicts.audio.") {
            return self.0.borrow_mut().audio.start(request, completion);
        }
        #[cfg(uvm_filesystem)]
        if request.operation.starts_with("silicts.fs.") {
            return self.0.borrow_mut().filesystem.start(request, completion);
        }
        #[cfg(uvm_network)]
        if !request.operation.starts_with("silicts.fs.") && !request.operation.starts_with("silicts.audio.") && !request.operation.starts_with("silicts.video.") {
            return self.0.borrow_mut().network.start(request, completion);
        }
        Err(uvm_runtime::native_async::StartError::Rejected(
            "ENOTSUP: native provider is not linked".into(),
        ))
    }
    #[cfg(all(
        any(uvm_network, uvm_filesystem, uvm_audio, uvm_video),
        not(feature = "fixed-no-native-async")
    ))]
    fn native_async_cancel(&mut self, id: uvm_runtime::native_async::OperationId) {
        #[cfg(uvm_audio)]
        self.0.borrow_mut().audio.cancel(id);
        #[cfg(uvm_video)]
        self.0.borrow_mut().video.cancel(id);
        #[cfg(uvm_filesystem)]
        self.0.borrow_mut().filesystem.cancel(id);
        #[cfg(uvm_network)]
        self.0.borrow_mut().network.cancel(id);
    }
    #[cfg(all(
        any(uvm_network, uvm_filesystem, uvm_audio, uvm_video),
        not(feature = "fixed-no-native-async")
    ))]
    fn native_async_poll(&mut self) -> Result<(), String> {
        #[cfg(uvm_audio)]
        self.0.borrow_mut().audio.poll()?;
        #[cfg(uvm_video)]
        self.0.borrow_mut().video.poll()?;
        #[cfg(uvm_filesystem)]
        self.0.borrow_mut().filesystem.poll()?;
        #[cfg(uvm_network)]
        self.0.borrow_mut().network.poll()?;
        Ok(())
    }
    fn clock_hook(&self) -> Option<ClockHook> {
        Some(ClockHook {
            monotonic: || unsafe { uvm_monotonic_us_i64() },
            wall: || unsafe { uvm_wall_time_ms_i64() },
        })
    }
    fn wall_time_ms_i64(&mut self) -> Result<i64, String> {
        Ok(unsafe { uvm_wall_time_ms_i64() })
    }
    fn monotonic_us_i64(&mut self) -> Result<i64, String> {
        Ok(unsafe { uvm_monotonic_us_i64() })
    }
    fn configure(&mut self, hardware: &HardwareDescription) -> Result<(), String> {
        self.shutdown();
        #[cfg(uvm_video)]
        if !self.0.borrow().video.ready(){return Err("Video cleanup is still pending".into());}
        #[cfg(uvm_filesystem)]
        if !self.0.borrow().filesystem.ready() {
            return Err("Filesystem cleanup is still pending".into());
        }
        #[cfg(uvm_audio)]
        if !self.0.borrow().audio.ready() { return Err("Audio cleanup is still pending".into()); }
        let board = unsafe { std::ffi::CStr::from_ptr(uvm_board_id()) }
            .to_str()
            .map_err(|_| "Invalid firmware board identity")?;
        if hardware.target != board || hardware.chip != option_env!("UVM_FIRMWARE_CHIP").unwrap_or("esp32s3") {
            return Err(format!("Firmware requires the {board} target"));
        }
        #[cfg(all(feature = "gui", not(uvm_touch)))]
        if hardware.resolved_touch()?.is_some() {
            return Err("Touch driver is not included in this firmware".into());
        }
        #[cfg(any(uvm_app_gpio, uvm_app_uart, uvm_app_spi, uvm_app_i2c, feature = "gui"))]
        let mut device = self.0.borrow_mut();
        #[cfg(any(uvm_app_spi, uvm_app_i2c))]
        {
            device.buses = hardware.buses.clone();
        }
        #[cfg(uvm_app_gpio)]
        for gpio in &hardware.gpios {
            checked(
                unsafe {
                    uvm_gpio_open(
                        gpio.pin as u32,
                        gpio.direction.into(),
                        gpio.initial.into(),
                        gpio.pull.into(),
                    )
                },
                "GPIO configure",
            )?;
            device.gpios.push(gpio.pin as u16);
        }
        #[cfg(uvm_app_peripherals)]
        for (id, peripheral) in hardware.peripherals.iter().enumerate() {
            let pin = peripheral.pin as u32;
            let id = id as u32;
            let code = unsafe {
                match peripheral.kind {
                    #[cfg(uvm_app_adc)]
                    0 => uvm_adc_open(id, pin, peripheral.attenuation.into()),
                    #[cfg(uvm_app_ledc)]
                    1 => uvm_ledc_open(
                        id,
                        pin,
                        peripheral.channel.into(),
                        peripheral.frequency as u32,
                        peripheral.resolution.into(),
                        peripheral.initial_duty,
                    ),
                    #[cfg(uvm_app_pcnt)]
                    2 => uvm_pcnt_open(
                        id,
                        pin,
                        peripheral.resolution.into(),
                        peripheral.filter_ns as u32,
                    ),
                    #[cfg(uvm_app_mcpwm)]
                    3 => uvm_mcpwm_open(
                        id,
                        pin,
                        peripheral.channel.into(),
                        peripheral.frequency as u32,
                        peripheral.initial_duty,
                    ),
                    #[cfg(uvm_app_rmt)]
                    4 => uvm_rmt_open(id, pin, peripheral.frequency as u32),
                    #[cfg(uvm_app_encoder)]
                    5 => uvm_pcnt_encoder_open(
                        id,
                        pin,
                        peripheral.pin_b.unwrap_or(usize::MAX) as u32,
                        peripheral.filter_ns as u32,
                    ),
                    #[cfg(uvm_app_encoder_generator)]
                    6 => uvm_rmt_encoder_open(
                        id,
                        pin,
                        peripheral.pin_b.unwrap_or(usize::MAX) as u32,
                        peripheral.frequency as u32,
                    ),
                    _ => return Err("Unsupported physical peripheral".into()),
                }
            };
            if let Err(error) = checked(code, "Peripheral configure") {
                unsafe { uvm_peripherals_close_all() };
                return Err(error);
            }
        }
        #[cfg(uvm_app_gpio_interrupt)]
        for interrupt in &hardware.interrupts {
            let gpio = hardware
                .gpios
                .get(interrupt.gpio)
                .ok_or("Missing interrupt GPIO")?;
            checked(
                unsafe { uvm_gpio_interrupt_open(gpio.pin as u32, interrupt.edge.into()) },
                "GPIO interrupt configure",
            )?;
        }
        #[cfg(uvm_app_uart)]
        for port in &hardware.uarts {
            checked(
                unsafe {
                    uvm_uart_open(
                        port.port.into(),
                        port.tx as u32,
                        port.rx as u32,
                        port.baud_rate as u32,
                        port.data_bits.into(),
                        port.parity.into(),
                        port.stop_bits.into(),
                    )
                },
                "UART configure",
            )?;
            device.ports.push(port.port);
        }
        #[cfg(not(feature = "gui"))]
        if hardware.display.is_some() || hardware.touch.is_some() {
            return Err("This firmware was built without GUI support".into());
        }
        #[cfg(feature = "gui")]
        if let Some(display) = &hardware.display {
            if display.driver != env!("UVM_FIRMWARE_DISPLAY_DRIVER") {
                return Err("Display driver differs from the selected native package".into());
            }
            let driver = selected_driver::DISPLAY_SELECTOR;
            let Connection::Spi {
                bus,
                cs,
                dc,
                reset,
                frequency,
                mode,
            } = &display.connection
            else {
                return Err("Physical display requires SPI wiring".into());
            };
            let bus = hardware.buses.get(*bus).ok_or("Display bus is missing")?;
            let orientation = display.orientation;
            checked(
                unsafe {
                    uvm_display_open(
                        driver,
                        bus.port.into(),
                        display.width as u32,
                        display.height as u32,
                        bus.pin_a as i32,
                        bus.pin_b as i32,
                        bus.pin_c.map_or(-1, |p| p as i32),
                        cs.map_or(-1, |p| p as i32),
                        *dc as i32,
                        reset.map_or(-1, |p| p as i32),
                        *frequency as u32,
                        (*mode).into(),
                        orientation.rotation.into(),
                        u32::from(orientation.mirror_x) | (u32::from(orientation.mirror_y) << 1),
                        orientation.color_order.into(),
                        orientation.invert_color.into(),
                    )
                },
                "Display configure",
            )?;
            device.display = Some((display.width as u32, display.height as u32));
        }
        #[cfg(feature = "gui")]
        if hardware
            .touch
            .as_ref()
            .is_some_and(|touch| touch.driver == "virtual")
        {
            return Err("Virtual touch is only available in the desktop simulator".into());
        }
        #[cfg(all(feature = "gui", uvm_touch))]
        if let Some(touch) = hardware.resolved_touch()? {
            let (width, height) = device.display.ok_or("Physical touch requires a display")?;
            if touch.driver != env!("UVM_FIRMWARE_TOUCH_DRIVER") {
                return Err("Touch driver differs from the selected native package".into());
            }
            // Panel mirror flags correct LCD address order, not FT6336G sensor
            // coordinates. Sensor axis swaps/mirrors use independent calibration;
            // only the application's rotation is shared with the display.
            let rotation = hardware
                .display
                .as_ref()
                .map(|display| i32::from(display.orientation.rotation))
                .ok_or("Physical touch requires a display")?;
            let calibration_flags = touch.orientation.as_ref().map_or(0, |orientation| {
                u32::from(orientation.mirror_x)
                    | (u32::from(orientation.mirror_y) << 1)
                    | (u32::from(orientation.swap_xy) << 2)
            });
            checked(
                unsafe {
                    uvm_touch_open(
                        touch.bus.port.into(),
                        touch.bus.pin_a as u32,
                        touch.bus.pin_b as u32,
                        touch.bus.frequency as u32,
                        touch.address.into(),
                        touch.reset.map_or(-1, |pin| pin as i32),
                        touch.interrupt.map_or(-1, |pin| pin as i32),
                        width,
                        height,
                        rotation,
                        calibration_flags,
                    )
                },
                "Touch configure",
            )?;
        }
        Ok(())
    }
    #[cfg(uvm_app_gpio)]
    fn gpio_read(&mut self, pin: u16) -> Result<bool, String> {
        match unsafe { uvm_gpio_read(pin.into()) } {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err("GPIO read failed".into()),
        }
    }
    #[cfg(uvm_app_spi)]
    fn spi_transfer(
        &mut self,
        port: u8,
        bytes: &[u8],
        frequency_hz: u32,
        mode: u8,
    ) -> Result<Option<Vec<u8>>, String> {
        let device = self.0.borrow();
        let bus = device
            .buses
            .iter()
            .find(|bus| bus.kind == 0 && bus.port == port)
            .ok_or("SPI bus is not declared")?;
        if bytes.is_empty() || bytes.len() > 4096 {
            return Err("SPI transfer exceeds 4096 bytes".into());
        }
        let mut received = vec![0; bytes.len()];
        let status = unsafe {
            uvm_spi_transfer(
                port.into(),
                bus.pin_a as i32,
                bus.pin_b as i32,
                bus.pin_c.map_or(-1, |pin| pin as i32),
                frequency_hz,
                mode.into(),
                bytes.as_ptr(),
                received.as_mut_ptr(),
                bytes.len() as u32,
            )
        };
        if status == 1 {
            return Ok(None);
        }
        checked(status, "SPI transfer")?;
        Ok(Some(received))
    }
    #[cfg(uvm_app_i2c)]
    fn i2c_transfer(
        &mut self,
        port: u8,
        address: u8,
        write: &[u8],
        read_length: usize,
    ) -> Result<Option<Vec<u8>>, String> {
        let device = self.0.borrow();
        let bus = device
            .buses
            .iter()
            .find(|bus| bus.kind == 1 && bus.port == port)
            .ok_or("I2C bus is not declared")?;
        if write.len() > 4096 || read_length > 4096 {
            return Err("I2C transfer exceeds 4096 bytes".into());
        }
        let mut received = vec![0; read_length];
        let status = unsafe {
            uvm_i2c_transfer(
                port.into(),
                bus.pin_a as u32,
                bus.pin_b as u32,
                bus.frequency as u32,
                address.into(),
                write.as_ptr(),
                write.len() as u32,
                received.as_mut_ptr(),
                read_length as u32,
            )
        };
        if status == 1 {
            return Ok(None);
        }
        checked(status, "I2C transfer")?;
        Ok(Some(received))
    }
    #[cfg(uvm_app_gpio)]
    fn gpio_write(&mut self, pin: u16, value: bool) -> Result<(), String> {
        checked(
            unsafe { uvm_gpio_write(pin.into(), value.into()) },
            "GPIO write",
        )
    }
    #[cfg(uvm_app_gpio)]
    fn gpio_set_mode(&mut self, pin: u16, mode: GpioMode, initial: bool) -> Result<bool, String> {
        checked(
            unsafe { uvm_gpio_set_mode(pin.into(), mode.as_u8().into(), initial.into()) },
            "GPIO mode change",
        )?;
        self.gpio_read(pin)
    }
    #[cfg(uvm_app_gpio_interrupt)]
    fn poll_gpio_events(&mut self) -> Result<Vec<GpioEvent>, String> {
        let mut events = Vec::new();
        for _ in 0..64 {
            let (mut pin, mut level, mut timestamp_us) = (0, 0, 0);
            match unsafe { uvm_gpio_interrupt_next(&mut pin, &mut level, &mut timestamp_us) } {
                0 => break,
                1 => events.push(GpioEvent {
                    pin: pin as u16,
                    level: level != 0,
                    timestamp_us,
                }),
                _ => {
                    return Err(
                        "Physical GPIO interrupt queue overflow (64 events); reset required".into(),
                    )
                }
            }
        }
        Ok(events)
    }
    #[cfg(uvm_app_gpio_interrupt)]
    fn gpio_remove_interrupt(&mut self, pin: u16) -> Result<(), String> {
        checked(
            unsafe { uvm_gpio_interrupt_remove(pin.into()) },
            "GPIO interrupt removal",
        )
    }
    #[cfg(not(uvm_app_gpio))]
    fn gpio_read(&mut self, _: u16) -> Result<bool, String> {
        Err("GPIO is not configured".into())
    }
    #[cfg(not(uvm_app_gpio))]
    fn gpio_write(&mut self, _: u16, _: bool) -> Result<(), String> {
        Err("GPIO is not configured".into())
    }
    #[cfg(uvm_app_adc)]
    fn adc_read(&mut self, resource: u16) -> Result<u16, String> {
        let mut value = 0;
        checked(
            unsafe { uvm_adc_read(resource.into(), &mut value) },
            "ADC read",
        )?;
        if value > 4095 {
            return Err("Physical ADC result exceeds 12 bits".into());
        }
        Ok(value as u16)
    }
    #[cfg(any(uvm_app_ledc, uvm_app_mcpwm))]
    fn pwm_duty(&mut self, resource: u16, duty: f64) -> Result<(), String> {
        checked(
            unsafe { uvm_pwm_set_duty(resource.into(), duty) },
            "PWM duty",
        )
    }
    #[cfg(any(uvm_app_pcnt, uvm_app_encoder))]
    fn pcnt_read(&mut self, resource: u16) -> Result<i32, String> {
        let mut value = 0;
        checked(
            unsafe { uvm_pcnt_read(resource.into(), &mut value) },
            "PCNT read (counter or encoder limit reached; clear to recover)",
        )?;
        Ok(value)
    }
    #[cfg(any(uvm_app_pcnt, uvm_app_encoder))]
    fn pcnt_clear(&mut self, resource: u16) -> Result<(), String> {
        checked(unsafe { uvm_pcnt_clear(resource.into()) }, "PCNT clear")
    }
    #[cfg(uvm_app_rmt)]
    fn rmt_transmit(&mut self, resource: u16, bytes: &[u8]) -> Result<(), String> {
        checked(
            unsafe { uvm_rmt_transmit(resource.into(), bytes.as_ptr(), bytes.len() as u32) },
            "RMT transmit",
        )
    }
    #[cfg(uvm_app_encoder_generator)]
    fn encoder_generate(
        &mut self,
        resource: u16,
        cycles: u32,
        direction: i32,
    ) -> Result<(), String> {
        checked(
            unsafe { uvm_encoder_generate(resource.into(), cycles, direction) },
            "Quadrature encoder generate",
        )
    }
    #[cfg(uvm_app_encoder_generator)]
    fn encoder_start(&mut self, resource: u16, direction: i32) -> Result<(), String> {
        checked(
            unsafe { uvm_encoder_start(resource.into(), direction) },
            "Quadrature encoder start",
        )
    }
    #[cfg(uvm_app_encoder_generator)]
    fn encoder_stop(&mut self, resource: u16) -> Result<(), String> {
        checked(
            unsafe { uvm_encoder_stop(resource.into()) },
            "Quadrature encoder stop",
        )
    }
    #[cfg(uvm_app_uart)]
    fn serial_write(&mut self, port: u8, bytes: &[u8]) -> Result<(), String> {
        let mut device = self.0.borrow_mut();
        if !device.ports.contains(&port) {
            return Err("UART is not open".into());
        }
        let total: usize = device.tx.iter().map(VecDeque::len).sum();
        if bytes.len() > TX_LIMIT.saturating_sub(total) {
            return Err("Physical UART transmit queue exceeds 64 KiB".into());
        }
        device.tx[usize::from(port)].extend(bytes);
        Ok(())
    }
    #[cfg(not(uvm_app_uart))]
    fn serial_write(&mut self, _: u8, _: &[u8]) -> Result<(), String> {
        Err("UART is not open".into())
    }
    fn scheduler_yield(&mut self) -> Result<(), String> {
        self.service_owner()?;
        unsafe { uvm_scheduler_yield() };
        unsafe { uvm_owner_record_rest() };
        Ok(())
    }
    fn async_checkpoint_due(&self) -> Option<AsyncCheckpointDue> {
        // The C probe reads only the configured owner's tick history. It
        // stays valid until shutdown and never borrows the hardware object.
        Some(unsafe { AsyncCheckpointDue::new(uvm_owner_checkpoint_due) })
    }
    fn async_checkpoint(&mut self) -> Result<(), String> {
        // Called only between completed async jobs. This permits the RTOS idle
        // task to run without preempting synchronous JS or dispatching another
        // JS callback/native completion. Explicit watchdog feeding is separate.
        if unsafe { uvm_owner_checkpoint_due() } != 0 {
            #[cfg(feature = "async-idle-ack")]
            {
                self.service_owner()?;
                unsafe {
                    if uvm_owner_idle_ack() == 0 {
                        uvm_scheduler_yield();
                    }
                    uvm_owner_record_rest();
                }
            }
            #[cfg(not(feature = "async-idle-ack"))]
            self.scheduler_yield()?;
        }
        Ok(())
    }
    fn watchdog_start(&mut self, timeout_ms: u32) -> Result<(), String> {
        checked(unsafe { uvm_watchdog_start(timeout_ms) }, "Watchdog start")
    }
    fn watchdog_feed(&mut self) -> Result<(), String> {
        checked(unsafe { uvm_watchdog_feed() }, "Watchdog feed")
    }
    fn watchdog_stop(&mut self) -> Result<(), String> {
        checked(unsafe { uvm_watchdog_stop() }, "Watchdog stop")
    }
    #[cfg(feature = "gui")]
    fn display_brightness(&mut self, percent: f64) -> Result<(), String> {
        checked(
            unsafe { uvm_display_set_brightness(percent) },
            "Display brightness (requires an onboard backlight and a free LEDC channel/timer for intermediate values)",
        )
    }

    fn shutdown(&mut self) {
        if let Err(error) = self.watchdog_stop() {
            println!("console.error: {error}");
        }
        let mut device = self.0.borrow_mut();
        #[cfg(any(uvm_app_peripherals, uvm_app_gpio_interrupt, feature = "gui"))]
        unsafe {
            #[cfg(uvm_app_peripherals)]
            uvm_peripherals_close_all();
            #[cfg(all(uvm_app_gpio_interrupt, not(uvm_app_peripherals)))]
            uvm_gpio_interrupt_close_all();
            #[cfg(feature = "gui")]
            {
                #[cfg(uvm_touch)]
                uvm_touch_close();
                uvm_display_close();
            }
        }
        #[cfg(uvm_audio)]
        if !device.audio.shutdown() {
            eprintln!("console.error: Audio cleanup pending; retaining shared buses");
            return;
        }
        #[cfg(uvm_video)]
        device.video.shutdown();
        #[cfg(uvm_filesystem)]
        device.filesystem.shutdown();
        // Display/touch and audio drivers can own registry devices even
        // when no generic SPI or I2C transaction is exposed to the app.
        #[cfg(any(uvm_app_spi, uvm_app_i2c, uvm_audio, feature = "gui"))]
        unsafe {
            uvm_buses_close();
        }
        #[cfg(uvm_network)]
        device.network.shutdown();
        #[cfg(any(uvm_app_spi, uvm_app_i2c))]
        device.buses.clear();
        #[cfg(feature = "gui")]
        {
            device.display = None;
        }
        #[cfg(uvm_app_gpio)]
        for pin in device.gpios.drain(..) {
            unsafe {
                uvm_gpio_close(pin.into());
            }
        }
        #[cfg(uvm_app_uart)]
        for port in device.ports.drain(..) {
            unsafe {
                uvm_uart_close(port.into());
            }
        }
        #[cfg(uvm_app_uart)]
        for queue in &mut device.tx {
            queue.clear();
        }
        device.generation = device.generation.wrapping_add(1);
    }
}
#[derive(Default)]
struct FlashAssets {
    #[cfg(feature = "gui")]
    mapping: RefCell<std::rc::Weak<FlashMapping>>,
}
#[cfg(feature = "gui")]
struct FlashMapping {
    bytes: std::ptr::NonNull<u8>,
    length: usize,
    handle: u32,
}
#[cfg(feature = "gui")]
impl Drop for FlashMapping {
    fn drop(&mut self) {
        unsafe { uvm_asset_unmap(self.handle) };
    }
}
#[cfg(feature = "gui")]
struct FlashFont {
    mapping: Rc<FlashMapping>,
    offset: usize,
    length: usize,
}
#[cfg(feature = "gui")]
impl AsRef<[u8]> for FlashFont {
    fn as_ref(&self) -> &[u8] {
        // The partition is immutable, and every font and overlapping renderer
        // generation shares the original mapping's ownership.
        let bytes =
            unsafe { std::slice::from_raw_parts(self.mapping.bytes.as_ptr(), self.mapping.length) };
        &bytes[self.offset..self.offset + self.length]
    }
}
struct FlashReader {
    offset: u32,
    remaining: usize,
}
impl Read for FlashReader {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let length = bytes.len().min(self.remaining);
        if length == 0 {
            return Ok(0);
        }
        let code = unsafe { uvm_asset_read(self.offset, bytes.as_mut_ptr(), length as u32) };
        if code != 0 {
            return Err(io::Error::other(format!("Flash asset read: {code:#x}")));
        }
        self.offset += length as u32;
        self.remaining -= length;
        Ok(length)
    }
}
impl ExternalAssetSource for FlashAssets {
    #[cfg(feature = "gui")]
    fn map(&self, path: &str) -> Result<Option<uvm_runtime::FontBytes>, String> {
        let (_, offset, length) = ASSETS
            .iter()
            .find(|(name, _, _)| *name == path)
            .ok_or("Font is absent from firmware flash manifest")?;
        let mut cached = self.mapping.borrow_mut();
        let mapping = if let Some(mapping) = cached.upgrade() {
            mapping
        } else {
            // IDF does not retain the original mapping for duplicate/enclosed
            // mmap calls. Map the used asset range once and share its owner,
            // including while reset constructs a replacement renderer.
            let end = ASSETS.iter().try_fold(0u32, |end, (_, start, size)| {
                start
                    .checked_add(u32::try_from(*size).map_err(|_| "Asset size overflow")?)
                    .map(|next| end.max(next))
                    .ok_or("Asset range overflow")
            })?;
            let mut bytes = std::ptr::null();
            let mut handle = 0;
            checked(
                unsafe { uvm_asset_map(0, end, &mut bytes, &mut handle) },
                "Font flash mapping",
            )?;
            let Some(bytes) = std::ptr::NonNull::new(bytes.cast_mut()) else {
                unsafe { uvm_asset_unmap(handle) };
                return Err("Font mapping returned a null pointer".into());
            };
            let mapping = Rc::new(FlashMapping {
                bytes,
                length: end as usize,
                handle,
            });
            *cached = Rc::downgrade(&mapping);
            mapping
        };
        // This slice owns an immutable, address-stable mapping until all native
        // users release it. No file reads or mapping lookups occur per glyph.
        Ok(Some(unsafe {
            uvm_runtime::FontBytes::from_mapping(FlashFont {
                mapping,
                offset: *offset as usize,
                length: *length,
            })
        }))
    }
    fn open(&self, path: &str) -> Result<Box<dyn Read>, String> {
        self.open_at(path, 0)
    }
    fn open_at(&self, path: &str, position: u64) -> Result<Box<dyn Read>, String> {
        let (_, offset, length) = ASSETS
            .iter()
            .find(|(name, _, _)| *name == path)
            .ok_or("Asset is absent from firmware flash manifest")?;
        let position = usize::try_from(position).map_err(|_| "Flash resource offset overflow")?;
        if position > *length {
            return Err("Flash resource offset exceeds its manifest length".into());
        }
        Ok(Box::new(FlashReader {
            offset: offset
                .checked_add(position as u32)
                .ok_or("Flash resource offset overflow")?,
            remaining: *length - position,
        }))
    }
}
fn output(runtime: &Runtime) {
    for log in runtime.host_logs() {
        println!("console.{}: {}", log.level, log.message);
    }
    if let Some(failure) = runtime.host_failure() {
        println!(
            "console.error: {}: {} ({} in {}, pc {})",
            failure.name, failure.message, failure.phase, failure.function, failure.pc
        );
    }
}
#[cfg(not(feature = "gui"))]
fn refresh(
    runtime: &mut Runtime,
    _device: &Rc<RefCell<Device>>,
    _renderer: &mut Option<(u64, Renderer)>,
) -> Result<(), String> {
    output(runtime);
    Ok(())
}
#[cfg(feature = "gui")]
fn widget_state<'a>(
    widget: uvm_runtime::host_view::WidgetView<'a>,
    canvas: &'a [(usize, u64, Vec<uvm_lvgl::canvas::Command>)],
) -> uvm_lvgl::host_view::WidgetState<'a> {
    use uvm_lvgl::host_view::{WidgetState, WidgetValue as RenderValue};
    use uvm_runtime::host_view::WidgetValue;
    WidgetState {
        id: widget.id,
        text: widget.text,
        style: widget.style,
        style_revision: widget.style_revision,
        visible: widget.visible,
        enabled: widget.enabled,
        clickable: widget.clickable,
        value: match widget.value {
            WidgetValue::None => RenderValue::None,
            WidgetValue::Bool(value) => RenderValue::Bool(value),
            WidgetValue::Number(value) => RenderValue::Number(value),
            WidgetValue::Text(value) => RenderValue::Text(value),
            WidgetValue::Chart(value) => RenderValue::Chart(value),
            WidgetValue::Canvas(_) => {
                let (_, first_sequence, commands) = canvas.iter().find(|(id, _, _)| *id == widget.id).expect("Collected Canvas batch");
                RenderValue::Canvas(uvm_lvgl::canvas::View { first_sequence: *first_sequence, commands })
            },
        },
    }
}
#[cfg(feature = "gui")]
#[inline(always)]
fn refresh(
    runtime: &mut Runtime,
    device: &Rc<RefCell<Device>>,
    renderer: &mut Option<(u64, Renderer)>,
) -> Result<(), String> {
    #[cfg(feature = "touch-profiling")]
    let started = unsafe { uvm_monotonic_us_i64() } as u64;
    let result = refresh_widgets(runtime, device, renderer);
    #[cfg(feature = "touch-profiling")]
    device.borrow_mut().owner_profile.refresh.record(started);
    result
}
#[cfg(feature = "gui")]
fn refresh_widgets(
    runtime: &mut Runtime,
    device: &Rc<RefCell<Device>>,
    renderer: &mut Option<(u64, Renderer)>,
) -> Result<(), String> {
    output(runtime);
    let (display, generation) = {
        let device = device.borrow();
        (device.display, device.generation)
    };
    let Some((width, height)) = display else {
        *renderer = None;
        return Ok(());
    };
    // Copy only bounded pending native records, never JSON or managed values.
    // The renderer owns them across layout; acknowledge after successful rasterization.
    let canvas: Vec<_> = runtime.host_widgets().filter_map(|widget| {
        if let uvm_runtime::host_view::WidgetValue::Canvas(view) = widget.value {
            Some((widget.id, view.first_sequence, view.commands.iter().map(|command|
                uvm_lvgl::canvas::Command { opcode: command.opcode, flags: command.flags,
                    args: command.args, color: command.color }).collect::<Vec<_>>()))
        } else { None }
    }).collect();
    if renderer.as_ref().is_none_or(|(old, _)| *old != generation) {
        let mut next = Renderer::with_asset_descriptors(
            runtime.asset_descriptors().into_iter().map(|asset| {
                uvm_lvgl::host_view::AssetDescriptor {
                    id: asset.id,
                    width: asset.width,
                    height: asset.height,
                    format: match asset.format {
                        uvm_runtime::PixelFormat::Rgba8 => uvm_lvgl::ImageFormat::Rgba8,
                        uvm_runtime::PixelFormat::Rgb565 => uvm_lvgl::ImageFormat::Rgb565,
                        uvm_runtime::PixelFormat::Rgb565A8 => uvm_lvgl::ImageFormat::Rgb565A8,
                    },
                    byte_length: asset.byte_length,
                    external: matches!(asset.storage, uvm_runtime::AssetStorage::External { .. }),
                }
            }),
            1024 * 1024,
        )?;
        if let Some(default) = runtime.default_font_family() {
            let fonts = runtime
                .font_descriptors()
                .iter()
                .map(|font| {
                    // Fixed AOT generation validated the exact packaged bytes
                    // and frozen font sidecars on the host. Embedded faces are
                    // borrowed from the linked image, which the bootloader's
                    // image hash covers; external faces keep size/CRC checks.
                    #[cfg(uvm_aot)]
                    let owner = unsafe { runtime.load_fixed_font(font.id) };
                    #[cfg(not(uvm_aot))]
                    let owner = runtime.load_font(font.id);
                    owner.map(|owner| Box::new(owner) as Box<dyn AsRef<[u8]>>)
                })
                .collect::<Result<Vec<_>, _>>()?;
            let families = runtime
                .font_families()
                .iter()
                .map(|family| uvm_lvgl::FontFamily {
                    normal: family.normal,
                    bold: family.bold,
                })
                .collect();
            // Every owner came from the runtime's exact native-parser-profile
            // validator. LVGL retains them until its native context is gone.
            unsafe { next.install_fonts(fonts, families, default)? };
        }
        next.set_pixel_format(PixelFormat::Rgb565);
        next.mount_widgets(runtime.host_widgets().map(|widget| {
            uvm_lvgl::host_view::WidgetDescriptor {
                state: widget_state(widget, &canvas),
                parent: widget.parent,
                kind: widget.kind,
                config: widget.config,
                variant: widget.variant,
                font_family: widget.font_family,
                asset: widget.asset,
                fit: widget.fit,
            }
        }))?;
        *renderer = Some((generation, next));
    } else {
        renderer
            .as_mut()
            .unwrap()
            .1
            .sync_widget_values(runtime.host_widgets().map(|widget| widget_state(widget, &canvas)))?;
    }
    let (_, renderer) = renderer.as_mut().unwrap();
    if runtime.is_faulted() {
        renderer.cancel_pointer();
    }
    // Apply application changes without presenting between callbacks. LVGL
    // retains focus/scroll state and decides which regions need repainting.
    renderer.update(width, height, !runtime.is_faulted())?;
    for (id, _, _) in &canvas {
        let through = renderer.canvas_sequence(*id);
        if through > 0 { runtime.acknowledge_canvas(*id, through)?; }
    }
    Ok(())
}
#[cfg(feature = "gui")]
fn present(runtime: &Runtime, renderer: &mut Renderer, _device: &Rc<RefCell<Device>>) -> Result<(), String> {
    #[cfg(feature = "touch-profiling")]
    let started = unsafe { uvm_monotonic_us_i64() } as u64;
    let result = renderer.present(
        |id| runtime.read_asset(id),
        |area, pixels| {
            checked(
                unsafe {
                    uvm_display_flush(
                        area.x1 as i32,
                        area.y1 as i32,
                        area.x2 as i32,
                        area.y2 as i32,
                        pixels.as_ptr(),
                        pixels.len() as u32,
                    )
                },
                "Display flush",
            )
        },
    );
    #[cfg(feature = "touch-profiling")]
    _device.borrow_mut().owner_profile.present.record(started);
    result
}
/// One console command line. Only test and profiling builds read console input.
#[cfg(feature = "console-input")]
fn command(
    runtime: &mut Runtime,
    control: &ExecutionControl,
    device: &Rc<RefCell<Device>>,
    renderer: &mut Option<(u64, Renderer)>,
    line: &str,
) {
    #[cfg(all(feature = "canvas2d", feature = "profiling"))]
    if let Some(count) = line.strip_prefix("canvas-benchmark ") {
        let Some((_, renderer)) = renderer.as_ref() else { return; };
        let result = count.trim().parse::<u32>().map_err(|error| error.to_string())
            .and_then(|iterations| renderer.benchmark_canvas(iterations));
        match result {
            Ok(metrics) => println!("console.info: Canvas benchmark (CPU, excludes physical SPI): {:?}", metrics),
            Err(error) => println!("console.error: Canvas benchmark failed: {error}"),
        }
        return;
    }
    #[cfg(all(feature = "gui", feature = "profiling"))]
    if let Some(count) = line.strip_prefix("text-benchmark ") {
        let Some((_, renderer)) = renderer.as_ref() else {
            return;
        };
        let result = count
            .trim()
            .parse::<u32>()
            .map_err(|error| error.to_string())
            .and_then(|iterations| renderer.benchmark_text(iterations));
        match result {
            Ok(metrics) => println!("console.info: Text benchmark: iterations={} cold_us={} redraw_us={} update_us={} flushed_bytes={}", metrics.iterations, metrics.cold_us, metrics.redraw_us, metrics.update_us, metrics.flushed_bytes),
            Err(error) => println!("console.error: Text benchmark failed: {error}"),
        }
        return;
    }
    #[cfg(all(feature = "gui", feature = "profiling"))]
    if let Some(count) = line.strip_prefix("display-benchmark ") {
        let Ok(iterations) = count.trim().parse::<u32>() else {
            println!("console.error: display-benchmark expects 1..500 transfers");
            return;
        };
        let mut metrics = [0u64; 3];
        let result = unsafe { uvm_display_benchmark(iterations, metrics.as_mut_ptr()) };
        if result == 0 {
            println!("console.info: Display benchmark: iterations={} pixels={} elapsed_us={}; reset restores the UI", metrics[0], metrics[1], metrics[2]);
        } else {
            println!("console.error: Display benchmark failed: {}", result);
        }
        return;
    }
    #[cfg(any(feature = "profiling", feature = "touch-profiling", feature = "test-mode"))]
    if line == "profile reset" {
        runtime.reset_profile();
        #[cfg(feature = "touch-profiling")]
        { device.borrow_mut().owner_profile = OwnerProfile::default(); }
        #[cfg(all(feature = "gui", uvm_touch_profile, any(feature = "profiling", feature = "touch-profiling")))]
        unsafe {
            uvm_touch_profile_reset();
        }
        println!("console.info: Profile counters reset");
        return;
    }
    #[cfg(any(feature = "profiling", feature = "touch-profiling", feature = "test-mode"))]
    if line == "profile" {
        let memory = runtime.memory_statistics();
        let profile = runtime.profile_snapshot();
        let mut physical = [0u32; 5];
        unsafe {
            uvm_memory_profile(physical.as_mut_ptr());
        }
        println!("console.info: Memory: managed={} binary={} tracked={} collections={} deferred={} reclaimed={} scratch_peak={}",
            memory.managed_bytes, memory.binary_bytes, memory.tracked_nodes,
            memory.collections_completed, memory.collections_deferred,
            memory.reclaimed_nodes, memory.peak_scratch_bytes);
        println!("console.info: Physical memory bytes: internal_free={} largest={} minimum={} psram_free={} main_stack_min_free={}",
            physical[0], physical[1], physical[2], physical[3], physical[4]);
        #[cfg(all(feature = "gui", uvm_touch_profile, any(feature = "profiling", feature = "touch-profiling")))]
        {
            let mut touch = TouchProfile::default();
            unsafe { uvm_touch_profile_read(&mut touch) };
            println!("console.info: Touch samples={} down={} move={} up={} errors={} max_gap_us={} max_read_us={}",
                touch.samples, touch.down, touch.movement, touch.up, touch.errors,
                touch.max_gap_us, touch.max_read_us);
            println!("console.info: Touch worker minimum_free_stack_bytes={}",
                unsafe { uvm_touch_worker_stack_free() });
        }
        #[cfg(feature = "touch-profiling")]
        {
            let owner = device.borrow();
            for (phase, timing) in [
                ("poll_events", &owner.owner_profile.poll_events),
                ("refresh", &owner.owner_profile.refresh),
                ("present", &owner.owner_profile.present),
            ] {
                println!("console.info: Owner phase={} count={} total_us={} max_us={}",
                    phase, timing.count, timing.total_us, timing.max_us);
            }
        }
        if !profile.enabled {
            println!("console.info: Function timing disabled; rebuild firmware with --profile");
            return;
        }
        println!("console.info: Profile: inclusive active elapsed time (includes synchronous waits/preemption); await idle excluded; inlined helpers charged to caller; max_managed_depth={}", profile.max_call_depth);
        #[cfg(feature = "profiling")]
        {
            for (path, calls, samples, [guard, read, publish]) in runtime.buffer_read_profile() {
                println!("console.info: Buffer path={} calls={} samples={} guard_cycles={} read_cycles={} publish_cycles={}",
                    path, calls, samples, guard, read, publish);
            }
            for (outcome, count) in runtime.await_profile().outcomes() {
                println!("console.info: Await outcome={} count={}", outcome, count);
            }
            for (name, site) in runtime.await_profile().initial_sites() {
                if let Some((function, pc)) = site {
                    println!("console.info: Await site={} function={} pc={}", name, function, pc);
                } else {
                    println!("console.info: Await site={} none", name);
                }
            }
            for (phase, first, later, cycles) in runtime.await_profile().initial_timings() {
                println!("console.info: Await initial={} first={} first_cycles={} later={} later_cycles={}",
                    phase, u8::from(first.is_some()), first.unwrap_or(0), later, cycles);
            }
            for (storage, stats) in runtime.await_profile().private_frames() {
                println!("console.info: Await frames={} count={} occupied={} width={} capacity={} saved_bytes={} first_cycles={} later_cycles={}",
                    storage, stats.count, stats.occupied, stats.width, stats.capacity, stats.saved_bytes,
                    stats.first_ticks, stats.later_ticks);
            }
            for (phase, count, cycles) in runtime.await_profile().timings() {
                println!("console.info: Await phase={} count={} cycles={}", phase, count, cycles);
            }
        }
        for function in profile.functions {
            println!(
                "console.info: Function {} {} calls={} segments={} active_us={}",
                function.function,
                function.name,
                function.calls,
                function.segments,
                function.active_ns / 1000
            );
        }
        return;
    }
    #[cfg(feature = "test-control")]
    if let Some(args) = line.strip_prefix("test-control ") {
        test_control::command(runtime, control, device, renderer, args);
        return;
    }
    // Hardware never reaches this parser: touch, native controls and UART
    // bytes are delivered to the runtime as typed events. Test builds add
    // console commands that inject the same events for automated board tests.
    #[cfg(all(feature = "gui", feature = "test-mode"))]
    if let Some(position) = line.strip_prefix("touch ") {
        let values: Vec<_> = position.split_whitespace().collect();
        if values.len() != 2 {
            println!("console.error: touch expects x y");
            return;
        }
        let (Ok(x), Ok(y)) = (values[0].parse::<f64>(), values[1].parse::<f64>()) else {
            return;
        };
        let Some(id) = renderer.as_ref().and_then(|(_, r)| r.hit_test(x, y)) else {
            return;
        };
        deliver(runtime, device, renderer, uvm_runtime::host_view::HostInput::Click(id));
        return;
    }
    if line == "reboot" {
        unsafe {
            uvm_reboot();
        }
        return;
    }
    if line == "reset" {
        // Only the idle execution owner may clear cancellation, before it
        // explicitly begins a new run. A running application cannot clear it.
        control.clear_cancelled();
    }
    #[cfg(feature = "gui")]
    if line == "reset" || line == "dispose" {
        if let Some((_, renderer)) = renderer.as_mut() {
            renderer.cancel_pointer();
        }
    }
    // Lifecycle commands are typed calls: ordinary firmware links neither the
    // runtime's text command parser nor the host protocol encoder.
    if line == "reset" || line == "dispose" {
        if line == "reset" {
            runtime.host_reset();
        } else {
            runtime.host_dispose();
        }
        refresh_or_dispose(runtime, device, renderer);
        return;
    }
    #[cfg(feature = "test-mode")]
    test_command(runtime, device, renderer, line);
    // Profiling builds read console input only for their diagnostics.
    #[cfg(not(feature = "test-mode"))]
    println!("console.error: supported commands: reset, dispose, reboot, profile, profile reset; input commands need firmware built with --test-mode");
}
/// `--test-mode` only: injected input commands with binary host-protocol
/// replies (docs/spec/host-protocol-v1.md). `snapshot` and rejected commands
/// reply with a frame; accepted input refreshes the display without one.
#[cfg(feature = "test-mode")]
fn test_command(
    runtime: &mut Runtime,
    device: &Rc<RefCell<Device>>,
    renderer: &mut Option<(u64, Renderer)>,
    line: &str,
) {
    use uvm_runtime::host_view::CommandResult;
    use uvm_runtime::protocol::error_frame;
    if line == "snapshot" {
        write_frame(&runtime.snapshot_frame());
        return;
    }
    let injected = line.starts_with("click ")
        || line.starts_with("change ")
        || line.starts_with("input ")
        || line.starts_with("serial ");
    if !injected {
        write_frame(&error_frame(
            "supported commands: reset, dispose, reboot, profile, profile reset, snapshot, click ID, change ID VALUE, input ID true|false|NUMBER|text TEXT|hex UTF8HEX, touch X Y, serial PORT HEX",
        ));
        return;
    }
    match runtime.command_without_snapshot(line) {
        Ok(CommandResult::Updated) => refresh_or_dispose(runtime, device, renderer),
        Ok(CommandResult::Reply(reply)) => write_frame(&reply),
        Ok(CommandResult::Quit) => {}
        Err(error) => write_frame(&error_frame(&error)),
    }
}
/// Deliver one typed hardware input event and refresh, as a command would.
#[cfg(any(uvm_app_uart, feature = "gui"))]
fn deliver(
    runtime: &mut Runtime,
    device: &Rc<RefCell<Device>>,
    renderer: &mut Option<(u64, Renderer)>,
    input: uvm_runtime::host_view::HostInput<'_>,
) {
    match runtime.host_input(input) {
        Ok(()) => refresh_or_dispose(runtime, device, renderer),
        Err(error) => report_rejected(&error),
    }
}
/// Map a renderer control event to the runtime's typed input.
#[cfg(feature = "gui")]
fn control_input(event: uvm_lvgl::InputEvent) -> uvm_runtime::host_view::HostInput<'static> {
    use uvm_lvgl::{InputEvent, NativeValue};
    use uvm_runtime::host_view::{HostInput, InputValue};
    match event {
        InputEvent::Click(widget) => HostInput::Click(widget),
        InputEvent::Change { widget, value } => HostInput::Change {
            widget,
            value: value.into(),
        },
        InputEvent::Native { widget, value } => HostInput::Input {
            widget,
            value: match value {
                NativeValue::Bool(value) => InputValue::Bool(value),
                NativeValue::Number(value) => InputValue::Number(value.into()),
                NativeValue::Text(value) => InputValue::Text(value),
            },
        },
    }
}
#[cfg(any(uvm_app_uart, feature = "gui", feature = "console-input"))]
fn refresh_or_dispose(
    runtime: &mut Runtime,
    device: &Rc<RefCell<Device>>,
    renderer: &mut Option<(u64, Renderer)>,
) {
    if let Err(error) = refresh(runtime, device, renderer) {
        println!("console.error: Renderer failure: {error}");
        runtime.host_dispose();
        *renderer = None;
    }
}
/// Write one binary host-protocol frame (docs/spec/host-protocol-v1.md) to
/// the console, after any pending text, without line-ending conversion.
#[cfg(feature = "test-mode")]
fn write_frame(frame: &[u8]) {
    use std::io::Write;
    let _ = std::io::stdout().flush();
    unsafe {
        uvm_console_write(frame.as_ptr(), frame.len() as u32);
    }
}
/// Rejected commands and input events (for example a tap resolving to a
/// hidden, disabled, or stale widget) are a documented, recoverable outcome.
/// Log them as a quoted string and keep the application running; fatal VM
/// failures surface through host failure reports.
#[cfg(any(uvm_app_uart, feature = "gui"))]
fn report_rejected(error: &str) {
    let mut quoted = String::with_capacity(error.len() + 2);
    quoted.push('"');
    for character in error.chars() {
        match character {
            '"' => quoted.push_str("\\\""),
            '\\' => quoted.push_str("\\\\"),
            '\n' => quoted.push_str("\\n"),
            '\r' => quoted.push_str("\\r"),
            '\t' => quoted.push_str("\\t"),
            value if value < '\u{20}' => quoted.push_str(&format!("\\u{:04x}", value as u32)),
            value => quoted.push(value),
        }
    }
    quoted.push('"');
    println!("console.error: {quoted}");
}
fn run() -> Result<(), String> {
    unsafe { uvm_owner_initialize(); }
    #[cfg(uvm_video)]
    video::prepare()?;
    // Reserve the I2S channels/TX DMA ring and, for compressed audio, the
    // decoder's internal task stack before GUI/network allocations take the
    // DMA-capable internal heap. Only the decoder stack failure is fatal.
    #[cfg(uvm_audio)]
    if unsafe { uvm_audio_prepare() } != 0 {
        return Err("Unable to reserve native audio decoder task stack".into());
    }
    #[cfg(uvm_aot)]
    let (mut package, compiled) = {
        let (p, c) = application::compiled_package()?;
        (p, Some(c))
    };
    #[cfg(not(uvm_aot))]
    let (mut package, compiled) = (application::package()?, None);
    package.set_asset_source(Box::new(FlashAssets::default()));
    let device = Rc::new(RefCell::new(Device::default()));
    #[cfg(feature = "test-control")]
    let control = test_control::new_control()?;
    #[cfg(not(feature = "test-control"))]
    let control = ExecutionControl::default();
    #[cfg(feature = "console-input")]
    let console = Rc::new(RefCell::new(Console::default()));
    #[cfg(feature = "console-input")]
    let console_input = (control.clone(), console.clone());
    #[cfg(not(feature = "console-input"))]
    let console_input = ();
    let mut runtime = Runtime::new_platform_controlled(
        package,
        DEFAULT_BUDGET,
        compiled,
        Box::new(Hardware::new(device.clone(), console_input)),
        control.clone(),
    )?;
    // Workers wake the owner when they complete one of its joins or Promise
    // waits, so it settles them now rather than after its idle wait.
    #[cfg(feature = "threading")]
    runtime.set_thread_wake(std::sync::Arc::new(|| unsafe { uvm_owner_notify() }));
    let mut renderer = None;
    if let Err(error) = refresh(&mut runtime, &device, &mut renderer) {
        println!("console.error: Renderer failure: {error}");
        runtime.host_dispose();
        renderer = None;
    }
    #[cfg(uvm_app_uart)]
    let mut bytes = [0u8; 256];
    // Start of the last animation frame, in monotonic microseconds.
    #[cfg(feature = "gui")]
    let mut frame_started = 0.0f64;
    loop {
        // A bounded batch this turn left input or completions waiting: serve
        // them on the next turn without sleeping.
        #[allow(unused_mut)]
        let mut more = false;
        // When LVGL last ran its timers; its next timer is relative to this.
        #[cfg(feature = "gui")]
        let mut lvgl_prepared = 0.0f64;
        #[cfg(feature = "gui")]
        {
            // Advance LVGL timers on the execution owner even when there is
            // no touch sample. Presentation happens once at the end of this
            // loop, after application, UART and console events are applied.
            if let Some((_, scene)) = renderer.as_mut() {
                lvgl_prepared = unsafe { uvm_monotonic_us_i64() } as f64;
                if let Err(error) = scene.prepare() {
                    println!("console.error: Renderer failure: {error}");
                    runtime.host_dispose();
                    renderer = None;
                }
            }
            #[cfg(uvm_touch)]
            {
                // Acquisition runs in the selected native driver. Drain a bounded
                // event batch so short down/up pairs survive a busy owner turn.
                let mut samples = 0;
                for _ in 0..16 {
                    let (mut x, mut y) = (0u32, 0u32);
                    match unsafe { uvm_touch_poll(&mut x, &mut y) } {
                        phase @ 1..=3 => {
                            samples += 1;
                            let event = renderer.as_mut().and_then(|(_, renderer)| match phase {
                                1 => renderer.pointer_down(x.into(), y.into()),
                                2 => renderer.pointer_move(x.into(), y.into()),
                                _ => renderer.pointer_up(x.into(), y.into()),
                            });
                            if let Some(event) = event {
                                deliver(&mut runtime, &device, &mut renderer, control_input(event));
                            }
                        }
                        -1 => {
                            println!("console.error: Touch acquisition or queue failed; reset required");
                            runtime.host_dispose();
                            renderer = None;
                            break;
                        }
                        _ => break,
                    }
                }
                more |= samples == 16;
            }
            // Timers and pointer input may both enqueue native control
            // events. Deliver them outside renderer/driver borrows, with a
            // bounded batch so UART, console and the scheduler still progress.
            let mut events = 0;
            while events < 32 {
                let Some(event) = renderer
                    .as_mut()
                    .and_then(|(_, renderer)| renderer.poll_native_event())
                else {
                    break;
                };
                events += 1;
                deliver(&mut runtime, &device, &mut renderer, control_input(event));
            }
            more |= events == 32;
        }
        // Hand off the completed picture before polling native completions.
        // This lets the owner start the next SD read or decode while LVGL
        // paints the current picture. The renderer retains its frame lease.
        #[cfg(all(feature = "gui", uvm_video))]
        if let Some((_, scene)) = renderer.as_mut() {
            device.borrow_mut().video.present(scene)?;
        }
        #[cfg(feature = "touch-profiling")]
        let poll_started = unsafe { uvm_monotonic_us_i64() } as u64;
        let polled = runtime.poll_events();
        #[cfg(feature = "touch-profiling")]
        device.borrow_mut().owner_profile.poll_events.record(poll_started);
        if polled {
            if let Err(error) = refresh(&mut runtime, &device, &mut renderer) {
                println!("console.error: Renderer failure: {error}");
                runtime.host_dispose();
                renderer = None;
            }
        }
        #[cfg(uvm_app_uart)]
        {
            let transmitted = drain_tx(&mut device.borrow_mut());
            if let Err(error) = transmitted {
                println!("console.error: {error}");
                runtime.host_dispose();
                renderer = None;
            }
            let ports = device.borrow().ports.clone();
            for port in ports {
                if !device.borrow().ports.contains(&port) {
                    break;
                }
                let received =
                    unsafe { uvm_uart_read(port.into(), bytes.as_mut_ptr(), bytes.len() as u32) };
                if received < 0 {
                    println!("console.error: UART{port} receiver failed; reset required");
                    runtime.host_dispose();
                    renderer = None;
                    break;
                }
                // A full read may leave more buffered.
                more |= received as usize == bytes.len();
                if received > 0 {
                    // Hand the received bytes straight to the runtime.
                    deliver(
                        &mut runtime,
                        &device,
                        &mut renderer,
                        uvm_runtime::host_view::HostInput::Serial {
                            port: port.into(),
                            bytes: &bytes[..received as usize],
                        },
                    );
                }
            }
        }
        // Test and profiling builds: console input wakes the owner and reads
        // are skipped until it arrives. Production firmware reads none.
        #[cfg(feature = "console-input")]
        {
            console.borrow_mut().poll(&control)?;
            for _ in 0..16 {
                let Some(line) = console.borrow_mut().pending.pop_front() else {
                    break;
                };
                command(&mut runtime, &control, &device, &mut renderer, &line);
            }
            more |= console.borrow().more || !console.borrow().pending.is_empty();
        }
        // Animation frames follow the display: callbacks run once the panel has
        // taken the previous frame, at most 60 times a second, and their
        // drawing is rendered and sent as one frame below.
        #[cfg(feature = "gui")]
        if renderer.is_some()
            && runtime.has_animation_frames()
            && unsafe { uvm_display_busy() } == 0
        {
            let now = unsafe { uvm_monotonic_us_i64() } as f64;
            if now - frame_started >= FRAME_MICROS {
                frame_started = now;
                if runtime.animation_frame() {
                    if let Err(error) = refresh(&mut runtime, &device, &mut renderer) {
                        println!("console.error: Renderer failure: {error}");
                        runtime.host_dispose();
                        renderer = None;
                    }
                }
            }
        }
        #[cfg(feature = "gui")]
        if let Some((_, scene)) = renderer.as_mut() {
            // A native task sends rendered bands to the panel. Render the next
            // frame only after it has caught up: LVGL keeps collecting the
            // changed areas meanwhile, and the application keeps running.
            let ready = unsafe { uvm_display_busy() } == 0;
            if let Err(error) = ready.then(|| present(&runtime, scene, &device)).unwrap_or(Ok(())) {
                println!("console.error: Renderer failure: {error}");
                runtime.host_dispose();
                renderer = None;
            }
        }
        // Sleep until the earliest of: the runtime's next timer, LVGL's next
        // timer and the next animation frame. Display transfers, touch, GPIO
        // interrupts, UART input (and console input in test and profiling
        // builds), native completions and worker threads wake the owner
        // sooner. Nothing is polled on a fixed period.
        // u64 microseconds: no software 128-bit division on each owner turn.
        let mut wait = runtime.idle_timeout().map(uvm_runtime::ceil_micros);
        let mut sooner = |micros: u64| wait = Some(wait.map_or(micros, |wait| wait.min(micros)));
        // Native service backlogs drain only while the runtime polls them.
        if more || runtime.is_live() && device.borrow().backlog() {
            sooner(0);
        }
        // Queued UART output has no completion wakeup.
        #[cfg(uvm_app_uart)]
        if device.borrow().tx.iter().any(|queue| !queue.is_empty()) {
            sooner(TX_RETRY_MICROS);
        }
        #[cfg(feature = "gui")]
        if let Some((_, scene)) = renderer.as_ref() {
            let next = scene.next_timer();
            if next != u32::MAX {
                sooner(micros_until(lvgl_prepared + f64::from(next) * 1000.0));
            }
            // A busy panel wakes the owner itself once it has caught up.
            if runtime.has_animation_frames() && unsafe { uvm_display_busy() } == 0 {
                sooner(micros_until(frame_started + FRAME_MICROS));
            }
        }
        let wait = wait.map_or(IDLE_LIMIT_MICROS, |wait| wait.min(IDLE_LIMIT_MICROS));
        unsafe { uvm_owner_sleep(wait as u32) };
    }
}
/// The console commands this build accepts, for the boot banner. Only test
/// and profiling builds read console input; input commands exist only in
/// `--test-mode` builds.
#[cfg(feature = "console-input")]
#[no_mangle]
pub extern "C" fn uvm_console_commands() -> *const core::ffi::c_char {
    let commands: &'static [u8] = if cfg!(feature = "test-mode") {
        b"reset, dispose, reboot, profile, profile reset, snapshot, click ID, change ID VALUE, input ID true|false|NUMBER|text TEXT|hex UTF8HEX, touch X Y, serial PORT HEX\0"
    } else {
        b"reset, dispose, reboot, profile, profile reset\0"
    };
    commands.as_ptr().cast()
}

#[no_mangle]
pub extern "C" fn uvm_firmware_main() {
    if let Err(error) = run() {
        println!("console.error: Firmware startup failed: {error}");
    }
}

#[cfg(feature = "gui")]
mod selected_driver {
    include!(concat!(env!("OUT_DIR"), "/selected_driver.rs"));
}
