# SilicTS Rust desktop simulator

The default simulator is the `uvm-simulator` Rust executable. It links the portable
`uvm-runtime` library and uses a native GTK4 window with an LVGL application display. No Python, Tk, browser,
or JavaScript application evaluation is involved in this host. Node.js is still
used by the TypeScript compiler and convenience CLI.

## Build and run

From the repository root:

```sh
npm install
python platforms/lvgl/setup.py
npm run build:counter
node tools/silicts.mjs run out/counter.uvm
```

Use `npm.cmd` in Windows PowerShell if its execution policy blocks `npm.ps1`.
The CLI builds the required Rust executables through Cargo. The graphical crate
requires Rust 1.95 or newer, GTK 4.8 or newer, pkg-config, and a working native
graphics environment. GTK supplies its platform windowing backend. The portable
VM does not depend on GTK or the desktop graphics crates. LVGL is built from the SHA256-pinned official source downloaded by `platforms/lvgl/setup.py`; a C compiler and Python 3 are needed for this setup. No global LVGL installation is used. See [the shared renderer](../lvgl/README.md).

On Windows the executable defaults GTK's compositor to `GSK_RENDERER=cairo`,
which also supports reliable window capture without a GPU driver dependency.
An explicitly configured `GSK_RENDERER` is respected; other operating systems
retain GTK's default compositor. Application pixels and text are drawn using
LVGL 9.2.2 in either case. Cairo only presents the completed LVGL pixels; GTK still draws the simulator controls.

On Windows, use GTK libraries matching the Rust toolchain: MSVC libraries for
`x86_64-pc-windows-msvc`, or MinGW libraries with the corresponding GNU toolchain.
For an MSVC GTK installation at `C:\gtk`, a session can be configured as follows
(adjust the directory for your installation):

```powershell
$env:PATH = "C:\gtk\bin;$env:PATH"
$env:PKG_CONFIG_PATH = "C:\gtk\lib\pkgconfig"
$env:LIB = "C:\gtk\lib;$env:LIB"
pkg-config --modversion gtk4
cargo build -p uvm-simulator
```

