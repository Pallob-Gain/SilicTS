# ESP32-S3 reference firmware

SilicTS can build an ESP-IDF firmware image containing the portable Rust runtime,
an LLVM-compiled application, actual LVGL rendering, and physical GPIO/UART/display
drivers. The interpreter remains available with `--mode vm`. Both paths consume
the same verified `.uvm` package and use the same runtime operation semantics.

The implemented profile is `uvm-esp32s3-reference`, based on an
ESP32-S3-WROOM-1-N8R8 module with 8 MiB flash and 8 MiB octal PSRAM. It is example
wiring, not a claim that a particular commercial board uses these pins. Firmware
builds have been cross-compiled and linked on Windows; physical operation and
performance require the chosen board and display. The build command never flashes
a device or selects a serial port.

## Build

Install ordinary project dependencies first (`npm install`; Rust stable, Git,
Python 3.10+, and the Windows C++ build tools must be available). Then:

```sh
node tools/silicts.mjs build examples/firmware/main.tsx --target uvm-esp32s3-reference --assets external -o out/reference.uvm
node tools/silicts.mjs firmware out/reference.uvm -o out/reference-firmware --setup
```

The first setup caches official toolchains and source trees below `.cache/esp/`
and `.cache/llvm/esp/`. It does not install global toolchains or change the system
PATH. `firmware --setup` permits setup during a build. Builds without `--setup`
use cached dependencies and offline Cargo resolution. Existing custom toolchains
can be selected with the `UVM_ESP_*` overrides described in
`tools/setup-esp.mjs`. To provision just the toolchains, use
`node tools/setup-esp.mjs --install`; the first firmware build still needs
`--setup` to fetch its Rust crate dependencies into the isolated Cargo cache.

Pinned dependencies are ESP-IDF 5.5.1, Espressif Rust 1.97.0.0, Espressif LLVM
20.1.1, Xtensa GCC 14.2.0, and LVGL 9.2.2. The firmware runtime is built as a Rust
`xtensa-esp32s3-espidf` static library with `std` and aborting Rust panics. The
application itself goes from verified uVM instructions to LLVM IR to an Xtensa
object. ESP-IDF links that object with the runtime and native platform code.
Application code is not translated to C and AOT does not dispatch bytecode.

For a display-free interpreter build:

```sh
node tools/silicts.mjs build examples/headless/main.ts --target uvm-esp32s3-reference -o out/headless.uvm
node tools/silicts.mjs firmware out/headless.uvm --mode vm -o out/headless-firmware
```

The output directory must be empty or already owned by a previous SilicTS firmware
build. It contains:

| File | Purpose |
| --- | --- |
| `firmware.elf` | Linked Xtensa executable and symbols |
| `firmware.bin` | ESP32-S3 application image |
| `firmware-merged.bin` | Bootloader, partition table, application, and external resources at their flash offsets |
| `firmware.json` | Package hash, mode, image sizes, libraries, and flash manifest |
| `assets.bin` | External resource partition payload, when present |
| `application.ll` / `application.o` | LLVM IR and native application object in AOT mode |
| `project/` / `build/` | Generated ESP-IDF project and build diagnostics |

The merged image starts at flash offset `0x0`. Use the selected board's normal
ESP-IDF/esptool process when hardware is ready. Applications using networking
select the `network-4m` layout: a 4 MiB factory application partition and a
3.9375 MiB resource partition starting at `0x410000`. Other applications retain
`reference-3m`: 3 MiB for the application and 4.9375 MiB for resources starting at
`0x310000`. Both fit the reference 8 MiB flash and leave NVS at its existing address.
The manifest records `flashLayout`; the uploader checks the matching partition
table, application limit, and resource offsets. Older manifests remain compatible
with the original layout. IDF rejects oversized applications and the packer rejects
oversized resources. Neither layout provides an OTA partition.

The Windows cross-build validation on 2026-11-28 produced these application image
sizes (bootloader/partition data and ELF debug symbols are separate):

| Application | Execution | Application bytes | External asset bytes |
| --- | --- | ---: | ---: |
| Counter | LLVM AOT | 1,725,664 | 0 |
| Headless GPIO | Interpreter | 1,723,328 | 0 |
| TFT_eSPI + Arduino | LLVM AOT | 1,825,072 | 0 |
| Combined GPIO/UART/LVGL/image | LLVM AOT | 1,729,872 | 2,304 |

