# Native C and C++ libraries

SilicTS can resolve installed native library modules, compile their TypeScript calls into UVM9 imports, and link the actual C/C++ implementations into an LLVM AOT executable or firmware build. The compiler uses the same descriptor registry for every library. It has no TFT_eSPI-specific call handling.

## Bind and run a local library

LLVM 20 must be installed as described in the [AOT guide](aot-guide.md).

```sh
node tools/silicts.mjs bind examples/native-library/library.h --name native-example --source examples/native-library/library.cpp
node tools/silicts.mjs build examples/native-library/main.ts --target desktop -o out/native-example.uvm
node tools/silicts.mjs aot out/native-example.uvm
```

Run `out/native-example.exe` on Windows or the executable path printed by AOT on Linux/macOS. Startup calls the compiled C++ implementation and reports `Native sum: 42`, string length, a Boolean result, and a checked byte conversion. The ordinary simulator/runtime cannot execute imports it was not linked with; it rejects the package before startup. Use the linked AOT host to test these libraries on desktop.

`bind` invokes Clang's AST parser; it does not parse headers with regular expressions. It generates named TypeScript exports and checked C++ wrappers. `--class Name` binds supported public methods on one default-constructed object owned by that application's mount. Free functions require no class argument. Additional options are repeatable `--source`, `--include`, `--define`, plus `--language c` and `--clang PATH`.

Supported automatic signatures are `void` results, Boolean values, floating-point numbers, signed/unsigned 8/16/32-bit integers, and borrowed input `const char*` strings. Integers are checked for finite, integral, in-range values before conversion. Strings must be valid VM strings, at most 64 KiB, and contain no embedded NUL. String pointers are only valid during the call.

Overloads, 64-bit integers, pointers with unspecified ownership, output pointers, references, callbacks, arbitrary structures, and dynamic object factories are rejected and reported. An adapter header exposing simpler functions is the supported way to bind those APIs. The low-level ABI supports borrowed buffers and copied string/buffer results, but automatic pointer/length or ownership inference is intentionally unsupported. Native C++ exceptions become fatal native errors instead of unwinding through Rust. Native failures bypass application `catch` and `finally`, matching other fatal VM traps; explicit TypeScript throws remain catchable.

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

## Generated files and reproducibility

- `uvm.lock.json`: project dependency selections; retain this with the application.
- `.cache/libraries/`: checksum-verified upstream archives and extracted source; generated and ignored.
- `.uvm/libraries/NAME/`: binding manifest, TypeScript declarations, and C++ wrappers; generated and ignored.
- `node_modules/@silicts-libs/NAME/package.json`: editor/type resolution to the generated declaration file, with a matching `@uvm-libs/NAME` compatibility alias.

The SilicTS rename preserves `uvm.lock.json`, `.uvm/libraries/`, and native binding identities so existing generated libraries and packages remain usable. Regenerating bindings creates editor aliases for both module namespaces.

Repeat the original `add` or `bind` command to restore generated files after checkout or after `npm install` removes extraneous generated package entries. A recipe pins its verified library version; `--version` on a recipe-backed install must match that recipe. Local library sources remain ordinary project source files and must be retained with the application. Optional native-library examples are excluded from repository-wide TypeScript checking until installed; their individual builds always typecheck them.

Only imported libraries are linked. Merely installing an Arduino-only library does not prevent unrelated desktop applications from building. Native imports include a generated signature/revision identity, so an executable cannot silently substitute a different installed revision for a compiled package. For a changed adapter, rerun `bind`, rebuild the `.uvm`, and relink it.

Native libraries are trusted machine code. They can allocate memory and access devices outside the VM's instruction and managed-value budgets. Select wrappers and libraries appropriate for the target; an instruction budget cannot interrupt a blocking native call. Their per-mount C++ instance is destroyed on reset, disposal, and panic, separately from platform hardware shutdown. Wrappers must release any hardware resources their libraries acquire during destruction or an explicit adapter cleanup implementation.

The TFT_eSPI adapter turns off the display, ends the library's actual SPI instance, and resets its pins during disposal. Libraries using process-global state through free functions need their own ownership adapter if that state must reset with an application; SilicTS cannot infer a cleanup operation from a C function signature.
