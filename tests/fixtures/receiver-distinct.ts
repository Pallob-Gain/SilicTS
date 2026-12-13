// SilicTS distinct receiver dispatch benchmark. Project license not selected.
import { timer } from '@silicts/system';

class Base {
	constructor(public offset: number) {}
	read(n: number) { return n + this.offset; }
}
class C1 extends Base { override read(n: number) { return n + this.offset + 1; } }
class C2 extends Base { override read(n: number) { return n + this.offset + 2; } }
class C3 extends Base { override read(n: number) { return n + this.offset + 3; } }
class C4 extends Base { override read(n: number) { return n + this.offset + 4; } }
class C5 extends Base { override read(n: number) { return n + this.offset + 5; } }
class C6 extends Base { override read(n: number) { return n + this.offset + 6; } }
class C7 extends Base { override read(n: number) { return n + this.offset + 7; } }
class C8 extends Base { override read(n: number) { return n + this.offset + 8; } }
class C9 extends Base { override read(n: number) { return n + this.offset + 9; } }
class C10 extends Base { override read(n: number) { return n + this.offset + 10; } }
class C11 extends Base { override read(n: number) { return n + this.offset + 11; } }

function measure(which: number) {
	let item = new Base(1);
	if (which === 1) item = new C1(2);
	if (which === 2) item = new C2(3);
	if (which === 3) item = new C3(4);
	if (which === 4) item = new C4(5);
	if (which === 5) item = new C5(6);
	if (which === 6) item = new C6(7);
	if (which === 7) item = new C7(8);
	if (which === 8) item = new C8(9);
	if (which === 9) item = new C9(10);
	if (which === 10) item = new C10(11);
	if (which === 11) item = new C11(12);
	let sum = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 64; i++) sum += item.read(i);
	const elapsed = timer.getMicroseconds() - start;
	if (sum !== 2016 + 64 * (2 * which + 1)) throw new Error('Bad receiver selection');
	return elapsed;
}

for (let round = 0; round < 14; round++) {
	let elapsed = 0;
	for (let i = 0; i < 12; i++) elapsed += measure(i);
	console.log('DISTINCT_BENCH', round, elapsed);
}
console.log('DISTINCT_DONE');
