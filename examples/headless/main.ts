// SilicTS display-free GPIO startup. No project license selected.
import { gpio } from '@silicts/hardware';
import { target } from '@silicts/target';

const led = gpio.output({ pin: target.pins.STATUS_LED, initial: false });
const button = gpio.input({ pin: target.pins.BUTTON, pull: 'up' });

led.write(true);
console.log('Display-free application started');
console.log(led.read());
console.log(button.read());
