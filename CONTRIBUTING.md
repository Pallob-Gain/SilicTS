# Contributing to SilicTS

If you have a board on your desk, a library you rely on or a setup step that tripped you up, you have a useful first contribution. Pick the path that matches what you want to change.

| What you have | Where to start |
| --- | --- |
| A different board with a supported chip and peripherals | [Add a board](#add-a-board) |
| A new display, touch controller or audio codec | [Add a native driver](#add-a-native-driver) |
| A chip that needs its own toolchain or runtime port | [Port SilicTS to a new chip](#port-silicts-to-a-new-chip) |
| A TypeScript package, C/C++ library or Arduino driver | [Share a library](#share-a-library) |
| A working project or a clearer explanation | [Improve examples and documentation](#improve-examples-and-documentation) |

## Set up a checkout

Follow the [development setup](readme.md#quick-start) and run commands from the repository root. Use `node tools/silicts.mjs` to exercise your checkout's compiler and SDK. For ESP32-S3 builds, see the [shared toolchain guide](docs/shared-toolchain.md).

See the [development guide](docs/checkout-guide.md) for advanced commands or [start the VS Code extension with F5](docs/vscode-guide.md#run-from-source-with-f5).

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

ESP32-S3 is the current firmware target. Start a discussion in a GitHub issue with the CPU, LLVM target, ABI, vendor SDK, memory map, test board and flashing method.

Use the [chip description](hardware/chips/esp32s3.json) for capabilities. A working core also needs [native platform code](platforms/esp32s3), [AOT support](docs/spec/aot-abi-v10.md), [firmware tooling](tools/firmware.mjs) and an [upload path](tools/upload-firmware.mjs). Start with a boot message over serial, then demonstrate GPIO on real hardware. Community core installation is planned.

## Share a library

Follow the [TypeScript library guide](docs/libraries-guide.md) or [native binding guide](docs/native-libraries-guide.md). For Arduino libraries, the [TFT_eSPI recipe](native/recipes/tft-espi.json) shows how to describe an existing library. Include a minimal caller, upstream version, license notices and any native dependencies. Run `npm run test:managed-libraries` for changes to library installation or binding setup.

## Improve examples and documentation

Follow the [example project layout](examples/README.md). State what readers need, how to run the example and what they should see. Link new guides from the [documentation index](docs/README.md). Test the instructions from a fresh project without personal paths or credentials.

## Open a pull request

Explain what changed and how to reproduce it. List the checks you ran and distinguish simulator, firmware build and physical device results. For hardware, include a schematic or datasheet page, board revision and anything still untested. For performance claims, compare the same workload on the same board with matching build settings. Leave generated binaries and local caches out of the pull request.
