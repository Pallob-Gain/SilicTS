# SilicTS hardware descriptions

Status: static target validation, desktop simulation, and experimental ESP32-S3 firmware drivers. Native LCD drivers are ST7789, ILI9341 and GC9A01A; touch drivers include FT6336G and CST816S. GC9A01A/CST816S have host/build validation only; physical testing remains pending. SSD1306 remains declaration/simulation only.

For the complete entry-to-package workflow, see the [application guide](../docs/application-guide.md). This document describes the hardware configuration accepted by that workflow.

Chip and board descriptions are versioned JSON data. The compiler discovers definitions by ID or accepts a local board path; there is no source-code-maintained list of board names. Legacy explicitly selected literal TypeScript descriptions remain readable as data and are never executed. The build freezes only required capability and driver metadata into UVM26, and Rust independently validates resource bounds and wiring before startup. Follow the [board and driver guide](../docs/board-and-driver-guide.md) to add your own board or native driver package.

## Memory hardware

Board JSON declares physical memory separately from console/build policy:

```json
{
	"memory": {
		"flash": { "sizeMiB": 16 },
		"psram": { "sizeMiB": 8, "interface": "octal" }
	}
}
```

A 2 MiB quad-PSRAM board instead declares `{ "sizeMiB": 2, "interface": "quad" }`. The builder selects that interface at 80 MHz and keeps ESP-IDF capacity auto-detection and the PSRAM atomic workaround. Capacity is declared hardware information, not a host measurement or a guarantee that an application fits. Explicitly absent PSRAM is not currently supported by the ESP32-S3 firmware builder.

