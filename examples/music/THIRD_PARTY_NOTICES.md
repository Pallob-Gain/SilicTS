# Music player third-party notices

This TSX example follows the player/track-list organization and visual style of the
[LVGL music demo](https://github.com/lvgl/lvgl/tree/71d59e8d9727f7e0e1d45d0f6b382f80dec440d6/demos/music)
(`lv_demo_music`), which is also the demo shown by the referenced
[vindar/ILI9341_T4 lvgl_music_demo](https://github.com/vindar/ILI9341_T4/tree/main/examples/lvgl_music_demo)
example. The spectrum ring in [canvas.ts](src/canvas.ts) adapts the demo's spectrum
drawing from `lv_demo_music_main.c` into TypeScript. That includes its bar
layout, band spreading, rotation rules, shuffle-table values and colour ramp.
No other LVGL demo source code is included. The rest of the SilicTS
implementation, the synthesized melody and the streaming engine are original
SilicTS code.

The following artwork in `assets/` comes from that revision’s
`demos/music/assets/png/272_png/` directory:

- `photo_0.png`, `photo_1.png`, `photo_2.png`: circular crops of the original
  `cover_1.png`–`cover_3.png` photos (regenerate with
  `node examples/music/make-art.mjs`); the animated spectrum ring around them
  is drawn natively at runtime by the SilicTS Canvas control.
- `icn_heart.png`, `icn_chart.png`, `icn_download.png`, `icn_chat.png`:
  the four outline pictograms.
- `btn_rnd.png`, `btn_loop.png`: the shuffle and repeat decorations.
- `wave_top.png`, `wave_bottom.png`: the pastel waves, tiled unmodified to the
  320-pixel display width.

The artwork and the adapted spectrum drawing are distributed under LVGL's MIT
license; the complete notice is retained in
[assets/LVGL-LICENCE.txt](assets/LVGL-LICENCE.txt).

`assets/fonts/DejaVuSans.ttf` and `assets/fonts/Montserrat-Bold.ttf` are unmodified
copies of the font files from the pinned LVGL 9.2.2 dependency, as already used by
the Widgets example. They retain their original font licenses:

- DejaVu Sans: Bitstream Vera and Arev font notices; DejaVu changes are public domain.
- Montserrat Bold: Copyright 2011 The Montserrat Project Authors, SIL Open Font License 1.1.

The complete relevant copyright and license notices are retained in
[assets/fonts/LICENSE.txt](assets/fonts/LICENSE.txt), copied from the
[renderer notices](../../platforms/lvgl/THIRD_PARTY_NOTICES.md).

These notices do not select a license for the rest of SilicTS.
