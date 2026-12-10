# Firmware size investigation

Investigated on 2026-11-29 against source commit `7edf50c51` and existing ESP-IDF 5.5.1 firmware artifacts.

**SilicTS can reduce firmware size further by selecting individual drivers, controls and runtime capabilities.** Whole GUI, network and filesystem groups are already optional. Several dispatchers inside those groups still reference implementations the application does not use, which keeps them in the linked firmware.

The initial audit below records retained code and the remaining implementation
sequence. The follow-up section records implemented changes and controlled
before/after measurements separately from historical artifacts.

## Implemented follow-up: peripheral driver selection

ADC, LEDC, MCPWM, PCNT, RMT and GPIO-interrupt adapters now have independent build
guards, selected from verified resource metadata and linked onboard brightness
operations. Quadrature input selects PCNT; synchronized generation selects RMT.
The Rust bridge retains small unsupported-operation stubs for omitted adapters.
The builder requests direct ESP-IDF components, and artifact verification checks
that unselected peripheral factory symbols are absent from the final ELF.
Independent native libraries retain their existing component access.

The following regression builds passed image/manifest/ELF verification on
2026-11-29 with ESP-IDF 5.5.1 and LLVM AOT:

| Program | Application bytes | Selected peripheral adapters |
| --- | ---: | --- |
| Minimal console-only reference application | 812,528 | None |
| `examples/encoder` | 845,008 | GPIO interrupt, PCNT, RMT |
| `examples/gpios` | 886,688 | ADC, GPIO interrupt, LEDC, MCPWM, PCNT, RMT |
| `examples/display` on Hosyond | 1,969,904 | LEDC; ILI9341/FT6336G GUI separately selected |

These are different programs and are not a controlled before/after comparison.
Networking and filesystem support were absent from all four. Verification data
is generated in `out/encoder-firmware-regression.json`; build logs use
`out/encoder-{empty,gpios,display,final}-build.log`. No device was flashed.

GPIO/UART/SPI/I2C remain common platform capabilities. ESP-IDF may compile
transitive dependency archives that the linker subsequently discards; the checks
prove linked-driver selection rather than zero compilation of unrelated SDK
source. Runtime operation families and diagnostics remain further size work.
The historical findings below describe the earlier, unpruned peripheral build.

## Implemented follow-up: selected GUI drivers and controls

Firmware now selects the effective panel and touch driver from verified package
metadata, including legacy onboard-touch rules. ILI9341 and ST7789 factory
references are mutually exclusive; display-only packages omit the FT6336G source
and Rust touch lifecycle. LVGL refresh/event processing remains active without
physical touch.

`Package::description_json()` now exposes the complete widget inventory and
validated control configuration without running startup. The builder selects
advanced LVGL controls and their implicit dependencies from that inventory,
including hidden tabs and optional keyboards. Matching C guards remove unused
constructors, update paths and event handlers. Basic controls and fonts remain
shared. GUI applications importing native libraries conservatively retain all
controls until recipes describe their private LVGL requirements; the manifest
records that fallback.

The following controlled comparison used the same basic View/Text/Button package
(`df4a2e862b518435a07ac351d43e34c9ebcc034777afd5dd9a7c553dcbaae074`),
Hosyond board, USB console, `info` logging, 240 MHz CPU, Rust archive, sdkconfig and
generated build directory. Only the generated control header and then the old
panel factory source were changed. External resources were zero in every case.

| Linked configuration | Application bytes | Static data + BSS/noinit |
| --- | ---: | ---: |
| All controls, old factory referencing both panels | 2,221,456 | 19,056 |
| All controls, selected ILI9341 only | 2,219,408 | 19,056 |
| Basic controls, selected ILI9341 only | 2,159,808 | 18,968 |

This removes **59,600 bytes** through advanced-control selection and **2,048 bytes**
through the extra-panel factory: **61,648 bytes (2.78%)** together for this app.
Both configurations retain the selected FT6336G. These figures do not estimate
touch-driver removal or font subsetting, and are not a performance benchmark.

`firmware.json` records `features.displayDriver`, `features.touchDriver` and
`guiWidgets`. The verifier checks actual linked factories and advanced-control
constructors against those plans. It continues accepting older manifest schemas;
their historical extra drivers do not trigger the new absence checks. See
[feature selection](firmware-features.md) for the native-library fallback and
remaining shared dependencies. Controlled build evidence is saved under ignored
`out/size-gui-comparison/`.

## Implemented follow-up: smaller Rust diagnostics

Firmware builds now use the pinned Rust standard-library feature combination
`backtrace,panic-unwind,backtrace-trace-only` with the existing aborting panic
runtime. Panic messages and available raw stack addresses remain; resolving Rust
function names happens on the host using the matching `firmware.elf`. This removes
on-device DWARF/symbol lookup machinery without changing TypeScript exceptions,
application instructions, logging level, watchdog policy or optimization level.
Host simulator builds keep their usual standard library.

