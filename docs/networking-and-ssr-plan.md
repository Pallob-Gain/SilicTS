# Networking and server-side rendering milestone

The first networking/SSR milestone implements Wi-Fi, TCP, HTTP, routing, HTML rendering, and raw web resources. The current API contract and limits are in the [networking guide](networking-guide.md), [SSR guide](ssr-guide.md), and [Wi-Fi server example](../examples/wifi-server/README.md). This document records the design and milestone boundaries; it does not claim physical board validation.

## Build and request flow

```mermaid
flowchart TD
    Source["main.ts + app.jsx + SDK source"] --> Frontend["Module checking + HTML JSX lowering"]
    Frontend --> Package["Verified .uvm package"]
    Package --> LLVM["LLVM AOT"]
    LLVM --> Firmware["Native ESP32 routes and render functions"]
    Files["public/: original CSS and image bytes"] --> Pack["Raw resource manifest"]
    Pack --> Flash["Embedded package or external flash partition"]
    Browser["Browser"] -->|HTTP request| Handler["Gather device data for this request"]
    Firmware --> Handler
    Handler --> Render["Stream escaped HTML from App(props)"]
    Render --> Writer["Await bounded network writes"]
    Flash -->|Static file requests| Writer
    Writer --> Browser
```

Dynamic JSX expressions execute for each request. The browser receives rendered HTML, then performs layout and CSS styling. The example retains ordinary links and POST/redirect/GET forms when JavaScript is disabled. An optional deferred browser script keeps client state and uses JSON APIs to update the LED and metrics without downloading the page again. It is progressive enhancement, not component hydration or a browser UI SDK. HTML rendering is independent of retained LVGL display widgets.

## Milestones

| Stage | Delivered scope | Validation boundary |
| --- | --- | --- |
| M1: transport | Opaque dynamic handles, Wi-Fi AP/station lifecycle/events, TCP connect/listen/accept/read/write/close | Real desktop sockets and native ESP32 integration; desktop Wi-Fi is explicitly simulated |
| M2: HTTP | Bounded request parsing, streamed responses, routing/middleware, JSON/forms, timeout/error cleanup | Fragmentation/framing, concurrent requests, disconnects, errors, and reset tests |
| M3: rendering/resources | Marked JSX/TSX, synchronous components, escaped HTML, lazy lists, bounded writers, embedded/external raw files | Interpreter/actual LLVM comparisons, resource integrity and bounded reads |
| M4: example | ESP32 dashboard, GPIO form control, JSON status, CSS/image routes, build/run/upload commands | Desktop HTTP integration and ESP32 firmware compilation/linking; physical tests remain separate |
| M5: networking extensions | WebSocket server upgrades, verified TLS streams, HTTPS/WSS, and bounded IPv4 UDP | Real local protocol peers, certificate/error/lifecycle tests, firmware linkage and separate device probes; see [protocol guide](network-protocols-guide.md) |
| M6: outbound networking | Bounded IPv4 hostname lookup and HTTP/HTTPS clients with streaming response framing | Interpreter/LLVM peers, native DNS lifecycle harnesses, malformed responses, TLS identity and total deadlines; see [DNS](dns-guide.md) and [HTTP clients](http-client-guide.md) |

The [feature tracker](feature-status.md) separates partial subsets and future APIs. WebSocket clients, IPv6, authentication/session middleware, general DNS record queries, hydration, and React/Express compatibility remain outside this milestone.

## Next networking work

The following bounded APIs implement the next networking milestone. Their current contracts and exclusions are documented in the [protocol guide](network-protocols-guide.md).

