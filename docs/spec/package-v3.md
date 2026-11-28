# UART resources and readable callbacks: package v3

Status: experimental uVM desktop contract. This extends [package v2](package-v2.md) with bounded UART receive/transmit buffers and readable callbacks. The desktop host connects a logical UART to a native Linux/POSIX PTY or an existing Windows COM pair; TCP requires explicit selection. The `.uvm` file remains uVM bytecode, not ESP32 firmware; physical UART drivers on ESP32 are not implemented.

[Package v7](package-v7.md) adds `serial.onData(buffer => { ... })` and immutable byte buffers while retaining this format unchanged for applications without the new API. Legacy `onReadable`/`read()` FIFO semantics remain supported.

[Package v4](package-v4.md) extends this payload for application exceptions and error logs; [package v5](package-v5.md) adds embedded images and [package v6](package-v6.md) adds retained visibility/Progress bindings. UART applications without those later features retain the exact v3 encoding. The current host's aligned log levels, panic snapshots, and read-only asset transfer apply across all supported package versions; older packages expose empty asset arrays. Hiding a v6 page does not disable its UART callbacks or release its resources.

## Header and payload

The 16-byte header retains the length, CRC-32/ISO-HDLC, little-endian encoding, and 1 MiB total package limit from [v1](package-v1.md). A v3 header uses ASCII `UVM3`, format version `3`, and native ABI `3`; all three must agree. The runtime also accepts UVM1 and UVM2 under their existing encodings.

The payload begins with the complete v2 payload, through the optional display record. Append a u16 UART count, followed by that many records. The count is 0..3. When no features requiring later formats are present, the compiler emits UVM3 when UART resources are declared and UVM2 for entries without UARTs. No trailing bytes are accepted.

Each UART record occupies 14 bytes, in this order:

| Field | Encoding and validation |
| --- | --- |
| Port | u8 controller number: 0, 1, or 2 |
| TX pin | u16 required physical GPIO number |
| RX pin | u16 required physical GPIO number |
| Baud rate | u32: 1..5,000,000 |
| Data bits | u8: 5..8 |
| Parity | u8: 0 = none, 1 = odd, 2 = even |
| Stop bits | u8: 1 or 2 |
| Readable callback | u16 valid function index, or 65535 for no callback |

UART resource IDs are zero-based record positions. They are distinct from controller numbers: resource 0 may represent UART2. Duplicate controller declarations are invalid. Both pins must be available in the selected target, support their declared role, and be distinct. The v2 pin ownership rules extend to UART pins: they may not overlap GPIO resources, another UART, bus signals, or display control pins. There is no optional-pin sentinel for TX or RX.

The current `desktop` and `uvm-esp32s3-reference` profiles expose UART0..2. Framing and baud are declarations applied to an attached COM endpoint where supported. The desktop simulation does not reproduce UART electrical behavior, baud timing, parity errors, or FIFO timing. OS COM names, PTY paths, and optional TCP addresses are host settings and are never encoded in the package.

## Instructions

Instruction width and register semantics remain unchanged. V3 adds:

| Opcode | Name | Operands and behavior |
| --- | --- | --- |
| 21 | SERIAL_READ | Set r[a] to the next byte from UART resource b as a number 0..255, or null if its RX queue is empty. c must be 0. |
| 22 | SERIAL_WRITE | Append r[a] to UART resource b's command TX buffer. Accept an integer byte 0..255 or a string encoded as UTF-8. c must be 0. |

The verifier checks operand shapes, register bounds, resource references, unused operands, and binding purity on all instructions, including unreachable ones. Definite register initialization is checked on reachable paths. Both opcodes are invalid in UVM1/UVM2 and forbidden in reactive bindings. They may execute in startup, click handlers, and readable callbacks. Reads consume queued bytes and never block. Writes reject booleans, null, non-finite numbers, fractions, and numbers outside 0..255. An empty string is a valid zero-byte write.

Each UART has at most 4,096 pending RX bytes. All UART TX buffers together may contain at most 65,536 bytes per runtime command. Produced-string and instruction limits also apply. TX overflow or invalid runtime write types cause an execution fault. Serial bytes are separate from bounded `console.log` entries and are not printed directly on protocol stdout.

## Source API

Import `uart` from `@uvm/hardware`. `uart.open` is a static, entry-level `const` declaration with `port: 'UART0' | 'UART1' | 'UART2'`, required `pins: { tx, rx }`, and optional `baudRate`, `dataBits`, `parity`, and `stopBits`. Defaults are 115200, 8, `'none'`, and 1.

A UART handle provides:

