# SilicTS

A TypeScript/TSX platform for embedded applications, with native compilation and desktop simulation.

**Current milestone: an experimental compiler, Rust runtime, LLVM AOT backend, LVGL simulator, and ESP32-S3 reference firmware.** Compile an application to a `.uvm` binary package and test its state, event handlers, and widget updates on your computer without a microcontroller. The AOT path compiles verified packages into machine code for desktop executables or reference firmware. Native-library bindings connect supported C/C++ APIs to application modules.

Applications can start from `main.ts` or `index.ts`, import local TypeScript/TSX modules, call ordinary named helpers, and opt into a display. The GPIO SDK includes executable TypeScript functions that compile into the same package. Hardware and display modules own their static setup definitions, and UART bindings describe native methods and callbacks. Build-time targets validate declared buses, GPIOs, and UARTs. The Rust desktop host executes startup, helpers, and callbacks, simulates GPIO input/output, and exchanges UART bytes through desktop transports, including applications with no UI.

The long-term design is in [docs/vision.md](docs/vision.md). Reference firmware implements GPIO and edge callbacks, ADC, LEDC/PWM, MCPWM, PCNT, RMT, UART, and an SPI ST7789 display. The Hosyond profile adds an ILI9341 display and FT6336G single-contact touch. The [GPIO workbench guide](docs/gpios-guide.md) describes the supported peripheral subset. Electrical validation, measurements on a chosen board, and production deployment remain separate work.

For a richer interface, try the [Smart Hub showcase](docs/smart-hub-guide.md): five retained screens with warm rounded cards, bundled artwork, charging progress, home controls, energy summaries, and climate settings. The counter below remains the smallest starting example.

The [documentation index](docs/README.md) links the implementation contracts and guides. Start with the [application guide](docs/application-guide.md) for `main.ts`, optional displays, GPIO, target selection, and migration from direct TSX builds. The [modules guide](docs/modules-guide.md) covers reusable functions, executable GPIO SDK code, module-owned resource definitions, and native bindings. The [assets guide](docs/assets-guide.md) covers PNG imports, embedded/external storage, and bounded image caching. The [serial guide](docs/serial-guide.md) covers UART code and serial monitors using Windows COM pairs or Linux PTY devices.

Library foundations now include `switch`, `for...of`, `for...in`, bounded Map/Set, built-in iterators and recoverable JSON parsing; see the [collections guide](docs/collections-guide.md) and [collections example](examples/collections/main.ts). Trusted native completions support the [networking SDK](docs/networking-guide.md): Wi-Fi, TCP sockets, HTTP routing, and [HTML SSR](docs/ssr-guide.md). The [Wi-Fi dashboard](examples/wifi-server/README.md) renders JSX on the ESP32 for each request and streams packaged raw resources. Try `npm run sim:wifi-server`, then open `http://127.0.0.1:8080/`. Async resumes on its runtime owner thread; it does not create an application thread.

Language support also includes labelled `break`/`continue`, `for await...of` over supported built-in iterables, [exact bounded BigInt](docs/bigint-guide.md), and [build-time regular expressions](docs/regexp-guide.md). Regex matching runs natively on the MCU; pattern compilation stays in the build tools. These are documented subsets; custom async iterators and generator functions remain pending.

The separate [`@silicts/thread` SDK](docs/thread-guide.md) provides real desktop threads and ESP32 FreeRTOS tasks, worker-local async, synchronized `Shared<T>` values, mutexes and bounded messaging. Try `npm run sim:thread`, or `npm run build:thread` to build the [thread example](examples/thread/README.md) for the Hosyond ESP32-S3. Firmware worker stack sizes are calculated by the builder; applications do not specify them.

## Compilation and execution

The [filesystem SDK](docs/filesystem-guide.md) provides Promise-based file operations over board-defined flash, SD-card and eMMC drives. The [persistent storage example](examples/filesystem/README.md) shows mounting, bounded binary I/O and a saved run counter. Filesystem firmware support is selected independently of display and networking; mounting never formats storage automatically.

Track supported language features and remaining work in the [feature implementation tracker](docs/feature-status.md), with separate implemented, partial, and not-yet-implemented statuses.

