# Counter with custom display and touch wiring

This example demonstrates explicit hardware configuration on
`uvm-esp32s3-reference`: an ST7789 display on SPI2 and an external FT6336G touch
controller on I2C0. [main.ts](src/main.ts) declares both buses and drivers, attaches
touch to the display, and renders the counter in [app.tsx](src/app.tsx).
The board's default touch configuration remains unchanged; the example supplies
its own controller.

## Wiring

| Device signal | Reference GPIO / setting |
| --- | --- |
| ST7789 SCK | GPIO12 (`DISPLAY_SCK`) |
| ST7789 MOSI | GPIO11 (`DISPLAY_MOSI`) |
| ST7789 CS | GPIO10 (`DISPLAY_CS`) |
| ST7789 DC | GPIO9 (`DISPLAY_DC`) |
| ST7789 reset | GPIO8 (`DISPLAY_RESET`) |
| FT6336G SDA | GPIO4 (`I2C_SDA`) |
| FT6336G SCL | GPIO5 (`I2C_SCL`) |
| FT6336G reset | GPIO15 (`GPIO15`) |
| FT6336G interrupt | GPIO16 (`GPIO16`) |
| Touch bus | I2C0, 400 kHz, address `0x38` |
| Logical display | 320×240, `rotation: 90` |

Use 3.3 V-compatible signal levels and a common ground between the ESP32, display,
and touch controller. Follow the module's supply and backlight requirements.
SPI reads are not used, so the example does not connect MISO.

Touch reset and interrupt wires are optional in the API, but this example declares
both. Connect them as listed, or remove the corresponding `reset`/`interrupt`
properties if your module does not expose those wires. The touch adapter polls on
the runtime owner task; the interrupt pin does not execute application callbacks.
Adapt the pin aliases and device choices to your actual hardware before flashing.

## Build and simulate

Run from the repository root:

```powershell
node tools/silicts.mjs build examples/counter/src/main.ts --target uvm-esp32s3-reference -o out/counter.uvm
node tools/silicts.mjs run out/counter.uvm
```

The existing shortcuts are `npm run build:counter` and `npm run sim`. The simulator
uses mouse input against the compiled logical viewport; it does not access the
physical I2C controller or verify wiring. To check metadata, run
`node tools/silicts.mjs inspect out/counter.uvm`.

The FT6336G driver supports single-contact button and slider input for a 240×320 sensor paired with
a 240×320 or 320×240 display. Touch follows the display's application rotation.
Application gesture APIs and multi-touch are not implemented. This custom wiring
example has not been physically validated; verify display colors/orientation and
button alignment on the selected modules. See the
[display and touch guide](../../docs/display-touch-guide.md) for defaults, rotation,
ownership checks, and other wiring options.
