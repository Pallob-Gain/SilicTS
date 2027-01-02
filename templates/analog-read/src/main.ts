// SilicTS Analog Read. Starter code under MIT. See LICENSE-SilicTS.txt.
import { adc } from '@silicts/hardware';
import { target } from '@silicts/target';

const sensor = adc.open({ pin: target.pins.GPIO1 });

function sample() {
	console.log('ADC', sensor.read());
}

setInterval(sample, 500);
