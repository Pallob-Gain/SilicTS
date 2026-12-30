# ESP32-S3 JPEG/MJPEG display example

For playback from an SD card, see the [card-video example](../card-video/README.md).

This example reads 24 generated baseline JPEG frames from a packaged flash resource, decodes them natively into RGB565 and displays them through a ref-owned `<Video>`. It needs a 320x240 display and PSRAM; the ES3C28P profile supplies both. It uses no Wi-Fi, audio or filesystem driver. The included artwork is generated colored bars and a moving circle, with no third-party media.

```powershell
npm run build:video
npm run upload:video
```

Upload the entire directory so the resource partition is flashed together with firmware. Open the serial console to see presented frame count, elapsed microseconds and end-to-end FPS. The fixture runs once and leaves the final frame visible. Press the board's reset button to play it again (a `--test-mode` or `--profile` build also accepts the console `reset` command).

ESP32-S3 decoding is native software, not a hardware video accelerator. The fixture is useful for measuring the whole path, including MJPEG parsing, flash reads, decode, LVGL and SPI. The desktop simulator does not decode JPEG yet and reports `ENOTSUP` on submission. See [native video](../../docs/video-guide.md) for network/filesystem sources, bounds and ownership.

Measured on ES3C28P at 240 MHz / 20 MHz display SPI: this 24-frame fixture completes in about 3.27 seconds (7.33 FPS end to end, function profiling disabled). Reset/dispose during playback and subsequent remount were also tested. These numbers include reads, framing, decode and display transfer; they are not the decoder's isolated speed.
