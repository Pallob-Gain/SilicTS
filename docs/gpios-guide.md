# SilicTS GPIO and peripheral workbench

[`examples/gpios/src/main.ts`](../examples/gpios/src/main.ts) is a display-free example of digital input/output, GPIO edge callbacks, ADC sampling, LEDC PWM, MCPWM, PCNT, and RMT pulse generation. It runs as compiled bytecode in the GTK simulator or LLVM AOT in the reference ESP32-S3 firmware. Hardware declarations and pin ownership are checked during compilation and again when loading the package.

The APIs expose a bounded subset of the ESP32-S3 peripherals. Here, motor PWM means MCPWM; LED/backlight PWM uses LEDC. RMT means the Remote Control Transceiver pulse peripheral, not a network remote-control API. The implementation uses ESP-IDF's [ADC oneshot](https://docs.espressif.com/projects/esp-idf/en/v5.5/esp32s3/api-reference/peripherals/adc_oneshot.html), [LEDC](https://docs.espressif.com/projects/esp-idf/en/v5.5/esp32s3/api-reference/peripherals/ledc.html), [MCPWM](https://docs.espressif.com/projects/esp-idf/en/v5.5/esp32s3/api-reference/peripherals/mcpwm.html), [PCNT](https://docs.espressif.com/projects/esp-idf/en/v5.5/esp32s3/api-reference/peripherals/pcnt.html), and [RMT](https://docs.espressif.com/projects/esp-idf/en/v5.5/esp32s3/api-reference/peripherals/rmt.html) drivers.

## Run and build

```powershell
npm.cmd run sim:gpios
# Build only the portable package:
npm.cmd run build:gpios:package
# Build LLVM AOT ESP32-S3 firmware without uploading:
npm.cmd run build:gpios
```

The firmware output is `out/gpios-device/firmware.bin`, with the other upload segments in the same directory. Review the reference wiring before uploading with `node tools/upload-firmware.mjs --directory out/gpios-device --port YOUR_PORT`. Builds never flash a device.

## Example behavior

| Pin | Resource | Behavior |
| --- | --- | --- |
| GPIO7 | Digital LED output | Indicates whether motor output is enabled |
| GPIO6 | Button input, pull-up | Both-edge callback with a 30 ms debounce interval; a falling edge toggles enable |
| GPIO1 | ADC1 input | Reads a potentiometer/sensor as a raw 12-bit sample |
| GPIO4 | Generic `pwm` output | 1 kHz LEDC PWM; duty follows ADC input |
| GPIO5 | Explicit `ledc` output | 5 kHz LED/backlight PWM; duty follows ADC input |
| GPIO8 | MCPWM output | 20 kHz single-output motor control; starts at zero, capped at 25% in this example |
| GPIO15 | PCNT input | Counts rising edges, with a 1000 ns glitch filter |
| GPIO16 | RMT output | Sends eight pulses: 500 microseconds high, then 500 microseconds low |

Every 250 ms the application samples ADC, adjusts PWM, and reports changed ADC/count values through `console.log`. Pressing the button enables or disables the motor output and updates the LED. Enabling clears the pulse counter and sends a finite eight-pulse burst. Releasing the button reports the rising edge without toggling enable again.

For reference wiring, connect the button between GPIO6 and GND, an appropriate sensor/potentiometer signal to GPIO1, and GPIO16 to GPIO15 for pulse loopback. Use 3.3 V logic and a common ground. An LED needs its current-limiting resistor; GPIO8 is a logic input to an external motor driver, not a direct motor connection. These are custom reference assignments, not a claim about a board's onboard LED, button, display, or motor circuitry. No display or UART is claimed by this example.

## Simulator controls

The **GPIO** tab retains clickable input squares and colored digital output states. The **Peripherals** tab adds:

1. A live ADC slider and numeric field share the same 12-bit sample. Drag the slider or type a value from 0 to 4095 and press Enter or move focus away. Try 2048 for roughly half-scale PWM. Rapid changes keep the latest pending sample per pin.
2. A PCNT pulse field and **Inject rising pulses** button for synthetic counter input.
3. Requested-duty indicators for LEDC and MCPWM outputs.
4. RMT transmission statistics and **Connect loopback** / **Disconnect** controls. Connect RMT GPIO16 to PCNT GPIO15, then press the GPIO6 square; the counter reads eight after the application's clear/transmit sequence.

Release GPIO6 by clicking again before the next press. **Reset** restores the initial input levels, zero ADC/count values, initial duties, disabled motor state, and empty simulated wiring. The always-visible **Console** displays application messages.

Simulation models resource state and explicit pulse events. It does not reproduce analog noise, electrical voltage, motor mechanics, DMA throughput, or real-time waveform timing. Continuous PWM does not automatically synthesize PCNT events. RMT loopback uses the submitted finite waveform; on physical hardware the jumper connection is required.

## SDK surface

