# Waveshare ESP32-S3-Touch-LCD-1.28 - SKU 25098

SilicTS board reference. Project license not yet selected.

[board.json](board.json) is selectable as `waveshare-esp32-s3-touch-lcd-1.28`.
This reference targets **SKU 25098**, the touch model, using the manufacturer's
Rev3 schematics and pinned example sources. It is not a claim of hardware
validation: no physical Waveshare board was available during implementation.

## Hardware and wiring

| Function | GPIO / configuration |
| --- | --- |
| SoC | ESP32-S3R2; documented RH2 variants also have 2 MiB quad PSRAM |
| Flash / PSRAM | 16 MiB / 2 MiB quad SPI |
| Display | GC9A01A, round visible area, 240 x 240 RGB565 address space |
| LCD SCK / MOSI / MISO | 10 / 11 / 12 |
| LCD CS / DC / reset / backlight | 9 / 8 / 14 / 2 |
| Touch / shared IMU I2C SDA / SCL | 6 / 7 |
| CST816S reset / interrupt / address | 13 / 5 / 0x15 |
| UART0 TX / RX | 43 / 44, through the CH343P USB bridge |
| Battery ADC | 1, battery divider; do not use as an arbitrary digital output |
| External connector GPIOs | 15, 16, 17, 18, 21, 33 |

USB-C is connected to the **UART bridge**, not ESP32 native USB; GPIO19/20 are
unconnected in the reference schematic. Use the default UART console. GPIO0
is reserved for BOOT; GPIO3/4 are reserved for the onboard QMI8658 interrupt
outputs. The IMU shares the touch I2C wiring, but its dedicated SDK driver is
not implemented here. The exposed-pin list includes actual onboard resources,
UART, and connector pins; it is not a list of free external GPIOs.

Display defaults follow the vendor rotation-0 setup: BGR, inversion enabled,
no native-axis mirrors, and identity touch calibration. SPI writes use the
vendor's 80 MHz setting. The existing display rotation transform also applies
to touch; no per-pixel software rotation is added. If physical bring-up shows
signal instability, lower `defaultDisplay.connection.frequencyHz` and rebuild.

The GC9A01 and CST816S native packages are selected only when used. Headless
programs omit both, and applications without touch omit CST816S. Pixel data
uses the existing native SPI/DMA path. Touch interrupts notify a native worker;
I2C reads and queued samples never execute application code in the ISR.
Bounded active-contact recovery handles missing release notifications.

## Build and simulate

From the repository root:

```powershell
node tools/silicts.mjs build examples/round-display/src/main.ts --target waveshare-esp32-s3-touch-lcd-1.28 --assets external -o out/round-display.uvm
node tools/silicts.mjs firmware out/round-display.uvm -o out/round-display-device
node tools/silicts.mjs run out/round-display.uvm --gui
```

The [round-display example](../../../examples/round-display/README.md) keeps
controls inside the circular visible area. The simulator presents the logical
240 x 240 square framebuffer; it does not simulate the panel's circular mask,
electrical wiring, touch controller, or PSRAM.

Firmware configuration comes from the package's frozen board metadata:
16 MiB flash, quad PSRAM at 80 MHz with capacity auto-detection, and UART console.
Recompile the package after editing the board. The build summary reports linked
RAM and flash usage; actual peak heap/PSRAM consumption requires hardware.

## Local validation

Focused checks passed: GC9A01 native transport/lifecycle (2), CST816S
interrupt/queue/lifecycle (2), and board/package/example integration (3).
Type-checking and one complete ESP-IDF AOT build plus artifact verification
passed. The verifier found only the selected GC9A01/CST816S driver interfaces;
unrelated display drivers, networking, audio and filesystem support were omitted.

The round-display build produced a 1,154,672-byte application and 865,852 bytes
of external assets. Upload payloads totalled 2,046,092 bytes (12.20% of 16 MiB);
linked static internal RAM was 85,503 bytes (23.87% of linker-usable regions).
These build-time figures do not measure runtime heap, task stacks, actual PSRAM
capacity, touch latency, or physical display speed.

## First physical test

Check the delivered SKU, PCB revision and SoC marking before flashing. Both
current schematic downloads are labelled Rev3; SKU alone does not establish
the revision. No image should be flashed to the existing ES3C28P on COM46.

When the Waveshare board arrives, use its own serial port with the generated
firmware directory. Confirm detected 2 MiB PSRAM, RGB bars, readable upright
text, Tap/Reset response, slider drag and release, and brightness endpoints.
Then test display rotations 90/180/270 and the four visible cardinal points.
Check long presses, fast repeated taps, reset/disposal and reboot. Record
SPI stability, responsiveness, minimum free internal RAM, PSRAM and stack
high-water marks. A successful local build does not establish those results.

## Sources

- [Manufacturer documentation and SKU table](https://docs.waveshare.com/ESP32-S3-Touch-LCD-1.28)
- [Schematic](https://files.waveshare.com/wiki/ESP32-S3-Touch-LCD-1.28/ESP32-S3-Touch-LCD-1.28-Sch.pdf)
- [Rev3 schematic](https://files.waveshare.com/wiki/ESP32-S3-Touch-LCD-1.28/ESP32-S3-Touch-LCD-1.28_Rev3.pdf)
- [Pinned vendor display setup](https://github.com/waveshareteam/ESP32-S3-Touch-LCD-1.28/blob/aa5edc3f73ee4c92e4477ab19b713d61474fd2f2/examples/arduino/libraries/board_config/Setup207_GC9A01.h)
- [Pinned vendor LVGL/touch integration](https://github.com/waveshareteam/ESP32-S3-Touch-LCD-1.28/blob/aa5edc3f73ee4c92e4477ab19b713d61474fd2f2/examples/arduino/examples/LVGL_Arduino/LVGL_Arduino.ino)

Native driver packages include their source attribution and applicable notices.
