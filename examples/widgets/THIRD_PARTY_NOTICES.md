# Widgets third-party notices

This TSX example follows the Profile, Analytics, and Shop organization of the
[LVGL Widgets demo](https://github.com/lvgl/lvgl/tree/71d59e8d9727f7e0e1d45d0f6b382f80dec440d6/demos/widgets).
The layout adapts to the selected display and uses SilicTS state and native widget bindings.

`assets/avatar.png` and `assets/clothes.png` are copied from that revision's
`demos/widgets/assets/` directory. They are distributed under LVGL's MIT license;
the complete notice is retained in [assets/LVGL-LICENCE.txt](assets/LVGL-LICENCE.txt).

`assets/fonts/DejaVuSans.ttf` and `assets/fonts/Montserrat-Bold.ttf` are unmodified
copies of the font files from the pinned LVGL 9.2.2 dependency. They are selected
explicitly by `app.tsx` and retain their original font licenses:

- DejaVu Sans: Bitstream Vera and Arev font notices; DejaVu changes are public domain.
- Montserrat Bold: Copyright 2011 The Montserrat Project Authors, SIL Open Font License 1.1.

The complete relevant copyright and license notices are retained in
[assets/fonts/LICENSE.txt](assets/fonts/LICENSE.txt), copied from the
[renderer notices](../../platforms/lvgl/THIRD_PARTY_NOTICES.md).

These notices do not select a license for the rest of SilicTS.