These are artifact sizes, not hardware performance measurements. This initial
host includes the shared renderer code/fonts even for display-free packages;
headless execution does not allocate a display or image cache.

Verify linked artifacts without connecting a device:

```sh
node tools/verify-firmware.mjs out/reference-firmware --output out/firmware-verification.json
```

The verifier checks the Xtensa ELF header, native AOT symbols (absent in VM mode),
actual LVGL/GPIO implementations, imported TFT_eSPI methods where applicable,
ESP image checksum/hash, package identity, and merged flash offsets. External
resource payloads are checked against the compiled package CRCs. The report
explicitly records that physical execution has not been tested.

## Upload an existing build

After building, select the generated firmware directory and the connected board's port:

```powershell
npm.cmd run upload:binary -- --directory out/firmware-device --port COM45
```

`--directory` accepts relative or absolute paths; `--dir` is an alias. Quote paths
that contain spaces:

```powershell
npm.cmd run upload:binary -- --directory "E:\Software projects\Other projects\SilicTS\out\firmware-device" --port COM45
```

The positional form, `npm.cmd run upload:binary -- out/counter-firmware --port COM45`,
also works. Omitting the directory uses `out/firmware-device`. Select the whole
generated build directory, including `firmware.json`, the ELF, package, native
metadata, bootloader, partition table and optional assets; a folder containing
only a copied `firmware.bin` is insufficient for validation. Add
`--dry-run` to validate artifacts and print the planned command without opening
a serial port. `--baud 115200` selects a slower upload if the default 460800 baud
is unreliable. Linux serial paths such as `/dev/ttyACM0` are also accepted.

`npm.cmd run upload:firmware` is the project shortcut configured in `package.json`
for `out/firmware-device` on COM45. Use `upload:binary` to select another directory
or port without duplicating the shortcut's options.

Upload validates the linked firmware and each flash segment, checks that the
selected device is an ESP32-S3 with at least 8 MiB flash, and writes the bootloader,
partition table, application and optional external assets at their declared
offsets. It preserves unlisted regions such as NVS rather than writing the padded
merged image or erasing the entire flash. Esptool verifies each write and resets
the board afterward. Close other serial monitors first. The upload command does
not rebuild the project; ordinary builds still never flash a device.

## Physical wiring and interaction

| Function | Reference pins/configuration |
| --- | --- |
| ST7789 | SPI2, SCK12, MOSI11, CS10, DC9, RESET8; 320 x 240 landscape |
| LED output | GPIO7 |
| Button input | GPIO6, with application-selected pull |
| UART1 | TX17 / RX18, default example 115200 baud, 8N1 |
| USB console | ESP32-S3 USB Serial/JTAG on GPIO19/20 |

The reference reserves boot strapping pins and octal PSRAM pins as declared in
`hardware/boards/uvm-esp32s3-reference.ts`. USB console traffic is independent of
application UART0/1/2. UART callbacks receive real RX bytes, and writes enter a
bounded 64 KiB shared TX queue before draining into the physical transmitter.
The runtime commits writes only after the callback and its reactive bindings
complete successfully. GPIO reads and writes use ESP-IDF immediately.

The ST7789 adapter uses ESP-IDF SPI DMA and synchronous LVGL flush consumption.
LVGL draws RGB565 strips of at most 32 rows; there is no full-screen framebuffer
allocation. Displays using another controller or I2C must provide another
physical adapter; the current firmware build rejects them. General application
SPI transfers and I2C read/write/writeRead use separate ESP-IDF adapters with
bounded synchronous transactions. Bus creation remains static; source helpers
can receive opaque bus handles. NACK/timeouts return a recoverable result;
invalid capabilities and resource failures remain fatal. See the
[bus libraries guide](bus-libraries-guide.md) for limits and the TMP102 example.
Physical touch-controller drivers remain unsupported. Firmware compilation
checks linking and configuration; it does not establish physical bus behavior.

Connect a terminal to the board's USB Serial/JTAG console. Application logs use
`console.log` and `console.error` labels. Supported commands are:

