# Wi-Fi, TCP, and HTTP

WebSocket, UDP, TLS streams and HTTPS APIs are described in the
[protocol extensions guide](network-protocols-guide.md).

SilicTS networking runs the same executable TypeScript SDK modules in the desktop interpreter, desktop LLVM AOT, and ESP32-S3 firmware. The [Wi-Fi server example](../examples/wifi-server/README.md) serves a dashboard rendered on the device for each request. Its forms work with browser JavaScript disabled.

This is an experimental, bounded networking subset. Desktop sockets are real operating-system sockets; desktop Wi-Fi reports `simulated: true` and does not change the computer's network settings. ESP32 uses ESP-IDF Wi-Fi, lwIP TCP, and the ESP-IDF HTTP server. Firmware compilation/linking and physical radio testing are separate checks.

Wi-Fi status/events, interface and socket information, and HTTP request metadata use version 2 typed native replies. These internal values no longer require JSON formatting and parsing; application JSON bodies, headers/configuration protocols and public method signatures retain their existing behavior. Wi-Fi start (version 3), TLS listen/connect/HTTP listen and HTTP `respondStart` (version 2) take typed arguments instead of JSON configuration. The version 1 JSON forms were removed with [UVM37](spec/package-v37.md#native-bindings-shipped-with-v37); rebuild older packages. HTTP header admission limits are unchanged, including long valid header names within the total 4 KiB bound. Native inbound HTTP requests retain their bounded parsed header records until disposal or upgrade; this trades longer native record lifetime for avoiding intermediate text and parsing, so reduced peak MCU RAM is not assumed. Outbound HTTP client streams do not use that server-request representation. See [native reply bounds](native-async-guide.md#typed-metadata-replies).

## Packages

| Import | Implementation | Responsibility |
| --- | --- | --- |
| `@silicts/wifi` | [sdk/wifi](../sdk/wifi/index.ts) | AP/station startup, stop, and queued state events |
| `@silicts/net` | [sdk/net](../sdk/net/index.ts) | Interface information, bounded IPv4 hostname lookup and shared types |
| `@silicts/tcp` | [sdk/tcp](../sdk/tcp/index.ts) | Listening, connecting, accepting, and byte streams |
| `@silicts/http` | [sdk/http](../sdk/http/index.ts) | Requests, streamed responses, server lifecycle |
| `@silicts/https` | [sdk/https](../sdk/https/index.ts) | Certificate-configured HTTPS listeners |
| `@silicts/http/client` | [sdk/http/client](../sdk/http/client.ts) | Outbound bounded HTTP requests and streamed responses |
| `@silicts/https/client` | [sdk/https/client](../sdk/https/client.ts) | Outbound HTTPS with public roots or a custom CA and peer verification |
| `@silicts/tls` | [sdk/tls](../sdk/tls/index.ts) | Verified encrypted streams and explicit verification time |
| `@silicts/udp` | [sdk/udp](../sdk/udp/index.ts) | Bounded IPv4 datagrams |
| `@silicts/sntp` | [sdk/sntp](../sdk/sntp/index.ts) | One SNTP time query; sets the TLS clock |
| `@silicts/websocket` | [sdk/websocket](../sdk/websocket/index.ts) | HTTP upgrades, bounded text/binary messages and control frames |
| `@silicts/websocket/client` | [sdk/websocket/client](../sdk/websocket/client.ts) | Outbound `ws`/`wss` connections with natively masked frames |
| `@silicts/web` | [sdk/web](../sdk/web/index.ts) | Routing and middleware |
| `@silicts/ssr` | [sdk/ssr](../sdk/ssr/index.ts) | Request-time HTML rendering; see [SSR](ssr-guide.md) |
| `@silicts/resources` | [sdk/resources](../sdk/resources/index.ts) | Packaged raw files, metadata, bounded reads |

The corresponding `@uvm/*` aliases remain available. These packages do not claim Node.js, Express, or React compatibility.

See [outbound HTTP and HTTPS](http-client-guide.md) for client requests, response
streaming and explicit cleanup. The client entry points compile through TCP/TLS
without importing the server or SSR SDK, so client-only ESP32 firmware links no
HTTP server; Wi-Fi and lwIP remain the shared base network group. See
[firmware feature selection](firmware-features.md).

## Wi-Fi

```ts
import * as wifi from '@silicts/wifi';

const network = await wifi.startAccessPoint({
	ssid: 'SilicTS-Demo',
	password: 'silicts-demo',
	channel: 1,
	maxClients: 4,
});
console.log(network.address, network.simulated);

// Alternatively join a router:
// const network = await wifi.connect({ ssid, password, timeoutMs: 15000, powerSave: 'none' });

const event = await wifi.nextEvent(1000); // null when this wait times out
console.log(event === null ? 'No state change' : event.mode);
// await wifi.stop();
```

SSID length is 1–32 UTF-8 bytes. A nonempty password is 8–63 UTF-8 bytes; an empty password explicitly selects an open network. AP channels are 1–11 and the public API permits 1–4 clients. Station startup has a 1–60,000 ms timeout. Startup errors reject the Promise and may be handled with `try/catch/finally`.

Interface information includes `mode`, `connected`, `address`, `ssid`, and `simulated`. Use `await wifi.info()` or `@silicts/net.info()` to get a current snapshot. A saved startup result is a snapshot, not a live object. `nextEvent()` consumes one queued state change; it is not a broadcast subscription. On ESP32, a pending `connect()` retries failed association attempts after 250, 500, 1000, then at most 2000 ms between attempts, within the original `timeoutMs` deadline. ESP-IDF handles an active association and any router comeback delay; SilicTS retries only after a disconnect event. Success, stop, cancellation and reset cancel pending retries. A timeout includes the last disconnect reason and attempt count when available. After `connect()` has resolved, reconnecting a lost connection remains an application decision; existing sockets may need to be recreated.

Station `powerSave` accepts `'minimum'` (the default) or `'none'`. On ESP32, minimum modem sleep conserves energy but can delay incoming packets until the router's scheduled wake window. Select `'none'` for an interactive server that prioritizes responsiveness over energy use. It disables station modem power saving; it does not eliminate rendering or network latency. This option is station-only. Desktop simulation validates it but does not change the host radio or simulate power consumption.

## TCP byte streams

```ts
import { listen } from '@silicts/tcp';

const server = await listen({ host: '0.0.0.0', port: 9000 });
const socket = await server.accept();
try {
	while (true) {
		const bytes = await socket.read(4096, 30000);
		if (bytes.length === 0) break; // peer closed its send direction
		await socket.write(bytes);
	}
} finally {
	await socket.close();
	await server.close();
}
```

`connect({ host, port, timeoutMs })` returns the same `Socket` type. `info()` reports the local address and actual port, including when a listener selected port `0`; accepted/connected sockets also report peer information. Connections accept canonical IPv4 addresses or bounded ASCII hostnames, resolving the first IPv4 result within the connection deadline. Listening still uses a local IPv4 address. Use `@silicts/net.lookup()` for explicit resolution and `@silicts/tls` for verified encrypted streams; see [DNS and hostnames](dns-guide.md).

TCP has no message boundaries. One `read()` can contain part of a message or several messages; application protocols must frame their data. Each read is bounded to 1–4096 bytes. `write()` divides larger data into chunks and awaits local transport progress. Completion means the local transport accepted the bytes, not that the peer application processed them. Keep the source Buffer unchanged until `write()` finishes, since later chunks are copied when submitted.

Accept, read, and write accept a timeout in milliseconds; `0` requests no operation deadline. Native connect attempts remain bounded to five seconds. Closing a handle, resetting the runtime, or disposing the application cancels its pending work. Recoverable I/O failures reject their Promises.

## HTTP and routing

```ts
import { createApp } from '@silicts/web';

const app = createApp();
app.use(async (request, response, next) => {
	response.setHeader('x-device', 'SilicTS');
	await next();
});
app.get('/hello/:name', async (request, response) => {
	await response.text('Hello ' + request.params.name);
});
app.post('/echo', async (request, response) => {
	await response.json(await request.json());
});
const server = await app.listen({ host: '0.0.0.0', port: 80 });
console.log((await server.info()).port);
```

`createApp()` supplies literal paths and `:name` segments, `get`, `post`, `head`, general `route(method, path, handler)`, and `use` middleware. Routing is ordered. A HEAD request can use a GET handler, with its response body suppressed. Middleware calls and awaits `next()` at most once. There are at most 64 routes and eight middleware functions. Unknown paths produce 404; a known path with an unmatched method produces 405.

### Typed request bodies

Use a direct call to `request.json<T>()` for an endpoint with a concrete input type. SilicTS compiles the schema once, keeps it across the asynchronous read and validates the bytes before returning data. The request body can be consumed only once. Invalid UTF-8, malformed JSON and schema failures produce HTTP 400. The existing 16 KiB body limit applies.

```ts
app.post('/samples', async (request, response) => {
	const sample = await request.json<{ channel: u8; value: number }>({ unknownFields: 'reject' });
	await response.text('Channel ' + sample.channel + ' received ' + sample.value);
});
```

Omit the type argument to receive `JsonValue`. Undeclared fields are stripped for concrete objects unless the literal option above rejects them. Call the SDK method directly. A wrapper can supply a concrete schema. For a custom error response use `decode<T>(await request.bytes(), options)` with literal options, as in the [dashboard](../examples/wifi-server/src/routes.ts).

For a lower-level server, use `@silicts/http.listen(options)` and `await server.serve(handler)`. The web application's `listen()` starts serving in the background and returns the server. `await server.close()` stops accepting and closes its connections. Asynchronous failures from an unhandled serving loop follow the normal application panic policy.

### Requests

`request.method`, `url`, `path`, `headers`, `query`, and `params` are available to the handler. Header names are lowercased. Named parameters, query strings, and form fields use bounded percent/UTF-8 decoding. Duplicate query/form keys use the last value. Their dictionaries have a null prototype.

Consume a body once using `bytes()`, `text()`, `json()`, or `form()`. Text requires valid UTF-8. `json()` uses the recoverable `@silicts/json` parser, so malformed input becomes an HTTP error rather than a fatal built-in `JSON.parse` trap. `form()` requires `application/x-www-form-urlencoded`. Multipart requests are not supported. JSON retains its 16 KiB, depth-eight, and 256-value limits; query/forms permit at most 64 fields.

### Responses

`status(code)` and `setHeader(name, value)` configure a response before headers are sent. `text`, `json`, `redirect`, `render`, and `file` finish the response. For custom streaming, call `await response.write(chunk)` repeatedly, then `await response.end()`. Small writes coalesce in a buffer capped at 4096 bytes; filling that buffer awaits transport progress. Active writes also flush when 50 milliseconds have elapsed since the last transport write. This check does not run a background timer: call `await response.flush()` before deliberately pausing a stream. `flush()` sends currently buffered bytes and headers immediately, and `end()` flushes before finishing. Await each write/flush before starting another on the same response.

Header names and values are checked. Connection framing headers are owned by the native server. Redirects accept local absolute paths. HEAD, 204, 205, and 304 responses omit body bytes. A handler error before headers produces an appropriate request-error response or a generic 500; an error after headers closes the connection. Fatal VM limits still panic the application and clean up native resources.

```ts
app.get('/styles.css', async (request, response) => {
	await response.file('/styles.css');
});
```

`file()` resolves an exact packaged route; it does not expose arbitrary filesystem paths. Build with `--public-dir examples/wifi-server/public --assets external` or `--assets embedded`. Both preserve original file bytes. Files stream through bounded reads and writes. The generated external files are immutable for the lifetime of a mounted package; rebuild/restart after replacing resources. See [assets](assets-guide.md).

## Execution and limits

```mermaid
sequenceDiagram
    participant App as TypeScript / native AOT
    participant Runtime as Owner event loop
    participant Driver as Socket / ESP-IDF task
    App->>Runtime: Submit owned operation
    Runtime->>Driver: Handle token + copied arguments
    Runtime-->>App: Pending Promise
    Driver->>Runtime: Bounded owned completion
    Runtime->>App: Resume compiled continuation
```

An `async` function creates no application thread. The desktop owner polls nonblocking sockets; bounded native connection workers may perform a connect operation. ESP32 networking uses native tasks and queues. Those tasks never execute TypeScript callbacks or receive `Rc` values, closures, or managed objects. Tokens are opaque and carry provider generations; the runtime also checks the mount identity. User casts cannot create a socket capability.

The desktop provider allows eight connections, four listeners, 4 KiB HTTP headers/chunks, and 16 KiB request bodies. The ESP32 adapter similarly bounds active connections, jobs, headers, and bodies. Native async queues retain the shared limits of 64 pending operations and 512 KiB of copied request data. Timeout policies also protect incomplete headers, stalled writes, and abandoned requests. Backpressure suspends the writing continuation while other handlers may progress.

Ambiguous framing and duplicate headers are rejected. Chunked request bodies are explicitly unsupported and rejected; chunked response streaming and eligible HTTP/1.1 connection reuse are supported. The ESP32 header enumeration adapter is pinned to ESP-IDF 5.5.1 and checked at compile time. Upgrading IDF requires reviewing that adapter.

WebSockets, HTTPS/TLS and UDP are available as [separate protocol modules](network-protocols-guide.md). Bounded outbound HTTP/HTTPS requests use the [client modules](http-client-guide.md). Full fetch compatibility, IPv6, authentication/session middleware, automatic hydration, and a public real-thread API remain later work. The dashboard is a local development server.

## Validation

Run `npm run test:network` after installing dependencies and the host toolchain. Set `UVM_REQUIRE_LLVM=1` when actual AOT comparisons must not skip for a missing LLVM installation. The ESP-specific C parser harness also needs the pinned ESP-IDF cache; it reports a skip when that cache is absent. Test scripts limit concurrent files to two so simultaneous native builds do not starve socket tests with real deadlines. Tests exercise actual localhost TCP/HTTP traffic, fragmentation/framing, bounded bodies, concurrent requests, request-time escaping, POST control, raw resource delivery, and cleanup. ESP32 firmware builds validate native linkage; use the example's separate upload command only when ready to test a connected board.
