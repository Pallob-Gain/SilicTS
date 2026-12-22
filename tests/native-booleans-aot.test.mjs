// SilicTS native Booleans of unproven comparisons. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compareTyped } from './typed-executors.mjs';

// Every value is exact in binary64, so Node is a third executor.
function model(source) {
	const logs = [];
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	runInNewContext(outputText, {
		console: { log: (...values) => logs.push(values.join(' ')) },
		i32: value => value | 0, u8: value => value & 255, f64: value => value,
	});
	return new Promise(resolve => setImmediate(() => resolve(logs)));
}
const run = async (t, source, inspect = () => {}) => compareTyped(t, source, await model(source), inspect);

const values = `
	class Item { constructor(readonly name: string, readonly next: Item | null) {} }
	type Mixed = string | boolean | f64 | null | undefined | Item;
	const item = new Item('a', new Item('b', null));
	const mixed: Mixed[] = ['', 'x', 'long enough to need its own record', true, false, f64(0), f64(1.5), f64(NaN), null, undefined, item];
`;

test('comparisons, truthiness and type tests of unproven values agree in every executor', { timeout: 600000 }, t => run(t, `
	${values}
	function classify(v: Mixed, other: Mixed): i32 {
		let bits: i32 = 0;
		if (v === null || v === undefined) bits |= 1;
		if (v !== null && v !== other) bits |= 2;
		if (v === 'x' || v === true || v === 1.5) bits |= 4;
		if (v || other) bits |= 8;
		if (!v && !other) bits |= 16;
		if (typeof v === 'string' && v.length > 1) bits |= 32;
		if (typeof v === 'number' || typeof other === 'boolean') bits |= 64;
		if (typeof v === 'undefined' || typeof v === 'object') bits |= 128;
		if (typeof v === 'number' && typeof other === 'number') { if (v < other || !(v <= other)) bits |= 256; }
		return bits;
	}
	const rows: string[] = [];
	for (const v of mixed) {
		let row = '';
		for (const other of mixed) row += classify(v, other) + ' ';
		rows.push(row);
	}
	for (const row of rows) console.log(row);
	function kept(v: Mixed, other: Mixed): string {
		const same = v === other, empty = v === undefined, set = !!v;
		const flags = { same, empty, set };
		const read = () => same || empty && !set;
		const list = [same, empty, set, read()];
		return list.join(',') + (flags.same ? 'S' : '-') + (flags.empty ? 'E' : '-') + (flags.set ? 'T' : '-');
	}
	for (const v of mixed) console.log(kept(v, v), kept(v, null), kept(v, 'x'));
	function walk(from: Item | null): string {
		let text = '', at = from, last = false;
		while (at !== null && !last) { text += at.name; last = at.next === null; at = at.next; }
		return text + (last ? '!' : '?') + (at === null ? '.' : ',');
	}
	console.log(walk(item), walk(null), walk(item.next));
	// Array.isArray and list elements deliver Booleans without a proof.
	const parts: (string | string[])[] = ['a', ['b'], [], 'dd'];
	const marks: boolean[] = [true, false, false, true];
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i], list = Array.isArray(part), mark = marks[i];
		const odd = !list && !mark || list && mark;
		let text = !list + ',' + !mark + ',' + odd;
		if (!odd || !list) text += !(odd && mark) ? '+' : '-';
		console.log(text);
	}
`, ir => {
	const body = ir.split('\ndefine ').find(part => /kind_test_/.test(part) && /checked_reload_/.test(part));
	assert.ok(body);
	assert.doesNotMatch(body.split(/_strict\(/)[0], /call i32 @uvm_aot_tag_test\(/);
}));

test('a native Boolean survives a throw, a suspension and a reused slot', { timeout: 600000 }, t => run(t, `
	${values}
	function guarded(v: Mixed, other: Mixed): string {
		let same = false, none = false;
		try {
			same = v === other;
			none = v === null || v === undefined;
			if (none || typeof v === 'boolean') throw new Error('stop');
			same = !same;
		} catch (error) {
			return (error instanceof Error ? error.message : '') + same + none;
		} finally {
			none = !none || same;
		}
		return '' + same + none;
	}
	for (const v of mixed) console.log(guarded(v, v), guarded(v, undefined), guarded(v, false));
	let open = () => {};
	const gate = new Promise<void>(resolve => { open = resolve; });
	async function late(v: Mixed, other: Mixed): Promise<string> {
		const same = v === other, set = v ? true : false;
		let none = v === null;
		await gate;
		none = none || v === undefined;
		await Promise.resolve();
		return '' + same + set + none + (same && !none);
	}
	async function report(v: Mixed) { console.log(await late(v, v), await late(v, null)); }
	for (const v of mixed) report(v);
	open();
`));
