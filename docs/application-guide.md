# Writing SilicTS applications

This guide describes the implemented desktop workflow. Applications compile into `.uvm` bytecode packages; the Rust runtime executes instructions and callbacks, while the native Rust host renders widgets and transports serial bytes. TypeScript source is never evaluated by either host.

Run commands from the repository root. Install the dependencies described in the [checkout guide](../CONTRIBUTING.md#set-up-a-checkout). Use `npm.cmd` instead of `npm` in Windows PowerShell if `npm.ps1` is blocked.

## Entry point and files

The entry is a `.ts` or `.tsx` file containing top-level setup and application logic. `main.ts` and `index.ts` are conventions, not required filenames. There is no required exported `main()` function. A display application can import its component and explicitly call `render`:

```text
examples/counter/
  main.ts       Application startup, display/touch setup, render call
  app.tsx       Counter widgets, state, bindings, and click handlers
```

The compiler follows supported named/default imports and namespace member references from `.ts`/`.tsx`/`.js`/`.mjs` implementations and packages reachable helpers with the bytecode and resource descriptions. Named aliases, re-exports, and erased type-only imports are supported. Imported modules initialize once in dependency order and may execute supported top-level statements. Suitable source-package entries can also resolve; an installed package or a `.d.ts` declaration alone does not establish runtime compatibility. See the [source-library guide](libraries-guide.md#modules-and-existing-packages).

Relative default PNG imports provide static image assets; only referenced images are compiled. Runtime execution never needs the source tree. Embedded builds need only the package; external builds also need the generated adjacent `assets/` directory. Hardware setup and styles remain static configuration. SDK APIs come from local source and declarations in `sdk/`. GPIO `read`, `write`, and `toggle` are executable TypeScript. GPIO/SPI/I2C/UART/display constructors use SDK-owned static resource definitions, and UART methods/callbacks use exact-declaration binding metadata. The UI and language primitives retain dedicated lowering.

A `.tsx` entry can instead declare a local component beside its top-level GPIO handles and call `render` with it. The [peripheral example](../examples/peripherals/src/main.tsx) uses `function PeripheralDemo()` so its event handler can access those handles. Keep this component local: a directly compiled TSX file containing an exported `App` follows the legacy UVM1 path described under [migration](#migrating-direct-tsx-builds).

## Reusable helpers and SDK functions

Use ordinary synchronous or async functions in source modules. Supported functions include optional/default/rest parameters, binding patterns, generic signatures, and overload declarations with an implementation. Helpers can exchange supported scalar values, records/arrays, class instances, callbacks, Error values, immutable SerialBuffers, managed binary memory, and opaque hardware handles. For example, [examples/modules/src/logic.ts](../examples/modules/src/logic.ts) contains:

```ts
import { toggle, type GpioOutput } from '@silicts/hardware';

export function toggleAndRead(pin: GpioOutput): boolean {
	toggle(pin);
	return pin.read();
}
```

The application creates its output at entry top level, then calls this helper from a button handler. `toggle` is implemented in [SDK TypeScript source](../sdk/hardware/src/gpio.ts); the compiler includes its reachable code, and only GPIO read/write uses trusted native bindings. The handle is an opaque VM value, so constructing a matching-looking object does not grant GPIO access.

```sh
npm run build:modules
node tools/silicts.mjs run out/modules.uvm
```

`npm run sim:modules` builds and opens the same example. Click **Toggle LED** to change GPIO7 and inspect the output square, text, and Console. Reset restores the output and state.

An application table such as `export const math = { add };` can be an ordinary object with callable properties. Calls such as `math.add(1, 2)` may retain the older static-table encoding when every use is a direct member call; using the table as a runtime value selects UVM13. Trusted SDK constructor namespaces retain their static restrictions. Supported function values and closures began in UVM10; UVM13 adds receiver/rest metadata and ordinary value operations. See the [modules guide](modules-guide.md), [source-library guide](libraries-guide.md), and [class/decorator guide](classes-guide.md) for the implemented boundaries.

## Display application

The checked-in [counter entry](../examples/counter/src/main.ts) builds for `uvm-esp32s3-reference` and demonstrates explicit custom SPI display and I2C touch wiring. Its setup is:

```ts
// main.ts — SilicTS application startup
import { spi, i2c } from '@silicts/hardware';
import { target } from '@silicts/target';
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { render } from '@silicts/ui';
import { App } from './app';

const displayBus = spi.open({
	port: 'SPI2',
	pins: { sck: target.pins.DISPLAY_SCK, mosi: target.pins.DISPLAY_MOSI },
});
const touchBus = i2c.open({
	port: 'I2C0',
	pins: { sda: target.pins.I2C_SDA, scl: target.pins.I2C_SCL },
	frequencyHz: 400000,
});
const touch = createTouch({
	driver: 'ft6336g',
	connection: {
		bus: touchBus, address: 0x38,
		reset: target.pins.GPIO15, interrupt: target.pins.GPIO16,
	},
});
const display = createDisplay({
	driver: 'st7789', width: 320, height: 240, rotation: 90, touch,
	connection: {
		bus: displayBus, cs: target.pins.DISPLAY_CS,
		dc: target.pins.DISPLAY_DC, reset: target.pins.DISPLAY_RESET,
	},
});
console.log('Counter application started');
render(App, { display });
```

For a small application, `app.tsx` can be:

```tsx
// app.tsx — SilicTS reactive component
import { state } from '@silicts/core';
import { View, Text, Button } from '@silicts/ui';

export function App() {
	const count = state(0);
	return (
		<View style={{ flex: 1, padding: 16, gap: 8 }}>
			<Text>Count: {count.value}</Text>
			<Button onClick={() => count.value++}>Increase</Button>
		</View>
	);
}
```

The checked-in counter has additional buttons and styles. Its [wiring guide](../examples/counter/README.md) lists GPIOs, optional touch control wires, and hardware limitations. Build and run that example with:

```sh
node tools/silicts.mjs build examples/counter/src/main.ts --target uvm-esp32s3-reference -o out/counter.uvm
node tools/silicts.mjs inspect out/counter.uvm
node tools/silicts.mjs run out/counter.uvm
```

`npm run build:counter` and `npm run sim` are shortcuts for the build and run steps. The startup message appears in the always-visible **Console** pane at the bottom of the simulator. Drag the divider above it to resize the pane; it remains visible when you switch inspector tabs. `console.error(...)` messages appear in red; logging an error does not stop the application.

One display, one optional touch resource, and one root component are currently supported. Attach the touch handle with `createDisplay({ width, height, touch })`, then pass the display to `render`. Optional `rotation: 0 | 90 | 180 | 270` rotates physical output and touch mapping together; width/height remain the final logical viewport dimensions. Hardware setup is static configuration; resources are initialized before startup bytecode runs. Named child components expand at compile time; see [static component composition](modules-guide.md#static-component-composition). Dynamic widget creation and runtime resource creation remain unsupported. The [feature tracker](feature-status.md) records the current language and UI subset.

Resource handles are known valid after build-time configuration checks. Direct conditions on a handle are true and `!handle` is false; they do not detect a missing physical device. Invalid resource declarations fail compilation and cannot be recovered with runtime `try/catch`.

The counter deliberately specifies both drivers, both bus connections, dimensions, and rotation so they can be customized. Its FT6336G declaration supplies external touch hardware; the reference board still has no default touch controller. Applications may instead use the selected profile's matching display defaults: ST7789 wiring for the reference board, ILI9341 for Hosyond, or virtual for desktop. The [Hosyond example](../examples/display/src/main.ts) uses `const touch = createTouch(); const display = createDisplay({ touch });` to select onboard wiring and a 320×240 viewport at 90 degrees. Desktop defaults to 320×240 at 0 degrees. Each explicit application value overrides its board default; dimensions are not silently exchanged when rotation changes. Use all three overrides `width: 240, height: 320, rotation: 0` for Hosyond portrait. Different drivers or custom connections need explicit dimensions and do not inherit onboard display geometry/calibration.

`createTouch()` and `createTouch({})` select the board's touch controller, an inactive resource when a physical board has none, or virtual input on desktop. `createDisplay()` selects a board display without touch when its defaults are complete. Omitting `touch` from `createDisplay` disables physical touch; simulator mouse/console interaction remains available. See [display and touch setup](display-touch-guide.md) for disabling touch, external FT6336G wiring, and compatibility details.

## Desktop display without physical wiring

Use the `desktop` build target when testing UI independently of a board. The checked-in [desktop entry](../examples/desktop/src/main.ts) imports the same counter component and lets `createDisplay({ width: 320, height: 240 })` and `createTouch({})` select virtual devices. Explicit `driver: 'virtual'` is also supported.

```sh
npm run build:desktop
node tools/silicts.mjs run out/desktop.uvm
```

For bootstrap entry builds, omitting `--target` selects `desktop`. Reference-board aliases such as `DISPLAY_SCK` and `STATUS_LED` require the reference target; the desktop profile instead supplies `GPIO0` through `GPIO63`.

## Display-free application

The [headless example](../examples/headless/src/main.ts) uses the reference profile's external LED and button aliases:

```ts
// main.ts — SilicTS display-free application
import { gpio } from '@silicts/hardware';
import { target } from '@silicts/target';

const led = gpio.output({ pin: target.pins.STATUS_LED, initial: false });
const button = gpio.input({ pin: target.pins.BUTTON, pull: 'up' });

led.write(true);
console.log('Display-free application started');
console.log(led.read());
console.log(button.read());
```

```sh
npm run build:headless
node tools/silicts.mjs run out/headless.uvm
```

The CLI detects that this package has neither a display nor UARTs, prints its startup snapshot as a JSON line (decoded from the runtime's binary frame), then exits. It opens no window. The example's `logs` are `["Display-free application started", "true", "true"]`, with no widgets. GPIO7 is the simulated output; GPIO6 is the simulated pulled-up input. `console.log` produces protocol data rather than raw text mixed into stdout. Display-free UART applications instead open the host GUI by default to keep their serial endpoints available; explicit `--headless` still prints snapshots and exits.

To inspect this display-free application interactively, open the host's hardware panel:

```sh
node tools/silicts.mjs run out/headless.uvm --gui
```

This uses the native Rust simulator. The window shows Runtime, GPIO, Peripherals, Wiring, Serial and Storage tabs plus the bottom Console pane, with no application display or display-size controls. Changing GPIO6 updates its simulated input level; the existing startup logs and GPIO7 output stay unchanged until application code executes. UART callbacks and [timers](async-guide.md) are implemented event sources; GPIO edge callbacks are available when explicitly registered; see the [GPIO workbench](gpios-guide.md). Application execution runs on a worker, keeping Stop/Reset and GTK responsive. Optional `scheduler.yield()` gives platform work time to run synchronously; an `await` lets other application tasks execute. Callbacks remain serialized between suspension points. See [execution and watchdogs](system-guide.md).

For direct JSON-line protocol access, run the Rust host on Windows after building it:

```powershell
.\target\debug\uvm-runtime.exe out\headless.uvm
```

Then enter these protocol commands in that process:

```text
gpio 6 0
snapshot
reset
dispose
quit
```

`gpio 6 0` changes the declared input's simulated level; it does not trigger an interrupt or rerun startup. Outputs cannot be driven with this command. Reset recreates resources and reruns startup; dispose releases them. On other hosts, the executable is `./target/debug/uvm-runtime`; a custom Cargo target directory changes that path.

## Interact with peripherals

The [peripheral example](../examples/peripherals/src/main.tsx) combines a display, GPIO input/output, and declared SPI/I2C wiring in one TSX entry:

```sh
npm run build:peripherals
node tools/silicts.mjs run out/peripherals.uvm
```

1. Open the **GPIO** tab. GPIO6 starts High from its pull-up configuration, with a green `1` square; GPIO7 starts Low, with a slate blue `0` square.
2. Click GPIO6's input square to request the opposite level. You can also focus it and press Space or Enter. Wait for the runtime-confirmed value; the square keeps its previous level and controls are disabled while the command is pending.
3. Click **Read input and drive LED** in the application display. Its bytecode handler reads GPIO6, writes that value to GPIO7, updates the last-sample text and sample count, and logs both values.
4. Read the resulting message in the bottom **Console** pane and observe GPIO7's read-only output square. Toggle the input square again: the application's sampled text and output remain at their previous values until you click its button again.
5. Use **Reset** to restore initial state and GPIO levels and rerun startup.

Every pin keeps a textual High/Low label alongside its square. Green `1` means High, slate blue `0` means Low, and a gray dash with Unavailable means no active level is available. Output squares are indicators only; clicking them cannot drive an output.

The inspector tabs have distinct responsibilities:

| Tab | Behavior |
| --- | --- |
| Runtime | Shows scalar state and execution counters |
| GPIO | Clickable input squares request a toggle; squares and text show confirmed levels, and outputs are read-only |
| Wiring | Shows the compiled target, ports, bus pins, display connection, and applicable address/frequency/mode; configuration is read-only |
| Peripherals | Adjust ADC samples with a slider or numeric field and inspect PWM and counters |
| Serial | Attach a native COM/PTY endpoint or [mirror UART traffic to PuTTY](serial-guide.md#try-putty-without-a-com-driver) |
| Storage | [Choose host folders for the app’s drives](filesystem-guide.md#select-folders-in-the-desktop-simulator) and press **Reset** to apply |

The resizable Console pane below the main workspace collects application log messages across commands. It stays visible independently of the selected inspector tab. Use **Copy** to copy the current log and **Clear** to clear the displayed history. **Stop** leaves the window open and releases the app’s resources. **Reset** runs startup again.

GPIO input changes use the existing `gpio PIN 0|1` command. In this example, only the application button's `click` command executes its handler. No GPIO interrupt, automatic polling, or timer callback is implied. General SPI/I2C transfers and explicit simulated replies are demonstrated by the separate [bus driver example](bus-libraries-guide.md). The Wiring tab does not provide a bus-response editor. ADC/PWM/PCNT/MCPWM/RMT interaction is demonstrated by the [GPIO workbench](gpios-guide.md). UART callbacks are supported separately. Wiring describes declarations, and GPIO7 represents a virtual output rather than a connected LED.

Input controls are disabled during pending commands, after an execution fault, or after disposal. Faulted/disposed levels are shown as unavailable; reset recreates resources and refreshes the panel. Closing the window releases the in-process VM and closes serial workers. The same panels work with `out/headless.uvm --gui`, but that startup-only example has no application handler to sample later input changes.

## Retained screens and progress

The [Smart Hub showcase](smart-hub-guide.md) is the larger UI example:

```sh
npm run sim:smart-hub
```

Its display-sized overview opens EV charging, Smart Home, Smart Meter, and Climate screens. Layout constants derived from `display.getWidth()` and `display.getHeight()` choose compact or larger arrangements during compilation. Start/pause and manually advance charging, toggle home controls, switch energy fixtures, or adjust temperature. Returning to Overview preserves state; **Reset** restores the complete initial application. Clock/date/weather/chart values are fixtures, charging advances only after a button event, and no real device or audio playback is involved.

Use `visible={booleanExpression}` on a non-root View to switch retained pages. The root is always visible. Hidden pages leave the layout and reject input, but their widgets, state, bindings, subscriptions, and images stay allocated; hidden bindings can still update. Navigation does not rerun startup or mount new components. Both the renderer and Rust runtime reject clicks through hidden ancestors. This does not implement structural conditional JSX or lazy loading.

`Progress` takes a required pure numeric `value` expression and an optional static `variant="bar"` or `variant="ring"`. Values must be finite percentages from 0 through 100; invalid results panic during binding evaluation rather than being clamped. The ring displays a percentage rounded half upward. Progress styles accept only integer width/height from 1 through 1024, color for the fill, and backgroundColor for the track. Defaults are 160×12 for a bar and 96×96 for a ring. Progress has no children or click handler.

Additional static styling includes View/Button borderRadius (integer 0..128), borderWidth (0..16), and borderColor; View/Text/Button fontWeight (`normal`/`bold`, inherited through Views); and Text/Button textAlign (`left`/`center`/`right`). Rounded View content uses an inset of `max(padding, borderWidth, borderRadius)`. This paints rounded panels without arbitrary rounded child clipping, shadows, gradients, or CSS layout. Rounded Buttons retain mouse, Space/Enter, focus, and disabled behavior.

These features select [UVM6](spec/package-v6.md). The VM produces typed updates only for text, View visibility, and Progress value. Styles, widget structure, image sources, and Progress variants remain static. See the [Smart Hub guide](smart-hub-guide.md#retained-screens) for source patterns and lifecycle details.

Static style values can use scalar constants, display metadata getters, arithmetic, comparisons, and conditional expressions. For example, `width: display.getWidth() - 24` resolves during compilation. Imported scalar layout constants can be shared across components; changing the display configuration requires recompilation. A calculation with a member of an `enum` or a `static readonly` member has the result of the program, so `Size.Width / 2` with a width of 325 is 162. A calculation that only has literals, other constants and display sizes keeps its fraction: `325 / 2` is 162.5. Use `Math.trunc` if a layout needs the whole number. A color is a string or a `0xRRGGBBAA` number, for example `backgroundColor: 0xff0000ff`.

A style value that depends on state, such as `backgroundColor: pressed.value ? 'navy' : 'gray'` or `width: level.value * 2`, compiles to a typed reactive binding ([UVM37](spec/package-v37.md#reactive-styles)). The binding is pure, like other bindings: it returns a dimension, a color or an enumeration choice, and the runtime updates only that entry of the widget's binary style record. Color strings must be literals (conditional branches are fine). A computed color must be a `0xRRGGBBAA` number. An out-of-range result is a binding failure. The same per-widget property rules apply as for static styles. See [display metadata](display-touch-guide.md) and the [Smart Hub layout](../examples/smart-hub/src/layout.ts).

## Images and source assets

```sh
npm run build:assets
node tools/silicts.mjs run out/assets.uvm
```

Store PNGs in an `assets/` directory or another convenient source folder. Import `Image` from `@silicts/ui` and a source file with a relative default import such as `import logo from './assets/logo.png'`. Then use `<Image source={logo} fit="contain" style={{ width: 64, height: 64 }} />` in the mounted component.

The compiler decodes referenced PNGs to immutable pixels: RGBA8 for desktop builds, and the RGB565 panel format ([UVM36](spec/package-v36.md)) for firmware board targets. `--assets embedded` (the default) requires at least UVM5. `--assets external` writes compiled pixel files under `assets/` beside the output and requires at least UVM8; move those files together with the package. Other features can select a higher version, including UVM9 helper calls, without changing the chosen storage mode. Repeated references share data. Files merely present in a source assets folder are not compiled, and execution never needs source images.

Both modes use on-demand image reads and a bounded native image cache. `node tools/silicts.mjs run out/assets.uvm --asset-cache-mib 4` sets its RGBA budget (1–64 MiB, default 4). The inspector reports residency; hidden unused images are evicted as needed. A visible screen whose image working set exceeds the budget reports a host error. See the [asset memory guide](assets-guide.md#load-only-the-images-in-use) for drawing/graphics overhead and file validation.

Image supports static `contain` (default), `cover`, and `stretch` fits with nearest-neighbor scaling. Its styles are limited to integer width/height from 1 through 1024 and backgroundColor. Natural dimensions apply when no size is supplied; a single supplied axis preserves the source aspect ratio. Sources cannot be swapped by handlers, and Images have no children, events, or text bindings. Fonts, audio, SVG, JPEG, animated PNG, arbitrary raw assets, and runtime file access are not implemented. See the [assets guide](assets-guide.md) for the full source example, PNG restrictions, transparency, and byte limits.

## UART send and receive

Import `uart` from `@silicts/hardware` and declare `const serial = uart.open({ port: 'UART1', pins: { tx: 17, rx: 18 }, baudRate: 115200 })` at entry top level. Register `serial.onData((buffer) => { serial.write(buffer); console.log('Received', buffer.length, 'bytes'); });` to receive each chunk directly. The immutable buffer supports `length`, `byteLength`, numeric indexing, and `toString('utf8')`/`toString('hex')`; writes accept buffers, integer bytes, or UTF-8 strings. Check bounds before indexing. Register one callback with one plain identifier parameter per UART; supported async callbacks retain their event buffer across `await`. Received SerialBuffers cannot be mutated; use `Buffer.from(received)` for a writable copy. UART writes accept managed binary views as well, sending only the view byte range. Buffers cannot be stored in scalar state. See the [buffer guide](buffer-guide.md). Legacy `onReadable`/`read()` remain available, but cannot be combined with `onData` on one UART.

```sh
npm run build:serial
node tools/silicts.mjs run out/serial.uvm
```

This opens the host GUI even though the example has no application display. On Linux/POSIX it creates a native PTY; open the **Monitor device** path shown in the Serial tab in a serial terminal. On Windows, select an existing virtual COM pair with `--serial UART1=COM11:COM12`; the simulator opens COM11 and PuTTY uses COM12 in **Serial** mode. Windows requires a compatible virtual-pair provider; the Rust host handles COM access directly. Without a selected pair, it shows setup required and buffers startup output. TCP requires an explicit `tcp:PORT` selection and is never a fallback. The [serial guide](serial-guide.md) provides source, framing, queue bounds, and setup steps.

`onData` selects [UVM7](spec/package-v7.md). The VM delivers each accepted 1..256-byte chunk once and does not copy it into the legacy read queue. Chunks may divide messages, lines, or UTF-8 characters; text conversion is not a streaming decoder. Older UART APIs retain UVM3 or the higher version needed by their other features. A UART callback is an explicit bytecode event, not general closure support, a timer, or a GPIO interrupt. Host endpoint selection does not modify compiled UART/pin configuration.

## Handle application errors

```sh
npm run build:exceptions
node tools/silicts.mjs run out/exceptions.uvm
```

Click **Catch an error** to run a handler that throws, catches, updates state, writes a red error log, and logs its `finally` cleanup while the application stays usable. **Throw uncaught error** logs its `finally` cleanup before panicking the application: Console shows the failure, active widgets/resources are released, and input controls stop. **Reset** recreates the initial state and reruns startup.

Bootstrap applications support `throw`, nested `try/catch`, `try/finally`, `try/catch/finally`, `new Error()` or `new Error(string)`, read-only Error `.name`/`.message`, `instanceof Error`, and `console.error`. A catch variable is `unknown`; pass it directly to `console.error` or narrow it before reading properties. Finalizers run after normal completion, explicit throws/rethrows, and function returns; a finalizer return/throw replaces the pending result. Explicit throws and supported Promise rejections use catch/finally handling. Runtime type/native traps and exhausted budgets remain fatal and bypass application catch/finally, while compilation, package validation, and static resource errors happen before application execution.

These features select at least UVM4 and work in startup, click handlers, and UART data/readable callbacks, including handlers in imported TSX components. UVM9 helpers propagate explicit throws to callers and preserve Error identity and finally ordering across calls. Finally uses existing bytecode instructions and handlers without a separate format change. Other features can select a higher package version without changing that ordering. UVM13 also supports throwing ordinary objects and calling class methods/accessors through the same exception machinery. Errors cannot be stored in scalar state cells; Error mutation, subclasses, causes, and stacks remain unsupported. Rejected `Promise.any` exposes an AggregateError with supported `name`, `message`, and `errors` reads. Labelled and unlabelled `break` and `continue` run finalizers for the regions they leave. A startup panic can be shown in the GUI, but reset will panic again if the same unconditional throw remains. Fatal call-depth, explicit instruction-budget, cancellation, and watchdog failures bypass application catch/finally. The [error-handling guide](error-handling.md) covers cleanup ordering, log severity, and recovery boundaries.

## Logging

Use global `console.log(...)` for ordinary messages and `console.error(...)` for error-level messages. No import is required. Calls accept zero or more supported runtime values, including Error values, received buffers, and UVM13 ordinary objects/arrays. Values typed `any` still must come from supported operations; the annotation does not add JavaScript APIs. `undefined` is distinct from `null` and prints as `undefined`. See [console and runtime status](error-handling.md#console-and-runtime-status). Logging is available in startup and event handlers, including UART data/readable callbacks. UART `write(...)` sends serial bytes separately from diagnostic logs.

```ts
console.log('Count:', 3, true, null);
console.log();
console.error('An operation failed');
```

These calls append `"Count: 3 true null"`, `""`, and `"An operation failed"` to `logs`, with aligned `logLevels` of `"log"`, `"log"`, and `"error"`. Arguments are evaluated once, from left to right, converted using uVM's [display conversion](spec/package-v1.md#register-instructions), and joined with a single space into one entry per call. Errors display as `Error: message`, or `Error` for an empty message. Zero arguments produce one empty entry. Format-placeholder substitution, general object inspection, and console methods other than log/error are unsupported; for example, `console.log('%d', 3)` records `"%d 3"`.

Logs remain structured protocol data, not raw stdout lines. Both severities share at most 256 entries and 65,536 aggregate UTF-8 bytes per command; exceeding either limit panics the application. The ordinary produced-string and instruction limits also apply. Normal snapshot/dispose commands clear pending logs, and reset returns any new startup logs. The read-only `assets` command preserves logs and other pending output without executing instructions. A panic retains bounded logs from the failing command and stores its failure separately, independent of the log quota. Reactive bindings cannot log. `console.error` itself does not throw or panic.

The simulator's bottom Console pane displays both methods in display and hardware-only GUI sessions, with error-level messages in red. It retains a separate history across commands, capped at 256 display lines and 65,536 decoded characters including its line-break budget. Multiline messages are split into display lines; old history is discarded to stay within these bounds. **Clear** clears this local history without sending a runtime command. **Reset** clears it, then displays the new startup logs or panic. These display limits do not change runtime log limits or suppress its separate structured failure diagnostic.

The older `log(value)` import from `@silicts/core` remains as deprecated single-argument compatibility; new code should use global `console.log`.

## SDK surface and current boundaries

| Module or global | Implemented API | Current boundary |
| --- | --- | --- |
| `console` (global) | `console.log(...values)`, `console.error(...values)` | Bounded diagnostics for supported values, including UVM13 records/arrays; no recursive object inspector or format substitutions |
| `Error` (global) | `new Error(string?)`, read-only name/message, `instanceof Error` | UVM4 local values; no state storage, mutation, causes, stacks, or subclasses |
| `@silicts/core` | Scalar `state(...)` | No timers, async services, or scheduler |
| `@silicts/system` | `scheduler.yield()`, `watchdog.start({ timeoutMs })`, handle `feed()`/`stop()`, `timer.getMicroseconds()` | Synchronous cooperative yielding, one application watchdog, monotonic elapsed-time clock |
| Timers (global) | `setTimeout`, `setInterval`, `clearTimeout`, `clearInterval` | Serialized callbacks, numeric timer identities, cancellation on reset/disposal |
| `Promise`, async/await | Executors with resolve/reject, async functions, top-level await, `then`/`catch`/`finally`, `all`/`race`/`allSettled`/`any` | Bounded scheduled jobs and retained frames; combinators accept ordinary arrays; see [async guide](async-guide.md) |
| Ordinary objects, arrays, classes | Properties, supported collection helpers, instances/inheritance, getters/setters, modern decorators | UVM13 bounded values; no tracing GC, full reflection, or automatic compatibility with arbitrary JS libraries; see [libraries](libraries-guide.md) and [classes](classes-guide.md) |
| Binary memory (global; optional `@silicts/buffer` import) | ArrayBuffer, numeric typed arrays, DataView, Buffer | Bounded shared storage, copying and encoding subset; see [buffer guide](buffer-guide.md) |
| `Date` (global) | Calendar-clock timestamps and supported Date operations | Platform calendar time; embedded clock must be set or synchronized separately |
| `@silicts/ui` | `View`, `Text`, `Button`, `Image`, `Progress`, `Slider`, `render(Component, { display })`; legacy `state` export | One retained tree; named child components with state/static scalar props; reactive text/View visibility/Progress value and static styles; no dynamic tree structure |
| Relative `*.png` imports | Typed compile-time Image sources | Embedded UVM5+ pixels or UVM8 generated external resources; no general application file API |
| `@silicts/display` | `setBrightness(percent)`; `createDisplay(options?)`; optional `width`, `height`, `rotation`, `touch`, `driver`, `connection` | Matching board display defaults or explicit virtual/SPI/I2C configuration; custom wiring needs dimensions. Physical ST7789/ILI9341 firmware; SSD1306 device driver remains future work |
| `@silicts/touch` | `createTouch(options?)`; optional `driver`, `connection` | Board-default or explicit `none`, desktop `virtual`, physical FT6336G single-contact button/slider input; static setup, no gestures or multi-touch; see [display/touch guide](display-touch-guide.md) |
| `@silicts/hardware` | Static `gpio.input`/`gpio.output`; source `read`, `write`, `toggle` (also on `gpio`); `spi.open`, `i2c.open`, `uart.open`, handle operations and UART callbacks | GPIO helpers compile into the package and use trusted native read/write bindings; setup and UART signatures belong to SDK modules. SPI/I2C/UART handles pass through ordinary helpers; bounded SPI transfers and I2C read/write/writeRead use [bus APIs](bus-libraries-guide.md). GPIO edge callbacks and ADC/LEDC/PWM/MCPWM/PCNT/RMT use the [documented peripheral subset](gpios-guide.md). |
| `@silicts/target` | Selected target `id`, `chip`, and `pins` aliases | Static compile-time values; no connected-device discovery |

Resource declarations use `const` and are created at entry top level. Supported opaque handles can then pass through helper parameters and returns; resource creation inside helpers remains unsupported. Startup expressions, handlers, and helpers can execute supported arithmetic, conditions, and loops. Functions support optional/default/rest parameters, array/object binding patterns, generic signatures, and overload declarations with an implementation. Object-rest bindings, nested named function declarations, custom iterator protocols and synchronous generators are supported. Async generators remain unsupported; see [iterators and generators](iterators-and-generators.md). Calls, receivers, and captured values share the bounded argument/register storage. Recursion is allowed up to 32 active frames, with shared execution/allocation budgets. Async functions and timer callbacks use the [resumable execution contract](async-guide.md).

Classic `for (initializer; condition; incrementor)` and `while` loops support labelled and unlabelled `break` and `continue`. A `for` initializer runs once; its condition runs before each iteration using supported JavaScript truthiness; its incrementor runs after the body or a `continue`, but not after a `break`. Any of the three clauses may be omitted. Initializers may use `let`/`const` declarations (including multiple declarations) or expressions; an uninitialized `let` reads as `undefined` until assigned, subject to TypeScript checking. Loop declarations have their own lexical scope. Comma-separated expressions and void helper calls are allowed in initializer/incrementor positions and expression statements. Loop exits run any `finally` blocks they leave. `do...while`, `for...in`, `for...of`, and statement/loop labels are also supported; `for await...of` awaits values from supported synchronous built-ins inside async functions or application entry. A labelled `continue` must target a loop. See [collections and control flow](collections-guide.md) and [async iteration](async-guide.md#async-iteration) for the supported inputs and cleanup rules. `var` remains unsupported.

Loops have no default instruction cap in the interpreter, LLVM AOT, or reference firmware. `--budget N` explicitly enables a finite per-command limit for testing/debugging; it includes called helpers and binding reevaluation. Memory and stack bounds remain enforced. `examples/loop/src/main.ts` counts one million iterations, measures elapsed time, and awaits a timer:

```powershell
npm.cmd run build:loop
node tools/silicts.mjs run out/loop.uvm
# console output includes Sum: 1000000 and Async check complete.
```

`examples/system/src/main.ts` adds optional yielding and explicitly feeds a watchdog during the computation. ESP32-S3 retains its automatic task watchdog until `watchdog.start()` hands monitoring to application code; stop/reset/disposal restore the automatic policy. A long non-yielding loop can therefore still trigger ESP-IDF's time-based watchdog even though there is no instruction cap. The simulator supports Stop/Reset independently of a looping VM. See the [system guide](system-guide.md) for handover, deadlines, fatal expiry, and application callback boundaries.

Reactive text, visibility, and Progress bindings may call pure helpers, including loops and local mutation. State reads inside callees participate in dependency tracking. Transitive state writes, hardware access or handle materialization, logging, Error construction, throws, and exception handlers are rejected in bindings. UART callbacks and helpers can reference state cells and supported static configuration, but cannot capture mutable or dynamically initialized startup locals. SerialBuffer references can pass through helpers during their callback; they cannot escape into state.

Named imports/re-exports can use aliases, and type-only imports/re-exports are erased after checking. Ordinary source modules support default imports and namespace member references, alongside dedicated PNG default imports. Imported modules initialize once in dependency order, including supported top-level effects. Import cycles, dynamic imports, and CommonJS remain unsupported. Only reachable helper bodies are emitted; unused declarations still undergo source/type checking.

The compiler reports unsupported syntax with a source location. [UVM13](spec/package-v13.md) adds ordinary records/arrays, true `undefined`, class/decorator lowering, and supported standard-library operations. Collection/property access that can observe mutable state or invoke accessors remains excluded from pure reactive bindings. Full JavaScript coercion, reflection, arbitrary package execution, and tracing GC are not provided. TypeScript checking verifies API shapes; the SilicTS build additionally resolves target aliases and validates resources.

## Build target and simulator preview

| Setting | Effect |
| --- | --- |
| Build `--target PROFILE` | Selects capabilities, pin aliases, and reservations; embeds target identity and normalized wiring |
| Application display width/height | Sets the compiled default display size |
| Run `--display WIDTHxHEIGHT` | Explicitly overrides preview size without changing the package |
| Run `--hardware esp32s3\|desktop` | Must match a configured package's chip |
| Run `--headless` | Executes a UI package without opening its renderer; does not remove its display metadata |
| Run `--gui` | Opens the host inspector for a display-free package without adding an application display |
| Run `--serial UART1=COM11:COM12` | Attaches a compiled UART to COM11 and displays COM12 for the serial monitor; requires an existing pair |

Preview sizes use CLI override, then a compatible explicitly saved override, then package dimensions. Changing a board description or application configuration requires rebuilding the package. A target identifies declared resources, not proof of physical wiring. See the [simulator guide](../platforms/desktop-rust/README.md) for sizing, saved settings, and pixel units.

## CLI reference

| Command | Behavior |
| --- | --- |
| `node tools/silicts.mjs targets` | Lists registered profiles |
| `node tools/silicts.mjs build ENTRY --target PROFILE -o PACKAGE` | Type-checks, validates, and emits an application package |
| `node tools/silicts.mjs inspect PACKAGE` | Verifies and prints immutable metadata without executing startup |
| `node tools/silicts.mjs run PACKAGE` | Opens the GUI for display/UART packages; otherwise prints startup and exits |
| `node tools/silicts.mjs run PACKAGE --gui` | Keeps a display-free application open in the native hardware inspector |
| `node tools/silicts.mjs run PACKAGE --headless --click 3` | Executes a compiled button event and prints snapshots |
| `node tools/silicts.mjs run PACKAGE --budget 10000 --headless` | Sets the per-command instruction budget |
| `node tools/silicts.mjs run PACKAGE --serial UART1=COM11:COM12` | Keeps the host open with UART1 on COM11 and COM12 identified for the monitor |

`run` and `inspect` use the command-line Rust runtime for metadata inspection; `UVM_RUNTIME`/`--runtime PATH` select that executable. The GUI links the VM directly and is built as `uvm-simulator`; `UVM_SIMULATOR`/`--simulator PATH` select a prebuilt GUI. No Python is required. `--click` requires `--headless`; `--gui` or `--serial` cannot be combined with `--headless`. Explicit headless mode does not keep serial endpoints open. Display-free packages reject display-size overrides; use `--gui --smoke-test` to test their inspector. The CLI exposes no deploy command yet.

## Migrating direct TSX builds

Keep the component in `app.tsx`, add a `.ts` entry that imports it, attach optional touch to the display, and call `render(App, { display })`. Build the entry and select the desired target. New bootstrap GUI applications emit at least UVM17 with explicit display orientation and touch configuration. Slider and `setBrightness` require UVM18; see the [display/touch guide](display-touch-guide.md). Headless applications continue to select the format required by their features.

Compiling a file that exports `App` directly (such as `examples/counter/src/app.tsx`) is an error: the compiler no longer emits direct-TSX UVM1 packages, and every host (firmware, the desktop runtime and the GTK simulator) rejects GUI packages older than [UVM37](spec/package-v37.md); rebuild them from their bootstrap entry. Style values that depend on state, such as `style={{ backgroundColor: on.value ? 'navy' : 'gray' }}`, need no workaround: they compile to typed reactive style bindings. Display-free packages of older versions remain supported: UART-enabled [UVM3](spec/package-v3.md), exception-enabled [UVM4](spec/package-v4.md), image-enabled [UVM5](spec/package-v5.md), retained UI [UVM6](spec/package-v6.md), serial data-event [UVM7](spec/package-v7.md), external-image [UVM8](spec/package-v8.md), helper/native-binding [UVM9](spec/package-v9.md), asynchronous [UVM10](spec/package-v10.md), binary-memory [UVM11](spec/package-v11.md), peripheral [UVM12](spec/package-v12.md), and source-library [UVM13](spec/package-v13.md). See each specification for its exact contract. The compiler selects the version required by used features; an unused helper import alone does not upgrade a package. Programs using only older features retain their encodings, including direct static GPIO operations.

A bootstrap `.tsx` entry is also supported. Use a local component such as `PeripheralDemo`, top-level resource declarations, and `render(PeripheralDemo, { display })`; build that entry with a target. An exported `App` in a directly compiled TSX file is rejected, so use the separate `.ts` entry pattern for existing exported `App` components.

If the editor cannot resolve an `@silicts/...` module, open the repository root and ensure the source is included by `tsconfig.json` along with `sdk/**/*.ts`. Keep the `@silicts/hardware` and `@silicts/display` path mappings to `./sdk/hardware/index.ts` and `./sdk/display/index.ts`; the remaining APIs use SDK declarations. The examples are included already. These imports are compiled by SilicTS and cannot be run directly with Node.js.
