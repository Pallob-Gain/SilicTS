# Native widgets demo

This TSX adaptation of the [LVGL Widgets demo](https://github.com/lvgl/lvgl/tree/master/demos/widgets)
uses reusable controls from `@silicts/widgets`. Profile contains real text editing,
an on-screen keyboard, dropdown, calendar, slider, and switches. Analytics contains
native charts and gauges; **Update sample data** updates the last visitor point and
gauges without recreating the page. Shop contains a chart, products, and checkboxes.
The values are sample data; this application does not use networking.

```powershell
npm run sim:widgets
npm run build:widgets
npm run upload:widgets
```

The build targets `hosyond-esp32s3-2.8cap`, uses its display/touch defaults, and routes
the firmware console to native USB. The upload script selects COM46; for another port:

```powershell
npm run upload:binary -- --directory out/widgets-device --port COM45
```

`display.ts` owns display setup. `layout.ts` reads its logical size. At small sizes,
cards stack and each tab scrolls vertically; at 720 pixels and wider, cards share rows.
Drag within a page to scroll. Select a text field to open the native keyboard and
use its confirmation/close key to dismiss it. State survives tab changes and resets
with the application. Disabled controls do not deliver events.

`app.tsx` only assembles the tabs. Each page lives in `screens/`. The TSX source runs
as compiled SilicTS application code; LVGL implements the actual controls. See the
[widget SDK guide](../../docs/widgets-guide.md) for properties and limits, and
[third-party notices](THIRD_PARTY_NOTICES.md) for the original artwork's MIT license.

This port preserves the demo's main sections and native interactions. It is not a
byte-for-byte or pixel-for-pixel translation of upstream's changing C demo; its data
and charts are deliberately bounded for embedded use. Simulator and firmware link
tests do not establish physical touch behavior or measured ESP32 frame rate.