Reusable source libraries now support objects/arrays, generic functions, imported initialization, classes with inheritance/private members/accessors, and modern TypeScript decorators. Start with `npm run sim:libraries` or `npm run sim:classes`, then read the [source-library guide](docs/libraries-guide.md), [class guide](docs/classes-guide.md), and [SPI/I2C driver guide](docs/bus-libraries-guide.md). These features compile through the shared interpreter/LLVM path; they do not provide full npm or JavaScript compatibility.

SilicTS is the platform name. **uVM** remains the name of the intermediate bytecode format and its interpreter, and compiled packages keep the **`.uvm`** extension.

Custom boards use JSON references and native drivers are selected during the build. See the [board and driver guide](docs/board-and-driver-guide.md) to create a board, install a driver, and build firmware without adding board-specific compiler code. The firmware retains static native transfers and includes only application-selected drivers.

```mermaid
flowchart TD
	Source["TypeScript / TSX"] --> Compiler["SilicTS compiler"]
	Board["Selected board JSON + driver packages"] --> Compiler
	Compiler --> Package["app.uvm"]
	Package --> Interpreter["uVM interpreter"]
	Interpreter --> Simulator["Desktop simulator"]
	Package --> AOT["LLVM AOT compiler"]
	AOT --> Native["Native executable / firmware"]
	Drivers["Selected native driver implementations"] --> Native
```

Both execution paths validate the `.uvm` package before use. The simulator executes its bytecode; the AOT path translates it through LLVM IR into machine code linked with runtime and platform support. The interpreter also supports headless execution and optional interpreter-based firmware.

Use `node tools/silicts.mjs` for the CLI, `@silicts/*` for SDK imports, and `@silicts-libs/*` for generated native-library modules. Existing `node tools/uvm.mjs` commands, `@uvm/*` imports, and `@uvm-libs/*` modules remain supported aliases. The rename preserves the `.uvm` extension, package magic and versions, native binding identities, Rust crate names, `UVM_*` environment variables, and the `uvm-esp32s3-reference` target identifier.

The CLI implementation lives in `tools/silicts.mjs`. `tools/uvm.mjs` is a small compatibility wrapper that imports it, so both commands use the same implementation.

