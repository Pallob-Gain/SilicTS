# Archived Python/Tk desktop simulator

This document describes the earlier Python host, retained for implementation
reference and historical tests. The default `silicts run` path now uses the
[Rust desktop simulator](../desktop-rust/README.md). Python, Tk, and pyserial are
not required for that host. Commands and dependencies below apply only when
invoking this archived Python implementation directly.

The desktop simulator loads a compiled `.uvm` package into the Rust runtime and
renders its widget tree using Python's native Tk toolkit. Clicking a button sends
an event to Rust. Rust executes the handler bytecode, updates signals and bindings,
and returns property changes. The renderer changes existing native widgets in
place. No TypeScript or application expressions are evaluated by Python.

The Runtime, GPIO, Wiring, and Serial inspector tabs show runtime state, compiled
hardware declarations, and UART connections. Application `console.log(...)` and `console.error(...)` output appears in an
always-visible Console pane at the bottom. Drag the divider above it to resize
the pane; switching inspector tabs leaves it visible. Input controls change
simulated GPIO levels through the same Rust process; they do not access physical pins.

From the repository root:

```sh
npm install
npm run build:counter
npm run sim
```

In Windows PowerShell, use `npm.cmd` if execution policy blocks `npm.ps1`.
The run command builds the Rust host through Cargo before launching the native
window. The configured counter is compiled for the project's custom
`uvm-esp32s3-reference` profile; this does not identify or connect to a physical
board.

To inspect the compiled configuration without executing application startup:

```sh
node tools/uvm.mjs inspect out/counter.uvm
```

For direct Python invocation after building the example:

```sh
cargo build --workspace
python platforms/desktop/simulator.py out/counter.uvm --runtime target/debug/uvm-runtime
```

On Windows the runtime path ends in `.exe`.

## Startup and display-free execution

The root CLI first runs the runtime's read-only `--inspect` mode to verify the
package and read its application configuration. Inspection does not invoke
startup or allocate simulated GPIO resources. A display application then starts
one execution process: the Python frontend receives its initial verified
snapshot before opening Tk and retains that process for subsequent input. A
startup execution panic is a faulted snapshot with metadata, so the GUI can show
the failure and offer reset. An invalid package is still rejected before execution.

By default, an application that declares neither a display nor UARTs takes the headless runtime path without
loading Python or Tk. Its startup executes once, the CLI prints the initial JSON
snapshot, and the process exits. For example:

```sh
npm run build:headless
node tools/uvm.mjs run out/headless.uvm
```

Use `--gui` to keep a display-free application open in the hardware inspector:

```sh
node tools/uvm.mjs run out/headless.uvm --gui
```

This opens the diagnostic tabs and bottom Console pane without an application
display, canvas, or display-size controls. It does not add widgets or display metadata to the package.
For the GPIO-only example, the GPIO tab is selected initially. Startup still executes once; changing an input
does not rerun it. This mode requires Python/Tk and cannot be combined with
`--headless`. Display-size overrides are invalid for a display-free package.

Direct invocation of the Python entry point also detects a package with no display
or UARTs before creating a window, prints the snapshot, and shuts down unless
`--gui` is supplied; that entry point still requires its Python/Tkinter imports. A graphical application
can also run through the JSON interface with `--headless`, including explicit click commands:

```sh
node tools/uvm.mjs run out/counter.uvm --headless --click 3
```

