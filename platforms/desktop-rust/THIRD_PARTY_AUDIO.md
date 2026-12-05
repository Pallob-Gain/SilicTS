# Desktop audio dependencies

The simulator pins these dependencies in its Cargo manifest and lockfile:

| Component | Version | License | Purpose |
| --- | --- | --- | --- |
| [CPAL](https://github.com/RustAudio/cpal/tree/v0.16.0) | 0.16.0 | Apache-2.0 | Native OS microphone/speaker callbacks |
| [Symphonia](https://github.com/pdeljanov/Symphonia/tree/v0.5.5) | 0.5.5 | MPL-2.0 | MP3 and AAC-LC ADTS parsing/decoding; other codec features disabled |

The Rust registry packages retain their upstream license files. Distributions must retain applicable dependency notices and make the MPL-covered Symphonia source available under its license; do not label it as Apache-only or omit its source notice. No upstream audio source is modified here. Consult the pinned packages' license texts for redistribution terms, including those of transitive dependencies. These host libraries are independent of the separately licensed ESP32 codec dependencies and are not selected for MCU firmware.
