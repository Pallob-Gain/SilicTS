# ESP32 board references

Each JSON file is an ordinary SilicTS board definition. The target ID is the filename without `.json`. For example, choose `nano_nora` for the Arduino Nano ESP32 or `esp32c3` for the generic C3 profile. Confirm that the module, flash size, wiring and hardware revision match the device before uploading.

The imported profiles cover all 346 named boards in [Arduino-ESP32 3.3.0](https://github.com/espressif/arduino-esp32/blob/dbaf6a3226317a7c5e452e7b8a15e54c86bc2b6a/boards.txt), excluding the hidden `esp32_family` menu selector. The generator reads factual defaults and pin constants from [variant headers](https://github.com/espressif/arduino-esp32/tree/dbaf6a3226317a7c5e452e7b8a15e54c86bc2b6a/variants). See the [upstream license](https://github.com/espressif/arduino-esp32/blob/dbaf6a3226317a7c5e452e7b8a15e54c86bc2b6a/LICENSE.md). Building with these definitions requires no Arduino code, toolchain or network access beyond the normal SilicTS core.

## What a profile means

- All 346 imported profiles pass SilicTS board selection. This does not imply a physical test or drivers for every onboard device. Run `silicts targets --all` to see any reference-only entries and their reasons, including project-local boards.
- The `arduino` field records source defaults including the first option of each relevant menu. Only the standard SilicTS fields configure the build. A generic module's flash size is a menu default, not a measurement. The generic P4 profile uses the Arduino default of 4 MiB. The [P4X Function EV Board](https://docs.espressif.com/projects/arduino-esp32/en/latest/boards/ESP32-P4X-Function-EV-Board.html) has 16 MiB.
- SilicTS enables PSRAM only with a verified capacity and interface. A board may use internal RAM even when the Arduino default enables PSRAM. Check `arduino.notes` for these cases and for unavailable console UARTs.
- Pin aliases use physical GPIO numbers. A named pin may still be reserved for boot straps, debugging, flash, PSRAM or USB. Firmware protects configured console UART pins. The importer omits synthetic RGB identifiers and uncertain pin expressions. An RGB LED may require its own driver.
- The [Nano ESP32](https://docs.arduino.cc/resources/datasheets/ABX00083-datasheet.pdf) uses the physical GPIO branch of its variant header. Its [pinout](https://docs.arduino.cc/resources/pinouts/ABX00083-full-pinout.pdf) maps D13 to GPIO48. The [Alfredo NoU3 hardware guide](https://alfredo-nou3.readthedocs.io/hardware_documentation.html) documents servo and GPIO connectors S1 through S4 and G8/G9, which the variant header omits.

## Small flash and protected pins

These defaults come from the selected Arduino variant. GPIO protections follow the [ESP-IDF 5.5.1 pin tables](https://github.com/espressif/esp-idf/tree/fcae32885b0296b32044cb99ecbdc50d98dddb83/docs/en/api-reference/peripherals/gpio) and the chip's SilicTS reference profile. The flash capacity includes the bootloader and partitions. The builder checks whether the application fits.

| Target | Flash | UART0 TX / RX | Starter considerations |
| --- | --- | --- | --- |
| `esp32c2` | 2 MiB | 20 / 19 | GPIO13 can be wired to flash. The RGB alias stays protected. Use GPIO1 through GPIO4 for Analog Read. |
| `esp32c5` | 4 MiB | 11 / 12 | GPIO2 and the RGB data line on GPIO27 are boot straps. |
| `esp32h2`, `esp32h2-devkitlipo` | 4 MiB | 24 / 23 | The RGB data line on GPIO8 and the Olimex key on GPIO9 are boot straps. |
| `Pcbcupid_GLYPH_H2` | 2 MiB | 24 / 23 | Blink can use GPIO0. GPIO1 is the battery measurement input. |
| `nina_w10` | 2 MiB | 1 / 3 | The default applies to [NINA-W101 and W102](https://www.u-blox.com/en/product/nina-w10-series-open-cpu). Blink excludes both switch pins, including GPIO33 shared with the green LED. |
| `esp320` | 4 MiB | 1 / 3 | Use Hello. All other named pins are boot straps or JTAG pads, so Blink and Analog Read are unavailable. |

For different wiring or verified module options, use a new project-local ID following the [board and driver guide](../../docs/board-and-driver-guide.md). Keep the generated definitions unchanged.

## Refresh the imported profiles

Run from the repository root using the pinned Arduino-ESP32 checkout.

```sh
node tools/import-arduino-boards.mjs /path/to/arduino-esp32 --check
node tools/import-arduino-boards.mjs /path/to/arduino-esp32
node --test tests/arduino-boards.test.mjs
```

The first command checks for stale definitions without modifying them. The second writes changes and refuses collisions with manually maintained definitions. Review the diff before committing. When changing the pinned version, review the board census, GPIO mappings, defaults and disabled profiles together.
