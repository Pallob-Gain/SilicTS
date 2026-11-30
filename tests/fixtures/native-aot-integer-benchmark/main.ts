// SilicTS ESP32 proven-integer/C++ comparison. Project license not yet selected.
import { timer } from '@silicts/system';
import { nativeChecksum32, nativeYieldingChecksum32 } from '@silicts-libs/aot-integer-benchmark';
import { checksum32, yieldingChecksum32 } from './kernel';

for (let sample = 0; sample < 3; sample++) {
	const alternate = timer.getMicroseconds() % 2 === 0;
	let tsValue = 0;
	let cppValue = 0;
	let tsUs = 0;
	let cppUs = 0;
	let started = 0;

	if (sample % 2 === 0) {
		started = timer.getMicroseconds();
		tsValue = checksum32(alternate);
		tsUs = timer.getMicroseconds() - started;
		started = timer.getMicroseconds();
		cppValue = nativeChecksum32(alternate);
		cppUs = timer.getMicroseconds() - started;
	} else {
		started = timer.getMicroseconds();
		cppValue = nativeChecksum32(alternate);
		cppUs = timer.getMicroseconds() - started;
		started = timer.getMicroseconds();
		tsValue = checksum32(alternate);
		tsUs = timer.getMicroseconds() - started;
	}
	if (tsValue !== cppValue) throw new Error('Pure integer benchmark checksum mismatch');
	console.log('integer pure', sample, 'seed', alternate ? 23 : 17, 'iterations', 20000,
		'checksum', tsValue, 'TS us', tsUs, 'C++ us', cppUs);

	if (sample % 2 === 0) {
		started = timer.getMicroseconds();
		tsValue = yieldingChecksum32(alternate);
		tsUs = timer.getMicroseconds() - started;
		started = timer.getMicroseconds();
		cppValue = nativeYieldingChecksum32(alternate);
		cppUs = timer.getMicroseconds() - started;
	} else {
		started = timer.getMicroseconds();
		cppValue = nativeYieldingChecksum32(alternate);
		cppUs = timer.getMicroseconds() - started;
		started = timer.getMicroseconds();
		tsValue = yieldingChecksum32(alternate);
		tsUs = timer.getMicroseconds() - started;
	}
	if (tsValue !== cppValue) throw new Error('Yielding integer benchmark checksum mismatch');
	console.log('integer yielding', sample, 'seed', alternate ? 23 : 17, 'iterations', 20000,
		'yield every', 1000, 'checksum', tsValue, 'TS us', tsUs, 'C++ us', cppUs);
}

console.log('Native integer benchmark complete');
