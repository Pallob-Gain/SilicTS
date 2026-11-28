# Native Rust simulator host

Status: implemented Rust migration; the original egui UI described below is superseded by [the GTK4 host](0008-gtk4-desktop-host.md). The in-process VM and serial boundaries remain in use.

The simulator UI, hardware inspectors, console, and desktop serial transports now
live in a separate `uvm-simulator` Cargo crate under `platforms/desktop-rust`.
It links `uvm-runtime` directly. The compiler remains TypeScript tooling, and the
portable VM does not acquire desktop graphics or OS serial dependencies.

[eframe/egui](https://docs.rs/eframe/0.36.2/eframe/) supplies the native window and
inspector controls. The application widget tree remains a retained model painted
onto a logical display canvas; VM events update that model. Host layout and paint
never execute TypeScript expressions. Keeping display rendering in its own module
allows future embedded renderers to use the same verified package behavior.

The native host reuses the VM's current package loader and command/snapshot APIs.
There is no new binary version, duplicate interpreter, or required runtime child
process. Existing headless tooling retains the standalone runtime JSON protocol.
Startup and event panics remain recoverable through Reset with bounded diagnostics.

[serialport](https://docs.rs/serialport/4.10.1/serialport/) handles Windows COM
devices. POSIX PTYs use native descriptors, and TCP requires explicit selection.
Moving these transports to Rust removes pyserial from the normal workflow; it
does not replace the Windows virtual COM driver required to create OS endpoints.
Port workers carry bytes only, with bounded queues and explicit cleanup.

The Node run command now selects `uvm-simulator`. `UVM_SIMULATOR`/`--simulator`
permit prebuilt host selection, while `UVM_RUNTIME`/`--runtime` retain their
headless/inspection role. Existing preview sidecars preserve their schemas and
target identity checks. The previous Python implementation remains a reference
for behavior comparisons; it is no longer the default executable path.
