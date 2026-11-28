// SilicTS LLVM AOT example. Project license not yet selected.
import { gpio, toggle } from '@silicts/hardware';
import { checksum } from './math';

const led = gpio.output({ pin: 7, initial: false });
toggle(led);
console.log('Checksum:', checksum(1000), 'GPIO7:', led.read());

function operation(): number {
	try {
		throw new Error('Demonstrating native exception handling');
	} finally {
		console.log('Helper cleanup completed');
	}
}

try {
	operation();
} catch (error) {
	console.error(error);
} finally {
	console.log('Application cleanup completed');
}
