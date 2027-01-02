# Display rotation and touch setup

LVGL applications attach optional touch input to their display. `render` receives
the display, which owns the logical viewport and orientation used for hit testing.
Drivers, wiring, dimensions, and rotation can come from the selected build target:

```ts
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { render } from '@silicts/ui';
import { App } from './app';

const touch = createTouch();
const display = createDisplay({ touch });
render(App, { display });
```

Build with `--target hosyond-esp32s3-2.8cap` to select the Hosyond board's 320×240,
90-degree defaults. `createTouch()` is equivalent to `createTouch({})`.
For a display without touch, `createDisplay()` is equivalent to `createDisplay({})`.
This setup is static: omit options to use defaults, or pass one options object,
and declare resources at module top level. There is currently one display,
one touch resource, and one rendered root. Create the touch handle before the
display, attach it with `touch`, then pass the display to `render`.
The handle identifies a validated declaration; it does not probe a connected device.

## Sharing the display between modules

Keep the resource declarations in a module such as `display.ts` when both startup
and the UI need the same display. Import that handle rather than creating a second
display:

```ts
// display.ts
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';

export const touch = createTouch();
export const display = createDisplay({ touch });
```

```ts
// main.ts
import { render } from '@silicts/ui';
import { display } from './display';
import { App } from './app';

render(App, { display });
```

The display handle exposes read-only compiled metadata:

| Method | Result |
| --- | --- |
| `display.getWidth()` | Final logical viewport width in pixels |
| `display.getHeight()` | Final logical viewport height in pixels |
| `display.getRotation()` | Clockwise application rotation: 0, 90, 180, or 270 degrees |

The compiler resolves these calls after applying the selected board's defaults
and explicit application overrides. They work on the direct static handle and
through an imported alias, such as `import { display as panel } from './display'`
followed by `panel.getWidth()`. They do not create mutable runtime display objects
or query physical hardware. Changing the simulator window, preview size, or saved
preview settings does not change the returned values; rebuilding for another
configuration does.

The getter calls can also supply static style values and calculations, for example
`style={{ width: display.getWidth() - 40, height: display.getHeight() - 80 }}`.
Scalar `const` aliases, arithmetic, comparisons, and conditional expressions can
select layout values during compilation. The [Smart Hub example](smart-hub-guide.md)
uses these expressions to adapt its cards to the compiled display size. Display
metadata is fixed at compile time, so simulator window resizing does not recompute
it. Values that depend on application state compile to typed reactive style
bindings instead (see the [application guide](application-guide.md)).

The [display example](../examples/display/src/app.tsx) imports the shared handle to
describe the compiled display and uses the selected target's chip identifier:

```tsx
import { View, Text } from '@silicts/ui';
import { target } from '@silicts/target';
import { display } from './display';

export function App() {
	return <View>
		<Text>{target.chip}</Text>
		<Text>{display.getWidth()} x {display.getHeight()} / {display.getRotation()} deg</Text>
	</View>;
}
```

## Simulator display edges

Set `defaultDisplay.edge` in the [board definition](board-and-driver-guide.md) to match the visible glass. An explicit `edge` in `createDisplay()` overrides the board for that application. External panels with their own wiring start with a rectangle.

| `edge` | Visible area in the simulator |
| --- | --- |
| `'rect'` (default) | Full rectangle |
| `'rounded'` | Centered circle with a diameter equal to the shorter side |
| `'fillet'` | Rectangle with four rounded corners |

For a fillet, set `cornerRadius` in logical pixels on the board or in the app. The radius must be positive and at most half the shorter side. If neither specifies a radius, it defaults to 10% of the shorter side. Only `'fillet'` accepts a radius.

```ts
const display = createDisplay({ touch, edge: 'fillet', cornerRadius: 16 });
```

The [Waveshare 1.28-inch board](../hardware/boards/waveshare-esp32-s3-touch-lcd-1.28/board.json) sets `"edge": "rounded"`, so `createDisplay({ touch })` already shows a circle. Use `edge: 'rect'` to inspect the pixels hidden by the glass.

The simulator clips the picture and touch area together. The logical layout, framebuffer, firmware and driver stay unchanged. When copying a compiled app, keep its `.uvm.map.json` file beside the `.uvm` package. Without matching preview metadata the simulator uses a rectangle.

## Rotation and dimensions

`rotation` optionally selects `0`, `90`, `180`, or `270` degrees clockwise relative
to the board's upright native orientation. Optional `width` and `height` are the **final
logical viewport dimensions**, not dimensions that will be swapped again at runtime.
For the Hosyond 240×320 panel, use:

