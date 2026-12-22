// SilicTS NG4 ready-await ordering fixtures. Project license not selected.

// Run these in sequence to keep the independent traces identifiable without
// paying for a new link per expression. No timer competes with this sequence.
export const ready = `
async function first(): Promise<void> {
	const before = Promise.resolve(1).then(n => {
		console.log('T1 before', n);
		return n + 1;
	}).then(n => console.log('T1 chained', n));
	const value = await 7;
	console.log('T1 value', value);
	const after = Promise.resolve(3).then(n => console.log('T1 after', n));
	await 8;
	console.log('T1 resumed');
	await before;
	await after;
}
await first();

async function cleanup(fail: boolean): Promise<int> {
	try {
		const result = await 4;
		if (fail) throw new Error('body');
		return result;
	} finally {
		console.log('T4 finally', fail);
		await Promise.resolve();
		console.log('T4 cleaned', fail);
	}
}
console.log('T4 return', await cleanup(false));
try { await cleanup(true); } catch (error) { console.log('T4 throw', error.message); }

async function closeEarly() {
	const stream = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<int, undefined>> {
					return { done: false, value: 5 };
				},
				async return(): Promise<IteratorResult<int, undefined>> {
					console.log('T5 closing');
					await 0;
					console.log('T5 closed');
					return { done: true, value: undefined };
				}
			};
		}
	};
	for await (const value of stream) {
		console.log('T5 value', value);
		Promise.resolve().then(() => console.log('T5 reaction'));
		break;
	}
	console.log('T5 after break');
}
await closeEarly();

async function rejected(): Promise<void> {
	await 0;
	try { await Promise.reject(new Error('resumed')); }
	catch (error) { console.log('T6 caught', error.message); }
}
await rejected();

async function child(label: string): Promise<int> {
	await 0;
	console.log('T8 child', label);
	return 8;
}
async function waiter(p: Promise<int>, label: string): Promise<void> {
	const value = await p;
	console.log('T8 waiter', label, value);
}
async function adopt(): Promise<int> { return child('adopted'); }
console.log('T8 one', await child('one'));
const shared = child('reaction');
shared.then(n => console.log('T8 reaction', n));
console.log('T8 E7', await shared);
const pending = child('two');
const left = waiter(pending, 'left');
const right = waiter(pending, 'right');
await left;
await right;
const wrapped = adopt();
Promise.resolve().then(() => console.log('T8 sibling')).then(() => console.log('T8 chain'));
console.log('T8 adoption', await wrapped);
const other = child('other ready job');
Promise.resolve().then(() => console.log('T8 already ready'));
console.log('T8 parent', await other);

function* numbers(): Generator<int, void, undefined> {
	try { yield 1; yield 2; } finally { console.log('T9 child done'); }
}
function* delegated(): Generator<int, void, undefined> {
	yield* numbers();
	console.log('T9 parent done');
}
async function consume(): Promise<void> {
	for await (const value of delegated()) {
		console.log('T9 before', value);
		await value;
		console.log('T9 after', value);
	}
}
await consume();

async function access(): Promise<void> {
	let calls = 0;
	const counter = { get value() { calls++; console.log('T10 read', calls); return calls; } };
	for (let i = 0; i < 3; i++) {
		await i;
		const n = counter.value;
		await Promise.resolve(n);
		console.log('T10 step', n);
	}
	console.log('T10 reads', calls);
}
await access();

async function alternate(length: int): Promise<int> {
	let total = 0;
	for (let i = 0; i < length; i++) {
		if ((i & 1) === 0) total += await i;
		else total += await Promise.resolve(i);
		console.log('T11', length, i, total);
	}
	return total;
}
console.log('T11 sums', await alternate(1), await alternate(5), await alternate(2));

async function ordinary(label: string): Promise<void> { await 0; console.log(label, 'callee'); }
ordinary('E1');
console.log('E1 caller');
await 0;
const callee = ordinary('E2');
Promise.resolve().then(() => console.log('E2 sibling'));
console.log('E2 caller');
await callee;
const reaction = Promise.resolve(3).then(async n => {
	await 0;
	console.log('E3 resumed', n);
	return n;
});
reaction.then(n => console.log('E3 derived', n));
Promise.resolve().then(() => console.log('E3 sibling')).then(() => console.log('E3 chain'));
await reaction;
`;

