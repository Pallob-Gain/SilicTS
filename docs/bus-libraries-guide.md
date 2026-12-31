# Reusable SPI, I2C, and UART libraries

SilicTS applications can configure buses once in the entry module and pass their opaque handles into ordinary source functions. Resource creation and callback registration remain static. An imported driver owns its protocol logic; it does not need a compiler branch or access to native pointers.

## I2C sensor example

[The example](../examples/bus-driver/src/main.ts) configures I2C0 on GPIO4/GPIO5 and a falling-edge button on GPIO6. [The driver](../examples/bus-driver/src/tmp102.ts) accepts an `I2cBus` and reads a TMP102 temperature register using a repeated START. Its normal-mode conversion follows the [TI TMP102 datasheet](https://www.ti.com/lit/ds/symlink/tmp102.pdf): signed, left-justified 12-bit samples at 0.0625 degrees Celsius per count. Extended mode and sensor configuration are outside this example.

```ts
import { i2c } from '@silicts/hardware';
import { readTemperature } from './tmp102';

const bus = i2c.open({
	port: 'I2C0',
	pins: { sda: 4, scl: 5 },
	frequencyHz: 400000,
});
console.log(readTemperature(bus, 0x48));
```

Build and run the interactive reference example:

```sh
node tools/silicts.mjs build examples/bus-driver/src/main.ts --target uvm-esp32s3-reference -o out/bus-driver.uvm
node tools/silicts.mjs run out/bus-driver.uvm --headless
```

The wiring is an example, not a statement that a sensor is attached. Real I2C hardware needs the correct supply and SDA/SCL pull-ups for the selected board and sensor. Simulator samples exercise protocol behavior; they do not establish electrical behavior or physical accuracy.

## Transfer APIs

| Operation | Result |
| --- | --- |
| `bus.write(address, bytes)` on I2C | `true` for acknowledgement; `false` for NACK/timeout or absent simulation response. |
| `bus.read(address, length)` on I2C | Immutable `SerialBuffer`, or `null` for a recoverable transfer failure. |
| `bus.writeRead(address, bytes, length)` on I2C | Write followed by repeated-START read, returning immutable bytes or `null`. |
| `bus.transfer(bytes, frequencyHz, mode)` on SPI | Full-duplex immutable response bytes, or `null` for a recoverable transfer failure. |
| `serial.read()` / `serial.write(value)` on UART | The existing byte polling and output behavior, now usable on handles passed to helpers. |

I2C accepts seven-bit addresses from `0x08` through `0x77`. Each write or read phase accepts 1..4096 bytes. SPI accepts 1..4096 bytes at 100 kHz..40 MHz in modes 0..3. Its response length equals the transmitted length. Use a GPIO output for manual SPI chip select and restore that GPIO in `finally` when library code can throw. SPI transfers and display transactions run on the same runtime owner thread; an existing declared display bus may be shared.

Transfer byte arguments accept `SerialBuffer`, `ArrayBuffer`, and numeric typed-array/DataView/Buffer views. Immutable result bytes remain valid when returned by a helper. The API also exposes static function namespaces such as `i2c.read(bus, address, length)` and `spi.transfer(bus, bytes, frequencyHz, mode)`.

`false` and `null` are recoverable device outcomes. A source driver can throw an ordinary `Error` for them, which application `try/catch/finally` can handle. Invalid arguments, forged/stale capabilities, resource limits, and platform invariant failures remain fatal runtime errors. A physical I2C transaction has a 1000 ms deadline. Transfers are synchronous and do not implicitly feed the watchdog.

## Explicit simulation responses

The portable simulator does not invent connected sensors or SPI loopback. Queue one response before invoking the application callback that performs a transfer:

```text
i2c 0 72 1900
gpio 6 0
gpio 6 1
i2c 0 72 f580
gpio 6 0
```

For the reference example these read 25 degrees Celsius and -10.5 degrees Celsius. Command addresses are decimal (`72` is `0x48`). Additional commands:

```text
i2c 0 72 ok
i2c 0 72 -
spi 2 aabb
spi 2 -
```

`ok` acknowledges one write-only I2C operation; `-` supplies one NACK/timeout. Hexadecimal data supplies one successful read/transfer. Replies are FIFO for each bus/address and must match the requested response length. Without a queued response, reads return `null` and I2C writes return `false`. Reset and disposal discard pending replies. Queues are bounded to 64 responses and 64 KiB total, with 4096 bytes per response.

Rust hosts can use `Runtime::queue_i2c_response` and `Runtime::queue_spi_response` directly. Physical platforms reject injected responses. These commands are available in the headless protocol; a dedicated GTK bus-response editor is not implemented.

Materialized SPI/I2C/UART capabilities and transfer natives require UVM13 (`UVMD`). Existing direct static UART operations retain their older instructions and package compatibility. [Integration tests](../tests/bus-libraries.test.mjs) cover reusable handles, explicit responses, signed sensor decoding, failures/reset, and interpreter/AOT agreement. Firmware contains ESP-IDF adapters; a successful build does not validate a connected device.