Import these namespaces from `@silicts/hardware`. Open resources at entry top level with static options; runtime methods can be called from helpers, timer callbacks, and GPIO callbacks. Handles are opaque, cannot be forged, and cannot enter scalar `state`.

```ts
const input = gpio.input({ pin: 6, pull: 'up', debounceMs: 30 });
input.attachInterrupt((high) => console.log('Input level:', high), 'both');

const sensor = adc.open({ pin: 1, attenuationDb: 12 });
const led = pwm.open({ pin: 4, frequencyHz: 1000, resolutionBits: 10 });
led.setDuty(sensor.read() / 4095);

const pulse = rmt.open({ pin: 16, resolutionHz: 1000000 });
const symbols = new Uint32Array(8);
symbols.fill(rmt.symbol(true, 500, false, 500));
pulse.transmit(symbols);
```

| API | Supported options and methods |
| --- | --- |
| `gpio.input` | `pin`, optional `pull`; `debounceMs` is 0..60000 |
| GPIO `setMode(mode)` / `getMode()` | Change/read the live mode using the same reserved pin handle; namespace helpers `gpio.setMode(pin, mode)` and `gpio.getMode(pin)` are also available |
| Input `attachInterrupt(handler, trigger)` | One synchronous arrow callback at entry top level. Optional Boolean level parameter; explicit static trigger: `rising`, `falling`, or `both` |
| Input `removeInterrupt()` | Disable this pin's interrupt and discard its queued callbacks; repeat calls are harmless. Also available as `gpio.removeInterrupt(input)` or imported `removeInterrupt(input)` |
| `adc.open` | ADC1 pins 1..10 subject to board reservations; attenuation 0, 2.5, 6, or 12 dB; `read()` returns 0..4095 |
| `pwm.open` / `ledc.open` | Equivalent LEDC backend; `pin`, `frequencyHz`, optional `channel` 0..3, `resolutionBits` 1..14, `initialDuty` 0..1 |
| PWM methods | `setDuty(fraction)` and `readDuty()`; the latter returns requested duty, while hardware resolution quantizes the waveform |
| `mcpwm.open` | `pin`, `frequencyHz`, optional `initialDuty`; `setDuty` and `readDuty`; one output per allocated group |
| `pcnt.open` | `pin`, optional `filterNs` 0..10000, default 1000; rising-edge `read()` and `clear()` |
| `rmt.open` | `pin`, optional `resolutionHz` fixed to 1000000; synchronous finite `transmit(bufferOrView)` |
| `rmt.symbol` | Executable SDK helper packing `(level0, duration0, level1, duration1)` into one numeric 32-bit symbol |

The compiler assigns unrequested controller slots and rejects exhausted capacity or conflicting pins, including conflicts with GPIO, buses, displays, UARTs, and other peripherals. LEDC uses at most four independently configured channel/timer pairs; MCPWM uses at most two groups; PCNT and RMT TX allow four each. LEDC frequency is 1..40000 Hz with a valid 80 MHz APB divider/resolution combination. MCPWM frequency is 50..20000 Hz and must divide its 1 MHz timer clock exactly.

## Changing a pin's mode

Declare the pin once, then change its direction and pull at runtime:

```ts
import { gpio } from '@silicts/hardware';

const pin = gpio.input({ pin: 4, pull: 'up' });
pin.setMode('output');
pin.write(true);
pin.setMode('input-pulldown');
console.log(pin.getMode(), pin.read());
```

| Mode | Direction | Pull | Output behavior |
| --- | --- | --- | --- |
| `input` | Input | None | High impedance |
| `input-pullup` | Input | Up | High impedance with internal pull-up |
| `input-pulldown` | Input | Down | High impedance with internal pull-down |
| `output` | Output | None | Push-pull Boolean output |
| `output-open-drain` | Output | None | `false` drives LOW; `true` releases the line |

`read()` senses the pin in every mode. `write()` and `gpio.toggle()` require a current output mode; otherwise execution faults. `GpioInput` and `GpioOutput` describe the initial declarations, not permanent directions. Use the common `GpioPin` type for helpers that accept either. The SDK offers both handle methods and the executable `setMode(pin, mode)` / `getMode(pin)` helpers, also available on `gpio`.

The output latch is separate from the sampled input. Changing modes preserves the last written output value. An originally input pin starts with a LOW output latch even if its input pull-up reads HIGH; an originally output pin uses `initial`. Configuring open-drain output does not enable an internal pull-up: use an external pull-up when a released physical line must read HIGH. The simulator exposes requested digital levels without modeling electrical contention or floating voltage.

Selecting the current mode again is a no-op. Any actual mode change detaches that pin's interrupt, clears its debounce history, and discards its queued callbacks. Returning to input does not automatically reattach it. Reset restores the original mode, pull, level and interrupt declaration, then runs startup again. The simulator updates its GPIO labels and makes input squares clickable according to the current mode.