| Rotation | Width | Height |
| --- | --- | --- |
| `0` or `180` | `240` | `320` |
| `90` or `270` | `320` | `240` |

Application options override board defaults individually. Hosyond supplies
`width: 320`, `height: 240`, and `rotation: 90`; it does not silently swap dimensions
when one setting changes. To select portrait, override all three together:

```ts
const touch = createTouch();
const display = createDisplay({ width: 240, height: 320, rotation: 0, touch });
```

When rotation is omitted, the build uses the matching display's board default. Without an explicit
board rotation, TFT displays preserve the earlier dimension-based choice:
portrait/square uses `0`, landscape uses `90`. Virtual displays and SSD1306 default
to `0`; SSD1306 currently accepts only `0` or `180`.
Invalid rotation/dimension combinations fail during
compilation and package validation. Rotation is configured at build time; changing
it at runtime is not implemented.

The physical adapter maps raw touch positions into this same logical viewport.
Application handlers and injected simulator/console coordinates always use logical
display pixels. Do not manually rotate touch coordinates in application code.
The FT6336G sensor has its own coordinate frame. It shares the display's
application rotation, but does **not** inherit LCD address-order mirror flags.
Applying Hosyond's LCD `mirrorX` to touch would reflect the hit areas vertically
at 90 degrees.
The desktop simulator presents the logical viewport upright; it does not emulate
the physical mounting of a panel or rotate its host controls.

### Display mirror overrides

`createDisplay` accepts optional Boolean `mirrorX`, `mirrorY`, and `mirrorXY`
properties alongside `rotation`:

```ts
const display = createDisplay({
	mirrorX: false, // Override the board's native X-axis correction.
	mirrorY: true,
	touch,
});
```

`mirrorXY` is shorthand for setting both mirrors to the same value. An individual
axis overrides the shorthand: `createDisplay({ mirrorXY: true, mirrorX: false })`
resolves X to false and Y to true. Each axis resolves in this order: its explicit
`mirrorX`/`mirrorY` value, explicit `mirrorXY`, the matching board display's mirror
default, then false. Explicit false therefore clears a true board default.
Unknown options and nonboolean mirror values fail compilation.

These are static panel address-order corrections in native portrait axes, applied
before application rotation. `mirrorXY` does not swap axes; rotation still controls
the required logical width and height. The flags are independent of touch sensor
calibration and do not change the simulator's logical viewport. Board corrections
apply only when the selected driver and wiring match the onboard display. Custom
wiring uses the supplied flags or false defaults.

The resolved X/Y flags use the existing UVM17 fields; the shorthand adds no package
field or format upgrade. Omitting all three options preserves board behavior.

### Independent touch calibration

Physical touch accepts optional `orientation` flags in `createTouch`:

```ts
// Use only the correction required by this physical sensor's mounting.
const touch = createTouch({ orientation: { mirrorX: true } });
const display = createDisplay({ touch });
```

The available flags are `swapXY`, `mirrorX`, and `mirrorY`. Each must be Boolean;
unknown orientation keys are rejected. The physical adapter first swaps the raw
axes and their extents when `swapXY` is true, then mirrors the calibrated native
portrait X/Y axes, and finally applies the display's application rotation. Mirroring
is therefore defined before rotation, not in the final logical viewport. Raw
coordinates are checked against the sensor extents appropriate to the axis order.
Simulator and console input already use logical coordinates and are not calibrated
again. `virtual` and `none` touch drivers reject `orientation`, including all-false
settings.

Board descriptions can provide `defaultTouch.orientation`. Application flags
override those defaults individually, including explicit `false`. Defaults apply
only when selecting that board's touch driver without an explicit `connection`.
A custom connection starts with all flags false, even if its wiring happens to
match the onboard sensor; specify the required corrections on that `createTouch`
call. Touch calibration never inherits `defaultDisplay.orientation`.

Hosyond's touch defaults explicitly set all three flags to false, preserving its
working mapping despite the LCD's separate `mirrorX: true` correction. Identity
touch calibration is omitted from normalized metadata, preserving existing
package encoding. Nonidentity touch calibration selects [UVM20](spec/package-v20.md).

RGB/BGR order and color inversion remain board display calibration settings.
Inverted colors cannot be repaired by changing rotation. The Hosyond defaults
include a panel correction (`mirrorX: true`, RGB color order, color inversion
enabled); the example's RGB bars and touch buttons still need verification on the
actual board revision.

