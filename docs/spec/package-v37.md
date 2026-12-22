# SilicTS package v37

UVM37 uses magic `UVMb` and numeric format/minimum reader version 37. It
retains the v36 sections and replaces the two JSON documents a GUI package
carried for every widget with compiled binary records:

- each widget's style is an inline record in the widget table, not a JSON
  string constant;
- each native widget descriptor (the [UVM19](package-v19.md) section) is a
  binary configuration record, not a JSON object.

Every bootstrap entry that renders a display selects v37. Headless packages keep
their earlier versions. The compiler no longer produces direct-TSX (UVM1)
packages; compile the `main.ts` bootstrap that calls `render(App, { display })`.

## Why

Before v37 the runtime parsed every configuration JSON document when the package
loaded and again when the screen mounted, and the renderer parsed every style
JSON document at mount. Firmware therefore linked two JSON parsers (Rust
`serde_json` and C cJSON) only to read data the compiler had already validated.

The compiler now validates each style and configuration and writes it in its
final form, with colors resolved to RGBA bytes and enumerations to small
integers. The runtime checks each record once at load and keeps the bytes as
they are. The renderer decodes them straight into typed fields at mount.
Firmware builds contain no JSON parser for widgets.

## Widget table

Each widget entry is:

```text
u8  kind
u16 parent
u16 textConstant
u8[] styleRecord      (v37; earlier versions: u16 styleConstant)
```

## Style record

```text
u8 count              0..16
repeat count times:
    u8 tag            property id in bits 0..6; bit 7 selects f64 (ids 1..8 only)
    payload
```

Entries appear in strictly ascending property id, so a property appears at most
once. The longest valid record is 145 bytes.

| Id | Property | Payload | Range |
| --- | --- | --- | --- |
| 1 | `width` | u16, or f64 when bit 7 is set | 0..4096 |
| 2 | `height` | as above | 0..4096 |
| 3 | `flex` | as above | 0..4096 |
| 4 | `padding` | as above | 0..4096 |
| 5 | `gap` | as above | 0..4096 |
| 6 | `fontSize` | as above | 0..256 |
| 7 | `borderRadius` | u16 integer | 0..128 |
| 8 | `borderWidth` | u16 integer | 0..16 |
| 9 | `color` | R, G, B, A bytes | |
| 10 | `backgroundColor` | R, G, B, A bytes | |
| 11 | `borderColor` | R, G, B, A bytes | |
| 12 | `flexDirection` | u8: 0 `column`, 1 `row` | |
| 13 | `alignItems` | u8: 0 `flex-start`, 1 `center`, 2 `flex-end`, 3 `stretch` | |
| 14 | `justifyContent` | u8: 0 `flex-start`, 1 `center`, 2 `flex-end` | |
| 15 | `fontWeight` | u8: 0 `normal`, 1 `bold` | |
| 16 | `textAlign` | u8: 0 `left`, 1 `center`, 2 `right` | |

The compiler writes integer values as u16 and fractional ones as f64, which
must be finite. It resolves `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa` and the
supported color names to straight-alpha RGBA bytes. Font family references stay
in the [UVM27](package-v27.md) font reference table.

## Reactive styles

A style value the compiler cannot resolve statically (for example
`width: size.value + 100` or `backgroundColor: on.value ? 'navy' : 'gray'`)
is not stored in the record. It compiles to a pure property binding with
property code `16 + id` (17..32), using the property id from the table above.
The binding returns one typed number:

- ids 1..8: the dimension, with the static limits (bindings on Image, Progress
  and Slider `width`/`height` must return integer logical pixels 1..1024);
- ids 9..11: a color as a `0xRRGGBBAA` integer. Color string literals in the
  source, including conditional branches, are resolved at compile time; a
  computed color must be a number;
- ids 12..16: the choice index from the table above. A string expression is
  compared against the choices by the compiled binding.

Readers accept a style binding only for the same widget kinds as the static
property: `gap` and the flex properties on containers; `borderRadius`,
`borderWidth` and `borderColor` on View, Button and native controls;
`width`, `height` and `backgroundColor` on Image; and `width`, `height`,
`color` and `backgroundColor` on Progress and Slider. The compiler applies the
same kind rules as for static styles. Bindings share the ordinary binding budget
and purity rules.

