# HTML rendered on the device

SilicTS can compile marked `.jsx` and `.tsx` modules into functions that stream HTML when a request arrives. On ESP32, those functions execute as LLVM-generated native code. The browser receives HTML and applies layout and CSS. Neither the simulator nor the device evaluates JSX source at runtime.

HTML SSR is separate from retained LVGL display widgets. Import HTML rendering from `@silicts/ssr`; keep device-display components under `@silicts/ui`. Literal text and attributes are escaped during compilation and combined into bounded static chunks. Dynamic expressions retain request-time evaluation and escaping.

## Components and request data

```jsx
/** @jsxImportSource @silicts/ssr */
/** @param {{name:string,led:boolean}} props */
export function App(props) {
	return <html lang="en">
		<head><title>{props.name}</title><link rel="stylesheet" href="/styles.css" /></head>
		<body>
			<h1>{props.name}</h1>
			<p>LED: {props.led ? 'on' : 'off'}</p>
			<form method="post" action="/led"><button type="submit">Toggle</button></form>
		</body>
	</html>;
}
```

The `@jsxImportSource` comment selects HTML semantics. JSDoc supplies types in `.jsx`; use ordinary types in `.tsx`. A component is a synchronous named function that returns a streaming template. Import nested components from other marked HTML modules. Fragment syntax is supported. The [dashboard](../examples/wifi-server/src/app.jsx) and its [Metric component](../examples/wifi-server/src/components/metric.jsx) demonstrate composition.

Gather live data in an asynchronous route handler, then pass plain data to the component:

```ts
app.get('/', async (request, response) => {
	await response.render(App, { name: 'My ESP32', led: led.read() });
});
```

Every invocation evaluates those props and renders the page for that request. `response.render()` adds a doctype, sets HTML content type, streams the template, and ends the response. If a later request observes different hardware values, its HTML changes.

## Streaming and standalone writers

```ts
import { render, renderFragment } from '@silicts/ssr';

await render(App, props, writer);         // includes <!doctype html>
await renderFragment(Card, props, writer); // no doctype
```

A writer implements `write(chunk: string): Promise<void>`. The renderer awaits transport writes, allowing network capacity to govern output. It does not construct a virtual DOM or concatenate the whole page. Individual renderer chunks contain at most 256 UTF-16 code units, preserving surrogate pairs, and at most 1 KiB UTF-8. HTTP responses coalesce these small chunks in a buffer capped at 4 KiB, awaiting network progress when full and flushing on end; explicit `response.flush()` is also available. Static markup remains compiled constants; raw CSS/images use the packaged resource store.

A compiled template joins static markup with the short text, numbers and ordinary
attributes around it, and passes the result to the writer in chunks of up to 256
code units. This applies to every writer. A component, list, template or function child, a URL
attribute, a value that needs escaping or does not fit, and any expression that
could throw first hand over all earlier output. An error therefore still follows
exactly the markup before it, and a pending write still stops rendering.

Writers may also implement `tryWrite(chunk: string): boolean`. Returning true means
the **complete chunk** was accepted synchronously into bounded storage; returning
false must consume **none** of it. The renderer calls and awaits ordinary `write`
when this optional method is absent or returns false. A rejected or pending write
prevents later output from overtaking it. Keep `tryWrite` synchronous, bounded, and
free of pending transport operations; it must never start a background write and
return true as a substitute for backpressure. The normal `write` API remains
Promise-based.

HTTP `Response` implements this fast path after its headers have started and while
no other response write is pending. It writes UTF-8 directly into the existing
4 KiB buffer, avoiding a temporary Buffer and an already-settled Promise for each
small chunk. Full buffers and the existing 50 ms flush deadline fall back to the
awaited path. `end()` still flushes the remaining bytes. The compiler skips unnecessary awaits
only for synchronously accepted chunks; escaping, URL checks, props snapshots,
and plain custom writers retain their existing contracts.

HTTP `Response` opts into SSR coalescing through its `coalesce: true` writer hint.
`render()` and `renderFragment()` check this hint once and combine the chunks of
adjacent templates before calling that writer. Custom writers receive each template's
chunks directly unless they explicitly set `coalesce: true`. The coalescer keeps at most 256 UTF-16 code units (at most
768 UTF-8 bytes) in one pending string, then forward a bounded chunk. This avoids
entering the HTTP writer separately for every short text value or attribute.
The pending string flushes when the next token exceeds the capacity, when the
next write observes the 50 ms deadline, or when the template completes. A slow
downstream write is awaited before producing further output. This does not add
a whole-page allocation or cache, and direct `write()`, `child()`, and
`attribute()` calls retain their writer behavior. A producer paused without
issuing another write does not create a background flush timer.

