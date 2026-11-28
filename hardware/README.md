# SilicTS hardware descriptions

Status: static target validation and desktop simulation. Native ESP32-S3 drivers are not implemented.

For the complete entry-to-package workflow, see the [application guide](../docs/application-guide.md). This document describes the hardware configuration accepted by that workflow.

Chip and board descriptions are literal TypeScript data checked by the SDK types. The compiler parses their syntax; it never executes these files. `catalog.mjs` resolves registered profiles and validates application resource declarations. The Rust package verifier independently validates the supported profile identities, wiring, and driver contracts before startup.

## Custom reference target

`uvm-esp32s3-reference` is an example configuration while physical hardware is undecided. It assumes an ESP32-S3-WROOM-1-N8R8 module. Profile revision `1` is a SilicTS configuration revision, not a PCB revision. The wiring is editable example data, not auto-detected hardware.

| Alias | GPIO | Example role |
| --- | --- | --- |
| `DISPLAY_SCK` | 12 | SPI2 clock |
| `DISPLAY_MOSI` | 11 | SPI2 data output |
| `DISPLAY_CS` | 10 | ST7789 chip select |
| `DISPLAY_DC` | 9 | Display command/data |
| `DISPLAY_RESET` | 8 | Display reset |
| `STATUS_LED` | 7 | External LED output |
| `BUTTON` | 6 | External button input |
| `I2C_SDA` | 4 | I2C data |
| `I2C_SCL` | 5 | I2C clock |
| `UART_TX` | 17 | UART transmit |
| `UART_RX` | 18 | UART receive |