| Controlled app | Before | Trace-only | Reduction |
| --- | ---: | ---: | ---: |
| Filesystem, no GUI/network | 1,363,392 | 1,205,936 | 157,456 bytes (11.55%) |
| Complete Widgets demo, after driver selection | 2,243,360 | 2,085,056 | 158,304 bytes (7.06%) |

Each pair used the same package, build directory, board, console, build options
and sdkconfig. The Widgets pair retained 111,104 external asset bytes in both
builds. The filesystem pair retained all 41 AOT functions with the same total
148,498 function bytes and the unchanged 1,012-byte panic hook; backtrace and
symbolization function text fell from 130,559 to 1,091 bytes. These symbol sums
are evidence, not quantities to add to the image savings.

The final Widgets image was uploaded to Hosyond on COM46. Device-console checks
passed for all three tab selections, text changes, slider changes, reset restoring
state and 30 seconds idle without reported renderer faults or watchdog resets.
This tests native execution and renderer setup; physical finger gestures and an
intentional Rust panic were not tested. Trace-only behavior was checked against
the pinned Rust source and linked symbols. Keep the exact ELF when deploying so
addresses can be decoded later; see [firmware diagnostics](firmware-guide.md#rust-panic-diagnostics).

Validation completed with `UVM_REQUIRE_LLVM=1 npm.cmd test`: TypeScript checking,
workspace builds, 360 Rust tests and 585 Node tests passed with no failures or
skips. Firmware verification covered basic and complete GUI apps, both ILI9341
and ST7789 without touch while reusing one output directory, older manifests,
and a new headless interpreter build. That headless VM image was 857,344 bytes
and linked no panel/touch/LVGL or SilicTS networking/filesystem adapters; its
different execution mode means it is not a size comparison with the AOT images.

Evidence is saved in ignored `out/size-runtime-result.json`,
`out/size-runtime-symbol-result.json`,
`out/size-widgets-diagnostics-comparison.json` and
`out/size-widgets-device-probe.json`. Font subsetting, per-peripheral selection,
individual-drive selection, AOT-only dispatch and finer network grouping remain
unfinished. `optimize_for_size` standard-library algorithms and LTO were not
changed by this experiment.

## What is already excluded

- Bluetooth is absent from the inspected filesystem, Widgets and Wi-Fi dashboard builds: no `bt` component, enabled Bluetooth stack, controller archive or initialization symbol was found. Chip capability flags and Bluetooth ROM linker-script names do not mean a Bluetooth stack is included in the flash image.
- Applications without display integration omit the SilicTS LVGL renderer and its embedded fonts.
- Applications without network or filesystem native calls omit those SilicTS platform adapters. UDP, TLS and WebSocket adapter branches already have separate family guards.
- Generated projects use `set(COMPONENTS main)`, which limits ESP-IDF component discovery to the application's dependency graph.
- The linker already removes genuinely unreachable sections. For example, ESP-IDF compiles additional LCD drivers, but the NT35510 and SSD1306 factories are absent from the inspected GUI ELF.

Compilation, configuration and final inclusion are different measurements. In the filesystem build, transitive dependencies expose mbedTLS configuration defaults, yet the linked archive report contains no mbedTLS, mbedcrypto or mbedx509 contribution. Source-list or sdkconfig searches alone therefore cannot establish binary cost. Espressif documents function/data section removal and map-based analysis in its [ESP-IDF 5.5.1 size guide](https://docs.espressif.com/projects/esp-idf/en/v5.5.1/esp32s3/api-guides/performance/size.html).

## Artifact baseline

These are application `.bin` sizes from saved build manifests, excluding external assets, bootloader and partition table. ELF file size includes debug information; merged-image size also includes address gaps. Neither is a good substitute for application flash usage.

| Saved build | Board / console | Application bytes | Separate assets |
| --- | --- | ---: | ---: |
| `out/feature-check/headless-device` | ESP32-S3 reference / UART | 984,096 | 0 |
| `out/widgets-device` | Hosyond / USB | 2,236,192 | 111,104 |
| `out/wifi-server-hosyond-device` | Hosyond / USB | 2,594,176 | 10,394 |
| `out/filesystem-device` | Hosyond / USB | 1,363,392 | 0 |

These builds contain different programs and some predate the filesystem milestone. They demonstrate retained code and payloads, but are **not a controlled comparison** of feature costs. Future size comparisons must use the same source, board, compiler versions, console, logging and optimization settings, changing one feature at a time.

## Original audit findings and remaining opportunities

The following table records the original binary audit. Font selection is now implemented through [UVM27 font assets](font-assets-guide.md): new GUI firmware packages referenced faces and omits legacy builtin arrays. External fonts reduce the application image but retain their storage cost in the asset partition; smaller selected faces reduce total flash usage. Automatic glyph subsetting remains unimplemented.

| Area | Original evidence | Required change |
| --- | --- | --- |
| Display driver | An ILI9341 application also links `esp_lcd_new_panel_st7789`. Its object contributes 2,001 bytes of mapped flash sections in the Widgets build. | Compile the selected panel adapter and factory branch only. |
| Touch driver | GUI selection adds FT6336G source, bridge, polling and cleanup regardless of whether touch is selected. | Make touch an independent capability derived from the effective display/touch configuration. |
| LVGL controls | A View/Text/Button-only application still links calendar, chart, keyboard, dropdown, textarea, tabview, checkbox and switch constructors. | Generate widget configuration and guard the generic renderer dispatcher with the same selections. |
| Fonts | GUI firmware embeds both complete font files, totaling 865,852 bytes. | Select used faces and define explicit glyph coverage or subsetting. |
| Hardware peripherals | A GPIO-only package retains ADC, LEDC, MCPWM, PCNT and RMT functions: approximately 29,315 bytes of function text. | Select peripheral families in both Rust platform methods and C adapters. |
| Networking | Any network binding selects the shared Wi-Fi/TCP/HTTP adapter group. TLS selects client and server support together. | Split Wi-Fi, sockets/DNS, HTTP server, TLS client/server, UDP and WebSocket requirements. |
| Storage | The flash-only example still includes the board's SDMMC backend: 22,677 bytes of SDMMC archive text/rodata, plus glue elsewhere. | Allow individual drive selection while handling dynamic drive names conservatively. |
| AOT runtime | AOT images still contain an interpreter fallback and broad operation dispatch. | Add an AOT-only firmware runtime configuration while retaining the shared operation semantics actually needed. |
| Runtime diagnostics | Both inspected headless and filesystem images contain 130,559 bytes of Rust backtrace/symbolization-related function text. | Evaluate trace-only diagnostics and smaller standard-library configurations. |

The byte counts above describe retained sections or symbols, **not guaranteed removable bytes**. Shared dependencies, alignment and linker behavior affect actual savings; the rows must not be added into a promised reduction.

### GUI details

`out/touch-calibration-device/application.uvm` contains only View, Text and Button widgets, with ILI9341 and FT6336G. Its ELF nevertheless contains the advanced constructors listed above and the ST7789 factory. This confirms retention beyond the application's widget tree.

The causes are visible in [firmware component selection](../tools/firmware-features.mjs), the panel factory in [uvm_platform.c](../platforms/esp32s3/main/uvm_platform.c), GUI-gated touch calls in the [ESP32 Rust host](../platforms/esp32s3/src/lib.rs), and the generic dispatch in [uvm_lvgl.c](../platforms/lvgl/native/uvm_lvgl.c) / [uvm_lvgl_controls.inc](../platforms/lvgl/native/uvm_lvgl_controls.inc). The shared [lv_conf.h](../platforms/lvgl/native/lv_conf.h) enables advanced controls globally.

The [Rust renderer](../platforms/lvgl/src/native.rs) embeds:

| Font | Bytes |
| --- | ---: |
| DejaVuSans.ttf | 756,072 |
| Montserrat-Bold.ttf | 109,780 |
| Total | **865,852 (845.6 KiB)** |

Both full byte sequences occur in the inspected display and Widgets binaries. They account for about 39% of the Widgets application image. Fonts are therefore a larger measured payload than the extra panel driver. We still need glyph coverage: static-label subsetting must not silently remove characters accepted by text inputs or supplied dynamically. A small explicit character-set profile, additional language ranges and a full-coverage option would make the tradeoff visible. Unused font weights can be omitted independently.

Widget dependency selection must include all pages, including currently hidden tabs. It must also include implicit helpers, such as keyboard/buttonmatrix, dropdown/list/label and chart drawing support. Merely changing `LV_USE_*` flags while leaving unconditional constructor references would break linking.

### Runtime and system details

The [shared execution path](../runtime/src/execution.rs) chooses compiled or interpreted execution through an `Option<CompiledProgram>`. Native execution does use generated machine-code functions, but the alternative interpreter remains reachable in the binary. Separating firmware execution modes at compile time can remove this fallback and then allow unused operation families to be pruned. Generated callbacks, reactive bindings and async continuations must continue to use the compiled path.

Further candidates:

- Compile the desktop watchdog-thread fallback out of ESP32 builds; the board supplies a physical watchdog.
- Drain typed logs/errors directly. The firmware currently creates a full JSON snapshot and reparses it to print logs, retaining serialization, parsing and description code. Keep detailed JSON snapshots as an explicit diagnostics capability.
- Evaluate the pinned Rust toolchain's `backtrace-trace-only` and `optimize_for_size` standard-library features. Preserve panic messages and usable addresses for offline decoding.
- Measure Rust LTO after splitting broad dispatchers. [Firmware Rust configuration](../platforms/esp32s3/Cargo.toml) already uses size optimization and one codegen unit, but has `lto = false`. LTO is not a substitute for declaring which runtime capabilities the application needs.
- Make C++ exceptions/RTTI dependent on native-library requirements. They are currently enabled in [sdkconfig.defaults](../platforms/esp32s3/sdkconfig.defaults); TypeScript exceptions use SilicTS runtime handling and do not themselves require C++ exceptions. Third-party libraries still need their declared behavior preserved.

FreeRTOS, allocator, required libc/Rust services, board PSRAM setup, and active console/watchdog support remain real dependencies. This investigation does not propose disabling them indiscriminately, changing the default `info` logging level, or weakening TLS verification.

## Proposed build architecture

Generate one explicit capability plan from the verified package and trusted native-library requirements:

```mermaid
flowchart LR
    A[Verified package + native library requirements] --> B[Capability plan]
    B --> C[Selected C/C++ sources + IDF components]
    B --> D[Rust features and generated configuration]
    B --> E[LVGL controls, fonts and driver configuration]
    C --> F[Linked firmware]
    D --> F
    E --> F
    F --> G[Size report + unexpected-symbol checks]
```

The plan should record selected capabilities and their reasons, for example:

- ILI9341 -> SPI + selected pins; FT6336G -> I2C; brightness control -> LEDC.
- A used native widget -> its LVGL control and internal helpers.
- TLS client -> transport + trust/certificate verification, without an unused HTTPS listener.
- Selected flash volume -> FATFS + wear levelling, without an unused SD backend.
- UART console -> UART driver even if the application has no UART API calls.
- An installed native library -> every driver/system capability declared by its recipe.

Use effective hardware configuration after board defaults and legacy-package rules are resolved. Board descriptions are available hardware, not a reason to include every device. Dynamic names or opaque native libraries need explicit requirements or a documented conservative fallback; they cannot safely be pruned solely by searching application import text.

## Suggested implementation milestones

1. **Capability plan and exact display/touch selection.** Generate matching C/Rust guards and preserve older package behavior. This directly addresses the unwanted-panel/touch issue.
2. **LVGL controls and font selection.** Include complete widget dependencies and explicit text coverage; measure font changes separately because they offer the largest confirmed GUI payload reduction.
3. **Peripheral, networking and drive selection.** Remove broad driver requirements and dispatcher branches together. Support explicit drive allowlists where static analysis cannot safely determine runtime names.
4. **AOT-only runtime and diagnostics.** Remove interpreter/desktop fallbacks, avoid log snapshot round trips, then evaluate standard-library features and LTO with semantic regression checks.

Each milestone should be a separate validated commit with before/after application bytes, external-resource bytes, static RAM and build-time measurements. Moving data to an asset partition must be reported as relocation rather than a reduction in total flash use.

## Acceptance checks

- No renderer requirement -> no LVGL or SilicTS font payload. No display/touch requirement, including native-library requirements -> no panel/touch adapters.
- ILI9341-only -> no ST7789 factory; ST7789-only -> no ILI9341 adapter.
- No touch -> no touch adapter, polling, allocation or pin claims.
- Basic widgets -> no calendar/chart/keyboard constructors unless a selected control requires them.
- GPIO-only -> no ADC/MCPWM/PCNT/RMT implementations; retain LEDC if selected backlight or a native library needs it.
- No network -> no SilicTS network adapter or Wi-Fi stack. Plain TCP -> no HTTP server; TLS client-only -> no HTTPS server.
- Flash-only -> no SD backend. Unused filesystem -> no filesystem adapter.
- Bluetooth remains absent unless a supported application/native requirement explicitly selects it.
- AOT-only firmware preserves async, exceptions/finally, callbacks, cleanup and diagnostics without relying on interpreter fallback.

Inspect final ELF symbols and map contributions, not only generated flags. Rebuild the same output directory with a different capability set to test stale-configuration handling. Include native-library fixtures so automatic pruning cannot discard a library's dependencies.

## Reproducing the size evidence

The initial investigation saved reports under ignored `out/firmware-size-audit/`.
Follow-up controlled builds use the separate locations recorded above. Use the
installed ESP-IDF Python environment to inspect any existing build:

```powershell
& .cache/esp/tools/python_env/idf5.5_py3.12_env/Scripts/python.exe `
  .cache/esp/esp-idf/tools/idf_size.py --archives --format json2 `
  out/widgets-device/build/uvm_firmware.map -o out/widgets-size.json
```

The pinned Xtensa `nm -S -C` tool verifies retained symbols in `build/uvm_firmware.elf`.
Match those results with `firmware.json`, `application.uvm`, generated
`project/main/CMakeLists.txt`, `build/project_description.json`, and resolved
sdkconfig. The initial audit was read-only; the follow-up measurements rebuild
firmware. None of these size experiments formats storage.

## Runtime overhead follow-up (2026-12-03)

This pass follows the broader performance/size proposal, starting with typed host
communication and compact native execution metadata. The compilation architecture
is unchanged: TypeScript/TSX produces `.uvm`; the simulator interprets it, while
LLVM emits native firmware. Changes are uncommitted for the project owner to review.

Implemented changes:

- Ordinary MCU log, failure, asset-index and retained-widget updates use borrowed
  typed views instead of encoding and parsing full diagnostic snapshots. Static
  scene metadata is validated once per mount; changed values remain validated,
  and native focus, scrolling and input state remain retained. Explicit `snapshot`
  commands and the simulator JSON protocol remain available.
- Network/filesystem requests use bounded C-compatible argument descriptors and
  one native-owned copy. Handles keep exact 64-bit identities in a fixed binary
  completion record. Worker ownership, payload limits, backpressure and cancellation
  remain enforced. Application JSON and the SDK's explicit JSON configuration
  strings retain their existing formats.
- Fixed AOT builds borrow packed instructions and precomputed sparse exception
  tables from immutable flash. The builder performs bytecode/purity proof and
  exception preparation once. The MCU retains independent package length/CRC,
  compiled identity/ABI checks and live bounds, budgets, cancellation and cleanup.
  See [AOT ABI v5](spec/aot-abi-v5.md) for the trusted loader contract.
- `fixed-aot` removes the interpreter dispatch only from ESP-IDF AOT firmware.
  Scalar guard fallback remains native compiled code. Simulator and VM firmware
  retain interpreted execution and ordinary package validation.
- Owned call arguments move into callee registers instead of cloning their owned
  strings at the call boundary. Existing argument/capture/receiver semantics and
  ownership checks remain enforced.
- The direct TCP SDK adapter is linked only when a compiled TCP import needs it;
  HTTP and WebSocket still retain their own required TCP/IP transport.
- Headless builds without native-library, Arduino or driver packages omit C++
  exceptions/RTTI. Existing native integrations conservatively retain both until
  they can declare narrower requirements. TypeScript catch/finally uses its own
  runtime and remains available in either configuration.

The firmware manifest records package validation, runtime execution, C++ runtime
and selected-network policies. Verification checks resolved Kconfig and rejects
retained static proof functions, interpreter dispatch and unused direct-TCP code
where the new policy requires omission. Older firmware manifests remain supported.

### Measurement method

The ignored `out/performance-milestone/before/` directory preserves original
firmware, package, asset and link-map snapshots. Rebuilds use the identical package
bytes, 240 MHz CPU, info logging, USB console and LLVM `-O2` on Hosyond COM46.
Firmware application bytes and external asset bytes are counted separately; moving
fonts to another flash partition is not counted as a flash reduction. Ordinary
networking measurements have function profiling disabled.

Focused transport tests measured 14 allocations/482 bytes for the old C JSON
argument envelope versus one allocation/104 bytes for the typed representation on
the 64-bit host. These figures exclude the removed Rust JSON allocations and are
not MCU timings. An actual Xtensa GCC/Rust compile checks matching 32-bit ABI
layout, including 8-byte alignment of 64-bit handle fields.

Serial command timing includes USB and explicit diagnostic snapshot overhead;
the isolated text benchmark excludes SPI and creates a second scene beside the
live application. Neither is a physical touch-to-photon or FPS measurement. Heap
placement must be considered when comparing the second scene.

### Measured firmware size

| Application image | Before (bytes) | After (bytes) | Reduction |
| --- | ---: | ---: | ---: |
| Widgets, profiling disabled | 1,222,064 | 1,108,896 | 113,168 bytes / 9.26% |
| Widgets, profiling enabled | 1,235,264 | 1,121,584 | 113,680 bytes / 9.20% |
| Wi-Fi server, profiling disabled | 3,503,824 | 3,404,272 | 99,552 bytes / 2.84% |
| Board headless, AOT | 887,648 | 762,096 | 125,552 bytes / 14.14% |
| Board headless, VM | 889,488 | 847,680 | 41,808 bytes / 4.70% |

The Widgets comparison uses identical `.uvm` bytes (SHA-256
`11f984af6eb2f5d4cafee5d484c7f75e8b58cdb1198ca8fb5b987695e3771b86`). Its
976,956-byte external asset image remains unchanged and is additional to the
application sizes above. These are application-image sizes, not total flash usage.

### Live Widgets control measurements

The same script exercised each action ten times on the original and final optimized
profiling firmware. Every action's two snapshots checked all application states
and the corresponding control values. Tests covered button17, text23, dropdown27,
calendar29, slider33, switches36/39, tab1 selections 1/2/0, retained values across
tabs, and reset. All checks passed without a reported firmware error.

The first response measures command submission to the first snapshot byte, after
application callback and retained native-widget update. A second snapshot is sent
only after the first is received; its response provides a main-loop barrier after
the preceding display presentation/flush. The full barrier includes two diagnostic
snapshot transfers of approximately 120 ms each. It must not be reported as pure
render time or physical input latency.

| Action | First response before → after (ms) | Presentation barrier before → after (ms) |
| --- | ---: | ---: |
| Button | 107.0 → 34.1 | 364.0 → 291.3 |
| Text input | 117.7 → 48.0 | 377.4 → 306.5 |
| Dropdown | 101.3 → 31.0 | 352.5 → 282.1 |
| Calendar | 110.4 → 39.8 | 361.9 → 291.4 |
| Slider | 105.6 → 35.2 | 356.9 → 286.4 |
| Switches | 101.5 → 30.4–30.9 | 352.0–352.3 → 281.2–282.5 |
| Tab selections | 146.6–148.8 → 75.7–76.8 | 503.6–508.4 → 430.8–433.9 |
| Reset | 1,350.9 → 1,364.1 | 1,784.3 → 1,795.2 |
| Snapshot-only control | 6.3 → 6.5 | 256.9 → 257.3 |

Control first responses improved approximately **48–70%**, and complete barriers
improved **14–20%**. Reset's complete barrier increased **0.6%** (10.9 ms). The
snapshot-only control was essentially unchanged. These results support faster live
application updates; they do not establish higher FPS or faster physical touch
sampling.

The reproducible script, serial traces and results are saved under ignored
`out/performance-milestone/widget-controls.py`,
`before/widgets-controls.json`, `after/widgets-controls.json`, and
`widgets-device-comparison.json`.

### GUI memory tradeoff and isolated raster regression

After ten reset/control cycles, the physical memory reports were:

| Metric | Before (bytes) | After (bytes) |
| --- | ---: | ---: |
| Free internal RAM | 149,959 | 126,107 |
| Minimum free internal RAM observed | 64,307 | 27,875 |
| Free PSRAM | 8,110,628 | 8,171,268 |

The optimized run uses **23,852 more internal-RAM bytes** and **60,640 fewer PSRAM
bytes** at this boundary. Its observed internal-RAM minimum is also materially
lower. This is a memory-placement/headroom tradeoff, not an unqualified RAM
reduction. Repeated control/reset correctness passed, but this test is not a
long-duration memory-stability or maximum-load test.

The separate text benchmark did regress:

| Isolated text measurement | Before (µs) | Final after (µs) | Change |
| --- | ---: | ---: | ---: |
| Cold scene/frame | 198,311 | 227,151 | +14.5% |
| Three redraws | 145,683 | 157,071 | +7.8% |
| Three text updates/redraws | 181,902 | 194,027 | +6.7% |

Both measured 1,075,200 flushed bytes. The final run used one warmup and three
samples; the original saved run used one warmup and five samples. Results are in
`before/widgets-text.json` and `after/widgets-final-text.json`.

This benchmark constructs a second native scene beside the mounted application
and does not exercise the typed host-update path directly. The old host retained
a temporary parsed snapshot during native scene creation; the new path frees its
mount metadata before native creation, changing allocation order. More live
application allocations in internal RAM can leave less fast memory for a second
scene. CPU/cache/allocator configuration matches, and both binaries contain the
bitmap-cache implementation. **Heap placement is a plausible explanation, not a
proven cause**: allocation locations were not instrumented. The measured isolated
regression remains recorded alongside the live-control improvement.

### Final network comparison

The before/final-build HTTP comparison collected five sequential requests per route
on the same station-mode device, with connection reuse after the first request.
All responses were HTTP 200. Median measurements include Wi-Fi/client transport:

| Route | Time to first byte before → after (ms) | Total before → after (ms) |
| --- | ---: | ---: |
| `/api/status` | 393.5 → 355.1 | 436.1 → 402.0 |
| `/` (SSR) | 434.7 → 404.4 | 3,512.9 → 3,216.1 |
| `/styles.css` | 486.1 → 427.1 | 543.7 → 482.4 |

The final samples show lower medians, but SSR still takes approximately 3.22 s;
this pass does not resolve all server/rendering overhead. The five-request sample
is too small to characterize tail latency or throughput. Evidence is saved as
`before/network-web.json` and `after/network-final-web.json`. An earlier after-run
is retained as `after/network-web.json`; it also showed lower medians and is not
the final-build measurement in the table.

The network physical-memory checkpoints were:

| Metric | Before (bytes) | Final after (bytes) |
| --- | ---: | ---: |
| Free internal RAM | 69,539 | 82,539 |
| Largest free internal block | 34,816 | 47,104 |
| Minimum free internal RAM observed | 45,351 | 59,203 |
| Free PSRAM | 7,748,112 | 8,199,884 |
| Minimum free main-task stack observed | 42,708 | 43,028 |

At these checkpoints, the network application has 13,000 more free internal-RAM
bytes and 451,772 more free PSRAM bytes. These are observed workload boundaries,
not peak-load guarantees or a long-duration leak test. The final report is
`after/network-final-memory.json`.

### Validation status

The ten-repetition profiling-firmware control/state/reset comparison, final
isolated text rerun, and final-build HTTP/memory measurements are complete. The
normal Widgets firmware built from the latest source also passed two full
control/state/reset cycles (`after/widgets-normal-controls.json`). A controlled
real-thread device run passed reboot and two resets, producing the expected
producer count, consumer sum, shared signal/protected value and worker-local async
completion each time (`after/thread-device.json`).

The final WebSocket device test passed 37 command acknowledgements, five periodic
pushes and five reconnects, restoring the original LED state. A concurrent serial
capture recorded no socket-error warnings, runtime errors or watchdog faults.
See `after/network-final-ws.json` and `after/network-final-serial.json`. The board
is left running normal, profiling-disabled Wi-Fi-server firmware; COM46 is released.

The final Rust workspace tests pass. Required-LLVM async regressions were rerun
after the owned-argument change and pass at O0/O2. All 17 focused firmware policy
and stack-analysis tests pass. Artifact verification passes for headless AOT and
VM, normal and profiling Widgets, threads and networking. AOT images omit the
interpreter/static execution proof symbols; VM retains them. See
`after/firmware-verification-final.json` and `comparison-final.json`.

The full `npm test` run with `UVM_REQUIRE_LLVM=1` passed: TypeScript checking,
workspace build/tests and all **804 Node tests**, with zero failures or skips.
The post-change `cargo test --workspace` and focused async/policy reruns also
passed. Logs are retained as `full-test.log`, `workspace-final-test.log`,
`async-final-test.log` and `policy-final-test.log` under the measurement directory.
`git diff --check` passes. No changes were committed.

Physical TLS, UDP and storage were not benchmarked in this pass; host/native
transport tests do not establish their MCU throughput or long-duration behavior.
The remaining proposal areas below are follow-up work, not completed optimizations.

### Remaining proposal areas

- Broader function specialization/inlining requires path-dependent instruction
  charging, call-depth and exception proofs. Existing proven scalar leaf kernels
  remain enabled; unrestricted inlining is not an interchangeable optimization.
- Immutable string sharing and fixed object layouts need quota, collection,
  Unicode, worker-transfer and native-boundary measurements. Existing records and
  arrays already share reference-counted storage; a blanket representation change
  is not included in this pass.
- Deadline/notification-driven owner waits are now implemented (see the
  firmware guide's async section): they keep wakeups from being lost, preserve
  timer/microtask ordering and UART/touch service, and still block for a tick
  for the idle watchdog.
- The toolchains use different compiler families/versions for Rust, LLVM AOT and
  ESP-IDF C. Cross-language LTO is not a single compatible switch. Rust-only ThinLTO
  remains a separate controlled size/speed/stack experiment.
- Wi-Fi versus HTTP component selection, client-only TLS versus HTTPS, and
  transitive FATFS SD dependencies can be split further. Direct TCP pruning is a
  bounded first step, not a claim that all network/storage dependencies are minimal.

## GUI performance follow-up (2026-12-03)

This follow-up resolves the isolated text-raster regression recorded above while
retaining the faster typed GUI updates. The earlier measurements remain historical
evidence; the results below supersede their GUI timings and image sizes.

Retained renderer styles now use compact typed fields instead of JSON property
lookups. Mount-time validation, fractional geometry, absent-versus-zero dimensions,
color inheritance and native control state are preserved. Explicitly sized text
avoids discarded intrinsic measurement, while font resolution remains eager so
font ownership and limits are unchanged. The pinned tinyTTF translation unit uses
O3 without fast-math, avoids a repeated glyph lookup and uses float floor/ceil for
already-float operands. No additional cache, dummy reservation or allocator-policy
change was introduced; bitmap caches remain 8,192 bytes per instance.

### Controlled performance comparison

The original and candidate use the identical frozen `.uvm` SHA-256 recorded above,
240 MHz CPU, O2 application AOT and identical external assets. These builds retain
the original frozen display/touch driver sources, isolating the GUI changes from
the concurrent audio/shared-I2C work. The benchmark workload itself is unchanged.

| Isolated text measurement | Original (µs) | Candidate (µs) | Improvement |
| --- | ---: | ---: | ---: |
| Cold scene/frame | 198,311 | 187,103 | 5.65% |
| Three redraws | 145,683 | 119,929 | 17.68% |
| Three text updates/redraws | 181,902 | 165,307 | 9.12% |

Both runs flush 1,075,200 bytes. These are medians after one warmup: five original
samples and seven candidate samples. This second-scene CPU/layout/raster benchmark
excludes SPI transfer and physical touch latency; it does not establish every
application's performance.

The same ten-cycle control script verified state and native widget values after
button, text, dropdown, calendar, slider, switch, tab and reset actions. All checks
passed. The timing includes USB, diagnostic JSON snapshots and scheduler overhead,
using the same first-response and presentation-barrier definitions as above.

| Action | First response original → candidate (ms) | Presentation barrier original → candidate (ms) |
| --- | ---: | ---: |
| Button | 107.0 → 24.8 | 364.0 → 284.4 |
| Text input | 117.7 → 34.9 | 377.4 → 298.6 |
| Dropdown | 101.3 → 21.3 | 352.5 → 277.8 |
| Calendar | 110.4 → 29.7 | 361.9 → 284.7 |
| Slider | 105.6 → 25.8 | 356.9 → 281.3 |
| Switches | 101.5 → 22.0 | 352.0–352.3 → 277.3–278.8 |
| Tab selections | 146.6–148.8 → 51.4–52.4 | 503.6–508.4 → 407.2–414.1 |
| Reset | 1,350.9 → 1,265.2 | 1,784.3 → 1,692.3 |
| Snapshot-only control | 6.3 → 7.0 | 256.9 → 262.9 |

Control first responses improve approximately 64–79%; their complete barriers
improve 18–22%. Reset also improves. The diagnostic-only barrier increases 6.0 ms
(2.3%); this is not a rendering operation. These measurements are not FPS or
physical touch-to-photon measurements.

### Space and memory placement

| Application image | Original (bytes) | Candidate (bytes) | Reduction |
| --- | ---: | ---: | ---: |
| Widgets, profiling disabled | 1,222,064 | 1,119,568 | 102,496 / 8.39% |
| Widgets, profiling enabled | 1,235,264 | 1,132,208 | 103,056 / 8.34% |

External assets remain 976,956 bytes and are additional to those application-image
sizes. The speed-oriented font code costs approximately 10 KiB versus the earlier
optimized candidate, while the complete images remain smaller than the original.

| After ten control/reset cycles | Original (bytes) | Candidate (bytes) |
| --- | ---: | ---: |
| Free internal RAM | 149,959 | 126,107 |
| Largest free internal block | 63,488 | 63,488 |
| Minimum free internal RAM observed | 64,307 | 27,875 |
| Free PSRAM | 8,110,628 | 8,207,480 |
| Minimum free main-task stack observed | 49,608 | 48,768 |

Compact retained styles recover **36,212 bytes** versus the previous candidate.
Compared with the original, total free internal RAM plus PSRAM improves **73,000
bytes**, but **23,852 fewer internal-RAM bytes** remain free and the observed
internal-RAM minimum remains lower. PSRAM improves by 96,852 bytes. This is still a
material placement/headroom tradeoff, not an internal-RAM improvement. Temporary
allocation diagnostics confirmed second-scene font descriptors in PSRAM; the exact
allocation responsibility for the internal-RAM difference is not fully established.
Those diagnostics are removed. Ten successful cycles do not establish long-duration
memory stability or peak-load headroom.

### Verification and artifacts

All **51 focused LVGL tests** pass, including font ownership/limits, native controls,
focus/scroll preservation, fractional/zero geometry, and inherited/default colors.
Exact framebuffer comparisons cover font families, sizes 8–256, missing/accented
glyphs and oversized-glyph fallback. Isolated Xtensa object inspection confirms
float rounding no longer introduces the former double-conversion helpers. The
normal image omits profiling and unused audio, network, filesystem and threading
features; forbidden audio/codec/profiling ELF symbols were absent.

Evidence is under ignored `out/performance-milestone/`: original
`before/widgets-text.json` and `before/widgets-controls.json`; candidate
`gui-raster/compact-style-text.json`, `compact-style-controls.json`,
`compact-style-controls.serial.log`, `final-comparison.json`,
`typed-style-tests.log`, and `normal-omission.json`. The candidate frozen-package
artifacts are `out/widgets-device` (normal) and `out/widgets-fonts-cache-profile`.

The separate final-source integration build includes the shared-I2C lifecycle
changes and canonical ES3C28P board. `out/widgets-current-device` is 1,119,776 bytes
plus the same 976,956 external-asset bytes. Its verifier confirms only the selected
ILI9341/FT6336G drivers, with audio, network, filesystem, threading and profiling
omitted. Two complete button/text/dropdown/calendar/slider/switch/tab/reset cycles
passed on COM46 without faults or watchdog errors. Final free internal RAM was
129,779 bytes and free PSRAM 8,207,460 bytes; these two-cycle readings are not the
controlled ten-cycle comparison above. This normal image is left installed with
the Profile screen reset and profiling disabled. Evidence is
`out/widgets-current-verification.json` and `out/widgets-current-controls.json`.
It is not the frozen artifact used for the isolated timings. The full-suite
results in the prior section belong to that earlier milestone.
No changes were committed.
