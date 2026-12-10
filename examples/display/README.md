# Hosyond ES3C28P display and touch

This example targets the user-specified **Hosyond ESP32-S3 2.8-inch capacitive display board**, original model **ES3C28P**, with **N16R8 (16 MiB flash / 8 MiB octal PSRAM)**. Wiring is defined in [the board JSON](../../hardware/boards/hosyond-esp32s3-2.8cap.json); original hardware provenance is preserved in the [hardware guide](../../hardware/README.md#hosyond-source-specification-provenance).

Build from the repository root after [installing the ESP32 toolchain](../../docs/firmware-guide.md):

```powershell
node tools/silicts.mjs build examples/display/main.ts --target hosyond-esp32s3-2.8cap -o out/display.uvm
node tools/silicts.mjs firmware out/display.uvm --console usb -o out/display-device
```

The firmware command builds without uploading. These commands match `npm run build:display`, which enables the native USB Serial/JTAG console. Select `--console uart` for UART0, TX43/RX44, 115200 baud, using a compatible 3.3 V UART adapter and common ground, or `--console none` to disable the application console. Console selection does not repurpose the LCD or touch pins.

Upload only to the matching board, using its actual port:

```powershell
node tools/upload-firmware.mjs --directory out/display-device --port COM46
```

The display uses LVGL with partial RGB565 transfers. The example fills a 320×240 landscape viewport. Red, green, and blue swatches help verify color order; tapping either button checks touch position and event delivery. Resource setup is separated from rendering:

| File | Responsibility |
| --- | --- |
| [display.ts](display.ts) | Creates and exports the touch controller and display once |
| [main.ts](main.ts) | Imports the display and `App`, then calls `render` |
| [app.tsx](app.tsx) | Defines the UI, brightness handler, and compiled display information |

Display and touch select their board defaults in `display.ts`:

```ts
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';

export const touch = createTouch();
export const display = createDisplay({ touch });
```

`main.ts` imports the same handle:

```ts
import { render } from '@silicts/ui';
import { App } from './app';
import { display } from './display';

render(App, { display });
```

The selected board supplies `width: 320`, `height: 240`, and `rotation: 90`, as well as the drivers and wiring. Options in `display.ts` override these defaults individually. `createTouch()` accepts omitted options, and `createDisplay()` selects the board display without attaching touch.

`App` also imports `display` from `./display`. Its footer reads
`display.getWidth()`, `display.getHeight()`, and `display.getRotation()`, while the
header uses `target.chip` from `@silicts/target`. The methods return the compiled
logical width/height and clockwise rotation after defaults and overrides are
resolved. They also work through an imported alias, for example
`import { display as panel } from './display'; panel.getWidth()`.
They are compile-time metadata reads, not mutable runtime display objects or
measurements of the simulator window. Preview resizing does not alter the values.

Width/height are the final logical dimensions: 240×320 for `rotation: 0` or `180`, and 320×240 for `90` or `270`. The build does not silently exchange dimensions when rotation changes. For portrait, change the declarations in `display.ts` to:

```ts
export const touch = createTouch();
export const display = createDisplay({ width: 240, height: 320, rotation: 0, touch });
```

Touch coordinates follow the display automatically. The root layout fills the viewport. This landscape example uses 296-pixel rows and a 296-pixel slider inside 12-pixel padding; for portrait, change those widths to 216. The footer picks up the compiled geometry automatically. Use `createTouch({ driver: 'none' })`, or omit the display's `touch` option, to leave physical touch disabled in a newly compiled package. Geometry and rotation defaults belong to this onboard display; selecting a different driver or custom wiring requires explicit dimensions. Simulator mouse input, and console touch injection in the simulator or `--test-mode` firmware, remain available. See the [display/touch guide](../../docs/display-touch-guide.md).

The board defaults contain panel mounting and color settings separately from application rotation. For hardware verification, expect a dark background, upright white text, RGB swatches in that order, and both buttons responding inside their visible bounds. Repeat with all four rotations, rebuilding each time. Color polarity and mounting still require confirmation on the actual board revision; rotating the application does not fix incorrect colors. Rebuild older firmware to apply the new calibration metadata.

LCD mounting correction and touch sensor coordinates are independent. Touch follows
`rotation` without inheriting the LCD's `mirrorX` flag. If buttons respond above
their visible positions in a 90-degree build, rebuild the firmware with the
corrected FT6336G adapter and upload it; application layout or rotation changes
are not needed for this fix. Test both buttons directly and confirm the old
mirrored areas no longer activate them.

| Resource | Pins / setting |
| --- | --- |
| ILI9341V LCD | SPI2 SCK12, MOSI11, MISO13, CS10, DC46, 20 MHz |
| LCD reset | Shared CHIP_PU; software reset, no GPIO reset |
| Backlight | GPIO45, active high, 0–100% brightness; 5 kHz / 12-bit PWM for intermediate levels |
| FT6336G | I2C0 SDA16, SCL15, address 0x38, reset18, interrupt17 |
| Native USB | GPIO19/20, reserved |
| Default console | UART0 TX43/RX44, 115200 baud |
| Free expansion pins | GPIO2, GPIO3, GPIO14, GPIO21 (GPIO3 is a boot strap) |

Onboard display activation claims its backlight. Explicit onboard touch activation uses I2C0 and its pins, so incompatible application declarations fail during compilation and package validation. A matching declared I2C0 bus can be shared with ordinary transfers; use I2C1 for a separate bus. Disabled touch leaves the touch resources available. The touch driver polls at most 50 times per second and tracks the first contact. Buttons activate once per press; pointer movement supports the brightness slider. Gesture APIs and multi-touch are not implemented. Interrupt GPIO17 is reserved and configured as an input but does not run application code.

The brightness slider calls `setBrightness(value)` from `@silicts/display`, then
updates its scalar state and percentage label. Drag or tap it to select 0–100%.
Intermediate brightness lazily reserves a free LEDC channel/timer pair; if all
pairs are used by application PWM, the operation fails explicitly. Display
teardown releases its pair. Initial mounting and reset select 100% brightness.
At 0%, the backlight is off while touch remains active; reset recovers full
brightness. The simulator dims only the display preview, leaving its reset and
console controls usable. This example now requires [UVM18](../../docs/spec/package-v18.md).

Touch startup failure fails application setup and releases initialized resources. A later I2C read failure disposes the application; a board reset restarts it (test-mode and profiling builds also accept the console `reset` command). Reset/disposal releases the configured touch bus, panel, DMA buffer, and backlight. Older pre-UVM16 Hosyond packages retain implicit onboard touch; rebuilt source must create and pass the touch handle to retain it.

The profile includes aliases for the documented SDIO, battery ADC, RGB LED data, and amplifier-enable pins. These aliases do **not** implement SD card, battery-voltage calibration, WS2812, ES8311 audio, microphone, or charging-control drivers. No unspecified audio pins were inferred. The BOOT pin remains reserved.

The driver builds and host-side protocol tests cannot establish electrical operation. Check the physical board revision, RGB order, panel orientation, and touch alignment on hardware before treating this as a validated production board profile.
