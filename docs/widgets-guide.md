# Native TSX widgets

`@silicts/widgets` exposes reusable LVGL controls to TSX applications. Import layout,
text, images, state, buttons, and sliders from `@silicts/ui`; import the controls below
from `@silicts/widgets`. Both work in the retained widget tree on desktop and ESP32.

```tsx
import { View, state } from '@silicts/ui';
import { TextInput, Switch } from '@silicts/widgets';

export function App() {
	const name = state('Elena');
	const enabled = state(true);
	return <View style={{ gap: 12 }}>
		<TextInput value={name.value} maxLength={32} keyboard="auto"
			onChange={value => name.value = value} />
		<Switch checked={enabled.value} onChange={value => enabled.value = value} />
	</View>;
}
```

Controls are controlled: the application assigns the event's value to state to retain
the change. Programmatic binding updates do not call `onChange`. A callback may be
async, using the same bounded runtime event and Promise machinery as other callbacks.
If a callback leaves the value unchanged, the returned snapshot restores that value
in the native control, even when the application snapshot otherwise matches the
previous one.

| Control | Reactive value | Static configuration / limits |
| --- | --- | --- |
| `TextInput` | `value: string`, `onChange(string)` | `placeholder`, `maxLength` 1..1024 (default 256), `password`, `keyboard="auto"` or `false` |
| `Switch` | `checked: boolean`, `onChange(boolean)` | Native switch |
| `Checkbox` | `checked: boolean`, `onChange(boolean)` | `label` |
| `Dropdown` | `selected: number`, `onChange(number)` | Zero-based index; static `options`, 1..32 nonempty single-line strings |
| `Calendar` | `value: string`, `onChange(string)` | Valid `YYYY-MM-DD`; `minYear`/`maxYear` inside 1900..2100 |
| `Chart` | Optional `data: number[][]` | `variant="line"` or `"bar"`; finite increasing `minimum`/`maximum`; 1..8 `series` with `name`, `color: '#rrggbb'`, and 1..256 `points` each |
| `Canvas` | Optional `data: number[][]` | Native drawing surface and container; `capacity` 1..64 command rows of exactly 8 numbers `[op, a, b, c, d, e, color, width]` (op 1 line, 2 filled rect, 3 arc); children draw above the commands |
| `Gauge` | `value: number` | `minimum`, `maximum`, `label`; native arc with value text |
| `ScrollView` | Children | `direction="vertical"`, `"horizontal"`, or `"both"` |
| `TabView` | `selected: number`, `onChange(number)` | 1..16 direct `Tab` children |
| `Tab` | Children | Nonempty `title`; direct child of `TabView` |

Interactive controls accept `enabled`; Button and Slider also accept it. Native leaf
styles support width, height, flex, fontSize, fontWeight, and color (text/accent).
Their shapes use the LVGL theme. Native containers also support row/column layout,
alignment, padding, gap, and backgroundColor. Put custom borders/rounded cards on
ordinary Views around controls. Unsupported native style properties are rejected.
Existing View visibility also hides nested controls. Disabled,
hidden, inactive-tab, disposed, and stale-mount events cannot run application handlers.
Container dimensions and scroll content should be designed for the selected display.

Chart series must have equal point counts. The optional reactive `data` property uses
nested array literals containing pure numeric expressions, for example
`data={[[10, 20, sample.value]]}`. It must keep the configured series and point counts.
Mutable array reads, spreads, holes, hardware effects, and indirect calls remain
unsupported in bindings. Compiled descriptor records ([UVM37](spec/package-v37.md)) are bounded to 8192 bytes per control and
128 KiB total, so the aggregate limits may be reached before the point-count limits.

## Native implementation and ownership

The SDK's [definitions](../sdk/widgets/bindings.mjs) own configuration defaults,
validation, property identities, and event types. Generic TSX lowering resolves
those definitions and emits [widget descriptors](spec/package-v19.md).
The application runs in the simulator's VM or as native code in an AOT firmware
build. The [shared LVGL renderer](../platforms/lvgl/README.md) receives widget
records and updated values. The application owns the state and event handlers.

In the [desktop simulator](../platforms/desktop-rust/README.md), GTK presents the
pixels drawn by LVGL and supplies the hardware inspectors. Zoom scales the
preview and maps pointer coordinates back to the same logical pixels. The frame
sits outside the framebuffer. Changing the zoom leaves the application layout
and board wiring unchanged.

LVGL owns text editing, keyboard focus, dropdown popups, native pointer hit testing,
tabs, and scrolling. Persistent native objects receive value/style updates; an input
change does not rebuild the complete widget tree. Native callbacks enqueue bounded,
owned values. The runtime owner validates and dispatches the callback, evaluates
affected bindings, and returns updated values to the renderer. Reset/disposal clears
pending events, focus, and native resources. AOT callbacks use the shared native
execution ABI; LVGL drawing stays native in both interpreter and AOT applications.

The ESP32 host presents regions invalidated by LVGL, including scrolling, opening
dropdowns, and showing or dismissing the keyboard. It also services LVGL timers
while touch is idle, so caret blinking and inertial scrolling continue without an
application callback or a fresh runtime snapshot. Application updates retain
unchanged native widgets and their focus and scroll state.

The renderer separates scene updates from presentation: `update` applies changed
application values and geometry, `prepare` services native timers and layout, and
`present` sends only invalidated regions to the display. The host drains native
input after timer processing as well as touch, then presents the combined changes.
An unchanged display with no active animation sends zero SPI pixel transfers;
an active animation redraws its affected region. Presentation still refreshes the
visible image working set, so scrolling can load images lazily without repeatedly
reloading resident assets. The [renderer guide](../platforms/lvgl/README.md)
documents the host interface and transfer-byte regression tests.

Hosts deliver native control input to the runtime typed. Console testers use
`input ID true|false`, `input ID NUMBER`, `input ID text REST` (the rest of the
line, verbatim) or `input ID hex UTF8HEX` for text with surrounding spaces or
control characters; see [host protocol v1](spec/host-protocol-v1.md). The runtime rejects values that do not
match the control and input targeting hidden or disabled controls. Existing
`click` and slider `change` commands remain.

Headless firmware omits the LVGL renderer and its fonts. For a GUI build,
the [firmware builder](firmware-features.md) selects controls from the verified
widget inventory, including hidden pages and dependencies such as the keyboard
for a text input. The simulator includes all supported controls.

The [widgets example](../examples/widgets/README.md) demonstrates the complete module.
Native rendering does not imply a measured frame-rate or memory guarantee on every
board; physical display/touch performance must be measured on the selected hardware.

## Drawing with a Canvas context

New drawings can use `<Canvas ref={drawing} />` and `drawing.current.getContext('2d')` from `@silicts/canvas`. See the [Canvas guide](canvas-guide.md) for the supported API, batching and memory bounds. The `data` form above remains the older retained-command interface; do not combine it with a ref.
