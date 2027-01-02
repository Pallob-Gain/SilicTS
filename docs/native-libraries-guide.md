# Native C and C++ libraries

SilicTS can resolve installed native library modules, compile their TypeScript calls into native imports in a `.uvm` package, and link the actual C/C++ implementations into an LLVM AOT executable or firmware build. The compiler uses the same descriptor registry for every library. It has no TFT_eSPI-specific call handling.

Start with [How SilicTS binds native C and C++ code](native-binding-walkthrough.md) for the local ESP32-S3 example: source files, generated declarations/wrappers, a firmware build diagram, the `add(17, 25)` call path, and expected application output.

## Manage libraries in a standalone app

Use the [Windows preview](portable-preview.md) in a folder with a `silicts.json` application manifest. Run `silicts restore` first for an existing app, or start with `silicts new`. The preview binds libraries, verifies packages and can run host-compatible bindings. Firmware builds still use the development checkout.

### Install for one app

`bind` keeps your own C/C++ files in place. Run this in a copy of [Native Library](../examples/native-library/) with `library.h` and `library.cpp` beside the manifest.

```powershell
silicts restore --offline
silicts bind library.h --name native-example --source library.cpp --target host --target esp32s3
silicts library list
silicts check
silicts sim --headless
```

Paths are relative to the application root. Keep the header, source and include directories inside the app. Repeat `--source` and `--include` as needed. SilicTS tracks literal includes recursively, including local headers used by conditional branches. Supply external system headers through the toolchain. Keep your source files and any custom recipes in version control.

Header discovery needs LLVM Clang 20. Host builds also need the system C/C++ headers and linker, such as the Visual Studio C++ tools and Windows SDK. Put Clang on PATH or set `UVM_CLANG` to its absolute executable path. For a single bind you can pass `--clang` with an absolute path. This option does not configure subsequent simulation or restore commands.

For an Arduino library, run `silicts add arduino TFT_eSPI --version 2.5.43` in the [TFT_eSPI app](../examples/tft-espi/) and then `silicts check`. Extraction requires Python 3 on PATH or an absolute `UVM_PYTHON` executable path. The bundled [recipe](../native/recipes/tft-espi.json) supplies the signatures. Other libraries may require Clang discovery or a custom `--recipe`.

### Share a version across projects

Run a global install from the directory containing the sources. It also works outside an app. The following two commands illustrate different libraries.

```powershell
silicts bind library.h --name native-example --source library.cpp --target host --target esp32s3 --version 1.0.0 --global
silicts add arduino TFT_eSPI --version 2.5.43 -g
silicts library list --global
```

`--global` and `-g` install a per-user copy without changing the current app. A global FFI install copies the specified inputs and referenced local headers. Use a new version for changed sources or settings. `bind` defaults to version `1.0.0`. Installed versions can coexist.

Select a shared version explicitly in each app, for example `silicts library use native-example --version 1.0.0`. The import stays `@silicts-libs/native-example`. If the app already owns a local binding with that ID, first remove it with `silicts remove native-example`. That command also detaches a global selection while keeping the shared copy. Your original source files stay in place.

`silicts remove native-example -g --version 1.0.0` deletes the shared version itself. Apps pinned to that version will need it reinstalled. For `library use` and global removal, you can omit `--version` only when one version is installed.

### Files and restore

| Location | Contents |
| --- | --- |
| `silicts.json` | Project dependencies and binding options |
| `silicts.lock.json` | Engine, board, exact library versions, content identities and Arduino archive pins |
| `.silicts/bindings/<id>/` | Local `binding.json`, `index.d.ts` and `wrapper.cpp` |
| `.silicts/libraries/<id>/` | Project-local Arduino sources and recipe |
| `%LOCALAPPDATA%/SilicTS/data/libraries/<id>/<version>/` | Global source snapshot and generated files on Windows |
| `%LOCALAPPDATA%/SilicTS/cache/downloads/libraries/` | Arduino index and verified archives shared by both scopes |

Set `SILICTS_HOME` to an absolute folder to relocate the per-user `data` and `cache` directories. Commit both project JSON files and keep `.silicts/` and `out/` ignored. The editor reads native declarations through generated paths in `.silicts/tsconfig.json`.

On another machine, install the same preview and any pinned global versions first. Run `silicts restore --locked` to regenerate missing local bindings without changing dependency selections. Add `--offline` to prevent downloads. Restoring missing Arduino sources offline requires the cached index and all selected archives. If local inputs change, rerun the original `bind` or `add` command and review the new lock. A locked restore rejects changed content.