| Method | Meaning |
| --- | --- |
| `read(): number \| null` | Consume one queued byte, or return null immediately |
| `write(value: number \| string)` | Write one byte or UTF-8 text; does not append a newline |
| `onReadable(() => { ... })` | Register one synchronous, zero-argument callback at entry top level |

The callback registration is a direct top-level call with a synchronous, parameterless, nongeneric arrow, compiled to a function-table reference. It is not dynamic registration or general closure support. A UART may have at most one registration, including through handle aliases. Callbacks can refer to entry resource handles, state cells, and supported static constants; mutable or dynamically initialized startup locals cannot be captured. Use `state(...).value` for persistent application values. The callback should drain bytes with `read()` until null when it wants all pending input; callback delivery is once per accepted incoming chunk, not once per character or line. A callback that leaves bytes queued is not automatically invoked again just because those bytes remain.

This is an explicit new event source. GPIO input injection still does not trigger a handler, and timers, GPIO interrupt callbacks, and a general asynchronous scheduler remain unimplemented.

## Runtime protocol and callback execution

New command:

```text
serial PORT HEX
```

`PORT` is the numeric controller number (0..2), not a resource ID. `HEX` encodes 1..256 bytes with two hexadecimal digits per byte; for example, `serial 1 48690d0a` injects `Hi` followed by CR/LF into UART1.

For a valid mounted application, the runtime:

1. Validates the complete command, target UART, and available queue capacity before changing RX state.
2. Appends all bytes to that UART's queue.
3. Executes its readable callback once if registered; the callback's return value is ignored.
4. Flushes any state-dependent bindings after the callback completes.
5. Returns one snapshot with current RX counts, emitted TX bytes, logs, and widget/state updates.

The callback and binding flush share one per-command instruction budget. Malformed hex, oversized chunks, undeclared ports, or RX overflow reject the injection atomically without enqueuing bytes or faulting an otherwise healthy application. A disposed or faulted application cannot receive data until reset. If callback execution faults, the current host returns a panic snapshot, releases active resources, retains bounded diagnostic logs, and discards the command's unsent TX. V4 callbacks may recover from explicit throws with catch; runtime traps remain fatal.

Serial data is a byte stream. Host reads can split or combine writes, and one accepted chunk is not guaranteed to correspond to one terminal keystroke, text character, source write, or line. UTF-8 decoding and application framing are separate concerns; `read()` itself returns bytes.

## JSON metadata and snapshots

For a package with UART resources, immutable `application` metadata adds `uarts`:

```json
{
	"uarts": [
		{
			"port": 1,
			"pins": { "tx": 17, "rx": 18 },
			"baudRate": 115200,
			"dataBits": 8,
			"parity": "none",
			"stopBits": 1,
			"onReadable": 2
		}
	]
}
```

`onReadable` is a function index or null. This is a metadata fragment; existing target, bus, GPIO, and display fields remain unchanged. `application.uarts` is omitted when no UARTs are declared, preserving UVM2 metadata shape. UVM1 still has `application: null`. Read-only `--inspect` includes UART descriptors without executing callbacks or startup.

Every successful snapshot adds these top-level fields, including for older formats:

```json
{
	"serial": [{ "id": 0, "port": 1, "rxPending": 0 }],
	"serialTx": [{ "port": 1, "data": "48690d0a" }]
}
```

`serial` lists active UART resources and pending receive-byte counts. `serialTx` contains at most one nonempty record per port, coalescing that command's writes in byte order for each port. `data` is lowercase hexadecimal. No ordering between different ports is implied by that coalescing. Packages without active UARTs report empty arrays.

TX describes only the current command. Snapshot and GPIO-only commands do not replay previous output. Reset clears RX/TX state, reruns startup, and reports any new startup TX. Dispose and execution faults release UART queues and discard pending TX alongside other application resources. After disposal `serial` and `serialTx` are empty, while immutable application metadata remains available for reset.

## Desktop transport boundary

The native Rust host owns PTY descriptors, COM handles, or explicitly requested sockets and delivers received bytes through `serial PORT HEX`. It forwards successful `serialTx` output to the selected endpoint. It never evaluates application source or implements the readable callback outside the VM. Transport queues and lifecycle cleanup are host responsibilities in addition to the VM limits above.

The default native transport creates a PTY on POSIX or requests COM pair selection on Windows. A COM attachment opens the simulator side of an existing pair; creating that pair requires a compatible provider. TCP is available only by explicit selection and never creates a COM device. These host settings do not change this binary/protocol contract. The [serial guide](../serial-guide.md) describes the API, PuTTY connections, and these boundaries. Neither endpoint changes the compiled target or makes `.uvm` executable as native chip firmware.
