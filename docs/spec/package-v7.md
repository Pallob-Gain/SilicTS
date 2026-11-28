# Serial data events and immutable buffers: package v7

Status: experimental uVM desktop contract. This extends [package v6](package-v6.md) with `serial.onData(buffer => { ... })`. The compiler emits bytecode; the Rust VM supplies the callback's buffer and executes its instructions. The desktop host continues to transport raw bytes through the existing `serial PORT HEX` command.

Packages without `onData` keep their previous version and encoding. UVM1 through UVM7 remain supported. This is an application package format, not native MCU firmware or a general JavaScript engine.

[Package v8](package-v8.md) adds external image storage and inherits these callback tables and instructions unchanged. [Package v9](package-v9.md) adds ordinary function calls; callbacks can pass their buffers to helpers while preserving event lifetime. Applications without newer features retain this encoding.

## Binary encoding

The 16-byte header uses magic `UVM7`, format version 7, minimum runtime version 7, payload length, and CRC32 as in earlier versions. The payload retains every UVM6 table in its existing order, followed by:

| Field | Encoding |
| --- | --- |
| Data callback count | `u16`, at most 3 |
| UART resource index | `u16`, repeated once per data callback |
| Callback function index | `u16`, paired with that UART resource |

UART resource indices refer to the UART table, not controller numbers. Each UART can have at most one callback registration: either its legacy `onReadable` reference or an entry in this new table. Duplicate resource mappings, invalid resource/function references, and mixed callback modes are invalid packages. An `onData` callback function cannot also serve as startup, a UI event, a reactive binding, or a legacy readable callback.

UVM7 retains the 8 MiB package limit, 1 MiB executable/application prefix limit before image assets, existing image limits, and all function/register/instruction limits. It introduces no buffer literals or constant-table tags. Empty inherited asset and property tables remain present when unused.

## Instructions and buffer values

All four new instructions require UVM7; operand/register checks apply even to unreachable instructions. Registers must be definitely initialized on every reachable path.

| Opcode | Name | Meaning |
| --- | --- | --- |
| 29 | SERIAL_DATA | Write the current data-event buffer to `r[a]`; `b` and `c` must be zero. Legal only in a function registered as an `onData` callback. |
| 30 | BUFFER_LENGTH | Write the byte length of buffer `r[b]` to `r[a]`; `c` must be zero. |
| 31 | BUFFER_GET | Write byte `r[b][r[c]]` as a number to `r[a]`. The index must be finite, integral, and within the buffer. |
| 32 | BUFFER_TEXT | Decode buffer `r[b]` into string `r[a]`; `c=0` selects UTF-8 with replacement, `c=1` selects lowercase hexadecimal. |

The compiler emits SERIAL_DATA as the callback prologue to initialize its source parameter. It is not a polling read. The VM maintains an event-scoped buffer only while executing the callback and clears that context before flushing reactive bindings. SERIAL_DATA is forbidden in bindings and all unrelated functions. BUFFER_LENGTH/GET/TEXT have no side effects but require a buffer value at execution.

Buffers contain 1..256 immutable bytes. Moves and local aliases share the same immutable value; equality compares identity. Buffer register references participate in the bounded live-storage accounting. They cannot be stored in application state cells, created with a constructor, mutated, concatenated as byte arrays, or retained through a general closure. Buffer values can be logged or explicitly thrown/caught under the existing exception rules. Logging formats them as `<Buffer 00 ff ...>`; it does not decode arbitrary binary bytes into protocol stdout.

SERIAL_WRITE (opcode 22) additionally accepts a buffer in UVM7 and appends its exact bytes. Existing string and integer-byte writes remain valid. The aggregate 65,536-byte command TX limit still applies. Index failures, wrong operand types, and resource limits are fatal traps rather than catchable application exceptions. An out-of-range byte index does not produce JavaScript `undefined`.

UTF-8 conversion replaces malformed/incomplete sequences with U+FFFD. It is not a streaming decoder: serial chunks may divide a multi-byte character. Hex conversion emits two lowercase characters per byte. Result strings use the existing string limits and accounting.

## Source API

```ts
// uVM data-event example. Project license not yet selected.
serial.onData((buffer) => {
	serial.write(buffer);
	console.log('Received', buffer.length, 'bytes');
	console.log(buffer.toString('hex'));
});
```

The parameter is an inferred, branded `SerialBuffer` from `@uvm/hardware`, with these supported operations:

| Source | Result |
| --- | --- |
| `buffer.length`, `buffer.byteLength` | Number of received bytes |
| `buffer[index]` | Byte number, with strict runtime bounds |
| `buffer.toString()`, `buffer.toString('utf8')` | UTF-8 text with replacement |
| `buffer.toString('hex')` | Lowercase hexadecimal text |
| `serial.write(buffer)` | Transmit exact bytes, with no newline or encoding conversion |

This is a small immutable uVM byte-buffer API, not the full Node.js Buffer or JavaScript typed-array API. The optional encoding argument must be a literal `'utf8'` or `'hex'`, not a variable. No `.slice`, `.map`, iterators, arbitrary encodings, constructors, or writable indices are implemented. Buffer lengths are read-only. Scalar values derived from buffers may update scalar state normally.

Registration must be a direct entry-top-level call with one synchronous arrow callback and one plain identifier parameter. Destructured, optional, default, rest, and generic parameters are rejected. A UART cannot register both `onData` and `onReadable`, including through aliases. The existing resource/constant/state capture restrictions remain; dynamically initialized or mutable startup locals cannot be captured. Unsupported syntax is rejected explicitly.

## Delivery, protocol, and cleanup

The host still sends `serial PORT HEX`, with 1..256 bytes of validated hexadecimal per command. Validation is atomic. For a UART with `onData`, the VM delivers that accepted chunk directly as one buffer and invokes the callback once. It does not also append those bytes to the legacy RX FIFO; `serial.read()` on that UART has no duplicate event data to consume. Returning without using the buffer still consumes that event. Chunk boundaries reflect host reads, not messages, lines, or application writes.

The callback and the subsequent binding flush share the existing instruction budget. TX is reported only for a successful command. Uncaught throws and fatal traps discard unsent command TX, release resources, and preserve bounded panic diagnostics. Caught explicit throws keep prior writes and consumed input, as before. Reset, disposal, and failure clear event context; reset does not replay previous input.

UARTs with legacy `onReadable` or no callback retain the v3 FIFO/read semantics and 4,096-byte RX limit, even when another UART in the same package uses `onData`.

For UVM7 only, each UART metadata record adds `onData`, a function index or null. For example:

```json
{
	"port": 1,
	"pins": { "tx": 17, "rx": 18 },
	"baudRate": 115200,
	"dataBits": 8,
	"parity": "none",
	"stopBits": 1,
	"onReadable": null,
	"onData": 1
}
```

Older package metadata shapes remain unchanged. `serial`, `serialTx`, logs, failures, and renderer updates retain their existing envelopes. A data-event UART reports zero queued legacy RX bytes. The read-only inspector exposes the callback reference without executing startup or receiving data. The native Rust host validates metadata and forwards bytes; it never constructs application values or runs callback logic.

Native COM/PTY selection and optional TCP remain independent of source API and package version. See the [serial guide](../serial-guide.md) for terminal setup and examples.
