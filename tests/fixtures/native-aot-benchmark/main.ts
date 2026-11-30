// SilicTS ESP32 arithmetic/C++ comparison. Project license not yet selected.
import { timer } from '@silicts/system';
import { nativeChecksum, nativeYieldingChecksum } from '@silicts-libs/aot-benchmark';
import { checksum, yieldingChecksum } from './kernel';

const iterations = 20000;
const yieldEvery = 1000;

for (let sample = 0; sample < 3; sample++) {
	// A runtime seed prevents replacing the calculation with a compile-time answer.
	const seed = timer.getMicroseconds() % 65521;
	let tsValue = 0;
	let cppValue = 0;
	let tsUs = 0;
	let cppUs = 0;
	let started = 0;

	// Alternate order to reduce consistent first-run/cache bias.
	if (sample % 2 === 0) {
		started = timer.getMicroseconds();
		tsValue = checksum(seed, iterations);
		tsUs = timer.getMicroseconds() - started;
		started = timer.getMicroseconds();
		cppValue = nativeChecksum(seed, iterations);
		cppUs = timer.getMicroseconds() - started;
	} else {
		started = timer.getMicroseconds();
		cppValue = nativeChecksum(seed, iterations);
		cppUs = timer.getMicroseconds() - started;
		started = timer.getMicroseconds();
		tsValue = checksum(seed, iterations);
		tsUs = timer.getMicroseconds() - started;
	}
	if (tsValue !== cppValue) throw new Error('Pure numeric benchmark checksum mismatch');
	console.log('pure', sample, 'seed', seed, 'iterations', iterations, 'checksum', tsValue, 'TS us', tsUs, 'C++ us', cppUs);

	if (sample % 2 === 0) {
		started = timer.getMicroseconds();
		tsValue = yieldingChecksum(seed, iterations, yieldEvery);
		tsUs = timer.getMicroseconds() - started;
		started = timer.getMicroseconds();
		cppValue = nativeYieldingChecksum(seed, iterations, yieldEvery);
		cppUs = timer.getMicroseconds() - started;
	} else {
		started = timer.getMicroseconds();
		cppValue = nativeYieldingChecksum(seed, iterations, yieldEvery);
		cppUs = timer.getMicroseconds() - started;
		started = timer.getMicroseconds();
		tsValue = yieldingChecksum(seed, iterations, yieldEvery);
		tsUs = timer.getMicroseconds() - started;
	}
	if (tsValue !== cppValue) throw new Error('Yielding numeric benchmark checksum mismatch');
	console.log('yielding', sample, 'seed', seed, 'iterations', iterations, 'yield every', yieldEvery,
		'checksum', tsValue, 'TS us', tsUs, 'C++ us', cppUs);
}

console.log('Native numeric benchmark complete');
