# SilicTS shared LVGL renderer

This crate draws verified uVM widget snapshots using **LVGL 9.2.2**. The GTK4 simulator and ESP32 firmware adapter share the scene validation, layout, fonts, asset cache, and native widget bridge. The VM remains independent of LVGL. No application source runs in this renderer.

## Reproducible dependency setup

From the repository root:

```sh
python platforms/lvgl/setup.py
cargo test -p uvm-lvgl
```

Setup downloads the official [`v9.2.2` archive](https://github.com/lvgl/lvgl/tree/v9.2.2) to `.cache/vendor/`, verifies SHA256 `b3d33f7aad1360f588762208d0f563574392debbc28d9187bda86012909f2203`, and extracts the unmodified library and two bundled font files. Subsequent setup uses the verified archive without downloading again. Generated dependency files are not committed. Cargo builds the C library with the normal platform C compiler and the checked-in `native/lv_conf.h`; it does not download code during compilation. `UVM_LVGL_SOURCE` can select an equivalent prepared source directory.

The `external-native` feature is for ESP-IDF builds whose CMake component supplies `native/uvm_lvgl.c` and LVGL's `src/**/*.c`. Include the native configuration directory and LVGL source root, and define `LV_CONF_INCLUDE_SIMPLE` and `LV_KCONFIG_IGNORE`. Exclude the original `src/libs/tiny_ttf/lv_tiny_ttf.c` and compile the staged source emitted by `python platforms/lvgl/prepare_tiny_ttf.py SOURCE OUTPUT` instead. Cargo produces the identical overlay automatically. It corrects two pinned STB GPOS table-base offsets, rejects Unicode code points beyond U+10FFFF before glyph lookup, bounds glyph advance conversions, and preserves missing-glyph fallback; the downloaded dependency stays unchanged. Retain [third-party notices](THIRD_PARTY_NOTICES.md) when distributing the resulting binaries; SilicTS itself has not selected a license.

## Native widgets and host interface

The bridge maps Views to LVGL objects, Text to labels, Buttons to buttons with labels, Images to image widgets, Progress to bars/arcs with percentage labels, and Slider to horizontal or vertical sliders. A slider taller than its width increases from bottom to top. Rust computes the established uVM row/column/flex layout and supplies logical rectangles. LVGL performs all application drawing, text rasterization, compositing, and image scaling. Object identities survive reactive text/value/visibility updates. A changed tree or reset rebuilds the retained objects.

UVM19 also maps `@silicts/widgets` controls directly to native LVGL text areas, switches, checkboxes, dropdowns, calendars, charts, arcs, scroll containers and tab views. Tab bars use a 44-pixel touch target. Text inputs can attach the native on-screen keyboard; focusing a field scrolls it above the keyboard. Reactive snapshots retain native object identity, focus and caret position. Charts and gauges normalize finite numeric ranges to native integer coordinates, including fractional ranges; gauge labels retain the original numeric values.

Scenes containing these controls use an LVGL pointer input device for hit testing, scrolling, focus, dropdown popups and keyboard presses. `InputEvent::Native` carries an owned typed scalar. After pointer updates and timer preparation, hosts drain `renderer.poll_native_event()` and deliver each event to the runtime owner as typed host input; `command()` gives the equivalent test-mode console line. Timers can produce input observations even without a new touch sample. Native callbacks never execute application code. The C queue holds at most 32 observations and 32 KiB of owned text; consecutive changes for the same control coalesce, clicks stay ordered, and excess observations are discarded. The desktop host maintains its own bounded queue while the VM worker is busy. Reset, disposal and faults cancel pending input. Legacy scenes retain their existing button/slider input semantics.

Disabled controls block native input and inherit their ancestors' disabled state. A read-only TabView prevents tab navigation while its enabled child controls remain usable. Disable and pointer cancellation stay scoped to the owning display, so one simulator window cannot cancel another display's active press.

The host owns frame scheduling and services LVGL timers on the renderer owner thread. Theme transitions remain immediate; caret blinking, inertial scrolling and other native timers advance independently of touch or application callbacks. The public `native_rect(id)` and `keyboard_rect()` helpers report actual rendered coordinates, including scrolling and viewport scaling. Lazy image visibility uses those native coordinates, so scrolling a new image into view loads it on demand.

For a display that retains its previous pixels, use the incremental interface:

- `mount_widgets(descriptors)` builds a scene from the runtime's typed `host_widgets()` views; `sync_widget_values(states)` validates and retains changed text, values, visibility and styles (re-decoding a style only when its revision changes). `update(width, height, enabled)` applies changed widget values, styles and geometry without loading image pixels or flushing the display. Unchanged widgets keep their native state and avoid redundant upserts.
- `prepare()` services LVGL timers and layout without flushing. It returns the next timer delay in milliseconds. Call it regularly even when no pointer or application event arrives, then drain native events and apply any resulting application updates.
- `present(load, flush)` loads the current visible image working set and flushes only regions invalidated by LVGL. It does not advance timers again. Existing image sources remain attached until they change or their cache entries are evicted.

The ESP32 loop combines pointer, timer and application changes before presenting. An unchanged display with no active animation produces zero flush calls and zero display SPI pixel transfers. A blinking caret or moving scroll container invalidates its affected region; a callback does not require resending the entire screen. LVGL uses one process-wide monotonic clock, while each display retains its own pending redraws. Preparing one display cannot flush another through an inactive host callback.

```rust,ignore
// Asset metadata only; pixels load lazily through `present`.
let mut renderer = uvm_lvgl::Renderer::with_asset_descriptors(assets, 1024 * 1024)?;
renderer.set_pixel_format(uvm_lvgl::PixelFormat::Rgb565);
renderer.mount_widgets(descriptors)?; // from runtime.host_widgets()
renderer.update(width, height, true)?;
// Repeat on the owner thread, including when touch is idle.
let next_timer_ms = renderer.prepare()?;
renderer.present(
    |id| package.load_asset(id),
    |area, pixels| display.flush(area, pixels))?;
// Forward each input phase; deliver returned events to the runtime typed.
let event = renderer.pointer_down(x, y);
let event = renderer.pointer_move(x, y);
let event = renderer.pointer_up(x, y);
```

Call `sync_widget_values` and `update` again after the runtime handles an event, including when its controlled values are unchanged: the application may decline a native observation, which must restore the previous checkbox or tab selection. Continue `prepare`/`present` between those updates. The destination must preserve pixels outside the supplied dirty rectangles. `render` and `render_viewport` remain full-frame compatibility helpers for callers that allocate a fresh destination, such as screenshot tests and probes.

`with_asset_descriptors` validates typed asset metadata (ID, size, pixel format, byte length, storage) without loading pixels. Firmware, the GTK simulator and the runtime-driven renderer tests (`tests/support/scene.rs`) mount the same typed views; the renderer has no JSON snapshot interface. Its own unit tests describe fixture scenes as JSON through test-only helpers.

`Area` coordinates are inclusive. Flush bytes are packed rows of native-endian RGB565 or opaque BGRA8888. The callback must consume or copy them synchronously; they belong to LVGL and are reused after return. A bus driver that starts asynchronous DMA must wait for completion before returning. The bridge calls `lv_display_flush_ready` afterward. A narrow dirty rectangle may be taller than 32 rows; its total bytes still fit the draw buffer. The native ABI is declared in [uvm_lvgl.h](native/uvm_lvgl.h).

Rendering uses [LVGL partial mode](https://docs.lvgl.io/9.2/porting/display.html) with one draw buffer of `width × min(height, 32) × bytes-per-pixel`. At 320×240 RGB565 that is **20,480 bytes**, with no full framebuffer in this crate. The GTK presentation adapter maintains a separate full BGRA framebuffer and uses Cairo only to scale/blit those pixels. It does not use Cairo or Pango to draw application controls.

The host supplies pointer coordinates in the logical viewport. A Button activates once per press; a Slider captures the pointer until release and emits deduplicated integer percentages from 0 to 100. Slider values remain controlled by application state. The VM independently validates widget identity, visibility, and event values. Hosts cancel pointer capture on reset, disposal, and faults. The GTK host dims only the application viewport according to snapshot `displayBrightness`; controls, console output, serial devices, and reset remain responsibilities of the simulator shell.

## Memory and lifecycle

- Metadata is validated before the current model changes: at most 4096 widgets, 128 assets, and 4096 pixels per display axis.
- Image data is requested only when clipped-visible, converted once in place from RGBA to BGRA, and shared across image widgets. The LRU default is 4 MiB; the host can choose a lower nonzero budget or at most 64 MiB. An oversized visible working set fails before loading. Descriptors are detached before cache eviction, so LVGL cannot retain freed pixel pointers.
- LVGL's image pixel/header caches are disabled; there is no second persistent decoded-image cache. Tiny TTF glyph bitmap caching defaults to an 8192-byte budget per face/size instance (`UVM_TTF_CACHE_BYTES=8192`); use `0` to disable it on memory-constrained targets. At most 64 size/face/fallback combinations can exist per display; reset releases them. Font sizes are bounded to 1–256 pixels. Legacy packages use DejaVu Sans and Montserrat Bold through the default `builtin-fonts` feature (approximately 866 KB). New firmware disables that feature and installs only packaged font assets, including the same defaults when requested.
- Widget slot storage is allocated for the actual node count. Reset/disposal cancels input-device animations before releasing input, then clears objects, fonts and cached assets. Native image descriptors stay detached during cache eviction, and the LVGL display is destroyed before its borrowed texture buffers. A flush or validation error leaves input disabled. The GTK host retains its independent panic/reset path.
- Rust serializes all LVGL calls and keeps each display on its owning thread. GTK objects remain on the GTK main thread. The flush callback must not recursively call the renderer.

The image budget is not a total heap limit. Widget/style storage, text, transient glyph rasterization, the partial draw buffer, application state, and host display buffers are additional allocations. Display sizes and cache settings must fit the selected device. Fonts and nearest-neighbor sample boundaries can differ from the archived Cairo/Pango renderer. RGB565 quantizes color compared with the desktop framebuffer. Desktop tests do not establish physical display timing or MCU performance.

## Packaged fonts

UVM27 snapshots carry separate font face and family tables; widget `fontFamily` references inherit through the scene. Hosts load each face using `Runtime::load_font` or `Package::load_font` and install its `ValidatedFont` owner through `unsafe Renderer::install_fonts` before the first scene sync. Trusted fixed AOT firmware may use `load_fixed_font` for the exact build-validated immutable payload, retaining length checks and mapping lifetime, plus CRC checks for external faces (embedded faces of a stripped fixed image rely on the bootloader's application SHA-256; see [fixed execution descriptor version 3](../../docs/spec/aot-abi-v5.md#fixed-execution-descriptor-version-3)); safe loaders still perform the supported-profile scan. The unsafe boundary requires the strict supported TrueType profile validation, immutable bytes, and stable addresses; a checksum alone is insufficient. The renderer has no runtime-crate dependency and retains these opaque owners until all native font descriptors are destroyed. Flash mappings are read directly and do not require a whole-font RAM copy. Images and HTTP resources retain independent tables and budgets.

A family has normal and bold face IDs. A single imported face uses the same face for both weights; no synthetic bold is applied. A distinct bold face falls back to that family's normal face. The small native LVGL font remains a final symbol fallback, including on-screen keyboard controls; ordinary keyboard letters use the focused field's font family. Replacing fonts destroys the previous native display before releasing byte owners.

`UVM_TTF_CACHE_BYTES` selects a byte budget per native face/size instance (0–65536, default 8192). Cargo reads that environment variable; external C builds pass the same preprocessor definition to the staged TinyTTF source. The cache uses byte-based LRU eviction and charges A8 pixels including stride/alignment, draw-buffer headers, cache entries and tree/list payloads. Allocator-private bookkeeping and empty-cache objects are additional small costs. With 64 font slots and at most one fallback per slot, the default gives a maximum of 1 MiB of charged retained data per display, allocated only as glyphs are used; a scene using six face/size instances can retain at most 48 KiB. Budget zero retains no glyph bitmaps. Metrics remain uncached. Oversized glyphs or cache allocation/eviction failure use transient rasterization with identical output. No whole-font copies are introduced.

The optional `profiling` feature provides `renderer.benchmark_text(iterations)` (1–100 iterations). It measures an isolated 320×240 RGB565 scene with 18 labels, three font sizes, and two weights: cold construction/sync/layout/rasterization, repeated full redraws, and changing numeric text. The discard sink excludes SPI transfer time. It uses the installed font registry and leaves the application's scene unchanged. This feature is absent from normal builds.

## Validation

Shared Rust tests exercise actual LVGL pixels, text changes, native RGB565 partial flushes, layout/input, lazy images, and cache failures. The compiled simulator integration suite navigates all Smart Hub pages and counter/GPIO callbacks through real compiled packages. `npm run test:gui` opens, interacts with, resets, and closes nine GTK simulator scenarios; each report identifies `renderer: "lvgl-9.2.2"`.

Compiled firmware snapshot tests cover embedded, external and absent image assets. They initialize the same snapshot-based renderer entry point as the device host, verify that metadata initialization does not read pixels, render RGB565 output, and check cached image reuse and reset behavior.

`cargo test -p uvm-lvgl --test incremental -- --nocapture` exercises the public incremental interface against a retained RGB565 panel buffer. It checks zero idle transfers and asset reads, partial callback redraws against full-frame pixels, rejected native observations, timer-driven caret and inertial scrolling, lazy image eviction, independent display invalidation, failed flushes and cleanup of active scrolling displays. Reported transfer-byte counts describe these host-side fixtures; they are not physical frame-rate measurements.

The native control tests exercise real pointer presses, typed input, programmatic-update suppression, disabled/read-only tabs, scrolling, calendar dates and fractional chart ranges. To exercise a compiled Widgets demo and capture its native frames without opening GTK, run:

```sh
cargo run -p uvm-lvgl --example widget_probe -- out/widgets.uvm out/widgets-probe
```

The probe uses the package display dimensions, navigates tabs, scrolls to a text input, types using the native keyboard, checks that the keyboard does not cover the field, and writes BMP captures. It reads compiled asset sidecars through the same confined provider as the desktop host.

The packaged-font tests cover inherited families, explicit overrides, immutable byte-owner lifetime and rejected metadata. To compare exact pixels across cache settings, set an absolute `UVM_FONT_PIXEL_BASELINE` path while running `cargo test -p uvm-lvgl --features profiling packaged_font_cache_pixels --lib` with `UVM_TTF_CACHE_BYTES=0`; then unset it, set `UVM_FONT_PIXEL_VERIFY` to the same path, and rerun with 8192 and 64-byte budgets. The 42 scenes include 8–256 pixel text, two faces, missing glyphs and repeated warm redraws. The 64-byte budget forces uncached oversized-glyph fallback.
