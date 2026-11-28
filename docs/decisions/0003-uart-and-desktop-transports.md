# UART bytecode and desktop transports

Status: implemented desktop milestone; physical MCU UART drivers remain future work.

The preferred receive API is now `onData(buffer => { ... })` under [UVM7](../spec/package-v7.md). It delivers an immutable byte chunk directly; the original `onReadable`/`read()` API below remains supported for compatibility.

> **Subsequent exception milestone:** [Decision 0004](0004-application-exceptions.md) adds restricted throw/catch, Error values, and `console.error` under UVM4. Applications without those features retain the encodings described below. Execution failures now preserve bounded panic diagnostics in a snapshot; serial resources and unsent TX are still released.

Applications declare UART resources with `uart.open` and register an optional readable callback at entry top level. The compiler validates the controller, pin ownership, and framing, then emits UVM3 with a callback function reference and SERIAL_READ/SERIAL_WRITE instructions. UVM2 remains the output for entries without UARTs; UVM1 remains supported for legacy direct TSX builds. The precise contract is [package v3](../spec/package-v3.md).

The portable runtime owns bounded RX queues, byte/UTF-8 writes, callback execution, and reactive state updates. A successful incoming chunk invokes the registered callback once and flushes bindings afterward under one instruction budget. This introduces a specific event source without introducing general closures, timers, GPIO interrupts, or a general asynchronous scheduler. Execution faults discard unsent command output and release application resources.

The desktop host owns PTY descriptors, COM handles, and explicitly requested sockets. It forwards incoming bytes to the runtime and sends successful command TX to the attached endpoint; it never evaluates TypeScript or implements application callbacks. OS device names and optional TCP addresses are local host settings, separate from compiled target/UART/pin metadata. `console.log` remains diagnostic output in the Console pane rather than a UART write.

The default `auto` selection uses native serial devices. Linux/POSIX creates a raw PTY and displays its slave path for an external serial monitor. Windows waits for the user to select an existing virtual COM pair; it never chooses a physical device or falls back to TCP. Setup-pending startup output is bounded and retained until connection. A display-free UART package opens the host GUI by default to keep these endpoints available; explicit `--headless` retains startup snapshot-and-exit behavior. Display-free applications without UARTs retain their earlier default behavior.

The native Rust host uses the serialport crate for Windows COM attachment; the earlier pyserial backend is archived. `COM11:COM12` opens COM11 and identifies COM12 as the monitor endpoint. The pair must already exist and be connected by its provider; mapping names cannot establish a connection. Read-only discovery offers known com0com pairs without opening them. Driver installation and pair creation remain explicit machine setup tasks. TCP is supported only by an explicit `tcp:PORT` selection, including portable GUI smoke tests. It does not create an OS serial device.

The [serial guide](../serial-guide.md) provides the source API and PuTTY setup. Native ESP32 firmware, physical UART drivers, electrical/timing fidelity, and device deployment remain separate milestones. `.uvm` packages are VM programs, not native chip firmware.