New references use `memory.flash.sizeMiB`; the deprecated `firmware.flashSizeMiB` remains compatible and must agree if both are supplied. Legacy ESP32-S3 descriptions without memory metadata retain the 8 MiB octal assumption. Board-policy version 3 freezes explicit memory into the package, avoiding runtime board JSON lookup and preserving firmware rebuilds without source files. See [physical memory](../docs/board-and-driver-guide.md#describe-physical-memory) for the full contract.

## Custom reference target

Optional `drives` entries describe storage by name, independently of display and
network configuration. The Hosyond profile declares a FATFS `flash` drive in a
2 MiB partition at offset `0x800000`, and an `sd` drive on SDMMC1 using its declared
CLK38/CMD40/D0-39/D1-41/D2-48/D3-47 wiring. The desktop profile declares `flash` as
a private host directory. These definitions claim pins and select firmware
backends only when filesystem operations are linked.

`DriveDefinition` also accepts SD SPI and eMMC SDMMC descriptions. Flash partitions
must fit the board and remain beyond the existing first-8-MiB firmware/assets
layout. Consequently the current 8 MiB reference profile has no internal flash
filesystem partition. It can use an explicitly wired SD/eMMC drive. See the
[filesystem guide](../docs/filesystem-guide.md) for complete schemas, explicit
formatting and current hardware-validation limits. Merely mounting storage must
never erase it.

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

The `hosyond-esp32s3-2.8cap` profile describes the user-specified Hosyond ES3C28P N16R8 board (16 MiB flash and 8 MiB octal PSRAM). Its onboard ILI9341V LCD uses SPI2 SCK12/MOSI11/MISO13/CS10/DC46; GPIO45 drives its active-high backlight. LCD reset shares CHIP_PU and uses software reset. The FT6336G uses I2C0 SDA16/SCL15, reset18, interrupt17, address0x38. The [display/touch example](../examples/hosyond-display/README.md) documents setup, limits, and physical checks.

Selecting its onboard display reserves the backlight. Select touch separately with `createTouch({})`, attach that handle in `createDisplay({ width, height, rotation, touch })`, and call `render(App, { display })`; touch claims its I2C bus and control pins. The display maps touch into its logical viewport for all four rotations. Omit the display's touch option or attach `createTouch({ driver: 'none' })` for a display-only application. Older packages retain their original orientation and implicit onboard touch behavior. Touch is single-contact input, including button, slider, and native LVGL scroll interaction. PWM brightness is available; multi-touch remains unsupported. The user-supplied hardware provenance is preserved below. Pin aliases alone do not enable peripheral drivers.

Physical sensor calibration belongs to `defaultTouch.orientation`, independently
of `defaultDisplay.orientation`. The optional Boolean flags are `swapXY`,
`mirrorX`, and `mirrorY`; Hosyond explicitly sets all three to false. Transform
order is raw-axis swap with matching extents, native portrait-axis mirrors, then
the display's application rotation. Display mirror flags never flow into touch.

`createTouch({ orientation: { mirrorX: false } })` overrides one sensor default
while retaining its other flags. Board calibration applies only to its selected
touch driver with omitted connection; explicit touch wiring starts from false
defaults and must supply any needed corrections. Unknown keys and nonboolean
flags fail validation. Virtual/inactive touch accepts no orientation settings.
All-false calibration is omitted from normalized hardware records to preserve
older package encoding. See [touch calibration](../docs/display-touch-guide.md#independent-touch-calibration)
for the public options and coordinate convention.

Select a profile at build time:

```sh
node tools/silicts.mjs targets
node tools/silicts.mjs build examples/counter/main.ts --target uvm-esp32s3-reference -o out/counter.uvm
node tools/silicts.mjs inspect out/counter.uvm
```

`@silicts/target` exposes `target.pins` aliases and target identity. Direct GPIO numbers are also accepted and validated against the same profile. `@silicts/hardware` provides `spi.open`, `i2c.open`, `gpio.input`, `gpio.output`, and `uart.open`. Handles must be declared with `const` at entry top level. GPIO handles support `read()`, `setMode(mode)` and `getMode()`; `write(boolean)` requires a current output mode. Mode changes retain the original reservation and can select input, pull-up/pull-down input, push-pull output or open-drain output. See [GPIO modes](../docs/gpios-guide.md#changing-a-pins-mode).

Resources are statically validated declarations. A direct condition on a valid
handle is true and `!handle` is false; this is not a physical-device presence test.
Unsupported pins or configuration fail the build and cannot be caught with runtime
`try/catch`. Resource setup must remain outside runtime control-flow blocks.

The SPI API accepts `port: 'SPI2' | 'SPI3'` and `pins: { sck, mosi, miso? }`. The I2C API accepts `port: 'I2C0' | 'I2C1'`, `pins: { sda, scl }`, and optional `frequencyHz` (default 400000). Bus controllers are opened once; devices refer to that shared handle. Bounded raw SPI/I2C transfers are implemented; see the [bus driver example](../examples/bus-driver/main.ts).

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

One display, one optional touch controller, and one rendered component are supported. Omitted drivers resolve from the selected board: desktop supplies virtual display/touch, the reference board supplies ST7789 without physical touch, and Hosyond supplies ILI9341/FT6336G. `createTouch({})` is inactive on a physical board without a default controller. Explicit physical touch drivers require board defaults or an explicit I2C connection. See the [display/touch guide](../docs/display-touch-guide.md).

ST7789 and ILI9341 use SPI (`cs?`, required `dc`, `reset?`, `frequencyHz?`, `mode?`); SSD1306 uses I2C (`address`, `reset?`). SPI defaults to 20 MHz, mode 0. Bus/driver combinations are checked, as are pin collisions, reservations, dimensions, addresses, and controller availability. ESP-IDF also separates panel drivers from their interfaces; see its [LCD documentation](https://docs.espressif.com/projects/esp-idf/en/v5.5/esp32s3/api-reference/peripherals/lcd/index.html).

Omitting an ST7789 connection on the custom reference target or an ILI9341 connection on the Hosyond target uses the board's declared SPI2 wiring. Other hardware configurations require explicit connections. Desktop previews can omit physical wiring; `driver: 'virtual'` is desktop-only. Display `rotation` is optional and accepts 0/90/180/270 clockwise degrees. Width/height are the final logical viewport: ST7789 fits 240x320 native bounds (swapped at 90/270), and ILI9341 requires exactly 240x320 at 0/180 or 320x240 at 90/270. SSD1306 supports 128x32 and 128x64 declarations with 0/180 rotation but has no physical firmware driver. Arbitrary panel offsets remain later work.

Board `defaultDisplay` supplies optional `width`, `height`, and `rotation` directly. Hosyond declares `width: 320`, `height: 240`, and `rotation: 90`; desktop declares a 320×240 virtual viewport at 0 degrees. `createTouch()` accepts omitted options, and `createDisplay({ touch })` uses the selected display's defaults. `createDisplay()` uses the defaults without attaching touch. Application values override each field independently; selecting Hosyond portrait requires `width: 240`, `height: 320`, and `rotation: 0` together. No dimensions are silently swapped.

Board geometry and orientation defaults apply only when the selected driver and connection match its onboard display. Custom wiring or another driver requires explicit dimensions and uses its own orientation. If no board/application rotation applies, TFT drivers choose portrait/square 0 or landscape 90, while virtual/SSD1306 use 0.

Board `defaultDisplay.orientation` supplies panel calibration (`mirrorX`, `mirrorY`, `colorOrder`, `invertColor`). Mounting mirrors apply in native portrait coordinates before application rotation. Hosyond currently uses native `mirrorX: true`, RGB order, and inversion enabled; the physical test example checks these settings against the actual panel revision.

Applications can override either mirror with `createDisplay({ mirrorX: false, mirrorY: true })`. Optional `mirrorXY` supplies the same Boolean value for both axes; an individually supplied `mirrorX` or `mirrorY` takes precedence over it. Each omitted axis then inherits the matching onboard display's mirror default, or false for custom wiring. Explicit false clears a true default. `mirrorXY` does not swap axes or change logical dimensions. All three options are static Boolean settings and remain independent of `defaultTouch.orientation`. Color order and inversion stay in the board description. UVM17 records the two resolved mirrors using its existing fields; older packages retain their original behavior. See [display mirror overrides](../docs/display-touch-guide.md#display-mirror-overrides).

`@silicts/core` supplies display-independent `state`; global `console.log(...values)` records scalar values without an import. A display-free application can initialize GPIO and run scalar logic without importing any UI API. Runtime snapshots show simulated GPIO values and bounded logs; see [logging](../docs/application-guide.md#logging) for the supported console subset. `gpio PIN 0|1` on the runtime protocol injects an input level. Reset releases and recreates application resources; dispose clears them.

The desktop GPIO panel shows a colored square and text for each pin: green `1`/High, slate blue `0`/Low, or a gray dash/Unavailable. Click an input square, or focus it and press Space or Enter, to request the opposite of its runtime-confirmed level. The panel sends the same GPIO command and waits for acknowledgement before changing the displayed value; output squares are read-only.

Use `node tools/silicts.mjs run out/headless.uvm --gui` to open the inspector for a built display-free package. The Runtime/GPIO/Peripherals/Wiring/Serial tabs sit above an always-visible, resizable Console pane for `console.log(...)` output. This adds no application display and does not rerun startup when GPIO inputs change. GPIO callbacks run when explicitly registered with onChange; timers can perform application polling. The [GPIO workbench](../docs/gpios-guide.md) demonstrates these alongside ADC, PWM, PCNT, MCPWM and RMT.

The [peripheral example](../examples/peripherals/main.tsx) demonstrates the full interaction: toggle GPIO6's input square, then click the application's button to read it, write GPIO7, update its output square and reactive text, and log the result. Its Wiring tab lists the SPI display and I2C bus as read-only declarations. ADC input, PWM state, PCNT pulse injection and RMT loopback are available in the Peripherals tab for packages declaring those resources. See the [walkthrough](../docs/application-guide.md#interact-with-peripherals) for commands and reset behavior.

GPIO also has executable SDK helpers: `import { read, write, toggle, type GpioOutput } from '@silicts/hardware'`. The same functions are available as `gpio.read`, `gpio.write`, and `gpio.toggle`. Their [TypeScript implementation](../sdk/hardware/src/gpio.ts) compiles into the package and uses trusted native read/write bindings. Ordinary helpers may accept or return opaque GPIO handles, but creation remains static at entry top level and handles cannot be forged or stored in scalar state. Run `npm run sim:modules` for the [local-helper example](../examples/modules/main.tsx). See the [modules guide](../docs/modules-guide.md) for UVM9 calls and limits. Existing direct static handle reads/writes retain their earlier package encoding. SPI/I2C/UART/display setup now uses per-module SDK definitions for options and defaults, while the hardware catalog checks target capabilities and wiring conflicts. UART method and callback descriptors retain their existing bytecode and event semantics.

## UART configuration and desktop endpoints

The current chip profiles expose UART0, UART1, and UART2. Declare each controller once,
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
versions; a UART cannot register both callback modes. ESP32-S3 firmware provides
physical UART drivers. See the [UVM7 contract](../docs/spec/package-v7.md).

The Serial tab connects declared UARTs to native Linux/POSIX PTYs or selected
Windows COM pairs. Linux creates a PTY automatically; Windows waits for pair setup. Endpoint names are host settings, independent of controller
numbers and pin assignments. A display-free UART package opens the host GUI by
default to keep its endpoints available. Rust handles COM access directly; local terminal testing needs a
separately installed virtual COM pair for local PuTTY communication in Serial mode.
TCP requires explicit selection, uses PuTTY Raw mode, and creates no COM device. See the [serial guide](../docs/serial-guide.md)
for complete API examples, connection setup, and lifecycle limits.

## Target contract

UVM2 stores a target ID/revision, chip ID, normalized resource configuration, optional display, and startup function. UVM3 adds UART descriptors and readable callback references; UVM4 adds application exceptions and error logs while preserving that hardware data. Older encodings remain supported. A caught explicit throw can let application code continue, but fatal VM/native-operation traps still release active resources and require reset; see [error handling](../docs/error-handling.md). Firmware must implement the required native capabilities; choosing a driver in an application does not install native code. The current desktop host models resource state, transports UART bytes, and renders widgets without reproducing electrical behavior, panel timing, or MCU memory use.

Changing aliases/default wiring changes the next package's explicit pin assignments. A new board using a supported platform requires a new JSON definition, not compiler or Rust board-name changes. Native display and touch implementations are selected through driver packages during the build. A new chip architecture still requires its platform/toolchain implementation. UVM26 retains frozen pin capabilities, controller limits, selected drivers, and a policy hash; firmware generation uses that snapshot rather than reloading an edited board source. Older packages retain their original profile validation.

The editable reference definition is [boards/uvm-esp32s3-reference.json](boards/uvm-esp32s3-reference.json), with chip capabilities in [chips/esp32s3.json](chips/esp32s3.json). Discovery and data validation live in [board-packages.mjs](board-packages.mjs), resource ownership in [catalog.mjs](catalog.mjs), and the independent consumer in [runtime/src/board_policy.rs](../runtime/src/board_policy.rs). After changing shared target rules, run `npm test` (including Cargo tests) and the applicable simulator checks described in the [project README](../readme.md#tests).

## Hosyond source specification provenance

The original TypeScript definition contained user-supplied specifications and a statement that its wiring had been checked against the manufacturer's circuit schematic. Migration to [JSON](boards/ES3C28P.json) preserves that wiring; this provenance note is not an additional independent schematic verification.

The supplied specification identifies model ES3C28P, ESP32-S3 N16R8, dual-core Xtensa LX7 at 240 MHz, 16 MB flash, 8 MB octal PSRAM, and 512 KB internal SRAM. The 2.8-inch IPS TFT has native 240×320 geometry, ILI9341V control over four-wire SPI, and RGB565/RGB666 support. The FT6336G sensor supports up to two hardware contacts; the current SilicTS adapter uses one. Native USB, an ES8311 audio codec, FM8002E amplifier, MEMS microphone, four-bit SDIO storage, and 3.7 V battery/charging connections are listed in the supplied hardware notes. Listing hardware does not select those features into firmware.

| Peripheral | Supplied wiring |
| --- | --- |
| LCD | CS10, SCK12, MOSI11, MISO13, DC46, reset shared with CHIP_PU, active-high PWM backlight45 |
| Touch | SDA16, SCL15, reset18, interrupt17, address0x38 |
| MicroSD | CLK38, CMD40, D0-39, D1-41, D2-48, D3-47 |
| Native USB | D−19, D+20 |
| UART0 | TX43, RX44 |
| Auxiliary | WS2812 data42, battery ADC9, active-low audio enable1, BOOT0 |
| Expansion | GPIO2, GPIO3, GPIO14, GPIO21 |

The display's native mirrorX/RGB/inversion calibration and independent identity touch calibration are retained in the JSON definition. No project license has been selected for these SilicTS descriptions.

The canonical `ES3C28P` profile now includes manufacturer-verified ES8311 I2S speaker/microphone wiring. The older Hosyond ID remains an alias. See [audio setup and sources](../docs/audio-guide.md).

## Waveshare round touch board

[ESP32-S3-Touch-LCD-1.28, SKU 25098](boards/waveshare-esp32-s3-touch-lcd-1.28/README.md) supplies a 240 x 240 GC9A01A panel, CST816S touch, 16 MiB flash and 2 MiB quad PSRAM. Select `waveshare-esp32-s3-touch-lcd-1.28`; its USB connector uses a UART bridge. The selected native drivers are omitted when unused. Physical board validation remains pending.