A layout also needs to fit the viewport. Use a root such as
`<View style={{ flex: 1, padding: 12 }}>` instead of fixing it to portrait dimensions
when the display is landscape. Board selection and rotation do not rewrite layout
styles or text labels.

## Board defaults

| Target | Display when `driver` is omitted | `createTouch()` |
| --- | --- | --- |
| `desktop` | Virtual display; 320×240 and 0 degrees by default | Virtual touch input |
| `uvm-esp32s3-reference` | ST7789 with the reference SPI wiring | Inactive touch resource; this board has no default touch controller |
| `hosyond-esp32s3-2.8cap` | ILI9341V with onboard SPI wiring and backlight; 320×240 and 90 degrees by default | FT6336G with onboard I2C wiring |

Width/height may be omitted when the matching board display provides them; all
resolved dimensions must fit the selected driver. Board geometry, rotation, and
panel calibration apply only to that display's driver and wiring. A different
driver or custom connection requires explicit dimensions and uses its own
orientation settings, rather than borrowing the onboard panel's defaults.
A physical target without a default display also requires an explicit supported
driver and connection. Explicit driver choices remain supported, including the
`virtual` desktop driver. Board selection does not resize or rewrite a layout.
The [counter](../examples/counter/README.md) demonstrates explicit SPI2 wiring for
an ST7789 display and I2C0 wiring for external FT6336G touch, at 320×240 and 90 degrees.
Its touch reset/interrupt pins are GPIO15/GPIO16; the reference board's default
touch remains inactive. The [display example](../examples/display/src/main.ts)
demonstrates board-default display/touch wiring and geometry at 320×240 and 90 degrees, and the
[Smart Hub](../examples/smart-hub/src/main.ts) derives its compact or larger layout from
the compiled display dimensions; see its [layout guide](smart-hub-guide.md).

To disable physical touch explicitly, use:

```ts
const touch = createTouch({ driver: 'none' });
const display = createDisplay({ touch });
render(App, { display });
```

Omitting `touch`, including `createDisplay()` on a board with complete defaults, leaves physical touch
disabled. Display creation alone no longer starts a touch controller. Disabled
touch claims no pins or I2C controller, so the application can use those resources
separately. `driver: 'virtual'` is desktop-only. Simulator mouse clicks and explicit
console hit-test injection (`touch X Y` in the simulator or `--test-mode` firmware)
remain available even when physical touch is disabled.

## Explicit wiring

