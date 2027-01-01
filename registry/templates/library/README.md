# BME280 raw samples

Use this SilicTS starter to test a library without connecting a board. Import the module relative to your application and use the publisher ID from your manifest.

```ts
import { decodeRaw } from '../vendor/silicts/libraries/example.bme280/index';

const bytes = new Uint8Array([0x12, 0x34, 0x50, 0xab, 0xcd, 0xe0, 0x56, 0x78]);
const sample = decodeRaw(bytes);
console.log(sample.pressure, sample.temperature, sample.humidity);
// 74565 703710 22136
```

For a configured sensor, call `readRaw(bus, address)` with the application's I2C bus and device address. This reads the eight registers from 0xF7 through 0xFE. The returned integers are raw counts. Converting to physical units requires the individual sensor's calibration data. [Bosch BME280 datasheet, sections 4 and 5](https://www.bosch-sensortec.com/media/boschsensortec/downloads/datasheets/bst-bme280-ds002.pdf#page=23)

Record your firmware configuration and test results before advertising board support.
