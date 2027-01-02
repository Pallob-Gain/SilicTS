# How SilicTS binds native C and C++ code

This walkthrough uses [examples/native-library](../examples/native-library/README.md) to follow `add(17, 25)` from TypeScript to the original C++ implementation linked into ESP32-S3 firmware. The example also calls a native loop and measures elapsed microseconds. Run commands from the repository root. Install the ordinary project dependencies and LLVM/Clang 20 for binding discovery; see [AOT setup](aot-guide.md#requirements). The firmware step uses the separate [ESP32-S3 toolchain](firmware-guide.md#build).

The import `@silicts-libs/native-example` is generated locally by the `bind` command. It is not a JavaScript implementation downloaded from npm. Before binding, VS Code can report **Cannot find module** even though `library.h` and `library.cpp` exist beside `main.ts`.

## The build flow

```mermaid
flowchart TD
    Header["library.h: function declarations"] --> Bind["silicts bind --target esp32s3: Clang discovery"]
    Bind --> Types["index.d.ts + binding.json"]
    Bind --> Wrapper["wrapper.cpp: checked C ABI bridge"]
    App["main.ts"] --> Build["silicts build --target hosyond-esp32s3-2.8cap"]
    Types --> Build
    Build --> Package["out/native-library.uvm"]
    Package --> LLVM["Espressif LLVM: Xtensa application object"]
    Source["library.cpp: original implementation"] --> CC["ESP-IDF C/C++ compiler: library objects"]
    Wrapper --> CC
    LLVM --> Link["ESP-IDF linker"]
    CC --> Link
    Runtime["Rust ESP32-S3 runtime + generated binding registry"] --> Link
    Platform["ESP-IDF platform drivers"] --> Link
    Link --> Firmware["out/native-library-device/firmware.elf and firmware.bin"]
```

The `.uvm` contains calls and native import identities. It does not contain the C++ machine code. The firmware build links the LLVM application object, compiled C++ implementation and wrapper, Rust runtime, and platform drivers into the final image. The application still follows the LLVM route; generating a small C++ binding wrapper does not translate the TypeScript application into C++.

## 1. Declare and implement the native functions

The [header](../examples/native-library/library.h) describes the callable interface:

```cpp
#pragma once
#include <stdint.h>

double add(double left, double right);
int32_t textLength(const char* value);
bool isPositive(double value);
uint8_t byteValue(uint8_t value);
int32_t loopTest(int32_t count);
```

The [implementation](../examples/native-library/library.cpp) supplies the actual behavior:

```cpp
#include "library.h"
#include <cstring>

double add(double left, double right) { return left + right; }
int32_t textLength(const char* value) {
	return static_cast<int32_t>(std::strlen(value));
}
bool isPositive(double value) { return value > 0; }
uint8_t byteValue(uint8_t value) { return value; }
int32_t loopTest(int32_t count) {
	int32_t result = 0;
	for (int32_t i = 0; i < count; ++i) result++;
	return result;
}
```

The existing example also declares `const char* borrowedText()`. It is deliberately unsupported: automatic discovery cannot infer who owns a returned pointer or how long it stays valid.

## 2. Generate the binding

```sh
node tools/silicts.mjs bind examples/native-library/library.h --name native-example --source examples/native-library/library.cpp --target esp32s3
```

`--name` chooses the generated module suffix. `--source` supplies a C/C++ implementation to compile during native linking; repeat it for additional translation units. The header alone does not supply definitions for these functions. `npm run bind:nlib` is the shortcut for this example's ESP32-S3 binding command.

**The two target options serve different purposes.** `bind --target esp32s3` records where the native library is available. `build --target hosyond-esp32s3-2.8cap` selects the application's hardware profile. Neither substitutes for the other. Select another registered ESP32-S3 profile for another board. A library can target `host` or a registered chip. Local app bindings default to the project chip. Global and checkout bindings default to `host`. For a portable library, repeat the option as `--target host --target esp32s3`. See the [target header](native-libraries-guide.md#select-native-code-by-chip-or-platform).

Target availability is a declaration, not automatic porting or target-specific header parsing. Clang still needs a header it can parse with the supplied `--include`/`--define` settings. The source must compile and link with the selected platform toolchain. Choosing `esp32s3` does not add Arduino dependencies, translate desktop-only APIs, or select a physical board.

Expected result:

```text
Bound 5 functions as @silicts-libs/native-example
Not bound: borrowedText: returned pointers require an explicit ownership recipe
```

The second line is the expected diagnostic for the deliberately unsupported function. The five supported functions are generated successfully. Clang reads the header's syntax tree; this step discovers signatures rather than running the C++ functions.

### Generated files

| File | Purpose |
| --- | --- |
| `.uvm/libraries/native-example/index.d.ts` | TypeScript declarations and editor completion |
| `.uvm/libraries/native-example/binding.json` | Export names, native types, source paths, supported targets, revision, and binding identities |
| `.uvm/libraries/native-example/wrapper.cpp` | C ABI functions that validate and convert arguments, then call the original C++ functions |
| `node_modules/@silicts-libs/native-example/package.json` | Makes the canonical import resolve to the generated declarations |
| `node_modules/@uvm-libs/native-example/package.json` | Compatibility alias pointing to the same declarations |
| `uvm.lock.json` | Registers the installed library and records how it was generated |

For example, the canonical package contains this relative types path:

```json
{
	"name": "@silicts-libs/native-example",
	"version": "0.0.0",
	"private": true,
	"types": "../../../.uvm/libraries/native-example/index.d.ts"
}
```

New bindings default to [native-library ABI2](spec/native-library-abi-v2.md). Their declarations preserve the C numeric widths:

```ts
export declare function add(left: f64, right: f64): f64;
export declare function textLength(value: string): i32;
export declare function isPositive(value: f64): boolean;
export declare function byteValue(value: u8): u8;
export declare function loopTest(count: i32): i32;
```

These declarations have no executable function bodies. The compiler also reads the registered binding manifest and recognizes these exact declarations as native operations. Merely writing a matching `.d.ts` file or using a type assertion does not register a native function. The numeric types are global and require no import. Existing ABI1 bindings remain supported; `bind --abi 1` explicitly generates their older `number` declarations.

## 3. Call the generated module from TypeScript

The [application](../examples/native-library/src/main.ts) uses ordinary named imports:

```ts
import { add, textLength, isPositive, byteValue, loopTest } from '@silicts-libs/native-example';
import { timer } from '@silicts/system';

console.log('Native sum:', add(17, 25));
console.log('Native string bytes:', textLength('hello'));
console.log('Native predicate:', isPositive(-1));
console.log('Native byte:', byteValue(255));

const start = timer.getMicroseconds();
const result = loopTest(100000);
console.log('Native loop test:', result);
const end = timer.getMicroseconds();
console.log('Loop test duration (µs):', end - start);
```

Compile it:

```sh
node tools/silicts.mjs build examples/native-library/src/main.ts --target hosyond-esp32s3-2.8cap -o out/native-library.uvm
```

The compiler type-checks the application, resolves the generated declarations, and emits a native-call instruction plus a name/version import. An identity such as `native.native-example.add.<signature-hash>` includes the signature and library revision; the hash is generated, so do not hard-code it. Native calls require at least UVM9; ABI2 primitive signatures select at least UVM24. `npm run build:nlib:package` first repeats binding, then compiles this package, so newly added exports such as `loopTest` do not depend on stale generated declarations.

## 4. Compile and link ESP32-S3 firmware

For the first firmware build, permit toolchain/dependency setup:

```sh
node tools/silicts.mjs firmware out/native-library.uvm -o out/native-library-device --console usb --setup
```

Once the firmware dependencies are cached, the complete rebuild shortcut is:

```sh
npm run build:nlib
```

This runs binding generation, builds the package for `hosyond-esp32s3-2.8cap`, and links its ESP32-S3 firmware with the USB console enabled. The build selects libraries referenced by the package, checks `esp32s3` availability, generates the trusted Rust registry, and adds each wrapper and source file to the generated ESP-IDF component. ESP-IDF cross-compiles those sources and links them with the LLVM Xtensa application object. Installing TFT_eSPI alongside this example does not link TFT_eSPI into its firmware because the application does not import it.

The output directory contains `firmware.elf`, `firmware.bin`, `firmware-merged.bin`, and `firmware.json`, plus the generated project and build diagnostics. The manifest records the selected native libraries and flash files. The build does not upload anything; use the separate upload procedure in the [example README](../examples/native-library/README.md) or [firmware guide](firmware-guide.md) for the selected device and port.

The current example was cross-compiled and linked on Windows: `firmware.json` reported AOT/LLVM with `nativeLibraries: ["native-example"]` and no Arduino dependency. No device was flashed during that validation.

When the firmware runs, its application console includes:

```text
Native sum: 42
Native string bytes: 5
Native predicate: false
Native byte: 255
Native loop test: 100000
Loop test duration (µs): <measured duration>
```

The measured interval includes the native call and the intervening `console.log`; it is not a fixed expected number. The C++ optimizer may simplify the counting loop, so this small example establishes call and timing behavior rather than a loop-throughput benchmark. A successful firmware link alone does not verify execution or timing on a physical device.

Use firmware linked with the matching library registry. This board package's library is bound for ESP32-S3 only, so `silicts run` reports `has no host native implementation` for it. Generating editor types or compiling the `.uvm` does not install native functions into an already-built host.

### Optional desktop native build

This example's portable source can also be bound for both platforms. Rebind explicitly, then build a separate desktop package and AOT executable:

```powershell
node tools/silicts.mjs bind examples/native-library/library.h --name native-example --source examples/native-library/library.cpp --target host --target esp32s3
node tools/silicts.mjs build examples/native-library/src/main.ts --target desktop -o out/native-library-host.uvm
node tools/silicts.mjs aot out/native-library-host.uvm -o out/native-library-host.exe --opt 2 --emit-ir out/native-library-host.ll
"quit" | .\out\native-library-host.exe | ForEach-Object { ($_ | ConvertFrom-Json).logs }
```

With the `host` target bound, `node tools/silicts.mjs run out/native-library-host.uvm --gui` (or `--headless`) also runs the package in the interpreter with the library loaded: `run` builds the same sources into a shared library for the computer once and caches it. See [Running native libraries in the simulator](native-libraries-guide.md#running-native-libraries-in-the-simulator).

On Linux/macOS, choose an executable path without `.exe` and run it with the normal JSON-line host commands. The linked desktop host runs the same source functions using the host C/C++ toolchain; it does not emulate ESP32 peripheral timing. Run commands from the project root so the build finds `uvm.lock.json`. Rebinding replaces the previous target list; the ESP32-only `bind:nlib` shortcut will replace a previous dual-target declaration.

## What happens during `add(17, 25)`?

```text
Compiled TypeScript call
  -> Rust runtime's trusted native binding registry
  -> uvm_library_native_example_add(uvm_native_call_v2*)
  -> ::add(double, double) in library.cpp
  -> tagged f64 result with the exact bits of 42
  -> application value used by console.log
```

The generated wrapper exports a stable C ABI symbol even though the original function is C++. Its surrounding code checks the ABI version, argument count and types, and converts supported C++ exceptions into native failure status. The following shortened excerpt shows the ABI2 bit transfer; generated wrappers also assert matching scalar widths:

```cpp
uint64_t leftBits = call->arguments[0].bits;
uint64_t rightBits = call->arguments[1].bits;
double left{}, right{};
std::memcpy(&left, &leftBits, sizeof(left));
std::memcpy(&right, &rightBits, sizeof(right));
auto result = ::add(left, right);
uint64_t resultBits{};
std::memcpy(&resultBits, &result, sizeof(result));
call->result = {26, resultBits, nullptr, 0};
return 0;
```

Here, `26` is the ABI2 `f64` tag and return status `0` means success. Rust receives the result through the ABI defined in [uvm_native.h](../native/include/uvm_native.h), checks it against the registered result type, and returns it to the application. Integer signatures use the same raw-bit approach without converting through double. See the [ABI2 specification](spec/native-library-abi-v2.md) for all fields and limits; it is separate from the LLVM generated-program ABI5.

| Example C/C++ type | TypeScript surface | Native conversion |
| --- | --- | --- |
| `float` / `double` | `f32` / `f64` | Exact IEEE argument/result bits |
| `bool` | `boolean` | Boolean tag with a 0/1 value |
| `int32_t` / `uint8_t` | `i32` / `u8` | Checked source conversion, then exact integer bits |
| `int64_t` / `uint64_t` | `i64` / `u64` | Exact 64-bit integer bits, including values beyond binary64 integer precision |
| Input `const char*` | `string` | Wrapper creates a temporary C string; rejects embedded NUL and strings over 64 KiB |
| Returned `const char*` | Not automatically exported | Ownership/lifetime needs an explicit supported adapter |

For example, `byteValue(256)` is rejected while compiling its constant conversion to `u8`. An out-of-range value computed at runtime causes a fatal conversion trap before entering the library; it is not a catchable JavaScript `RangeError`. Native calls are synchronous. They must not retain borrowed arguments or reenter the runtime, and their native allocation/time costs are outside the VM's managed-memory and instruction quotas.

## What changes for C++ classes and Arduino libraries?

`bind --class ClassName` exposes supported public methods as module functions sharing one default-constructed C++ instance per library per application mount. The generated wrapper creates that instance lazily and registers cleanup for reset, disposal, and panic. It does not expose arbitrary C++ constructors as JavaScript classes.

For TFT_eSPI, use:

```sh
node tools/silicts.mjs add arduino TFT_eSPI
```

This uses the [TFT_eSPI recipe](../native/recipes/tft-espi.json) and [adapter header](../native/recipes/tft-espi-adapter.hpp) to select supported functions, pin configuration, Arduino dependencies, and the ESP32-S3 target. The resulting bindings use the same declaration/manifest/wrapper mechanism. Build the [TFT example](../examples/tft-espi/src/main.ts) and use the `firmware` command to link its physical implementation; it has no desktop emulation. Arduino target support belongs to the recipe: `add arduino` does not accept the local `bind --target` flag, and `arduino` is not a native target name.

Use [synchronous callbacks](native-libraries-guide.md#synchronous-callbacks) for ABI2 free functions that borrow a callback and its context during a call. Automatic discovery supports a bounded set of signatures. Overloads, returned pointers, structs, arbitrary callbacks, and pointer/length ownership need explicit adapter work; a JSON recipe alone does not implement arbitrary conversions. The low-level ABI supports buffers and copied byte results, but the generic automatic wrapper generator does not infer those mappings. See [native-library support and limits](native-libraries-guide.md).

## Rebuilding and troubleshooting

| Situation | Action |
| --- | --- |
| VS Code cannot find `@silicts-libs/native-example` | Run step 2 from the project root. If needed, run **TypeScript: Restart TS Server** afterward. |
| An SDK import such as `@silicts/system` is unresolved in the editor | Run `npm run prepare` in the repository or `silicts restore` in a separate application copy to set up local SDK mappings. Generate their native bindings before `npm run typecheck`. |
| Project directory was moved/renamed, or npm removed the generated package alias | Repeat `bind`; it recreates aliases and refreshes absolute native paths. |
| Header, implementation, or adapter changed | Repeat `bind`, rebuild the `.uvm`, then rerun `aot` or the applicable firmware link. |
| The header declares `loopTest`, but TypeScript says the generated module has no such export | Run `npm run build:nlib:package` or repeat step 2. This refreshes declarations, wrappers, revision identities, and the lockfile before recompiling. Restart the editor's TS server if its diagnostics remain stale. |
| Compiler reports missing installed bindings | Restore both generated binding files and `uvm.lock.json` registration by repeating `bind`/`add`. |
| Runtime rejects an unknown native import | Use the executable/firmware linked against the matching generated registry. |
| Firmware reports `has no esp32s3 native implementation` | Rebind portable source with `--target esp32s3`, or both `--target host --target esp32s3`, then rebuild the package and firmware. The source must actually support the selected platform. |
| Host AOT reports an unsupported target | Rebind portable source with `--target host` included and build a desktop package. Platform-specific APIs still need a compatible implementation; declarations alone are insufficient. |

Keep the C/C++ source, TypeScript application, recipes, and lockfile with the project. Generated `.uvm/libraries/` files and package aliases can be recreated. The default example produces `out/native-library.uvm` and `out/native-library-device/`; its `firmware.json` lists linked libraries and flash files. The optional host path produces its executable, `<executable>.aot.json` manifest, and requested `.ll` file under `out/`. Host AOT uses temporary registry `.rs`/`.tsv` files and native objects under `out/.uvm-aot-*`, then removes those temporary files.

## Implementation map

| Source | Responsibility |
| --- | --- |
| [tools/bindgen.mjs](../tools/bindgen.mjs) | Clang AST discovery, TypeScript declarations, checked C/C++ wrapper generation |
| [tools/libraries.mjs](../tools/libraries.mjs) | Installation, manifests/aliases/lockfile, target selection, native objects and registry generation |
| [compiler/libraries.mjs](../compiler/libraries.mjs) | Maps installed declarations to trusted native identities |
| [compiler/index.mjs](../compiler/index.mjs) | Emits native calls and package imports |
| [tools/aot.mjs](../tools/aot.mjs) | LLVM compilation and native executable linking |
| [tools/firmware.mjs](../tools/firmware.mjs) | Xtensa application compilation, generated ESP-IDF component, and firmware linking |
| [runtime/src/native.rs](../runtime/src/native.rs) | Checked runtime-to-C ABI calls, returned values, and per-library cleanup |
| [native/include/uvm_native.h](../native/include/uvm_native.h) | Shared C ABI value and call structures |
