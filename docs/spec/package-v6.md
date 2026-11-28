# Retained visibility and Progress widgets: package v6

Status: experimental uVM desktop contract. This extends [package v5](package-v5.md) with reactive visibility on non-root Views and numeric Progress widgets. Rust evaluates every binding. The renderer receives Boolean and numeric property values; it never evaluates application expressions. The [Smart Hub guide](../smart-hub-guide.md) describes the application workflow.

[Package v7](package-v7.md) adds `serial.onData(buffer => { ... })` and immutable byte buffers while retaining this format unchanged for applications without the new API. Legacy `onReadable`/`read()` FIFO semantics remain supported.

## Header and compatibility

V6 uses ASCII `UVM6`, format version `6`, and native ABI `6`. All three must agree. The existing 16-byte little-endian header retains payload length and CRC-32/ISO-HDLC; the checksum includes the new tables. No new VM instructions are introduced.

The maximum entire v6 file is 8 MiB. As in v5, the header plus the application prefix before the asset-count field must fit within 1 MiB. Asset pixels retain their separate 4 MiB aggregate limit. The new suffix follows the complete v5 payload and is bounded by the record-count limits below. UVM1 through UVM4 retain their 1 MiB file limit; UVM5 retains its encoding and limits. Reject trailing bytes, unsupported tags, invalid references, and malformed lengths/checksums before execution.

Bootstrap entries using `View.visible`, `Progress`, or the new border/font/alignment styles select UVM6. Entries without those features retain the appropriate earlier format, including UVM5 for bundled images. Legacy direct exported-`App` TSX does not support these properties or styles. Existing application metadata, UARTs, exception handlers, assets, and image references keep their earlier layouts. UART, exception-handler, asset, and image-reference counts are present in the v6 prefix even when zero.

Existing widget records remain 7 bytes. Kind 4 is Progress and is valid only in v6; kinds 0 through 3 retain their meanings. Progress text must be the empty string. A Progress widget requires an earlier View parent and cannot own children, a click event, or a text binding. Widget 0 remains the root View, and the existing display-presence rule still applies.

## Payload suffix

After the complete v5 payload, append these two tables in order.

### Property bindings

A u16 property-binding count is followed by 5-byte records:

| Field | Encoding and validation |
| --- | --- |
| Widget | u16 existing widget ID |
| Property | u8: 0 = visible, 1 = value |
| Function | u16 existing function ID |

Property 0 targets only a non-root View. Property 1 targets only a Progress widget. Reject other property tags, the root as a visibility target, incompatible widget kinds, duplicate bindings, or invalid function/widget references. Each supported target has at most one binding for its property.

The old text-binding table remains unchanged and still targets only Text or Button. Its count plus the property-binding count must be at most 4096. This is one combined quota, not 4096 records for each table.

### Progress descriptors

A u16 descriptor count, at most 4096, is followed by 3-byte records:

| Field | Encoding and validation |
| --- | --- |
| Widget | u16 existing Progress widget ID |
| Variant | u8: 0 = bar, 1 = ring |

Every Progress widget must have exactly one descriptor and exactly one value binding. Other widget kinds must have no Progress descriptor. Reject duplicate descriptors, missing descriptors/bindings, invalid IDs, or unsupported variants. The variant is immutable; reactive updates change only the numeric value.

## Binding execution and validation

All three property types use the existing function verifier and reactive dependency tracking. Binding functions cannot contain STORE_STATE, LOG, GPIO_READ/WRITE, SERIAL_READ/WRITE, NEW_ERROR, THROW, or LOG_ERROR, including in unreachable instructions. Existing pure scalar operations and Error property/type-test instructions remain available. Register initialization is checked along reachable control-flow paths.

At mount/reset, allocate the complete static widget tree, run startup, and evaluate all text and property bindings. Views are visible by default. A visibility-bound View begins with an internal true value; its evaluated binding determines the initial snapshot. Progress begins internally at zero and receives its initial value from its required binding. Explicit constant properties also compile to binding functions and are evaluated at mount/reset.

Binding result requirements are strict:

| Property | Accepted result |
| --- | --- |
| text | Existing scalar display conversion for Text/Button |
| visible | Boolean true or false, with no truthiness conversion |
| value | Finite number from 0 through 100 inclusive; fractional values are allowed |

