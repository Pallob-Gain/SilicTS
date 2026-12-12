// SilicTS application I/O link check for uvm-esp32s3-reference. Project license not selected.
// Build only. This pin assignment is specific to the reference profile.
import { gpio, uart, spi, i2c } from '@silicts/hardware';

const output = gpio.output({ pin: 7, initial: false });
const port = uart.open({ port: 'UART1', pins: { tx: 17, rx: 18 }, baudRate: 115200 });
const temperature = i2c.open({ port: 'I2C0', pins: { sda: 4, scl: 5 }, frequencyHz: 400000 });
const bus = spi.open({ port: 'SPI2', pins: { sck: 12, miso: 13, mosi: 11 } });
port.onData(bytes => {
	output.write(true);
	const result = bus.transfer(bytes, 1000000, 0);
	const sensor = temperature.read(0x48, 2);
	if (result !== null) port.write(result);
	if (sensor !== null) port.write(sensor);
	output.write(false);
});
