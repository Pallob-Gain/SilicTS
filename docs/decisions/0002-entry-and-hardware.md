# Application entry and target-aware resources

Status: implemented desktop milestone; native device integration remains future work.

> **Subsequent milestones:** [Decision 0003](0003-uart-and-desktop-transports.md) adds UART resources and readable callbacks under UVM3, plus a Serial inspector tab with native PTY/COM endpoints and explicitly selected TCP. [Decision 0004](0004-application-exceptions.md) adds exceptions and error logging under UVM4; [decision 0005](0005-embedded-image-assets.md) adds PNG/Image assets under UVM5. Entries without those features retain the UVM2 format described here. GPIO interrupt callbacks and general scheduling remain future work.

Applications start at an explicit TypeScript entry path. GUI components are optional imported TSX modules or a local component in a `.tsx` entry. `createDisplay` declares display requirements; `render(Component, { display })` selects the retained UI. A package may have no display or widgets.

Static hardware configuration is distinct from startup bytecode. The compiler resolves named imports and literal resource configuration without evaluating TypeScript. It emits an explicit startup function for scalar computation, logging, and GPIO operations. Resources are acquired before startup, then bindings are evaluated. Setup calls must be at entry top level; dynamic resource creation is rejected.

Chip capabilities, module/board reservations, and application wiring have separate ownership. The initial catalog contains `desktop` and a custom `uvm-esp32s3-reference` profile because the actual board/display have not been chosen. The reference assumes a WROOM-1-N8R8 module and example external wiring. It is not an identified user device.

Target selection occurs during compilation. UVM2 embeds normalized bus/GPIO/display descriptions and target identity, and the runtime validates them again. Desktop simulation uses that same artifact. The simulator fixes the compiled target and defaults to the declared display dimensions, allowing explicitly labeled size previews without changing package contents.

The binary change is explicit: bootstrap `.ts`/`.tsx` entry builds emit UVM2, while directly compiled TSX files with an exported `App` remain on the legacy UVM1 path. A local component such as the peripheral example's `PeripheralDemo` avoids that legacy pattern. Both formats use the existing scalar instruction semantics. UVM2 adds startup and bounded native log/GPIO instructions; no source evaluation or raw hardware pointers are introduced. The complete contract is [package-v2.md](../spec/package-v2.md).

The desktop inspector adds Runtime, GPIO, and Wiring tabs plus an always-visible, resizable bottom Console pane using existing snapshot fields and `gpio`/`click` commands, without changing the package or protocol. `run --gui` opens the inspector and console for a display-free application without adding application widgets. Input changes only update virtual levels; application code must execute a read through startup or a button handler. The peripheral example demonstrates an input change followed by a real bytecode handler that drives an output, updates text, and logs. No interrupt or automatic polling callback is implied.

The first implementation is intentionally limited to one display, one root component, static setup, and simulated GPIO. SPI/I2C are validated resource declarations used by displays; transfer methods, PWM/ADC APIs, interrupts, scheduling, touch, backlight, physical display drivers, and ESP32-S3 firmware integration are subsequent work. Their presence in a chip capability description does not imply runtime support.

Acceptance checks cover imported counter execution, display-free GPIO/log execution with Python unavailable, target/pin/transport rejection, default and explicit display wiring, startup budgets, reset/disposal, metadata inspection without startup, legacy packages, native GUI sizing, hardware-only inspection, and GPIO input-to-handler interaction.
