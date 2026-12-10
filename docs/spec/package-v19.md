# UVM19: native widgets

UVM19 retains the UVM18 instruction set and native ABI. It adds native GUI widget kinds, typed reactive property bindings, and a configuration section. Applications compile to the same `.uvm` intermediate package and LLVM AOT machine code. Native widget interaction uses the common runtime callback boundary in both interpreter and AOT execution.

The header magic is `UVMJ`; format and minimum runtime version are both `19`. Length and CRC32 continue covering the payload. Earlier versions keep their existing binary layouts and semantics. UVM19 packages with no native widget descriptors remain loadable when the runtime's `native-widgets` feature is disabled; packages containing native widgets produce an explicit unsupported-feature error.

## Native widget section

After the UVM17 display orientation record (UVM18 added no payload section), append:

```text
u16 descriptorCount
repeat descriptorCount times:
    u16 widgetId
    u32 utf8ByteLength
    u8[utf8ByteLength] configurationJson
```

[UVM37](package-v37.md) replaces each JSON document with a binary record of the same normalized fields and a u16 length; firmware reads only that form.

All integers are little endian. Counts are limited to 4,096 descriptors, each JSON document to 8,192 bytes, and their combined UTF-8 storage to 128 KiB. The reader checks lengths before allocating. Every native widget has exactly one descriptor. Descriptors targeting earlier widget kinds, unknown kinds, duplicate IDs, missing descriptors, malformed JSON, unknown configuration fields, and invalid field types are rejected.

| ID | Kind | Required normalized configuration |
| --- | --- | --- |
| 6 | `TextInput` | `{ placeholder, maxLength, password, keyboard }` |
| 7 | `Switch` | `{}` |
| 8 | `Checkbox` | `{ label }` |
| 9 | `Dropdown` | `{ options: string[] }` |
| 10 | `Calendar` | `{ minYear, maxYear }` |
| 11 | `Chart` | `{ variant, minimum, maximum, series: [{ name, color, points: number[] }] }` |
| 12 | `Gauge` | `{ minimum, maximum, label }` |
| 13 | `ScrollView` | `{ direction }` |
| 14 | `TabView` | `{}` |
| 15 | `Tab` | `{ title }` |

IDs 0–5 remain `View`, `Text`, `Button`, `Image`, `Progress`, and `Slider`. The root remains a `View`. Earlier parents must be `View`, `ScrollView`, `TabView`, or `Tab`. A `TabView` requires 1–16 immediate `Tab` children; a `Tab` must be directly inside a `TabView`. Native widgets use configuration and value fields rather than the legacy text field, which must be empty.

The SDK supplies defaults before serialization. The reader validates the normalized object:

- `TextInput`: placeholder at most 1,024 UTF-8 bytes; integer `maxLength` 1–1,024 Unicode scalar values; boolean `password` and `keyboard`. Input text has an additional 4,096-byte bound. NUL is forbidden.
- `Checkbox`: label at most 1,024 UTF-8 bytes, without NUL.
- `Dropdown`: 1–32 nonempty options, each at most 256 UTF-8 bytes, without NUL or line breaks.
- `Calendar`: ordered integer years within 1900–2100. Dates are exactly `YYYY-MM-DD` and validated for month lengths and leap years.
- `Chart` and `Gauge`: finite, increasing `minimum`/`maximum` within ±1,000,000,000. Gauge labels are at most 256 UTF-8 bytes without NUL.
- `Chart`: variant `line` or `bar`; 1–8 series, each with a name of at most 128 UTF-8 bytes, color `#RRGGBB`, and 1–256 finite numeric points. Points may lie outside the viewport range; the renderer clips them.
- `ScrollView`: direction `vertical`, `horizontal`, or `both`.
- `Tab`: nonempty title of at most 128 UTF-8 bytes without NUL.

## Property bindings

The existing property binding section accepts additional IDs. UVM19 permits separate bindings on one widget, but rejects duplicate bindings for the same property.

| ID | Property | Widget kinds | Returned value |
| --- | --- | --- | --- |
| 0 | Visible | Non-root layout containers | Boolean |
| 1 | Value | Progress, Slider | Finite number 0–100 |
| 2 | Enabled | Button, Slider, TextInput, Switch, Checkbox, Dropdown, Calendar, TabView | Boolean |
| 3 | Checked | Switch, Checkbox | Boolean |
| 4 | Selected | Dropdown, TabView | Integer index in the configured options/tabs |
| 5 | InputText | TextInput | Bounded string |
| 6 | Date | Calendar | Valid bounded date string |
| 7 | ChartData | Chart | Numeric array for one series, or array of numeric arrays |
| 8 | GaugeValue | Gauge | Finite number within the configured range |

Each value-bearing native widget requires its matching value binding. ChartData is optional: without it, configuration `series[].points` supplies the dataset. Dynamic chart data must have exactly the configured series count, with 1–256 finite numeric values per series. The public SDK uses an array of arrays consistently. Owned native widget values share a separate aggregate 128 KiB storage bound, including dynamic text and chart points. Reactive binding failure follows the normal panic/cleanup path.

Bindings retain the ordinary purity checks, including transitive helper calls. Only a ChartData binding may additionally use `VALUE_OP ARRAY` (5) and `PUSH` (6) to construct its result. The verifier tracks freshly created array registers through moves and control-flow intersections; `PUSH` must target an array allocated in that binding. Mutation of preexisting containers remains forbidden. This does not authorize effects in called helpers or other bindings.

## Input protocol and snapshots

Native controls reuse the event table. `TextInput`, `Switch`, `Checkbox`, `Dropdown`, `Calendar`, and `TabView` callbacks take exactly one argument with no captures, implicit receiver, or rest parameter. Synchronous and asynchronous callbacks use the same existing execution paths. Native input never invokes application code from a rendering callback or worker thread: the renderer queues owned input for the runtime owner.

```text
input 12 "A name with spaces"
input 18 true
input 23 2
input 31 "2026-11-29"
```

The command payload is JSON, limited to 8,192 bytes before parsing. Only strings, booleans, and finite numbers are accepted; kind-specific validation follows. Strings preserve JSON escapes. TextInput expects a string, Switch/Checkbox a boolean, Dropdown/TabView an index, and Calendar a date string. No native input events are accepted for Chart, Gauge, ScrollView, or Tab.

The desktop/headless command envelope allows 8,256 bytes including the command and widget ID. The ESP32 physical serial diagnostic console retains its smaller 1,023-byte line bound; normal on-device widget events bypass that serial buffer and use the full runtime bounds.

Input is rejected while faulted or disposed, when the widget or an ancestor is hidden/disabled, inside an inactive Tab, for a control without a callback, and when its value fails validation. Rejected host input does not panic the application. Exceptions thrown by the application callback do follow normal catch/finally and uncaught-error behavior. Controls are controlled by their reactive value: callbacks update state and the resulting snapshot reflects that state.

Native widget snapshots add `config` (an object), `value` (a string, boolean, number, chart array of arrays, or null for structural controls), `enabled` (boolean), and `clickable` (whether a callback exists). Native value updates use property name `value`; enabled updates use `enabled`. IDs and parent relationships retain their existing meaning. Legacy Button/Slider `click`/`change` commands remain supported.

Reset, disposal, and panic release live owned widget values and queued runtime updates. Immutable package configuration remains available for a subsequent reset. Runtime `native-widgets` support is enabled by default for host builds and explicitly enabled only with GUI support in firmware builds.
