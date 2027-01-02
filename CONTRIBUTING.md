# Contributing to SilicTS

If you have a board on your desk, a library you rely on or a setup step that tripped you up, you have a useful first contribution. Pick the path that matches what you want to change.

| What you have | Where to start |
| --- | --- |
| A different board with a supported chip and peripherals | [Add a board](#add-a-board) |
| A new display, touch controller or audio codec | [Add a native driver](#add-a-native-driver) |
| A chip that needs its own toolchain or runtime port | [Port SilicTS to a new chip](#port-silicts-to-a-new-chip) |
| A TypeScript package, C/C++ library or Arduino driver | [Share a library](#share-a-library) |
| A working project or a clearer explanation | [Improve examples and documentation](#improve-examples-and-documentation) |

## License for contributions

Submit original code, examples and documentation under the [MIT License](LICENSE). Keep existing copyright notices. For third-party material, identify its source, version and license and include the required notices. Libraries maintained in separate repositories can use their own licenses.

## Set up a checkout

Install Git, Node.js 22+, Rust 1.95+ with Cargo and your platform's C compiler and linker. For the graphical simulator, follow the [desktop setup](platforms/desktop-rust/README.md#build-and-run) for Python, GTK 4 and the native libraries.

```sh
git clone --branch dev https://github.com/Pallob-Gain/SilicTS.git
cd SilicTS
npm ci
npm run sim:primitives
```

Look for `Primitive numeric example complete` in the output. This first check runs without a display or GTK. On Windows, use `npm.cmd` if PowerShell blocks `npm.ps1`.

To try a touchscreen in the simulator, run the following commands from the repository root.

```sh
npm run setup:lvgl
npm run sim:display
```

Press **Tap here** twice. The screen should show **Touch count: 2**. Press **Reset count**, edit the title in [src/app.tsx](examples/display/src/app.tsx), close the simulator and run `npm run sim:display` again.

Use `node tools/silicts.mjs` to exercise your checkout’s compiler and SDK. See the [development guide](docs/checkout-guide.md), [build the standalone preview](docs/portable-preview.md#build-the-local-preview-from-source) or [start the VS Code extension with F5](docs/vscode-guide.md#run-from-source-with-f5).

## Set up the firmware toolchain

To build the ES3C28P Display example from the checkout on Windows x64, install the MSVC Rust toolchain, Python 3.10+ and Visual Studio Build Tools with **Desktop development with C++** and the Windows SDK.

```powershell
npm.cmd run setup:firmware
npm.cmd run build:display:package
node tools/silicts.mjs firmware out/display.uvm -o out/display-device --project examples/display --setup
```

The [Display project](examples/display/silicts.json) selects USB logging in [its build settings](docs/checkout-guide.md#project-build-settings). The first build downloads dependencies. Later builds can omit `--setup`. Inspect `out/display-device` for the firmware, bootloader, partition table and upload manifest. When you're ready to flash an ES3C28P, replace `COM7` with its actual port. Uploading replaces the firmware on the board.

```powershell
npm.cmd run upload:binary -- --directory out/display-device --port COM7
```

For a plain development board, start with [GPIO](examples/gpios). See [shared tool locations](docs/shared-toolchain.md), [firmware options](docs/firmware-guide.md) and the [compilation diagram](docs/checkout-guide.md#compilation-and-execution).

## Tests

After `npm ci`, prepare the native bindings used by the example type checks. These commands need [LLVM Clang 20](docs/aot-guide.md) and download the Arduino library on first use.

```sh
npm run bind:nlib
npm run bind:native-callback
npm run bind:native-numbers
node tools/silicts.mjs bind examples/benchmark/heap/heap.h --name benchmark-heap --source examples/benchmark/heap/heap.c --language c --target esp32s3 --target host
node tools/silicts.mjs add arduino TFT_eSPI --version 2.5.43
```

Run `npm test` for the workspace checks. Run `npm run test:gui` on a graphical desktop for the GUI smoke tests. See [how to submit results](#open-a-pull-request).

## Add a board

Copy the [ESP32-S3 reference board](hardware/boards/uvm-esp32s3-reference.json) or [ES3C28P touchscreen board](hardware/boards/ES3C28P.json) to `boards/my-board.json`. Give it a unique ID and hardware revision. Check the schematic for exposed and reserved pins, aliases, console wiring, flash capacity, PSRAM size and interface. Remove peripherals the board lacks and check the wiring for those it includes.

Try the definition by path before adding it to [hardware/boards](hardware/boards). A board using existing drivers needs no compiler changes.

```sh
node tools/silicts.mjs build examples/buffer/src/main.ts --target ./boards/my-board.json -o out/my-board.uvm
node tools/silicts.mjs firmware out/my-board.uvm -o out/my-board-device
node tools/verify-firmware.mjs out/my-board-device
```

Rebuild the `.uvm` after every wiring change. Buffer checks the basic build. Use an example that exercises your hardware too. For a touchscreen, try [Display](examples/display) and check the colors, touch corners and backlight. See the [board and driver guide](docs/board-and-driver-guide.md) for calibration and package setup.

## Add a native driver

Start with the matching manifest, such as [ILI9341](hardware/drivers/display/ili9341/driver.json) or [FT6336G](hardware/drivers/touch/ft6336g/driver.json). For audio, see the [codec guide](docs/audio-guide.md). Declare the driver ID, version, interface, factory and target sources. Keep external package sources and headers inside the package.

Select the ID in your board definition. Test initialization, failed setup and cleanup. Build a second example that leaves the device unused and check that its driver stays out of the image. See [firmware feature selection](docs/firmware-features.md).

```sh
node tools/development-cargo.mjs build --locked -p uvm-runtime
node --test tests/board-packages.test.mjs tests/driver-packages.test.mjs
```

## Port SilicTS to a new chip

Read the [chip core guide](docs/chip-cores.md) and compare the ESP-IDF and Teensy ports. Start a discussion in a GitHub issue with the CPU, LLVM target, ABI, vendor SDK, memory map, test board and flashing method.

Use the [chip description](hardware/chips/esp32s3.json) for capabilities. A working core also needs [native platform code](platforms/esp-idf), [AOT support](docs/spec/aot-abi-v10.md), [firmware tooling](tools/firmware.mjs) and an [upload path](tools/upload-firmware.mjs). Start with a boot message over serial, then demonstrate GPIO on real hardware. Community core installation is planned.

## Share a library

To list a source library, board or chip profile in the [community registry](docs/community-registry.md#contribute-a-package-through-github), submit an entry for an immutable GitHub commit. Include a license, example and test evidence. Existing versions stay pinned.

Follow the [TypeScript library guide](docs/libraries-guide.md) or [native binding guide](docs/native-libraries-guide.md). For Arduino libraries, the [TFT_eSPI recipe](native/recipes/tft-espi.json) shows how to describe an existing library. Include a minimal caller, upstream version, license notices and any native dependencies. Run `npm run test:managed-libraries` for changes to library installation or binding setup.

## Improve examples and documentation

Follow the [example project layout](examples/README.md). State what readers need, how to run the example and what they should see. Link new guides from the [documentation index](docs/README.md). Test the instructions from a fresh project without personal paths or credentials.

## Open a pull request

Explain what changed and how to reproduce it. List the checks you ran and distinguish simulator, firmware build and physical device results. For hardware, include a schematic or datasheet page, board revision and anything still untested. For performance claims, compare the same workload on the same board with matching build settings. Leave generated binaries and local caches out of the pull request.