- [x] **WebSockets:** Server HTTP upgrades, bounded text/binary messages, fragmentation, ping/pong, and close. No client API or compression extensions.
- [x] **TLS:** Verified streams with explicit CA/name/time checks, server certificate/key configuration, and HTTPS/WSS integration. No mutual client-certificate authentication or automatic time synchronization.
- [x] **UDP:** IPv4 unicast send/receive, peer addresses, bounded buffers, truncation reporting, timeouts/cancellation, and close/reset cleanup. No multicast or IPv6.
- [x] **Hostname lookup:** Public IPv4 lookup, hostname TCP/TLS connections, bounded resolver workers/slots and timeout/reset cleanup. TLS validates the original peer name. No IPv6, IDN or general DNS record API; see [DNS guide](dns-guide.md).
- [x] **HTTP/HTTPS clients:** Separate executable SDK entry points with bounded requests, streamed responses, total deadlines and verified HTTPS. No redirects, connection pooling, cookie jar or automatic decompression; see [HTTP client guide](http-client-guide.md).

These additions use the existing async native bridge and support desktop testing and ESP32 firmware. The separate [real-thread SDK](thread-guide.md) does not change network callback ownership.

## Boundaries

- Executable TypeScript packages own public APIs, routing, middleware, and rendering helpers. Trusted declarations describe small native operations. The compiler resolves modules and generic calls; it does not contain Wi-Fi option handling or route-specific switches.
- The HTML compiler lowers marked JSX to asynchronous streaming closures before ordinary checking/compilation. It does not evaluate application source, construct a runtime DOM, or concatenate a full page.
- Network tasks receive copied scalar/string/buffer arguments and opaque identity tokens. They queue owned results. Promise settlement and callbacks run on the application runtime's owner thread.
- The desktop provider polls real nonblocking sockets; native worker use is bounded. ESP32 uses ESP-IDF Wi-Fi/lwIP and its native HTTP server, with asynchronous request ownership. Native tasks never receive managed callbacks or objects.
- Reset, disposal, panic, and server/socket close release resources and invalidate old completions. Slow peers and capacity limits must not silently allocate unbounded queues.
- HTTP framing remains unambiguous. Unsupported chunked request bodies and conflicting headers are rejected; response streaming and eligible keep-alive reuse are supported.
- Raw files retain their original bytes. `--public-dir` selects the source directory; `--assets embedded|external` selects packaging. Runtime reads and writes are bounded. External generated sidecars remain immutable during a mount.
- Hardware setup stays in handlers/startup; HTML components receive a bounded plain-data snapshot. Native source errors and recoverable I/O rejections follow catch/finally, while fatal resource/invariant traps retain mandatory host cleanup.

## Real threads remain separate from networking async

`async` suspends a continuation; it does not create an application thread. Native network tasks can perform work while the application owner waits. No public thread API, shared managed heap, Arc/Mutex wrapper for arbitrary TypeScript objects, or implicit callback migration is introduced here.

The explicit thread milestone now implements worker startup/termination, independent runtime state, bounded message passing, copied bytes, synchronization and asynchronous joining. Network and hardware capabilities remain on their owning runtime; they cannot be captured by an application worker. A Rust `Arc<Mutex<T>>` alone would not make the existing reference-counted managed object graph safe to share. See the [thread guide](thread-guide.md) for the supported ownership contract.

## Evidence

- [Desktop native socket/HTTP implementation](../runtime/src/network_host.rs)
- [ESP32 networking adapter](../platforms/esp32s3/main/uvm_network.c)
- [Compiled networking SDK tests](../tests/network.test.mjs) and [actual LLVM comparisons](../tests/network-aot.test.mjs)
- [UDP/TLS/HTTPS integration](../tests/network-transports.test.mjs) and [WebSocket/WSS protocol tests](../tests/websocket.test.mjs), including interpreter and LLVM execution
- [Streaming HTML tests](../tests/ssr.test.mjs) and [actual LLVM rendering](../tests/ssr-aot.test.mjs)
- [Complete dashboard tests](../tests/wifi-server.test.mjs)
- [Native async ownership contract](native-async-guide.md) and [UVM15 package contract](spec/package-v15.md)