The profile exposes the module's GPIO set and reserves GPIO35-37 for octal PSRAM. Its conservative policy also reserves USB GPIO19/20 and boot-strapping GPIO0/3/45/46. These last reservations are SilicTS reference-profile choices; they do not mean those chip pins can never be used. Chip GPIO capabilities and module restrictions are based on [Espressif's ESP32-S3 GPIO documentation](https://docs.espressif.com/projects/esp-idf/en/v5.5/esp32s3/api-reference/peripherals/gpio.html).

`desktop` supplies 64 simulated GPIOs and virtual displays without physical reservations. A chip capability description does not imply an implemented SilicTS API: the implemented ADC/PWM/PCNT/MCPWM/RMT subset is defined by SDK modules and runtime validation, not metadata alone.

## Application configuration

Select a profile at build time:

```sh
node tools/silicts.mjs targets
node tools/silicts.mjs build examples/counter/main.ts --target uvm-esp32s3-reference -o out/counter.uvm
node tools/silicts.mjs inspect out/counter.uvm
```

`@silicts/target` exposes `target.pins` aliases and target identity. Direct GPIO numbers are also accepted and validated against the same profile. `@silicts/hardware` provides `spi.open`, `i2c.open`, `gpio.input`, `gpio.output`, and `uart.open`. Handles must be declared with `const` at entry top level. GPIO handles support `read()`; output handles also support `write(boolean)`.

Resources are statically validated declarations. A direct condition on a valid
handle is true and `!handle` is false; this is not a physical-device presence test.
Unsupported pins or configuration fail the build and cannot be caught with runtime
`try/catch`. Resource setup must remain outside runtime control-flow blocks.

The SPI API accepts `port: 'SPI2' | 'SPI3'` and `pins: { sck, mosi, miso? }`. The I2C API accepts `port: 'I2C0' | 'I2C1'`, `pins: { sda, scl }`, and optional `frequencyHz` (default 400000). Bus controllers are opened once; devices refer to that shared handle. Raw SPI/I2C transfers are not yet implemented.

An I2C display can be configured with a compatible driver:

```ts
import { i2c } from '@silicts/hardware';
import { target } from '@silicts/target';
import { createDisplay } from '@silicts/display';
import { render } from '@silicts/ui';
import { App } from './app';

const bus = i2c.open({
	port: 'I2C0',
	pins: { sda: target.pins.I2C_SDA, scl: target.pins.I2C_SCL },
});
const display = createDisplay({
	driver: 'ssd1306', width: 128, height: 64,
	connection: { bus, address: 0x3c },
});
render(App, { display });
```

For this 128x64 example, `app.tsx` can contain a compact component:

```tsx
// SilicTS OLED example component
import { View, Text } from '@silicts/ui';

export function App() {
	return <View style={{ flex: 1, padding: 4 }}><Text style={{ fontSize: 16 }}>OLED ready</Text></View>;
}
```

Place both files in an example directory and build its `main.ts` with `--target uvm-esp32s3-reference`. The larger counter layout is not intended to fit this OLED's dimensions.

One display and one rendered component are supported. ST7789 uses SPI (`cs?`, required `dc`, `reset?`, `frequencyHz?`, `mode?`); SSD1306 uses I2C (`address`, `reset?`). SPI defaults to 20 MHz, mode 0. Bus/driver combinations are checked, as are pin collisions, reservations, dimensions, addresses, and controller availability. ESP-IDF also separates panel drivers from their interfaces; see its [LCD documentation](https://docs.espressif.com/projects/esp-idf/en/v5.5/esp32s3/api-reference/peripherals/lcd/index.html).

Omitting an ST7789 connection on the custom reference target uses its declared SPI2 display wiring. Other hardware configurations require explicit connections. Desktop previews can omit physical wiring; `driver: 'virtual'` is desktop-only. The supported ST7789 geometry fits 240x320 or its rotation; SSD1306 supports 128x32 and 128x64. Panel offsets, orientation control, touch input, backlight control, and panel-specific initialization are later work.

`@silicts/core` supplies display-independent `state`; global `console.log(...values)` records scalar values without an import. A display-free application can initialize GPIO and run scalar logic without importing any UI API. Runtime snapshots show simulated GPIO values and bounded logs; see [logging](../docs/application-guide.md#logging) for the supported console subset. `gpio PIN 0|1` on the runtime protocol injects an input level. Reset releases and recreates application resources; dispose clears them.

The desktop GPIO panel shows a colored square and text for each pin: green `1`/High, slate blue `0`/Low, or a gray dash/Unavailable. Click an input square, or focus it and press Space or Enter, to request the opposite of its runtime-confirmed level. The panel sends the same GPIO command and waits for acknowledgement before changing the displayed value; output squares are read-only.

Use `node tools/silicts.mjs run out/headless.uvm --gui` to open the inspector for a built display-free package. The Runtime/GPIO/Peripherals/Wiring/Serial tabs sit above an always-visible, resizable Console pane for `console.log(...)` output. This adds no application display and does not rerun startup when GPIO inputs change. GPIO callbacks run when explicitly registered with onChange; timers can perform application polling. The [GPIO workbench](../docs/gpios-guide.md) demonstrates these alongside ADC, PWM, PCNT, MCPWM and RMT.

The [peripheral example](../examples/peripherals/main.tsx) demonstrates the full interaction: toggle GPIO6's input square, then click the application's button to read it, write GPIO7, update its output square and reactive text, and log the result. Its Wiring tab lists the SPI display and I2C bus as read-only declarations. Raw SPI/I2C transfers are not implemented. ADC input, PWM state, PCNT pulse injection and RMT loopback are available in the Peripherals tab for packages declaring those resources. See the [walkthrough](../docs/application-guide.md#interact-with-peripherals) for commands and reset behavior.

GPIO also has executable SDK helpers: `import { read, write, toggle, type GpioOutput } from '@silicts/hardware'`. The same functions are available as `gpio.read`, `gpio.write`, and `gpio.toggle`. Their [TypeScript implementation](../sdk/hardware/src/gpio.ts) compiles into the package and uses trusted native read/write bindings. Ordinary helpers may accept or return opaque GPIO handles, but creation remains static at entry top level and handles cannot be forged or stored in scalar state. Run `npm run sim:modules` for the [local-helper example](../examples/modules/main.tsx). See the [modules guide](../docs/modules-guide.md) for UVM9 calls and limits. Existing direct static handle reads/writes retain their earlier package encoding. SPI/I2C/UART/display setup now uses per-module SDK definitions for options and defaults, while the hardware catalog checks target capabilities and wiring conflicts. UART method and callback descriptors retain their existing bytecode and event semantics.

## UART configuration and desktop endpoints

Both current profiles expose UART0, UART1, and UART2. Declare each controller once,
with required TX/RX pins and optional framing:

```ts
// SilicTS UART configuration example. Project license not yet selected.
import { uart } from '@silicts/hardware';
import { target } from '@silicts/target';

const serial = uart.open({
	port: 'UART1',
	pins: { tx: target.pins.UART_TX, rx: target.pins.UART_RX },
	baudRate: 115200,
	dataBits: 8,
	parity: 'none',
	stopBits: 1,
});
serial.write('SilicTS serial ready\r\n');
```

The reference aliases above resolve to GPIO17/18. Baud rates are 1..5,000,000,
data bits 5..8, parity `none`/`odd`/`even`, and stop bits 1 or 2; defaults are
115200 and 8N1. TX requires output/UART capability and RX requires input/UART
capability. Both pins must be exposed, unreserved, distinct, and free of other
resource claims, including GPIO, SPI/I2C, display controls, and other UARTs.

UART handles accept `onData((buffer) => { ... })` at entry top level. The callback
runs in Rust once per accepted chunk and receives immutable bytes directly.
`serial.write(buffer)` forwards exact bytes; `buffer.length`, `buffer[index]`, and
UTF-8/hex `toString` conversion support parsing. Buffer indexing is bounds-checked;
buffers cannot be mutated or stored in scalar state. `onData` selects UVM7.
Legacy `read()` and `onReadable` retain their FIFO behavior and older package
versions; a UART cannot register both callback modes. Firmware UART drivers remain
unimplemented. See the [UVM7 contract](../docs/spec/package-v7.md).

The Serial tab connects declared UARTs to native Linux/POSIX PTYs or selected
Windows COM pairs. Linux creates a PTY automatically; Windows waits for pair setup. Endpoint names are host settings, independent of controller
numbers and pin assignments. A display-free UART package opens the host GUI by
default to keep its endpoints available. Rust handles COM access directly; local terminal testing needs a
separately installed virtual COM pair for local PuTTY communication in Serial mode.
TCP requires explicit selection, uses PuTTY Raw mode, and creates no COM device. See the [serial guide](../docs/serial-guide.md)
for complete API examples, connection setup, and lifecycle limits.

## Target contract

UVM2 stores a target ID/revision, chip ID, normalized resource configuration, optional display, and startup function. UVM3 adds UART descriptors and readable callback references; UVM4 adds application exceptions and error logs while preserving that hardware data. Older encodings remain supported. A caught explicit throw can let application code continue, but fatal VM/native-operation traps still release active resources and require reset; see [error handling](../docs/error-handling.md). Firmware must implement the required native capabilities; choosing a driver in an application does not install native code. The current desktop host models resource state, transports UART bytes, and renders widgets without reproducing electrical behavior, panel timing, or MCU memory use.

Changing aliases/default wiring within a supported profile changes the package's explicit pin assignments. Adding a new chip/profile or changing reserved-pin policy currently requires updating the compiler catalog and Rust verifier together and extending cross-language tests. Future platform hosts should supply their own versioned capability catalogs; there is no arbitrary custom-target plugin loader yet.

The editable reference definition is [boards/uvm-esp32s3-reference.ts](boards/uvm-esp32s3-reference.ts), with chip capabilities in [chips/esp32s3.ts](chips/esp32s3.ts). Profile registration and compiler validation live in [catalog.mjs](catalog.mjs); the host enforces its supported targets in [runtime/src/hardware.rs](../runtime/src/hardware.rs). After changing shared target rules, run `npm test` (including Cargo tests) and the applicable simulator checks described in the [project README](../readme.md#tests).
