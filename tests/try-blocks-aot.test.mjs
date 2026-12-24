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
