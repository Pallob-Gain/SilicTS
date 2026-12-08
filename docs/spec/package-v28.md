# UVM28 audio metadata

UVM28 uses magic `UVMS` and version/minimum version 28. Existing packages keep their versions and layouts. It adds one optional selected audio resource and async native bindings; opcodes and the external-library/AOT ABI versions do not change.

After the existing tables and board policy, GUI packages retain the UVM27 font table. A headless UVM28 package instead writes exactly one zero `u16` font-face count, denoting no font table. Zero remains invalid for GUI packages and for UVM27.

The final audio trailer is:

| Field | Wire format |
| --- | --- |
| Present | u8 Boolean |
| Driver identity, if present | Existing bounded string |
| I2C port, SDA, SCL, address | Four u8 fields |
| I2C frequency | u32 little-endian |
| I2S port | u8 |
| MCLK | u16, 65535 absent |
| BCLK, WS | Two u8 fields |
| MCU data-out, MCU data-in | Two u16 fields, 65535 absent |
| Amplifier enable pin | u16, 65535 absent |
| Amplifier active level | u8 0/1; zero if absent |
| Speaker channels, microphone channels | Two u8 fields; zero means absent endpoint |

Policy version 2 retains the complete version-1 field order and appends an I2S-port vector after driver entries (u8 count, u8 items, maximum 16). It permits a third driver entry: audio kind 2 with I2S transport 4; existing kind/transport values are unchanged. Audio driver geometry is null, and its address/maxFrequencyHz constrain codec I2C control. Non-audio packages retain policy version 1. The canonical JSON SHA covers the new fields.

Trusted native signatures, all asynchronous at binding version 1:

- `silicts.audio.open(Number, Number, Number) -> Handle`
- `silicts.audio.read(Handle, Number, Number) -> Buffer`
- `silicts.audio.write(Handle, Buffer, Number) -> Number`
- `silicts.audio.volume(Handle, Number) -> Void`
- `silicts.audio.close(Handle) -> Void`
- `silicts.audio.drain(Handle, Number) -> Void`
- `silicts.audio.gain(Handle, Number) -> Void`, added later: output gain in whole decibels, 0..24, added to the volume of a PCM device. A compressed decoder handle is rejected with `EINVAL`. Runtimes that predate it reject packages that import it, as with any unknown binding.

`silicts.audio.isSimulated() -> Boolean` is a synchronous trusted binding at version 1, also requiring UVM28 and selected audio metadata. It identifies the silent host model without submitting a worker operation. These added binding identities do not change the package layout.

Handles use native kind 18 and retain generation/owner checks. The SDK validates its supported PCM subset, while native providers independently validate live inputs and retain timeout/cancellation/backpressure guards. Native workers own copied input buffers; completions are delivered to the application owner. Safe loaders validate the trailer, frozen controllers/pins and conflicts, including shared I2C address conflicts. Fixed AOT relies on the existing trusted build validation policy for immutable static hardware checks; it retains bounded decoding and live native guards.
