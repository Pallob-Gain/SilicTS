// SilicTS optional direct TFT_eSPI drawing. Project license not yet selected.
// Install or refresh bindings with: node tools/silicts.mjs add arduino TFT_eSPI
// This owns the reference display; do not also create an LVGL display.
import { init, setRotation, fillScreen, setTextColor, setTextSize, drawString, fillRect, width, height } from '@silicts-libs/tft-espi';

init();
setRotation(1);
fillScreen(0x0841);
setTextColor(0xffff, 0x0841);
setTextSize(2);
drawString('SilicTS + TFT_eSPI', 16, 20, 2);
fillRect(16, 90, 288, 50, 0x07ff);
console.log('TFT display:', width(), height());
