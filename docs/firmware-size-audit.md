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
