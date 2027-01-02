# UART and PuTTY in the desktop simulator

SilicTS applications declare UART resources, receive byte buffers with `serial.onData(buffer => { ... })`, and write buffers, individual bytes, or UTF-8 strings. The desktop simulator can send and receive these bytes through a local TCP connection, a Windows COM pair, or a Linux/POSIX pseudo-terminal (PTY). You can also keep a native terminal open and mirror the same UART to PuTTY over TCP.

The package is a `.uvm` intermediate program for SilicTS, rather than a ready-to-flash ESP32 image. This guide covers desktop serial simulation. The [firmware guide](firmware-guide.md) explains native firmware builds and the reference ESP32-S3 UART drivers.

## Run the serial example

From the repository root:

```sh
npm run build:serial
node tools/silicts.mjs run out/serial.uvm
```

Use `npm.cmd` on Windows if PowerShell blocks `npm.ps1`. The simulator opens the **Serial** tab for the echo example. The **Console** shows diagnostic logs. Use a terminal to send and receive UART data.

### Try PuTTY without a COM driver

1. Under **UART1**, check **Mirror UART over TCP**. The simulator displays a local address such as `127.0.0.1:51876`.
2. Open PuTTY on the same computer. Select **Raw**, enter `127.0.0.1` in **Host Name**, then enter the displayed port in **Port**. In this example the port is `51876`.
3. Click **Open**, type `Hello` and press Enter. The application echoes those bytes. The RX and TX counters in the simulator show the traffic in each direction.
4. To stop the listener, clear **Mirror UART over TCP**. You can also close PuTTY and reconnect to the same address while the mirror remains enabled.

TCP starts only on request. The mirror accepts one client at a time on this computer. A connected COM pair or PTY stays active. Both endpoints receive application writes and can send bytes to the application. Input from either endpoint reaches the other only if the application writes it back. Enabling a mirror after startup sends any output still waiting for its first connection. Use **Reset** to run startup again, then reconnect to the displayed port.

### Choose a primary endpoint

