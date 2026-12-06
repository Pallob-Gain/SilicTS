# Waveshare ESP32-S3-Touch-LCD-1.28 reference draft

SilicTS board planning notes. Project license not yet selected.

**Status: documentation-verified draft, not buildable or hardware-tested.** The display/touch native drivers and physical bring-up remain deferred; board-selected memory configuration is now implemented. [board.reference.json](board.reference.json) deliberately uses a draft format and is not named `board.json`, so board discovery does not register it. Do not select it with `--target` or rename it into an active package yet.

## Verified hardware and wiring

The [manufacturer documentation](https://docs.waveshare.com/ESP32-S3-Touch-LCD-1.28) identifies a 240 x 240 round GC9A01A display, CST816S touch, 16 MB flash, 2 MB PSRAM and QMI8658 IMU. Check the physical revision and SoC marking before bring-up. This reference is for the touch model.

| Function | GPIO / address |
| --- | --- |
| LCD SCK / MOSI / MISO | 10 / 11 / 12 |
| LCD CS / DC / reset / backlight | 9 / 8 / 14 / 2 |
| Shared touch/IMU I2C SDA / SCL | 6 / 7 |
| Touch reset / interrupt | 13 / 5 |
| CST816S I2C address | 0x15 |
| UART0 TX / RX via CH343P USB bridge | 43 / 44 |
| Battery ADC | 1 |

Pins come from the [pinned vendor sample](https://github.com/waveshareteam/ESP32-S3-Touch-LCD-1.28/blob/aa5edc3f73ee4c92e4477ab19b713d61474fd2f2/examples/arduino/examples/ESP32-S3-Touch-LCD-1.28-Test/DEV_Config.h); touch address comes from [CST816S.h](https://github.com/waveshareteam/ESP32-S3-Touch-LCD-1.28/blob/aa5edc3f73ee4c92e4477ab19b713d61474fd2f2/examples/arduino/examples/ESP32-S3-Touch-LCD-1.28-Test/CST816S.h). Use UART console routing for this USB bridge. The JSON records proposed display settings, not verified calibration. Header pin availability, reservation rules, color order, inversion, rotation and touch corners remain to be checked.

## PSRAM configuration

ESP32-S3 supports quad and octal PSRAM. The R2/RH2 variants have **2 MB quad-SPI PSRAM**, according to the [Espressif part-number table](https://documentation.espressif.com/esp32_s3_datasheet_en.pdf). Capacity and bus mode are separate properties.

The proposed board settings now declare the physical memory separately from console configuration:

```json
{
	"memory": {
		"flash": { "sizeMiB": 16 },
		"psram": { "sizeMiB": 2, "interface": "quad" }
	}
}
```

The builder derives quad PSRAM settings from the frozen package, uses 80 MHz with ESP-IDF chip-type/capacity auto-detection, and preserves the atomic workaround. Flash QIO mode is independent. The capacity is declared expected hardware, not a host measurement. Existing legacy boards without memory metadata retain their octal assumption. See [the memory contract](../../../docs/board-and-driver-guide.md#describe-physical-memory).

This closes the builder configuration gap; it does not provide the missing display/touch drivers or establish physical operation on this board.

The vendor repository's product CI metadata specifies OPI PSRAM; this conflicts with the documented R2/RH2 part. Do not copy that setting blindly. Confirm the chip fitted to the purchased board and use its required mode.

## Deferred implementation

1. Add a selected GC9A01A native package using `esp-lcd-spi-rgb565-v1` and a CST816S package using `i2c-touch-v1`. Use interrupt notification for touch; I2C reads run outside the ISR and application callbacks remain on their owner. Do not substitute ILI9341 or FT6336G drivers.
2. Complete exposed/reserved pin declarations and physical calibration, then promote the settings to a validated `board.json`. Follow the [board and driver guide](../../../docs/board-and-driver-guide.md); do not add board-name branches to compiler/runtime code.

Selection and configuration belong in the build tools. Native transfers should retain direct selected-driver calls, bounded buffers and DMA ownership, with no added runtime JSON lookup or generic pixel dispatch.

## Memory and validation plan

No unconditional allocation larger than 2 MB was found in the focused audit, but this does not establish that every application fits. The current GUI uses 32-row partial buffers: at width 240, an RGB565 buffer is 15,360 bytes. A full 240 x 240 RGB565 surface would be 115,200 bytes. Internal DMA RAM, task stacks, fonts, application objects, images, audio and networking need separate budgets; PSRAM cannot replace every internal allocation.

The host validation covers memory metadata and generated configuration; physical quad-PSRAM validation remains pending. On the actual new board, confirm detected PSRAM size, allocation/atomics, RGB output, all touch corners and release events, redraw timing, free/largest internal RAM blocks, PSRAM and stack high-water marks. Compare performance first, RAM second, flash third. No throughput or application-fit guarantee is implied by capacity alone.

COM46 currently identifies the user's ES3C28P test setup, not this Waveshare board. This draft does not authorize flashing a Waveshare image to that device.
