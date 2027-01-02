# How SilicTS selects a chip core

An application selects a board in `silicts.json`. The board names its chip. The compiler uses that chip ID to select a trusted core on the development computer. Applications keep the same TS, TSX and SDK imports across boards.

For example, an ES3C28P application can open `SPI2`. The ESP32-S3 core maps the name to controller 2. The compiler checks the pins, reserves the bus and writes the numeric resource descriptor to the package. The board can also assign that controller to its display. Conflicting declarations fail during compilation.

| Input | Responsibility |
| --- | --- |
| [Board definition](board-and-driver-guide.md) | Wiring, pin aliases, reserved pins, flash, PSRAM and onboard devices |
| [Chip description](../hardware/chips/esp32s3.json) | Pin capabilities, exposed controllers and CPU frequencies |
| [Core manifest](../cores/espressif/esp32s3/core.json) | Controller names, numeric widths, native ABI, toolchain, driver interfaces and decoder preferences |
| [Peripheral resolver](../cores/espressif/esp32s3/peripherals.mjs) | ADC channel mapping, timer constraints, explicit channel reservations and automatic allocation |
| [Device contract](../hardware/drivers/audio/es8311/driver.json) | Bus requirements, limits and interface shared by compatible platforms |
| [Platform registration](../platforms/esp-idf/platform.json) | Shared HAL interfaces, vendor dependencies and storage profile |
| [Native platform](../platforms/esp-idf) | The implementation linked into firmware |

## What runs on the computer

[The registry](../hardware/cores.mjs) loads only the core files shipped with the engine. Project settings and board JSON can select a registered chip by ID. They cannot inject a resolver, compiler flags or a toolchain path. The desktop profile uses the host word size and emulates the current controller layout.

The compiler, editor and FFI use the same target word size. The peripheral resolver reserves explicit channels before assigning automatic requests, including adjacent channels for a synchronized encoder. GPIO exposure, signal capabilities and exclusive ownership are checked against the board and chip. The existing package carries the resolved configuration. The MCU does no core discovery or runtime dispatch through this registry.

The firmware builder checks the package target before selecting native tools, sources and driver bindings. The verifier checks the resulting architecture, selected components and binary. The ESP uploader checks the device model and flash capacity. The Teensy backend verifies the boot image and passes the HEX file to PJRC Loader. A new board using the same toolchain reuses its installed dependencies.

## How a device gets its native implementation

On ES3C28P the compiler selects the ESP32-S3 core and ESP-IDF. The [portable panel driver](../hardware/drivers/display/ili9341/ili9341.c) and [touch driver](../hardware/drivers/touch/ft6336g/ft6336g.c) both include [SilicTS.h](../native/include/SilicTS.h). Each source gets its own hardware interface at compile time. The board supplies wiring, and the platform owns bus transfers, interrupts and DMA. An application that opens the speaker also selects the [ES8311 adapter](../platforms/esp-idf/drivers/audio/es8311/uvm_audio_es8311.c).

