# Board references and native driver packages

SilicTS resolves board references and native drivers during the build. The application still compiles to a `.uvm` package: the desktop simulator interprets it, and the LLVM AOT path links the selected native drivers into MCU firmware.

Board JSON is development input. Firmware receives bounded binary configuration, generated constants, and native code. It does not discover packages, parse board JSON, or look up drivers by name while transferring pixels.

For a different chip or platform, see [How SilicTS selects a chip core](chip-cores.md).

## Find a board

Run these commands in a terminal with the SilicTS CLI installed.

~~~sh
silicts targets
silicts targets --all
silicts targets --all --json
~~~

The first command lists the boards available in VS Code and the desktop simulator target. In a project it also includes boards pinned through the registry. The `--all` flag adds reference-only boards, with the exact reasons each one is unavailable. In JSON, read `targets[].referenceOnly` and `targets[].referenceReasons`.

A reference-only file can help you identify pins or the board variant. Before creating a buildable profile, verify every listed hardware detail against your module. For example, a board may ship with more than one PSRAM size. Choosing an ID in the CLI cannot supply missing hardware details. A buildable profile still needs testing on the physical board.

From a source checkout, use `node tools/silicts.mjs targets --all`. This command only reads local descriptions and never installs a toolchain.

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

For a board with 4 MiB flash and no PSRAM, declare just the flash.

```json
{
	"memory": {
		"flash": { "sizeMiB": 4 }
	}
}
```