When a binding's result changes, the runtime validates it and replaces that one
entry in the widget's record (inserting it in id order). It then increments a
per-runtime style revision and stores it on the widget. An out-of-range value is
a fatal binding failure, never a partial record. Renderers re-decode a widget's
style only when its revision changes. Rewriting an equal value changes neither
the record nor the revision.

## Native widget descriptors

The section keeps its position and its 4,096-descriptor limit. Each entry is:

```text
u16 widgetId
u16 recordLength      at most 8192
u8[recordLength] record
```

The combined record bytes are at most 128 KiB. A string inside a record is a
u16 byte length followed by that many UTF-8 bytes. Floating-point numbers are
little-endian f64 and must be finite.

| Kind | Widget | Record |
| --- | --- | --- |
| 6 | `TextInput` | string placeholder (≤1024); u16 maxLength 1..1024; u8 flags: bit 0 `password`, bit 1 `keyboard` |
| 7 | `Switch` | empty |
| 8 | `Checkbox` | string label (≤1024) |
| 9 | `Dropdown` | u8 count 1..32; that many nonempty strings (≤256, no line breaks) |
| 10 | `Calendar` | u16 minYear; u16 maxYear |
| 11 | `Chart` | u8 variant (0 line, 1 bar); f64 minimum; f64 maximum; u8 series 1..8; per series: string name (≤128), R, G, B bytes, u16 count 1..256, that many f64 points |
| 12 | `Gauge` | f64 minimum; f64 maximum; string label (≤256) |
| 13 | `ScrollView` | u8 direction: 0 `vertical`, 1 `horizontal`, 2 `both` |
| 14 | `TabView` | empty |
| 15 | `Tab` | string title (1..128) |
| 16 | `Canvas` | u8 mode (0 data rows, 1 `2d`); u16 capacity; for `2d` only, u16 width and u16 height |
| 17 | `Video` | u16 width; u16 height |

The semantic rules of [UVM19](package-v19.md), [UVM29](package-v29.md),
[UVM30](package-v30.md) and [UVM31](package-v31.md) are unchanged: year order,
increasing ranges within ±1,000,000,000, NUL-free text, Canvas capacity and
pixel limits, one Video per package, and so on. A record must be consumed
exactly; trailing bytes are rejected.

## Readers

The runtime keeps each validated record as the in-memory form and hands the same
bytes to the renderer. Hosts never convert records to text on the device.

Every reader (firmware, the desktop runtime and the GTK simulator) rejects GUI
packages older than v37 with an error that names UVM37; rebuild such packages.
No host parses JSON styles or configuration.

## Snapshots

Snapshots carry each widget's style record bytes with a revision number, and
control configuration records unchanged, in binary frames; see
[host protocol v1](host-protocol-v1.md). Firmware, the simulator and console
testers never convert them to text. Tools that print snapshots for people
(`silicts run --headless`, `tools/protocol.mjs`) decode records into objects.
Colors appear as `#rrggbb`, or `#rrggbbaa` when not opaque, so a source color
name such as `navy` reports as `#000080`.

## Native bindings shipped with v37

The same release removes JSON from native results and arguments. These are
binding versions, not package layout, but packages built before it must be
rebuilt:

- `silicts.fs.stat`, `silicts.fs.readdir` and `silicts.audio.encoded.info` exist
  only as version 2, returning typed native data.
- Network metadata (`silicts.wifi.wait`, `silicts.net.info` and the TCP, HTTP,
  UDP and TLS `info` calls) is version 2 typed data. `silicts.wifi.start` is
  version 4: it only joins a network and takes the SSID, password, timeout and
  power-save mode as separate typed arguments. `silicts.wifi.startAccessPoint`
  is version 2 and takes the SSID, password, channel and client limit;
  `silicts.tls.listen`, `silicts.tls.connect`, `silicts.tls.httpListen` and
  `silicts.http.respondStart` are version 2 with typed arguments.
- `uvm.resource.info` is version 2 typed data.

Older binding versions are rejected when the package loads.
