# How SilicTS selects a chip core

An application selects a board in `silicts.json`. The board names its chip. The compiler uses that chip ID to select a trusted core on the development computer. Applications keep the same TS, TSX and SDK imports across boards.

For example, an ES3C28P application can open `SPI2`. The ESP32-S3 core maps the name to controller 2. The compiler checks the pins, reserves the bus and writes the numeric resource descriptor to the package. The board can also assign that controller to its display. Conflicting declarations fail during compilation.

| Input | Responsibility |
| --- | --- |
| [Board definition](board-and-driver-guide.md) | Wiring, pin aliases, reserved pins, flash, PSRAM and onboard devices |
| [Chip description](../hardware/chips/esp32s3.json) | Pin capabilities, exposed controllers and CPU frequencies |
| [Core manifest](../cores/espressif/esp32s3/core.json) | Controller names, numeric widths, native ABI, toolchain, driver interfaces and decoder preferences |
| [Peripheral resolver](../cores/espressif/esp32s3/peripherals.mjs) | ADC channel mapping, timer constraints, explicit channel reservations and automatic allocation |
| [Native platform](../platforms/esp32s3) | The implementation linked into firmware |

## What runs on the computer

[The registry](../hardware/cores.mjs) loads only the core files shipped with the engine. Project settings and board JSON can select a registered chip by ID. They cannot inject a resolver, compiler flags or a toolchain path. The desktop profile uses the host word size and emulates the current controller layout.

The compiler, editor and FFI use the same target word size. The peripheral resolver reserves explicit channels before assigning automatic requests, including adjacent channels for a synchronized encoder. GPIO exposure, signal capabilities and exclusive ownership are checked against the board and chip. The existing package carries the resolved configuration. The MCU does no core discovery or runtime dispatch through this registry.

The firmware builder checks the package target before selecting native tools, sources and driver bindings. The verifier checks the resulting architecture, selected components and binary. The uploader checks the device model and flash capacity. A new board using the same toolchain reuses its installed dependencies.

## Adding support

- **New board with an existing chip** — follow the [board guide](board-and-driver-guide.md). No new core is needed.
- **New chip** — add its capability description, a trusted core manifest and resolver under `cores/<vendor>/<chip>/`, and register the implementation. Validate controller names against chip ports. Include the files in standalone packaging and its integrity checks.
- **New platform or CPU architecture** — supply its toolchain, native implementation, linker and memory rules, ABI, image verifier and uploader. Extend the package verifier and simulator for capabilities or layouts they cannot yet describe. ESP-IDF configuration, Xtensa instruction analysis and ESP image layout are specific to the current backend.
- **Hardware decoding** — add a native adapter and verification for the chip, then list that provider before compatible software providers in the core. [Decoder selection](../hardware/decoders.mjs) checks the actual adapters for each reachable codec. The current ESP32-S3 build uses software codecs. A manifest entry alone cannot enable a decoder.

ESP32-S3 is the only firmware core registered today. Other ESP32 chips and non-Espressif targets require their own verified ports.

## Checking a migration

Build the same source on the baseline and candidate with identical toolchain pins, driver file bytes, project settings and assets. Native driver fingerprints include the original bytes of headers and source files, including line endings. Check those inputs first if the package hashes differ.

```powershell
node tools/silicts.mjs build examples/display/src/main.ts --target ES3C28P -o out/cores-verify/display.uvm
node tools/silicts.mjs firmware out/cores-verify/display.uvm -o out/cores-verify/display
node tools/verify-firmware.mjs out/cores-verify/display
node tools/compare-device-builds.mjs ../SilicTS/out/cores-verify/display out/cores-verify/display
```

The last command assumes the baseline checkout is a sibling named `SilicTS`. It checks the package, fixed data, assets, drivers, configuration, application code, static RAM and both flash images. Repeat for `gpios` and `buffer` on `uvm-esp32s3-reference`. These checks require no physical board.
