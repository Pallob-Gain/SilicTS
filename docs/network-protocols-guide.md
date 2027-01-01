# WebSockets, UDP and TLS

These modules extend the [networking SDK](networking-guide.md). Application code
still runs on one runtime owner. Awaiting an operation suspends its continuation;
native workers never execute application callbacks or share the managed heap.
The desktop simulator uses real host sockets, and ESP32 firmware uses lwIP and
ESP-IDF TLS. All connections belong to the mounted application and are released
on close, reset, disposal, or panic.

## WebSocket server

Upgrade an HTTP request explicitly from a route:

```ts
import { createApp } from '@silicts/web';
import { upgrade } from '@silicts/websocket';

const app = createApp();
app.get('/ws', async (request, response) => {
	const socket = await upgrade(request, response, {
		origins: ['http://192.168.4.1'],
		maxMessageBytes: 4096,
	});
	try {
		while (!socket.closed) {
			const message = await socket.receive();
			if (message === null) break;
			await socket.send(message.data); // string for text, Buffer for binary
		}
	} finally { await socket.terminate(); }
});
await app.listen({ host: '0.0.0.0', port: 80 });
```

Set the allowed origins to the actual browser origins, including nondefault ports.
An explicit allowlist rejects missing or different `Origin` headers. A supplied
`protocol` selects one subprotocol from the client's offer. The server validates
the handshake before transferring ownership; an HTTP response cannot be written
after upgrade.

Messages are bounded to 4096 bytes by default, with an optional maximum of 16384.
The server accepts masked client frames, assembles bounded fragmented messages,
validates text and close reasons as UTF-8, handles ping/pong, and rejects invalid
framing. Await one `receive` and one application `send` at a time. Receiving also
services control frames, so applications should continue receiving even when they
primarily send updates.

One receive accepts at most 256 frames, including interleaved control frames,
before rejecting the connection. The internal serialized write queue holds at
most eight frames. These limits apply even when the operation has no deadline.

`receive(timeoutMs)` returns a text/binary message or `null` on peer close or
transport EOF. `closeCode` is 1006 for abnormal transport loss and 1005 when the
peer sends a close frame without a code.
`send(data, timeoutMs)`, `ping(buffer, timeoutMs)`, and `close(code, reason,
timeoutMs)` await transport progress. `terminate()` closes the owned transport
immediately. The `closed`, `closeCode`, and `closeReason` properties describe the
connection's state. Timeout zero requests no operation deadline for reads and
writes; `close(..., 0)` instead uses a bounded one-second close. Other timeout
values are bounded to 60000 milliseconds. Failed operations reject their Promise.

