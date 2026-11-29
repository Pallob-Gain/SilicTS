// SilicTS peripheral interaction example. Project license not yet selected.
// Co-located TSX entry keeps the UI handlers and their resource handles in one module.
import { gpio, spi, i2c } from '@silicts/hardware';
import { target } from '@silicts/target';
import { state } from '@silicts/core';
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { View, Text, Button, render } from '@silicts/ui';

const input = gpio.input({ pin: target.pins.BUTTON, pull: 'up' });
const led = gpio.output({ pin: target.pins.STATUS_LED, initial: false });
// Keep bus wiring explicit in this peripheral configuration walkthrough.
const displayBus = spi.open({
	port: 'SPI2',
	pins: { sck: target.pins.DISPLAY_SCK, mosi: target.pins.DISPLAY_MOSI },
});
// Declaration shown in the simulator's Wiring tab; transfer APIs are future work.
const sensorBus = i2c.open({
	port: 'I2C0',
	pins: { sda: target.pins.I2C_SDA, scl: target.pins.I2C_SCL },
});
const touch = createTouch({});
const display = createDisplay({
	width: 320, height: 240, touch,
	connection: {
		bus: displayBus, cs: target.pins.DISPLAY_CS,
		dc: target.pins.DISPLAY_DC, reset: target.pins.DISPLAY_RESET,
	},
});

function PeripheralDemo() {
	const reading = state('Not sampled');
	const output = state(false);
	const samples = state(0);
	return (
		<View style={{ flex: 1, padding: 12, gap: 6, backgroundColor: '#101820', color: '#eaf2f7' }}>
			<Text style={{ fontSize: 22 }}>GPIO tester</Text>
			<Text>Last GPIO6 read: {reading.value}</Text>
			<Text>Output GPIO7: {output.value ? 'HIGH' : 'LOW'}</Text>
			<Button onClick={() => {
				const high = input.read();
				led.write(high);
				reading.value = high ? 'HIGH' : 'LOW';
				output.value = led.read();
				samples.value++;
				console.log('GPIO6:', high, 'GPIO7:', output.value);
			}}>Read input and drive LED</Button>
			<Text>Samples: {samples.value}</Text>
		</View>
	);
}

console.log('Set GPIO6 in the hardware panel, then read it using the application button.');
render(PeripheralDemo, { display });
