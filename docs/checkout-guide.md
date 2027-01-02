<!-- SilicTS source checkout guide. Project license not selected. -->

# Working from a SilicTS checkout

Use a source checkout to change the compiler or SDK, inspect a compiled application, build firmware or run the repository tests. For an application outside the repository, start with the [Windows preview](portable-preview.md) or [copy an example](../examples/README.md).

Run the commands below from the repository root. The examples use `node tools/silicts.mjs` so you can try local changes even if another version of SilicTS is on your `PATH`. Run `node tools/silicts.mjs --help` for all options.

## Compilation and execution

The compiler checks your TypeScript and TSX against a board and writes a typed `.uvm` package. The desktop simulator interprets that package. The default firmware build verifies the package on the host, generates native instructions with LLVM and links them with the selected drivers and runtime support.

```mermaid
flowchart TD
    App["TypeScript / TSX"] --> Compiler["SilicTS compiler"]
    Board["Board JSON and driver definitions"] --> Compiler
    Header["Optional C or C++ header"] --> Bind["silicts bind"]
    Bind -->|"TypeScript bindings"| Compiler
    Bind -->|"Generated wrapper"| Native["C / C++ compiler"]
    Library["Library sources"] --> Native
    Compiler --> Package["app.uvm"]
    Package --> Host["uVM interpreter"]
    Native -->|"Host shared library if available"| Host
    Host --> Simulator["Desktop simulator"]
    Package --> AOT["LLVM ahead-of-time compiler"]
    AOT -->|"Native application code"| Link["Target linker"]
    Native -->|"Target objects"| Link
    Support["Selected drivers and runtime support"] --> Link
    Link --> Firmware["Board firmware"]
```

The current build format is [UVM40](spec/package-v40.md). Rebuild older packages from source. The host uses the package's type proofs when generating [ABI v10 native code](spec/aot-abi-v10.md). Fixed firmware leaves the proof table and package verifier on the build machine.

## Develop from source

Install Node.js 22 or newer, Rust 1.95 or newer with Cargo and a native linker for your Rust host. Run `npm ci` in the checkout. In Windows PowerShell, `npm.cmd` works if script policy blocks `npm.ps1`.