A UART-enabled package opens the host GUI by default even without an application
display, so its connections remain available. `--serial UART1=COM11:COM12` also selects
the GUI and attaches an existing COM endpoint. Explicit `--headless` prints
snapshots and exits without creating interactive serial endpoints; it cannot be
combined with `--serial`. See [UART transports](#uart-transports-and-putty).

## Hardware and display selection

Configured application packages declare their hardware target and optional
display in compiled application code. The simulator reads this configuration
from the Rust-verified initial snapshot. It shows the target, chip, revision,
display driver, and declared resolution, and fixes the Hardware control to that
target. Preview controls cannot rebind hardware or alter the compiled package.
The configured counter declares a 320 × 240 display.

Legacy UVM1 packages have no application configuration. For those packages the
**Hardware** dropdown still selects an ESP32-S3 target preview or Generic desktop,
with a 480 × 480 default display. Profile names do not emulate chip instructions,
physical peripherals, CPU speed, or memory capacity.

For applications with a display, the **Display** dropdown offers 240 × 240, 320 × 240, 480 × 320, 480 × 480,
800 × 480, and 1024 × 600. Select a preset or enter custom Width and Height
(whole numbers from 1 through 4096), then select **Apply**. **Rotate** swaps the
current width and height and applies the result. These are explicit viewport
previews; the compiled display configuration remains visible above the display.

The display surface has exactly the selected dimensions in Tk logical pixels.
Resizing the desktop window does not resize the simulated display. Scrollbars
provide access to large displays. Applying a display size (or a legacy hardware profile)
preserves the running application state, runtime process, and native widget
instances; it does not recompile or reload the package.

The active target and resolution appear above the display, together with the
RGB565 framebuffer estimate (`width × height × 2` bytes for one buffer). The
estimate is not allocated display memory or a total application memory estimate.

Applied settings are saved beside the package as `NAME.simulator.json` and
restored on the next launch. For configured packages, version 2 settings mark an
explicit preview override and record the compiled target/chip/revision identity.
Old version 1 settings and settings for a different compiled identity are ignored
so they cannot silently replace newly declared application defaults. Legacy
UVM1 packages retain their version 1 settings behavior.

Display precedence is an explicit CLI size, then a compatible saved preview
override, then the compiled display resolution. If the settings file is corrupt
or unreadable, the simulator reports that it is ignoring the file. A save
failure leaves the current configuration unchanged and reports the error in the
settings controls.

You can override saved settings for a launch:

```sh
node tools/uvm.mjs run out/counter.uvm --hardware esp32s3 --display 800x480
python platforms/desktop/simulator.py out/counter.uvm --runtime target/debug/uvm-runtime --display 240x240
```

`--hardware` must match a configured package's chip; it cannot retarget a compiled
application. CLI display overrides become persistent when you select Apply in
the simulator. Smoke tests use package defaults plus explicit CLI options,
without reading or writing the package's settings file.

## Runtime and hardware panels

The inspector has four tabs:

| Tab | Contents and controls |
| --- | --- |
| Runtime | Signal values and execution counters |
| GPIO | Colored pin squares and text; input squares toggle levels, output squares are read-only |
| Wiring | Read-only target, bus controllers and pins, display driver/connection, address, frequency, and mode where applicable |
| Serial | Declared UART configuration, native COM/PTY devices, and explicit TCP connections |

The **Console** pane sits below the main workspace and remains visible with any
inspector tab selected. Its divider adjusts the space available for logs. The
counter records `Counter application started` on startup, and application
handlers can append further messages with `console.log(...)`.

GPIO rows use 40×40 pin squares: green `1` for High, slate blue `0` for Low,
and a gray dash for Unavailable. A text label also states the level, so color is
not the only cue. Click an input square, or focus it and press Space or Enter,
to request the opposite of its last runtime-confirmed value. Output squares
are read-only and reflect application writes.

Input squares send `gpio PIN 0|1`, using the declared physical pin number. The
displayed level changes only after Rust acknowledges the command; the square
keeps its last confirmed level while waiting. Controls are disabled while a command
is pending, after execution faults, and after disposal. Faulted or disposed levels
show the gray dash and Unavailable text; reset refreshes the confirmed values.
The panel uses the existing UVM2 protocol and introduces no bytecode or native
ABI change.

Input injection changes a virtual level without executing application code,
triggering an interrupt, or reevaluating bindings. To observe a real application
response, run the peripheral example:

```sh
npm run build:peripherals
node tools/uvm.mjs run out/peripherals.uvm
```

Click GPIO6's input square to toggle it, wait for acknowledgement, then click **Read input and drive LED** in
the application. Its compiled button handler reads the input, writes GPIO7,
updates the sample text/count, and logs the result. Until that click, the
application's previous sample and output remain unchanged. The declared SPI and
I2C resources appear in Wiring; no SPI/I2C transfers are simulated. ADC, PWM,
timers, and GPIO interrupt callbacks are not implemented. UART data/readable callbacks
are supported through the separate serial transport described below.

The bottom Console pane appends the snapshot's per-command logs, splitting multiline messages
into display lines. Its history retains at most 256 lines and 65,536 decoded
characters including the line-break budget, discarding older content as needed.
These are local display limits; the runtime separately enforces 256 log entries
and 65,536 UTF-8 bytes per command across both log severities. `console.error`
messages use red text and retain the original message string; logging does not
itself panic the application. **Clear console** clears only the local history
and sends no runtime command. **Reset application** clears history, then displays
the new startup logs.

**Reset application** restores initial state and GPIO levels, reruns configured
application startup, refreshes the panels, and reconstructs the widget tree. Closing the
window sends `quit` and waits for the child runtime to exit; an unresponsive child
is terminated after a bounded grace period.

The transport accepts at most 64 Mi decoded JSON characters per response and
queues at most two responses. This allows the runtime's bounded strings to expand
through JSON escaping while keeping a fixed transport ceiling. The frontend
normally sends one command at a time. Invalid or oversized responses stop and
reap the runtime immediately; closing the window is not required for cleanup.

## Application panic and recovery

```sh
npm run build:exceptions
node tools/uvm.mjs run out/exceptions.uvm
```

**Catch an error** runs an explicit throw/catch handler, changes application state,
and writes a red error log without stopping the application. **Throw uncaught error**
produces a panic snapshot. The GUI appends a red `PANIC: Uncaught Error: ...`
diagnostic (or the scalar-throw/runtime-trap equivalent) with function/phase
context and displays **Application panicked · Reset application to restart**.

Panic releases application widgets and active resources, makes GPIO levels
unavailable, closes serial connections, and disables application/GPIO/serial
input. Console, Clear console, and **Reset application** remain available.
Bounded logs produced before the failure remain visible; the panic reason is a
separate diagnostic and is not suppressed by a full application log quota.

Reset clears prior state/history and reruns startup. A startup panic can be shown
without ever mounting a healthy widget tree, and the same unconditional throw can
panic again on reset. Display-free applications can use `--gui` to keep this
diagnostic interface open. The CLI exits nonzero if execution remains faulted;
a successful reset restores healthy status.

Only explicit application throws are catchable. Fatal VM traps and execution
limits remain fatal; compiler, package-verification, static-configuration, and
host transport errors are not application exceptions. The [error-handling guide](../../docs/error-handling.md)
describes the source subset and [UVM4](../../docs/spec/package-v4.md) defines the protocol.

## UART transports and PuTTY

```sh
npm run build:serial
node tools/uvm.mjs run out/serial.uvm
```

The Serial tab defaults to native serial devices. On Linux/POSIX, each UART
creates a raw PTY; open its **Monitor device** path (usually `/dev/pts/N`) in a
serial monitor. On Windows, select an existing virtual COM pair; `auto` waits
for setup and never opens TCP or chooses an arbitrary physical port.

For a pair already configured as COM11 and COM12:

```sh
node tools/uvm.mjs run out/serial.uvm --serial UART1=COM11:COM12
```

The simulator opens COM11. Open COM12 in PuTTY's **Serial** mode at 115200 baud,
8 data bits, no parity, 1 stop bit, and no flow control. The first endpoint is the
**Simulator device**, and the second is the **Monitor device**. The mapping
identifies an existing pair; it does not create or connect the ports. COM mode
requires pyserial in the Python interpreter selected by `UVM_PYTHON`:

```sh
python -m pip install -r platforms/desktop/requirements.txt
```

The editable selector accepts `auto`, `pty`, `COM11:COM12`, bare `COM11` (peer
unknown), and explicit `tcp:PORT`. Refresh discovers known com0com pairs without
opening them; other providers' pairs can be entered manually. Connect replaces
the transport; Close releases it. Startup TX is buffered while pair setup is
pending and flushed when connected. Selections remain local to this session.
The [serial guide](../../docs/serial-guide.md) covers driver setup, an isolated
Python environment, and external terminal settings.

Native PTYs require no extra Python dependency. They preserve raw binary bytes
and retain bounded queued output while a monitor is absent. A monitor can close
and reopen the same PTY, but reset creates a new endpoint. Always use the current
displayed device path. Serial terminal software may require typing that path
manually instead of selecting it from an enumerated USB-device list.

TCP remains an explicit optional transport: `--serial UART1=tcp:9001` listens on
loopback for one client, and `tcp:0` chooses an available port. PuTTY uses Raw in
that mode. It is not the default or a fallback and does not create a COM device.

The Rust VM supplies each `onData` callback with an immutable buffer once per
accepted chunk, sharing the callback/binding instruction budget. Legacy readable
callbacks still use the receive FIFO. Data-event bytes are not duplicated there. Python only
transports bytes. Serial TX and diagnostic console logs remain separate. Native
serial endpoints do not reproduce MCU execution speed or electrical UART timing.

Reset closes endpoints, clears pending bytes, resets the VM, and reopens the
selected transport with fresh startup output. Reconnect using the displayed PTY
path or TCP address if it changes. COM provider devices remain installed after
the simulator releases its handles. Close, switching active endpoints, faults,
disposal, and window closure clear queues and release workers and handles.
Host RX is capped at 4,096 bytes and TX at 65,536 bytes per UART; setup-pending TX
also has a 65,536-byte cap. Queue overflow is visible, and host limits remain
separate from runtime limits. PTY/TCP reads pause at capacity; COM overflow fails
the transport.

Tests cover default endpoint selection, explicit TCP echo, COM behavior with a
substitute backend, and POSIX-only real PTY I/O. Actual COM/PuTTY validation needs
a compatible installed pair and pyserial. Driver installation is not a test step.

## Requirements

- Building applications requires Node.js 22+ and the installed npm dependencies.
- Running the native GUI requires Python 3.10+ with Tkinter, a graphical desktop,
and a Rust runtime executable. The root CLI normally builds that executable
through Cargo; `--runtime` can select an existing compatible executable.
- Attaching existing COM ports additionally requires pyserial in that Python
environment and a compatible installed pair. Linux/POSIX PTYs have no extra package dependency.
- Official Windows Python distributions generally include Tk. On Linux, install
the distribution's Tkinter package and use a desktop session or virtual display.
- `--smoke-test` maps a transparent window and checks the applicable display,
widget, GPIO, serial, reset, and cleanup behavior. Display tests require a first button
that changes text, as the counter and peripheral examples provide. A display-free
package uses `--gui --smoke-test` to check input acknowledgement, read-only outputs,
retained GPIO rows, and reset without application widgets. UART packages instead
check compiled callback echo, startup restoration, and old endpoint cleanup. The portable smoke explicitly selects TCP and reports that transport; it is not COM validation. All variants require a
working Tk display and close their windows and runtime processes.

`npm run test:gui` runs eight checks: the counter at 320×240 and 240×240, the
display-free hardware inspector, the peripheral example, the serial example,
the exceptions example's caught-error handler and reset, and the assets example's
retained images with reactive text and reset, plus Smart Hub navigation/reset.
Run `python -m unittest discover -s tests -p "test_*.py"` for the complete Python
suite, including all five Smart Hub pages/control journeys, retained dashboard
widgets, serial bridge tests, actual local TCP/GUI interaction, POSIX-only PTY device tests, and
uncaught startup/event failures with panic diagnostics and recovery. These
tests do not measure physical peripheral behavior or hardware performance, and
they do not establish compatibility with an installed virtual COM driver.

## Smart Hub pages and progress

```sh
npm run sim:smart-hub
```

The [Smart Hub showcase](../../docs/smart-hub-guide.md) opens an 800×480 dashboard
with Overview, EV charging, Smart Home, Smart Meter, and Climate screens. Navigate
with its cards and Overview buttons; the simulator's **Reset application** resets
all pages. The designed viewport must fit the application: a smaller preview
does not rearrange it automatically. Clock/date/weather/chart values are static
fixtures, music does not play audio, and charging advances only through the
explicit **Advance 15 min** control. No timer or physical device is involved.

Non-root Views can receive Boolean `visible` updates from Rust. Hiding a page
removes its outer wrapper from layout while retaining native widgets, images,
state, bindings, and subscriptions. Revealing it restores original sibling order
and visible-child gaps without remounting. Descendants of hidden ancestors cannot
be clicked; Rust independently enforces this for protocol input. Hidden bindings
can still update, so hiding a page is neither disposal nor lazy loading.

Progress widgets receive finite numeric values from 0 through 100 and redraw
retained bar/ring items. Rust panics on invalid binding results; the renderer does
not silently clamp them. The static variant defaults to bar, with default sizes
160×12 for a bar and 96×96 for a ring. Explicit axes are integers from 1 through
1024. Ring center labels round half upward. Progress accepts only width, height,
color (fill), and backgroundColor (track); its outer background inherits the
container. See [UVM6](../../docs/spec/package-v6.md) for typed update semantics.

## Bundled Image widgets

```sh
npm run build:assets
node tools/uvm.mjs run out/assets.uvm
```

UVM5 packages contain decoded RGBA8 images referenced by static Image widgets.
The host fetches verified pixel data once through the read-only `assets` command;
that command preserves startup logs, serial TX, failure status, and metrics.
Snapshots and inspection expose descriptors without repeatedly transferring pixels.
The simulator never opens source PNG paths, so moving the compiled package keeps
its images available without an asset sidecar directory.

Image supports width, height, and backgroundColor only. Integer dimensions range
from 1 through 1024 logical pixels; omitted dimensions use natural size or infer
the missing axis from the source aspect ratio. `contain` centers the full image,
`cover` centers and crops to fill, and `stretch` fills without preserving aspect
ratio. Scaling uses nearest neighbors. Straight alpha is preserved and Tk composites
against the widget background. Color-profile/gamma conversion is not implemented.

Immutable source pixels are capped at 4 MiB. Native photos with identical asset,
size, and fit share a cache entry, with a separate 16 MiB rendered RGBA-content
cap; neither cap describes total Tk/Python memory. Ordinary text updates retain
native photos. Reset, panic, disposal, and close explicitly delete them; source
bytes remain available across reset and are dropped when the window closes.
Image has no click event, children, reactive source, or text update. See the
[assets guide](../../docs/assets-guide.md) for source imports and input limits,
and [package v5](../../docs/spec/package-v5.md) for the transfer contract.

## Static styles

`View`, `Text`, and `Button` support `backgroundColor`, `color`, `fontSize`,
`padding`, `width`, and `height`. All application sizes, including `fontSize`, use
logical display pixels. Application fonts do not grow with desktop point-to-pixel
scaling; the simulator's own controls still use normal desktop fonts. Text color and font size inherit
from the containing View unless overridden. A View arranges children using
`flexDirection: "column" | "row"`, `gap`, `alignItems` (center, flex-start,
flex-end, stretch), and `justifyContent` (center, flex-start, flex-end).
Positive `flex` permits growth in the available Tk packing area. It is a boolean
growth hint in this prototype; proportional flex ratios are not implemented.
Container layout properties on a Text or Button are rejected.
View/Button additionally support integer borderRadius 0..128, integer borderWidth
0..16, and borderColor. Rounded Views paint a canvas background with native content
inset by `max(padding, borderWidth, borderRadius)`; this is not arbitrary rounded
child clipping. Rounded Buttons support mouse, Space/Enter, focus, and disabled
state; unrounded Buttons retain their original implementation. View/Text/Button
fontWeight supports normal/bold with View inheritance, and Text/Button textAlign
supports left/center/right. These styles remain static and select UVM6.
The root View fills unspecified viewport dimensions; explicit root width or
height remains fixed in pixels and is centered in the available viewport.
Other unspecified View axes resolve from child dimensions after construction and
text/visibility updates rather than being frozen before children exist.

This is an ordered native widget preview, not a CSS or LVGL layout implementation.
In particular, nested flexible containers, font metrics, button chrome, and
physical display dimensions can differ from a future LVGL backend. Unknown style
properties and invalid values are rejected. Configured display drivers and
SPI/I²C connections are validated declarations; drawing still uses Tk, and no
electrical bus transactions or display-controller behavior are emulated.

The runtime does simulate declared GPIO resources as Boolean shadow values.
Application GPIO reads and writes update that simulated state; direct runtime
commands can inject values into declared input pins. Input injection does not
trigger interrupts, execute application code, or reevaluate reactive bindings.
Snapshots expose current `gpio` values and per-command `logs`; the GUI panels and
headless CLI consume these same fields. Physical peripheral
timing, touch-controller behavior, electrical levels, and MCU memory capacity are
not modeled. See the [v2 runtime protocol](../../docs/spec/package-v2.md) for
GPIO commands and resource restrictions.

The selected display is the smaller device rectangle inside the scrollable
workspace. A 320×240 device keeps that logical size even when the workspace is
larger. Changing the resolution does not automatically shrink an application's
fonts or layout. The supplied counter uses compact spacing to fit 240×240 and
320×240 displays; applications still need to fit their intended target size.
