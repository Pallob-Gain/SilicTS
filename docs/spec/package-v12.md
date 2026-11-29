# GPIO events and peripherals: package v12

Status: experimental implemented uVM contract. UVM12 extends [UVM11](package-v11.md) with peripheral descriptors and GPIO edge callbacks. Existing package encodings remain unchanged. The [GPIO workbench guide](../gpios-guide.md) describes source APIs, example wiring, driver limits, and simulator controls.

## Encoding

The existing 16-byte header uses four-byte magic **`UVMC`**, numeric format and package ABI versions **12**, payload length, and CRC-32. Two tables follow the UVM10 function capture/async metadata already used by UVM11. All multi-byte numeric fields are little-endian.

First is a u16 peripheral count, at most 32. Each record has these fields in order:

| Field | Encoding | Meaning |
| --- | --- | --- |
| kind | u8 | 0 ADC, 1 LEDC, 2 PCNT, 3 MCPWM, 4 RMT |
| pin | u16 | Target GPIO number |
| channel | u8 | Assigned controller slot; ADC uses ADC1 channel `pin - 1` |
| frequency | u32 | PWM Hz, RMT tick Hz, or zero |
| resolution | u8 | ADC/LEDC bit width; PCNT edge selector 1 (rising); otherwise zero |
| initialDuty | f64 | Finite fraction 0..1 for PWM; otherwise zero |
| filterNs | u32 | PCNT glitch-filter duration; otherwise zero |
| attenuation | u8 | ADC selector: 0 = 0 dB, 1 = 2.5 dB, 2 = 6 dB, 3 = 12 dB; otherwise zero |

Second is a u16 GPIO-callback count, at most 64. Each record is `gpioResourceIndex:u16, functionIndex:u16, edge:u8, debounceMs:u16`. Edge is 1 rising, 2 falling, or 3 both; debounce is 0..60000 milliseconds. Indices reference existing GPIO and function tables. Only input GPIOs can register a callback. Callback roots are synchronous, have no captures, and cannot be shared with another callback, startup, or callable role. One registration is allowed per GPIO input.

The loader validates counts, record shapes, target capabilities, reservations, pin/controller ownership, required zero fields, numeric bounds, callback identity, flags, and function references before resource initialization. ADC1 uses pins 1..10 subject to board reservations and resolution 12. LEDC allows four independently configured channel/timer pairs, 1..14 bits, 1..40000 Hz with APB divider 1..1023. PCNT permits four units, rising edges, and filter 0..10000 ns. MCPWM permits two single-output groups at 50..20000 Hz exactly dividing a 1 MHz clock. RMT permits four TX channels at 1 MHz. The desktop reference profile follows the same configured resource limits.

## Native operations

No instruction opcodes are added. Generic SDK resource descriptors materialize handles with ordinary `NATIVE_CALL` instructions; SDK method descriptors supply operation identities. Native imports below have version 1 and require UVM12:

| Import | Parameters | Result |
| --- | --- | --- |
| `uvm.peripheral.handle` | number (resource index) | opaque peripheral handle |
| `uvm.adc.read` | peripheral | number |
| `uvm.pwm.setDuty` | peripheral, number | void |
| `uvm.pwm.readDuty` | peripheral | number |
| `uvm.pcnt.read` | peripheral | number |
| `uvm.pcnt.clear` | peripheral | void |
| `uvm.rmt.transmit` | peripheral, buffer | void |
| `uvm.gpio.eventLevel` | none | Boolean |
| `uvm.gpio.setMode` | opaque GPIO handle, string | void |
| `uvm.gpio.getMode` | opaque GPIO handle | string |
| `uvm.gpio.removeInterrupt` | opaque GPIO handle | void |

The runtime verifies each handle's mount identity and resource kind. Peripheral handles cannot enter scalar state or cross the external native-library ABI. ADC reads return raw 12-bit counts; PWM reads return requested duty. These effectful operations are forbidden in reactive bindings, including through helpers. GPIO callback prologues obtain the queued Boolean level through their descriptor's native initializer; event level is unavailable outside that callback context.

GPIO interrupt observations enter bounded queues, never application execution from an ISR. Both physical transitions are retained for edge tracking; requested-edge and debounce filters apply on the runtime owner. Callbacks execute between application turns, one queued callback per poll with existing execution/exception/resource rules. Accepted simulator GPIO commands dispatch their synchronous callback before returning the snapshot. Event history is independent of incidental GPIO reads. Each queue holds at most 64 observations; overflow is fatal. Reset, disposal, and panic discard queued events and subscriptions.

