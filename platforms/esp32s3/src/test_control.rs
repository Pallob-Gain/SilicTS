// SilicTS test-mode dual-core control probe. Project license not yet selected.
// This module and its writer are absent from production and profile-only builds.
use super::{Device, ExecutionControl, Rc, RefCell, Renderer, Runtime};
use std::ffi::c_void;

#[repr(C)]
#[derive(Default)]
struct Report {
    cancel_us: i64,
    expire_us: i64,
    observed_us: i64,
    observed_word: u32,
    delay_us: u32,
    gap_cycles: u32,
    copies: u32,
    timer_error: i32,
}

extern "C" {
    fn uvm_test_control_placement(force: bool);
    fn uvm_test_control_external(address: usize) -> bool;
    fn uvm_test_control_begin(
        token: *const c_void,
        address: usize,
        mode: u32,
        seed: u32,
        traffic: bool,
    ) -> i32;
    fn uvm_test_control_end(report: *mut Report);
}

pub(super) fn new_control() -> Result<ExecutionControl, String> {
    if option_env!("UVM_TEST_CONTROL_PSRAM") != Some("1") {
        return Ok(ExecutionControl::default());
    }
    // Bracket just this allocation, before runtime startup. Restore the
    // image's actual sdkconfig threshold, including network/threading policy.
    unsafe { uvm_test_control_placement(true) };
    let control = ExecutionControl::default();
    unsafe { uvm_test_control_placement(false) };
    if !unsafe { uvm_test_control_external(control.test_address()) } {
        return Err("test control word did not land in PSRAM".into());
    }
    Ok(control)
}

// SAFETY: Only the pinned writer and its optional timer callback call this.
// Trial keeps the token borrowed until both have finished. Neither writer
// ever receives a pointer to the Runtime or a managed value.
#[no_mangle]
unsafe extern "C" fn uvm_test_control_set(token: *const c_void, expire: bool) {
    let control = unsafe { &*token.cast::<ExecutionControl>() };
    if expire {
        control.test_expire();
    } else {
        control.cancel();
    }
}

struct Trial<'a> {
    _control: &'a ExecutionControl,
    report: &'a mut Report,
}

impl Drop for Trial<'_> {
    fn drop(&mut self) {
        unsafe { uvm_test_control_end(self.report) };
    }
}

// Wrap an ordinary injected event. Use reset between trials to clear the
// flags through the normal owner lifecycle. No new host-protocol frame.
pub(super) fn command(
    runtime: &mut Runtime,
    control: &ExecutionControl,
    device: &Rc<RefCell<Device>>,
    renderer: &mut Option<(u64, Renderer)>,
    args: &str,
) {
    // The three one-round probes use a headless profiling + test build.
    // Read the initial charge before poll_events clears it, then each
    // continuation independently. Never spin waiting for external work.
    #[cfg(all(feature = "profiling", not(feature = "gui")))]
    if args == "counts" {
        runtime.host_reset();
        super::write_frame(&runtime.snapshot_frame());
        for _ in 0..4 {
            if !runtime.is_live() || !runtime.poll_events() {
                println!("console.info: test-counts done");
                return;
            }
            super::write_frame(&runtime.snapshot_frame());
        }
        println!("console.error: too many continuations in counted benchmark");
        return;
    }
    const USAGE: &str = "test-control cancel|expire|race|timer SEED [traffic] click|change|input|serial ...";
    let mut parts = args.splitn(3, ' ');
    let mode = match parts.next() {
        Some("cancel") => 0,
        Some("expire") => 1,
        Some("race") => 2,
        Some("timer") => 3,
        _ => return println!("console.error: {USAGE}"),
    };
    let Some(seed) = parts.next().and_then(|s| s.parse::<u32>().ok()).filter(|n| *n > 0) else {
        return println!("console.error: {USAGE}");
    };
    let line = parts.next().unwrap_or("");
    let traffic = line.strip_prefix("traffic ");
    let event = traffic.unwrap_or(line);
    if !["click ", "change ", "input ", "serial "].iter().any(|s| event.starts_with(s)) {
        return println!("console.error: {USAGE}");
    }
    if control.test_word() != 0 {
        return println!("console.error: reset before another control trial");
    }
    let address = control.test_address();
    let external = unsafe { uvm_test_control_external(address) };
    let mut report = Report::default();
    let code = unsafe {
        uvm_test_control_begin(
            std::ptr::from_ref(control).cast(),
            address,
            mode,
            seed,
            traffic.is_some(),
        )
    };
    if code != 0 {
        return println!("console.error: test-control start failed ({code})");
    }
    {
        let _trial = Trial { _control: control, report: &mut report };
        super::test_command(runtime, device, renderer, event);
    }
    let fault = runtime.host_failure().map(|f| f.message).unwrap_or("none");
    println!(
        "console.info: test-control seed={} external={} delay_us={} gap_cycles={} copies={} timer_error={} cancel_us={} expire_us={} observed_us={} observed_word={} final_word={} fault={}",
        seed, external, report.delay_us, report.gap_cycles, report.copies, report.timer_error,
        report.cancel_us, report.expire_us, report.observed_us, report.observed_word, control.test_word(), fault,
    );
}
