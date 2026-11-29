# Renderer boundary

The default renderer is [the shared LVGL implementation](../platforms/lvgl/README.md), used by [uvm-simulator](../platforms/desktop-rust/README.md). It consumes verified widget records and updates real LVGL objects, labels, buttons, images, bars, and arcs. The GTK4 DrawingArea presents their completed pixels using Cairo. GTK widgets supply the simulator controls and inspectors. Application expressions, state changes, visibility bindings, progress values, and handlers execute in the portable VM.

## Widget model

- `View` owns ordered children; non-root Views can bind Boolean visibility.
- `Text` displays confirmed text; `Button` forwards clicks using stable widget IDs.
- `Image` references immutable packaged RGBA8 pixels with contain/cover/stretch fit.
- `Progress` displays a finite 0..100 value as a bar or ring.
- IDs remain stable across reactive updates and page navigation. Dynamic trees and application-driven style changes are unsupported.
- Dimensions and font sizes use logical display pixels. The host defaults to native 1× pixels, accounting for the device scale reported by GTK/GDK, with a frame outside the framebuffer. Optional 2×, 4×, and Fit views use the same transform for pixels and pointer input; oversized native/enlarged previews scroll.

## Lifecycle and updates

The Node CLI verifies package metadata through a one-shot runtime inspection before selecting GUI or headless execution. The graphical executable then loads the package into its linked VM; it does not retain a runtime child process. The standalone runtime protocol remains available to headless tools.

A configured package supplies a fixed target/chip/revision identity and optional display. Explicit preview dimensions do not change its target or wiring. Identity-bound saved previews retain their prior format. Display-free applications can open the hardware inspector without adding widgets; UART applications open the host by default to keep endpoints available.

The session passes VM snapshots to the renderer after commands. The renderer validates the widget model before replacing its view, keeps bounded immutable image buffers for assets, and paints the current text/visibility/progress values. It never evaluates source expressions. Invalid host rendering data is a host error; Reset remains available and serial resources close.

[UVM6](../docs/spec/package-v6.md) keeps hidden pages in the widget table. Hidden descendants take no layout space and receive no pointer input. The VM independently rejects their click commands. Revealing a page preserves state, subscriptions, IDs, and assets without rerunning startup.

[UVM5](../docs/spec/package-v5.md) embeds image pixels; [UVM8](../docs/spec/package-v8.md) can reference adjacent compiled files. The file loader retains metadata and embedded offsets, and the renderer requests only clipped-visible images. Image buffers are shared by asset ID and kept in a bounded least-recently-used cache (4 MiB by default, configurable with `--asset-cache-mib`). Unused images are evicted as needed; an oversized visible working set is a host error. LVGL image widgets apply nearest-neighbor filtering and fit without separate per-size asset copies. The renderer never loads source PNG paths. Reset, panic, disposal, and closure release cached images; subsequent use reads validated resources again.

The Console keeps bounded log history and uses severity metadata to color error records. An uncaught throw or fatal VM trap produces a panic snapshot, releases active application resources, disables input, and leaves Console/Reset usable. An unconditional startup failure can recur on reset. Closing the window releases the in-process session and joins serial workers.

## Layout and styling

The supported layout subset is ordered row/column packing with numeric flex, padding, gap, alignment, explicit sizes, and natural content sizes. Explicit child sizes remain explicit; changing logical display dimensions does not automatically redesign a fixed-size application. Resizing the simulator window preserves native/enlarged pixel scale; only the explicit Fit mode changes zoom with the available space. Application dimensions remain unchanged.

Views and Buttons support static rounded corners, borders, colors, and padding. Text and Buttons support alignment and inherited font settings. Rounded backgrounds do not imply arbitrary curved child clipping. Text is rasterized by LVGL Tiny TTF with bundled DejaVu Sans and Montserrat Bold fonts. The desktop and firmware use the same font data; metrics can differ from the archived Cairo/Pango and Tk renderers.

Progress values update the painted ring/bar without introducing a timer. Images use packaged dimensions when sizing is omitted and preserve aspect ratio for contain/cover. Styles, image sources, progress variants, and widget structure remain static. There is no general CSS engine, shadows, gradients, animation, or responsive breakpoint system.

## Hardware and serial host boundary

GPIO input square clicks issue the VM's existing `gpio PIN 0|1` command. The host displays only acknowledged levels. Outputs are read-only, and faulted/disposed levels are unavailable. GPIO injection alone does not execute callbacks; compiled application handlers can read those values and drive outputs.

The Rust serial workers own COM handles, PTY descriptors, or explicitly selected TCP sockets. They forward bounded chunks through `serial PORT HEX`. [UVM7](../docs/spec/package-v7.md) constructs the immutable `onData` buffer inside the VM; legacy `onReadable` uses its FIFO. Serial TX and console diagnostics remain separate. Endpoint replacement, reset, fault, disposal, and window closure release host queues and workers.

Wiring is read-only. SPI/I2C transfer emulation, ADC, PWM, timers, and GPIO interrupts remain future work. Desktop framebuffer estimates are not MCU memory measurements. The shared LVGL backend offers partial RGB565 flushes for the firmware host; the portable VM remains independent of widget handles and OS devices.

The previous [Python/Tk implementation](../platforms/desktop/README.md) remains an archived behavior reference, not the default host.
