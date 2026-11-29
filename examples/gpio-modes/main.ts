// SilicTS runtime GPIO modes. Project license not yet selected.
// GPIO4 is a free reference pin; disconnect other driven signals before testing outputs.
import { gpio, type GpioMode } from '@silicts/hardware';

const pin = gpio.input({ pin: 4, pull: 'up' });
const modes: GpioMode[] = [
	'input-pullup',
	'output',
	'input-pulldown',
	'output-open-drain',
	'input',
];
let next = 0;

// The same handle becomes writable after changing to an output mode.
pin.setMode('output');
pin.write(true);
console.log('GPIO4:', pin.getMode(), 'level:', pin.read());

// Later output modes retain this HIGH latch. An input reading does not overwrite it.
// Open-drain HIGH releases the line; use an external pull-up on physical hardware.
setInterval(() => {
	pin.setMode(modes[next]);
	console.log('GPIO4:', pin.getMode(), 'level:', pin.read());
	next = (next + 1) % modes.length;
}, 2000);
