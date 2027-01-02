# Native C++ bindings on ESP32-S3

This example compiles a TypeScript application and five C++ functions into ESP32-S3 firmware. The package scripts select the `hosyond-esp32s3-2.8cap` board profile and enable the native USB Serial/JTAG console with `--console usb`. No display or external peripherals are needed.

| File | Role |
| --- | --- |
| [library.h](library.h) | Function declarations examined by Clang |
| [library.cpp](library.cpp) | Native implementations, including `loopTest` |
| [main.ts](src/main.ts) | Imports the generated module and measures elapsed microseconds |
| [Root tsconfig.json](../../tsconfig.json) | Supplies SDK module mappings and global numeric declarations |

The [binding walkthrough](../../docs/native-binding-walkthrough.md) explains the generated declarations, wrappers, registry, and runtime call path.

## Prepare the toolchains

Run commands from the repository root. Install the repository's Node.js/Rust prerequisites and dependencies, then prepare the [ESP32 firmware toolchain](../../docs/firmware-guide.md):

```powershell
npm.cmd install
npm.cmd run setup:firmware
```

Binding discovery also needs **host LLVM/Clang 20**, described in the [AOT requirements](../../docs/aot-guide.md#requirements). Select it with `UVM_CLANG`, `UVM_LLVM_DIR`, or the repository's `.cache/llvm/20.1.8` installation. The bind step parses the header on the development machine; the firmware build compiles the wrapper and C++ implementation with the ESP32-S3 toolchain.

## Build the firmware

On a fresh toolchain cache, allow the first firmware build to fetch its required dependencies. `setup:firmware` provisions the tools but does not populate those build dependencies. This headless example does not include LVGL:

```powershell
npm.cmd run build:nlib:package
npm.cmd run silicts:firmware -- out/native-library.uvm -o out/native-library-device --console usb --setup
```

For subsequent builds, use the complete shortcut:

```powershell
npm.cmd run build:nlib
```

This runs three steps in order:

```powershell
node tools/silicts.mjs bind examples/native-library/library.h --name native-example --source examples/native-library/library.cpp --target esp32s3
node tools/silicts.mjs build examples/native-library/src/main.ts --target hosyond-esp32s3-2.8cap -o out/native-library.uvm
node tools/silicts.mjs firmware out/native-library.uvm -o out/native-library-device --console usb
```

`bind --target esp32s3` records the native library's supported platform. `build --target hosyond-esp32s3-2.8cap` selects the application's board profile. Both are needed: choosing a board does not change an existing library's target declaration. Select a different registered ESP32-S3 profile for another board. The example's C++ code is portable and requires no Arduino dependency.

`build:nlib:package` automatically runs `bind:nlib` before compiling the application. This regenerates declarations and binding identities when the header or implementation changes, and replaces an older `host`-only registration. Do not manually edit generated `binding.json` files. A managed application defaults to its selected chip. The checkout and global installers default to `host`. Repeat `--target` for a portable library. The [SilicTS.h guide](../../docs/native-libraries-guide.md#select-native-code-by-chip-or-platform) shows how to share one C++ interface across targets.

Binding reports:

```text
Bound 5 functions as @silicts-libs/native-example
Not bound: borrowedText: returned pointers require an explicit ownership recipe
```

The pointer rejection is intentional. `borrowedText` has unspecified return ownership and is not imported by the application.

Build outputs:

| Output | Purpose |
| --- | --- |
| `out/native-library.uvm` | Compiled application package with native imports |
| `out/native-library-device/firmware.bin` | Linked ESP32-S3 application image |
| `out/native-library-device/firmware.elf` | Linked ELF for debugging and symbol inspection |
| `out/native-library-device/firmware-merged.bin` | Combined flash image |
| `out/native-library-device/firmware.json` | Build metadata and flash-file offsets |

The firmware manifest should report `mode: "aot"`, `backend: "llvm"`, and `nativeLibraries: ["native-example"]`. Building does not upload to a device.

## Upload and read the console

With the Hosyond ESP32-S3 connected to its native USB port, close any serial monitor before flashing:

```powershell
npm.cmd run upload:binary -- --directory out/native-library-device --port COM46
```

Replace `COM46` with the board's current port. `npm.cmd run upload:nlib` is the shortcut currently configured for COM46. Pass the firmware directory so the uploader uses the manifest's bootloader, partition-table, and application offsets together.

After upload, open the native USB serial port in your serial monitor (115200 baud, 8N1). Reset the board to run startup again (firmware built with `--test-mode` or `--profile` also accepts the console command `reset`). Expected application messages are:

```text
console.log: Native sum: 42
console.log: Native string bytes: 5
console.log: Native predicate: false
console.log: Native byte: 255
console.log: Native loop test: 100000
console.log: Loop test duration (µs): <measured value>
```

`timer.getMicroseconds()` reads monotonic system time. The current interval includes the native call and the `Native loop test` log; it is not an isolated loop benchmark. The C++ optimizer may simplify a loop whose only operation is incrementing a counter, so the printed duration does not establish the cost of 100,000 executed iterations.

## Editor checks and troubleshooting

Run `npm.cmd run bind:nlib` to create `@silicts-libs/native-example` declarations if VS Code cannot resolve the import. After binding, type-check this example with:

```powershell
npm.cmd run typecheck
```

The root TypeScript project includes this example and supplies the shared SDK settings, including `@silicts/system`. The portable example config resolves the SDK after editor setup. The native imports also require the generated C++ declarations. Repository-wide type checking requires generated bindings for every imported native example, including TFT_eSPI; build this example with `npm.cmd run build:nlib:package` to check its own reachable source graph.

If firmware reports **has no esp32s3 native implementation; supported targets: host**, rerun `npm.cmd run build:nlib` with the updated scripts. That rebinds the library for ESP32-S3 before building the package and firmware.

The ordinary interpreter/GTK simulator does not link external C++ libraries. Test this firmware on the board. The general [native library guide](../../docs/native-libraries-guide.md) separately describes linking portable C++ code into a desktop AOT executable.
