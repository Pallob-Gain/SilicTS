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

The `@jsxImportSource` comment selects HTML semantics. JSDoc supplies types in `.jsx`; use ordinary types in `.tsx`. A component is a synchronous named function that returns a streaming template. Import nested components from other marked HTML modules. Fragment syntax is supported. The [dashboard](../examples/wifi-server/app.jsx) and its [Metric component](../examples/wifi-server/components/metric.jsx) demonstrate composition.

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

A writer implements `write(chunk: string): Promise<void>`. The renderer awaits each write, allowing network capacity to govern output. It does not construct a virtual DOM or concatenate the whole page. Individual renderer chunks contain at most 256 UTF-16 code units, preserving surrogate pairs, and at most 1 KiB UTF-8. HTTP responses coalesce these small chunks in a buffer capped at 4 KiB, awaiting network progress when full and flushing on end; explicit `response.flush()` is also available. Static markup remains compiled constants; raw CSS/images use the packaged resource store.

Short dynamic values that need no escaping go directly to the writer. Escaping processes bounded Unicode spans rather than individual UTF-16 units; each temporary escape window is bounded, and its expanded output still uses the same writer limits. Output remains sequential and waits for backpressure before advancing.

Props are copied to a bounded plain JSON snapshot before the first write. The snapshot allows at most 16 KiB, nesting depth eight, and 256 JSON values. Pass plain records/arrays/scalars. Device handles, functions, cyclic data, and accessors are not render props; unsupported managed values retain the underlying runtime's fatal JSON policy.

Snapshot creation checks the bounds of internally serialized JSON before using native JSON parsing to create the copy. These snapshot checks throw application errors; global runtime resource limits, including limits reached during serialization, remain fatal. Untrusted HTTP request bodies continue to use the recoverable request parser. This avoids a source-level byte parser on each rendered page while retaining the same snapshot limits.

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
