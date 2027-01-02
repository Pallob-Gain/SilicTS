# SilicTS ESP-IDF platform

The Espressif [chip cores](../../cores/espressif) share this backend. Each core selects its CPU, compiler target, drivers and supported features. [platform.json](platform.json) maps device contracts to native implementations. The [core guide](../../docs/chip-cores.md) lists current support. The Rust crate and library retain their original names for build compatibility.

## Driver layout

[Platform interfaces](platform.json) connect portable drivers to [SilicTS.h](../../native/include/SilicTS.h). Shared bus and interrupt code lives in `hal/`. The [I²S transport](hal/i2s/silicts_codec.h) calls the selected codec directly. The [I²C HAL](hal/i2c/silicts_i2c.h) implements the register operations. Keep device protocols and their manifests in [hardware/drivers](../../hardware/drivers). See [adding a native driver](../../docs/board-and-driver-guide.md#add-a-native-driver).

## ESP32-S3

This platform links the portable Rust VM, optional LLVM application functions,
the LVGL renderer when the application declares a display, and real ESP-IDF drivers. UVM12 adds
GPIO edge events, ADC1 oneshot readings, LEDC PWM, single-output MCPWM, PCNT,
and finite RMT pulse transmission. The custom
N8R8 reference profile uses 8 MiB flash and 8 MiB octal PSRAM.
The [Hosyond ES3C28P profile](../../examples/display/README.md) uses
16 MiB flash, 8 MiB octal PSRAM, an ILI9341V panel and FT6336G touch input.

PSRAM selection comes from the board's hardware description:
`memory: { flash: { sizeMiB: 16 }, psram: { sizeMiB: 2, interface: 'quad' } }`.
Both `quad` and `octal` use 80 MHz and ESP-IDF chip-type/capacity auto-detection;
flash remains independently configured. The builder checks resolved Kconfig
against the package's frozen memory policy and retains the PSRAM atomics
workaround. Declared capacity is not a measurement of the attached device.

Legacy ESP32-S3 descriptions/packages without memory metadata retain the previous
8 MiB octal PSRAM assumption. For boards without external RAM, the builder checks whether the
application fits in internal memory. The deprecated `firmware.flashSizeMiB` alias remains
accepted, but conflicts with `memory.flash.sizeMiB` are errors. See
[board memory](../../docs/board-and-driver-guide.md#describe-physical-memory).
Changing a board's memory requires recompiling its `.uvm` package.

The [firmware profiles](../../docs/firmware-guide.md#firmware-performance-profiles) apply during the firmware build. The optional speed profile uses a 32 KiB instruction cache and level 2 optimization for the Rust firmware and ESP-IDF heap. Use `--icache 16k` to keep more internal RAM for the application. Both profiles use the same input package.

Build with `node tools/silicts.mjs firmware PACKAGE.uvm -o OUTPUT_DIRECTORY` after
compiling the package for `uvm-esp32s3-reference` or `hosyond-esp32s3-2.8cap`.
The firmware board is inferred from the package. `--mode vm` selects bytecode
execution. The standalone Cargo workspace intentionally uses the Espressif
Xtensa toolchain, separately from host `cargo test --workspace`.

`--opt 0|1|2|3|s|z` selects optimization of the application's LLVM code. The
default is `2`; use `s` or `z` to favor smaller code. This does not change numeric
semantics, watchdog policy, or the separately built Rust/ESP-IDF runtime settings.
AOT manifests record the selected level as `optimization`.

See [the firmware guide](../../docs/firmware-guide.md) for setup, wiring,
artifacts, flash resources, console commands, and native library integration.
Building firmware leaves the device untouched.

GUI and networking are independently selected from the verified package. Headless
firmware omits the LVGL Rust dependency, native LVGL sources/fonts, panel and touch
adapters, and direct `esp_lcd` dependency. Packages without network native imports
omit the SilicTS network backend and its direct Wi-Fi/HTTP requirements. Native
library recipes preserve any dependencies they require. The manifest records
`features`, `guiWidgets` and `platformComponents`. Only the selected panel/touch
adapter and required advanced LVGL controls are included; complete fonts and basic
controls remain shared. GUI apps with imported native libraries conservatively
retain controls until native recipes describe their LVGL requirements.
See [firmware feature selection](../../docs/firmware-features.md)
for evidence and the current shared networking/peripheral groups.

Display applications create an optional touch controller before the display:
`const touch = createTouch({}); const display = createDisplay({ width: 320, height: 240, rotation: 90, touch });`
Then call `render(App, { display })`. UVM17 carries the resolved orientation and
panel calibration. Width/height are the final logical viewport; both physical
panel addressing and touch positions follow 0/90/180/270-degree rotation.
The Hosyond profile supplies native portrait mounting correction, RGB order and
color inversion separately from application rotation. Verify RGB
swatches and button alignment on hardware using the
[Hosyond example](../../examples/display/README.md). See
[display and touch setup](../../docs/display-touch-guide.md) for custom wiring and
compatibility. SSD1306 declarations remain simulator-only; there is no physical
SSD1306 firmware driver.

UVM18 adds controlled Slider input and `setBrightness(percent)` from
`@silicts/display`. FT6336G tracks single-contact down, movement, and release;
the renderer captures slider drags while buttons activate once per press.
The Hosyond backlight uses GPIO45 with a lazily reserved free LEDC channel/timer
pair (5 kHz, 12-bit duty). Application PWM channels are preserved; unavailable
resources or unsupported backlights produce explicit errors. Zero turns the
backlight off while touch remains active; reset restores full brightness.
See the [brightness example](../../docs/display-touch-guide.md#brightness-slider).

Choose the application console when building firmware with `--console uart|usb|none`.
The default, `uart`, uses UART0 at 115200 baud, 8 data bits, no parity, one stop
bit, TX GPIO43 and RX GPIO44. Connect a 3.3 V USB-to-UART adapter with TX/RX crossed
and a common ground. These pins and UART0 are reserved while this console is selected.
`--console usb` uses the ESP32-S3 hardware USB Serial/JTAG CDC interface on the
native USB connector. Both modes carry logs and install only the selected
console driver. Production firmware reads no console input: received bytes are
discarded. Only builds made with `--test-mode`, `--profile` or `UVM_TOUCH_PROFILE=1`
read console commands. Profiling builds accept `profile`, `profile reset`,
`reset`, `dispose` and `reboot`; `--test-mode` adds `snapshot`, `click ID`,
`change ID VALUE`, `input ID ...`, `touch X Y` and `serial PORT HEX` (see
[test mode](../../docs/firmware-guide.md#test-mode)). In those builds console
input is nonblocking and bounded, at most 1023 UTF-8 bytes per line.
Native widget events bypass that console queue and use the widget payload limits;
long text entered through the touch keyboard is not truncated to the console limit.

`--console none` installs neither console driver and directs application stdio
to ESP-IDF's null console; application commands are unavailable. This selection
does not erase settings or disable ROM download recovery, and ROM boot messages
or hardware USB enumeration may still occur. It is not a TinyUSB CDC setting.
The uploader flashes the already-built choice; changing it requires rebuilding.

Applications importing the Wi-Fi, TCP, or HTTP SDK now link the ESP-IDF network
backend. Wi-Fi supports one AP or station interface; configuration stays in RAM
and initializing the library never erases existing NVS. TCP uses lwIP IPv4
sockets and asynchronous DNS. HTTP uses `esp_http_server` with owned asynchronous
request copies, released when a response finishes, closes, or the application
resets. The builder defines `UVM_WITH_HTTP_SERVER` and links `esp_http_server`,
`http_parser` and the request adapter only when HTTP server operations, WebSocket
upgrades or an HTTPS listener are linked (`esp_https_server` only for the HTTPS
listener); client-only firmware omits them. HTTP listens on all local IPv4 interfaces (`0.0.0.0`).
Networking firmware selects the `network-4m` flash layout (4 MiB application,
3.9375 MiB resources); other firmware retains the original 3 MiB application layout.
The manifest and uploader validate the selected layout and actual partition table.

One native I/O worker starts with a 6 KiB internal stack; the pool grows to at
most four only when blocked HTTP I/O requires concurrency. Reset/disposal
reclaims the additional worker stacks. Workers process bounded operations;
they do not execute TypeScript or create application threads. The runtime owner polls copied
completions and resumes promises. Accept, read, request wait, and Wi-Fi event
wait yield between nonblocking polls. DNS callbacks retain independent bounded
slots, so cancelling or resetting an application cannot free a pending callback's
memory. Disposal releases connections, requests, handlers, and Wi-Fi ownership.

Networking applies `sdkconfig.network.defaults` over the base reference profile:
allocations larger than 256 bytes prefer PSRAM, 128 KiB of internal memory is
reserved for task/DMA allocations, and eligible Wi-Fi/lwIP allocations prefer
PSRAM. TCP sockets get 32 KiB receive windows and send buffers instead of IDF's
5760 bytes, which would cap a 200 ms round trip near 28 KB/s; segments are
allocated in PSRAM only while data is in flight, and each open socket's receive
mailbox takes 100 bytes of internal RAM. Wi-Fi gets 64 dynamic RX buffers, so a
slow reader holding a full window leaves room for other connections. The application stack remains 64 KiB. Wi-Fi initialization logs internal
free/largest memory blocks, PSRAM and worker-stack usage; see [RAM troubleshooting](../../docs/firmware-guide.md#wi-fi-startup-and-ram).

The current limits are 32 pending operations, eight TCP connections, four TCP
listeners, one HTTP server with eight requests, 4 KiB chunks/headers, and 16 KiB
request bodies. Responses stream through ESP-IDF's chunked writer; HEAD, 204,
and 304 responses have no body. Request chunked encoding is rejected with 501;
ambiguous framing and duplicate header names are rejected. Request headers are
ASCII in this milestone. TLS and WebSocket upgrades remain future work.

ESP-IDF 5.5.1 has no public header enumeration API. The backend isolates and
version-checks a private adapter that copies its bounded header block before
retaining the request. Changing IDF versions requires reviewing this adapter.
The host C regression test executes the same header/framing validation against
malformed input. Cross-compilation verifies native API/linker compatibility;
radio connectivity and request behavior still require physical-device testing.

Raw web resources and converted images share the verified flash asset manifest.
Reads seek directly to the requested flash offset and copy a bounded chunk;
loading a page does not preload the complete resource directory into RAM.

Execution has no default total-instruction cap. `scheduler.yield()` drains a
bounded UART transmit batch, then blocks the application task for at least one
FreeRTOS tick. This gives lower-priority tasks time to run; it does not feed the
application watchdog. In builds that read console commands (test and profiling
builds), a yield also reads up to 256 console bytes, and up to 16 complete
commands may wait while an application runs. Reset, dispose, and reboot take
priority over queued commands and cancel execution at the next checked VM/AOT
instruction after a yield. Their handlers run after execution unwinds, never
reentrantly inside application code. Display updates and application callbacks
remain committed at command boundaries. Applications that never yield cannot
process console recovery commands until they return or the platform watchdog
acts. Production firmware has no console recovery commands; restart it with a
board reset.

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

[`examples/gpios/src/main.ts`](../../examples/gpios/src/main.ts) uses reference wiring.
Firmware compilation/linking verifies integration, not electrical connections,
ADC accuracy, pulse timing, or motor behavior on a physical board.
