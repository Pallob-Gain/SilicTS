# SilicTS ESP32-S3 host

This platform links the portable Rust VM, optional LLVM application functions,
the shared LVGL renderer, and real ESP-IDF GPIO/UART/ST7789 drivers. UVM12 adds
GPIO edge events, ADC1 oneshot readings, LEDC PWM, single-output MCPWM, PCNT,
and finite RMT pulse transmission. The custom
N8R8 reference profile uses 8 MiB flash and 8 MiB octal PSRAM.

Build with `node tools/silicts.mjs firmware PACKAGE.uvm -o OUTPUT_DIRECTORY` after
compiling the package for `uvm-esp32s3-reference`. `--mode vm` selects bytecode
execution. The standalone Cargo workspace intentionally uses the Espressif
Xtensa toolchain, separately from host `cargo test --workspace`.

See [the firmware guide](../../docs/firmware-guide.md) for setup, wiring,
artifacts, flash resources, USB console commands, and native library integration.
No device is flashed by the build. No project license has been selected.

Execution has no default total-instruction cap. `scheduler.yield()` drains a
bounded UART transmit batch, polls up to 256 USB console bytes, then blocks the
application task for at least one FreeRTOS tick. This gives lower-priority tasks
time to run; it does not feed the application watchdog. Up to 16 complete USB
commands may wait while an application runs. Reset, dispose, and reboot take
priority over queued commands and cancel execution at the next checked VM/AOT
instruction after a yield. Their handlers run after execution unwinds, never
reentrantly inside application code. Display updates and application callbacks
remain committed at command boundaries. Applications that never yield cannot
process USB recovery commands until they return or the platform watchdog acts.

ESP-IDF's automatic task-watchdog initialization and idle-task subscriptions
remain enabled with the reference 10-second timeout. Importing the SDK watchdog
has no effect. Executing `watchdog.start(...)` subscribes one application user,
reconfigures the shared TWDT to the requested timeout, removes automatic idle
subscriptions, and enables panic on expiry. Application `feed()` calls explicitly
reset that user. Timeouts accept 1 through 1,073,741,823 milliseconds; the upper
bound prevents overflow in ESP-IDF's second-stage hardware counter. Very short
timeouts can expire during a call or yield and are not silently rounded upward.
Stop, disposal, and recoverable application reset restore the
build's timeout, idle mask, and panic configuration before removing the application
subscription. Hardware watchdog expiry remains independent of VM progress and
uses ESP-IDF's panic/reboot policy; it is not a catchable TypeScript exception.

SilicTS owns TWDT reconfiguration in this firmware profile. Other native subscribers
are preserved and share the selected timeout/panic policy; native libraries must
not independently reconfigure or deinitialize this shared service. Boot and
interrupt watchdog configuration is separate and unchanged by the SDK API.
The host C regression harness verifies handoff, rollback, restoration, and
subscriber preservation; only a physical-device test establishes timeout/reset
behavior on the board.

The peripheral driver lives in `main/uvm_peripherals.c`; the portable runtime
owns callbacks and validates resource identities. GPIO ISRs capture both edges
into a 64-entry queue. Requested-edge selection and debounce run on the VM
owner task; callbacks never execute inside an ISR. Queue overflow faults the
application instead of silently dropping events. Polling does not reproduce
hard real-time interrupt latency in TypeScript.

ADC1 returns raw 12-bit samples with selected attenuation; these are not
calibrated millivolts. LEDC exposes four independently configured channels,
each with its own timer and the shared 80 MHz APB source. MCPWM exposes one
single-ended output per group at 1 MHz timer resolution; complementary drive,
dead time, capture, and brake inputs are outside this subset. Duty values are
quantized by the configured timer, with exact constant-low/high endpoints.

PCNT counts selected edges in hardware, with an optional glitch filter. The
current counter limit is 32767: reaching it stops counting and makes a read
fail, rather than reporting the hardware's wrapped count. Clear the counter
before reaching the limit. RMT accepts up to 256 little-endian packed symbols
at 1 MHz, with both durations nonzero and a total duration no longer than one
second. Transmission is synchronous with a 1100 ms completion timeout, ends
low, and copies payloads into bounded driver-owned memory. GPIO sampling and
callbacks wait until the native call returns. Reset/disposal disables outputs,
removes handlers, and releases partially or fully configured resources.

[`examples/gpios/main.ts`](../../examples/gpios/main.ts) uses reference wiring.
Firmware compilation/linking verifies integration, not electrical connections,
ADC accuracy, pulse timing, or motor behavior on a physical board.
