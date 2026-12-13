// ES3C28P offline class-identity control. Project license not yet selected.
import { scheduler, timer } from '@silicts/system';

class Reading { read() { return 1; } }
class Direct extends Reading {}
class Calibrated extends Reading { override read() { return 2; } }
class Derived extends Calibrated {}

function sensor(kind: number): Reading {
	if (kind === 0) return new Direct();
	if (kind === 1) return new Calibrated();
	return new Derived();
}

function measure(item: Reading, round: number) {
	// The constructor is a mutable input to the second test. Both loops
	// observe the same object, and neither includes factory allocation.
	let selected = Calibrated;
	if (round < 0) selected = Derived;
	let a = 0, b = 0, c = 0, d = 0;
	scheduler.yield();
	const start = timer.getMicroseconds();
	for (let i = 0; i < 128; i++) {
		if (item instanceof Calibrated) a += 2;
		else a += 1;
	}
	const byId = timer.getMicroseconds() - start;
	scheduler.yield();
	const second = timer.getMicroseconds();
	for (let i = 0; i < 128; i++) {
		if (item instanceof selected) b += 2;
		else b += 1;
	}
	const byPrototype = timer.getMicroseconds() - second;
	scheduler.yield();
	const third = timer.getMicroseconds();
	for (let i = 0; i < 128; i++) c += item.read();
	const direct = timer.getMicroseconds() - third;
	scheduler.yield();
	const fourth = timer.getMicroseconds();
	for (let i = 0; i < 128; i++) {
		if (item instanceof Calibrated) d += item.read();
		else d += item.read();
	}
	const guarded = timer.getMicroseconds() - fourth;
	console.log('IDENTITY', round, byId, byPrototype, direct, guarded, a, b, c, d);
}
for (let i = 0; i < 30; i++) measure(sensor(i % 3), i);
console.log('IDENTITY done');
