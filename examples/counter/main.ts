// SilicTS counter startup with custom reference wiring. No project license selected.
import { spi } from '@silicts/hardware';
import { target } from '@silicts/target';
import { createDisplay } from '@silicts/display';
import { render } from '@silicts/ui';
import { App } from './app';

const displayBus = spi.open({
	port: 'SPI2',
	pins: { sck: target.pins.DISPLAY_SCK, mosi: target.pins.DISPLAY_MOSI },
});

const display = createDisplay({
	driver: 'st7789',
	width: 320,
	height: 240,
	connection: {
		bus: displayBus,
		cs: target.pins.DISPLAY_CS,
		dc: target.pins.DISPLAY_DC,
		reset: target.pins.DISPLAY_RESET,
	},
});

console.log('Counter application started');
render(App, { display });
