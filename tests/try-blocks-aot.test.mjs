// SilicTS values and native code of try blocks. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

// `fail` throws at another place in each round.
const failing = `
const seen: f64[] = [];
let limit: i32 = 0;
function fail(v: f64): void { seen.push(v); if (seen.length > 6) seen.length = 0; if (seen.length === limit) throw new Error('stop ' + v); }
`;
const report = calls => `
for (limit = 0; limit < 8; limit++) { seen.length = 0; console.log([${calls.map(call => `String(${call})`).join(', ')}].join(' ')); }
`;

test('a counted loop keeps its integer version when an error leaves it', { timeout: 420000 }, t => compareTyped(t, `${failing}
function leave(n: f64): string { let sum: f64 = 0, i: f64 = 0; try { for (; i < n; i++) { sum += i; fail(i); } } catch (e) { return 'left ' + i + ' ' + sum; } return 'done ' + i + ' ' + sum; }
function fixed(): f64 { let sum: f64 = 0; try { for (let i: f64 = 0; i < 20; i++) { fail(i); sum += i; } } catch (e) { return sum * 3; } return sum; }
${report(['leave(3)', 'leave(16)', 'fixed()'])}`, [
	'done 3 3 left 3 6 45',
	'left 0 0 left 6 21 45',
	'left 1 1 left 6 21 45',
	'left 2 3 left 6 21 45',
	'done 3 3 left 0 0 45',
	'done 3 3 left 1 1 45',
	'done 3 3 left 2 3 45',
	'done 3 3 done 16 120 190',
], ir => {
	// One guarded loop with a bound from outside and one that needs no guard.
	assert.equal(ir.match(/^ng1_x\d+_catch_\d+_\d+:/gm)?.length, 2);
}));

test('a handler inside a counted loop belongs to its integer version', { timeout: 420000 }, t => compareTyped(t, `${failing}
function keep(n: f64): string { let sum: f64 = 0, bad: f64 = 0; for (let i: f64 = 0; i < n; i++) { try { fail(i); sum += i; } catch (e) { bad += i; } } return sum + '/' + bad; }
function nest(): string { let sum: f64 = 0, bad: f64 = 0; for (let i: f64 = 0; i < 9; i++) { try { for (let j: f64 = 0; j < 5; j++) { sum += j; fail(j); } sum += 100; } catch (e) { bad += i; } } return sum + '/' + bad; }
function stop(n: f64): string { let sum: f64 = 0, i: f64 = 0; for (; i < n; i++) { try { fail(i); sum += i; } catch (e) { break; } } return sum + '/' + i; }
${report(['keep(3)', 'keep(30)', 'nest()', 'stop(20)'])}`, [
	'3/0 381/54 445/20 15/6',
	'3/0 377/58 447/20 15/6',
	'2/1 373/62 450/20 15/6',
	'1/2 369/66 454/20 15/6',
	'3/0 365/70 553/16 0/1',
	'3/0 360/75 554/16 0/1',
	'3/0 385/50 444/20 15/6',
	'3/0 435/0 990/0 190/20',
], ir => {
	assert.ok(ir.match(/^catch_\d+_\d+\.i:/gm)?.length >= 2);
}));

test('a loop outside of a try block keeps its integer version beside a loop with one', { timeout: 420000 }, t => compareTyped(t, `
let ticks: i32 = 0;
function tick(a: f64): f64 { if (++ticks % 7 === 0) throw new Error('t' + a); return a; }
function outside(n: f64, m: f64): f64 {
	let r: f64 = 0.5;
	for (let i: f64 = 0; i < n; i++) { let s: f64 = 0; for (let j: f64 = 0; j < m; j++) s += j * 3; try { r = r * 0.5 + tick(s); } catch (e) { r = 1; } }
	return r;
}
function two(n: f64, m: f64): f64 {
	let r: f64 = 0;
	for (let i: f64 = 0; i < n; i++) { try { tick(i + 0); tick(i + 1); tick(i + 2); tick(i + 3); r = i; } catch (e) { r = 1; } }
	for (let i: f64 = 0; i < m; i++) { r = i * 3; tick(i + 0); tick(i + 1); tick(i + 2); }
	return r;
}
console.log(outside(6, 10), outside(5, 20)); ticks = 0; console.log(outside(5, 9));
try { console.log(two(6, 10)); } catch (e) { console.log(e.message); }
for (let m: f64 = 0; m < 4; m++) { ticks = 0; try { console.log(two(6, m), ticks); } catch (e) { console.log(e.message, ticks); } }`, [
	'265.7890625 1068.8125',
	'209.265625',
	't2',
	'1 21',
	'0 24',
	'3 27',
	't2 28',
], ir => {
	// The outer loop of `outside` calculates in floats, and both loops of
	// `two` together exceed the size of all copies in one function.
	// Neither has a copy with a handler. The third loop is the last one above.
	assert.equal(ir.match(/^ng1_pre_\d+:/gm)?.length, 3);
	assert.doesNotMatch(ir, /^catch_\d+_\d+\.i:/m);
}));

