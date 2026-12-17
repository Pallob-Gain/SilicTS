// SilicTS closed receiver families. Project license not selected.
import { timer } from '@silicts/system';

class Base {
	constructor(public n: int) {}
	read(i: int) { return this.n + i; }
	get offset(): int { return this.n + 1; }
}
class Middle extends Base {
	override read(i: int) { return this.n + i + 10; }
}
class Last extends Middle {
	override get offset(): int { return this.n + 21; }
}
class A extends Base {}
class B extends Middle {}
class C extends Last {}
class D extends Base {}
class E extends Middle {}
class F extends Last {}
class G extends Base {}
class H extends Middle {}
class I extends Last {}
class J extends Base {}
class K extends Middle {}
class L extends Last {}

function measure(which: int) {
	let item: Base = new A(0);
	if (which === 1) item = new B(1);
	if (which === 2) item = new C(2);
	if (which === 3) item = new D(3);
	if (which === 4) item = new E(4);
	if (which === 5) item = new F(5);
	if (which === 6) item = new G(6);
	if (which === 7) item = new H(7);
	if (which === 8) item = new I(8);
	if (which === 9) item = new J(9);
	if (which === 10) item = new K(10);
	if (which === 11) item = new L(11);

	let sum = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 64; i++) sum += item.read(i) + item.offset;
	const elapsed = timer.getMicroseconds() - start;
	const family = which % 3;
	const expected = 2016 + 64 * (which * 2 + 1 + (family === 0 ? 0 : family === 1 ? 10 : 30));
	if (sum !== expected) throw new Error('Bad inherited dispatch');
	return elapsed;
}

for (let round = 0; round < 14; round++) {
	let elapsed: i64 = 0;
	for (let i = 0; i < 12; i++) elapsed += measure(i);
	console.log('FAMILY_BENCH', round, elapsed);
}
console.log('FAMILY_DONE');