```text
snapshot
click 5
touch 100 160
reset
dispose
reboot
```

`click` uses the widget ID shown by `snapshot`; `touch` performs hit testing at a
logical display coordinate. This gives a test input path before a physical touch
controller is chosen. `reset` remounts the application. An uncaught application
throw or fatal VM trap prints its error and releases native objects, pins, UARTs,
and the display; the console stays available for reset. Explicit application
exceptions retain normal implemented `catch`/`finally` semantics. A fatal Rust or
ESP-IDF system failure follows the platform's panic/reset behavior.

The combined example echoes application UART1 bytes, toggles its LED on each RX
event, displays an image and counter, and includes a panic demonstration button.
Use the USB console to click or hit-test the button and then reset the app.

## Resources and native libraries

`build --assets embedded` keeps resource bytes inside the package in mapped
program flash. `build --assets external` writes generated RGBA sidecars, which
the firmware packer places in the separate `uvm_assets` flash partition. In both
cases the runtime loads one verified asset on demand, checks its length/checksum,
and the LVGL renderer maintains a bounded 1 MiB pixel cache. It does not preload
all resource pixels into RAM. Compiler input PNG paths are never read on-device.

The firmware initializes LVGL from the runtime snapshot's asset metadata.
`Expected metadata-only asset index` in older firmware indicates that the host
passed the metadata array in the wrong format; that error occurs before any
flash asset read. Rebuild and upload the corrected firmware. Missing or corrupted
flash resources instead fail during the bounded asset read or checksum check.

The verified TFT_eSPI integration uses Arduino-ESP32 3.3.0 and TFT_eSPI 2.5.43:

```sh
node tools/silicts.mjs add arduino TFT_eSPI
node tools/silicts.mjs build examples/tft-espi/main.ts --target uvm-esp32s3-reference -o out/tft.uvm
node tools/silicts.mjs firmware out/tft.uvm --setup -o out/tft-firmware
```

Arduino is included only when an imported native library requires it. The
generated C++ wrappers call the real library, and the build links its actual
source. The TFT recipe selects Arduino's SPI implementation and reference pin
definitions, owns a display object, and closes its SPI controller/pins during
cleanup. An application cannot assign those pins to another resource or combine
TFT_eSPI with an LVGL display using the same display hardware.

## Execution and watchdog control

Firmware has no default total instruction cap. ESP-IDF's automatic task watchdog
remains enabled with the reference profile's default timeout. Execute
`watchdog.start({ timeoutMs })` from `@silicts/system` to take over monitoring with an
explicitly fed application subscription. `feed()` reports progress; `stop()`,
reset, disposal, and normal runtime panic cleanup restore automatic idle-task
monitoring. Hardware watchdog expiry invokes ESP-IDF panic independently of the
VM, so application `finally` cleanup is not guaranteed on timeout.

`scheduler.yield()` drains bounded pending UART output, polls bounded USB console
input, and blocks for one FreeRTOS tick without feeding the application watchdog.
Reset/dispose/reboot received during a yield cancel execution at a VM boundary;
application callbacks and display/binding updates still complete serially. A
non-yielding loop can prevent USB command processing until completion or a
watchdog timeout. Boot/interrupt watchdog configuration remains separate.

```sh
node tools/silicts.mjs build examples/system/main.ts --target uvm-esp32s3-reference -o out/system.uvm
node tools/silicts.mjs firmware out/system.uvm -o out/system-device
```

These commands build firmware and do not flash a device. SilicTS owns the shared
task-watchdog timeout/panic policy; native libraries may keep their own
subscriptions but must coordinate policy changes with the platform. See the
[system guide](system-guide.md) for timeout bounds and desktop behavior.

Other libraries can use the native binding generator and explicit recipes.
Supported signatures, dependencies, platform adapters, and cleanup still need to
match each library. Installing a library does not imply that every API or
board-specific dependency is supported.

## Async application work and time

The firmware polls timer callbacks and ready Promise continuations between its
UART/USB service passes. Async functions and `await` run in the same portable
execution services as the simulator, with real LLVM continuation blocks in AOT
mode. Callback segments remain serialized; an `await` releases execution for
other events, while a tight synchronous loop can still delay them. Reset,
disposal, and panic cancel pending application work.