RMT transmits 1..256 little-endian 32-bit symbols, each with two nonzero 15-bit durations and Boolean levels. A transmission lasts at most one second and idles low afterward. It is synchronous and bounded; no application callbacks execute reentrantly while the driver waits. The runtime checks the selected buffer range before passing bytes to the physical backend. PCNT faults at 32767; applications must clear it before reaching the limit. Driver failures and invalid runtime parameters are fatal traps, with independent platform cleanup.

## Snapshots and simulation commands

`application.peripherals` contains descriptors `{id, kind, pin, channel, frequency, resolution, initialDuty, filterNs, attenuation}`; `kind` is the string `adc`, `ledc`, `pcnt`, `mcpwm`, or `rmt`. `application.interrupts` contains `{pin, edge, debounceMs, function}`. Empty optional metadata tables may be omitted. Existing GPIO/UART/widget metadata remains unchanged.

Snapshot `peripherals` records include `{id, kind, pin}` and kind-specific live values: ADC `raw`, PWM `duty`, PCNT `count`, or RMT `transmissions`, `symbolCount`, `durationUs`. `wires` lists `{output, input}` pin pairs. Disposed/faulted applications expose no active peripheral values or wires.

| Command | Effect |
| --- | --- |
| `adc PIN RAW` | Set a declared simulated ADC input to 0..4095 |
| `pcnt PIN COUNT` | Add 1..10000 synthetic pulses to a declared simulated counter |
| `wire OUTPUT INPUT` | Connect a declared RMT output to a declared PCNT input; replace that output's previous connection |
| `unwire OUTPUT` | Remove an output's simulated loopback |
| Existing `gpio PIN 0\|1` | Change an input level and dispatch its eligible callback |

ADC/PCNT injection and loopback commands are rejected on physical platforms. Invalid commands return protocol errors without changing a healthy application. Valid commands that exceed a runtime counter/resource bound follow the fatal-trap lifecycle. Explicit RMT loopback counts transitions after combining adjacent equal-level segments and applying the configured glitch filter. PWM does not synthesize a continuous simulated waveform. Reset removes wires and restores defaults.

## AOT and platform lifecycle

GPIO `attachInterrupt(handler, trigger)` reuses the existing GPIO callback table and numeric edge encoding without changing the package layout. Legacy `onChange` declarations remain readable. The built-in native import `uvm.gpio.removeInterrupt` version 1 takes one opaque input GPIO handle and returns void. It disables physical delivery and drops pending callbacks for that GPIO while preserving other pins, readable input state, and the immutable package declaration. It is idempotent for inputs without an active subscription; reset restores the declaration. This operation requires package version 12 or newer and a runtime that recognizes the import. No package-format or external C-library ABI change is required.

The version-1 native imports `uvm.gpio.setMode` and `uvm.gpio.getMode` also require UVM12 or newer without changing its binary layout. Modes are `input`, `input-pullup`, `input-pulldown`, `output`, and `output-open-drain`. The runtime stores live mode and output latch separately from immutable hardware declarations. All direct and native GPIO writes check the live output mode; handles retain their mount identity and resource reservation across changes. Changing mode detaches the pin's interrupt and clears its pending events and debounce history. Selecting the same mode leaves them intact. The output latch survives input sampling and mode changes; its initial value is the compiled output level, or LOW for an originally input pin. Reset recreates the original configuration before startup runs. Snapshot GPIO records report the live `mode`, `direction`, and `pull`; application metadata remains the original declaration.

AOT ABI version 2 remains unchanged. LLVM emits the existing direct native calls and callback functions; the interpreter and native functions share peripheral semantics. The compiled-program fingerprint includes the new peripheral and callback metadata, preventing attachment to a package with different hardware routing. Package and opcode validation still precede AOT compilation.

Platform configuration owns ADC units, PWM channels/timers, PCNT units/channels, RMT channels/encoders, and GPIO interrupt subscriptions. Cleanup must tolerate partial initialization, remove only owned resources, stop outputs and transmissions, and keep driver-owned buffers alive until transmission has stopped. Native-library cleanup runs before hardware shutdown. Builds verify compilation/linking; physical signal quality and timing require separate board validation.
