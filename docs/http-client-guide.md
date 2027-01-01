# Outbound HTTP and HTTPS

SilicTS applications can make bounded HTTP/1.0 and HTTP/1.1 requests using executable TypeScript SDK modules. The compiler compiles these modules normally; TCP or verified TLS provides the native transport. This is separate from the HTTP server and JSX server renderer.

```ts
import { request } from '@silicts/http/client';

const response = await request({
	host: '192.168.1.20',
	port: 8080,
	path: '/api/status',
	timeoutMs: 5000,
});
try {
	console.log('HTTP status:', response.status);
	console.log('Response:', await response.json());
} finally {
	await response.close();
}
```

On ESP32, connect Wi-Fi or start the required network interface before calling `request`. Desktop requests use real host sockets. ASCII DNS names and IPv4 addresses are supported; hostnames use the native resolver. See [networking](networking-guide.md) for the server APIs and [TLS](network-protocols-guide.md) for trust and device clock setup.

## Request options

| Option | Behavior |
| --- | --- |
| `host` | Required ASCII hostname or IPv4 address, without a scheme or port. |
| `port` | Defaults to 80 for HTTP, 443 for HTTPS. |
| `path` | Defaults to `/`; origin-form ASCII path and query, up to 2048 characters. Percent-encode non-ASCII data; fragments are rejected. |
| `method` | `GET` (default), `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, or `OPTIONS`. |
| `headers` | String values; names are case-insensitive. At most 32 caller-supplied fields. |
| `body` | Optional UTF-8 string or `Buffer`, at most 16 KiB. The client owns a copy made before connecting. |
| `timeoutMs` | One total deadline, 1–60000 ms; default 30000. Includes DNS, connect/TLS handshake, writes, response headers, and body consumption. |

Request options and body limits are checked before opening a connection. The generated request line and headers together are limited to 4 KiB. Individual header values are at most 2048 Latin-1 bytes; forbidden control characters and newline injection are rejected. Non-ASCII header values are sent as their Latin-1 bytes, not UTF-8.

The client owns `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Trailer`, `Upgrade`, and `Expect`; do not supply those headers. It sends `Connection: close` and defaults `Accept-Encoding` to `identity`. It does not compress, decompress, follow redirects, retry authentication, send cookies automatically, or pool connections. A non-success status is returned normally: check `response.status` yourself.

```ts
const response = await request({
	host: 'device.local',
	path: '/api/value',
	method: 'POST',
	headers: { 'content-type': 'application/json' },
	body: JSON.stringify({ value: 42 }),
	timeoutMs: 5000,
});
try {
	console.log(response.status, await response.text());
} finally {
	await response.close();
}
```

The `.local` name in an application requires a resolver that can resolve it; SilicTS does not provide mDNS discovery.

## Verified HTTPS

Import the separate HTTPS entrypoint. Public services use the [built-in root certificates](network-protocols-guide.md#tls-streams) by default. For a private service, supply `ca` as shown below. The optional `serverName` defaults to `host` and is used for TLS identity verification and SNI. Connecting to a numeric address while verifying a DNS name is supported.

```ts
import { request } from '@silicts/https/client';
import { setTime } from '@silicts/tls';