`Date.now()` reads ESP-IDF's calendar clock through `gettimeofday()`; firmware
does not automatically synchronize that clock. `timer.getMicroseconds()` from
`@silicts/system` reads `esp_timer_get_time()` for monotonic elapsed time since boot.
Neither API feeds the watchdog. Build `examples/timers/main.ts` to exercise
async functions, timeout/interval cancellation, clocks, and async finalizers;
see the [async guide](async-guide.md) for commands and implemented API limits.

## Wi-Fi startup and RAM

Network-enabled firmware applies [additional reference defaults](../platforms/esp32s3/sdkconfig.network.defaults): ordinary allocations larger than 256 bytes prefer PSRAM, 128 KiB of internal memory is reserved for allocations that require it, and eligible Wi-Fi/lwIP allocations prefer PSRAM. The base reference profile still requires 8 MiB octal PSRAM; this change does not add support for a board without PSRAM. Non-network builds retain the base defaults.

Task stacks and Wi-Fi/DMA allocations still need internal SRAM. The reserve is a shared pool that these allocations consume, not a promise of 128 KiB remaining free. See [ESP-IDF external RAM allocation](https://docs.espressif.com/projects/esp-idf/en/v5.5/esp32s3/api-guides/external-ram.html). The application stack remains 64 KiB; the network backend starts one worker and adds workers only when blocked I/O needs concurrency.

`wifi:create wifi task: failed to create task` followed by `WiFi initialization: ESP_ERR_NO_MEM` means Wi-Fi could not allocate its startup resources. Older networking builds preferred internal SRAM for decoded program metadata and allocated all four network worker stacks before Wi-Fi startup. Even AOT packages retain verification/runtime metadata; application instructions still execute as native code.

Rebuild the firmware after updating SilicTS, then upload the generated directory using the existing upload command. Generated ESP-IDF configuration is recreated during the build, so no manual cache deletion is required. Network startup diagnostics report internal free memory, the largest available block, PSRAM, and worker-stack usage. If startup still fails, capture those lines and the complete boot log, including PSRAM detection, to distinguish total memory pressure from fragmentation or a different board configuration. Building alone does not verify radio operation on the device.

## Idle-task watchdog after server startup

If the console has already printed a station IP and dashboard URL, Wi-Fi and HTTP startup succeeded. A later watchdog report naming `IDLE0` and `CPU 0: main` indicates that the main task kept CPU 0 busy long enough to starve its idle task. The IP address is not the cause. Preserve the complete backtrace and decode it against the matching `firmware.elf` before changing watchdog settings.

An observed dashboard backtrace identified repeated async-memory accounting during SSR. Accounting now sums each registered live async value directly, preserving alias/cycle handling and allocation limits without allocating a graph walk on each check. SSR props also avoid re-parsing internally serialized JSON through the source-level request parser. Async job boundaries periodically allow FreeRTOS idle work; see [async scheduling](async-guide.md). This does not feed an application watchdog, disable ESP-IDF's automatic watchdog, or preempt a synchronous user loop.

## Slow HTTP responses and connection reuse

The ESP HTTP adapter wakes the HTTP server after releasing an asynchronous request. ESP-IDF 5.5.1 excludes that request's socket from its wait while application work owns it; completing the request alone does not wake the wait. Without the wakeup, a browser's next request on the same connection can stall until unrelated activity arrives. The wakeup carries no request pointer, retries a full control queue from worker polling, and is cleared when the server stops.

Accepted HTTP sockets also request `TCP_NODELAY` so small header and chunk writes do not wait for Nagle buffering. This is best effort: failure to set the option leaves socket ownership and connection handling unchanged. The Wi-Fi dashboard explicitly selects station `powerSave: 'none'` to favor response time; other station applications retain the SDK's `'minimum'` default. See the [networking guide](networking-guide.md) for the power tradeoff.

The dashboard renders its initial page on the device, then uses bounded browser API requests to update state. This avoids repeating SSR and reloading assets for each LED action. Compare the initial page, `/api/status`, and repeated requests on one connection when investigating latency; keep simulator timings separate from measurements on the board. Runtime property/string reads avoid unnecessary allocation-budget scans and temporary copies while preserving the existing limits.
