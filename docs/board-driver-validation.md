# Board and driver migration: device validation

Measured on December 3, 2026 with a Hosyond ES3C28P ESP32-S3, ILI9341 display and FT6336G touch controller connected through COM46. This records the migration to JSON board references and build-selected native driver packages. See the [creation guide](board-and-driver-guide.md) for normal use.

## Native display transfer comparison

The baseline was commit `9a1f2fecf7e6ed5004f0357e423822b26438b57e`. It was built from an isolated source snapshot with the same profiling-only display diagnostic added to both versions. CPU frequency was 240 MHz, panel SPI frequency 20 MHz, logical viewport 320 × 240, and rotation 90 degrees. Both used the same native ILI9341 implementation and transfer completion path.

Each sample transfers 100 RGB565 strips of 320 × 16 pixels: 512,000 pixels in total. Allocation happens before timing; timing includes completed native panel transfers. One warm-up sample is discarded, followed by nine measured samples.

| Build | Median time | Median pixel throughput |
| --- | ---: | ---: |
| Baseline | 500,462 µs | 1,023,055 pixels/s |
| JSON board and selected built-in driver | 499,800 µs | 1,024,410 pixels/s |
| External board ID and installed driver package | 499,819 µs | 1,024,371 pixels/s |

No transfer slowdown was observed. The approximately 0.13% difference is too small to claim a meaningful speed improvement. This measures the native transfer path, not full application frame rate, physical touch-to-photon latency, or every possible third-party controller.

Raw elapsed times in microseconds:

```text
baseline: 500457, 500465, 500462, 500465, 500462, 500465, 500461, 500465, 500462
built-in: 499800, 499798, 499802, 499798, 499802, 499798, 499802, 499798, 499802
external: 499819, 499818, 499822, 499818, 499822, 499818, 499822, 499818, 499822
```

Package discovery, JSON parsing, input hashing and native dependency selection happen on the build host. The generated adapter calls the selected native factory, and pixel transfer/DMA handling retains the existing native implementation. In this initial migration measurement, binary policy validation happened at package load, outside drawing and peripheral operation loops. The fixed AOT optimization below moves that static validation to the build host. The policy is excluded from recurring runtime/UI snapshots.

## Extensibility and artifact checks

A copy of the Hosyond JSON was given a new ID, `migration-hosyond`, and pointed at a separately installed `migration-panel` package containing the same ILI9341 native source. Neither ID was added to compiler or runtime code.

The application was compiled, then its board JSON was moved away before firmware construction. Firmware construction succeeded using the frozen package configuration. Both the original driver directory and installed driver directory were then moved away. Artifact verification and upload still succeeded using the firmware manifest's frozen driver snapshots. The external-package benchmark above ran on that uploaded firmware.

The final non-profiling widgets firmware was restored on COM46. Nine logical tab changes and two button actions through the console input path produced the expected state transitions, followed by reset. These checks exercise the physical firmware and renderer but do not measure finger input latency. The `profile` command confirmed that function timing was disabled.

The GTK4/LVGL simulator smoke test passed at 320 × 240, including GTK signals and reset. On this Windows machine, `C:\gtk\bin` needed to precede unrelated bundled DLL directories in the process's `PATH`.

## Binary size and unused features

| Normal widgets artifact | Baseline | Migrated | Change |
| --- | ---: | ---: | ---: |
| Firmware application image | 2,107,472 bytes | 2,125,904 bytes | +18,432 bytes (+0.87%) |
| `.uvm` package | 9,956 bytes | 10,462 bytes | +506 bytes |

These sizes exclude profiling instrumentation. The initial migration added binary policy data and general validation while retaining older package support. The following fixed AOT optimization removes the general validator from the MCU image.

A separate headless `examples/primitives/main.ts` firmware was built for the same display-equipped board and verified without flashing. Its application image was 911,776 bytes. Artifact and symbol checks confirmed GUI/LVGL, display/touch drivers, networking, filesystem, threading, and optional peripheral drivers were omitted. Board defaults alone do not enable their subsystems. Shared platform GPIO support remains linked.

## Software validation

