# 0012: Firmware, shared LVGL rendering and native libraries

Status: implemented experimental reference integration; physical board validation remains separate.

## Decision

Keep the compiler, portable runtime, renderer and device host separate. Application code continues through `.uvm` verification and LLVM IR; C/C++ is used for native library adapters and platform drivers, not as an intermediate application language.

The ESP32-S3 host links the Rust runtime and LLVM-generated application functions into ESP-IDF firmware. An interpreter build is also available. The reference target fixes flash/PSRAM assumptions and ST7789 wiring without pretending to identify a connected board. Physical GPIO and UART operations use a platform interface; UART data enters the same callback and exception paths as simulated input. Successful command output enters a bounded nonblocking transmit queue. Runtime reset, panic and disposal release library state before shutting down the hardware.

LVGL 9.2.2 paints the application in both hosts. GTK4 owns desktop controls and blits the LVGL framebuffer. The device uses RGB565 strips and waits for each DMA transfer before reusing its buffer. The shared scene layer preserves uVM layout and hit testing. Assets remain lazy and bounded; firmware external assets are packed into a separate flash partition and read individually.

Native libraries are trusted linked code. `add arduino` resolves official library archives and checksums, while `bind` uses Clang AST discovery for supported signatures. Generated TypeScript declarations, wrappers and native metadata share one descriptor. A host registers exact native names/versions/types before package validation. Unknown imports remain invalid; applications cannot supply native pointers or dynamically load symbols. AOT fingerprints include native signature identity.

The initial automatic binding subset supports primitive numeric/Boolean APIs and borrowed input strings, including selected methods on one default-constructed class instance per application mount. Unsupported overloads, references, callbacks and ambiguous pointer ownership require a simpler adapter or explicit recipe. Results cross a bounded ABI; native errors trap instead of unwinding through Rust. TFT_eSPI is the first Arduino recipe and owns its direct display exclusively, separate from an LVGL display.

## Validation and limits

Use compiler/runtime regression tests, interpreted/AOT comparisons, real C++ link-and-execute tests, LVGL pixel and strip-flush tests, and GUI smoke tests. Build actual ESP-IDF ELF and flash images for both execution modes and the Arduino recipe. Compiling firmware proves toolchain/link compatibility; it does not establish electrical wiring, PSRAM stability, display orientation, performance, or real serial timing.

Production scheduling, over-the-air deployment, signed activation/rollback, arbitrary C++ ownership inference, native callbacks into JavaScript and physical touch drivers remain future work. The native registry is a trusted build boundary, not a sandbox for arbitrary C/C++ code.
