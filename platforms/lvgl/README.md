# SilicTS shared LVGL renderer

This crate draws verified uVM widget snapshots using **LVGL 9.2.2**. The GTK4 simulator and ESP32 firmware adapter share the scene validation, layout, fonts, asset cache, and native widget bridge. The VM remains independent of LVGL. No application source runs in this renderer.

## Reproducible dependency setup

From the repository root:

```sh
python platforms/lvgl/setup.py
cargo test -p uvm-lvgl
```

Setup downloads the official [`v9.2.2` archive](https://github.com/lvgl/lvgl/tree/v9.2.2) to `.cache/vendor/`, verifies SHA256 `b3d33f7aad1360f588762208d0f563574392debbc28d9187bda86012909f2203`, and extracts the unmodified library and two bundled font files. Subsequent setup uses the verified archive without downloading again. Generated dependency files are not committed. Cargo builds the C library with the normal platform C compiler and the checked-in `native/lv_conf.h`; it does not download code during compilation. `UVM_LVGL_SOURCE` can select an equivalent prepared source directory.

The `external-native` feature is for ESP-IDF builds whose CMake component supplies `native/uvm_lvgl.c` and LVGL's `src/**/*.c`. Include the native configuration directory and LVGL source root, and define `LV_CONF_INCLUDE_SIMPLE` and `LV_KCONFIG_IGNORE`. The same prepared fonts must be available to the Rust build. Retain [third-party notices](THIRD_PARTY_NOTICES.md) when distributing the resulting binaries; SilicTS itself has not selected a license.

## Native widgets and host interface

The bridge maps Views to LVGL objects, Text to labels, Buttons to buttons with labels, Images to image widgets, Progress to bars/arcs with percentage labels, and Slider to horizontal sliders. Rust computes the established uVM row/column/flex layout and supplies logical rectangles. LVGL performs all application drawing, text rasterization, compositing, and image scaling. Object identities survive reactive text/value/visibility updates. A changed tree or reset rebuilds the retained objects.

```rust,ignore
let mut renderer = uvm_lvgl::Renderer::from_snapshot_with_cache_budget(&snapshot, 1024 * 1024)?;
renderer.set_pixel_format(uvm_lvgl::PixelFormat::Rgb565);
renderer.sync(&snapshot)?;
renderer.render(width, height, true,
    |id| package.load_asset(id),
    |area, pixels| display.flush(area, pixels))?;
// Forward each input phase; send returned event.command() to the runtime.
let event = renderer.pointer_down(x, y);
let event = renderer.pointer_move(x, y);
let event = renderer.pointer_up(x, y);
```

`from_snapshot_with_cache_budget` accepts the complete runtime snapshot and validates its asset metadata without loading pixels. Hosts with a separate `{"type":"asset-index","assets":[...]}` response can use `with_cache_budget` instead. A snapshot's raw `assets` array is not that response envelope; passing it to `with_cache_budget` is rejected before any image read.

`Area` coordinates are inclusive. Flush bytes are packed rows of native-endian RGB565 or opaque BGRA8888. The callback must consume or copy them synchronously; they belong to LVGL and are reused after return. A bus driver that starts asynchronous DMA must wait for completion before returning. The bridge calls `lv_display_flush_ready` afterward. The native ABI is declared in [uvm_lvgl.h](native/uvm_lvgl.h).

Rendering uses [LVGL partial mode](https://docs.lvgl.io/9.2/porting/display.html) with one draw buffer of `width × min(height, 32) × bytes-per-pixel`. At 320×240 RGB565 that is **20,480 bytes**, with no full framebuffer in this crate. The GTK presentation adapter maintains a separate full BGRA framebuffer and uses Cairo only to scale/blit those pixels. It does not use Cairo or Pango to draw application controls.

The host supplies pointer coordinates in the logical viewport. A Button activates once per press; a Slider captures the pointer until release and emits deduplicated integer percentages from 0 to 100. Slider values remain controlled by application state. The VM independently validates widget identity, visibility, and event values. Hosts cancel pointer capture on reset, disposal, and faults. The GTK host dims only the application viewport according to snapshot `displayBrightness`; controls, console output, serial devices, and reset remain responsibilities of the simulator shell.

## Memory and lifecycle

- Metadata is validated before the current model changes: at most 4096 widgets, 128 assets, and 4096 pixels per display axis.
- Image data is requested only when clipped-visible, converted once in place from RGBA to BGRA, and shared across image widgets. The LRU default is 4 MiB; the host can choose a lower nonzero budget or at most 64 MiB. An oversized visible working set fails before loading. Descriptors are detached before cache eviction, so LVGL cannot retain freed pixel pointers.
- LVGL's image pixel/header caches are disabled; there is no second persistent decoded-image cache. Tiny TTF glyph caching is also disabled. At most 64 font size/weight combinations can exist per display; reset releases them. Bundled DejaVu Sans and Montserrat Bold use approximately 866 KB of read-only font data, including a Unicode fallback for bold text. Their static flash cost is separate from runtime heap use.
- Widget slot storage is allocated for the actual node count. Reset/disposal clears objects, fonts, cached assets, and input. A flush or validation error leaves input disabled. The GTK host retains its independent panic/reset path.
- Rust serializes all LVGL calls and keeps each display on its owning thread. GTK objects remain on the GTK main thread. The flush callback must not recursively call the renderer.

The image budget is not a total heap limit. Widget/style storage, text, transient glyph rasterization, the partial draw buffer, application state, and host display buffers are additional allocations. Display sizes and cache settings must fit the selected device. Fonts and nearest-neighbor sample boundaries can differ from the archived Cairo/Pango renderer. RGB565 quantizes color compared with the desktop framebuffer. Desktop tests do not establish physical display timing or MCU performance.

## Validation

Shared Rust tests exercise actual LVGL pixels, text changes, native RGB565 partial flushes, layout/input, lazy images, and cache failures. The compiled simulator integration suite navigates all Smart Hub pages and counter/GPIO callbacks through real compiled packages. `npm run test:gui` opens, interacts with, resets, and closes nine GTK simulator scenarios; each report identifies `renderer: "lvgl-9.2.2"`.

Compiled firmware snapshot tests cover embedded, external and absent image assets. They initialize the same snapshot-based renderer entry point as the device host, verify that metadata initialization does not read pixels, render RGB565 output, and check cached image reuse and reset behavior.