Short dynamic values that need no escaping join the current chunk. Escaping processes bounded Unicode spans rather than individual UTF-16 units; each temporary escape window is bounded, and its expanded output still uses the same writer limits. Output remains sequential and waits for backpressure before advancing.

Props are copied into an isolated, bounded in-memory snapshot before the first write. Snapshot binding version 2 preserves the successful result's source types: ordinary numbers retain NaN, infinities and negative zero; native numeric scalars retain their exact kind and bits. Undefined fields and array entries remain undefined. Plain record data descriptors, property order and the ordinary/null-prototype marker are preserved. Repeated references are copied independently, so later source mutations cannot alter a pending request.

The snapshot permits plain records, arrays and supported scalars. It rejects class instances, custom prototypes, accessors, functions, symbols/BigInt, device handles and named array metadata instead of silently stripping or converting them. Known unsupported types produce compile-time diagnostics at render, renderFragment, Response.render or the native snapshot boundary. Generic or structurally erased origins are checked by the existing bounded snapshot preflight. Getters and toJSON are never invoked. Legacy sparse-array holes are preserved defensively; strict source still prohibits creating holes.

Limits remain 16 KiB of charged data, nesting depth eight from root depth zero, and 256 values including containers, checked before destination allocation. Strings, keys and punctuation retain their escaped UTF-8 JSON-equivalent cost without constructing JSON text. Every own field counts, including non-enumerable and undefined fields. Undefined values and holes cost nine bytes, negative zero costs two, and other numeric values use their display-token length. Request limit failures become application Errors; unsupported runtime representations, cycles, the hard 32-level traversal limit and global allocation limits remain fatal. These costs bound a typed snapshot; values are never serialized or deserialized.

The copy uses a synchronous allocation scope that starts from the registry's conservative managed-value storage bound (scanning only when none is current) with conservative growth accounting; exact rescans near pressure or quota boundaries preserve the runtime budget. This scope does not run application callbacks or poll native completions. Both the source and copy remain charged while retained, including active frames and other runtime storage.

Untrusted HTTP bodies use the separate recoverable request parser. Recompile programs to use snapshot binding version 2; runtimes reject version 1 rather than interpret its former JSON-normalizing behavior as type-preserving.

On ESP32 firmware, the snapshot engine is linked only when its native import is selected (`ssr` feature); host runtimes retain support even without default Cargo features. The [repeatable snapshot fixture](../tests/fixtures/ssr-snapshot-benchmark/README.md) checks isolation and output equality for dashboard and near-limit props.

For lists, use lazy `each`:

```jsx
/** @jsxImportSource @silicts/ssr */
import { each } from '@silicts/ssr';
/** @param {{items: {name:string}[]}} props */
export function List(props) {
	return <ul>{each(props.items, item => <li>{item.name}</li>)}</ul>;
}
```

`each()` permits at most 128 entries and renders one item at a time. JSX children built with `.map()` are rejected in this subset.

## HTML rules

Text and attribute values are escaped. Boolean attributes follow HTML presence/absence semantics; void tags do not receive closing tags. `className` and `htmlFor` map to `class` and `for`. Significant text whitespace, including `pre` and `textarea`, is preserved. Conditional child expressions and fragments stream through the same writer.

URL attributes accept supported local/relative and HTTP(S) values; executable schemes such as `javascript:` are rejected. Rendering does not offer raw HTML injection. Inline event attributes, `srcdoc`, `style`, `srcset`, `dangerouslySetInnerHTML`, and `http-equiv` are rejected. Use external stylesheets. Inline script/style elements, SVG/MathML JSX, custom tags, spread attributes, recursive render helpers, asynchronous components, and hydration are not implemented. An original SVG file can still be packaged and served as an image resource.

An optional browser script can enhance the rendered page without a framework or hydration:

```jsx
<script src="/dashboard.js" defer></script>
```