Display connections still accept the existing SPI/I2C bus handles. For example,
`createDisplay({ driver: 'st7789', width: 320, height: 240, touch, connection: { bus,
cs: 10, dc: 9, reset: 8 } })` selects explicit SPI wiring. See the
[hardware guide](../hardware/README.md#application-configuration).

An external FT6336G controller can use a declared I2C bus:

```ts
import { i2c } from '@silicts/hardware';
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';

const touchBus = i2c.open({
	port: 'I2C1',
	pins: { sda: 4, scl: 5 },
});
const touch = createTouch({
	driver: 'ft6336g',
	connection: { bus: touchBus, address: 0x38, reset: 6, interrupt: 7 },
});
const display = createDisplay({ width: 320, height: 240, rotation: 90, touch });
```

This wiring example uses available reference-board pins; adapt it to the selected
board and actual device. The I2C address defaults to `0x38` and currently must remain
`0x38`; bus frequency must not exceed 400 kHz. Reset and interrupt pins are optional.
Conflicting GPIO, bus, console, display, touch, or native-library
claims fail validation. An explicitly declared I2C bus can be shared with ordinary
I2C transfers; touch owns its device and optional reset/interrupt pins, while the
bus owns SDA/SCL and the controller. Touch setup cannot silently borrow an unrelated
GPIO or change another peripheral's configuration.

### Native interrupt-driven touch

The physical FT6336G adapter supports 240×320 portrait or 320×240 landscape
and tracks the first contact. When an interrupt pin is supplied, it selects
triggered reporting (`G_MODE`/`0xA4 = 1`) and a falling-edge GPIO interrupt. The
ISR only notifies a native acquisition task; it never performs I2C, allocates,
or invokes LVGL/TypeScript. The task reads and transforms sensor coordinates
independently of application callbacks and drawing on the runtime owner.

Interrupt-idle operation sleeps without periodic I2C reads. One initialization
read catches a contact already present when interrupts are enabled. During an
active contact, a 20 ms safety check catches release/movement if a report IRQ
is missed or coalesced. If the board has **no interrupt pin**, the same worker
uses a 20 ms polling fallback. This fallback is explicit in the wiring and is
not the default for the ES3C28P's GPIO17 interrupt connection.

The driver uses one priority-4 native task with a 4 KiB stack and a fixed
16-event queue (192 bytes), plus its task/semaphore bookkeeping. Consecutive
movement samples coalesce; observed down/up transitions remain ordered, so a
short tap captured while the owner is busy survives until delivery. The owner
consumes at most 16 queued phases per turn without any I2C or blocking wait.
This is an internal hardware service, not an application `Thread` or a change
to async execution. It is selected only when the FT6336G driver is used.

No bounded queue can preserve unlimited input while application execution is
blocked. If the queue cannot retain a down/up transition, or an I2C read fails,
the existing input failure path disposes the renderer instead of leaving a
stuck pointer or inventing a click. Reset is required after that fault. Reset,
disposal and partial initialization failures detach the ISR, acknowledge worker
shutdown, and then release the I2C device and pins. Touch and GPIO callbacks
share reference-counted ownership of the GPIO ISR service; releasing one cannot
uninstall the service while the other still uses it.

Multi-touch and application gesture APIs are not implemented. Native capture
reduces dependence on owner-loop timing, but visual response and callbacks
still wait for that owner. Physical alignment, report delivery and perceived
latency must be checked on the chosen board; console-injected clicks bypass
the sensor. See [touch diagnostics](debugging-and-profiling.md#physical-touch-sampling).

The acquisition policy follows the FocalTech [FT6336G datasheet](https://www.lcdwiki.com/res/MSP2833_MSP2834/D-FT6336G-DataSheet-V1.0.pdf)
data-ready interface, ST's [FT6X06 interrupt-mode setup](https://github.com/STMicroelectronics/stm32-ft6x06/blob/main/ft6x06.c),
and Espressif's [FT6336U falling-edge configuration](https://github.com/espressif/esp-iot-solution/blob/master/components/display/lcd_touch/esp_lcd_touch_ft6336u/esp_lcd_touch_ft6336u.c).
The active-contact release check is a SilicTS robustness measure, not a claim
that the controller guarantees every physical transition is buffered internally.

## Brightness slider

The Hosyond example includes a controlled horizontal slider:

```tsx
import { Slider, state } from '@silicts/ui';
import { setBrightness } from '@silicts/display';

// Inside App:
const brightness = state(100);
// In its returned layout:
<Slider value={brightness.value} onChange={value => {
	setBrightness(value);
	brightness.value = value;
}} />
```

Values range from 0 to 100. A tap or drag emits an integer percentage; the handler
updates state to retain that value. The slider accepts static `width`, `height`,
`color`, and `backgroundColor` styles; its default size is 160×24 logical pixels.
It has no configurable min/max/step or vertical mode yet.

`setBrightness` controls the single mounted display. Hosyond uses its GPIO45
backlight with 5 kHz, 12-bit PWM for intermediate levels. The platform allocates
a free LEDC channel/timer pair when first needed; it reports exhausted resources
instead of changing application PWM settings. Other physical displays need a
backlight implementation before this API can control them. The simulator dims
the application preview and keeps host controls visible.

At zero, the backlight is off but touch remains active. Reset restores 100%.
The Hosyond example's slider uses the full 0–100 range, so use the simulator reset
or device reset if you need to recover a dark screen. These are PWM duty values,
not a calibrated measurement of perceived brightness.

## Packages and compatibility

GUI packages carry the resolved [display orientation](spec/package-v17.md) and an
explicit [touch descriptor](spec/package-v16.md). Both the interpreter and LLVM
firmware consume the same configuration. A package without touch claims no touch
controller, even on a board with a built-in sensor. Rebuild packages of earlier
formats from source.
Slider and `setBrightness` select [UVM18](spec/package-v18.md); rebuild the runtime
or firmware host when adopting these features.

Move the touch handle from the render options into the display options. The older
`render(App, { display, touch })` spelling remains a deprecated source compatibility
form. Do not specify touch in both locations; the compiler rejects ambiguous
attachment. A created touch handle must be attached to the rendered display.
Touch remains a separate SDK controller resource even though its display owns
the coordinate mapping.

This API configures retained LVGL device interfaces. HTML server rendering uses
the separate [`@silicts/ssr` API](ssr-guide.md).