// ESP32 needs a trusted current Unix time for certificate validity checks.
await setTime(trustedEpochMilliseconds);
const response = await request({
	host: '192.168.1.20',
	serverName: 'api.example.test',
	ca: trustedCaPem,
	path: '/status',
	timeoutMs: 10000,
});
try {
	console.log(await response.text());
} finally {
	await response.close();
}
```

`trustedEpochMilliseconds` and `trustedCaPem` above are application-provided values. An explicit `ca` replaces the public roots for that request and must be nonempty and at most 8192 UTF-8 bytes. Omit it for public trust. The client does not download trust or synchronize time itself. A trusted CA, valid certificate dates, and matching server identity are required; there is no insecure verification bypass.

## Reading and closing responses

The response exposes `status`, `statusText`, and `headers` with lowercase names. Body methods consume the remaining body; they do not replay bytes already read.

- `read(maxBytes = 4096)` returns at most 1–4096 bytes. An empty buffer marks successful completion. It supports larger responses without collecting the entire body in RAM.
- `text(maxBytes = 16384)` collects at most 0–16384 bytes and validates UTF-8. Oversize or invalid UTF-8 responses reject.
- `json()` reads up to 16 KiB and uses the recoverable JSON parser, with depth 8 and at most 256 values. Invalid JSON rejects without panicking the VM.
- `close()` is idempotent and releases the connection. It also cancels a pending read on that response.

Await each body read before starting another. Always close in `finally`, including when abandoning the body or handling a non-success status. Fully consuming the body closes the connection automatically. A `read` that returns the final nonempty Content-Length bytes may still need the next empty read or explicit `close` to release it. Reset and disposal also release native resources.

```ts
const response = await request({ host: '192.168.1.20', path: '/data.bin' });
try {
	let received = 0;
	while (true) {
		const bytes = await response.read(1024);
		if (bytes.length === 0) break;
		received += bytes.length;
		// Process this chunk before reading the next one.
	}
	console.log('Received:', received);
} finally {
	await response.close();
}
```

The total deadline keeps running while application code processes chunks or waits between reads. A later read rejects if it has elapsed; it does not start a fresh request timeout. An unread response is not automatically closed by a separate JavaScript timeout task: explicitly close it. Before response headers arrive, `request()` is bounded by its deadline; an AbortSignal API is not implemented.

## Framing and resource bounds

The parser accepts fragmented CRLF status/header lines, Content-Length bodies, chunked bodies, and connection-close bodies. HEAD, 204, and 304 responses have no readable body. A 205 response must contain no content. Up to four informational responses can precede the final response; protocol upgrades are rejected.

Each status/header block is at most 4 KiB and 32 fields. Each chunk-size line, including extensions and CRLF, is at most 512 bytes; final trailers are at most 4 KiB and 32 fields. Valid unknown chunk extensions are ignored. Trailers are validated and discarded; framing and connection fields cannot appear there. Streaming body sizes are limited to 2 GiB; this is a protocol counter bound, not a RAM allocation.

Malformed syntax, conflicting Content-Length/Transfer-Encoding, invalid transfer encodings, truncation, and deadline expiry reject and close the connection, including failures before `request()` returns a response. This initial bounded API rejects **all duplicate response field names**, including repeated `Set-Cookie`; it does not merge lists or maintain cookies. Content-Length and transfer-encoding duplicates are always rejected. These framing rules follow [RFC 9112 message body handling and chunked transfer coding](https://www.rfc-editor.org/rfc/rfc9112.html#section-6.3), including [ignoring valid unknown chunk extensions](https://www.rfc-editor.org/rfc/rfc9112.html#section-7.1.1).

## Build footprint and verification

`@silicts/http/client` selects TCP native bindings; `@silicts/https/client` selects TLS native bindings. Neither selects GUI, SSR, or HTTP-server native bindings, so ESP32 firmware for a client-only application links no ESP-IDF HTTP server (`esp_http_server`, `http_parser`, `esp_https_server`); `verify-firmware` checks that no `httpd_*` symbol remains. Wi-Fi and the base lwIP support stay a shared network group, and TLS remains an additional selected capability.

Run the focused suite with a built desktop runtime:

```sh
cargo build -p uvm-runtime
node --test tests/network-client.test.mjs tests/network-client-deadline.test.mjs
node --test tests/network-client-aot.test.mjs
```

Tests use local HTTP/TLS peers and repository test certificates, without an Internet dependency. They cover framing fragments, bounded streaming, malformed/truncated bodies, identity failures, deadlines, pending-read cancellation, reset/disposal, and package capability selection. The LLVM test runs both O0 and O2; set `UVM_REQUIRE_LLVM=1` to require an installed LLVM toolchain instead of skipping when unavailable. A deterministic short-writing transport test verifies that TCP/TLS partial writes share one timeout rather than resetting it per native call; timeout zero on those raw socket APIs remains indefinite.

On 2026-11-29, a compiled firmware probe also passed on the Hosyond ESP32-S3 board connected at COM46: live DNS resolution, local HTTP GET and POST echo, verified HTTPS, and rejection of an incorrect TLS server name. This checks the device transport path; it is not a sustained-load or throughput benchmark.
