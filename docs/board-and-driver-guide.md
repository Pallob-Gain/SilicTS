# Board references and native driver packages

SilicTS resolves board references and native drivers during the build. The application still compiles to a `.uvm` package: the desktop simulator interprets it, and the LLVM AOT path links the selected native drivers into MCU firmware.

Board JSON is development input. Firmware receives bounded binary configuration, generated constants, and native code. It does not discover packages, parse board JSON, or look up drivers by name while transferring pixels.

## Create a board reference

Start with a board using the same chip and peripherals. For example, from the repository root in PowerShell:

```powershell
New-Item -ItemType Directory -Force boards
Copy-Item hardware/boards/ES3C28P.json boards/my-panel-board.json
```

Change `id` to `my-panel-board`, give it a descriptive `name`, and update the physical wiring and memory settings. JSON uses decimal numbers: I2C address `0x38` is `56`. Comments and hexadecimal literals are not valid JSON.

The main fields are:

| Field | Meaning |
| --- | --- |
| `format` | `silicts-board-v1` |
| `id`, `name`, `revision` | Stable target ID, readable name, and hardware revision |
| `chip` | Supported platform capability definition, such as `esp32s3` |
| `module` | Descriptive module designation |
| `exposedPins` | GPIO numbers physically usable on this board |
| `reservedPins` | GPIO numbers mapped to reasons they cannot be claimed by applications |
| `pins` | Application aliases, such as `STATUS_LED` and `DISPLAY_DC` |
| `memory` | Physical flash capacity and PSRAM capacity/interface |
| `firmware` | Console UART wiring; legacy flash-capacity alias |
| `defaultDisplay` | Optional display driver, logical dimensions, rotation, calibration, backlight, and bus wiring |
| `defaultTouch` | Optional touch driver, I2C wiring, address, and sensor calibration |
| `drives` | Optional flash/SD storage declarations; see the [filesystem guide](filesystem-guide.md) |

Do not mark flash, PSRAM, or reserved USB pins available simply to satisfy validation. A board definition describes the actual hardware; it does not change a chip's capabilities. Changing the board ID does not change the CPU architecture.

For a Hosyond-compatible panel, the relevant display and touch defaults look like this:

```json
{
	"defaultDisplay": {
		"driver": "ili9341",
		"width": 320,
		"height": 240,
		"rotation": 90,
		"backlightPin": 45,
		"orientation": { "mirrorX": true, "mirrorY": false, "colorOrder": "rgb", "invertColor": true },
		"bus": { "kind": "spi", "port": 2, "pins": { "sck": 12, "mosi": 11, "miso": 13 }, "frequencyHz": 0 },
		"connection": { "kind": "spi", "cs": 10, "dc": 46, "reset": null, "frequencyHz": 40000000, "mode": 0 }
	},
	"defaultTouch": {
		"driver": "ft6336g",
		"port": 0, "sda": 16, "scl": 15, "reset": 18, "interrupt": 17, "address": 56,
		"orientation": { "swapXY": false, "mirrorX": false, "mirrorY": false }
	}
}
```

This is an excerpt, not a complete board file. Keep the chip, exposed/reserved pins, memory and console settings, and identity from your edited copy.

`connection.frequencyHz` is the panel's SPI clock and sets how long each frame takes to send. Set it to what the board's wiring carries reliably; the ES3C28P runs its ILI9341 at 40 MHz, the driver's limit. When an application uses this default wiring, a clock above the driver's `maxFrequencyHz` is lowered to that limit. An explicit `createDisplay` connection must stay within it.

Display width and height are the final logical viewport dimensions. Touch calibration first swaps raw sensor axes if requested, then mirrors the calibrated axes, then follows display rotation. LCD address-order mirrors and touch-sensor mirrors are independent; do not copy one to the other. See [display and touch configuration](display-touch-guide.md).

Applications can use the selected defaults:

```ts
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { render } from '@silicts/ui';
import { App } from './app';

const touch = createTouch();
const display = createDisplay({ touch });
render(App, { display });
```

Omit touch when the application does not need it. Explicit supported options in `createDisplay` and `createTouch` override defaults. `@silicts/target` continues exposing the selected board's constants; importing it does not execute the board definition on the MCU.

## Describe physical memory

Memory belongs to the board's hardware description. For a board with 16 MiB flash and 2 MiB quad-SPI PSRAM:

```json
{
	"memory": {
		"flash": { "sizeMiB": 16 },
		"psram": { "sizeMiB": 2, "interface": "quad" }
	}
}
```

Use `"interface": "octal"` for octal PSRAM and declare the fitted capacity. These fields describe hardware, not an application choice: changing the interface does not turn quad memory into octal memory. Flash and PSRAM interfaces are separate; selecting quad PSRAM does not change flash mode.

The ESP32-S3 builder derives the PSRAM Kconfig choice from the frozen board description, using 80 MHz and ESP-IDF chip-type/capacity auto-detection for either interface. It validates the resolved settings and retains the PSRAM atomics workaround. `sizeMiB` is declared expected hardware capacity; a host build cannot measure the memory fitted to a physical device or guarantee an application's peak RAM fits.

