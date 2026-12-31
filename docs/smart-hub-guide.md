# Smart Hub showcase

Hearth is an original SilicTS example inspired by the warm cards and multi-screen workflow of [LVGL's Smart Hub demo](https://lvgl.io/demos). It includes an overview, EV charging, home controls, an energy summary, and climate control. Its artwork and application are original SilicTS examples. TypeScript/TSX compiles to a package executed by the Rust VM, and the shared LVGL renderer displays its retained widgets inside the GTK4 simulator. The example uses external compiled images in a UVM17 package.

## Run it

From the repository root:

```sh
python platforms/lvgl/setup.py
npm run sim:smart-hub
```

On Windows PowerShell, use `npm.cmd run sim:smart-hub`. This builds only the application package and opens the Rust window labeled **GTK4 DESKTOP SIMULATOR**. It does not build or upload firmware. Alternatively:

```sh
npm run build:smart-hub:package
node tools/silicts.mjs run out/smart-hub.uvm --gui
```

A window labeled **DESKTOP SIMULATOR** with Tk scrollbars and no GTK4 label is the archived Python host. Close that window and use the command above to launch the current Rust simulator. An already running simulator does not reload host code or a rebuilt package; restart it after updating either. GTK setup requirements are in the [simulator guide](../platforms/desktop-rust/README.md#build-and-run).

The package script currently selects `hosyond-esp32s3-2.8cap`, whose display defaults to **320×240 logical pixels**. The layout reads `display.getWidth()` and `display.getHeight()`, using compact arrangements for small viewports and larger cards when space permits. Validation covers 320×240, 240×320, 480×320, and 800×480.

Choose a different board with `--target`, or override `width` and `height` in [display.ts](../examples/smart-hub/src/display.ts), then rebuild. Physical displays also require dimensions and rotation supported by their driver. Layout choices happen during compilation; changing the simulator preview size or resizing its window does not rerun them. The simulator defaults to native 1× pixels with a display frame; select 2×, 4×, or Fit to change presentation scale. Oversized native/enlarged previews scroll. `npm run build:smart-hub` additionally builds firmware for the selected board; simulation uses the package-only command above.

## Explore the screens

| Screen | Interactions |
| --- | --- |
| Overview | Open Charging, Smart Home, Smart Meter, or Climate from its card |
| EV charging | Start/pause a session, then select **Advance 15 min** to advance simulated charge, delivered energy, elapsed time, and the progress ring |
| Smart Home | Toggle lights, lock/unlock the door, play/pause the simulated music control, or open climate settings |
| Smart Meter | Switch **Today** / **This week** to change the chart fixture and associated production, consumption, cost, and self-powered percentage |
| Climate | Adjust temperature in 0.5° steps between 18° and 28°; switch between eco and comfort modes |

**Overview** returns to the dashboard without resetting any state. **Reset application** in the simulator restores the complete initial state, including 62% battery charge, 22.5° target temperature, and the default home controls. Console reports meaningful control actions.

All readings are simulated. The displayed clock/date and weather are fixed design fixtures, charts are bundled fixture images, and the music control does not play audio. Charging advances only when explicitly requested, not with elapsed wall-clock time. The energy/range calculations illustrate UI behavior rather than a physical battery model. No door, charger, thermostat, electrical meter, or other real device is controlled.

## Source organization

- [main.ts](../examples/smart-hub/src/main.ts) renders the app on its configured display.
- [display.ts](../examples/smart-hub/src/display.ts) creates the display and optional touch using the selected board's defaults.
- [layout.ts](../examples/smart-hub/src/layout.ts) derives scalar layout constants from the compiled display dimensions, shared by all screens.
- [app.tsx](../examples/smart-hub/src/app.tsx) owns shared state and composes the header, five retained screens, and footer.
- [types.ts](../examples/smart-hub/src/types.ts) describes the shared `State<T>` handles. Each component accepts only the handles it uses through a typed `Pick<HubState, ...>`.
- [components/header.tsx](../examples/smart-hub/src/components/header.tsx) and [components/footer.tsx](../examples/smart-hub/src/components/footer.tsx) contain the persistent title, connection, and status areas.
- [screens/overview.tsx](../examples/smart-hub/src/screens/overview.tsx) contains the dashboard and navigation cards.
- [screens/charging.tsx](../examples/smart-hub/src/screens/charging.tsx) contains the charger controls and session statistics.
- [screens/home.tsx](../examples/smart-hub/src/screens/home.tsx) contains the lights, lock, music, and climate shortcut controls.
- [screens/meter.tsx](../examples/smart-hub/src/screens/meter.tsx) contains the energy summaries and chart selection.
- [screens/climate.tsx](../examples/smart-hub/src/screens/climate.tsx) contains temperature and eco-mode controls.
- [assets/generate.py](../examples/smart-hub/assets/generate.py) regenerates seven original geometric PNG source assets using Python's standard library. Generation is optional; PNGs are included in the source tree and are bundled during compilation.

The compiler expands named child components at build time. For example, `<Meter page={page} period={period} />` shares the parent's state handles, and the screen reads or writes `props.page.value` and `props.period.value`. Components add no wrapper widgets or runtime rendering calls. All screens remain mounted once, so navigation retains their values and the original hidden-input checks. See [component composition](modules-guide.md#static-component-composition) for the supported props and restrictions.

Each screen composes its compact layout from the adjacent `*-compact.tsx` component and keeps the larger layout for displays at least 800×480. Both branches use the same state handles. Visibility selects the appropriate branch; both widget trees remain allocated. Static removal of unused layout branches is not implemented. Shared sizing, spacing, and portrait choices live in `layout.ts`, and [navigation.tsx](../examples/smart-hub/src/components/navigation.tsx) keeps compact page titles and the Overview button together.

Icons and chart pixels are embedded by default. The example's `build:smart-hub:package` script explicitly uses external assets; `node tools/silicts.mjs build examples/smart-hub/src/main.ts --target hosyond-esp32s3-2.8cap --assets external -o out/smart-hub.uvm` keeps them in adjacent compiled asset files. The simulator loads visible-page images on demand into a bounded cache; it never reads source PNGs or executes the generator. See the [assets guide](assets-guide.md) for relocation and cache configuration.

## Retained screens

Use a boolean binding on a non-root View:

```tsx
const page = state(0);
// Inside the root View:
<View visible={page.value === 0}>
	<Button onClick={() => page.value = 1}>Open settings</Button>
</View>
<View visible={page.value === 1}>
	<Text>Settings</Text>
	<Button onClick={() => page.value = 0}>Back</Button>
</View>
```

Every page is compiled and mounted once. Visibility removes hidden Views from layout but preserves their native widgets, state, subscriptions, and image objects. A hidden ancestor hides all its descendants. Switching screens never reruns startup. Both the GUI and VM prevent clicks on hidden buttons; the runtime rejects a direct hidden-button command before executing its handler.

Hidden pages still consume resources and their bindings can update. Visibility is not lazy loading, disposal, arbitrary conditional JSX, or a scheduler. The root must remain visible; `visible` is unsupported on Text, Button, Image, and Progress.

## Progress and styles

```tsx
<Progress value={battery.value} variant="ring"
	style={{ width: 138, height: 138, color: '#f0d5ff', backgroundColor: '#8c62ad' }} />
```

`Progress` takes a finite numeric percentage from 0 through 100. Its required value is a pure VM binding. Invalid numeric results panic the application in the binding phase; they are not silently clamped. `variant` is static, either `bar` (default) or `ring`. Default dimensions are 160×12 for a bar and 96×96 for a ring. Explicit dimensions are integer pixels from 1 through 1024. A ring displays a center percentage rounded half upward; it renders full and empty endpoints explicitly. Progress has no children or click handler.

Only width, height, color (fill), and backgroundColor (track) apply to Progress. Its outer background inherits its container. The desktop renderer chooses a bounded stroke width from the ring size. These rendering rules do not execute application expressions.

Additional static styles select UVM6:

| Style | Supported widgets and meaning |
| --- | --- |
| `borderRadius` | View/Button; integer 0–128 pixels |
| `borderWidth` | View/Button; integer 0–16 pixels |
| `borderColor` | View/Button; a short color string |
| `fontWeight` | View/Text/Button; `normal` or `bold`, inherited through Views |
| `textAlign` | Text/Button; `left`, `center`, or `right` |

Rounded Views use a painted background with inset content. Effective content padding is the largest of padding, borderWidth, and borderRadius, which keeps children clear of the curved outline. This does not implement arbitrary rounded clipping, shadows, gradients, or CSS layout. The native Rust renderer paints both rounded and unrounded controls; Buttons support mouse, keyboard focus, and disabled state.

## Validation and boundaries

`npm test` checks compilation, package verification, and VM behavior. `npm run test:gui` includes native Rust Smart Hub navigation/reset smoke coverage. The [compiled simulator integration tests](../platforms/desktop-rust/tests/compiled.rs) exercise all five screens through the in-process VM at the four sizes listed above, check visible widgets and hit areas stay inside the display, retain application state and packaged assets, and verify hidden input rejection and reset. Native smoke tests close their windows and serial workers. The archived Python tests remain optional implementation comparisons.

See [package v6](spec/package-v6.md) for typed binding descriptors and protocol fields. This example updates text, View visibility, and Progress values; styles, image sources, widget structure, and progress variant remain static. Display-dependent layouts are resolved during compilation, without runtime reflow. Theme switching, animation, automatic charging progress, interactive chart primitives, and physical Smart Hub device validation are outside this example. The shared LVGL renderer supplies the firmware display adapter as well; simulator checks do not measure hardware performance.
