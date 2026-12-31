<h1 align="center">
  <img src="docs/assets/silicts.svg" alt="" width="88" height="88"><br>
  SilicTS
</h1>

**Build embedded interfaces with TSX and compile your TypeScript application to native machine code.**

SilicTS aims to make building a touchscreen app for a microcontroller as
straightforward as building a web interface. Describe your layout and style
the controls in TSX. Write a TypeScript handler for a tap or a new sensor
reading. When the handler changes state, SilicTS updates the native LVGL
widgets that depend on it. You can leave touch coordinates and redraws to
the UI layer.

The same TypeScript application can read sensors, control hardware or serve
a web dashboard. LLVM compiles it ahead of time, so the chip runs native
code without a JavaScript engine or bytecode interpreter.

**Our performance goal is to match hand-written C++ or Rust on the same hardware.**
We prioritize execution speed, then RAM use, then flash size. SilicTS is
experimental and supports a [strict subset of TypeScript](docs/feature-status.md).
The firmware toolchain currently targets **ESP32-S3**. We plan to support
most embedded platforms over time.

[Run the counter](#quick-start) · [Build firmware](#set-up-the-firmware-toolchain) · [Device benchmarks](#performance-on-the-esp32-s3) · [Documentation](docs/README.md)

## A touchscreen in TSX

In this simplified [counter](examples/counter/src/app.tsx), one tap changes a
single value. Both labels update automatically.

```tsx
import { View, Text, Button, state } from '@silicts/ui';

export function App() {
	const count = state(0);
	return (
		<View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8 }}>
			<Text style={{ fontSize: 32 }}>Count: {count.value}</Text>
			<Text>Double: {count.value * 2}</Text>
			<Button onClick={() => count.value++}>Increase</Button>
		</View>
	);
}
```

The [entry point](examples/counter/src/main.ts) handles display and touch
wiring separately. You can preview the screen in the desktop simulator
and use the same component on the device. For a larger example, explore
[Widgets](examples/widgets/README.md) with tabs, charts and an on-screen keyboard.

## Compilation and execution

The compiler checks your source against the selected board and produces a typed
`.uvm` package. You can run that package on your computer or compile it to
firmware for the board.

```mermaid
flowchart TD
    Source["TypeScript / TSX"] --> Compiler["SilicTS compiler"]
    Board["Board JSON + driver definitions"] --> Compiler
    Library["Your C / C++ library"] --> Bind["silicts bind (FFI)"]
    Bind -->|"TypeScript functions"| Compiler
    Bind -->|"C++ wrapper + library source"| Native["C / C++ compiler"]
    Compiler --> Package["app.uvm"]
    Package --> AOT["LLVM ahead-of-time compiler"]
    AOT --> Code["Native machine code"]
    Code --> Link["Target platform linker"]
    Native --> Link
    Drivers["Selected native drivers + runtime support"] --> Link
    Link --> Firmware["Native firmware for the selected board"]
    Package --> Interpreter["uVM interpreter"]
    Native -->|"shared library, host target"| Interpreter
    Interpreter --> Simulator["Desktop simulator"]
```

A C or C++ library is optional. `silicts bind` reads its header and generates the
TypeScript functions and a small C++ wrapper. The firmware links the wrapper and the
library. The simulator loads the same code as a shared library when the library
supports the desktop. See [how the binding works](docs/native-binding-walkthrough.md).

For example, after [installing the toolchain](#set-up-the-firmware-toolchain),
build the [ESP32-S3 benchmark](examples/benchmark/README.md) for the ES3C28P board.

```sh
node tools/silicts.mjs build examples/benchmark/src/extended.ts --target ES3C28P -o out/extended.uvm
node tools/silicts.mjs firmware out/extended.uvm -o out/extended-device --performance-profile speed --console usb --setup
```

The application binary is `out/extended-device/firmware.bin`. Keep the full
directory for [uploading](#build-reference-firmware-and-bind-native-libraries).
Building alone leaves the board unchanged.

## Performance on the ESP32-S3

SilicTS moves work to the compiler wherever it can prove the result is safe.
For example, when a loop index is a known integer, LLVM can emit a native
bitwise AND for `i & 1`. When the compiler can identify one method implementation
across all possible receivers, it can call that method directly. Code that
depends on a runtime value retains the checks it needs.

### SilicTS and C++

The same small programs exist in SilicTS and in C++. Both ran on the same ES3C28P at
240 MHz, C++ with `-O2` and SilicTS with the speed profile. Each number is the median
time for one operation, and lower is better.

| Work | C++ | SilicTS |
| --- | ---: | ---: |
| Call a small function | 47 ns | 106 ns |
| Call a method that changes a `#private` field | 43 ns | 122 ns |
| Return a new object and read its fields | 64 ns | 104 ns |
| One step of a PID controller | 453 ns | 659 ns |
| Choose one of six texts in a `switch` | 775 ns | 167 ns |
| Read a value from a `Map` with 256 entries | 200 ns | 151 ns |
| Add an entry to a growing `Map` | 4,505 ns | 592 ns |
| Build the text `v=17 t=170` | 5,289 ns | 6,982 ns |
| Parse 1 KB of JSON into a typed object | 90,545 ns | 23,086 ns |
| Read one element of a number list in a loop | 13 ns | 45 ns |
| Read two fields of each object in a list | 35 ns | 1,312 ns |
| Call the functions of a list | 109 ns | 3,657 ns |

- C++ is faster at the smallest operations. SilicTS checks each list index and stops the
  program at an error, and C++ does not.
- The last two rows show the largest gaps. The compiler does not yet read objects or
  functions out of a list without a runtime call. This is the next work.
- The C++ side uses `std::string` and `std::unordered_map`. Its JSON reader is a small one
  that was written for this comparison, so other C++ libraries give other times.

The programs are [functions.ts](examples/benchmark/src/functions.ts),
[calls.ts](examples/benchmark/src/calls.ts), [main.ts](examples/benchmark/src/main.ts) and
[extended.ts](examples/benchmark/src/extended.ts). [The notes](examples/benchmark/floors/suites.md)
describe the C++ versions and their build settings.

### What single optimizations gain

These measurements compare **two SilicTS builds** on an ES3C28P using the
speed profile. Each row shows the median time per operation, including loop
overhead, before and after the named optimization.

| Workload | Optimization | Before | After |
| --- | --- | ---: | ---: |
| [Local callback counter](docs/plans/es3c28p-typed-checks.md#native-bitwise-operations-in-calls) | Native bit masks with callback inlining | 10.780 µs | 0.142 µs |
| [Read-only method with 12 possible overrides](docs/plans/es3c28p-typed-checks.md#native-receivers-and-telemetry) | Select the arithmetic inputs at construction | 24.874 µs | 0.744 µs |
| [Parse a complete 22-field JSON record](docs/plans/es3c28p-typed-checks.md#native-receivers-and-telemetry) | Compiled field runs, numeric conversion and inline short strings | 112.563 µs | 81.547 µs |
| [Guard and return an object](docs/plans/es3c28p-typed-checks.md#native-receivers-and-telemetry) | Inline the guard and reuse the caller's arguments | 17.754 µs | 10.405 µs |

Static internal RAM stayed the same in these comparisons. The method
benchmark used 17,728 fewer flash bytes. The JSON firmware grew by 10,176
bytes. See the [measurement notes](docs/plans/es3c28p-typed-checks.md#native-receivers-and-telemetry)
for the workloads and limits. Use the simulator to check behavior and the
target board to measure speed.

## What you can build

| Application | Start here |
| --- | --- |
| Sensors and motor controls | [GPIO, interrupts, ADC, PWM and pulse counting](docs/gpios-guide.md) · [SPI and I²C drivers](docs/bus-libraries-guide.md) · [UART](docs/serial-guide.md) |
| Touchscreen interfaces | [Widgets](examples/widgets/README.md) · [Smart Hub](docs/smart-hub-guide.md) · [Images and fonts](docs/assets-guide.md) |
| Audio applications | [I²S microphone and speaker](examples/audio/README.md) · [Music player](examples/music/README.md) |
| Connected devices | [Networking](docs/networking-guide.md) · [Wi-Fi dashboard](examples/wifi-server/README.md) · [Server-rendered JSX](docs/ssr-guide.md) |
| Data logging | [Flash, SD card and eMMC](docs/filesystem-guide.md) · [Persistent storage example](examples/filesystem/README.md) |
| Concurrent work | [Async I/O](docs/async-guide.md) · [FreeRTOS threads and shared data](docs/thread-guide.md) |

Start with the [application guide](docs/application-guide.md) or
[define your own board](docs/board-and-driver-guide.md). The firmware builder
selects native drivers and subsystems from the compiled application. See
[firmware feature selection](docs/firmware-features.md) for how to check what
the linker included.

## Quick start

The [local Windows x64 preview](docs/portable-preview.md) runs a touchscreen app from an unpacked folder. With its `bin` on your PATH, run `silicts new my-counter` and then `silicts sim --project my-counter`. The preview includes the compiler, SDK and simulator. It is a development build. Firmware still uses the checkout workflow below.

[Explore the example projects](examples/README.md). Copy an app, run `silicts restore --offline` inside it and open its folder in your editor.

### Develop from source

Open the checkout in your IDE. [silicts.json](silicts.json) identifies the workspace. Each example declares its own target and entry points. Run `npm ci` once in the checkout, or `npm run prepare` after moving it, to refresh local editor paths. The [JSON schema](docs/spec/silicts.schema.json) provides offline completions for those files. The current checkout CLI still takes an explicit entry and board.

To run the desktop simulator, install Node.js 22+, Rust 1.95+ with Cargo,
the host's native linker, GTK 4.8+ development and runtime libraries,
pkg-config, a C compiler and Python for setup. On Windows, match the GTK
libraries to the Rust toolchain (MSVC or GNU) and make the GTK DLLs
available at launch. See the [native simulator setup guide](platforms/desktop-rust/README.md#build-and-run).

From the repository root:

```sh
npm install
npm run setup:lvgl
npm run build:counter
npm run sim:counter
```

On Windows PowerShell, use `npm.cmd` in place of `npm` if the system execution policy blocks `npm.ps1`. No execution-policy change is needed.

Open this repository folder in VS Code. The root `tsconfig.json` includes SDK source and declarations for global `console.log`/`console.error`, `@silicts/core`, `@silicts/ui`, `@silicts/display`, `@silicts/touch`, `@silicts/hardware`, and `@silicts/target`, plus the examples and hardware descriptions. Its path mappings resolve hardware, display, and touch imports to local SDK source modules. Run `npm run typecheck` to check the same project from the command line. These APIs do not need separate npm installations. Compiling also checks the supported language subset.

The simulator opens a native window. Increase, Decrease, and Reset invoke bytecode handlers in the Rust process. The two dependent text widgets update without rebuilding the widget tree. The Runtime, GPIO, Wiring, and Serial inspector tabs show execution state, simulated pin levels, compiled wiring, and UART connections. Application logs appear in the always-visible **Console** pane at the bottom; drag its divider to resize it. The counter records `Counter application started` there on startup. The simulator's reset control remounts the entire application. Close the window to release its in-process VM and serial workers.

The counter builds for `uvm-esp32s3-reference` and demonstrates explicit custom display wiring: its entry opens SPI2 using target pin aliases, selects the ST7789 driver, and connects a 320×240 display. The [Hosyond example](examples/display/README.md) demonstrates board-default display and touch setup. The simulator uses the counter's compiled configuration and displays the fixed build target. Display controls let you explicitly preview another size; Apply resizes the display and Rotate swaps dimensions. Changing the preview preserves application state and widgets.

Display presets include 240×240, 320×240, 480×320, 480×480, 800×480, and 1024×600. Custom dimensions range from 1 to 4096 per axis. Hardware profiles identify declared resources; the desktop host simulates GPIO levels but does not emulate CPU, memory, electrical peripherals, or device timing. The RGB565 buffer estimate is `width × height × 2` bytes for one full buffer, not total application memory.

The device rectangle keeps the selected logical resolution inside the larger preview workspace. Application font sizes use display pixels, independently of desktop DPI scaling. The counter fits 240×240 and 320×240 displays; switching resolutions does not automatically shrink arbitrary application layouts. After changing application styles, rebuild the `.uvm` package before reopening it.

The simulator defaults to **1× · native pixels**, with a visible display frame and one simulated pixel per device pixel at the scale reported by GTK/GDK. Choose **2×**, **4×**, or **Fit** to change presentation scale; oversized native/enlarged previews scroll. Window resizing preserves pixel scale unless Fit is selected. Zoom affects neither the application resolution nor its compiled hardware configuration; see [display presentation](platforms/desktop-rust/README.md#window-and-display) for HiDPI details.

Use **Save preview** to store explicit preview overrides next to the package as `NAME.simulator.json`; zoom is session-only. **Package preview** restores the compiled dimensions for the session. CLI dimensions take precedence over compatible saved overrides, which take precedence over package dimensions. Legacy settings do not silently replace new package defaults. GUI smoke tests ignore saved settings and do not write them.

The `run` command builds the Rust simulator with Cargo automatically. Select a prebuilt GUI with `UVM_SIMULATOR` or `--simulator PATH`. `UVM_RUNTIME`/`--runtime PATH` select the command-line runtime for inspection and headless execution; interactive GUI execution uses the linked VM library.

## Display and touch

Create a touch controller and attach it to the display in the application entry:

```ts
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { render } from '@silicts/ui';
import { App } from './app';

const touch = createTouch({});
const display = createDisplay({ width: 320, height: 240, rotation: 90, touch });
render(App, { display });
```

The build target supplies default drivers and wiring. Desktop uses virtual devices;
the reference board uses ST7789 and an inactive touch handle; Hosyond uses ILI9341
and FT6336G. Explicit driver and bus configuration remain available. Use
`createTouch({ driver: 'none' })`, or omit `touch` from `createDisplay`, to disable physical
touch in new packages. Simulator mouse input, and console touch injection in the
simulator or `--test-mode` firmware, still work.

Optional `rotation` selects 0, 90, 180 or 270 clockwise degrees. Touch
coordinates follow automatically. Width and height describe the final logical
viewport. Panel mounting and color settings come from board defaults. The
physical FT6336G driver supports single-contact button and slider input at
240×320 or 320×240. See the [display and touch guide](docs/display-touch-guide.md)
for explicit wiring and the [ES3C28P example](examples/display/README.md)
for board defaults.

## ES3C28P microphone and speaker

The canonical LCDWIKI board target is `ES3C28P`; the previous `hosyond-esp32s3-2.8cap` ID remains an alias. Its selected ES8311 package supports buffered mono I2S recording/playback through `@silicts/audio`. Run `npm run build:audio`, then `npm run upload:audio` for the COM46 USB example. Unused audio stays out of firmware dependencies. See the [audio API and board wiring](docs/audio-guide.md).

## Native widgets demo

Run `npm run sim:widgets` for the [Widgets demo](examples/widgets/README.md), a TSX
adaptation of LVGL's Profile, Analytics, and Shop pages. Reusable controls in
`@silicts/widgets` provide native text editing and keyboard input, dropdowns,
switches, calendars, charts, gauges, scrolling, and tabs. The layout reads the
selected display's dimensions; small displays use vertically scrolling cards.
See the [widget SDK guide](docs/widgets-guide.md) for properties and bounds.

Firmware dependencies follow the compiled package: a headless program omits the
SilicTS LVGL renderer, fonts, and display/touch drivers; a program without networking
omits its network adapter. The build prints the selected features and records them
in `firmware.json`. Some drivers remain grouped, and native libraries retain their
own dependencies; see [firmware feature selection](docs/firmware-features.md).

## Compile to native code with LLVM

With LLVM/Clang 20 and the native linker for your Rust host installed:

```sh
node tools/silicts.mjs build examples/aot/src/main.ts --target desktop -o out/aot.uvm
node tools/silicts.mjs aot out/aot.uvm -o out/aot.exe --opt 2 --emit-ir out/aot.ll
node tools/aot-probe.mjs
node tools/benchmark-aot.mjs
```

On Linux, use an executable path without `.exe`. Select Clang through `--clang PATH` or `UVM_CLANG`. Generated LLVM functions use native calls, branches and proven scalar arithmetic while preserving value management, exception behavior, GPIO/UART operations, and explicit limits. Unlimited native execution uses bounded cancellation/watchdog checkpoints; explicit instruction budgets retain exact per-instruction checks. The native executable uses the [binary host protocol](docs/spec/host-protocol-v1.md) for headless execution. The GTK simulator continues interpreting `.uvm`, and its execution path is unchanged by native firmware optimization.

The [AOT guide](docs/aot-guide.md) explains toolchain setup, native execution, comparison tests, and benchmarks. Desktop benchmark results do not measure microcontroller performance.

## Set up the firmware toolchain

These instructions set up the **ESP32-S3** toolchain. Automatic downloads
are currently available on **Windows x64**. Install these prerequisites first.

- Node.js 22 or newer.
- Rust 1.95 or newer with Cargo and the MSVC host toolchain.
- Git and Python 3.10 or newer, available on `PATH`.
- Visual Studio Build Tools with the **Desktop development with C++** workload, including the Windows SDK.

From the repository root, install project dependencies and download the pinned ESP32-S3 tools:

```powershell
npm.cmd install
node tools/setup-esp.mjs --install
```

`npm.cmd run setup:firmware` runs the same toolchain download command.

Setup fetches ESP-IDF 5.5.1, Espressif Rust 1.97.0.0, Espressif LLVM 20.1.1, Xtensa GCC 14.2.0, and supporting build tools. On Windows, a new checkout shares installed tools under `%LOCALAPPDATA%\SilicTS`. Existing local installations can [import their verified tools offline](docs/shared-toolchain.md). Setup leaves the system `PATH` unchanged. A fresh installation requires Internet access. Add `--arduino` to the setup command when using Arduino native-library bindings.

For the **first firmware build**, also pass `--setup` so the build can fetch its Rust crate dependencies and prepare LVGL when GUI support is selected. This example builds the display-free GPIO workbench:

```powershell
node tools/silicts.mjs build examples/gpios/src/main.ts --target uvm-esp32s3-reference -o out/gpios.uvm
node tools/silicts.mjs firmware out/gpios.uvm -o out/gpios-device --setup
```

Subsequent builds reuse the cache and use offline Cargo resolution:

```powershell
npm.cmd run build:gpios
```

The output directory contains `firmware.elf`, `firmware.bin`, the bootloader and partition table, `firmware-merged.bin`, and an upload manifest. These commands build firmware without flashing a device. GTK is required for the desktop simulator, not for this firmware-only build. Other hosts or existing custom installations can select tools using the `UVM_ESP_*` paths described in the [firmware guide](docs/firmware-guide.md) and [setup script](tools/setup-esp.mjs).

Select the application console when building firmware with `--console uart|usb|none`:

| Option | Logs (console commands only in test and profiling builds) |
| --- | --- |
| `uart` (default) | UART0, TX GPIO43 / RX GPIO44, 115200 baud, 8N1 |
| `usb` | Native USB Serial/JTAG, matching the earlier USB-console behavior |
| `none` | Application console disabled; UART0 is available to the application |

For example, retain the earlier native USB console with `node tools/silicts.mjs firmware out/gpios.uvm -o out/gpios-device --console usb`. UART mode reserves UART0 and GPIO43/44; conflicting application or native-library declarations are rejected. USB and none modes release those UART resources. The selected mode applies to both AOT and VM firmware and is recorded in the build manifest. Changing it requires rebuilding and uploading the firmware; upload port selection does not change the console route.

Additional firmware options apply to both execution modes:

| Option | Values and default |
| --- | --- |
| `--core-debug-level` | `none`, `error`, `warn`, **`info`**, `debug`, `verbose`; controls native core logging |
| `--cpu-frequency` | **`highest`**, `80`, `160`, `240`; `highest` selects 240 MHz on the current ESP32-S3 boards |
| `--usb-dfu-on-boot` | `enable`, **`disable`**; enables the USB DFU runtime interface when requested |

```powershell
node tools/silicts.mjs firmware out/gpios.uvm -o out/gpios-device --console uart --core-debug-level info --cpu-frequency highest --usb-dfu-on-boot disable
```

DFU enablement lets a host request a restart into the ESP32-S3 ROM DFU downloader. It requires `--console uart` or `--console none` and currently excludes Arduino-library builds. Its USB interface is separate from a serial COM console; the existing COM uploader continues using esptool. Rebuild and upload to change these settings. See [firmware options and DFU behavior](docs/firmware-guide.md#core-debug-level-cpu-clock-and-usb-dfu) for dependency setup, limits, and validation status.

## Build reference firmware and bind native libraries

```sh
node tools/silicts.mjs firmware out/counter.uvm --target uvm-esp32s3-reference -o out/counter-firmware --setup
node tools/silicts.mjs add arduino TFT_eSPI
node tools/silicts.mjs build examples/tft-espi/src/main.ts --target uvm-esp32s3-reference -o out/tft-espi.uvm
node tools/silicts.mjs firmware out/tft-espi.uvm -o out/tft-firmware --setup
```

The firmware command creates an ESP-IDF ELF, application binary and merged flash image. LLVM AOT is the default; `--mode vm` builds the interpreter variant. `--setup` provisions the pinned toolchain under the repository cache on Windows x64, without global installation. It never flashes a device. The board is inferred from the compiled package; an explicit firmware `--target` must match it. The reference profile uses 8 MiB flash and 8 MiB octal PSRAM; `hosyond-esp32s3-2.8cap` uses 16 MiB flash and 8 MiB octal PSRAM. The [firmware guide](platforms/esp32s3/README.md) documents wiring, console commands and build limitations. Physical timing, wiring and display orientation still need validation on a chosen board.

To upload the configured project build, run `npm run upload:firmware` (currently `out/firmware-device` on COM45). To select another build or port, use `npm run upload:binary -- --directory out/firmware-device --port COM45`. `--directory` (or `--dir`) accepts relative or absolute paths; quote paths containing spaces. Omitting it uses `out/firmware-device`. Keep the whole generated build directory for validation, rather than copying only `firmware.bin`. Upload verifies and flashes the bootloader, partition table, application and external assets. Add `--dry-run` to inspect the upload without opening the port. Building alone never flashes hardware.

`add arduino TFT_eSPI` installs the pinned library and generates its declared TypeScript/C++ bindings. `bind HEADER --name NAME --source SOURCE` uses Clang to discover supported public APIs in other C/C++ libraries. Local bindings default to `host`; add `--target esp32s3` for ESP32-S3 firmware, or repeat `--target host --target esp32s3` for portable source supporting both. Signatures with unsupported pointers, ownership or callbacks are reported rather than guessed. LVGL is the standard display renderer; a direct TFT_eSPI application owns its display exclusively. See the [native library guide](docs/native-libraries-guide.md) and [ESP32-S3 native example](examples/native-library/README.md).

To see C++ call TypeScript, run `npm run sim:native-callback`. The [native callback example](examples/native-callback/README.md) shows how to return a value to C++ and how to update a local variable from a callback.

## Smart Hub showcase

After installing dependencies, run:

```sh
npm run sim:smart-hub
```

This builds `examples/smart-hub/src/main.ts` into a `.uvm` package and opens the Hearth dashboard. Its layout derives from the selected display's width and height; the script currently selects the Hosyond 320×240 board profile. To build and run separately, use `npm run build:smart-hub:package` followed by `node tools/silicts.mjs run out/smart-hub.uvm --gui`. `npm run build:smart-hub` additionally builds ESP32 firmware and is separate from simulation.

| Screen | Try it |
| --- | --- |
| Overview | Open a card to navigate to another screen |
| EV charging | Start/pause charging and explicitly advance 15 simulated minutes |
| Smart Home | Toggle lights, the door lock, and the music control |
| Smart Meter | Switch Today/This week to view different chart fixtures and readings |
| Climate | Change the temperature between 18° and 28° and switch eco/comfort modes |

Returning to Overview preserves the controls' state; **Reset application** restores the initial application. Hidden pages remain mounted, and the VM rejects clicks on hidden controls. Compact and larger layouts are selected during compilation from `display.getWidth()` and `display.getHeight()`. Rebuild after changing the display configuration; resizing the simulator window does not change application layout, and Fit mode changes only presentation scale.

All values and controls are simulated. Clock/date/weather and charts are fixed fixtures, music does not play audio, and charging advances only when requested. The example controls no physical devices and adds no timer. Its original artwork and interface are inspired by LVGL's Smart Hub workflow, and its widgets now render through LVGL. See the [walkthrough and source organization](docs/smart-hub-guide.md).

## Compile and test your own package

```sh
node tools/silicts.mjs targets
node tools/silicts.mjs build examples/counter/src/main.ts --target uvm-esp32s3-reference -o out/counter.uvm
node tools/silicts.mjs inspect out/counter.uvm
node tools/silicts.mjs run out/counter.uvm
node tools/silicts.mjs run out/counter.uvm --display 240x240
node tools/silicts.mjs run out/counter.uvm --headless --click 3 --click 3 --click 4
```

Headless mode prints each snapshot as one JSON line, decoded by the CLI from the runtime's binary frames ([host protocol v1](docs/spec/host-protocol-v1.md)): widget IDs, state values, changed properties, executed-instruction counts, and active subscription counts. In the supplied counter, buttons 3, 4, and 5 are Increase, Decrease, and Reset. The command above produces count values 0, 1, 2, and 1, including the initial snapshot.

For a display-free GPIO application:

```sh
npm run build:headless
node tools/silicts.mjs run out/headless.uvm
```

This example creates an output and an input, writes the output, and uses global `console.log` to record their simulated values. No logging import is needed. The CLI detects that it has neither a display nor UARTs, prints the startup snapshot, and exits without opening a window. Applications with timers stay alive until their scheduled work ends; run `npm run sim:timers` for async/await, intervals, cancellation, Date, and `timer.getMicroseconds()`. See the [async guide](docs/async-guide.md). GPIO edge callbacks are supported through `input.onChange`; see the [GPIO workbench](docs/gpios-guide.md). `inspect` validates a package and prints its configuration without executing startup. Snapshots include `application`, `gpio`, per-command `logs`, `serial`, and `serialTx`. For a generic desktop display without physical wiring, use `npm run build:desktop` and run `out/desktop.uvm`.

To keep a display-free application open in the hardware inspector, use `node tools/silicts.mjs run out/headless.uvm --gui`. This opens the diagnostic tabs and bottom Console pane without adding an application display. Input controls change virtual pin levels without rerunning startup; registered GPIO edge callbacks run on the runtime owner.

For signed quadrature encoder reading and synchronized A/B signal generation, run `npm run sim:encoder`. The [encoder guide](docs/encoder-guide.md) explains PCNT counting, RMT finite/continuous output, explicit two-wire simulator loopback and firmware driver selection. Build the custom reference-board firmware with `npm run build:encoder`.

For an interactive GPIO example:

```sh
npm run build:peripherals
node tools/silicts.mjs run out/peripherals.uvm
```

In the GPIO tab, click GPIO6's input square to toggle its level and wait for runtime confirmation. You can also focus the square and press Space or Enter. Click **Read input and drive LED** in the application display. The compiled handler reads GPIO6, writes GPIO7, updates the sampled text and counter, and records a message in the bottom Console pane. GPIO7's output square is read-only because application code owns outputs.

Pin squares show green `1` for High, slate blue `0` for Low, and a gray dash when unavailable; text labels also show the level. A click requests the opposite of the last confirmed input level, and the display changes only after acknowledgement. The peripheral inspector also supports simulated ADC/PCNT/encoder input, PWM status and explicit RMT loopback. See the [GPIO workbench](docs/gpios-guide.md) and [peripheral walkthrough](docs/application-guide.md#interact-with-peripherals) for lifecycle and console behavior.

For reusable application helpers and the GPIO SDK:

```sh
npm run build:modules
node tools/silicts.mjs run out/modules.uvm
```

`npm run sim:modules` combines those steps. Click **Toggle LED** to call the local `toggleAndRead` helper, which calls the SDK's `toggle(pin)` and reads back GPIO7. The output square, text, and Console update together. Both the local helper and [SDK implementation](sdk/hardware/src/gpio.ts) execute as compiled bytecode; only the final GPIO read/write crosses the VM's native binding boundary. See the [modules guide](docs/modules-guide.md) and [example source](examples/modules/src/main.tsx).

For UART send/receive:

```sh
npm run build:serial
node tools/silicts.mjs run out/serial.uvm
```

The display-free serial example opens the simulator so its endpoints remain available. On Linux/POSIX, it creates a PTY automatically; open the **Monitor device** path shown in the **Serial** tab in a serial terminal. On Windows, select an installed virtual COM pair. Type bytes to receive the application's echo; `serial.onData((buffer) => { ... })` receives the chunk directly, echoes it with `serial.write(buffer)`, and logs `buffer.length` in Console.

For an existing virtual COM pair such as COM11 ↔ COM12, run `node tools/silicts.mjs run out/serial.uvm --serial UART1=COM11:COM12`, then open COM12 in PuTTY's **Serial** mode at 115200 baud, 8N1, no flow control. The Rust host opens COM devices directly; no pyserial installation is needed. Windows `auto` waits for pair selection and buffers startup output; it never falls back to TCP or opens an arbitrary physical port. See the [Windows setup steps](docs/serial-guide.md#connect-through-windows-com-ports) for the separate driver dependency. TCP is available only through an explicit `--serial UART1=tcp:PORT`. Explicit `--headless` still prints snapshots and exits; display-free packages without UARTs keep their original automatic headless behavior.

`console.log(...values)` and `console.error(...values)` join supported values with spaces into bounded log entries. Error-level messages appear in red and do not themselves stop execution. Messages and aligned severity are returned as `logs`/`logLevels`, not raw stdout lines. UVM4 also formats restricted Error values; format placeholders and general object inspection are unsupported. See [logging](docs/application-guide.md#logging).

For caught errors and panic recovery:

```sh
npm run build:exceptions
node tools/silicts.mjs run out/exceptions.uvm
```

**Catch an error** demonstrates `throw new Error(...)`, `try/catch/finally`, and `console.error` while the application continues. **Throw uncaught error** runs its `finally` block before panicking the application, displays the reason in Console, releases active resources, and keeps **Reset application** available. Both handlers log their cleanup. Startup failures also produce a diagnostic snapshot; reset may fail again if startup throws unconditionally. Only explicit throws are catchable; compiler errors and fatal VM/resource limits bypass application catch/finally. See the [error-handling guide](docs/error-handling.md).

For bundled images and icons:

```sh
npm run build:assets
node tools/silicts.mjs run out/assets.uvm
```

Keep source PNGs in an `assets/` folder or another convenient directory, import them with `import logo from './assets/logo.png'`, and use `<Image source={logo} fit="contain" style={{ width: 64, height: 64 }} />`. Only referenced images are compiled. `--assets embedded` is the default and produces a self-contained package. `--assets external` produces a UVM8-or-newer manifest with compiled pixel files in `assets/` beside the package (RGBA8 for desktop builds, the RGB565 panel format for board targets); move both together. The simulator reads image data only when needed and uses a bounded image cache, independent of storage mode.

```sh
node tools/silicts.mjs build examples/smart-hub/src/main.ts --assets external -o out/smart-hub.uvm
node tools/silicts.mjs run out/smart-hub.uvm --asset-cache-mib 4
```

The cache defaults to 4 MiB of RGBA pixels; the Runtime inspector shows occupancy. Hidden unused images can be evicted, and an oversized visible working set reports an error. This budget excludes LVGL draw buffers, fonts, widget storage, and GTK/compositor overhead. Image sources/styles remain static; application-imported fonts, audio, SVG, JPEG, animation, and general application file APIs remain future work. See the [assets guide](docs/assets-guide.md) for storage limits, relocation, and fit modes.

The custom reference profile is example hardware, not a claim about a purchased board. Its pin aliases and default wiring are in [hardware/boards/uvm-esp32s3-reference.json](hardware/boards/uvm-esp32s3-reference.json); see [hardware configuration](hardware/README.md) for SPI, I2C, GPIO capabilities, and validation rules. Select targets during `build`; the simulator cannot rebind an existing package to another target.

The simulator loads **the compiled `.uvm` package**, independently of its source file. The native Rust host links the portable VM for instructions and callbacks, while separate host modules render widgets and transport serial bytes. This is an application simulator, not an ESP32 emulator: it cannot run ESP32 firmware `.bin`/ELF images or validate hardware timing, electrical behavior, PSRAM behavior, or physical display performance.

## Tests

```sh
npm test
npm run test:gui
cargo test --workspace
```

`npm test` builds the workspace and runs Rust host/runtime tests plus compiler and cross-language integration tests. `test:gui` runs nine native Rust GTK4 smoke tests: two counter sizes, the display-free hardware inspector, peripherals, serial, exceptions, assets, Smart Hub, and modules. They exercise VM events, preview rendering, reset and cleanup; serial smoke explicitly selects TCP. Rust integration tests also run compiled Smart Hub journeys, GPIO, panic/recovery, and binary serial callbacks in process. Module integration tests check SDK source changes, call ordering, recursion limits, cross-call exceptions, and transitive binding effects. Native GUI smokes require a graphical desktop; window-free tests render actual LVGL pixels, verify bounded RGB565 flushes, and check layout, text, image compositing, progress, and hit testing. GTK presentation tests blit those pixels to offscreen Cairo surfaces. Real PTY tests run on POSIX. Actual COM/PuTTY validation requires an installed compatible virtual pair. The archived Python tests remain optional historical comparisons.

## Implemented language boundary

SilicTS checks a [strict TypeScript subset](docs/sound-types.md) before
generating code. Use [global numeric types](docs/numeric-types.md) such as
`int`, `u8`, `u64`, `f32` and `f64`. Floating expressions normally use `f32`.
Choose `f64` for binary64 precision. TypeScript and TSX no longer accept
`number` annotations. Give an ambiguous binding an explicit type.

- **Language and libraries.** See [modules](docs/modules-guide.md),
  [source libraries](docs/libraries-guide.md), [classes and inheritance](docs/classes-guide.md),
  [collections and iterators](docs/collections-guide.md), [bounded BigInt](docs/bigint-guide.md)
  and [build-time regular expressions](docs/regexp-guide.md). The
  [feature tracker](docs/feature-status.md) lists supported APIs and restrictions.
- **Application entry.** Build the `.ts` or `.tsx` entry that sets up hardware.
  Call `render(App, { display })` for a GUI. The compiler expands the component
  tree at build time. Components mount once and reactive bindings track the
  state they read. Headless applications can omit the display entirely.
- **Execution.** Async callbacks resume on their owner thread. Use
  [`@silicts/thread`](docs/thread-guide.md) for separate workers. The builder
  calculates their stack sizes. See [execution and watchdogs](docs/system-guide.md)
  and [memory limits](docs/memory-stability.md).
- **Build format.** `silicts build` produces a typed [UVM39 package](docs/spec/package-v39.md).
  The host verifies the package and generates [ABI v10 native code](docs/spec/aot-abi-v10.md)
  for the default firmware build. The type proof table stays on the host.
  Rebuild older packages from source.

Use `node tools/silicts.mjs` for the CLI, `@silicts/*` for SDK imports and
`@silicts-libs/*` for generated native-library modules. `tools/uvm.mjs` remains
a CLI alias. See the [project vision](docs/vision.md) for the longer-term design.

## Architecture and organization

The [compilation diagram](#compilation-and-execution) shows how the compiler, simulator and firmware builder fit together.

| Directory | Responsibility |
| --- | --- |
| `compiler/` | Type checking, supported-subset checks, expression lowering, binary emission |
| `runtime/` | Portable package reader, verifier, interpreter, state and reactive bindings; desktop protocol binary |
| `gui/` | Renderer contract and supported desktop layout semantics |
| `platforms/desktop-rust/` | Default GTK4 simulator, LVGL framebuffer presentation, in-process VM session, and serial endpoints |
| `platforms/lvgl/` | Shared retained scene, real LVGL widgets, bounded assets, and partial RGB565 flushes |
| `platforms/esp32s3/` | Reference ESP-IDF host, physical GPIO/UART/ST7789 adapters, and firmware configuration |
| `aot/` | Verified bytecode to native LLVM control flow and shared runtime ABI |
| `platforms/desktop/` | Archived Python/Tk host for implementation reference |
| `sdk/` | TypeScript module entries/helpers, module-owned resource/default/callback definitions, and native bindings |
| `hardware/chips/` | Declarative JSON chip capabilities, with legacy TypeScript compatibility |
| `hardware/boards/` | Custom target profiles, pin aliases, reservations, and default wiring |
| `hardware/drivers/` | Native driver package manifests selected during firmware construction |
| `tools/` | Build/run CLI |
| `examples/counter/` | Explicit custom SPI display wiring with imported TSX UI and optional touch |
| `examples/headless/` | Display-free GPIO and logging application |
| `examples/desktop/` | Virtual display application independent of physical wiring |
| `examples/peripherals/` | Interactive GPIO sampling, output updates, logs, and wiring inspection |
| `examples/modules/` | Local reusable functions, executable SDK toggle, and opaque GPIO parameters |
| `examples/gpios/` | GPIO/interrupt/ADC/PWM/MCPWM/PCNT/RMT workbench with interactive simulator inputs |
| `examples/buffer/` | ArrayBuffer/views, text encodings, numeric arrays, copying, and binary packets |
| `examples/serial/` | Display-free UART buffer echo with `onData` and native desktop connections |
| `examples/exceptions/` | Caught errors, visible uncaught panic, and application reset |
| `examples/assets/` | PNG imports, bundled Image widgets, fit modes, and retained image rendering |
| `examples/smart-hub/` | Five-screen dashboard with display-derived layouts, retained navigation, progress, and simulated home controls |
| `examples/widgets/` | LVGL-inspired Profile/Analytics/Shop with reusable native controls, keyboard, charts, scrolling, and tabs |
| `tests/` | Compiler, package, integration, and simulator checks |
| `docs/spec/` | Authoritative prototype binary/protocol contract |
| `docs/decisions/` | Implementation decisions and remaining work |
| `reference/moddable/` | Preserved original SDK; not linked into SilicTS |

Generated packages and firmware outputs live in ignored `out/`; Rust build output lives in ignored `target/`. Pinned LVGL and ESP toolchains use ignored `.cache/` directories. See [the firmware/LVGL/native-library decision](docs/decisions/0012-firmware-lvgl-and-native-libraries.md) for integration boundaries.

## Prototype limits

The loader checks versions, checksum, byte lengths, references, instruction encodings, exception-handler ranges, control flow, and register initialization. Runtime operations check value types and apply instruction and resource limits. This experimental interpreter is not a security-audited sandbox. CRC detects corruption and does not authenticate application packages. Signing, atomic device activation/rollback, configurable embedded heap allocation, and production scheduling remain future work.

The shared Rust/LVGL renderer supports the documented layout/style vocabulary in the GTK4 simulator and reference firmware. The desktop uses a full framebuffer; firmware flushes bounded RGB565 strips through the selected display driver. Image residency remains bounded and lazy. Native libraries execute trusted compiled code outside the VM's instruction budget; adapters must have bounded synchronous behavior and cannot be treated as sandboxed third-party code.

## Provenance and licensing

The full original Moddable checkout is preserved in [reference/moddable](reference/moddable), with its original notices and instructions. [reference/UPSTREAM.md](reference/UPSTREAM.md) records the exact baseline commit. SilicTS starts with a fresh Git history; the inherited history was archived separately before migration. The `upstream` remote remains available locally for reference.

A license has not yet been selected for new SilicTS code. Existing notices in inherited code continue to identify their original licenses; the new prototype does not copy XS implementation code.
