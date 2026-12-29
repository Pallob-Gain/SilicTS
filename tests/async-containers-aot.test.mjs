// SilicTS lists, records and classes behind an await. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

const start = `interface Item { id: i32; on: boolean; }
function tick(): Promise<void> { return Promise.resolve(0).then(() => {}); }
function sum(list: Item[]): i32 { let all = 0; for (const item of list) if (item.on) all += item.id; return all; }
function total(list: f32[]): f32 { let all: f32 = 0; for (const x of list) all += x; return all; }
function fill(count: i32): Item[] { const list: Item[] = []; for (let i = 0; i < count; i++) list.push({ id: i, on: i % 2 === 0 }); return list; }
`;
// Reads, writes and calls that look a name up in an object of unknown form.
const general = /call i32 @uvm_aot_(?:property_get_scalar|property_set|invoke_method)\(/;

test('a promise delivers a list, a record or an instance with its direct layout', { timeout: 360000 }, t => compareTyped(t, start + `
class Device {
	count: i32 = 0;
	constructor(readonly step: i32) {}
	bump(): i32 { this.count += this.step; return this.count; }
}
async function load(count: i32): Promise<Item[]> { await tick(); return fill(count); }
async function lanes(count: i32): Promise<f32[]> {
	const list: f32[] = [];
	for (let i = 0; i < count; i++) { if (i === 3) await tick(); list.push(f32(i) / 2); }
	return list;
}
async function open(step: i32): Promise<Device> { await tick(); return new Device(step); }
async function nested(count: i32): Promise<Item[]> { return load(count); }
const last = async (list: Item[]): Promise<Item> => list[list.length - 1];
async function main(): Promise<void> {
	const pending = load(9);
	const list = await lanes(8), device = await open(3), items = await nested(12);
	for (let i = 0; i < 5; i++) device.bump();
	const end = await last(items);
	end.id = 100;
	end.on = true;
	console.log(sum(items), sum(await pending), total(list), device.count);
}
await main();
`, ['130 20 14 15'], ir => {
	assert.doesNotMatch(ir, general);
	for (const direct of ['record_view', 'field_get_scalar', 'lane_list_window', 'seq_get_open'])
		assert.match(ir, new RegExp(`call \\w+ @uvm_aot_${direct}\\(`));
}));

test('a handler, a list of promises and a new promise keep the direct layout', { timeout: 360000 }, t => compareTyped(t, start + `
interface Source { read(): Promise<Item[]>; }
class Direct implements Source { async read(): Promise<Item[]> { return fill(4); } }
class Late implements Source {
	read(): Promise<Item[]> { return new Promise<Item[]>(resolve => { Promise.resolve(0).then(() => resolve(fill(6))); }); }
}
async function one(count: i32): Promise<Item[]> { await tick(); return fill(count); }
async function chained(count: i32): Promise<Item[]> { return fill(count); }
async function either(list: Item[] | null): Promise<Item[] | null> { await tick(); return list; }
const sources: Source[] = [new Direct(), new Late()];
let read = 0;
for (const source of sources) read += sum(await source.read());
const [a, b] = await Promise.all([one(5), one(7)]);
const then = await chained(8).then(list => { list.push({ id: 50, on: true }); return list; });
const none = await either(null), some = await either(fill(3));
console.log(read, sum(a), sum(b), sum(then), none === null, some ? sum(some) : -1);
`, ['8 6 12 62 true 2'], ir => assert.doesNotMatch(ir, general)));

test('a promise with another use keeps the general layout', { timeout: 360000 }, t => compareTyped(t, start + `
async function one(count: i32): Promise<Item[]> { await tick(); return fill(count); }
for (const result of await Promise.allSettled([one(5), one(7)])) if (result.status === 'fulfilled') console.log(sum(result.value));
`, ['6', '12'], ir => assert.match(ir, general)));

test('a promise in a record, a Map or a list still delivers its own value', { timeout: 360000 }, t => compareTyped(t, start + `
interface Job { name: string; done: Promise<Item[]>; }
async function work(count: i32): Promise<Item[]> { if (count & 1) await tick(); return fill(count); }
const jobs: Job[] = [];
for (let i = 1; i < 6; i++) jobs.push({ name: 'j' + i, done: work(i) });
const table = new Map<i32, Promise<Item[]>>();
table.set(1, work(9));
let text = '';
for (const job of jobs) text += job.name + ':' + sum(await job.done) + ' ';
const kept = table.get(1);
if (kept) text += sum(await kept);
const list = [work(3), work(4)];
for (const promise of list) text += ' ' + (await promise).length;
console.log(text);
`, ['j1:0 j2:0 j3:2 j4:2 j5:6 20 3 4'], () => {}));

test('a JavaScript module awaits values and promises alike', { timeout: 360000 }, t => compareTyped(t, {
	source: `import { gather } from './gather.js';
console.log(await gather([1, 2, 3]));
`,
	files: { 'gather.js': `
/** @param {number[]} list */
async function twice(list) { return list.map(n => n * 2); }
/** @param {number[]} list */
export async function gather(list) {
	const same = await list, other = await twice(list), again = await Promise.resolve(other);
	let all = 0;
	for (let i = 0; i < same.length; i++) { same[i] += 1; all += list[i]; }
	for (const n of again) all += n;
	return all;
}
` },
}, ['21'], () => {}));
