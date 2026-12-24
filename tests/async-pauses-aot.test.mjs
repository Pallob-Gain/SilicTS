// SilicTS values across an await in native code. Project license not selected.
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

// `tick` parks its caller. `change` runs in another job before the caller
// continues, so nothing read before the wait may be reused after it.
const start = `function tick(): Promise<void> { return Promise.resolve(0).then(() => {}); }
function later(change: () => void): Promise<void> { return Promise.resolve(0).then(change); }
`;

test('a loop sees what another job did to its list, view, record and Map', { timeout: 360000 }, t => compareTyped(t, start + `
interface Item { on: boolean; id: i32; }
async function lists(list: i32[]): Promise<i32> {
	let sum = 0;
	for (let i = 0; i < list.length; i++) {
		sum += list[i];
		if (i === 2) await later(() => { list.pop(); list[3] = 1000; });
		if (i === 4) await later(() => { for (let n = 0; n < 40; n++) list.push(n); });
	}
	return sum;
}
let bytes = new Uint8Array([1, 2, 3, 4]);
async function views(): Promise<i32> {
	let sum = 0;
	for (let turn = 0; turn < 3; turn++) {
		for (let i = 0; i < bytes.length; i++) sum += bytes[i];
		await later(() => { if (turn === 0) bytes[0] = 100; else bytes = new Uint8Array([7, 7]); });
	}
	return sum;
}
async function records(items: Item[]): Promise<i32> {
	let sum = 0;
	for (const item of items) {
		if (item.on) sum += item.id;
		await later(() => { item.id += 100; for (const other of items) other.on = !other.on; });
		sum += item.id;
	}
	return sum;
}
async function maps(table: Map<i32, i32>): Promise<i32> {
	let sum = 0;
	for (const [key, value] of table) {
		sum += key * value;
		if (key === 1) await later(() => { table.delete(2); table.set(9, 50); });
	}
	for (let i = 0; i < 10; i++) sum += table.get(i) ?? 0;
	await later(() => { table.clear(); table.set(0, 5); });
	for (let i = 0; i < 10; i++) sum += table.get(i) ?? 1;
	return sum;
}
console.log(await lists([1, 2, 3, 4, 5, 6]), await views());
console.log(await records([{ on: true, id: 1 }, { on: false, id: 2 }, { on: true, id: 3 }]));
console.log(await maps(new Map<i32, i32>([[1, 2], [2, 3], [3, 4]])));
`, [
	`${1 + 2 + 3 + 1000 + 5 + 780} ${10 + 109 + 14}`,
	// Every record is on when its turn comes.
	`${1 + 101 + 2 + 102 + 3 + 103}`,
	`${2 + 12 + 450 + (2 + 4 + 50) + (5 + 9)}`,
], () => {}));

test('a local keeps its last value on both edges of every await', { timeout: 360000 }, t => compareTyped(t, start + `
const seen: string[] = [];
function note(n: i32, x: f32, b: boolean): void { seen.push(n + ':' + x + ':' + b); }
async function reject(n: i32): Promise<i32> { await tick(); if (n % 3 === 0) throw new Error('n' + n); return n; }
async function edges(count: i32): Promise<i32> {
	let total = 0, last = 0;
	let half: f32 = 0;
	let even = false;
	for (let i = 0; i < count; i++) {
		half += 0.5;
		even = !even;
		try {
			last = i * 10;
			total += await reject(i);
			last++;
		} catch (error) {
			total += last + error.message.length;
			half = -half;
			note(last, half, even);
		} finally {
			if (i & 1) await 0;
			total++;
		}
		last += 2;
		if (i === 4) note(last, half, even);
	}
	note(total, half, even);
	return total + last;
}
async function ready(count: i32): Promise<string> {
	let a = 1, b = 0;
	let wide: i64 = 1;
	let real: f64 = 0.25;
	for (let i = 0; i < count; i++) {
		const next = (a + b) & 0xffff;
		b = a;
		a = next;
		await i;
		wide = wide * 3 + i64(a);
		if (i === 5) await tick();
		real += f64(b) / 8;
		wide %= 1000003;
	}
	return a + ' ' + b + ' ' + wide + ' ' + real;
}
console.log(await edges(8));
console.log(seen.join(' '));
console.log(await ready(20));
`, (() => {
	const seen = [];
	let total = 0, last = 0, half = 0, even = false;
	const note = (n, x, b) => seen.push(n + ':' + x + ':' + b);
	for (let i = 0; i < 8; i++) {
		half += 0.5;
		even = !even;
		last = i * 10;
		if (i % 3) { total += i; last++; } else { total += last + 2; half = -half; note(last, half, even); }
		total++;
		last += 2;
		if (i === 4) note(last, half, even);
	}
	note(total, half, even);
	let a = 1, b = 0, wide = 1n, real = 0.25;
	for (let i = 0; i < 20; i++) {
		[a, b] = [a + b & 0xffff, a];
		wide = wide * 3n + BigInt(a);
		real += b / 8;
		wide %= 1000003n;
	}
	return [`${total + last}`, seen.join(' '), `${a} ${b} ${wide} ${real}`];
})(), () => {}));

test('records, text and copies built around an await belong to one owner', { timeout: 360000 }, t => compareTyped(t, start + `
interface Point { x: i32; y: i32; name: string; }
async function build(count: i32): Promise<string> {
	const points: Point[] = [];
	let label = 'p';
	for (let i = 0; i < count; i++) {
		const x = i * 3;
		if (i % 4 === 1) await tick();
		const point: Point = { x, y: await i, name: label + i };
		points.push(point);
		await point.y;
		point.y += points[i].x;
		label = i % 5 === 4 ? 'q' + i : label;
	}
	let sum = 0, names = '';
	for (const { x, y, name } of points) { sum += x * y; names += name; }
	return sum + ' ' + names;
}
async function swap(turns: i32): Promise<string> {
	let left = ['a', 'b'], right = ['c'];
	let text = '';
	for (let i = 0; i < turns; i++) {
		const hold = left;
		left = right;
		if (i & 1) await tick();
		right = hold;
		left.push('' + i);
		text = left.join('') + '/' + right.join('');
		await text;
	}
	return text;
}
async function grow(limit: i32): Promise<i32> {
	const table = new Map<i32, i32>(), seen = new Set<i32>();
	for (let i = 0; i < limit; i++) table.set(i, i);
	await tick();
	for (let i = 0; i < limit; i++) { seen.add(i * 2); if (i === 30) await tick(); }
	let hits = 0;
	for (let i = 0; i < limit; i++) if (seen.has(i)) hits += table.get(i) ?? 0;
	return hits + table.size + seen.size;
}
console.log(await build(11));
console.log(await swap(5));
console.log(await grow(64));
`, (() => {
	let label = 'p', sum = 0, names = '';
	for (let i = 0; i < 11; i++) {
		names += label + i;
		sum += i * 3 * (i + i * 3);
		if (i % 5 === 4) label = 'q' + i;
	}
	let left = ['a', 'b'], right = ['c'];
	for (let i = 0; i < 5; i++) { [left, right] = [right, left]; left.push('' + i); }
	return [`${sum} ${names}`, `${left.join('')}/${right.join('')}`, `${2 * 31 * 32 / 2 + 128}`];
})(), () => {}));
