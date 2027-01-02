# GTK4 desktop simulator

Status: implemented desktop host, replacing the egui UI in [decision 0006](0006-rust-desktop-host.md).

This decision records the original GTK4 host. Its Cairo/Pango application renderer
has since been replaced by [shared LVGL rendering](../widgets-guide.md#native-implementation-and-ownership). The current
preview defaults to framed native 1× pixels, with explicit 2×, 4×, and Fit modes;
automatic fitting described below now applies only to Fit. See the
[current display behavior](../../platforms/desktop-rust/README.md#window-and-display).

The Rust `uvm-simulator` executable uses GTK4 through gtk-rs. GTK widgets provide
the toolbar, inspectors, GPIO controls, serial configuration, and console. A
DrawingArea paints the application display using Cairo and Pango. Its retained
widget model owns logical layout, image fitting, visibility, and hit testing;
pointer and keyboard actions dispatch stable widget IDs to the portable VM.

The application canvas uses compiled logical dimensions and scales to fit its
available area. GTK theme padding and control sizes do not determine application
layout. Pango provides host font shaping and measurement; the simulator still
does not promise pixel-identical LVGL output or hardware performance measurements.

Windows launches default to GTK's Cairo compositor, avoiding a GPU backend stall
observed during real-window capture on the development machine. Explicit
`GSK_RENDERER` selections are preserved. Other platforms retain GTK's default.

The VM, package formats, compiler, saved preview format, and native serial
transports keep their existing contracts. GTK runs on the main thread. Serial
workers move bounded byte queues, which the host drains on the GTK event loop.
Reset, panic, disposal, and closure release application images and serial handles.
The simulator continues to execute compiled bytecode in process.

Images load on demand into a bounded LRU cache of Cairo image surfaces, shared by
asset ID. Loaded RGBA pixels are converted in place to Cairo's native premultiplied
ARGB32 representation. The cache accounts for four bytes per pixel; it excludes
the application framebuffer, fonts, GTK/compositor allocations, and other host
state. Differently sized Image instances reuse the same cached source surface.
Missing assets and visible working sets that exceed the budget remain host errors.

The desktop crate requires GTK 4.8 or newer plus compatible native libraries and
pkg-config at build time. Windows MSVC builds require MSVC-compatible GTK libraries
and GTK DLLs available at launch; MinGW libraries must use a matching Rust toolchain.
The portable runtime remains independent of GTK and the headless CLI retains its
existing operation. See [build instructions](../../platforms/desktop-rust/README.md).

Renderer and compiled application tests draw to offscreen Cairo surfaces without
opening windows. GUI smoke tests exercise GTK host lifecycle and VM interaction,
then close windows and workers. Windows COM monitor testing still requires an
existing virtual COM pair; changing the toolkit does not create a serial driver.