// Every child here is awaited where it is called, so its caller can hand it
// the current owner turn. Peers show where each side runs in queue order.
export const joined = `
function peer(label: string): void {
	Promise.resolve().then(() => console.log('J peer', label)).then(() => console.log('J chain', label));
}
async function scalar(n: int): Promise<int> {
	await 0;
	console.log('J scalar', n);
	return n + 1;
}
async function twice(n: int): Promise<int> {
	const a = await n;
	const b = await (a + 1);
	console.log('J twice', a, b);
	return a + b;
}
async function throws(n: int, late: boolean): Promise<int> {
	await n;
	if (late) await n;
	throw new Error('J error ' + n);
}
async function text(label: string, extra: string): Promise<string> {
	const joined = label + extra;
	await 0;
	return joined + '!';
}
async function record(n: int): Promise<{ n: int, label: string }> {
	const value = { n, label: 'record' + n };
	await n;
	value.n++;
	return value;
}
async function noisy(label: string, before: boolean, after: boolean): Promise<int> {
	if (before) peer(label + ' before');
	await 0;
	console.log('J noisy', label);
	if (after) peer(label + ' after');
	await 1;
	console.log('J noisy done', label);
	return 3;
}
async function outrun(label: string): Promise<int> {
	await 0;
	peer(label);
	return 4;
}
async function silent(): Promise<void> { await 0; }
async function direct(): Promise<int> { return 5; }

async function basics(tag: string): Promise<void> {
	console.log('J', tag, await scalar(1), await scalar(2));
	console.log('J', tag, await twice(5));
	console.log('J', tag, await text(tag, ' text'));
	const r = await record(7);
	console.log('J', tag, r.n, r.label);
	await silent();
	console.log('J', tag, await direct());
	for (const late of [false, true]) {
		try { await throws(1, late); }
		catch (error) { console.log('J caught', tag, error.message); }
		finally { await 0; console.log('J finally', tag, late); }
	}
}
async function peers(tag: string): Promise<void> {
	await noisy(tag + ' none', false, false);
	await noisy(tag + ' first', true, false);
	await noisy(tag + ' second', false, true);
	await noisy(tag + ' both', true, true);
	console.log('J outrun', tag, await outrun(tag));
	peer(tag + ' caller');
	console.log('J scalar behind a peer', await scalar(20));
}
async function deep(n: int): Promise<int> {
	if (n === 0) { await 0; return 0; }
	await n;
	const below = await deep(n - 1);
	return below + n;
}
async function wrapped(n: int): Promise<int> {
	const first = await scalar(n);
	const second = await twice(first);
	return first + second;
}
async function loop(length: int): Promise<int> {
	let total = 0;
	for (let i = 0; i < length; i++) {
		total += await scalar(i);
		if (i === 2) peer('loop');
	}
	return total;
}
async function cleanup(fail: boolean): Promise<int> {
	try {
		await 0;
		if (fail) throw new Error('J body');
		return await scalar(30);
	} finally {
		console.log('J cleanup', fail, await scalar(31));
	}
}
class Stream {
	private left: int;
	constructor(left: int) { this.left = left; }
	[Symbol.asyncIterator](): Stream { return this; }
	async next(): Promise<IteratorResult<int, undefined>> {
		await 0;
		if (this.left === 0) return { done: true, value: undefined };
		return { done: false, value: this.left-- };
	}
	async return(): Promise<IteratorResult<int, undefined>> {
		await 0;
		console.log('J closed', this.left);
		return { done: true, value: undefined };
	}
}
async function streams(): Promise<void> {
	for await (const value of new Stream(3)) console.log('J stream', value);
	for await (const value of new Stream(3)) {
		console.log('J stream break', value);
		peer('stream');
		break;
	}
}
async function wide(seed: int): Promise<int> {
	const a = seed + 1, b = a * 3, c = b - seed, d = c * a, e = d + b, f = e - c, g = f * 2;
	const h = 'w' + a, k = 'x' + b;
	await seed;
	console.log('J wide', a, b, c, d, e, f, g, h, k);
	await a;
	return a + b + c + d + e + f + g + h.length + k.length;
}
async function all(tag: string): Promise<void> {
	await basics(tag);
	await peers(tag);
	console.log('J deep', await deep(6));
	console.log('J wrapped', await wrapped(3));
	console.log('J loop', await loop(5));
	console.log('J cleanup result', await cleanup(false));
	try { await cleanup(true); } catch (error) { console.log('J cleanup throw', error.message); }
	await streams();
	console.log('J wide result', await wide(2));
}
// First from startup, then from a resumed job, then from a timer callback.
await all('startup');
await new Promise<void>(done => setTimeout(done, 1));
await all('resumed');
setTimeout(async () => {
	peer('timer');
	console.log('J timer', await scalar(40));
	await all('timer');
	// Two owners take turns while both have joined children.
	const left = peers('left'), right = peers('right');
	await left;
	await right;
	console.log('J done');
}, 1);
`;

// A joined child fails with no handler in its caller.
export const joinedRejection = `
async function child(): Promise<int> {
	for (let i = 0; i < 3; i++) await i;
	console.log('J before rejection');
	throw new Error('J unhandled');
}
async function parent(): Promise<int> {
	const value = await child();
	console.log('never', value);
	return value;
}
await 0;
parent();
`;

// Same delay for all three. The first timer's continuations and cancellation
// must precede the second timer even if all are due when the poll begins.
export const timers = `
let sibling = 0;
setTimeout(async () => {
	console.log('T2 first');
	await 1;
	await Promise.resolve(2);
	clearTimeout(sibling);
	console.log('T7 cancelled');
}, 1);
setTimeout(() => console.log('T2 second'), 1);
sibling = setTimeout(() => console.log('T7 stale timer'), 1);
setTimeout(async () => {
	try { await Promise.reject(new Error('timer')); }
	catch (error) { console.log('T6 caught', error.message); }
}, 1);
`;

export const storage = `
import * as fs from '@silicts/fs/promises';
await fs.mount('flash');
const reading = fs.readFile('/flash/sample', 'utf8').then(text => console.log('T3 file', text));
for (let i = 0; i < 4; i++) {
	await i;
	console.log('T3 ready', i);
}
await reading;
await fs.unmount('flash');
console.log('T3 done');
`;

export const rejection = `
async function fail(): Promise<void> {
	for (let i = 0; i < 4; i++) await i;
	console.log('T6 before rejection');
	throw new Error('T6 unhandled');
}
fail();
`;

// The console can reset only between turns. The first generation should
// reach job 1024, never 1025. The second must complete both turns cleanly.
export const events = `
import { uart } from '@silicts/hardware';
const port = uart.open({ port: 'UART1', pins: { tx: 17, rx: 18 } });
port.onData(async data => {
	console.log('E4 event', data[0]);
	port.write(data);
	for (let i = 1; i <= 1025; i++) {
		await i;
		if (i === 1 || i >= 1024) console.log('E5 step', data[0], i);
	}
	console.log('T7 finished', data[0]);
});
console.log('E6 mount');
await 0;
console.log('E6 resumed');
`;
