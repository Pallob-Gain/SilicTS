// SilicTS shared suffix reference probe. Project license not selected.
import { timer } from '@silicts/system';

// If x is false, skip the nested test. Otherwise the route to the common
// suffix can cost one extra instruction. Both paths must keep identity.
function choose(x: boolean, y: boolean, z: boolean, a: number[], b: number[], c: number[]) {
	if (x) {
		if (y) return a;
	}
	if (z) return b;
	return c;
}
function work(round: number) {
	const a = [1], b = [2], c = [3];
	let value = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 1024; i++) value += choose((i & 1) === 0, (i & 2) === 0, (i & 4) === 0, a, b, c)[0];
	console.log('JOIN_BENCH', round, timer.getMicroseconds() - start, value);
}
for (let i = 0; i < 27; i++) work(i);
console.log('JOIN_DONE');