This is a server API following [RFC 6455](https://www.rfc-editor.org/rfc/rfc6455);
the [client](#websocket-client) is a separate module. Compression/extensions and
unlimited message queues are not part of either. Browser JavaScript uses its
standard `WebSocket`.

The Wi-Fi dashboard's `/ws` route requires an HTTP or HTTPS Origin matching the
request's Host and port. Its browser script reuses that connection for status and falls back to
HTTP while disconnected. GPIO mutations retain their idempotent HTTP API.

## WebSocket client

`@silicts/websocket/client` connects to a WebSocket server, typically over a
verified TLS stream (`wss://`):

```ts
import { connect } from '@silicts/websocket/client';

const socket = await connect({
	host: 'api.example.com', path: '/v1/events',
	headers: { Authorization: 'Bearer ' + token }, maxMessageBytes: 65536,
});
try {
	await socket.send('{"type":"hello"}');
	const message = await socket.receive(); // text as a string, binary as a Buffer, or null
	if (message !== null && message.type === 'text') console.log(message.data);
} finally { await socket.close(); }
```

`connect` uses [the same public roots or optional `ca` override as TLS](#tls-streams).
It opens a `@silicts/tls` stream (port 443 by default; `serverName`
defaults to `host` and is also the `Host` header), then performs the opening
handshake within `timeoutMs` (1..60000, default 10000). `open(stream, host,
options)` upgrades any open byte stream with `read`, `write` and `close`, such as
a `@silicts/tcp` socket for plain `ws://`; anything on that path can read the
frames. Options: `path` (default `/`), `protocols` offered in order, extra
`headers` (at most 32; upgrade headers are managed), `maxMessageBytes`
(1..1048576, default 65536). Every option is validated before any byte is sent;
fields containing line breaks are rejected. The client checks the 101 status, the `Upgrade` and
`Connection` headers and `Sec-WebSocket-Accept`, and rejects an extension or a
subprotocol it did not offer. A refused handshake throws an `Error` naming the
HTTP status and the start of the server's explanation (a JSON `"message"` string
when the body has one). On any failure the stream is closed.

`send(data, timeoutMs)` sends a string as text and a Buffer as binary;
`sendText(bytes, timeoutMs)` sends UTF-8 bytes already in a Buffer as text
without checking them. Sends queue in order, at most eight messages and pings at
a time, so an application can keep several in flight; the pongs and close frames
the protocol requires always queue. Each message is at most 1 MiB and is split
into frames of at most 65522 payload bytes that no other message interleaves
with. A message whose timeout passes while it waits fails alone; one cut short
mid-write leaves the stream unusable and terminates it. Keep a sent Buffer
unchanged until its Promise settles. `flush()` resolves once every queued write
has gone out or failed.

Every frame is masked with a fresh key from the platform's cryptographic random
source, as RFC 6455 requires of clients, by the SDK native library
`silicts-websocket` ([sdk/websocket/native](../sdk/websocket/native/silicts_websocket.cpp)):
C++ bound with the ordinary [native library](native-libraries-guide.md) tooling.
The same library builds the handshake request and its key, checks the server's
reply and decodes frame headers, so neither masking nor SHA-1 costs the board
per-byte TypeScript work. The desktop runtime
and simulator load it like any other bound library, which needs LLVM Clang 20 on
the development machine; firmware links it statically.

`receive(timeoutMs)` returns the next message as an owned string or Buffer, checks
text as UTF-8, and returns `null` after the server's close or EOF.
`receiveBytes(timeoutMs)` returns `{ text, data }` without copying: `data` is
borrowed from the connection and valid only until the next receive, and text is
not checked as UTF-8. Await one receive at a time; receiving answers pings and the
closing handshake, so keep receiving while the connection is open. A receive
timeout throws `WebSocket receive timed out` and leaves the connection and any
partly received frame intact. A message over `maxMessageBytes`, or a protocol
error such as a masked or noncanonical server frame, closes the connection with
1009 or 1002 and throws. `close(code, reason, timeoutMs)` sends a close frame
after the sends already queued and waits up to `timeoutMs` (default 1000) for the
server's, then releases the stream; new sends fail once it is called, and data
arriving meanwhile is dropped, so a message borrowed from `receiveBytes` stays
intact. `terminate()` releases the stream at once. `closed`, `closeCode`, `closeReason` and the
selected `protocol` describe the connection.

## UDP datagrams

```ts
import { bind } from '@silicts/udp';

const socket = await bind({ host: '0.0.0.0', port: 9001 });
try {
	const packet = await socket.receive(4096, 30000);
	if (!packet.truncated) {
		await socket.send(packet.data, { address: packet.address, port: packet.port });
	}
} finally { await socket.close(); }
```

Each receive returns exactly one datagram with its sender's IPv4 address, port,
Buffer, and `truncated` flag. Empty datagrams are valid and do not mean EOF.
The SDK sends at most 4096 bytes in one datagram and rejects larger sends instead
of splitting them. Receives allow a 1..4096-byte bound; data exceeding that bound
is discarded after reporting a truncated prefix. Use the flag before interpreting
a packet as a complete protocol message.

ESP32 UDP builds enable IPv4 fragmentation/reassembly with a ten-packet-buffer
reassembly limit. Large datagrams can span several network packets, so their
delivery is still dependent on the network and is less robust than small datagrams.

`info()` returns the actual bound address/port, including ephemeral port zero.
Timeouts and close/reset cancel pending operations. UDP offers no delivery or
ordering guarantee. IPv6, multicast, broadcast configuration, and arbitrary DNS
resolution are outside this IPv4 unicast API. See the [UDP example](../examples/udp/README.md).

The whole SDK network API is IPv4-only: addresses, DNS results, listeners and
datagram senders. ESP32 firmware therefore builds lwIP without IPv6
(`CONFIG_LWIP_IPV6=n`), so the device no longer answers IPv6 neighbour
discovery or ping and its stack runs no IPv6 timers. A linked native C/C++
library that uses lwIP's IPv6 API declares `"lwip-ipv6"` in its platform needs
and keeps IPv6; a library that declares no platform needs, or links the Arduino
core, keeps it too (see
[platform needs](native-libraries-guide.md#platform-needs)). `firmware.json`
`networkSelection.ipv6NeededBy` names those libraries. Desktop hosts use the
operating system's stack and expose the same IPv4 API.

## TLS streams

TLS, HTTPS (including streaming) and secure WebSockets use the same trust settings.
For a public service, omit `ca` or pass `undefined`. The client verifies the server's
certificate chain, hostname and validity dates before exchanging application data.

```ts
import { connect } from '@silicts/tls';

// Set the device clock first. The simulator already has a system clock.
const socket = await connect({ host: 'example.com', port: 443 });
await socket.close();
```

ESP32-S3 firmware uses the full [ESP-IDF certificate bundle](https://docs.espressif.com/projects/esp-idf/en/v5.5.1/esp32s3/api-reference/protocols/esp_crt_bundle.html).
The simulator uses [webpki-roots](https://docs.rs/webpki-roots/latest/webpki_roots/).
Both use Mozilla public roots. Versions may differ. The build uses the installed
toolchain's copy and needs no certificate download during linking or on the device.
Update the toolchain and rebuild and flash the firmware to refresh deployed roots.

The builder links the bundle only when the application can use default trust.
If the compiler can prove every connection supplies a PEM string, it can omit
the bundle. A runtime choice between custom and public roots keeps both paths.

For a private service or a narrower trust policy, supply a nonempty PEM string
in `ca`. It **replaces** the public roots for that connection. An empty string,
an invalid CA or a verification failure never triggers a retry with public trust.
Supply the CA certificate only. Keep the CA's private key off the client.

```ts
import { connect, setTime } from '@silicts/tls';

// On ESP32, initialize time from a trusted RTC/provisioning source first.
// await setTime(trustedUnixMilliseconds);
const socket = await connect({
	host: '192.168.1.20',
	port: 443,
	serverName: 'device.example',
	ca: trustedCaPem,
	timeoutMs: 5000,
});
try {
	await socket.write('GET / HTTP/1.1\r\nHost: device.example\r\nConnection: close\r\n\r\n');
	console.log((await socket.read(4096)).toString());
} finally { await socket.close(); }
```

The transport host is a canonical IPv4 address or bounded ASCII hostname.
Hostname resolution selects one IPv4 result. `serverName` selects the certificate
identity/SNI and defaults to the original host, never the resolved address. See
[DNS and hostnames](dns-guide.md). Both trust modes enforce the same identity and date checks.
Native desktop TLS uses rustls; ESP32 uses ESP-TLS/mbedTLS with certificate-date
checks enabled. TLS 1.2 is supported on both; desktop also supports TLS 1.3.
The supported ESP32 boards allocate mbedTLS state from PSRAM to reduce pressure
on internal RAM. Native task stacks, socket bookkeeping and Wi-Fi still require
internal memory.

The ESP32 must have a valid clock before starting an outbound TLS connection.
`await setTime(epochMilliseconds)` explicitly supplies trusted Unix time in the
2020..2100 range. On ESP32 this sets the system calendar clock; on desktop it sets
only the provider's verification clock, without changing the operating system's
clock. Desktop otherwise uses its system clock. `setTime` does not establish that
a supplied time is trustworthy; [SNTP time](#sntp-time) below fetches one. ESP-IDF explains certificate
time checking in its [mbedTLS configuration](https://docs.espressif.com/projects/esp-idf/en/v5.5.1/esp32s3/api-reference/kconfig.html#config-mbedtls-have-time-date).

`listen({ host, port, certificate, privateKey })` creates a TLS stream listener.
`accept()` returns the same socket read/write/info/close API. Certificates and keys
are PEM strings, owned by the native provider for the lifetime of the listener or
connection. Keep private keys out of public web resources and version control.
The current server authenticates itself; mutual client-certificate authentication
and certificate hot-reload are not implemented. ESP32 firmware links mbedTLS's
server role only when `listen`, `accept` or the HTTPS listener is linked;
firmware that only connects uses a client-only mbedTLS build.

Each PEM/configuration string is limited to 8192 UTF-8 bytes, and the encoded
configuration object is limited to 12288 bytes. TLS stream connect/accept
handshakes are bounded to five seconds, including when an operation otherwise
requests no deadline. Socket
reads allow 1..4096 bytes; writes split larger buffers into bounded chunks. The
write timeout applies to each native chunk, while WebSocket sends use one deadline
for the whole message. Keep a source Buffer unchanged until its write completes.

## SNTP time

`@silicts/sntp` asks an NTP server for the time with one bounded SNTP exchange
([RFC 4330](https://www.rfc-editor.org/rfc/rfc4330)) over `@silicts/udp`:

```ts
import { clockIsSet, sync } from '@silicts/sntp';

if (!clockIsSet()) await sync('pool.ntp.org');
```

`query(server, { port, attempts, timeoutMs })` resolves a hostname or IPv4
address, sends up to `attempts` (1..8, default 3) 48-byte requests to `port`
(default 123) and waits up to `timeoutMs` (1..60000, default 2000) for each
reply. It returns Unix milliseconds and changes no clock. Each request carries a
random transmit time, and only a reply from the queried address and port that
echoes it, in server mode, with stratum 1..15 and a time in 2020..2100, is
accepted; a late answer to an earlier request is skipped. With no acceptable
reply it throws a recoverable `Error`. `sync(server, options)` runs `query` and
then `setTime` from `@silicts/tls`, so on ESP32 it also sets the calendar clock
that `Date.now()` reads. `clockIsSet()` reports whether `Date.now()` is already in
that range.

SNTP has no authentication: a peer that can forge UDP replies on the path to the
server can choose the time, and with it which certificates appear valid. Use a
server you trust on a network you trust. `query` alone links only UDP and DNS;
`sync` also selects the firmware's TLS support, which owns the clock call.

## HTTPS and secure WebSockets

HTTPS is a separate module so plain HTTP builds do not pull in TLS:

```ts
import { createApp } from '@silicts/web';
import { listen } from '@silicts/https';

const app = createApp();
app.get('/', async (request, response) => { await response.text('Secure SilicTS'); });
const server = await listen({
	host: '0.0.0.0', port: 443,
	certificate: serverCertificatePem,
	privateKey: serverPrivateKeyPem,
});
server.serve(async (request, response) => { await app.handle(request, response); });
```

The same HTTP routing, SSR, resource streaming, and WebSocket upgrade code runs
over this listener. Browsers connect to upgraded HTTPS routes with `wss://`.
ESP32 supports at most two HTTP/HTTPS listeners together, within the shared
four-listener and eight-connection limits. Each HTTP listener has its own native
control port; plaintext and encrypted services may coexist on different ports.
Use a certificate issued for the hostname/IP used by clients and configure its
CA in clients when using a development CA. Fixtures under `tests/fixtures/tls`
contain public test keys and must not be used as deployed device credentials.

TLS/WebSocket dependencies are selected from linked native imports. The ESP-IDF
HTTP server is linked only for HTTP server operations, WebSocket upgrades or an
HTTPS listener, and `esp_https_server` only for an HTTPS listener; TLS, UDP and
TCP clients link neither. mbedTLS's server role follows TLS listeners the same
way. A headless network server omits LVGL even when its
selected board has a display. See
[firmware feature selection](firmware-features.md).

## Validation and timing

Run `npm run test:network` with `UVM_REQUIRE_LLVM=1` for required native comparisons.
Tests use real local UDP, TCP, TLS, HTTP and WebSocket peers, including invalid
messages, certificate failures, timeouts and lifecycle cleanup. Firmware linkage
and physical board measurements are separate checks.

Physical protocol validation on a Hosyond ESP32-S3 (240 MHz, 8 MiB PSRAM,
COM46, 2026-11-29) passed empty/binary/4096-byte UDP echo, verified TLS client and
server echo, HTTPS JSON, WS/WSS status messages with coalesced upgrade bytes,
ping/pong and close, and rejection of HTTP/1.0 upgrades. The temporary test
firmware used the public fixture CA with explicit `localhost` certificate-name
verification. No panic or watchdog error appeared during those protocol checks.
This is a bounded integration test, not a throughput, endurance, or security audit.

For a running dashboard:

```powershell
npm run bench:web -- --url http://DEVICE_IP/ --samples 5 --output out/web-timing.json
```

This measures API, SSR document and static-file time to first byte and total time
using sequential requests on one reusable connection. For HTTPS, supply `--ca`
and optionally `--server-name`; certificate verification remains enabled.
Compare measurements on the same board/network and distinguish first connection
cost from reused connections. The pure-render benchmark in the [SSR guide](ssr-guide.md)
isolates rendering from transport latency.


## Outbound media streams

For bounded HTTP/HTTPS body streaming without text/JSON collectors, import
`requestStream` from `@silicts/http/stream` or `@silicts/https/stream`.
These entrypoints share validated framing with the full `/client` APIs but never
import the collecting response class or its JSON parser. Use `/client`'s `request`
when `text()` or `json()` is needed. Importing `requestStream` through `/client`
remains compatible, but selecting that module still initializes its collector.

`response.readStream(maxBytes = 4096, timeoutMs = 10000)` starts a fresh bounded
deadline for each body read, including chunk framing and trailers. It returns an
empty Buffer at normal EOF. Ordinary `read()` retains the original request's
total deadline. Reads must be awaited sequentially; `close()` can cancel a pending
read. The stream retains a 2 GiB total-body limit; reconnect long-running sources
when necessary. HTTPS uses the same [TLS trust settings](#tls-streams), hostname verification and
clock requirements as the full client. See the
[native audio guide](audio-guide.md#files-and-httphttps-sources) for a media source
example and supported decoder formats.