Changing mode never changes pin ownership or takes a pin away from SPI, UART, display, storage, or another resource. It uses the existing GPIO driver and does not select interrupt, PWM, GUI or networking support by itself. Unsupported modes and invalid writes use the existing fatal native-error contract. A mode change may run inside a helper or callback, but is forbidden inside a reactive UI binding.

Run `npm.cmd run sim:gpio-modes` for the [mode-switching example](../examples/gpio-modes/README.md), or `npm.cmd run build:gpio-modes` to build its ESP32-S3 firmware.

## Events, bounds, and cleanup

`'rising'` triggers on LOW → HIGH, `'falling'` on HIGH → LOW, and `'both'` on either transition. The callback receives the observed Boolean level; use `() => { ... }` when the level is not needed. Level-triggered HIGH/LOW modes are not exposed.

For example, a one-shot interrupt removes itself after its first accepted edge:

```ts
const button = gpio.input({ pin: 6, pull: 'up', debounceMs: 30 });
button.attachInterrupt(() => {
	console.log('Button pressed once');
	button.removeInterrupt();
}, 'falling');
```

Removal is a runtime operation and may run in an ordinary helper, timer, or the interrupt callback itself. On ESP32 it disables and removes the pin's ISR subscription; the simulator stops dispatching that pin's events. Queued callbacks for other pins remain intact. The pin must currently be in an input mode and remains readable. Removing an interrupt that is already removed or was never declared is a no-op for an input. A switch to output already detaches it; calling `removeInterrupt()` while in output mode is invalid. The currently executing callback finishes normally. Reset restores the compiled interrupt declarations.

Registration remains static: put one `attachInterrupt` declaration at entry top level. Runtime reattachment or replacement of the callback is not supported yet. Legacy `onChange(handler)` and `gpio.input({ edge })` remain deprecated compatibility APIs; `attachInterrupt` uses its own explicit trigger, overriding the legacy `edge` setting. Do not register both names on the same input.

Physical GPIO ISRs enqueue observations; they never execute TypeScript or allocate application values. The runtime owner dispatches callbacks between application turns, using the configured edge filter and minimum interval between accepted events. Debouncing is event suppression, not proof that an electrical input has stabilized. A long synchronous function delays callback delivery; the bounded event queue holds at most 64 observations. Queue overflow is a fatal diagnostic rather than silent event loss. Reset/disposal removes subscriptions and pending work.

ADC values are raw counts, not calibrated millivolts. This version uses ADC1 oneshot reads; ADC2, calibration, continuous sampling, and DMA sampling are not exposed. GPIO supports Boolean push-pull and open-drain outputs. PWM is fixed-frequency with runtime duty changes; complementary motor pairs, dead time, capture, fault/brake inputs, fades, and phase synchronization are not exposed.

The ordinary `pcnt.open()` pulse counter must be cleared before its count reaches 32767; reaching the limit faults the application instead of reporting a wrapped count. For signed quadrature position, use `pcnt.openEncoder()` with two pins and extended counting. Paired RMT generation is available through `rmt.openEncoder()`, including continuous output and finite bursts. See the [encoder guide](encoder-guide.md). Application watchpoint callbacks remain unsupported.

Ordinary `rmt.open()` accepts 1..256 packed little-endian 32-bit symbols, with each half-symbol duration 1..32767 ticks and total duration at most one second. The selected byte range is copied for a bounded synchronous transmission and returns to a low idle level. A symbol uses bits 0..14 for duration0, bit 15 for level0, bits 16..30 for duration1, and bit 31 for level1. Use `rmt.symbol` and `Uint32Array` to construct these values. RMT receive, carrier modulation, DMA and arbitrary continuous waveform loops are not exposed; continuous quadrature is supported by the separate encoder API.

Invalid runtime duty values, malformed pulse buffers, driver failures, queue overflow, and resource limits follow the existing fatal-trap policy: they bypass application catch/finally while runtime/platform cleanup still runs. Explicit application throws remain catchable. Native library state is released before platform shutdown; peripheral cleanup releases partial initialization, interrupts, driver handles, and output pins. Firmware linking and simulator tests do not establish physical performance.

## Headless testing

The runtime accepts these simulated-input commands for declared resources:

```text
adc 1 2048
pcnt 15 5
wire 16 15
gpio 6 0
gpio 6 1
unwire 16
reset
dispose
quit
```

`adc PIN RAW` accepts 0..4095; `pcnt PIN COUNT` adds 1..10000 synthetic pulses. `wire OUTPUT INPUT` connects one declared RMT output to a declared PCNT input. These three controls are simulation-only and are rejected by physical-platform runtimes. Malformed commands report protocol errors without changing a healthy application. Snapshots include current `peripherals` and `wires`; the [UVM12 specification](spec/package-v12.md) defines their contract. The example's interval keeps a headless run alive until `quit` or process cancellation.