Progress values are not clamped. Wrong types, NaN, infinities, or values outside 0..100 cause an uncatchable runtime panic with `failure.phase: "binding"`. The failure identifies the binding function and its executed RETURN instruction. Normal panic cleanup releases active widgets/state/subscriptions/native resources and unsent serial TX; bounded logs and failure metadata remain available. Partial property changes must never appear in a healthy reply. See [v4 lifecycle](package-v4.md#panic-snapshots-and-lifecycle).

Events execute before one dependent-binding flush. Text, visibility, and Progress bindings share the same per-command instruction budget and `bindingsEvaluated` metric. Every binding records the states actually read; subsequent evaluation replaces its dependency set. Unaffected bindings are skipped. Evaluated properties emit updates only when their stored property value changes, except that mount/reset reports all initial binding values. String-content accounting continues to cover text updates; Boolean/numeric updates add no string content.

## Visibility and input

Visibility is a retained property, not a structural edit. Hiding a View excludes its subtree from rendering/layout and user input while retaining widget IDs, application state, bindings, subscriptions, and native widget identity. Hidden bindings continue to respond to relevant state changes. A later reveal displays current values without rerunning startup or remounting that subtree. Visibility changes do not release GPIO, UART, or immutable image assets.

A View's own Boolean value and its effective visibility are distinct: a child with `visible: true` is still hidden beneath a false ancestor. The root cannot have a visibility binding.

For `click WIDGET_ID`, Rust first requires a healthy mounted application and a valid Button handler, then walks that Button's parent chain through the root. If any ancestor View has false visibility, the command returns a normal command error before executing the handler. It does not fault the application, change state, or run binding functions; per-command instruction and binding-evaluation counts remain zero. Renderer-side hiding alone is not sufficient enforcement.

A running handler may hide its own page. It finishes normally, and visibility takes effect during the following binding flush. Subsequent clicks on that hidden subtree are rejected. Visibility does not suppress an independent UART callback or other already-supported application event source.

## Snapshots and typed updates

Only Views with visibility bindings gain a `visible` field. Unbound Views, including the root and all Views from older formats, keep their earlier record shape and have an own visibility value of true; a hidden ancestor still hides its descendants. Every Progress record includes a numeric `value` and a string `variant` (`"bar"` or `"ring"`) alongside its ordinary id/parent/text/style fields.

For example, these are fragments of a snapshot; hidden widgets remain in its widget table:

```json
{
	"widgets": [
		{ "id": 2, "kind": "View", "parent": 0, "text": "", "style": "{}", "visible": false },
		{ "id": 7, "kind": "Progress", "parent": 2, "text": "", "style": "{\"width\":160,\"height\":12}", "value": 64, "variant": "bar" }
	],
	"updates": [
		{ "id": 2, "property": "visible", "value": false },
		{ "id": 7, "property": "value", "value": 64 }
	]
}
```

Updates retain the `{id, property, value}` envelope. `text` values are strings, `visible` values are Booleans, and Progress `value` updates are numbers. No string parsing or application-expression evaluation is needed in the renderer. View visibility updates never target Text, Button, Image, Progress, or the root; value updates target only Progress. Snapshot property values and the listed updates must agree. `widgetCount` includes retained hidden widgets, and subscriptions include their bindings.

An ordinary `snapshot` clears per-command updates/metrics and reports current properties. Reset recreates initial application state and evaluates the bindings again. Disposal and panic release active widgets, including hidden pages and Progress objects, under the existing lifecycle. Immutable asset metadata and the read-only `assets` command remain unchanged; fetching assets preserves typed updates just as it preserves logs, serial TX, metrics, and failure status.

## Compiler, renderer, and style responsibilities

The compiler accepts `visible={booleanExpression}` on non-root Views and `Progress` with a required numeric `value`, optional static `variant`, and static style. The default variant is bar. Supported source expressions retain the existing restricted TypeScript subset; runtime values are checked independently even when TypeScript accepts their types.

Progress styles support width, height, color for the filled portion, and backgroundColor for the track. Compiler defaults are 160x12 logical pixels for a bar and 96x96 for a ring; explicit axes must be integers from 1 through 1024. Styles and variants remain static. Border radius/width/color, font weight, and text alignment likewise remain compiler/renderer features rather than new dynamic VM properties; their widget applicability and bounds are defined in the [style guide](../smart-hub-guide.md#progress-and-styles).

Rust validates bounded style JSON syntax and nesting, not CSS names, per-widget style keys, layout, or drawing geometry. The compiler and renderer validate their supported style names and values. The native renderer applies confirmed visibility changes to existing widget objects and redraws Progress from the supplied number; it must not reconstruct pages on navigation or evaluate application expressions. Native page hiding also removes the hidden subtree from layout. These desktop widgets do not establish LVGL rendering parity, display-driver support, hardware timing, or ESP32 memory usage.