test('expanded methods keep their own handlers and the order of effects', { timeout: 420000 }, t => compareTyped(t, `
const log: string[] = [];
class Meter {
	sum: i32 = 0; last: i32 = 0;
	guard(by: i32): i32 { try { if (by % 4 === 3) throw new Error('g' + by); this.sum += by; } catch (error) { log.push(error.message); this.last = by; } return this.sum; }
	close(by: i32): i32 { try { if (by % 5 === 2) throw new Error('c' + by); if (by === 4) return -1; this.sum++; } finally { this.last++; } return this.last; }
	async later(by: i32): Promise<i32> { try { if (by % 3 === 1) throw new Error('l' + by); this.sum += 2; } catch (error) { log.push(error.message); if (by === 7) throw error; } return this.sum; }
}
const meter = new Meter();
function run(n: i32): i32 {
	let all = 0;
	for (let i = 0; i < n; i++) { all += meter.guard(i); try { all += meter.close(i); } catch (error) { log.push('out ' + error.message); all += meter.guard(i + 1); } }
	return all;
}
async function wait(n: i32): Promise<i32> {
	let all = 0;
	for (let i = 0; i < n; i++) try { all += await meter.later(i); } catch (error) { log.push('late ' + error.message); all += 100; }
	return all;
}
console.log(run(9), meter.sum, meter.last, log.join(' ')); log.length = 0;
wait(9).then(all => console.log(all, meter.sum, meter.last, log.join(' ')));`, [
	'185 40 9 out c2 g3 g3 g7 out c7',
	'470 52 9 l1 l4 l7 late l7',
], () => {}));

test('copies of a finally block keep the order of all effects', { timeout: 420000 }, t => compareTyped(t, `
const log: string[] = [];
let count: i32 = 0;
function check(value: i32, bad: i32): i32 { if (value === bad) throw new Error('e' + value); return value; }
function ways(n: i32, bad: i32): string {
	let all: i32 = 0;
	outer: for (let i: i32 = 0; i < n; i++) {
		try {
			for (let j: i32 = 0; j < 4; j++) {
				try {
					if (j === 1) continue;
					if (i === 3) break;
					if (i === 5) continue outer;
					if (i === 6) return 'early ' + all;
					all += check(i * 4 + j, bad);
				} finally { let steps: i32 = 0; while (steps < j) steps++; all += steps; count++; }
			}
			try { all += check(i, bad - 7); } catch (error) { log.push('in ' + error.message); if (i === 2) throw error; } finally { try { check(i, 4); } catch (error) { log.push('f ' + error.message); } }
		} catch (error) { log.push('out ' + error.message); all += 1000; } finally { all += 100; count += 10; }
	}
	return 'end ' + all;
}
function replace(kind: i32): i32 { for (;;) { try { if (kind === 0) throw new Error('lost'); return kind; } finally { if (kind < 2) break; } } return -1; }
async function later(n: i32, bad: i32): Promise<string> {
	let all: i32 = 0;
	for (let i: i32 = 0; i < n; i++) {
		try { all += await check(i, bad); if (i === 4) return 'early ' + all; } catch (error) { await null; log.push(error.message); } finally { await null; all += 10; count++; }
	}
	return 'end ' + all;
}
for (let k: i32 = 0; k < 12; k++) console.log(ways(k, k + 3), count);
console.log(log.join(' ')); log.length = 0;
console.log(replace(0), replace(1), replace(2), replace(3));
for (let k: i32 = 0; k < 7; k++) console.log(await later(k, k - 3), count, log.join(' '));`, [
	'end 0 0',
	'end 111 14',
	'end 235 42',
	'end 1355 83',
	'end 1467 136',
	'end 1600 200',
	'end 1736 278',
	'early 1709 366',
	'early 1721 455',
	'early 738 544',
	'early 738 633',
	'early 738 722',
	'out e6 in e0 out e7 in e1 out e8 f e4 in e2 out e2 f e4 out e10 in e3 f e4 out e11 in e4 f e4 f e4 f e4 f e4',
	'-1 -1 2 3',
	'end 0 722 ',
	'end 10 723 ',
	'end 21 725 ',
	'end 33 728 e0',
	'end 45 732 e0 e1',
	'early 48 737 e0 e1 e2',
	'early 47 742 e0 e1 e2 e3',
], () => {}));