On Windows, follow [COM pair setup](#connect-through-windows-com-ports), select a pair and press **Connect**. Windows `auto` leaves the COM port unassigned. On Linux/POSIX, `auto` creates a PTY immediately. The device after the arrow is the one to open in your serial monitor. The example writes `SilicTS serial ready` followed by CR/LF and echoes bytes through its compiled callback.

The endpoint field accepts `auto`, `pty`, `COM11:COM12`, a bare `COM11`, or `tcp:9001`. **Connect** replaces the primary endpoint. **Close** shuts it down. A separate mirror stays active across native endpoint changes. When TCP is the primary endpoint, the checkbox reflects that connection and a second listener is disabled. Selections last for the session.

## TypeScript API

Declare UART resources at entry top level:

```ts
// SilicTS serial echo example. Project license not yet selected.
import { uart } from '@silicts/hardware';

const serial = uart.open({
	port: 'UART1',
	pins: { tx: 17, rx: 18 },
	baudRate: 115200,
});

serial.onData((buffer) => {
	serial.write(buffer);
	console.log('Received bytes:', buffer.length);
});

serial.write('SilicTS serial ready\r\n');
```

GPIO17/18 are example TX/RX assignments accepted by the current reference profile. They are not a claim about connected hardware. Use `--target uvm-esp32s3-reference` when compiling for that profile, or choose `desktop` for simulated pins without physical reservations. The [checked-in serial entry](../examples/serial/src/main.ts) demonstrates this workflow.

| Setting or method | Implemented behavior |
| --- | --- |
| `port` | `'UART0'`, `'UART1'`, or `'UART2'`; one handle per controller |
| `pins` | Required `{ tx, rx }`; target validation rejects unavailable, reserved, or already-claimed pins |
| `baudRate` | 1..5,000,000; default 115200 |
| `dataBits` | 5..8; default 8 |
| `parity` | `'none'`, `'odd'`, or `'even'`; default `'none'` |
| `stopBits` | 1 or 2; default 1 |
| `write(value)` | Accepts received buffers, ArrayBuffers, supported binary views, one integer byte 0..255, or a UTF-8 string; adds no newline |
| `onData(buffer => { ... })` | One synchronous callback receiving an immutable byte buffer for each incoming chunk |
| `read()`, `onReadable(() => { ... })` | Legacy FIFO API retained for older applications; do not combine `onReadable` and `onData` on one UART |

Writes can run in startup, application click handlers, and UART callbacks. Serial I/O is forbidden in reactive bindings. The callback executes once for each accepted input chunk and shares the command's instruction budget with the subsequent binding flush. It is not an interrupt handler or a general-purpose asynchronous task.

Register `onData` at entry top level with one synchronous arrow function and a single plain parameter. Its inferred type is `SerialBuffer`, exported from `@silicts/hardware`; a type-only import can provide an explicit annotation. The callback may reference resource handles, scalar state cells, and static constants. It cannot capture mutable or dynamically initialized startup locals. General callback functions, async handlers, destructured/default/rest parameters, and dynamic registration are outside the supported subset.

| Buffer operation | Behavior |
| --- | --- |
| `buffer.length`, `buffer.byteLength` | Number of bytes in this chunk, currently 1..256 |
| `buffer[index]` | Read a byte (0..255); index must be an integer within bounds |
| `buffer.toString()` or `buffer.toString('utf8')` | Decode UTF-8, replacing malformed/incomplete sequences |
| `buffer.toString('hex')` | Lowercase hexadecimal, two characters per byte |
| `serial.write(buffer)` | Echo or forward the exact received bytes, including NUL and `0xff` |
| `console.log(buffer)` | Diagnostic hexadecimal representation such as `<Buffer 00 ff>` |

Received `SerialBuffer` chunks remain immutable; local aliases are allowed. Their optional `toString` encoding must be a literal `'utf8'` or `'hex'`. Invalid SerialBuffer indices cause a fatal runtime trap; check the length before reading a protocol field. Scalars derived from a buffer can be saved in scalar state normally, but buffers cannot enter scalar state.

Use `Buffer.from(received)` to make an independent writable copy. UVM11 also provides ArrayBuffer, typed arrays, DataView, and mutable Buffer construction, slicing, encoding, and packet fields; see the [buffer guide](buffer-guide.md). `serial.write(view)` sends only that view's byte range. Multi-byte typed arrays send raw storage bytes; use explicit endian DataView/Buffer methods when creating protocol fields. The existing UART TX limits still apply.

Serial input is a byte stream: a chunk can contain part of a UTF-8 character or several lines. A callback is not a complete-message notification. `toString('utf8')` decodes only that chunk, so it cannot reconstruct a character split between callbacks. Code that needs messages must define its framing. Incoming `onData` bytes are consumed by delivery and are not duplicated in the legacy `read()` queue. Returning without reading every byte still consumes the chunk. GPIO input changes do not invoke callbacks; timers and GPIO interrupts remain future work.

`onData` first appeared in [UVM7](spec/package-v7.md). Every build writes [UVM40](spec/package-v40.md), with or without `onData`, and hosts accept only that format. Selecting a host serial endpoint does not change the binary format.

## Connect through Windows COM ports

A real Windows COM endpoint requires an existing serial device or an installed virtual COM driver. The simulator does not install drivers or create COM ports by assigning them a name. Microsoft's [VirtualSerial2 sample](https://learn.microsoft.com/en-us/samples/microsoft/windows-driver-samples/virtual-serial-driver-sample-v2/) demonstrates a virtual COM driver using UMDF and an installation INF; it is a sample, not a production driver distribution. Kernel mode is not inherently required, but a compatible driver implementation is.

For PuTTY and the simulator on the same PC, use a virtual null-modem **pair**. For example, after an appropriate driver has created COM11 ↔ COM12, attach the simulator to COM11 and PuTTY to COM12. Windows serial handles are [exclusive](https://learn.microsoft.com/en-us/windows/win32/devio/communications-resource-handles), so both programs cannot use the same endpoint. The [com0com project](https://com0com.sourceforge.net/) describes this pairing model for device emulators; selecting and installing a compatible driver remains a separate machine setup task.

Use the provider's management utility to create two unused, connected COM endpoints. In the simulator, **Refresh** performs read-only discovery of known com0com pairs; it does not open a port or install devices. Other compatible providers work through manually entered pair mappings. Nearby COM numbers do not establish a pair, and physical/USB/Bluetooth devices are never selected automatically.

The Rust host opens COM handles directly. Python, pyserial, and interpreter selection are no longer part of the normal simulator setup. The archived `tools/serial_ports.py` helper belongs to the previous Python implementation and is not needed to run the Rust simulator. A compatible virtual-port driver is still needed to create Windows COM devices; SilicTS does not install one or change system signing/security settings.

With an existing pair available:

```sh
node tools/silicts.mjs run out/serial.uvm --serial UART1=COM11:COM12
```

The first name is opened by the simulator; the second is displayed for your serial monitor. The mapping describes an existing pair; typing two names does not create or connect them. A bare `COM11` remains supported, but the simulator cannot infer its peer. Reusing either side across UART mappings is rejected.

Alternatively, use **Refresh** in the simulator's **Serial** tab to discover installed com0com pairs, select a pair, then press **Connect**. Refresh never opens a port. Other compatible providers can be used by typing their pair manually. In PuTTY choose **Serial**, enter `COM12`, and match the compiled settings: the example uses **115200 baud, 8 data bits, no parity, 1 stop bit, no flow control**. COM11/COM12 here are placeholders for the pair actually installed on your PC. They are unrelated to the compiled UART1 controller number or GPIO17/18 wiring. PuTTY documents its [Serial connection mode](https://the.earth.li/~sgtatham/putty/0.85/htmldoc/Chapter3.html#using-serial).

Opening a COM port does not validate physical wiring or firmware compatibility. This simulator does not supply RTS/CTS pins, flow-control emulation, or electrical UART timing. Use a supported driver package appropriate for the machine; Windows has [driver signing requirements](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/driver-signing). No driver installer or system-security configuration change is part of the SilicTS run command.

## Linux and POSIX serial devices

```sh
node tools/silicts.mjs run out/serial.uvm
# Explicit equivalent:
node tools/silicts.mjs run out/serial.uvm --serial UART1=pty
```

The simulator owns the PTY master and shows the slave device path, usually `/dev/pts/N` on Linux, after the arrow in the **Serial** tab. Enter that exact path in PuTTY's Serial mode or another terminal that accepts a device path. PTYs might not appear in software that lists only USB or physical serial devices; use its manual device-path option. Open one monitor per endpoint.

The PTY starts in raw mode: binary bytes, CR/LF, and control characters pass without line editing or terminal echo. A held slave descriptor preserves queued startup output before a monitor opens and permits reopening the same endpoint. Monitor disconnects do not reset the application or replay startup. The monitor must also use raw serial mode. The device disappears when the simulator closes it; reset creates a new PTY, so use the newly displayed path. Baud/framing settings are metadata for PTYs and do not emulate electrical timing.

## Optional explicit TCP transport

To start with a specific port, select TCP as the primary endpoint at launch.

```sh
node tools/silicts.mjs run out/serial.uvm --serial UART1=tcp:9001
```

This listens on `127.0.0.1` for one client; `tcp:0` chooses an available port. PuTTY uses **Raw** for this optional mode. It is never selected automatically, never a fallback for missing COM setup, and does not create an OS serial device. Startup output waits in the bounded TX queue for the first client.

## CLI and lifecycle

| Command | Behavior |
| --- | --- |
| `run out/serial.uvm` | Opens the host GUI; creates a PTY per UART on Linux/POSIX or requests COM pair selection on Windows |
| `run out/serial.uvm --serial UART1=COM11:COM12` | Opens COM11 for UART1 and identifies COM12 as the monitor device; requires an existing connected pair |
| `run out/serial.uvm --serial UART1=pty` | Creates a native PTY on Linux/POSIX |
| `run out/serial.uvm --serial UART1=tcp:9001` | Opens UART1 on the specified loopback TCP port |
| `run out/serial.uvm --headless` | Prints the startup snapshot and exits; does not keep interactive endpoints open |
| `run out/headless.uvm` | Retains the original startup-and-exit behavior for a display-free package without UARTs |

`--serial` cannot be combined with `--headless`. The Serial tab and host endpoints do not add an application display or modify the package's target. `inspect` validates and prints UART metadata without executing startup or opening a transport.

**Reset** closes all endpoint connections, discards queued host bytes, resets runtime state, and opens the selected endpoints again with fresh startup output. The TCP mirror requests its previous port if available. Check the displayed address after a reset because an automatic port or PTY path can change. COM endpoints are closed and reopened using the declared framing; the provider's pair continues to exist until removed through its own setup utility.

A TCP client disconnect discards pending host RX/TX and leaves the endpoint listening for a new client. Startup output is not replayed on reconnect. **Close** or switching an active endpoint also discards queued host bytes; setup-pending startup bytes are retained until initial connection. Use whole-application reset to clear runtime RX and resend startup output. Execution faults, disposal, and closing the simulator release endpoint connections, pending setup bytes, and transport threads. Connection and transport errors are shown in the Serial tab.

The host bounds each endpoint's RX buffer to 4,096 bytes and TX buffer to 65,536 bytes. If a slow or absent TCP mirror client fills its TX queue, additional writes to that mirror are dropped and counted in the **Serial** tab. The primary endpoint continues independently. The Windows setup-pending TX queue is also capped at 65,536 bytes per UART; overflow is visible in the Serial tab. PTY/TCP reads pause when host RX is full, applying operating-system backpressure; COM receive overflow closes the transport with an error. These host queues are separate from the VM limits below and from bounded device-driver buffers. They are not a durable log or a guarantee that a COM provider retains bytes before the monitor opens.

The runtime limits legacy receive queues to 4,096 bytes per UART, incoming protocol chunks to 1..256 bytes, and aggregate serial TX to 65,536 bytes per command. `onData` receives the chunk directly, leaving the legacy queue empty. Invalid injections and legacy RX overflow are rejected atomically. Execution failures, including invalid writes or TX-budget overflow, panic the application and discard its unsent command output. The panic snapshot retains bounded diagnostic logs and a separate failure, while the GUI closes endpoints and keeps Reset available. Reset clears runtime RX/TX and event context, reruns startup, and produces fresh startup output; disposal releases serial resources. See [data-event semantics](spec/package-v7.md) and the [legacy FIFO contract](spec/package-v3.md).

UART callbacks can use `try/catch` to recover from explicit application
throws and `finally` for cleanup after normal completion, explicit throws, or callback returns.
Catching does not rewind consumed RX bytes or roll back already queued TX;
only an uncaught throw/fatal trap discards the failed command's unsent output.
Invalid runtime writes, resource limits, and host transport errors are not
catchable application exceptions and do not run application finalizers. `console.error` logs a diagnostic without
closing the connection. See [error handling](error-handling.md) for the full boundary.

`console.log(...)` remains diagnostic output in the bottom Console pane. UART `write(...)` emits serial bytes; it does not create console log entries. Neither output is interleaved as raw text with the runtime's JSON-line protocol.

Rust transport tests cover explicit TCP, native endpoint selection, bounded queues, and cleanup. POSIX-only tests exercise actual PTY device I/O; they skip on Windows. COM transport code has tests with a substitute serial backend; an actual virtual-port driver and PuTTY COM session still require validation on a machine with a compatible pair installed. The portable GUI smoke uses explicit TCP and identifies that transport in its result. Simulator results do not establish MCU timing or physical UART behavior.