Omitting `memory.psram` or setting it to `null` selects internal RAM. The builder disables external RAM initialization and its atomic workaround. It checks static regions, required stacks, display buffers and any startup allocations whose sizes it can prove. A touchscreen app can use internal RAM when the core has the drivers and the buffers fit. Peak dynamic heap usage still needs measurement on the board. See [internal RAM firmware](chip-cores.md#board-selection-and-memory) for the available drivers.

For new boards always include `memory`. Legacy ESP32-S3 descriptions with only `firmware.flashSizeMiB` retain their 8 MiB octal PSRAM default. If both flash fields exist, their values must agree.

Explicit memory uses frozen board-policy version 3. The package preserves the flash capacity plus PSRAM capacity/interface, so firmware rebuilding uses the compiled snapshot instead of reloading the original JSON. Rebuild `.uvm` after changing memory hardware. Policy versions 1 and 2 remain readable. Selection adds no per-operation runtime dispatch.

## Build and upload

The board describes physical memory. Pick a [firmware performance profile](firmware-guide.md#firmware-performance-profiles) separately when linking the application. On ESP32-S3, `--performance-profile speed` trades 16 KiB of internal RAM capacity for a larger instruction cache and changes Rust and heap optimization. Recheck stack and heap headroom on the device, especially with networking or audio enabled.

```powershell
node tools/silicts.mjs build examples/widgets/src/main.ts --target ./boards/my-panel-board.json --assets external -o out/my-panel.uvm
node tools/silicts.mjs firmware out/my-panel.uvm --console usb -o out/my-panel-device
node tools/upload-firmware.mjs --directory out/my-panel-device --port COM46
```

Use the port belonging to your board. Building does not flash a device. The firmware step uses the frozen board policy carried by the package; editing the original JSON requires rebuilding `.uvm` before the change takes effect. Upload uses the generated firmware manifest and verifies the corresponding package and binaries. Completed firmware directories carry the configuration and driver snapshots needed for verification and upload; the original board and driver source directories are not required at that stage.

A default peripheral is a configuration fallback, not a request to include its implementation. A headless application on a display-equipped board still omits GUI/display/touch support. Storage and networking remain independently selected by actual application use.

### Where configuration is checked

Board configuration is checked before fixed AOT firmware is linked. The firmware builder checks selected drivers, console/native resource claims and build settings. The Rust AOT tool fully validates the same bounded, immutable package snapshot from which it generates native code. Invalid pins, conflicting controllers, unsupported geometry and invalid legacy configurations still fail the build.

Fixed AOT firmware embeds only the stripped image the builder derives from the checked package (no bytecode instructions or exception records). Its generated unsafe loader requires that immutable image and registries to originate from the trusted build and match the linked program, and omits the repeated general hardware-policy validator and package checksums, reducing firmware code size. The ESP-IDF bootloader's application hash covers the image on every boot; it detects accidental changes but does not authenticate a board or make an unvalidated package trustworthy.

The MCU retains bounded decoding, native ABI checks, external asset integrity checks and live operation safety, including allocation and bounds limits, cleanup, and cancellation/watchdog checkpoints. The simulator, safe public package loaders and `--mode vm` firmware still perform full hardware validation when loading. This affects loading and linked code size; selected driver calls, DMA transfers and application execution paths remain unchanged. See the [package contract](spec/package-v26.md#fixed-aot-firmware-validation-boundary).

## Add a native driver

A board using an existing controller only needs wiring and a driver ID. When adding a controller, separate the device description from its native implementation.

1. Put the device contract in `hardware/drivers/<kind>/<id>/driver.json`. This describes the bus, geometry or address, clock limit and required peripherals.
2. Register a native implementation in [the platform manifest](../platforms/esp-idf/platform.json). Use a key such as `audio.es8311` and a path relative to that platform.
3. Put the factory, sources, include directories, vendor dependencies and native flags in the referenced JSON file. Paths resolve beside that file. `@backend/main` names the platform's shared native directory. A provider can map a device `contract` to a different native `interface`, as the [ILI9341 provider](../platforms/esp-idf/drivers/display/ili9341.json) does.
4. Enable the corresponding native interface only on cores whose bus support, pin mapping and native integration can use it. All compatible cores share the same implementation.

For example, [ES8311](../hardware/drivers/audio/es8311/driver.json) declares I²S audio, I²C control and GPIO. Its [ESP-IDF provider](../platforms/esp-idf/drivers/audio/es8311.json) specifies the codec component, clock requirement and C factory. A second platform can provide the same contract in its own directory. The application and device description stay the same.

If one chip needs different code, add an entry such as `"driverOverrides": { "display.st7789": "drivers/st7789.json" }` to its trusted `core.json`. The path is relative to the core directory. The builder chooses a core override first, then the platform provider, then a package's optional `portable` implementation. An invalid override fails the build. Board files cannot redirect native sources. The verifier checks the frozen provider and source fingerprints against the compiled policy.

### Install a self-contained project driver

A third-party package can bundle an implementation of an existing native ABI under `portable`. Put `driver.json`, `panel.c` and `panel.h` in `drivers/my-panel/`. The following example works with cores exposing ESP-IDF's SPI panel ABI.

```json
{
	"format": "silicts-driver-v2",
	"id": "my-panel",
	"version": "1.0.0",
	"kind": "display",
	"transport": "spi",
	"geometry": { "nativeWidth": 240, "nativeHeight": 320, "exact": true, "rotations": [0, 90, 180, 270] },
	"maxFrequencyHz": 40000000,
	"defaults": { "colorOrder": "rgb" },
	"interface": "spi-rgb565-v1",
	"requires": ["spi", "gpio"],
	"portable": {
		"contract": "spi-rgb565-v1",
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
```

The top-level `requires` lists peripheral capabilities. The provider's `requires` lists native build dependencies. Install the package from the checkout and use its ID in `defaultDisplay.driver` or `createDisplay`.

```powershell
node tools/silicts.mjs add driver ./drivers/my-panel
```

`my_new_panel` must implement the ESP-IDF panel factory signature:

```c
esp_err_t my_new_panel(esp_lcd_panel_io_handle_t io,
    const esp_lcd_panel_dev_config_t *config,
    esp_lcd_panel_handle_t *out_panel);
```

Provide reset, initialization, drawing, orientation, inversion, display enable, and deletion operations required by the shared panel transport. The generated adapter calls the selected factory directly. Pixel transfers continue through the existing native ESP-IDF panel/DMA path; there is no managed per-pixel wrapper.

Local headers included by the generated adapter or quoted by native source are fingerprinted automatically. List other compilation inputs under `files`. Reinstall after editing an installed package, bump its version when distributing changes, and rebuild the application package. A driver identity mismatch must be resolved by rebuilding, not by silently substituting new native code.

A driver whose selected sources are all C (`.c`) needs neither C++ exceptions nor RTTI, so firmware builds without both when nothing else needs them. The builder derives this from the source list, which is part of the driver identity; the built-in panel and touch drivers declare nothing. A driver with any other source (C++ or assembly) keeps both enabled unless its `esp32s3` platform declares `"cxxRuntime": {"exceptions": false, "rtti": false}`, as the ES8311 codec does; an explicit declaration overrides the derived value in either direction. Adding or changing a declaration changes the driver identity, so packages built against the earlier manifest must be rebuilt.

Use C linkage for native entry points implemented in C++. The public touch ABI header already supplies `extern "C"` guards. If an adapter includes an existing C-only helper header without these guards, wrap that include in `extern "C" { ... }` in the C++ source.

The initial native contracts cover SPI RGB565 panels (`esp-lcd-spi-rgb565-v1`) and I2C touch controllers (`i2c-touch-v1`). A touch package implements the initialization/poll/close contract declared in [the public touch ABI header](../platforms/esp-idf/main/uvm_touch_driver.h); samples stay native and application callbacks remain on the runtime owner. The owner does not poll on a fixed period: it sleeps until a timer or a notification. A touch driver must therefore acquire samples in its own task or interrupt and call `uvm_owner_notify()` (from an ISR, `uvm_owner_notify_from_isr()` in `uvm_owner_events.h`) whenever it queues a phase or records a read failure; `uvm_touch_poll` then only dequeues. The built-in FT6336G and CST816S drivers work this way. Preserve transfer completion and resource ownership: never free DMA memory while a transaction is active, and release devices before buses on cleanup.

See the [ILI9341 implementation](../platforms/esp-idf/drivers/display/ili9341.json) and [FT6336G implementation](../platforms/esp-idf/drivers/touch/ft6336g.json) for complete provider declarations. Installed project packages must keep their files inside the package. Panel `reverseAxes` describes the controller adapter's address-axis convention. Applications use their compiled calibration. A touch package sets `profiling: true` only if it also implements the profiling functions in the public header. These flags do not add per-pixel managed calls.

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