test('copies of a string switch keep their own table', { timeout: 420000 }, t => compareTyped(t, `
class Meter {
	sum: i32 = 0;
	add(by: i32, u0: string, u1: string, u2: string, u3: string, u4: string, u5: string): i32 { this.sum += by; return this.sum; }
	sub(by: i32, u0: string, u1: string, u2: string, u3: string): i32 { this.sum -= by; return this.sum; }
}
const meter = new Meter();
function fill(n: i32): i32 {
	for (let i: i32 = 0; i < n; i++) { meter.add(i, 'unit 0', 'unit 1', 'unit 2', 'unit 3', 'unit 4', 'unit 5'); meter.sub(1, 'part 0', 'part 1', 'part 2', 'part 3'); }
	return meter.sum;
}
console.log(fill(4));
class Reader {
	errors: i32 = 0;
	plain(word: string): i32 { switch (word) { case 'green': return 21; case 'cyan': return 22; case 'red': return 23; case 'blue': return 24; default: return 20; } }
	code(word: string): i32 {
		try {
			if (word.length > 6) throw new Error('long ' + word);
			switch (word) { case 'red': return 1; case 'green': return 2; case 'blue': return 3; case 'cyan': return 4; default: return 0; }
		} catch (error) { this.errors++; return -1; }
	}
	size(word: string): i32 {
		try {
			if (word.length > 6) throw new Error('large ' + word);
			switch (word) { case 'cyan': return 11; case 'blue': return 12; case 'red': return 13; case 'green': return 14; default: return 10; }
		} catch (error) { this.errors++; return -2; }
	}
}
const reader = new Reader();
let last: i32 = 0;
function weigh(word: string, limit: i32): i32 {
	let all: i32 = 0;
	for (let i: i32 = 0; i < 4; i++) {
		try { if (i === limit) return all; if (word.length === i + 2) continue; all += i; }
		finally { switch (word) { case 'blue': last = 31; break; case 'red': last = 32; break; case 'cyan': last = 33; break; case 'green': last = 34; break; default: last = 30; } all += last; }
	}
	return -all;
}
for (const word of ['red', 'green', 'magenta', 'cyan', 'none', 'blue'])
	console.log(reader.plain(word), reader.code(word), reader.size(word), reader.errors, weigh(word, 2), weigh(word, 9), last);`, [
	'2',
	'23 1 13 0 64 -133 32',
	'21 2 14 0 69 -139 34',
	'20 -1 -2 2 61 -126 30',
	'22 4 11 2 67 -136 33',
	'20 0 10 2 61 -124 30',
	'24 3 12 2 63 -128 31',
], () => {}));

test('lists, tables and records keep their direct access around an error', { timeout: 420000 }, t => compareTyped(t, `
interface Point { x: i32; y: f32; }
const points: Point[] = [{ x: 1, y: 2 }, { x: 3, y: 4 }], table = new Map<i32, i32>([[1, 5], [2, 7]]), rows: f32[][] = [[1, 2, 3], [4, 5, 6]];
const shared: i32[] = [1, 2, 3, 4];
let calls: i32 = 0;
function touch(at: i32): i32 {
	calls++;
	if (calls % 5 === 0) { shared.push(calls); points.push({ x: calls, y: 1 }); table.set(calls, 1); rows[0].push(9); throw new Error('at ' + at); }
	if (calls % 7 === 0) { shared.splice(3); rows[1] = [7, 8]; points[0] = { x: 50, y: 5 }; }
	return at;
}
function walk(n: i32): string {
	let sum = 0, failed = 0, total: f32 = 0;
	for (let k = 0; k < n; k++) {
		try { for (let i = 0; i < shared.length; i++) { sum += shared[i]; touch(i); if (i < shared.length) shared[i] = shared[i] + k; } } catch (error) { failed++; sum += shared[shared.length - 1]; }
		try { for (const p of points) { sum += p.x; p.x += touch(1); total += p.y; } } catch (error) { failed += 10; points[0].x++; }
		try { for (let i = 0; i < 9; i++) sum += (table.get(i) ?? 1) * touch(i); } catch (error) { failed += 100; sum += table.get(5) ?? 0; }
		try { for (let i = 0; i < rows.length; i++) for (let j = 0; j < rows[i].length; j++) { total += rows[i][j]; touch(j); } } catch (error) { failed += 1000; total += rows[0][0]; }
	}
	return sum + ' ' + failed + ' ' + total + ' ' + shared.join('.') + ' ' + table.size + ' ' + points.length + ' ' + rows[0].length;
}
console.log(walk(1), walk(4)); console.log(walk(3), calls);`, [
	'34 1110 25 1.2.3.15 5 5 6 421 4440 105 7.8.9.65.70.75 17 17 18',
	'648 3331 96 10.11.12.120.125 27 27 28 125',
], () => {}));