This is the only supported script form: an empty body, literal `src`, and enabled literal `defer`. The path must begin with one `/` and contain ordinary ASCII filename segments; remote URLs, traversal segments, percent escapes, query strings, fragments, dynamic expressions, and extra attributes are rejected. Package the file under `public/` and serve it through an explicit resource route. The browser executes this JavaScript after parsing the initial server-rendered page; it can use DOM operations and `fetch` to update device state from HTTP APIs. Keep ordinary forms as a fallback when JavaScript is disabled. Device code does not evaluate the browser script.

Render modules are data-only: synchronous named components, const data, supported scalar helpers, nested components, and `each`. Hardware/network access, mutation, and unbounded loops belong in request handlers. This restriction keeps rendering predictable and prevents hidden I/O in a component helper.

The [networking guide](networking-guide.md) describes server APIs and the [Wi-Fi example README](../examples/wifi-server/README.md) provides runnable build commands. Interpreter and actual LLVM tests cover escaping, nesting, whitespace, props snapshots, backpressure, reset, and total HTML output larger than 64 KiB.

## Measuring the producer

With the host LLVM toolchain and release runtime already built, run:

```powershell
node tools/benchmark-ssr.mjs out/ssr-benchmark
```

This compiles the dashboard JSX at LLVM O2, renders into a bounded sink, discards
two warmup samples, and records ten render times plus their median in
`out/ssr-benchmark/results.json`. It also records the package size, output length,
and chunk count. Run the same command into separate directories before and after
a change. The benchmark excludes HTTP, radio, and flash access and does not
predict ESP32 request latency. More generated fast-path instructions can increase
the package size while reducing Promise scheduling and temporary allocations;
evaluate both fields when comparing builds. Hardware measurements should include
initial HTML, a small JSON route, and static resources to separate rendering from
transport costs.

The runtime also reuses its retained-storage total across operations that cannot
grow the managed heap, within one synchronous invocation. Calls and potentially
mutating operations invalidate that total; quota failures recheck the exact
current heap before rejecting. Active register strings and allocation checks
remain bounded as before. This reduces repeated scans of unrelated SDK objects
when rendering in an application with networking libraries loaded.

### ESP32-S3 measurements

On the connected Hosyond ESP32-S3 board at 240 MHz, sequential requests to the
same combined networking diagnostic application produced these medians (three
samples per route). The dashboard HTML was approximately 2.3 KiB; the CSS was
3,614 bytes. Timings include request handling and transmission to the host.

| Implementation | JSON status | SSR HTML | Static CSS |
| --- | ---: | ---: | ---: |
| Initial combined application | 964.9 ms | 18,038.3 ms | 1,172.8 ms |
| Invocation-local retained-storage cache | 741.8 ms | 12,021.7 ms | 865.0 ms |
| Cache plus HTTP writer coalescing | 739.6 ms | 8,775.0 ms | 857.8 ms |

HTML response time improved by about 51%, but **8.8 seconds is still slow**;
this does not establish production-ready rendering performance. The retained
runtime services and HTTP writer remain optimization targets. A pure counting
sink on the same combined firmware improved from about 2.27 seconds to
0.99 seconds with accounting caching. Coalescing adds overhead to such a trivial
sink, so it is an opt-in writer capability enabled by HTTP `Response` rather
than a default for every renderer.

This diagnostic firmware includes HTTP/HTTPS, WebSockets/WSS, UDP, a TLS echo
listener, and the public test certificate fixtures. Its live SDK objects,
listeners, and TLS memory differ from a normal Wi-Fi dashboard or the standalone
host counting-sink benchmark. Compare like-for-like builds and routes; do not
attribute that difference to transport alone. Device measurements are recorded
under `out/web-combined-device-timing.json`,
`out/web-combined-device-cache-timing.json`, and the corresponding diagnostic
logs in the development checkout; generated benchmark artifacts are not
committed.

The final normal Wi-Fi dashboard was also measured separately on the same board:
JSON status **457.0 ms**, SSR HTML **4,951.5 ms**, and static CSS **526.8 ms**
(three-sample medians, `out/web-dashboard-final-timing.json`). That firmware
selects only Wi-Fi, HTTP, and WebSocket support; it omits GUI, UDP, TLS listeners,
and certificate fixtures. Its smaller live SDK and protocol state means these
figures are **not** a direct before/after comparison with the 18-second combined
diagnostic baseline. Initial HTML still takes about five seconds; subsequent
dashboard updates use the WebSocket channel or HTTP API fallback without
rendering the whole page again.
