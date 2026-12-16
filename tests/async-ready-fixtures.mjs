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

async function cleanup(fail: boolean): Promise<number> {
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
				async next(): Promise<IteratorResult<number, undefined>> {
					return { done: false, value: 5 };
				},
				async return(): Promise<IteratorResult<number, undefined>> {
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

async function child(label: string): Promise<number> {
	await 0;
	console.log('T8 child', label);
	return 8;
}
async function waiter(p: Promise<number>, label: string): Promise<void> {
	const value = await p;
	console.log('T8 waiter', label, value);
}
async function adopt(): Promise<number> { return child('adopted'); }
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

function* numbers(): Generator<number, void, undefined> {
	try { yield 1; yield 2; } finally { console.log('T9 child done'); }
}
function* delegated(): Generator<number, void, undefined> {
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

async function alternate(length: number): Promise<number> {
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