## Bind a local library for ESP32-S3

The remaining `node tools/silicts.mjs` examples run from the development checkout root. They use the [checkout library layout](#generated-files-and-reproducibility).

LLVM/Clang 20 must be available for header discovery as described in the [AOT guide](aot-guide.md). Firmware also needs the [ESP32-S3 toolchain](firmware-guide.md#build); `--setup` permits its initial installation and dependency downloads.

```sh
node tools/silicts.mjs bind examples/native-library/library.h --name native-example --source examples/native-library/library.cpp --target esp32s3
node tools/silicts.mjs build examples/native-library/src/main.ts --target hosyond-esp32s3-2.8cap -o out/native-library.uvm
node tools/silicts.mjs firmware out/native-library.uvm -o out/native-library-device --console usb --setup
```

The example binds five functions, including `loopTest`, and reports the sum, string byte length, Boolean result, checked byte conversion, and a native loop result of `100000`. Its TypeScript entry uses `timer.getMicroseconds()` around the loop call and an intervening log. The elapsed value varies; optimization can simplify the loop, so it is not a calibrated throughput benchmark. The deliberately unsupported `borrowedText` pointer return produces a binding diagnostic without preventing the supported exports from being generated.

For later builds, `npm run build:nlib` regenerates bindings, compiles `out/native-library.uvm` for the Hosyond board, and links the images with the USB console under `out/native-library-device/`. `npm run bind:nlib` runs only binding generation; `npm run build:nlib:package` rebinds and compiles only the package. Firmware generation does not upload to a device. See the [example README](../examples/native-library/README.md) for the separate upload command.

The firmware build adds the wrapper and original sources to a generated ESP-IDF component, cross-compiles them for ESP32-S3, and links them with the LLVM application object and trusted Rust registry. A `.uvm` package contains native import identities, not the library's C/C++ machine code. On the desktop, `silicts run` builds the same sources into a shared library for the computer and the headless runtime or GTK simulator loads it; see [Running native libraries in the simulator](#running-native-libraries-in-the-simulator). A runtime or simulator started directly without `--native-registry` rejects the package's native imports.

### Native availability and application targets

`bind --target` accepts `host` or a registered firmware chip ID. `build --target` selects a board profile such as `desktop` or `uvm-esp32s3-reference`. Selecting an application profile preserves the installed library's pinned target list.

Binding the same name again replaces its prior target list. To use this portable example on both platforms, explicitly retain both targets and make a separate host package:

```sh
node tools/silicts.mjs bind examples/native-library/library.h --name native-example --source examples/native-library/library.cpp --target host --target esp32s3
node tools/silicts.mjs build examples/native-library/src/main.ts --target desktop -o out/native-library-host.uvm
node tools/silicts.mjs aot out/native-library-host.uvm
```

Run the executable path printed by AOT. The linked host runs the library implementation and produces startup snapshots (binary frames; `silicts run --headless` prints them as JSON lines). `silicts run out/native-library-host.uvm --gui` runs the same package in the GTK simulator with the library loaded, as [described below](#running-native-libraries-in-the-simulator). The ESP32-only `bind:nlib` shortcut replaces a previous dual-target list on its next invocation.

Declaring availability does not port code, add Arduino dependencies, or make header discovery target-specific. The header must parse with the supplied Clang include paths and definitions, and the source must compile and link under each selected platform toolchain. Platform-specific APIs and ownership still require adapters or recipes.

`bind` invokes Clang's AST parser; it does not parse headers with regular expressions. It generates named TypeScript exports and checked C++ wrappers. `--class Name` binds supported public methods on one default-constructed object owned by that application's mount. Free functions require no class argument. Additional options are repeatable `--source`, `--include`, `--define`, and `--target`, plus `--language c`, `--clang PATH`, and `--abi 1|2` (default 2).

Supported automatic ABI2 signatures are `void` results, Boolean values, `float`/`double`, signed/unsigned 8/16/32/64-bit integers, borrowed input `const char*` strings, and the byte buffer conventions [below](#buffer-parameters-and-results). Generated declarations use global native numeric types such as `f32`, `f64`, `i32`, and `u64`; wrappers preserve their exact bits. Integer conversions are checked for finite, integral, in-range values before the call. Strings must be valid VM strings, at most 64 KiB, and contain no embedded NUL. String pointers are only valid during the call. See [native-library ABI2](spec/native-library-abi-v2.md).

`--abi 1` retains the older binary64 `number` interface for floating-point and 8/16/32-bit integer signatures; it does not support exact 64-bit integers. Target-sized C aliases such as `long` must match the binding target, with generated width assertions checking the native build. Bind separately for targets with different widths, or use fixed-width C types for portability.

Overloads, pointers with unspecified ownership, output pointers, references, unannotated callbacks, arbitrary structures, and dynamic object factories are rejected and reported. An adapter header exposing simpler functions is the supported way to bind those APIs. Apart from the buffer conventions below, `bind` does not infer pointer lengths or ownership. Native C++ exceptions become fatal native errors instead of unwinding through Rust. Native failures bypass application `catch` and `finally`, matching other fatal VM traps; explicit TypeScript throws remain catchable.

### Synchronous callbacks

Run `npm run sim:native-callback` from the repository root to try the
[complete example](../examples/native-callback/README.md). The same source
builds for the ES3C28P with `npm run build:native-callback`.

Use `--sync-callback NAME` for a trusted ABI2 free function that finishes
all callback invocations before returning. The library can use a plain
function pointer with no SilicTS headers. Put this declaration in `demo.h`.

```cpp
#include <stdint.h>
int32_t twice(int32_t input, int32_t (*fn)(int32_t));
```

In `demo.cpp`, call the function pointer directly.

```cpp
#include "demo.h"
int32_t twice(int32_t input, int32_t (*fn)(int32_t)) {
    return fn(fn(input));
}
```

Bind the function from your project directory. Repeat `--sync-callback` for
each eligible export.

```sh
node tools/silicts.mjs bind demo.h --name demo --source demo.cpp --target host --target esp32s3 --sync-callback twice
```

The TypeScript caller passes a single function. Here the callback captures
`step` from the enclosing call to `advance`.

```ts
import { twice } from '@silicts-libs/demo';

function advance(input: i32, step: i32): i32 {
    return twice(input, (value: i32): i32 => value + step);
}
console.log(advance(10, 3)); // 16
```

For a plain pointer, the generated wrapper keeps the current callback
on the call stack and temporarily points to it from the calling thread.
It restores the previous pointer on exit. The adapter needs no heap
allocation. A fixed firmware build can use a direct native function
for a pure `i32` transform when every use of that export has the same
proven target. Captures and observable side effects keep the scoped adapter.

Existing libraries can also declare the final pair
`int32_t (*fn)(int32_t, void*), void* context` and call `fn(input, context)`.
Pass the context back unchanged. This form uses the same TypeScript API and
needs no thread-local lookup. Both forms also accept a `void` callback result.

- Use a function declaration, inline function or immutable reference. The
  callback takes one `i32` and returns `i32` or `void`. Async functions,
  generators and functions requiring a receiver are rejected. Other native
  inputs must be exact numeric scalars or booleans. The export may return
  one of those types or `void`.
- Call only on the owner thread, one invocation at a time. Never store the
  function or context, invoke it from another task or interrupt, or use it
  after the export returns. The flag asserts that the native library obeys
  these lifetime rules. A C signature alone cannot prove them.
- Nested callback registrations fail. Catch application errors inside the
  callback if recovery is needed. An uncaught throw or trap stops subsequent
  callback invocations and becomes a fatal native error on return. Native
  code may continue until it returns, and earlier side effects remain.
- The callback runs immediately without a Promise, job queue or worker.
  Existing scalar exports keep their direct AOT path. When a library mixes
  ordinary and callback exports, the builder generates a separate C++ file
  and registry containing only the selected bindings. A firmware image
  without callback imports omits the Rust bridge, signature validation and
  callback state. `verify-firmware` checks the final registry and linked
  symbols. The general-purpose desktop simulator can load either kind of
  package.

### Buffer parameters and results

ABI2 `bind` recognizes two byte conventions. `--abi 1` binds neither and reports that the function needs ABI2.

- **Borrowed input bytes.** A `const uint8_t *`, `const unsigned char *` or `const void *` parameter immediately followed by an unsigned length parameter (`size_t`, `uint8_t`, `uint16_t`, `uint32_t`, `uint64_t`, `unsigned int`, `unsigned long`, `unsigned long long`, or a typedef of one) becomes one TypeScript parameter accepting `SerialBuffer | ArrayBuffer | ArrayBufferView`. The length parameter disappears from the declaration; the wrapper passes the view's bytes and byte length. The bytes are read-only and valid only until the call returns, so copy anything the library keeps. An empty view passes length 0 with a pointer the library must not read. A view longer than the C length type can represent, such as 256 bytes for a `uint8_t` length, fails with `Native buffer length exceeds its C type`.
- **Owned results.** A function returning `std::vector<uint8_t>` returns an immutable `SerialBuffer`, and one returning `std::string` returns a `string` that must be valid UTF-8. The wrapper keeps the returned object in that export's `thread_local` storage until the export's next call on the same thread; the runtime copies the bytes before the call returns. Results larger than 65,536 bytes fail with `Native buffer result exceeds 65536 bytes` (or `Native string result ...`). A 65,536-byte result is accepted.

```cpp
uint32_t checksum(const uint8_t* data, size_t length);
std::vector<uint8_t> compress(const uint8_t* data, size_t length);
std::string toHex(const void* data, uint32_t length);
```

generates:

```ts
export declare function checksum(data: SerialBuffer | ArrayBuffer | ArrayBufferView): u32;
export declare function compress(data: SerialBuffer | ArrayBuffer | ArrayBufferView): SerialBuffer;
export declare function toHex(data: SerialBuffer | ArrayBuffer | ArrayBufferView): string;
```

Like other native failures, these errors are fatal and bypass application `catch` and `finally`. The binding manifest records a folded parameter as `{ "type": "buffer", "cType": "const uint8_t *", "lengthName": "length", "lengthCType": "size_t" }`, and an owned result as `{ "type": "buffer", "cType": "std::vector<uint8_t>" }` or `{ "type": "string", "cType": "std::string" }`.

The wrapper checks the length against the C type when it is compiled for each target, so a `size_t` length does not prevent one binding for `--target host --target esp32s3`. Exposed target-sized parameters and results still require separate bindings.

Still rejected: a byte pointer that is not immediately followed by an unsigned length (including a signed `int` length), mutable pointers such as `uint8_t *` output buffers, returned pointers, `std::string` or `std::vector` parameters, and vectors of other element types. For an output-buffer API, write an adapter that returns `std::vector<uint8_t>`. A `const char *` parameter keeps its NUL-free string meaning even when a length follows it.

Standard headers such as `<string>` and `<vector>` make Clang's JSON AST large (about 60 to 150 MiB). Discovery accepts up to 384 MiB of AST output.

## Select native code by chip or platform

The compiler supplies the same target macros to FFI bindings and [portable drivers](board-and-driver-guide.md#add-a-native-driver). Only selected driver sources receive their hardware interface through the header. An ordinary FFI library can inspect capabilities without including any platform SDK headers.

Include [SilicTS.h](../native/include/SilicTS.h) in C or C++ library code. A managed app's `silicts bind` uses the chip of the board in `silicts.json` by default and pins the target on installation. Desktop projects use `host`. Outside an app, including global installs, the default is `host`. Use explicit targets for libraries shared across builds.

```powershell
silicts bind sensor.h --source sensor.cpp --target host --target esp32s3 --target esp32c3
```

Clang checks the public header separately for every requested target. Keep declarations and exported numeric types consistent. Put platform includes and implementation details in the source file so discovery can work without each vendor's SDK. SilicTS rejects conflicting public signatures before installing bindings.

```cpp
#include <SilicTS.h>
#include "sensor.h"

#if SILICTS_HOST
#include "simulated_sensor.h"
#elif defined(SILICTS_PLATFORM_ESP_IDF) && SILICTS_HAS_I2C
#include "idf_sensor.h"
#else
#error "This sensor needs a supported I2C implementation"
#endif

int readSensor() {
    return sampleSensor();
}
```

Both private headers in this example provide `sampleSensor()`. Supply them with the library. Only the selected branch compiles. The same approach works for SDK native libraries and wrappers.

| Preprocessor symbol | Meaning |
| --- | --- |
| `SILICTS_CHIP_ESP32S3`, `SILICTS_VENDOR_ESPRESSIF`, `SILICTS_PLATFORM_ESP_IDF`, `SILICTS_ARCH_XTENSA` | Only the selected identifiers are defined. Use `defined(...)`. |
| `SILICTS_CHIP_NAME`, `SILICTS_VENDOR_NAME`, `SILICTS_PLATFORM_NAME`, `SILICTS_ARCH_NAME` | Corresponding string literals, for example `"esp32s3"` and `"esp-idf"`. |
| `SILICTS_POINTER_BITS`, `SILICTS_HOST` | Target pointer width and a 0 or 1 host flag. The simulator uses the host library. |
| `SILICTS_HAS_GPIO`, `SILICTS_HAS_SPI`, `SILICTS_HAS_I2C`, `SILICTS_HAS_I2S`, `SILICTS_HAS_UART` | 0 or 1 for each controller capability exposed by the core. |
| `SILICTS_HAS_AUDIO`, `SILICTS_HAS_STORAGE`, `SILICTS_HAS_WIFI`, `SILICTS_HAS_DISPLAY`, `SILICTS_HAS_TOUCH` | 0 or 1 for each core feature. |
| `SILICTS_TARGET_API_VERSION` | Version of this header's contract, currently 1. |

A capability flag describes core support. Check board wiring separately and declare native resource requirements. Selecting a chip for header inspection does not enable new hardware or extend a backend's linking capabilities. Rebind if you switch to a chip outside the installed set.

## Install an Arduino library

The following commands build firmware from the checkout root. For a copied app, use [the standalone commands](#install-for-one-app).

```sh
node tools/silicts.mjs add arduino TFT_eSPI
node tools/silicts.mjs build examples/tft-espi/src/main.ts --target uvm-esp32s3-reference -o out/tft-espi.uvm
node tools/silicts.mjs firmware out/tft-espi.uvm --setup
```

The installer resolves the official Arduino library index, downloads its source archive, verifies the registry SHA-256, extracts into the project cache with path and size checks, and resolves declared library dependencies. Archive extraction uses Python 3's standard library. A lockfile records the selected versions/checksums. Sources and upstream license notices are retained. No installer script from the library runs. The firmware command installs the pinned ESP toolchain if needed and creates linked firmware artifacts; it does not flash a device.

The included TFT_eSPI recipe selects version 2.5.43 and exports `init`, `setRotation`, `fillScreen`, `drawPixel`, `fillRect`, `setTextColor`, `setTextSize`, `drawString`, `width`, and `height` through `@silicts-libs/tft-espi`. The original `@uvm-libs/tft-espi` import remains an alias. Its real Arduino implementation is linked by the ESP32-S3 firmware build. It has no desktop emulation; requesting a host AOT build that imports it produces an explicit unsupported-target error.

The reference recipe configures an ST7789 panel on SPI2 with SCK12, MOSI11, CS10, DC9, reset8, and 20 MHz SPI. Native panel dimensions are 240×320; rotation 1 gives the example's 320×240 layout. `USE_FSPI_PORT` selects the correct hardware register block with Arduino 3; adapter assertions reject an invalid register configuration. This is reference wiring, not a claim about a chosen physical board. Change the recipe and rebuild for your wiring.

TFT_eSPI takes exclusive ownership of its direct display, SPI2 controller, and pins. Firmware validation rejects an LVGL display, another SPI2 resource, or another GPIO/bus resource on those pins in the same application. LVGL remains the standard retained SilicTS UI renderer; TFT_eSPI is an optional direct-drawing API.

For another Arduino library, `add arduino NAME` attempts signature discovery when it has a single self-contained public header. Arduino headers that require board definitions, overloaded class APIs, or special initialization need an explicit JSON recipe passed with `--recipe FILE`. The supplied [TFT recipe](../native/recipes/tft-espi.json) demonstrates selected signatures, target availability, source files, pin ownership, and compilation definitions. This mechanism connects many existing libraries; it does not make every Arduino API automatically compatible.

Arduino target availability and dependencies come from the recipe. `add arduino` does not accept `--target`; `arduino` is not a value for the local `bind --target` option. A local library using Arduino APIs needs the corresponding recipe/build integration, not just an `esp32s3` availability declaration.

## Platform needs

The firmware builder selects drivers and operations from the verified
application. Declare any additional platform features called from C or C++,
including calls from dependencies. The declaration can add requirements to an
enabled subsystem. The application still needs to configure its hardware.

```sh
node tools/silicts.mjs bind panel.h --target esp32s3 --platform-needs lvgl-grid,lwip-ipv6
node tools/silicts.mjs bind graph.h --target esp32s3 --platform-needs lvgl-widget-chart
node tools/silicts.mjs bind math.h --target esp32s3 --platform-needs none
```

| Need | Keeps |
| --- | --- |
| `lwip-ipv6` | lwIP IPv6 (`CONFIG_LWIP_IPV6`), with neighbour discovery and its timers |
| `wifi-softap` | Wi-Fi access point support (`CONFIG_ESP_WIFI_SOFTAP_SUPPORT`) |
| `lvgl-grid` | `LV_USE_GRID` |
| `lvgl-draw-l8` | L8 blending (`LV_DRAW_SW_SUPPORT_L8`), and AL88, which LVGL uses to recolor L8 |
| `lvgl-draw-al88` | AL88 blending |
| `lvgl-draw-i1` | I1 blending |
| `lvgl-widget-<name>` | One optional LVGL widget and its dependencies in a GUI application |
| `silicts-io` | All SilicTS GPIO, UART, bus and peripheral bridges |
| `silicts-fs` | All filesystem worker operations when storage is enabled |
| `silicts-audio` | All audio worker operations for enabled codecs, including microphone input on duplex boards |

The LVGL names are `arc`, `bar`, `button`, `buttonmatrix`, `calendar`,
`calendar-header-dropdown`, `chart`, `checkbox`, `dropdown`, `image`, `keyboard`,
`slider`, `switch`, `tabview` and `textarea`. For example, `lvgl-widget-keyboard`
keeps the button matrix and text area too.

`--platform-needs none` (an empty `platformNeeds` list) explicitly rules out
all additional requirements. Use it for libraries such as pure arithmetic.
If you omit the option, the builder keeps the optional paths an opaque
library might use. Arduino keeps IPv6, SoftAP and the full I/O and worker
interfaces. Audit existing explicit lists for calls to these interfaces
before rebuilding. Arduino recipes declare the list in a `platformNeeds`
field. The binding manifest stores the sorted list outside the binding
identities, so changing it needs a relink but no package rebuild. SDK libraries
declare it in their committed `binding.json` (the WebSocket framing library
declares none). `firmware.json` records each linked library's declaration in
`nativeLibraryNeeds` and names the libraries that keep each feature in
`networkSelection.ipv6NeededBy`, `networkSelection.softApNeededBy` and
`guiWidgets.lvglNeededBy`. The builder also records `guiWidgets.libraryOnly` for
additional controls, and `ioSelection`, `storageSelection` and `audioSelection`
when the corresponding bridges can be specialized. `verify-firmware`
recomputes these choices from the package and recorded declarations.
A declaration is a contract with the library author. The verifier cannot
discover arbitrary calls inside external C++ code.

## Generated files and reproducibility

The checkout CLI uses the [managed files](#files-and-restore) when run inside a schema v1 app. A source-only lock needs one unlocked `silicts restore` with the portable launcher to attach its engine identity. `silicts --from-source` is for comparison and leaves the app lock unchanged.

At the repository workspace root or outside a managed app, the development `bind` and `add arduino` commands retain the legacy layout below. Keep those locks separate. To switch a legacy project to the portable launcher, start in a fresh app with the original source files and repeat the binding commands there.

- `uvm.lock.json`: project dependency selections; retain this with the application.
- `.cache/libraries/`: checksum-verified upstream archives and extracted source; generated and ignored.
- `.uvm/libraries/NAME/`: binding manifest, TypeScript declarations, and C++ wrappers; generated and ignored.
- `node_modules/@silicts-libs/NAME/package.json`: editor/type resolution to the generated declaration file, with a matching `@uvm-libs/NAME` compatibility alias.

The SilicTS rename preserves `uvm.lock.json`, `.uvm/libraries/`, and native binding identities so existing generated libraries and packages remain usable. Regenerating bindings creates editor aliases for both module namespaces.

Repeat the original `add` or `bind` command to restore generated files after checkout, after moving or renaming the project directory, or after `npm install` removes extraneous generated package entries. Preserve the intended `--target` values when rebinding; omission resets local availability to `host`. Regeneration repairs absolute native header paths and recreates both editor aliases. For example, if `@silicts-libs/tft-espi` cannot be found after the SilicTS rename, rerun `node tools/silicts.mjs add arduino TFT_eSPI`; verified cached downloads are reused. A recipe pins its verified library version; `--version` on a recipe-backed install must match that recipe. Local library sources remain ordinary project source files and must be retained with the application.

The current root `tsconfig.json` includes the native-library, native-numbers, native-callback and TFT_eSPI examples and supplies their SDK mappings and global declarations. Each example also has a portable `tsconfig.json`. Use `npm run prepare` in the checkout to regenerate editor mappings after moving it. `npm run typecheck` therefore needs all imported native bindings generated first. Each `silicts build` checks its reachable source graph; `npm run build:nlib:package` regenerates the local example's binding and checks that application without requiring unrelated examples to be built.

Only imported libraries are linked. Merely installing an Arduino-only library does not prevent unrelated desktop applications from building. Native imports include a generated signature/revision identity, so an executable cannot silently substitute a different installed revision for a compiled package. After changing a header, source, or adapter, rerun `bind`, rebuild the `.uvm`, and relink the firmware or host executable. The example's `build:nlib:package` and `build:nlib` scripts do this regeneration automatically. If a new function such as `loopTest` is missing from editor types, rebuild that way and restart the TypeScript server if needed; editing generated `.d.ts` files alone leaves the wrapper and registry stale.

A `has no esp32s3 native implementation` error means the installed binding does not declare that platform. Rebind genuinely portable code with `--target esp32s3`, or both platform flags, then rebuild and relink. If source compilation fails on the target afterward, address its missing APIs, includes, definitions, or dependencies; availability metadata does not resolve those source-level requirements.

Native libraries are trusted machine code. They can allocate memory and access devices outside the VM's instruction and managed-value budgets. Select wrappers and libraries appropriate for the target; an instruction budget cannot interrupt a blocking native call. Their per-mount C++ instance is destroyed on reset, disposal, and panic, separately from platform hardware shutdown. Wrappers must release any hardware resources their libraries acquire during destruction or an explicit adapter cleanup implementation.

The TFT_eSPI adapter turns off the display, ends the library's actual SPI instance, and resets its pins during disposal. Libraries using process-global state through free functions need their own ownership adapter if that state must reset with an application; SilicTS cannot infer a cleanup operation from a C function signature.

## SDK native libraries and the simulator

### Running native libraries in the simulator

With the portable launcher, use `silicts sim` or `silicts sim --headless`. The preview builds imported host libraries under the selected project's output folder. `silicts check` only inspects binding metadata during verification. Native code runs with your account's permissions, so simulate only trusted libraries.

The following details cover the development checkout commands.

`silicts run` executes native libraries in the headless runtime and the GTK simulator the same way the firmware builder links them into firmware. When a package imports a binding of an SDK or project native library, `run` compiles the same generated `wrapper.cpp` and library sources a host AOT build compiles, with the same LLVM Clang 20 flags, and links them into one shared library for this computer: `silicts-native.dll` on Windows, `libsilicts-native.so` on Linux and `libsilicts-native.dylib` on macOS. The runtime or simulator loads it at startup through a registry file passed as `--native-registry PATH`. A package that imports no native library launches exactly as before, without that option or a native build.

```sh
node tools/silicts.mjs bind examples/native-library/library.h --name native-example --source examples/native-library/library.cpp --target host --target esp32s3
node tools/silicts.mjs build examples/native-library/src/main.ts --target desktop -o out/native-library-host.uvm
node tools/silicts.mjs run out/native-library-host.uvm --headless
```

Run these commands from the project directory: like `firmware` and `aot`, `run` and `inspect` use the native libraries of the current directory's `uvm.lock.json`, plus the SDK native libraries. Only libraries that declare the `host` target can run on the desktop; an ESP32-S3-only or Arduino library reports `has no host native implementation`. Native code runs inside the runtime or simulator process with the same trust as in firmware, and its per-mount state is disposed on reset, disposal and panic.

The shared library is cached in `.cache/native-host/<key>/` beside `silicts-native.dll` (or its platform name), its registry `native-registry.tsv` and a `build.json` summary. The key covers the platform, CPU architecture, `clang --version`, the path and content of every compiled source, wrapper and header (headers reached only through `#include` come from Clang dependency files), the include directories, definitions and registry rows. Unchanged inputs reuse the library without compiling, so later runs start quickly; a changed source or header builds a new entry. Entries are never overwritten, because Windows locks a loaded library; delete `.cache/native-host/` while no simulator runs to reclaim space. As for firmware, rerun `bind` and rebuild the package after changing a header or source; `run` then selects the matching cache entry by itself.

`inspect`, and the inspection step of `run`, pass a metadata-only registry (`.cache/native-host/metadata/<sha256>.tsv`) of every SDK and project binding signature, so a package is validated without loading native code. If the project's generated bindings are missing, for example on a fresh clone before `bind`, the SDK libraries are still listed; a package that imports a project library then reports the unsupported import together with the original error, such as the request to repeat `bind`.

The registry is UTF-8 text with LF line endings and tab-separated fields: the line `uvm-host-natives-v1`, an optional `library<TAB>ABSOLUTE_PATH` line, then at most 256 binding lines of `ID, VERSION, LIBRARY, PARAMETERS, RESULT, ABI, INVOKE_SYMBOL, DISPOSE_SYMBOL`. Parameters are comma-separated `number`, `boolean`, `string`, `buffer` or, with ABI 2, exact primitive types; the result may also be `void`. The invoke symbol is `uvm_library_<library id with - as _>_<export name>`; the dispose symbol is the generated class-state destructor, or `-` for free functions. Without a library line, hosts accept the file for inspection only and every call fails with `native library is not loaded on this host`.

### SDK native libraries

A std module in `sdk/` may ship a pre-bound native library in its own directory, such as `sdk/MODULE/native/`, holding `binding.json` (format `uvm-native-binding-v1` with `"provider": "sdk"`), `wrapper.cpp`, `index.d.ts` and the C/C++ sources. Every path in an SDK manifest is relative to its directory, uses forward slashes and stays inside that directory, so the generated files are committed with the repository and work in any checkout. SDK library names start with `silicts-`; that prefix is reserved, and project `bind` or `add` rejects it. A library id or binding id defined by both an SDK and a project library is an error.

The module registers the manifest through its `bindings.mjs`, which `sdk/catalog.mjs` collects like the other catalog keys:

```js
import { fileURLToPath } from 'node:url';

export const NATIVE_LIBRARIES = Object.freeze([fileURLToPath(new URL('./native/binding.json', import.meta.url))]);
```

An SDK library is held to a stricter contract than a project library: it may use only the C++ standard library and ESP-IDF's always-present components (for example `esp_random()`), without exceptions, RTTI, LVGL, drivers, codecs or Arduino. Firmware therefore keeps its exact component selection, C++ runtime policy and unused-symbol checks while one is linked, so using it costs only its own code; a project library instead keeps every optional LVGL control and relaxes those checks (see [firmware features](firmware-features.md)). The generated wrapper reports C++ exceptions only when the build enables them.

The WebSocket client is the worked example. [sdk/websocket/native/silicts_websocket.cpp](../sdk/websocket/native/silicts_websocket.cpp) builds each masked client frame in one pass, builds and checks the opening handshake (with its SHA-1 key proof) and decodes frame headers; masking keys and nonces come from `esp_random()` on the board or the C++ random device on a computer. [client.ts](../sdk/websocket/client.ts) calls it through the generated `./native/index` declarations, and [sdk/websocket/bindings.mjs](../sdk/websocket/bindings.mjs) registers the manifest. Work that touches every byte, or that would otherwise cost the board many TypeScript operations, belongs in such a library; connection state and protocol control flow stay in TypeScript. SDK library files carry prefixed names (`silicts_websocket.h`) so a project header of a common name cannot shadow them.

The module's TypeScript imports the generated declarations by relative path, for example `import { checksum } from './native/index';`. There is no `@silicts-libs` alias for SDK libraries, and applications use the std module's own API. Every compilation knows the SDK declarations, while firmware, host AOT executables and the simulator compile and link an SDK library only for a package that imports one of its bindings; other packages and their firmware are unchanged.

Generate or refresh an SDK binding with `bind --sdk`:

```sh
node tools/silicts.mjs bind sdk/MODULE/native/library.h --name silicts-module --source sdk/MODULE/native/library.cpp --target host --target esp32s3 --sdk
```

The header must be inside the repository's `sdk/` directory; sources and `--include` directories must be inside the header's directory, which is also an include directory, and the generated wrapper includes the header by its relative name. `bind --sdk` writes `binding.json`, `wrapper.cpp` and `index.d.ts` beside the header and changes no lockfile, `.uvm/` directory or `node_modules`. Its revision, and so each binding identity, is computed from paths relative to `sdk/` and file contents with LF line endings, so every checkout of the same sources derives the same identities. Rebind after changing the header or sources, then commit the regenerated files with them.
