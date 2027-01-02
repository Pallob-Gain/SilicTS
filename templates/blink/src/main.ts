// SilicTS Blink. Starter code under MIT. See LICENSE-SilicTS.txt.
import { gpio } from '@silicts/hardware';
import { target } from '@silicts/target';

const led = gpio.output({ pin: target.pins.STATUS_LED, initial: false });
let on = false;

function toggle() {
	on = !on;
	led.write(on);
}

setInterval(toggle, 500);