`npm test` completed type-checking, workspace build/Rust tests, and 762 JavaScript tests including the LLVM O0/O2 comparisons without skipped cases. That run reported 757 passes and five outdated expectations about package headers, appended sections, or driver-limit diagnostics. Those expectations were corrected; rerunning all affected files passed 51/51 cases plus 9/9 system cases. The final board/driver package suites passed 22/22, including hash round trips, source changes, and source-independent verification. The complete long-running suite was not repeated after these focused corrections.

Separate firmware artifact checks passed for the final widgets build, the external board/driver build, and the headless build. The simulator smoke test and physical-device checks above provide additional coverage; they do not establish performance for untested hardware or drivers.

## Fixed AOT: validate static hardware during the build

The follow-up optimization uses the same packages, clocks, selected drivers and non-profiling build settings. The compiler and firmware builder still reject invalid configuration; the Rust AOT tool fully validates one package snapshot before generating native code. Its generated fixed loader checks the embedded bytes against the build's length and whole-file CRC32, retains bounded decoding and live operation checks, and omits repeated general hardware validation. Safe loaders, the simulator and explicit VM firmware retain full validation. See the [firmware guide](firmware-guide.md#fixed-aot-configuration-validation) for the trust boundary.

| Application image | Before optimization | Fixed AOT | Reduction |
| --- | ---: | ---: | ---: |
| Widgets | 2,125,904 bytes | 2,102,096 bytes | 23,808 bytes (1.12%) |
| Headless primitives | 911,776 bytes | 887,648 bytes | 24,128 bytes (2.65%) |

The widgets image is also 5,376 bytes smaller than the pre-migration baseline. Its `.uvm` remains 10,462 bytes; the savings come from linked code and diagnostics, not removing application data.

ELF inspection and artifact verification confirmed that both fixed AOT images omit `Hardware::validate`, board/driver policy validators, and static peripheral/storage configuration validators. The previous `Hardware::validate` function alone occupied 8,352 bytes. Decoder code and the dynamic RMT argument checker remain present. A separately built `--mode vm` headless image retained general hardware validation. The headless AOT image still omits GUI/display/touch, networking, filesystem, application threads and optional peripheral drivers; it was not flashed.

The normal optimized widgets image was uploaded to COM46. Nine logical tab changes, two button callbacks and reset passed on the physical firmware, and function timing was confirmed disabled. This checks application behavior through the console input path; it does not measure physical finger latency.

A separate profiling build repeated the same 100-strip native transfer test with one warm-up and nine samples. Its median was **499,813 µs**, compared with **499,800 µs** before this optimization: a 0.0026% difference, with no meaningful transfer regression observed. Samples were `499808, 499813, 499813, 499813, 499813, 499813, 499813, 499813, 499813` µs. Normal firmware was restored afterward and the same control/reset checks passed again. Profiling images are not used in the size table.

Focused validation passed five runtime fixed-loader regressions, four AOT registration regressions, eleven existing lowering tests and seventeen firmware-plan/symbol/configuration checks. These cover identity mismatches, host rejection of invalid hardware, unchanged LLVM output, legacy compatibility, retained decoder/bytecode checks and lazy asset reads.

## Repeat the transfer measurement

Build and explicitly upload a profiling firmware:

```powershell
node tools/silicts.mjs build examples/widgets/main.ts --target hosyond-esp32s3-2.8cap --assets external -o out/widgets.uvm
node tools/silicts.mjs firmware out/widgets.uvm --console usb --profile -o out/widgets-device
node tools/upload-firmware.mjs --directory out/widgets-device --port COM46
python tools/benchmark-display.py --port COM46 --samples 9 --iterations 100 --output out/display-benchmark.json
```

Use a Python environment with `pyserial`; the firmware toolchain environment includes it. The diagnostic temporarily draws test strips, then resets the application. It records individual samples and a final snapshot in the specified JSON output. Compare the same clocks, dimensions, driver code and compiler settings.

After measuring, build and upload again without `--profile` to restore normal firmware. The `display-benchmark` command is compiled out of that build. Separate native Cargo target directories can be selected with `UVM_FIRMWARE_CARGO_TARGET_DIR` when comparing isolated source checkouts that share a toolchain cache.