Start with [desktop simulator setup](#quick-start) or [firmware toolchain setup](#set-up-the-firmware-toolchain), depending on where you want to run the application.

## Quick start

Requirements: Node.js 22+, Rust 1.95+ with Cargo and the host's native linker, GTK 4.8+ development/runtime libraries, pkg-config, a C compiler, and a working native graphics environment. The simulator is a Rust GTK4 application; LVGL renders its application display, and Cairo blits that framebuffer. Python is used for dependency setup, not simulator execution. Windows GTK libraries must match the Rust toolchain (MSVC or GNU), and GTK DLLs must be available at launch. The compiler pins TypeScript 5.9.3 and pngjs 7.0.0. Desktop graphics and serial dependencies belong to the simulator crate; the portable runtime's optional native-widgets feature uses serde_json for bounded descriptor/input parsing. Headless firmware disables that feature. See the [native simulator setup guide](platforms/desktop-rust/README.md#build-and-run).

From the repository root:

```sh
npm install
python platforms/lvgl/setup.py
npm run build:counter
npm run sim
```

On Windows PowerShell, use `npm.cmd` in place of `npm` if the system execution policy blocks `npm.ps1`. No execution-policy change is needed.

Open this repository folder in VS Code. The root `tsconfig.json` includes SDK source and declarations for global `console.log`/`console.error`, `@silicts/core`, `@silicts/ui`, `@silicts/display`, `@silicts/touch`, `@silicts/hardware`, and `@silicts/target`, plus the examples and hardware descriptions. Its path mappings resolve hardware, display, and touch imports to local SDK source modules. Run `npm run typecheck` to check the same project from the command line. These APIs do not need separate npm installations. Compiling also checks the supported language subset.

The simulator opens a native window. Increase, Decrease, and Reset invoke bytecode handlers in the Rust process. The two dependent text widgets update without rebuilding the widget tree. The Runtime, GPIO, Wiring, and Serial inspector tabs show execution state, simulated pin levels, compiled wiring, and UART connections. Application logs appear in the always-visible **Console** pane at the bottom; drag its divider to resize it. The counter records `Counter application started` there on startup. The simulator's reset control remounts the entire application. Close the window to release its in-process VM and serial workers.

The counter builds for `uvm-esp32s3-reference` and demonstrates explicit custom display wiring: its entry opens SPI2 using target pin aliases, selects the ST7789 driver, and connects a 320×240 display. The [Hosyond example](examples/display/README.md) demonstrates board-default display and touch setup. The simulator uses the counter's compiled configuration and displays the fixed build target. Display controls let you explicitly preview another size; Apply resizes the display and Rotate swaps dimensions. Changing the preview preserves application state and widgets. Legacy UVM1 packages retain the selectable preview-only hardware controls.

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

Optional `rotation` selects 0, 90, 180, or 270 clockwise degrees; touch coordinates
follow automatically. Width/height describe the final logical viewport. Panel
mounting and color settings come from board defaults. New bootstrap GUI builds
use UVM17 for orientation and touch; Slider and `setBrightness` select UVM18. Native controls
from `@silicts/widgets` select UVM19. Older packages
retain their original behavior. The physical FT6336G driver supplies single-contact
button and slider input at 240×320 or 320×240; gestures and multi-touch remain unsupported. See the
[display and touch guide](docs/display-touch-guide.md) for explicit wiring,
compatibility, and the [Hosyond example](examples/display/README.md).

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
node tools/silicts.mjs build examples/aot/main.ts --target desktop -o out/aot.uvm
node tools/silicts.mjs aot out/aot.uvm -o out/aot.exe --opt 2 --emit-ir out/aot.ll
node tools/aot-probe.mjs
node tools/benchmark-aot.mjs
```

On Linux, use an executable path without `.exe`. Select Clang through `--clang PATH` or `UVM_CLANG`. Generated LLVM functions use native calls, branches and proven scalar arithmetic while preserving value management, exception behavior, GPIO/UART operations, and explicit limits. Unlimited native execution uses bounded cancellation/watchdog checkpoints; explicit instruction budgets retain exact per-instruction checks. The native executable exposes the command-line JSON protocol; it does not open a simulator window. The GTK simulator continues interpreting `.uvm`, and its execution path is unchanged by native firmware optimization.

The [AOT guide](docs/aot-guide.md) explains toolchain setup, native execution, comparison tests, and benchmarks. Desktop benchmark results do not measure microcontroller performance.

## Set up the firmware toolchain

Automatic firmware toolchain downloads currently support **Windows x64**. Install these prerequisites first:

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

Setup fetches ESP-IDF 5.5.1, Espressif Rust 1.97.0.0, Espressif LLVM 20.1.1, Xtensa GCC 14.2.0, and supporting build tools. Downloads and source trees stay under `.cache/esp/` and `.cache/llvm/esp/`; setup does not install a global toolchain or change the system `PATH`. Internet access is required for the first setup. Add `--arduino` to the setup command when using Arduino native-library bindings.

For the **first firmware build**, also pass `--setup` so the build can fetch its Rust crate dependencies and prepare LVGL when GUI support is selected. This example builds the display-free GPIO workbench:

```powershell
node tools/silicts.mjs build examples/gpios/main.ts --target uvm-esp32s3-reference -o out/gpios.uvm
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
node tools/silicts.mjs build examples/tft-espi/main.ts --target uvm-esp32s3-reference -o out/tft-espi.uvm
node tools/silicts.mjs firmware out/tft-espi.uvm -o out/tft-firmware --setup
```

The firmware command creates an ESP-IDF ELF, application binary and merged flash image. LLVM AOT is the default; `--mode vm` builds the interpreter variant. `--setup` provisions the pinned toolchain under the repository cache on Windows x64, without global installation. It never flashes a device. The board is inferred from the compiled package; an explicit firmware `--target` must match it. The reference profile uses 8 MiB flash and 8 MiB octal PSRAM; `hosyond-esp32s3-2.8cap` uses 16 MiB flash and 8 MiB octal PSRAM. The [firmware guide](platforms/esp32s3/README.md) documents wiring, console commands and build limitations. Physical timing, wiring and display orientation still need validation on a chosen board.

To upload the configured project build, run `npm run upload:firmware` (currently `out/firmware-device` on COM45). To select another build or port, use `npm run upload:binary -- --directory out/firmware-device --port COM45`. `--directory` (or `--dir`) accepts relative or absolute paths; quote paths containing spaces. Omitting it uses `out/firmware-device`. Keep the whole generated build directory for validation, rather than copying only `firmware.bin`. Upload verifies and flashes the bootloader, partition table, application and external assets. Add `--dry-run` to inspect the upload without opening the port. Building alone never flashes hardware.

`add arduino TFT_eSPI` installs the pinned library and generates its declared TypeScript/C++ bindings. `bind HEADER --name NAME --source SOURCE` uses Clang to discover supported public APIs in other C/C++ libraries. Local bindings default to `host`; add `--target esp32s3` for ESP32-S3 firmware, or repeat `--target host --target esp32s3` for portable source supporting both. Signatures with unsupported pointers, ownership or callbacks are reported rather than guessed. LVGL is the standard display renderer; a direct TFT_eSPI application owns its display exclusively. See the [native library guide](docs/native-libraries-guide.md) and [ESP32-S3 native example](examples/native-library/README.md).

## Smart Hub showcase

After installing dependencies, run:

```sh
npm run sim:smart-hub
```

This builds `examples/smart-hub/main.ts` into a `.uvm` package and opens the Hearth dashboard. Its layout derives from the selected display's width and height; the script currently selects the Hosyond 320×240 board profile. To build and run separately, use `npm run build:smart-hub:package` followed by `node tools/silicts.mjs run out/smart-hub.uvm --gui`. `npm run build:smart-hub` additionally builds ESP32 firmware and is separate from simulation.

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
node tools/silicts.mjs build examples/counter/main.ts --target uvm-esp32s3-reference -o out/counter.uvm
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

`npm run sim:modules` combines those steps. Click **Toggle LED** to call the local `toggleAndRead` helper, which calls the SDK's `toggle(pin)` and reads back GPIO7. The output square, text, and Console update together. Both the local helper and [SDK implementation](sdk/hardware/src/gpio.ts) execute as compiled bytecode; only the final GPIO read/write crosses the VM's native binding boundary. See the [modules guide](docs/modules-guide.md) and [example source](examples/modules/main.tsx).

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
node tools/silicts.mjs build examples/smart-hub/main.ts --assets external -o out/smart-hub.uvm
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

UVM2 supports a `.ts` or `.tsx` entry with static named SDK/local imports, literal hardware configuration, top-level resource setup, scalar startup computation, bounded loops, logging, and GPIO reads/writes. UVM3 adds UART byte reads/writes and readable callbacks. UVM4 supports explicit throw/catch/finally, restricted Error values, and error-level logging; finally lowers to its existing instructions and handlers. UVM5 adds PNG default imports and static Image widgets. UVM6 adds retained View visibility, numeric Progress ring/bar widgets, and static border/font styling. UVM7 adds `serial.onData(buffer => { ... })` and immutable byte buffers with length, indexing, UTF-8/hex conversion, and direct writes. UVM8 adds external image manifests; native file loading and image caching are lazy for both storage modes. UVM9 adds ordinary helper calls, opaque GPIO handle values, and versioned native binding imports. `render(Component, { display })` selects one imported or local component and a display with optional attached touch input. A `.tsx` entry can keep its component and GPIO handles in the same file, as the peripheral example does. The component supports scalar state, a static View/Text/Button/Image/Progress tree, typed property bindings, and event handlers. Supported scalar operations include numeric arithmetic, comparisons, boolean conditions, and state assignments. Event handlers capture state cells by stable IDs. Unsupported syntax is diagnosed at compilation.

This is a restricted TypeScript/TSX language. Source modules support named/default imports and exports, namespace member access, dependency-ordered initialization, generic/overloaded functions, default/optional/rest parameters, and supported destructuring. Only reachable helpers enter the package. Calls accept supported scalars, objects/arrays, class instances, closures, Promises, Error values, binary memory, and opaque native handles. Limits are 32 argument/capture slots including receivers and 32 active frames including generated helpers. Pure scalar helpers can run in bindings; mutable collection access, indirect calls, hardware access, logging, state writes, and exception effects cannot. SDK resource setup and native bindings remain module-owned. See the [library guide](docs/libraries-guide.md) for the exact supported APIs and compatibility limits.

Classic `for`/`while` loops support unlabelled `break` and `continue`, including applicable `finally` cleanup. Applications have no default instruction cap; `--budget N` opts into a finite limit for testing. `@silicts/system` adds optional `scheduler.yield()` and `watchdog.start({ timeoutMs })` with opaque `feed()`/`stop()` handles. ESP-IDF automatic task monitoring remains active until the application starts its watchdog; stop/reset/disposal restore the default policy. The GTK simulator executes applications on a cancellable worker, keeping Stop/Reset responsive even in an infinite loop. Application callbacks remain serialized. See [execution and watchdogs](docs/system-guide.md) and [examples/system/main.ts](examples/system/main.ts).

Async functions, Promise executors, closures, timers, and Date use the shared scheduler; UVM13 adds Promise chaining and array combinators. See the [async guide](docs/async-guide.md). Named child components with state/static scalar props expand at compile time; dynamic widget trees remain unsupported. UVM11 adds fixed ArrayBuffers, nine numeric typed arrays, DataView, and mutable Buffer operations. UVM12 adds GPIO edge callbacks, ADC1, LEDC/PWM, MCPWM, PCNT, and RMT TX. SPI/I2C libraries can perform bounded transfers through existing handles. Hardware resource setup and callback registration remain entry-level operations; handle conditions do not detect physical availability. UVM13 adds distinct undefined, bounded objects/arrays, classes, accessors, private slots, modern decorators, and core string/Math/JSON operations. Reference counting reclaims acyclic values; a bounded owner-thread collector also reclaims unreachable managed cycles. See [memory stability](docs/memory-stability.md) for retained roots, deferred graphs and quotas. Import cycles, dynamic imports, general Node/browser APIs, full reflection, Error subclasses, and non-scalar reactive state remain unsupported. See the [feature tracker](docs/feature-status.md) for the maintained list.

Legacy direct TSX compilation with an exported `App` component still emits UVM1 and accepts no build target, image assets, exception features, UVM6 UI features, or UVM9 helpers. New bootstrap GUI entries select at least [UVM17](docs/spec/package-v17.md) for display orientation and explicit touch configuration, or [UVM18](docs/spec/package-v18.md) when using Slider or display brightness; headless entries select the version required by their features, including [UVM13](docs/spec/package-v13.md) for value/call/Promise features. Older package versions remain loadable with their previous semantics. The entry filename need not literally be `main.ts`. For a co-located TSX entry, use a local component such as `PeripheralDemo` to avoid the legacy entry pattern. The [UVM6 contract](docs/spec/package-v6.md) defines typed updates and hidden-input behavior; [UVM7](docs/spec/package-v7.md) defines data-event buffers. Legacy `onReadable`/`read()` remain supported for older applications.

Signals use live values. Components mount once; binding functions record state reads and replace their dependencies on reevaluation. Event writes are batched before dependent bindings run. This is not React's state snapshot model.

## Architecture and organization

```text
main.ts + imports + target -> TypeScript frontend -> startup instructions + resource/UI metadata
           -> .uvm package -> Rust verifier / VM / reactive state
                          -> shared LVGL renderer / GTK preview or ESP-IDF display
                          -> LLVM AOT -> native desktop executable or ESP-IDF firmware
```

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

The shared Rust/LVGL renderer supports the documented layout/style vocabulary in the GTK4 simulator and reference firmware. The desktop uses a full framebuffer; firmware flushes bounded RGB565 strips to ST7789. Image residency remains bounded and lazy. Native libraries execute trusted compiled code outside the VM's instruction budget; adapters must have bounded synchronous behavior and cannot be treated as sandboxed third-party code.

## Provenance and licensing

The full original Moddable checkout is preserved in [reference/moddable](reference/moddable), with its original notices and instructions. [reference/UPSTREAM.md](reference/UPSTREAM.md) records the exact baseline commit. SilicTS starts with a fresh Git history; the inherited history was archived separately before migration. The `upstream` remote remains available locally for reference.

A license has not yet been selected for new SilicTS code. Existing notices in inherited code continue to identify their original licenses; the new prototype does not copy XS implementation code.