A platform provides shared headers under `platforms/<platform>/hal/`. A chip may replace one header under `cores/<vendor>/<chip>/hal/`. Only use a device-specific adapter directory when the full implementation must differ. A core can also override [storage profiles](../platforms/esp-idf/storage/fatfs.json) through `storageOverride`. See [adding drivers](board-and-driver-guide.md#add-a-native-driver) and [selecting native library code](native-libraries-guide.md#select-native-code-by-chip-or-platform).

## Adding support

- **New board with an existing chip** — follow the [board guide](board-and-driver-guide.md). No new core is needed.
- **New chip** — add its capability description, a trusted core manifest and resolver under `cores/<vendor>/<chip>/`, and register the implementation. Validate controller names against chip ports. Include the files in standalone packaging and its integrity checks.
- **New platform or CPU architecture** — supply its toolchain, native implementation, linker and memory rules, ABI, image verifier and uploader. Extend the package verifier and simulator for capabilities or layouts they cannot yet describe. ESP-IDF configuration, Xtensa instruction analysis and ESP image layout are specific to the current backend.
- **Hardware decoding** — add a native adapter and verification for the chip, then list that provider before compatible software providers in the core. [Decoder selection](../hardware/decoders.mjs) checks the actual adapters for each reachable codec. The current ESP32-S3 build uses software codecs. A manifest entry alone cannot enable a decoder.

## Available cores

| Core | Build path | Current scope |
| --- | --- | --- |
| `esp32s3` | Xtensa, ESP-IDF | Existing S3 driver packages with internal RAM or declared PSRAM. |
| `esp32`, `esp32s2` | Xtensa, ESP-IDF | Headless GPIO, ADC1, buses, timers and serial |
| `esp32c2`, `esp32c3`, `esp32c5`, `esp32c6`, `esp32h2`, `esp32p4` | RV32, ESP-IDF | Headless GPIO, ADC1, buses, timers and serial |
| `imxrt1062` | Cortex-M7, PJRC Teensy 4.1 | GPIO, ADC1, boolean captures, serial messages with readings and fixed timer callbacks |

The additional cores are development ports on Windows x64. Hardware validation is pending. The managed build and upload commands use Python 3 for exclusive access to tools and serial ports. Teensy uses the Windows serial monitor and does not require the Espressif toolchain. ESP cores share the installed ESP-IDF, Rust and LLVM packages. A RISC-V board adds the matching GCC tools. Teensy uses its own [PJRC core and compiler](https://www.pjrc.com/teensy/td_download.html) and produces a verified Intel HEX file. Its [native backend](../platforms/teensy/lowering.mjs) translates a supported subset of the verified program to C++ and rejects unsupported operations before linking. ESP-IDF, the interpreter and a runtime board registry are absent from that image.

The P4 JPEG adapter has a separate native build check. Screen playback still needs a display adapter, appropriate memory and physical verification. The generic P4 reference is headless.

## Start without a display

```powershell
silicts core install imxrt1062
silicts new my-led --template blink --target teensy41
cd my-led
silicts build
silicts upload --port COM8 --dry-run
```

Select the board's actual port and omit `--dry-run` when ready. Confirm the result in PJRC Loader. A board without a declared status LED needs an explicit `--pin` connected to an LED. For a sensor, create an Analog Read project with `silicts new my-sensor --template analog-read --target ES3C28P --pin 2`. Choose a free ADC input. Run `silicts monitor --port COM46` on the configured serial connection after upload.

On Teensy 4.1, use physical pins 14–25, 40 or 41 for ADC1. For example, `silicts new my-sensor --target teensy41 --template analog-read --pin 14` samples A0. The default input range is fixed on this chip. Omit `attenuationDb`. On ESP targets, the same source uses the core’s default 12 dB attenuation. Both return raw 12-bit counts.

## Board selection and memory

The [board directory](../hardware/boards) includes all 346 named board definitions in the pinned [Arduino-ESP32 3.3.0 catalog](../hardware/boards/README.md). This count excludes the hidden family menu. Users do not need the Arduino IDE. Run `silicts targets --all` to see references that need a chip implementation or a verified pin map. Only usable targets appear in the default picker. Check your board's revision, flash, pinout and console wiring. Some product families ship multiple configurations under one name.

Omit `memory.psram` from an explicit `memory` block when the board has no external RAM. The builder disables PSRAM initialization and selects internal allocations for the drivers the application uses. Neither the TS/TSX source nor the SDK changes. A board with declared PSRAM keeps its existing external allocation policy. Use the actual size and interface fitted to the board.

A core that initializes external RAM can expose its usable banks through `resolveExternalRam`. The [ESP32-S3 provider](../cores/espressif/esp32s3/memory.mjs) describes PSRAM. Each bank has a unique ID, a usable byte count and flags for general heap access and display staging. A core can dedicate a bank to the display while leaving faster internal memory available for stacks and DMA. The builder checks contiguous allocations against individual banks. Report only non-overlapping regions that the core actually initializes and its native allocator can use. A new type of memory such as SDRAM needs that board and backend support before it can be selected.

The chip core determines which drivers are available. The ESP32-S3 can build a display, audio, storage, networking or threaded application with internal RAM. Other ESP-IDF ports can reuse these providers once their native integration is enabled and verified. The current Wi-Fi backend needs an onboard radio. ESP32-H2 and ESP32-P4 boards would need a separate network adapter.

The builder reads the linked ELF and ESP-IDF memory map. It accounts for the owner stack, eager decoder tasks, DMA buffers, display staging and provable startup allocations in `firmware.json` under `ramPlan`. Each contiguous allocation must fit a suitable region. A known shortfall fails the build. The upload verifier recomputes this plan. Dynamic heap peaks remain unknown until the app runs.

For example, a 320 × 240 RGB565 display uses a 20,480-byte DMA buffer, a 20,480-byte LVGL draw buffer and 20,544 to 41,024 bytes of internal staging on a board without PSRAM. The driver chooses one or two strips when the panel opens, depending on available heap space. It sends the same changed regions through the existing asynchronous queue. A board with PSRAM keeps its full-frame external staging buffer. Canvas surfaces, video frames, decoded media, thread stacks and other demand-driven allocations can increase the required memory considerably.

The flash partition table limits the linked image independently of RAM. A 2 MiB board has 1,536 KiB for the application and 448 KiB for external assets. A 4 MiB board has 3 MiB for the application and 960 KiB for assets.

## Checking a migration

Build the same source on the baseline and candidate with identical toolchain pins, driver file bytes, project settings and assets. Native driver fingerprints include the original bytes of headers and source files, including line endings. Check those inputs first if the package hashes differ.

```powershell
node tools/silicts.mjs build examples/display/src/main.ts --target ES3C28P -o out/cores-verify/display.uvm
node tools/silicts.mjs firmware out/cores-verify/display.uvm -o out/cores-verify/display
node tools/verify-firmware.mjs out/cores-verify/display
node tools/compare-device-builds.mjs ../SilicTS/out/cores-verify/display out/cores-verify/display
```

The last command assumes the baseline checkout is a sibling named `SilicTS`. It checks the package, fixed data, assets, drivers, configuration, application code, static RAM and both flash images. Repeat for `gpios` and `buffer` on `uvm-esp32s3-reference`. These checks require no physical board.
