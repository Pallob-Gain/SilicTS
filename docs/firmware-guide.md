# ESP32-S3 firmware

SilicTS can build an ESP-IDF firmware image containing the portable Rust runtime,
an LLVM-compiled application, optional LVGL rendering, and physical GPIO/UART/display
drivers. The interpreter remains available with `--mode vm`. Both paths consume
the same verified `.uvm` package and use the same runtime operation semantics.

GUI and networking are selected independently from the compiled package. Headless
firmware omits LVGL, its fonts and the physical display/touch adapters. Firmware
without linked network operations omits the SilicTS network adapter and its direct
Wi-Fi dependencies. Within networking, the ESP-IDF HTTP server is linked only for
HTTP server operations, WebSocket upgrades or an HTTPS listener: Wi-Fi, TCP, UDP
and TLS clients (including the TypeScript HTTP and WebSocket clients) omit it. The
build log and `firmware.json` (`features`, `networkSelection`) report the selected
groups. See [firmware feature selection](firmware-features.md) for the exact scope,
native-library exceptions and remaining shared peripheral/networking dependencies.

The `uvm-esp32s3-reference` profile is based on an
ESP32-S3-WROOM-1-N8R8 module with 8 MiB flash and 8 MiB octal PSRAM. It is example
wiring, not a claim that a particular commercial board uses these pins. Firmware
builds have been cross-compiled and linked on Windows; physical operation and
performance require the chosen board and display. The build command never flashes
a device or selects a serial port.

The `hosyond-esp32s3-2.8cap` profile supports the supplied ES3C28P wiring with
16 MiB flash, 8 MiB octal PSRAM, an ILI9341V panel, and FT6336G touch input.
See the [Hosyond display example](../examples/display/README.md) for its
wiring and current driver limits. Firmware takes its board from the compiled
package; an explicit firmware `--target` must match that package.

## Build

Install ordinary project dependencies first (`npm install`; Rust stable, Git,
Python 3.10+, and the Windows C++ build tools must be available). Then:

```sh
node tools/silicts.mjs build examples/firmware/src/main.tsx --target uvm-esp32s3-reference --assets external -o out/reference.uvm
node tools/silicts.mjs firmware out/reference.uvm -o out/reference-firmware --setup
```

### Board memory and build size report

Board files describe physical memory at the root, for example:

```json
"memory": {
  "flash": { "sizeMiB": 16 },
  "psram": { "sizeMiB": 2, "interface": "quad" }
}
```