| Task | Additional setup |
| --- | --- |
| Open a simulator window | GTK 4.8+ development and runtime libraries, pkg-config, a C compiler and Python 3. Run `npm run setup:lvgl`. Match the GTK libraries to the Rust toolchain on Windows. See [desktop setup](../platforms/desktop-rust/README.md#build-and-run). |
| Build a desktop executable or discover C/C++ bindings | LLVM/Clang 20 and the host development headers. See [LLVM requirements](aot-guide.md#requirements). |
| Build ESP32-S3 firmware | Follow [firmware setup](../CONTRIBUTING.md#set-up-the-firmware-toolchain). The [shared toolchain guide](shared-toolchain.md) explains how to inspect or reuse an existing installation. |

Open the checkout in your editor. The [workspace manifest](../silicts.json) discovers examples and their entry points. The [schema](spec/silicts.schema.json) provides offline completion. Run `npm run prepare` after moving the checkout to refresh local editor paths. `npm run typecheck` checks the workspace using the project's type rules.

Use [concrete numeric types](numeric-types.md) such as `int`, `u8`, `f32` and `f64`. Floating expressions normally use `f32`. The [strict source rules](sound-types.md) exclude `number`, `any` and `unknown`. Check [language support](feature-status.md) before adapting a TypeScript library.

## Compile and test your own package

Choose a board ID from `targets`, or pass a [custom board JSON file](board-and-driver-guide.md) to `--target`. The default is `desktop`. Rebuild after changing a board, source file, style or asset. The simulator reads the compiled package and keeps its selected target.

```sh
node tools/silicts.mjs targets
node tools/silicts.mjs build examples/counter/src/main.ts --target uvm-esp32s3-reference -o out/counter.uvm
node tools/silicts.mjs inspect out/counter.uvm
node tools/silicts.mjs run out/counter.uvm --headless --click 3 --click 3 --click 4
```

`inspect` validates the package and prints its configuration without starting the application. The last command prints a JSON snapshot at startup and after each click. In [Counter](../examples/counter/src/app.tsx), IDs 3, 4 and 5 mean Increase, Decrease and Reset. The sequence above gives counts **0, 1, 2, 1**. Look up the IDs again if you change the widget tree. See the [host protocol](spec/host-protocol-v1.md) for the underlying frames.

For a display-free app, try the [GPIO startup example](../examples/headless/src/main.ts).

```sh
npm run build:headless
node tools/silicts.mjs run out/headless.uvm
node tools/silicts.mjs run out/headless.uvm --gui
```

The first run prints the startup snapshot and exits. The second opens the inspector so you can change simulated inputs. Pending timers or Promise jobs can keep other headless applications running. Use `--budget N` to limit instructions per command or Ctrl+C to stop a run.

The CLI builds the Rust hosts with Cargo as needed. `--runtime PATH` or `UVM_RUNTIME` selects a prebuilt command-line host for inspection and headless runs. `--simulator PATH` or `UVM_SIMULATOR` selects a prebuilt GUI.

## Interactive examples

- **Preview a display.** Run `node tools/silicts.mjs run out/counter.uvm --display 240x240`. The preview size changes the logical viewport. Zoom changes only its presentation. **Save preview** stores overrides beside the package. **Package preview** restores the compiled size for this session. Compare [Counter’s explicit SPI and I²C wiring](../examples/counter/src/main.ts) with [Display’s board defaults](../examples/display/src/main.ts). See [display controls](../platforms/desktop-rust/README.md#window-and-display).
- **Trace a pin.** Run `npm run build:peripherals`, then `node tools/silicts.mjs run out/peripherals.uvm`. Toggle GPIO6 in **GPIO**, wait for confirmation and press **Read input and drive LED**. GPIO7, the sample count and the console should update. Try `npm run sim:gpios` for [`attachInterrupt` and peripherals](gpios-guide.md), or `npm run sim:encoder` for [quadrature loopback](encoder-guide.md).
- **Echo bytes.** Run `npm run build:serial`, then `node tools/silicts.mjs run out/serial.uvm`. On Linux, open the PTY shown in **Serial**. With an installed Windows virtual pair, append `--serial UART1=COM11:COM12` and open COM12 at 115200 baud, 8N1. Substitute your own pair. See [serial setup](serial-guide.md).
- **Exercise error recovery.** Run `npm run build:exceptions`, then `node tools/silicts.mjs run out/exceptions.uvm`. Compare the caught and uncaught handlers, check their cleanup messages and reset the application. See [error handling](error-handling.md).
- **Choose audio devices.** Run `node tools/silicts.mjs run --list-audio-devices`. Pass `--audio-input` and `--audio-output` with the reported IDs on a GUI run, or use `--audio silent`. Headless runs use silent audio. [Simulator audio](../platforms/desktop-rust/README.md#system-microphone-and-speaker) settings stay on the host.

To test [external assets](assets-guide.md), run `npm run build:smart-hub:package`, then `node tools/silicts.mjs run out/smart-hub.uvm --asset-cache-mib 4`. Move the `assets/` directory with the package. The default 4 MiB simulator image cache covers decoded pixels only. The default `--assets embedded` packs images and fonts into the package. Use `--assets external` for separate files.

## Compile to native code with LLVM

Use `aot` for a desktop executable and `firmware` for a microcontroller. Even a board-specific package produces a host executable when passed to `aot`.

```sh
npm run probe:aot
node tools/silicts.mjs build examples/aot/src/main.ts --target desktop -o out/aot.uvm
node tools/silicts.mjs aot out/aot.uvm -o out/aot.exe --opt 2 --emit-ir out/aot.ll
```

On Linux use `out/aot` as the output path. Select a specific Clang executable with `--clang PATH` or `UVM_CLANG`. The [AOT guide](aot-guide.md) explains how to inspect the executable, compare native and interpreted results, and read the generated LLVM IR.

## Project build settings

In an application's `silicts.json`, put shared firmware settings under `build`. Keep `target`, `assets`, `numericWarnings` and `warningsAsErrors` at the top level. New projects show the default firmware flags. Omit a field to use the toolchain default. Leave `icache` unset to follow the performance profile. Set `assets` to `embedded` to include resources in the application package or `external` to build separate asset files. [Display](../examples/display/silicts.json) selects the USB console.

```json
{
	"schemaVersion": 1,
	"kind": "app",
	"name": "panel",
	"entries": ["src/main.ts"],
	"target": "ES3C28P",
	"assets": "external",
	"warningsAsErrors": false,
	"build": {
		"console": "usb",
		"coreDebugLevel": "info",
		"cpuFrequency": 240,
		"performanceProfile": "speed",
		"opt": 2,
		"usbDfuOnBoot": false
	}
}
```

For a package built from a workspace, identify the app explicitly. Use a CLI flag to override a setting for one build.

```sh
npm run build:display:package
node tools/silicts.mjs firmware out/display.uvm --project examples/display -o out/display-device --console uart
```

The `--project` argument accepts an app directory or its `silicts.json` file. Inside an app's root, the builder also reads its `build` settings automatically when the input package is inside that app. A workspace root never chooses a member implicitly. Rebuild the package after changing the board. The builder checks the project's board against the one compiled into the package.

| Field | Allowed JSON values |
| --- | --- |
| `console` | `"uart"`, `"usb"`, `"none"` |
| `coreDebugLevel` | `"none"`, `"error"`, `"warn"`, `"info"`, `"debug"`, `"verbose"` |
| `cpuFrequency` | `"highest"` or a clock in MHz supported by the target chip. See the clock table below. |
| `usbDfuOnBoot` | `true`, `false` |
| `performanceProfile` | `"baseline"`, `"speed"` |
| `icache` | `"16k"`, `"32k"` |
| `mode` | `"aot"`, `"vm"` |
| `opt` | `0`, `1`, `2`, `3`, `"s"`, `"z"` |
| `panicSites` | `"device"`, `"host"` |
| `h264Decoder` | `"esp-h264"`, `"openh264"` |

Use `"highest"` if you switch boards regularly. For an explicit clock, use a JSON number in MHz. The compiler checks it against the selected chip profile.

| Chip | Available CPU clocks (MHz) |
| --- | --- |
| ESP32, ESP32-S2, ESP32-S3, ESP32-C5 | 80, 160, 240 |
| ESP32-C2 | 80, 120 |
| ESP32-C3 | 80, 160 |
| ESP32-C6 | 80, 120, 160 |
| ESP32-H2 | 48, 64, 96 |
| ESP32-P4 | 360 |
| NXP i.MX RT1062 (Teensy 4.1) | 600 |

Explicit CLI options take precedence over project settings, followed by the builder defaults. Normal compatibility checks apply to the merged options. For instance, the internal USB console and USB DFU cannot both use the same PHY. The [schema](spec/silicts.schema.json) describes the available fields. Raw command strings, install actions, output paths, test and profiling switches and machine-specific serial ports stay outside the shared build configuration.

## Firmware options

After [toolchain setup](../CONTRIBUTING.md#set-up-the-firmware-toolchain), build and verify the display-free GPIO workbench. The reference profile describes [specific example wiring](../hardware/boards/uvm-esp32s3-reference.json). Check the pins and memory against your hardware before flashing.

```sh
npm run build:gpios:package
node tools/silicts.mjs firmware out/gpios.uvm -o out/gpios-device --setup --console usb
node tools/verify-firmware.mjs out/gpios-device
node tools/upload-firmware.mjs --directory out/gpios-device --port COM45 --dry-run
```

`--setup` allows the first build to fetch dependencies. Omit it for subsequent offline builds. If supplied, a firmware `--target` must match the packaged board. Keep the complete output directory for [uploading](firmware-guide.md#upload-an-existing-build). The dry run leaves the device untouched. To flash, substitute your port and remove `--dry-run`.

| Build option | Effect |
| --- | --- |
| `--mode aot` | Default native build. `--mode vm` selects interpreter firmware. |
| `--console uart` | Default UART0 at 115200 baud. Use `usb` for native USB Serial/JTAG or `none` to disable the application console. Both alternatives release UART0. |
| `--core-debug-level info` | Default core logging. Also accepts `none`, `error`, `warn`, `debug` or `verbose`. |
| `--cpu-frequency highest` | Use the highest clock in the selected chip profile. For a fixed clock, pass its MHz value, such as `--cpu-frequency 120` on ESP32-C6. |
| `--usb-dfu-on-boot enable` | Disabled by default. Requires UART or no console and excludes Arduino builds. |
| `--performance-profile speed` | Trades internal RAM for a larger instruction cache and changes optimization settings. Check [profile tradeoffs](firmware-guide.md#firmware-performance-profiles) before switching from `baseline`. |

Changing upload ports leaves console routing unchanged. Rebuild and reflash to change these settings. See [firmware diagnostics](debugging-and-profiling.md) for `--profile`, test builds and mapping a serial trace to source lines.

## Native libraries

Use `npm run sim:native-callback` to try a [synchronous C++ callback into TypeScript](../examples/native-callback/README.md). To build for ESP32-S3, follow the [binding walkthrough](native-binding-walkthrough.md). A binding needs a compatible implementation for each target. Pass `--target host --target esp32s3` to `bind` when your source supports both.

For [Arduino libraries](native-libraries-guide.md), include `--arduino` when installing the ESP tools. An application using [TFT_eSPI](../examples/tft-espi) owns the panel directly. Leave LVGL off that panel. Use only trusted native libraries. Their compiled code executes outside the interpreter's instruction budget.

## Tests

| Command | Coverage |
| --- | --- |
| `npm run typecheck` | SDK and example source types |
| `npm run test:aot` | Host AOT integration |
| `npm run test:managed-libraries` | Native library installation, snapshots, Arduino sources and example projects |
| `npm test` | Type checking, Cargo workspace builds and tests, then Node integration tests |
| `npm run test:gui` | Separate GTK smoke tests requiring a graphical desktop. The serial test explicitly uses TCP. |

## Architecture and organization

| Source | Responsibility |
| --- | --- |
| [Compiler](../compiler) and [SDK](../sdk) | Type and resource checks, code generation and application APIs |
| [Runtime](../runtime) and [AOT](../aot) | Package verification, interpreter execution, LLVM generation and native interfaces |
| [Hardware](../hardware) and [ESP32-S3](../platforms/esp32s3) | Chip capabilities, board defaults, native driver packages and physical I/O |
| [Desktop](../platforms/desktop-rust) and [LVGL](../platforms/lvgl) | GTK presentation, simulated peripherals and shared widget rendering |
| [Tools](../tools) and [specifications](spec) | Build and inspection commands, package and protocol contracts |

## Prototype limits

The simulator loads `.uvm` packages. It cannot execute firmware images or establish device timing, electrical behavior or memory headroom. Check [linked features](firmware-features.md) and [memory use](firmware-guide.md#board-memory-and-build-size-report) on a matching build, then test on the board.

Async callbacks resume on the owning thread. Use [threads](thread-guide.md) for separate workers. Review [watchdog behavior](system-guide.md) and [memory limits](memory-stability.md) for long-running applications. Package validation catches malformed data, but a checksum cannot establish who produced a package. Run only applications and native dependencies you trust.
