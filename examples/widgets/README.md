# Native widgets demo

This [TSX port of the LVGL Widgets demo](src/app.tsx) uses native controls from
`@silicts/widgets`. Compare it with the [original C demo](https://github.com/lvgl/lvgl/tree/71d59e8d9727f7e0e1d45d0f6b382f80dec440d6/demos/widgets).

- [Profile](src/screens/profile.tsx) combines text fields, an on-screen keyboard, a dropdown, a calendar, a slider and switches.
- [Analytics](src/screens/analytics.tsx) binds a chart and gauges to shared state. Tap **Update sample data** to change them together.
- [Shop](src/screens/shop.tsx) shows monthly sales, product images and notification settings.

All data is local. Run these commands from the repository root.

```powershell
npm run sim:widgets
npm run build:widgets
npm run upload:widgets
```

The build targets `ES3C28P` with its 320 × 240 display, touch controller and USB console.
The [README gallery](../../readme.md) uses a 320 × 320 virtual display to show more of
each scrollable tab. The upload script selects COM46. To use a different port, run

```powershell
npm run upload:binary -- --directory out/widgets-device --port COM45
```

`src/display.ts` owns display setup. `src/layout.ts` reads its logical size. At small sizes,
cards stack and each tab scrolls vertically; at 720 pixels and wider, cards share rows.
Drag within a page to scroll. Select a text field to open the native keyboard and
use its confirmation/close key to dismiss it. State survives tab changes and resets
with the application. Disabled controls do not deliver events.

[`src/app.tsx`](src/app.tsx) assembles the tabs and selects the inherited font family.
LVGL implements the controls. See the [widget SDK guide](../../docs/widgets-guide.md)
for properties and limits, and [third-party notices](THIRD_PARTY_NOTICES.md) for
artwork and font attribution.

`src/app.tsx` imports both fonts directly.

```tsx
import regularFont from '../assets/fonts/DejaVuSans.ttf';
import boldFont from '../assets/fonts/Montserrat-Bold.ttf';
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
