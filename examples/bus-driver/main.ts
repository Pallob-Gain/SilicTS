// SilicTS injected-bus driver example. Project license not yet selected.
import { gpio, i2c } from '@silicts/hardware';
import { readTemperature } from './tmp102';

// Reference wiring only: connect a TMP102 (normal mode) at address 0x48.
const bus = i2c.open({ port: 'I2C0', pins: { sda: 4, scl: 5 }, frequencyHz: 400000 });
const button = gpio.input({ pin: 6, pull: 'up', edge: 'falling' });

button.onChange(_level => {
	try {
		console.log('Temperature:', readTemperature(bus, 0x48), 'C');
	} catch (error) {
		console.error(error);
	}
});
console.log('Press the GPIO6 button to read the TMP102');
console.log('Simulation: queue i2c 0 72 1900, then gpio 6 0 for a 25 C sample');
