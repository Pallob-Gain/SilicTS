// SilicTS counter startup with custom reference wiring. No project license selected.
import { spi, i2c } from '@silicts/hardware';
import { target } from '@silicts/target';
import { createDisplay } from '@silicts/display';
import { createTouch } from '@silicts/touch';
import { render } from '@silicts/ui';
import { App } from './app';

// Explicit SPI display and I2C touch wiring for the custom reference board.
const displayBus = spi.open({
	port: 'SPI2',
	pins: { sck: target.pins.DISPLAY_SCK, mosi: target.pins.DISPLAY_MOSI },
});

const touchBus = i2c.open({
	port: 'I2C0',
	pins: { sda: target.pins.I2C_SDA, scl: target.pins.I2C_SCL },
	frequencyHz: 400000,
});
const touch = createTouch({
	driver: 'ft6336g',
	connection: {
		bus: touchBus,
		address: 0x38,
		reset: target.pins.GPIO15,
		interrupt: target.pins.GPIO16,
	},
});
const display = createDisplay({
	driver: 'st7789',
	width: 320,
	height: 240,
	rotation: 90,
	touch,
	connection: {
		bus: displayBus,
		cs: target.pins.DISPLAY_CS,
		dc: target.pins.DISPLAY_DC,
		reset: target.pins.DISPLAY_RESET,
	},
});

console.log('Counter application started');
render(App, { display });