The compiler freezes these declarations into the package. The firmware builder
selects quad or octal PSRAM at 80 MHz with ESP-IDF capacity auto-detection.
When an explicit `memory` block contains only flash, the builder selects
[internal RAM](chip-cores.md#board-selection-and-memory) and checks the linked
memory layout and required drivers. The `ramPlan` entry in `firmware.json`
records the ceilings and known allocation sizes. Test dynamic workloads on
the device to measure actual peak usage. Rebuild older output directories
before uploading if their manifests predate the RAM plan.

Legacy descriptions without this section keep their existing octal defaults,
see the [board memory guide](board-and-driver-guide.md#describe-physical-memory)
for compatibility and supported capacities. Recompile the package when changing
hardware declarations.

After a successful firmware build, the terminal summary and `firmware.json`
(`sizeReport`) show:

- **Firmware flash:** actual application `.bin` bytes and percentage of its
  application partition.
- **External assets:** compiled asset bytes and percentage of the asset partition.
- **Build flash payload:** bytes in the flash segments produced by this build,
  compared with declared physical flash. ELF debug information, sparse merged-image
  gaps and unused reserved partitions are excluded. Existing device filesystem
  and NVS contents are not measured.
- **Static internal RAM:** linked code/data occupying internal RAM, compared with
  usable linker regions reported by ESP-IDF. Shared instruction/data RAM aliases
  are counted once; this is not a percentage of free heap or of nominal chip SRAM.
- **PSRAM:** declared capacity and interface. Heap use, task-stack use and peak
  runtime consumption are not known from the build and are not reported as zero.

The report runs on the development computer and adds no MCU profiling code,
runtime work or firmware logging. Application memory-fit and peak-use checks still
require execution on the selected hardware.

### Fixed AOT configuration validation

The default AOT firmware build validates static board and driver configuration on
the development computer. The firmware builder checks selected native sources,
console settings and native-library resource claims. Its Rust AOT tool fully
validates one bounded, owned package snapshot with the normal loader before
emitting native code. From that same snapshot, rather than reopening the source
after validation, it derives the stripped fixed image `application.fixed`: the
package without bytecode, exception records, packed field descriptors or the
UVM40 verification tables. Native
code and static Rust tables replace them. The firmware links only this
image; `application.uvm` stays in the output directory for tools and is not
flashed. See the [image layout](spec/aot-abi-v5.md#fixed-execution-descriptor-version-4).

Generated registration uses an unsafe loader restricted to this immutable image
and its matching registries/native program. It asserts at compile time that the
linked file has the length and header (including the source package CRC32) of
the image derived with it, so a stale image fails the build; the builder also
parses the image once with the fixed loader before publishing it. The MCU runs
no checksum pass over it: the image is part of the application image, which the
ESP-IDF bootloader verifies against its appended SHA-256 on every boot. The builder rejects
`CONFIG_BOOTLOADER_SKIP_VALIDATE_ALWAYS`, `_ON_POWER_ON` and `_IN_DEEP_SLEEP`
for AOT firmware and checks that the image has its hash appended. That hash
guards against accidental corruption; it is not authentication and cannot
establish trust for arbitrary input. The builder selects the internal AOT tool's
`--fixed-firmware` registration mode automatically; no extra firmware option is
needed.

The repeated general board/hardware validators,
bytecode verification and package checksums can then be omitted from the linked
MCU image. Bounded image parsing, native ABI/program identity, length/CRC checks
of external assets, fonts and resources in the separately flashed asset partition,
and live operation safety remain active. Runtime bounds/allocation limits,
cancellation/watchdog checkpoints and cleanup are unchanged. Selected driver
calls are unchanged. `tools/verify-firmware.mjs` re-derives the image from
`application.uvm`, compares it with the copy linked into `firmware.bin` and
checks the registration's image assertion.

The fixed registration now borrows its native call tables from flash.
For UVM40 images containing only primitive, string and well-known symbol
constants, Rust builds the entire value table at compile time. The device
skips that constant prefix in one seek. Descriptors that require an owner
still use bounded decoding. The generated value table costs flash in
exchange for avoiding a startup allocation and parse. Application binaries
still include the host-verifiable stripped image.

The builder independently omits generic object creation, reads, writes,
accessor probes, conversions and bitwise dispatch when their selectors are
absent from the verified package. Direct typed operations and generator
result construction have their own entry points. VM builds retain the full
dispatcher.

Fixed AOT native code is fast-only. Firmware always runs with an unlimited
instruction budget, so each exported native function is its unlimited-budget
body: no `uvm_aot_fast_enabled` dispatch and no `uvm_aot_tick` call per
instruction. Instead it stores the exact PC before each effectful helper in a
plain position record (whose function the runtime sets on entry and keeps
current across calls), counts completed instructions natively and charges them
at compiler-placed checkpoints (every loop, at most 256 instructions apart),
returns and exits, where thread failure, cancellation and an expired
application watchdog are also observed. Diagnostics, `await`/yield
continuations and instruction totals match the interpreter. A per-instruction
strict copy of a function is linked only where its fast body can continue in
it: a failed parameter guard, or a failed register guard when a suspended
async or generator frame resumes (both before any charge); a failed native
result guard after a completed property or buffer read; or a pure call at the
depth limit. The registration declares `CompiledProgram::fast_only()`, and the
runtime rejects
mounting it with a nonzero instruction budget, for the owner and its threads;
use the simulator, `--mode vm` firmware or a desktop AOT build for explicit
budgets. `firmware.json` records `"nativeDispatch": "fast-only"`, and
`tools/verify-firmware.mjs` checks that neither `application.ll` nor the ELF
references `uvm_aot_fast_enabled`, that no exported function calls
`uvm_aot_tick`, and that the registration declares fast-only code. See
[AOT ABI v8](spec/aot-abi-v8.md#unlimited-budget-execution-stored-positions-and-deferred-charges).

The simulator and VM firmware validate packages on load. The public tools
require [UVM40](spec/package-v40.md) for simulation and both firmware modes.
Recompile older packages from source before running or flashing them.
Rebuild firmware when changing its package, board or native drivers;
the fixed loader is not an API for loading a new package at runtime. See the
[validation contract](spec/package-v26.md#fixed-aot-firmware-validation-boundary).

### Console destination

Console routing is selected when **building firmware**, not when compiling the
portable `.uvm` package or uploading it:

```powershell
node tools/silicts.mjs firmware out/reference.uvm -o out/reference-firmware --console usb
```

| Firmware option | Application console |
| --- | --- |
| `--console uart` (default) | UART0, TX GPIO43 / RX GPIO44, 115200 baud, 8N1 |
| `--console usb` | Native USB Serial/JTAG CDC/ACM port |
| `--console none` | No application console output or command input |

Both current boards declare these UART settings. UART mode requires a compatible
3.3 V USB-to-UART adapter or an onboard UART bridge, with a common ground.
`console.log`, `console.error`, firmware logs, and console commands use the
selected interface. UART0 and its pins are reserved while the UART console is
selected; conflicting application or native-library resources fail the firmware
build. USB here means the ESP32-S3 hardware Serial/JTAG interface, not TinyUSB.

Older firmware always used USB: select `--console usb` to retain that behavior.
Changing this setting requires rebuilding and uploading the complete firmware
directory. `firmware.json` records the board, flash capacity, and selected console;
verification compares them with the resolved ESP-IDF build configuration.
The upload COM port and upload `--baud` are independent of console routing and
UART console speed. Early ROM output and ROM flashing behavior are separate from
the application console, including when `--console none` is selected.

### Test mode

Production firmware (built without `--test-mode`, `--profile` or
`UVM_TOUCH_PROFILE=1`) reads no console input at all: its console carries log output only. It links no console
reader, command parser or console input interrupt hook, and gives the console
driver only the minimum receive buffer; bytes sent to it are discarded. UART
bytes, touch and widget input reach the runtime directly, without passing
through text commands. Reset the board, or power it off and on, to restart the
application.

`--profile` and `UVM_TOUCH_PROFILE=1` builds read console commands for their
diagnostics: `profile`, `profile reset`, `reset`, `dispose` and `reboot`, and
the `--profile` benchmark commands.

`--test-mode` adds console commands so a person or an automated agent can
drive the running board: `snapshot`, `click ID`, `change ID VALUE`,
`input ID true|false|NUMBER|text TEXT|hex UTF8HEX`, `touch X Y` and
`serial PORT HEX`. Replies are CRC-checked binary frames ([host protocol v1](spec/host-protocol-v1.md)),
written straight to the console driver between ordinary log lines; no JSON is
encoded on the device. `tools/protocol.mjs` decodes them. Test-mode builds also
accept `reset`, `dispose`, `reboot`, `profile` and `profile reset`. It needs a
console, so it cannot be combined with `--console none`, and `firmware.json`
records `testMode` and `consoleInput`. Leave it off for normal builds: without
it, the firmware contains no command parser for injected input and no snapshot
encoder. Neither build
contains simulated peripheral inputs (injected GPIO, ADC or PCNT values,
encoder edges, simulated generators, loopback wires): they belong to the
runtime's `simulation` feature, which only desktop hosts enable.
`verify-firmware` checks both, and that production firmware links no console
reader. There is no separate release switch: firmware is always an optimized
build, and these exclusions apply to every build without `--test-mode` (and,
for console input, without `--profile` or `UVM_TOUCH_PROFILE=1`).

```powershell
node tools/silicts.mjs firmware out/widgets.uvm -o out/widgets-test --test-mode
```

### Firmware performance profiles

See the [ES3C28P comparison](plans/es3c28p-typed-checks.md) for measured CPU, internal heap and flash costs. The speed profile uses the same UVM40 package as the default build.

Use `--performance-profile speed` to build the ESP32-S3 with a larger instruction
cache and faster code generation for the Rust firmware and ESP-IDF heap.
The default stays `baseline` while board testing establishes the RAM headroom
needed for a safe automatic choice.

| Firmware setting | `baseline` | `speed` |
| --- | --- | --- |
| Instruction cache | 16 KiB | 32 KiB |
| Data cache | 32 KiB | 32 KiB |
| ESP-IDF heap component | `-Os` | `-O2` |
| Rust firmware and its standard library | `opt-level = "s"` | `opt-level = 2` |
| Closed scalar records in AOT builds | Release every block | Cache two sizes within 256 bytes per owner |
| Dense numeric lists in AOT builds | Release every backing buffer | Cache two sizes within 256 bytes per owner |

Both profiles can put eight adjacent scalar records in a single allocation
from the system heap. The baseline builder selects `scalar-pages` only
when the generated code calls the grouped store. Baseline builds release
the allocation when the last identity on that page dies.

Records never move, so a page can keep empty slots when only some of its
records die. New pages stop while empty slots take more than 1 KiB and more
than an eighth of the bytes of live records. The slots that could still
become empty may reach the larger of 8 KiB and the bytes of live records.
After a sparse prune the pages can therefore retain at most the storage
that the records already used at their peak. Records without a page get
their own allocation. The logical quota never includes empty slots.

The speed profile selects `reuse-scalar-block` with packed records and
`reuse-list-block` with dense numeric lists. Each cache can retain up to two
released sizes within its own 256-byte backing limit on ESP32-S3. That
limit includes the scalar reference counters. Cache handles, descriptors
and allocator metadata are additional. Builds with scalar pages also
cache two scalar layouts to avoid rebuilding descriptors in alternating
constructors.

AOT builds on either profile that parse JSON select `reuse-json-block`. The
owner keeps the header and slots of one released JSON record for the next
one. The slots never exceed 512 bytes, or 256 bytes if the application only
uses untyped parsing. No text or value is retained.

Record bodies, dense numeric lists and numeric table rows ask the heap for
four-byte alignment, even when they hold 64-bit fields. ESP-IDF serves this
from `malloc` and can grow a list or table with `realloc`. An eight-byte
request would use the slower aligned allocator and copy on every growth.
Generated 64-bit loads and stores of these blocks declare the same
alignment.

A live alias prevents reuse. Reused fields and list elements are initialized
before access. A list with known length uses an exact capacity. Only an
empty list with no live siblings can borrow spare capacity for later pushes.
The logical quota returns on the last release in either profile.

```powershell
node tools/silicts.mjs firmware out/widgets.uvm -o out/widgets-speed --performance-profile speed
node tools/silicts.mjs firmware out/widgets.uvm -o out/widgets-speed-16k --performance-profile speed --icache 16k
```

`--icache 16k` or `--icache 32k` overrides only the instruction cache. On the
ESP32-S3, selecting 32 KiB reserves an additional 16 KiB of internal memory.
If the application has little free internal RAM, use `--icache 16k` to keep
the other speed settings. Check real heap use with the intended drivers and
workload. Static RAM figures alone cannot establish peak free memory.

AOT applications that await link the ready await path and the native
checkpoint as one group of functions. The builder puts it into internal RAM,
so a cold await no longer reads these lines from flash. On the ES3C28P the
first ready `await` then takes 18 us instead of 49 us. The group takes up to
4 KiB from the internal heap. It stays in flash when it is larger, when the
application uses networking or threads, or when the free internal RAM after
static data is smaller than the configured internal pool, the 64 KiB owner
stack and 32 KiB for drivers together. The builder then links a second time
and prints the reason. It does the same when the linker reports that the image
does not fit in internal RAM.

`--async-hot-path flash` keeps the group in flash. `--async-hot-path iram`
requires internal RAM and fails if the group does not fit. `firmware.json`
records the placement, size and a code fingerprint in `asyncHotPath`, and
`verify-firmware` measures them again. It also measures the static internal RAM
from the linker map and compares it with `firmware.json`. The map must have the
same internal RAM sections, addresses and sizes as `firmware.elf`.

```powershell
node tools/silicts.mjs firmware out/app.uvm -o out/app-flash --performance-profile speed --async-hot-path flash
```

`--hardware-loops on` lets LLVM use the Xtensa zero-overhead loop instructions
in the application object: the generated functions and the shared native code
inlined into or retained beside them. The option is off by default, needs AOT
mode and does not change ESP-IDF, LVGL or the Rust runtime. LLVM converts only
counted loops without calls, checkpoints or inner hardware loops, and keeps
every other loop as a branch. ESP-IDF saves the loop registers in each
interrupt frame. A voluntary task switch does not save them, which is safe
because it starts with a call.

The builder corrects three properties of the pinned LLVM in the assembly text.
Only a fall into the end of a loop starts the next pass, and a taken branch to
the end leaves the loop. LLVM can emit such a branch for a pass that should
continue. The builder then puts one `nop` between the branch target and the end.
LLVM can also leave the body of a loop outside the range between the loop
instruction and its end, and each pass then jumps out and back. The builder
moves such a body into the range, removes the jumps to the next block and
inverts a branch where that saves a jump. It follows both versions of the
function from the entry and stops the build when an instruction, a source line
or a path differs. A loop with an unsupported shape keeps its text, and the
build output counts it as skipped. LLVM also does not always align the first
loop instruction as the processor requires, so the builder puts one `nop.n`
before such a loop and drops the longer padding of LLVM.

In a function with many live values LLVM can overwrite the count of a loop, or
load the count over a value that the loop still needs. The builder looks for the
count register in the code that directly follows each loop instruction. If a
loop is not safe, or a loop or branch may be out of reach, the builder compiles
that function again with ordinary loops and prints its name. The test is strict,
so it also catches some valid loops. A function with a jump table keeps ordinary
loops too, for example an async function with many `await` expressions, because
the builder cannot follow the jump. The builder also moves the literals of the
next function out of the section of that jump table.

The number formatters keep ordinary loops. They run at most four passes, and
computing the count of a hardware loop would cost more than it saves. The
strips of a counted loop have their count without the option too. Their only
extra set-up is the possible `nop.n`, which the first pass already saves.

The builder and `verify-firmware` reject an image in which a path
from the loop start to its end contains a call or writes the loop registers,
in which no path falls into the end of a loop, in which a loop may lose its
count, or in which a loop is not recorded.
`hardwareLoops` in `firmware.json` lists the number of loops per linked
function. In the board simulator without cache misses, a loop saves two to four
cycles per pass. No measured case loses more than 0.4 percent: `map-set-64` takes
4,854 cycles instead of 4,837, all of it in the heap allocator. Compare both
images on the board before choosing the option, because the changed layout can
move other code across cache lines.

```powershell
node tools/silicts.mjs firmware out/app.uvm -o out/app-loops --hardware-loops on
```

`--flash-lists on` keeps the items of constant numeric lists in flash instead
of building them in RAM at startup. It applies to literals of four or more
machine constants whose list nothing in the program can change, except
`f64[]` ([constant lists](spec/aot-abi-v10.md#constant-lists)). The option is
off by default and needs AOT mode. It has no effect if these literals hold
fewer than 64 items together, because the code that serves them would make the
image larger. Reads from flash can miss the data cache and have not been
measured on a board, so compare both images there first. The builder prints
whether it kept any list.

```powershell
node tools/silicts.mjs firmware out/app.uvm -o out/app-lists --flash-lists on
```

Both profiles keep ESP-IDF size optimization for other components, preserve
assertions and leave PSRAM execution disabled. `--opt` independently controls
LLVM optimization for the application and `--profile` enables timing
instrumentation. These settings apply only during firmware builds. Switching
to the speed profile for the first time builds a separate Cargo cache under
`opt2` in the firmware target directory.

`firmware.json` records the resolved profile in `buildOptions.performance`.
The builder and `verify-firmware` check the profile against the resolved
ESP-IDF cache settings and the effective optimization flag for each heap
source in `build/compile_commands.json`. Keep that file with the build directory.
Rust optimization is recorded from the firmware Cargo configuration. Existing
manifests without a performance record remain verifiable.

### Core debug level, CPU clock, and USB DFU

These settings belong to the firmware build and apply to both LLVM AOT and
`--mode vm`:

```powershell
node tools/silicts.mjs firmware out/reference.uvm -o out/reference-firmware --console uart --core-debug-level info --cpu-frequency highest --usb-dfu-on-boot disable
```

| Option | Accepted values | Default |
| --- | --- | --- |
| `--core-debug-level` | `none`, `error`, `warn`, `info`, `debug`, `verbose` | `info` |
| `--cpu-frequency` | `highest`, `80`, `160`, `240` | `highest` |
| `--usb-dfu-on-boot` | `enable`, `disable` | `disable` |

The debug level selects native core/framework logging verbosity and its compiled
maximum. Bootloader logging remains at its existing INFO level. Application
`console.log` and `console.error` still use the selected
console transport; choose `--console none` to disable application console output.
CPU frequency is measured in MHz. `highest` resolves against the chip profile's
supported frequencies, currently 240 MHz for both ESP32-S3 boards. Unsupported
frequencies are rejected. This changes the configured startup CPU clock from
ESP-IDF's earlier implicit 160 MHz default; it does not change the flash or PSRAM
clock settings.

`firmware.json` records the resolved settings under `buildOptions`, including the
numeric CPU frequency and Boolean DFU selection. Verification compares these
settings with the resolved build configuration. Changing any option requires a
firmware rebuild and upload; changing an upload command's port or baud does not
apply new build settings.

With `--usb-dfu-on-boot enable`, the running firmware exposes a TinyUSB **DFU
runtime interface** on the native USB connection. The application continues
running until a host sends DFU DETACH, which requests a restart into the ESP32-S3
ROM DFU downloader. This interface carries DFU control requests and does not
provide a serial console. It does not write application flash itself, provide
OTA slots, or force every boot directly into the ROM downloader.

DFU and the native USB Serial/JTAG console share the internal USB PHY, so enabled
DFU requires `--console uart` or `--console none`; combining it with `--console
usb` is rejected. The initial implementation also rejects enabled DFU for builds
using Arduino native libraries because their USB stack/callback ownership has
not been integrated. DFU-disabled Arduino builds retain their existing behavior.

The first enabled build needs `--setup` to cache the pinned TinyUSB
`0.17.0~2` dependency; subsequent builds use the verified cache offline. The
existing COM-port upload command remains the esptool uploader. A DFU host uses the
USB DFU interface instead of a COM port, with an appropriate USB driver on
Windows. Enabling this option does not modify eFuses or the partition layout.
Build and host-test checks do not establish physical USB enumeration or the
hardware transition into ROM DFU; those remain to be tested on a board.

### Toolchain cache and generated files

New Windows checkouts use the [shared development tools](shared-toolchain.md)
under `%LOCALAPPDATA%\SilicTS`. An existing `.cache/esp/` and `.cache/llvm/esp/`
installation stays available for offline import and rollback. Inspect it with
`node tools/manage-esp.mjs inventory`. Setup leaves the system PATH alone.
`firmware --setup` permits setup during a build. Builds without `--setup`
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
node tools/silicts.mjs build examples/headless/src/main.ts --target uvm-esp32s3-reference -o out/headless.uvm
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
`0x310000`. Both fit within the first 8 MiB and leave NVS at its existing address.
The Hosyond profile configures 16 MiB flash; these layouts leave its upper 8 MiB unused.
The manifest records `flashLayout`; the uploader checks the matching partition
table, application limit, and resource offsets. IDF rejects oversized applications and the packer rejects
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
ESP image checksum/hash, package identity, and merged flash offsets. Firmware whose
`networkSelection` omits the HTTP server must link no `httpd_*` symbol. External
resource payloads are checked against the compiled package CRCs. The report
explicitly records that physical execution has not been tested.

For a fixed AOT image, the report's `aotHelpers` table lists native support
functions by symbol. Each row shows the number of direct call sites in
`application.ll` and whether the ELF defines the symbol. For example, check
`uvm_aot_prepare_call` and `uvm_aot_value_op` to locate remaining managed
work. LLVM may remove or inline calls. A linked function can also have
callers outside the application IR. These counts cannot tell how many times
a loop executed or how much time it spent in a helper. Application functions
and their scalar kernels and adapters are excluded. This inspection runs
only on the build computer.

### Rust panic diagnostics

Firmware uses Rust's `backtrace-trace-only` standard-library configuration.
It keeps panic messages and raw stack addresses while leaving symbol-name lookup
to the development computer. The builder preserves the normal `backtrace` and
`panic-unwind` standard-library features alongside it; the selected firmware panic
runtime still aborts. This does not change application `throw`/`catch`/`finally`,
runtime error logs, ESP-IDF watchdogs, or desktop simulator diagnostics.

Keep the exact `firmware.elf` with each deployed image. With the pinned Windows
toolchain, decode a reported address as follows (replace the example address and
firmware directory with the matching ones):

```powershell
$tools = node tools/setup-esp.mjs | ConvertFrom-Json
& ($tools.gcc -replace 'gcc.exe$', 'addr2line.exe') `
  -pfiaC -e out/widgets-device/firmware.elf 0x42001234
```

The ELF is not the image uploaded to flash and may be much larger because it
retains debugging information. Measure `firmware.bin` for application flash
usage. See the [size audit](firmware-size-audit.md#implemented-follow-up-smaller-rust-diagnostics)
for controlled savings and validation limits.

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
selected device is an ESP32-S3 with the profile's required flash capacity
(8 MiB reference, 16 MiB Hosyond), and writes the bootloader,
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
| Console | UART0 TX43/RX44 by default; `--console usb` uses native USB GPIO19/20 |

The reference reserves boot strapping pins and octal PSRAM pins as declared in
`hardware/boards/uvm-esp32s3-reference.json`. USB console traffic is independent of
application UART0/1/2 when USB is selected. UART console mode reserves UART0 instead.
UART callbacks receive real RX bytes, and writes enter a
bounded 64 KiB shared TX queue before draining into the physical transmitter.
The runtime commits writes only after the callback and its reactive bindings
complete successfully. GPIO reads and writes use ESP-IDF immediately.

The ST7789 and ILI9341 adapters use ESP-IDF SPI DMA. LVGL draws RGB565 strips
of at most 32 rows on the execution owner, which copies each strip unchanged
into a frame-sized PSRAM staging buffer (150 KiB at 320×240) and queues it. A
native `silicts-display` task byte-swaps each strip into the 32-row internal DMA
buffer and waits for its transfer, so the application keeps running while the
panel is written. The swap exists because LVGL stores each 16-bit pixel low
byte first, as the ESP32-S3 does, while these panels read the high byte first:
pure red `0xF800` is `00 F8` in memory and must be sent as `F8 00`. It applies
to the finished strip, after text, shapes and images are blended, so it cannot
move into compiled images. The owner renders the next frame only after the
previous one has been sent; LVGL keeps collecting the changed areas meanwhile,
and the display task wakes the owner when it finishes. If one frame's strips
would overflow the staging buffer, the owner waits for the task to catch up.
After a failed transfer the task sends nothing more until the display is
closed, and the next flush returns the error. LVGL itself keeps no full-screen
framebuffer. While `requestAnimationFrame` callbacks wait, the owner
starts a frame when the display task is idle and at least 16,667 µs have passed
since the last one, runs the callbacks, then renders; its idle wait shortens to
the time left until that frame. Displays using another controller or I2C must provide another
physical adapter; the current firmware build rejects them. General application
SPI transfers and I2C read/write/writeRead use separate ESP-IDF adapters with
bounded synchronous transactions. Bus creation remains static; source helpers
can receive opaque bus handles. NACK/timeouts return a recoverable result;
invalid capabilities and resource failures remain fatal. See the
[bus libraries guide](bus-libraries-guide.md) for limits and the TMP102 example.
Display and touch drivers are declared independently: `createTouch({})` selects
the board's touch controller, then `createDisplay({ width, height, rotation, touch })`
attaches it to the display. Pass the display to `render(App, { display })`.
Optional rotation is 0/90/180/270 clockwise degrees; dimensions are the final
logical viewport, and touch coordinates follow its orientation. Hosyond selects its onboard
FT6336G; the reference board produces an inactive touch handle because it has no
default touch controller. Omitting the display's `touch` or selecting `driver: 'none'` leaves
physical touch disabled in newly compiled packages. An explicit FT6336G declaration
can use an application I2C bus. The physical adapter supports first-contact clicks
at 240×320 or 320×240; other controllers, gestures, and multi-touch are not implemented.
See [display and touch setup](display-touch-guide.md) for wiring and older-package
compatibility. Firmware compilation checks linking and configuration; it does not
establish physical bus behavior.

Connect a terminal to the console selected during the firmware build. Application logs use
`console.log` and `console.error` labels. Firmware built with `--test-mode` accepts
commands such as these (production firmware reads no console input):

```text
snapshot
click 5
touch 100 160
reset
dispose
reboot
```

`click` uses the widget ID shown by `snapshot`; `touch` performs hit testing at a
logical display coordinate, providing a console input path independently of physical
touch. `reset` remounts the application. An uncaught application
throw or fatal VM trap prints its error and releases native objects, pins, UARTs,
and the display. Test and profiling builds keep the console available for
`reset`; production firmware restarts with a board reset. Explicit application
exceptions retain normal implemented `catch`/`finally` semantics. A fatal Rust or
ESP-IDF system failure follows the platform's panic/reset behavior.

The combined example echoes application UART1 bytes, toggles its LED on each RX
event, displays an image and counter, and includes a panic demonstration button.
To click or hit-test the button over the selected console and then reset the
app, build the firmware with `--test-mode`. Production firmware reads no
console input, so a production build restarts only through a board reset.

## Resources and native libraries

`build --assets embedded` keeps resource bytes inside the package in mapped
program flash. `build --assets external` writes generated sidecars, which
the firmware packer places in the separate `uvm_assets` flash partition. Board
targets compile images to the panel's RGB565 format (RGB565A8 when an image has
transparency), so the device never converts pixels; see
[package v36](spec/package-v36.md). In both cases the runtime loads one verified
asset on demand, checks its length/checksum, and the LVGL renderer maintains a
bounded 1 MiB pixel cache that counts stored bytes. It does not preload all
resource pixels into RAM. Compiler input PNG paths are never read on-device.

The firmware initializes LVGL from the runtime snapshot's asset metadata.
`Expected metadata-only asset index` in older firmware indicates that the host
passed the metadata array in the wrong format; that error occurs before any
flash asset read. Rebuild and upload the corrected firmware. Missing or corrupted
flash resources instead fail during the bounded asset read or checksum check.

The verified TFT_eSPI integration uses Arduino-ESP32 3.3.0 and TFT_eSPI 2.5.43:

```sh
node tools/silicts.mjs add arduino TFT_eSPI
node tools/silicts.mjs build examples/tft-espi/src/main.ts --target uvm-esp32s3-reference -o out/tft.uvm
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

`scheduler.yield()` drains bounded pending UART output and blocks for one
FreeRTOS tick without feeding the application watchdog. In test and profiling
builds it also reads console commands: a reset, dispose or reboot received
during a yield cancels execution at a VM boundary. Production firmware reads no
console input. Application callbacks and display/binding updates still complete
serially. A non-yielding loop can prevent console command processing until
completion or a watchdog timeout. Boot/interrupt watchdog configuration remains
separate.

```sh
node tools/silicts.mjs build examples/system/src/main.ts --target uvm-esp32s3-reference -o out/system.uvm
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

Each turn of the execution owner serves UART input (and console commands in
test and profiling builds), touch,
peripheral events, native completions, due timers, Promise continuations and
rendering, then sleeps. It sleeps until the earliest of the next timer, LVGL's
next internal timer and the next animation frame, ending on time to the
microsecond through a one-shot `esp_timer`, or until something wakes it:
application UART receive interrupts (and console input in test and profiling
builds), GPIO edges, touch reports,
the display task, network/filesystem/audio/video completions and worker
threads. Ready work, or a bounded batch that left input queued, does not
sleep. With nothing pending the owner sleeps for up to one second, so an idle
board runs about one turn a second. Sources that cannot notify (a finished
thread join, UART output the driver could not take yet) are checked again
after 1 ms. A stream of ready work or wakeups cannot starve lower-priority
tasks: after 20 ms without sleeping across a scheduler tick, the owner blocks
for one tick so that IDLE frees deleted tasks and resets its task watchdog.
This never feeds an application watchdog. `setTimeout(callback, 0)` waits at
least 1 ms, as in Node.js.

Async functions and `await` run in the same portable
execution services as the simulator, with real LLVM continuation blocks in AOT
mode. Callback segments remain serialized; an `await` releases execution for
other events, while a tight synchronous loop can still delay them. Reset,
disposal, and panic cancel pending application work.

`Date.now()` reads ESP-IDF's calendar clock through `gettimeofday()`; firmware
does not automatically synchronize that clock. `timer.getMicroseconds()` from
`@silicts/system` reads `esp_timer_get_time()` for monotonic elapsed time since boot.
Neither API feeds the watchdog. Build `examples/timers/src/main.ts` to exercise
async functions, timeout/interval cancellation, clocks, and async finalizers;
see the [async guide](async-guide.md) for commands and implemented API limits.

## Wi-Fi startup and RAM

Network-enabled firmware applies [additional reference defaults](../platforms/esp-idf/sdkconfig.network.defaults): ordinary allocations larger than 256 bytes prefer PSRAM, 128 KiB of internal memory is reserved for allocations that require it, and eligible Wi-Fi/lwIP allocations prefer PSRAM. TCP sockets use 32 KiB receive windows and send buffers instead of ESP-IDF's 5760 bytes, which would limit a 200 ms round trip to about 28 KB/s per direction; lwIP allocates segments only while data is in flight, from PSRAM. Each open socket's 25-slot receive mailbox (window / MSS + 2) uses 100 bytes of internal RAM. Received Wi-Fi frames reach lwIP without a copy, so a segment waiting for an application read holds a Wi-Fi RX buffer; network firmware allows 64 dynamic RX buffers, from PSRAM, so one slow reader's full window cannot starve other connections. Boards without PSRAM use the [internal RAM profile](chip-cores.md#board-selection-and-memory). It keeps the socket limit, uses ESP-IDF's internal Wi-Fi and TCP buffer defaults, and allocates TLS state in internal memory. The same certificate checks apply.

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
