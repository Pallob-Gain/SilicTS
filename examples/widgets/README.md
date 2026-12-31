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

`src/display.ts` owns display setup. `src/layout.ts` reads its logical size. At small sizes,
cards stack and each tab scrolls vertically; at 720 pixels and wider, cards share rows.
Drag within a page to scroll. Select a text field to open the native keyboard and
use its confirmation/close key to dismiss it. State survives tab changes and resets
with the application. Disabled controls do not deliver events.

`src/app.tsx` assembles the tabs and selects the inherited font family. Each page lives
in `screens/`. The TSX source runs as compiled SilicTS application code; LVGL
implements the actual controls. See the [widget SDK guide](../../docs/widgets-guide.md)
for properties and limits, and [third-party notices](THIRD_PARTY_NOTICES.md) for
artwork and font attribution.

The font files are imported directly in `src/app.tsx`:

```tsx
import regularFont from './assets/fonts/DejaVuSans.ttf';
import boldFont from './assets/fonts/Montserrat-Bold.ttf';
```

The root `View` sets `fontFamily: { normal: regularFont, bold: boldFont }` in its
style. Descendant text and native widgets inherit that family. `fontWeight: 'bold'`
selects the bold face; missing bold glyphs fall back to the regular face. A nested
style can set its own family. These explicit files match the previous default
fonts, so the demo keeps its existing typography.

To use different fonts, add supported `.ttf` files, change the imports, and rebuild.
For a single face, use `fontFamily: regularFont`; both normal and bold text then use
that exact face, without synthetic bold. Font selection is static at build time;
keep the replacement fonts' licenses alongside them. The included fonts' complete
notices are in [assets/fonts/LICENSE.txt](assets/fonts/LICENSE.txt).

The existing `build:widgets:package` script uses `--assets external`. Selected fonts
are emitted as `assets/<sha256>.ttf` beside `out/widgets.uvm`, then packed into the
firmware's `assets.bin` and uploaded through the normal manifest. The simulator
reads the same sidecars; the ESP32 maps font bytes from flash without copying an
entire font into RAM. Only selected faces are packaged, and a root family replaces
the implicit defaults. Moving bytes to `assets.bin` does not itself reduce total
flash usage; smaller font files can. See the [font assets guide](../../docs/font-assets-guide.md)
for supported formats, embedded packaging, inheritance, and memory limits.

This port preserves the demo's main sections and native interactions. It is not a
byte-for-byte or pixel-for-pixel translation of upstream's changing C demo; its data
and charts are deliberately bounded for embedded use. Simulator and firmware link
tests do not establish physical touch behavior or measured ESP32 frame rate.