GTK DLLs must also be discoverable when launching the executable. Shipping only
`uvm-simulator.exe` to a clean Windows machine is insufficient; a distribution
must include the matching GTK runtime and its dependencies. Follow the official
[gtk-rs Windows setup](https://gtk-rs.org/gtk4-rs/stable/latest/book/installation_windows.html)
when installing GTK. These commands do not change persistent environment settings.

On Debian/Ubuntu, install `libgtk-4-dev`, `libasound2-dev`, `pkg-config`, and the normal Rust/linker
toolchain; on Fedora use `gtk4-devel`, `alsa-lib-devel`, and `pkgconf-pkg-config`. Verify
`pkg-config --modversion gtk4` reports at least 4.8. The
[gtk-rs Linux guide](https://gtk-rs.org/gtk4-rs/stable/latest/book/installation_linux.html)
covers platform setup. This host does not require libadwaita.

Build the simulator explicitly or run its executable directly:

```sh
cargo build -p uvm-simulator
target/debug/uvm-simulator out/counter.uvm
```

On Windows, the executable is `target/debug/uvm-simulator.exe`. Use
`--simulator PATH` or `UVM_SIMULATOR` with the Node CLI to select a prebuilt GUI.
`--runtime`/`UVM_RUNTIME` select the command-line runtime used for inspection and
headless execution; the GUI always uses its own linked VM library.

```sh
npm run build:smart-hub
node tools/silicts.mjs run out/smart-hub.uvm
npm run build:headless
node tools/silicts.mjs run out/headless.uvm --gui
```

Display-free applications without UARTs or audio keep the CLI's startup-and-exit behavior
unless `--gui` is supplied. UART and audio applications open the GUI to keep their endpoints
available. `--headless` prints runtime snapshots and exits; it does not keep a
serial endpoint open.

Application startup and callbacks execute on a dedicated worker, with no default
instruction cap. `--budget N` supplies an optional positive instruction limit.
The GTK thread remains responsive during a long or infinite computation;
**Stop**, **Reset** and closing the window cancel execution
at VM/AOT instruction boundaries and release its resources. Reset installs a
fresh cancellation token and reruns the same loaded package. Host message queues
remain bounded, and GTK objects never move to the execution worker.

`scheduler.yield()` lets the platform scheduler run without feeding a watchdog.
Application callbacks still run to completion: incoming serial bytes remain in
bounded transport queues until the active startup/callback returns, and display
changes become visible after that command completes. Yielding does not dispatch
another callback into an active VM. A TypeScript-started watchdog is monitored
independently of the worker, including while the application is idle; expiry
produces a panic snapshot and releases resources. See the system API documentation
for firmware watchdog handoff behavior.

## Native C/C++ libraries

Libraries bound with `silicts bind` (see the
[native-library guide](../../docs/native-libraries-guide.md)) run in the simulator
the same way they run in firmware: the SilicTS tools compile the generated
`wrapper.cpp` and the library sources for this host into one shared library
(`silicts-native.dll`, `libsilicts-native.so` or `libsilicts-native.dylib`) and
write a host native registry next to it. Pass that registry with
`--native-registry PATH`:

```sh
target/debug/uvm-simulator out/app.uvm --native-registry path/to/host-natives.tsv
```

The simulator loads the library once at startup, before GTK and the package, and
resolves every binding's C symbol; a missing library, symbol or malformed line is
a startup error that names the registry line. The window's metadata package and
the execution worker's package share the same descriptors, and native calls run
on the execution worker like other application code. The library stays loaded
until the process exits. Without the option no external library is available and
packages that import one are rejected, exactly as before.

The registry (`uvm-host-natives-v1`) is UTF-8 text with LF line endings and
tab-separated fields: the header line, an optional `library` line with the
absolute shared-library path, then at most 256 binding lines of
`id`, `version`, `library id`, comma-separated parameter types, result type,
ABI (`1` or `2`), invoke symbol and dispose symbol (or `-`). A registry without a
`library` line is metadata only; the simulator rejects it, while
`uvm-runtime PACKAGE --native-registry PATH --inspect` accepts it for inspection.
`uvm-runtime` file mode supports the same option; generated LLVM AOT executables
keep linking their libraries statically and reject it. The library is trusted
build output: loading it runs its initializers in the simulator process.

## Window and display

The application framebuffer keeps the selected display resolution, with a visible
frame outside its pixel area. At **1×** (the default), one simulated
display pixel maps to one device pixel using the display scale reported by GTK/GDK.
This accounts for reported HiDPI scaling; additional operating-system or compositor
scaling can still affect the final image on the monitor. It does not reproduce the
physical panel's size in inches, color response, or refresh timing.

Choose **2×** or **4×** to enlarge the preview, or **Fit** to scale it into the
available pane. Native and enlarged previews use horizontal and vertical scrollbars
when the display does not fit. The frame is outside the framebuffer, and pointer
coordinates follow the same transform as the displayed pixels. Window resizing
keeps native/enlarged pixel scale fixed; only **Fit** changes scale automatically.
None of these zoom controls changes application layout or compiled dimensions.

Click the dimensions beside the board name to choose a display preset, apply a
custom size or save your preview. **Rotate** swaps the width and height. These
controls change the logical preview size. The board and pin assignments remain
fixed. Use the sidebar button by the status indicator to hide or show the
inspector without changing the app layout.

Saved previews use the same bounded `.simulator.json` sidecars as the earlier
host. **Save preview** persists the resolution/hardware preview settings, while zoom
is session-only. **Package preview** restores
the compiled dimensions for the session. Identity-bound application overrides must match target, chip, and revision;
legacy implicit settings cannot override a compiled application's dimensions.
Display-free programs cannot gain a display from a preview setting.

The renderer supports the current View, Text, Button, Image, and Progress widgets,
row/column layout, spacing and alignment, static colors/borders/font settings,
rounded cards, image contain/cover/stretch, and progress bars/rings. Images come
from embedded pixels or validated external files described by the package. Visibility changes retain
widget IDs and application state. Hidden descendants do not
receive clicks; the VM independently enforces that rule.

Both storage modes load clipped-visible images on demand. The file-based loader
streams package validation and retains embedded offsets rather than all pixels.
The renderer shares immutable BGRA image buffers by asset ID and evicts unused entries
from its bounded LRU cache. Set `--asset-cache-mib 1..64` on the CLI or native
executable; the default is 4 MiB of pixel data. Runtime inspector counters show
residency and the limit. A visible working set above that budget is a host error.
Drawing buffers, fonts, and GTK/compositor overhead are additional memory, so this
is not a process heap cap. Reset, panic, disposal, and closure release cached
images. See the [assets guide](../../docs/assets-guide.md).

The shared LVGL renderer also supplies partial RGB565 flushes to the firmware host. Desktop and firmware use the same widgets, layout adapter, and bundled fonts; RGB565 color quantization differs from desktop BGRA8888. Desktop rendering does not establish physical display timing or MCU memory consumption.

## Inspectors and console

Try these commands from the source checkout.

| Command | What to try |
| --- | --- |
| `npm run sim:widgets` | Open the display size menu or collapse the inspector |
| `npm run sim:gpios` | In **Peripherals**, drag the ADC slider or enter a value from 0 to 4095 |
| `npm run sim:serial` | In **Serial**, enable the TCP mirror for the UART echo example |
| `npm run sim:filesystem:gui` | In **Storage**, select a dedicated writable test folder for `/flash` and press **Reset** |

The inspector has Runtime, GPIO, Peripherals, Wiring, Serial and Storage tabs.
Runtime shows application counters, image usage and live state. The inspector
masks common password and token names. Review screenshots and console text
before sharing them, since other fields and logs can still contain private data.
GPIO outputs show their confirmed levels with color. Input pin squares can be
clicked to inject a new simulated level; outputs remain application-controlled.
Wiring shows the compiled GPIO, SPI, I2C, display, and UART declarations.
GPIO edge callbacks, ADC input, PWM duty indicators, PCNT pulse injection, and explicit RMT loopback are implemented; see the [GPIO workbench](../../docs/gpios-guide.md). The Peripherals tab operates on compiled declarations. Raw SPI/I2C transfer emulation remains future work. Async functions and timers execute on the VM worker; see the [async guide](../../docs/async-guide.md). Timer output appears in the Console pane and reset/disposal cancels pending work.

Use **Storage** to map a folder to each declared drive. For an app opening
`/sd/music`, choose the folder containing `music` for `/sd`. Select **Read only**
for playback and press **Reset** to apply. See [folder permissions and defaults](../../docs/filesystem-guide.md#select-folders-in-the-desktop-simulator).

The bottom **Console** bar holds **Copy**, **Clear**, **Reset** and **Stop**.
Copy puts the current console text on the clipboard. Clear removes the displayed
history. Stop releases the app’s resources and keeps the simulator open.
Errors and uncaught application failures are visible. Panic or disposal closes
serial endpoints and disables application input; Reset recreates application
resources and runs startup again.

## Native serial devices

```sh
npm run build:serial
node tools/silicts.mjs run out/serial.uvm
```

The `onData(buffer => { ... })` example receives and echoes exact bytes in the VM.
On Linux/POSIX, `auto` creates a raw PTY and displays its slave path for a serial
monitor. On Windows, choose an existing virtual COM pair; `auto` waits for setup
and never chooses an arbitrary physical device or falls back to TCP.

```sh
node tools/silicts.mjs run out/serial.uvm --serial UART1=COM11:COM12
```

For an existing connected pair, the simulator opens COM11 and your terminal opens
COM12 in Serial mode. The example uses 115200 baud, 8N1, no flow control. Port names
are host settings, independent of the compiled UART controller and pin numbers.
Rust handles COM access directly; pyserial is not required. A compatible Windows
virtual-port provider is still a separate operating-system dependency.

For a local terminal without a COM driver, check **Mirror UART over TCP** in
the **Serial** tab. In PuTTY select **Raw** and enter `127.0.0.1` and the displayed
port. This accepts one local client and works alongside any active COM or PTY
connection. Both endpoints receive UART output and can send bytes to the app.
Clear the checkbox to stop the listener.

Use `--serial UART1=tcp:PORT` to open TCP as the primary connection instead.
Choose `tcp:0` for an available port. The mirror checkbox then reflects this
connection, with no additional listener. Each transport has bounded queues.
The host closes workers and handles on reset, fault, disposal or window closure.
After reset, reconnect using the displayed address. The mirror reuses its
previous port when available.

See the [serial guide](../../docs/serial-guide.md) for source APIs, queue limits,
and terminal setup. The driver requirement is unchanged by moving the host to Rust.

## Architecture and validation

| Module | Responsibility |
| --- | --- |
| `session.rs` | Verified immutable metadata/assets, asynchronous VM replies, bounded logs and one-time TX consumption |
| `worker.rs` | Owner-thread VM execution, bounded command/reply transport, cancellation and idle watchdog polling |
| `renderer.rs` | Present LVGL framebuffer pixels in the GTK preview |
| `../lvgl/` | Validated retained scene, logical layout, LVGL widgets/text/images, bounded asset cache and hit testing |
| `app.rs` | Native window, inspectors, preview controls, serial polling and lifecycle |
| `serial.rs` | Bounded byte transport, native COM/PTY handles, explicit TCP and pair discovery |
| `options.rs`, `settings.rs` | Validated launch options and bounded preview sidecars |
| `../common/native_libraries.rs` | Strict host native registry parsing and one-time shared-library loading (shared with `uvm-runtime`) |

Package versions UVM1 through UVM7 remain unchanged; UVM8 adds external image
descriptors. The runtime's existing JSON
snapshot/command contracts are reused in process. The standalone command-line
runtime continues to expose its JSON-line protocol for tooling, including individual
`asset ID` reads. Native rendering never requests the eager bulk `assets` response.

```sh
npm test
cargo test --workspace
npm run test:gui
```

Rust tests cover host settings and lifecycle, renderer behavior, compiled example
journeys, and serial transport. Platform-specific PTY tests run on POSIX. Native
smokes create a window, exercise VM events/reset, report JSON, and close it. Serial
smoke tests explicitly choose TCP; they do not claim a real COM/PuTTY session.
Actual Windows COM validation needs a configured compatible pair.

Execution-control smoke diagnostics require `--smoke-test` and
`UVM_SIMULATOR_SMOKE_EXECUTION=stop` or `watchdog`. The `stop` mode expects a
package with infinite startup and emits the real GTK Stop/Reset/Stop signals.
The `watchdog` mode expects an application that starts a short watchdog and lets
it expire; it checks timeout, emits Reset, and checks a second timeout. Both keep
the GTK timer running, report JSON, close the window, and join the execution
worker. The same watchdog check covers idle expiration after startup returns.

`UVM_SIMULATOR_SMOKE_EXECUTION=async` with the timers example checks timer and
Promise console output, uses the GTK Reset signal, waits for the second async
completion, and closes the window/worker. This is a scheduler/host test, not a
measurement of hardware timer accuracy.

For a diagnostic capture of the actual GTK window, set
`UVM_SIMULATOR_SCREENSHOT` to a new `.png` path. The host presents the window,
waits for drawing, captures GTK's rendered content, then closes its window and
serial workers. It waits up to five seconds for a drawable window, rejects
existing output files, and cannot be combined with `--smoke-test`. For example:

```powershell
$env:UVM_SIMULATOR_SCREENSHOT = Join-Path (Get-Location) 'out\gtk-smart-hub-check.png'
try { node tools/silicts.mjs run out/smart-hub.uvm }
finally { Remove-Item Env:\UVM_SIMULATOR_SCREENSHOT }
```

The old [Python/Tk host](../desktop/README.md) remains as an archived implementation
reference. Its Python tests are historical comparisons and are not required for
normal Rust simulator builds or use.

## System microphone and speaker

The GUI defaults to `--audio system`, using the current OS input and output endpoints. The first microphone read opens capture; the first speaker write opens playback. No OS device is opened for applications that do not use audio. The existing compiled `.uvm` package is unchanged.

```sh
node tools/silicts.mjs run --list-audio-devices
node tools/silicts.mjs run out/audio.uvm --audio-input input:0 --audio-output output:0
node tools/silicts.mjs run out/music.uvm --audio-output "Speakers (USB)"
node tools/silicts.mjs run out/audio.uvm --audio silent
# The executable also accepts these flags directly, including listing without a package:
target/debug/uvm-simulator --list-audio-devices
```

`default`, displayed directional IDs, and exact device names are accepted. IDs may change when endpoints change; duplicate names require IDs. Selection is currently made at launch. Missing devices and permission failures reach the application as errors. Explicit silent mode and smoke tests retain the deterministic sink/zero-capture model, requiring no sound hardware.

CPAL supplies native input/output callbacks. Symphonia decodes MP3 and AAC-LC ADTS on a bounded native worker; it never runs application code. Queues, conversion, cancellation, playback-tail draining and limitations are described in the [audio guide](../../docs/audio-guide.md#desktop-system-audio). These dependencies live only in this desktop crate; the generic host-service adapter is excluded from ESP-IDF, and no firmware audio driver or builder changes are involved. See [third-party notices](THIRD_PARTY_AUDIO.md).
