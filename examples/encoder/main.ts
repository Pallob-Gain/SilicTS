// SilicTS PCNT quadrature input and synchronized RMT output. No project license selected.
import { gpio, pcnt, rmt } from '@silicts/hardware';

// Custom reference wiring: connect GPIO8 -> GPIO4 and GPIO9 -> GPIO5.
// For a physical encoder instead, connect its A/B outputs to GPIO4/GPIO5.
const encoder = pcnt.openEncoder({ pins: { a: 4, b: 5 }, filterNs: 1000 });
const generator = rmt.openEncoder({ pins: { a: 8, b: 9 }, frequencyHz: 1000 });
const button = gpio.input({ pin: 6, pull: 'up', debounceMs: 30 });

// Finite bursts are useful for checking exact counts: +40 followed by -16.
button.attachInterrupt(() => {
	encoder.clear();
	generator.generate(10, 1);
	console.log('Forward 10 cycles:', encoder.read(), 'counts (expected 40 when wired)');
	generator.generate(4, -1);
	console.log('Reverse 4 cycles:', encoder.read(), 'counts (expected 24 when wired)');
}, 'falling');

setInterval(() => console.log('Encoder position:', encoder.read()), 1000);
console.log('Encoder ready: A GPIO4, B GPIO5. Generator: A GPIO8, B GPIO9.');
console.log('Connect both loopback wires, then press GPIO6 to test forward/reverse.');
// For continuous output use generator.start(1) or generator.start(-1), then generator.stop().
