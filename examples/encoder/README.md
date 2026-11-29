# PCNT quadrature input and RMT generation

Run `npm run sim:encoder` or build ESP32-S3 firmware with `npm run build:encoder` from the repository root. The binary is written to `out/encoder-device/firmware.bin`; building does not upload it.

| Signal | Custom reference GPIO |
| --- | --- |
| PCNT encoder A / B | 4 / 5 |
| RMT generator A / B | 8 / 9 |
| Test button, active low | 6 |

Connect generator A to decoder A and generator B to decoder B. In the simulator, add the same two loopback wires using the peripheral controls. Press the GPIO6 input: ten forward cycles produce +40 counts; four reverse cycles leave +24. Without loopback, attach an actual encoder's A/B outputs and watch the periodic position log.

These are reference assignments; check your board before using them. The Hosyond integrated display uses several of these pins for its own devices. See the [encoder guide](../../docs/encoder-guide.md) for API signatures, counting units, hardware limits, continuous generation, simulator commands and firmware driver selection.
