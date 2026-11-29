# DNS and hostname connections

SilicTS resolves hostnames asynchronously on desktop and ESP32-S3. Import `lookup`
from `@silicts/net` when you need an IPv4 address explicitly:

```ts
import { lookup } from '@silicts/net';

const peer = await lookup('example.com', { timeoutMs: 5000 });
console.log(peer.address, peer.family); // first IPv4 result, family is 4
```

`timeoutMs` defaults to 5000 and must be an integer from 1 to 60000 milliseconds.
Lookup failure, timeout, invalid input, or exhausted native capacity rejects the
Promise with an `Error`; use ordinary `try`/`catch`. Application timers and other
pending operations can continue while resolution is pending.

TCP and TLS clients resolve hostnames themselves:

```ts
import { connect } from '@silicts/tls';

const socket = await connect({
	host: 'service.example.com',
	port: 443,
	ca: trustedCertificatePem,
	timeoutMs: 5000,
});
try {
	await socket.write('request bytes');
} finally {
	await socket.close();
}
```

This snippet illustrates the connection API; supply the trusted PEM certificate
and a server that understands the request. TLS requires a valid device clock.
The original hostname is retained for certificate verification and SNI even
though the socket connects to a resolved IPv4 address. An explicit `serverName`
overrides that identity, without changing the connection destination. There is
no insecure verification mode. See [network protocols](network-protocols-guide.md)
for trust and clock setup.

TCP/TLS connection establishment has one total deadline covering DNS, socket
connection, and any TLS handshake. It is capped at 5000 milliseconds; a zero
connection timeout uses that cap. A shorter requested timeout remains shorter.
The standalone `lookup` timeout can be longer. If a UDP destination is a hostname,
resolve it first and pass `peer.address` to the UDP send API.

## Accepted names

- Canonical dotted-decimal IPv4 addresses, such as `192.168.1.86`.
- Case-insensitive `localhost` (optionally ending in a dot), mapped to `127.0.0.1`.
- ASCII DNS hostnames up to 253 characters: labels contain 1–63 letters, digits,
  or hyphens, cannot begin/end with a hyphen, and may have one final dot.

Short, octal, hexadecimal, and other ambiguous numeric IP spellings are rejected:
use `127.0.0.1`, rather than `127.1`, `0177.0.0.1`, or `0x7f000001`. Whitespace,
embedded NUL, IPv6, Unicode/IDN names, and resolver-specific syntax are rejected.
This API returns the first IPv4 result; it does not expose DNS record queries,
all addresses, IPv6, or a dedicated mDNS discovery API.

## Ownership and limits

Desktop uses the operating system resolver inside a bounded native worker. DNS
lookups and TCP/TLS connection workers share eight slots across runtime resets.
An OS resolver call cannot always be interrupted: when the application deadline
expires, its Promise rejects and its result receiver is discarded. The native
worker continues occupying its slot until the OS call finishes, and any late
result is released without reaching the old application.

ESP32-S3 uses lwIP asynchronous resolution with four persistent lookup slots.
Cancellation, reset, disposal, and panic abandon pending slots; slots remain
reserved until their lwIP callbacks finish. Callbacks own native lookup state,
never VM values or application callbacks. IPv4 literals and `localhost` do not
occupy resolver slots. Existing network operation and connection limits also
apply. Names use the platform's configured resolver; no unbounded per-application
DNS cache is added.

The API and native binding use the existing UVM15 network package contract.
Older `.uvm` packages retain their behavior; packages using the new lookup binding
require a runtime built with that binding.

## Validation

`tests/network-dns.test.mjs` checks compiled application behavior, input rejection,
TCP/TLS hostname connections, certificate identity, reset, and timer progress.
`tests/network-dns-aot.test.mjs` repeats the conversation with LLVM O0/O2 output.
Rust tests exercise resolver validation and bounded worker cleanup. The executable
ESP C harness in `tests/network-dns-native.test.mjs` checks persistent slot
ownership, delayed callbacks, deadlines, and TLS identity. These tests do not
substitute for firmware build and physical Wi-Fi/DNS verification.

On 2026-11-29, a Hosyond ESP32-S3 connected through COM46 passed firmware linking
and physical station-mode checks: canonical IPv4 and `localhost` lookup,
an actual `example.com` DNS query, rejection of ambiguous `127.1`, HTTP/HTTPS
connections to `localhost`, and rejection of a mismatched TLS peer name.
This confirms that board and network configuration; it is not an exhaustive
resolver interoperability or performance measurement.
