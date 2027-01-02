# SilicTS ES8311 driver

The register sequence, clock settings and volume mapping in `es8311.c` and
`es8311.h` are adapted from Espressif's esp_codec_dev 1.3.6
(`device/es8311/es8311.c`, `device/es8311/es8311_reg.h` and `esp_codec_dev_vol.c`).
Copyright 2023 Espressif Systems (Shanghai) CO LTD.
The [Apache License 2.0](LICENSE) applies to the adapted code.

SilicTS uses direct register transfers through its I²C interface, 16-bit mono
I²S with an external 256× clock, integer hardware volume, and immediate return
on transfer errors. The platform owns channel setup, amplifier control and DMA.
The original package serves as a reference in the host comparison test.
