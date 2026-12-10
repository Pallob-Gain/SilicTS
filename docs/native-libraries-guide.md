# Native C and C++ libraries

SilicTS can resolve installed native library modules, compile their TypeScript calls into UVM9 imports, and link the actual C/C++ implementations into an LLVM AOT executable or firmware build. The compiler uses the same descriptor registry for every library. It has no TFT_eSPI-specific call handling.

Start with [How SilicTS binds native C and C++ code](native-binding-walkthrough.md) for the local ESP32-S3 example: source files, generated declarations/wrappers, a firmware build diagram, the `add(17, 25)` call path, and expected application output.

## Bind a local library for ESP32-S3

LLVM/Clang 20 must be available for header discovery as described in the [AOT guide](aot-guide.md). Firmware also needs the [ESP32-S3 toolchain](firmware-guide.md#build); `--setup` permits its initial installation and dependency downloads.

```sh
node tools/silicts.mjs bind examples/native-library/library.h --name native-example --source examples/native-library/library.cpp --target esp32s3
node tools/silicts.mjs build examples/native-library/main.ts --target hosyond-esp32s3-2.8cap -o out/native-library.uvm
node tools/silicts.mjs firmware out/native-library.uvm -o out/native-library-device --console usb --setup
```

The example binds five functions, including `loopTest`, and reports the sum, string byte length, Boolean result, checked byte conversion, and a native loop result of `100000`. Its TypeScript entry uses `timer.getMicroseconds()` around the loop call and an intervening log. The elapsed value varies; optimization can simplify the loop, so it is not a calibrated throughput benchmark. The deliberately unsupported `borrowedText` pointer return produces a binding diagnostic without preventing the supported exports from being generated.

For later builds, `npm run build:nlib` regenerates bindings, compiles `out/native-library.uvm` for the Hosyond board, and links the images with the USB console under `out/native-library-device/`. `npm run bind:nlib` runs only binding generation; `npm run build:nlib:package` rebinds and compiles only the package. Firmware generation does not upload to a device. See the [example README](../examples/native-library/README.md) for the separate upload command.

The firmware build adds the wrapper and original sources to a generated ESP-IDF component, cross-compiles them for ESP32-S3, and links them with the LLVM application object and trusted Rust registry. A `.uvm` package contains native import identities, not the library's C/C++ machine code. The ordinary simulator/GTK runtime cannot execute external imports it was not linked with; generating declarations or a package does not add implementations to that host.

### Native availability and application targets

`bind --target` declares supported native build platforms. It accepts only `host` and `esp32s3`, defaults to `host`, and can be repeated. `build --target` instead selects an application board profile, such as `desktop` or `uvm-esp32s3-reference`. Selecting an application profile does not change the installed library's target list.

Binding the same name again replaces its prior target list. To use this portable example on both platforms, explicitly retain both targets and make a separate host package:

```sh
node tools/silicts.mjs bind examples/native-library/library.h --name native-example --source examples/native-library/library.cpp --target host --target esp32s3
node tools/silicts.mjs build examples/native-library/main.ts --target desktop -o out/native-library-host.uvm
node tools/silicts.mjs aot out/native-library-host.uvm
```

Run the executable path printed by AOT. The linked host runs the library implementation and produces startup snapshots (binary frames; `silicts run --headless` prints them as JSON lines); it is a separate native command host, not a GTK simulation of arbitrary external libraries. The ESP32-only `bind:nlib` shortcut replaces a previous dual-target list on its next invocation.

Declaring availability does not port code, add Arduino dependencies, or make header discovery target-specific. The header must parse with the supplied Clang include paths and definitions, and the source must compile and link under each selected platform toolchain. Platform-specific APIs and ownership still require adapters or recipes.

`bind` invokes Clang's AST parser; it does not parse headers with regular expressions. It generates named TypeScript exports and checked C++ wrappers. `--class Name` binds supported public methods on one default-constructed object owned by that application's mount. Free functions require no class argument. Additional options are repeatable `--source`, `--include`, `--define`, and `--target`, plus `--language c`, `--clang PATH`, and `--abi 1|2` (default 2).

Supported automatic ABI2 signatures are `void` results, Boolean values, `float`/`double`, signed/unsigned 8/16/32/64-bit integers, and borrowed input `const char*` strings. Generated declarations use global native numeric types such as `f32`, `f64`, `i32`, and `u64`; wrappers preserve their exact bits. Integer conversions are checked for finite, integral, in-range values before the call. Strings must be valid VM strings, at most 64 KiB, and contain no embedded NUL. String pointers are only valid during the call. See [native-library ABI2](spec/native-library-abi-v2.md).

`--abi 1` retains the older binary64 `number` interface for floating-point and 8/16/32-bit integer signatures; it does not support exact 64-bit integers. Target-sized C aliases such as `long` must match the binding target, with generated width assertions checking the native build. Bind separately for targets with different widths, or use fixed-width C types for portability.

Overloads, pointers with unspecified ownership, output pointers, references, callbacks, arbitrary structures, and dynamic object factories are rejected and reported. An adapter header exposing simpler functions is the supported way to bind those APIs. The low-level ABI supports borrowed buffers and copied string/buffer results, but automatic pointer/length or ownership inference is intentionally unsupported. Native C++ exceptions become fatal native errors instead of unwinding through Rust. Native failures bypass application `catch` and `finally`, matching other fatal VM traps; explicit TypeScript throws remain catchable.

## Install an Arduino library

```sh
node tools/silicts.mjs add arduino TFT_eSPI
node tools/silicts.mjs build examples/tft-espi/main.ts --target uvm-esp32s3-reference -o out/tft-espi.uvm
node tools/silicts.mjs firmware out/tft-espi.uvm --setup
```

The installer resolves the official Arduino library index, downloads its source archive, verifies the registry SHA-256, extracts into the project cache with path and size checks, and resolves declared library dependencies. Archive extraction uses Python 3's standard library. A lockfile records the selected versions/checksums. Sources and upstream license notices are retained. No installer script from the library runs. The firmware command installs the pinned ESP toolchain if needed and creates linked firmware artifacts; it does not flash a device.

The included TFT_eSPI recipe selects version 2.5.43 and exports `init`, `setRotation`, `fillScreen`, `drawPixel`, `fillRect`, `setTextColor`, `setTextSize`, `drawString`, `width`, and `height` through `@silicts-libs/tft-espi`. The original `@uvm-libs/tft-espi` import remains an alias. Its real Arduino implementation is linked by the ESP32-S3 firmware build. It has no desktop emulation; requesting a host AOT build that imports it produces an explicit unsupported-target error.

The reference recipe configures an ST7789 panel on SPI2 with SCK12, MOSI11, CS10, DC9, reset8, and 20 MHz SPI. Native panel dimensions are 240×320; rotation 1 gives the example's 320×240 layout. `USE_FSPI_PORT` selects the correct hardware register block with Arduino 3; adapter assertions reject an invalid register configuration. This is reference wiring, not a claim about a chosen physical board. Change the recipe and rebuild for your wiring.

TFT_eSPI takes exclusive ownership of its direct display, SPI2 controller, and pins. Firmware validation rejects an LVGL display, another SPI2 resource, or another GPIO/bus resource on those pins in the same application. LVGL remains the standard retained SilicTS UI renderer; TFT_eSPI is an optional direct-drawing API.

For another Arduino library, `add arduino NAME` attempts signature discovery when it has a single self-contained public header. Arduino headers that require board definitions, overloaded class APIs, or special initialization need an explicit JSON recipe passed with `--recipe FILE`. The supplied [TFT recipe](../native/recipes/tft-espi.json) demonstrates selected signatures, target availability, source files, pin ownership, and compilation definitions. This mechanism connects many existing libraries; it does not make every Arduino API automatically compatible.

Arduino target availability and dependencies come from the recipe. `add arduino` does not accept `--target`; `arduino` is not a value for the local `bind --target` option. A local library using Arduino APIs needs the corresponding recipe/build integration, not just an `esp32s3` availability declaration.

## Generated files and reproducibility

- `uvm.lock.json`: project dependency selections; retain this with the application.
- `.cache/libraries/`: checksum-verified upstream archives and extracted source; generated and ignored.
- `.uvm/libraries/NAME/`: binding manifest, TypeScript declarations, and C++ wrappers; generated and ignored.
- `node_modules/@silicts-libs/NAME/package.json`: editor/type resolution to the generated declaration file, with a matching `@uvm-libs/NAME` compatibility alias.

The SilicTS rename preserves `uvm.lock.json`, `.uvm/libraries/`, and native binding identities so existing generated libraries and packages remain usable. Regenerating bindings creates editor aliases for both module namespaces.

Repeat the original `add` or `bind` command to restore generated files after checkout, after moving or renaming the project directory, or after `npm install` removes extraneous generated package entries. Preserve the intended `--target` values when rebinding; omission resets local availability to `host`. Regeneration repairs absolute native header paths and recreates both editor aliases. For example, if `@silicts-libs/tft-espi` cannot be found after the SilicTS rename, rerun `node tools/silicts.mjs add arduino TFT_eSPI`; verified cached downloads are reused. A recipe pins its verified library version; `--version` on a recipe-backed install must match that recipe. Local library sources remain ordinary project source files and must be retained with the application.

The current root `tsconfig.json` includes the native-library and TFT_eSPI examples and supplies their SDK mappings and global declarations. They have no separate example config. `npm run typecheck` therefore needs all imported native bindings generated first. Each `silicts build` checks its reachable source graph; `npm run build:nlib:package` regenerates the local example's binding and checks that application without requiring unrelated examples to be built.

Only imported libraries are linked. Merely installing an Arduino-only library does not prevent unrelated desktop applications from building. Native imports include a generated signature/revision identity, so an executable cannot silently substitute a different installed revision for a compiled package. After changing a header, source, or adapter, rerun `bind`, rebuild the `.uvm`, and relink the firmware or host executable. The example's `build:nlib:package` and `build:nlib` scripts do this regeneration automatically. If a new function such as `loopTest` is missing from editor types, rebuild that way and restart the TypeScript server if needed; editing generated `.d.ts` files alone leaves the wrapper and registry stale.

A `has no esp32s3 native implementation` error means the installed binding does not declare that platform. Rebind genuinely portable code with `--target esp32s3`, or both platform flags, then rebuild and relink. If source compilation fails on the target afterward, address its missing APIs, includes, definitions, or dependencies; availability metadata does not resolve those source-level requirements.

Native libraries are trusted machine code. They can allocate memory and access devices outside the VM's instruction and managed-value budgets. Select wrappers and libraries appropriate for the target; an instruction budget cannot interrupt a blocking native call. Their per-mount C++ instance is destroyed on reset, disposal, and panic, separately from platform hardware shutdown. Wrappers must release any hardware resources their libraries acquire during destruction or an explicit adapter cleanup implementation.

The TFT_eSPI adapter turns off the display, ends the library's actual SPI instance, and resets its pins during disposal. Libraries using process-global state through free functions need their own ownership adapter if that state must reset with an application; SilicTS cannot infer a cleanup operation from a C function signature.