New board files should use `memory.flash.sizeMiB`. The deprecated `firmware.flashSizeMiB` remains accepted for older descriptions; if both fields exist they must agree. Legacy ESP32-S3 descriptions/packages without memory metadata keep the previous 8 MiB octal PSRAM assumption. An explicit memory section with missing or null `psram` does not enable a no-PSRAM firmware build: that configuration is currently rejected with a diagnostic. Describe the actual board rather than adding fictional PSRAM to bypass the check.

Explicit memory uses frozen board-policy version 3. The package preserves the flash capacity plus PSRAM capacity/interface, so firmware rebuilding uses the compiled snapshot instead of reloading the original JSON. Rebuild `.uvm` after changing memory hardware. Policy versions 1 and 2 remain readable. Selection adds no per-operation runtime dispatch.

## Build and upload

The board describes physical memory. Pick a [firmware performance profile](firmware-guide.md#firmware-performance-profiles) separately when linking the application. On ESP32-S3, `--performance-profile speed` trades 16 KiB of internal RAM capacity for a larger instruction cache and changes Rust and heap optimization. Recheck stack and heap headroom on the device, especially with networking or audio enabled.

```powershell
node tools/silicts.mjs build examples/widgets/main.ts --target ./boards/my-panel-board.json --assets external -o out/my-panel.uvm
node tools/silicts.mjs firmware out/my-panel.uvm --console usb -o out/my-panel-device
node tools/upload-firmware.mjs --directory out/my-panel-device --port COM46
```

Use the port belonging to your board. Building does not flash a device. The firmware step uses the frozen board policy carried by the package; editing the original JSON requires rebuilding `.uvm` before the change takes effect. Upload uses the generated firmware manifest and verifies the corresponding package and binaries. Completed firmware directories carry the configuration and driver snapshots needed for verification and upload; the original board and driver source directories are not required at that stage.

A default peripheral is a configuration fallback, not a request to include its implementation. A headless application on a display-equipped board still omits GUI/display/touch support. Storage and networking remain independently selected by actual application use.

### Where configuration is checked

Board configuration is checked before fixed AOT firmware is linked. The firmware builder checks selected drivers, console/native resource claims and build settings. The Rust AOT tool fully validates the same bounded, immutable package snapshot from which it generates native code. Invalid pins, conflicting controllers, unsupported geometry and invalid legacy configurations still fail the build.

Fixed AOT firmware embeds only the stripped image the builder derives from the checked package (no bytecode instructions or exception records). Its generated unsafe loader requires that immutable image and registries to originate from the trusted build and match the linked program, and omits the repeated general hardware-policy validator and package checksums, reducing firmware code size. The ESP-IDF bootloader's application hash covers the image on every boot; it detects accidental changes but does not authenticate a board or make an unvalidated package trustworthy.

The MCU retains bounded decoding, native ABI checks, external asset integrity checks and live operation safety, including allocation and bounds limits, cleanup, and cancellation/watchdog checkpoints. The simulator, safe public package loaders and `--mode vm` firmware still perform full hardware validation when loading, including older packages. This affects loading and linked code size; selected driver calls, DMA transfers and application execution paths remain unchanged. See the [package contract](spec/package-v26.md#fixed-aot-firmware-validation-boundary).

## Add a native driver

A board using an existing driver needs only configuration. A new controller needs a driver package containing its native implementation. Install a project-local package with:

```powershell
node tools/silicts.mjs add driver ./drivers/my-panel
```

Then use its manifest ID in the board's `defaultDisplay.driver`, or explicitly in `createDisplay`. Driver selection and configuration checks happen before firmware execution.

A minimal SPI panel package can contain:

```text
drivers/my-panel/
  driver.json
  panel.c
  panel.h
```

Example `driver.json`:

```json
{
	"format": "silicts-driver-v1",
	"id": "my-panel",
	"version": "1.0.0",
	"kind": "display",
	"transport": "spi",
	"geometry": { "nativeWidth": 240, "nativeHeight": 320, "exact": true, "rotations": [0, 90, 180, 270] },
	"maxFrequencyHz": 40000000,
	"defaults": { "colorOrder": "rgb" },
	"platforms": {
		"esp32s3": {
			"interface": "esp-lcd-spi-rgb565-v1",
			"factory": "my_new_panel",
			"sources": ["panel.c"],
			"files": ["panel.h"],
			"includeDirectories": ["."],
			"headers": ["panel.h"],
			"requires": ["esp_lcd"],
			"symbols": ["my_new_panel"]
		}
	}
}
```

`my_new_panel` must implement the ESP-IDF panel factory signature:

```c
esp_err_t my_new_panel(esp_lcd_panel_io_handle_t io,
    const esp_lcd_panel_dev_config_t *config,
    esp_lcd_panel_handle_t *out_panel);
```

Provide reset, initialization, drawing, orientation, inversion, display enable, and deletion operations required by the shared panel transport. The generated adapter calls the selected factory directly. Pixel transfers continue through the existing native ESP-IDF panel/DMA path; there is no managed per-pixel wrapper.

Local headers included by the generated adapter or quoted by native source are fingerprinted automatically. List other compilation inputs under `files`. Reinstall after editing an installed package, bump its version when distributing changes, and rebuild the application package. A driver identity mismatch must be resolved by rebuilding, not by silently substituting new native code.

A driver whose `esp32s3` sources are all C (`.c`) needs neither C++ exceptions nor RTTI, so firmware builds without both when nothing else needs them. The builder derives this from the source list, which is part of the driver identity; the built-in panel and touch drivers declare nothing. A driver with any other source (C++ or assembly) keeps both enabled unless its `esp32s3` platform declares `"cxxRuntime": {"exceptions": false, "rtti": false}`, as the ES8311 codec does; an explicit declaration overrides the derived value in either direction. Adding or changing a declaration changes the driver identity, so packages built against the earlier manifest must be rebuilt.

Use C linkage for native entry points implemented in C++. The public touch ABI header already supplies `extern "C"` guards. If an adapter includes an existing C-only helper header without these guards, wrap that include in `extern "C" { ... }` in the C++ source.

The initial native contracts cover SPI RGB565 panels (`esp-lcd-spi-rgb565-v1`) and I2C touch controllers (`i2c-touch-v1`). A touch package implements the initialization/poll/close contract declared in [the public touch ABI header](../platforms/esp32s3/main/uvm_touch_driver.h); samples stay native and application callbacks remain on the runtime owner. The owner does not poll on a fixed period: it sleeps until a timer or a notification. A touch driver must therefore acquire samples in its own task or interrupt and call `uvm_owner_notify()` (from an ISR, `uvm_owner_notify_from_isr()` in `uvm_owner_events.h`) whenever it queues a phase or records a read failure; `uvm_touch_poll` then only dequeues. The built-in FT6336G and CST816S drivers work this way. Preserve transfer completion and resource ownership: never free DMA memory while a transaction is active, and release devices before buses on cleanup.

The [ILI9341 manifest](../hardware/drivers/display/ili9341/driver.json) and [FT6336G manifest](../hardware/drivers/touch/ft6336g/driver.json) show the full built-in configurations. Their paths outside the manifest directory are permitted only for built-ins; installed packages must keep their files inside the package. Panel `reverseAxes` describes the controller adapter's address-axis convention. `legacyMirrorX` and `legacyBgr` preserve behavior for old packages without explicit orientation; new applications use their compiled calibration. A touch package sets `profiling: true` only if it also implements the profiling functions in the public header. These flags do not add per-pixel managed calls.

These interfaces allow additional controllers without compiler branches. A different transport or resource category may need a new versioned native interface. A different CPU architecture requires platform/toolchain support; a JSON file cannot supply that implementation. Driver selection alone does not guarantee a third-party driver's correctness or throughput.

## Verification and troubleshooting

- An unknown board ID: use the explicit JSON path or check the discovered board directory.
- An unknown driver: install the package and check its `kind` and `id`.
- A configuration or pin conflict: check reserved pins, shared buses, console pins, display backlight, and application claims.
- A driver hash mismatch: reinstall the intended driver revision and rebuild `.uvm` and firmware together.
- A changed board file has no effect: rebuild `.uvm`; existing packages intentionally retain their compiled configuration.
- A new driver is slower: compare the same CPU/SPI clocks, buffers, native implementation, and optimization settings. Package discovery is outside the MCU execution path, but driver implementation choices still matter.

For a performance comparison, use identical workloads and build settings before and after a change, inspect linked symbols for omitted drivers, and measure on hardware. Simulator timings do not establish MCU performance. Profiling-only diagnostics should be disabled again for the normal production build.

See the [Hosyond device validation report](board-driver-validation.md) for measured transfer timings, binary-size costs, the external-package test, and commands to repeat the benchmark.

## ES3C28P audio and compatibility names

`ES3C28P` is the canonical LCDWIKI capacitive board ID. The original `hosyond-esp32s3-2.8cap` JSON is now a data-only alias:

```json
{ "format": "silicts-board-alias-v1", "id": "hosyond-esp32s3-2.8cap", "target": "./ES3C28P.json" }
```

Aliases resolve relative to their file, retain the requested alias identity, and keep relative chip/driver paths anchored to the actual board definition. Cycles and excessive nesting fail at build time. Copy the canonical JSON when creating a new physical board.

The board's `defaultAudio` declares an I2C-controlled I2S codec, MCU clock/data directions and speaker-amplifier polarity. Linked `@silicts/audio` calls activate it; unused audio descriptions claim no pins or firmware dependencies. Audio driver packages use kind `audio`, transport `i2s`, native interface `i2s-codec-v1` and a statically selected factory. See the [audio guide](audio-guide.md) for the verified ES8311 wiring and executable API. Adding another board using an existing codec needs no compiler board-name branch; a new codec implementation requires a compatible native adapter package.
