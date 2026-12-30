// SilicTS operands from every producer in every native reader. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { skippedResets, unwrittenLocals } from './native-locals.mjs';
import { compareTyped } from './typed-executors.mjs';

// Each producer yields 1, 2, 3 for k = 0, 1, 2. compareTyped rejects a build
// that reads a native local which some path has not written.
const producers = {
	field: ['', 'this.at', 'this.at += 1;'],
	record: ['', 'box.at', 'box.at += 1;'],
	item: ['', 'order[k]', ''],
	lookup: ['', '(places.get(k) ?? 0)', ''],
	bytes: ['', 'small[k]', ''],
	cell: ['let at: i32 = 1; const step = () => { at += 1; };', 'at', 'step();'],
	global: ['shared = 1;', 'shared', 'shared += 1;'],
	method: ['', 'this.next(k)', ''],
	caught: ['let at: i32 = 0;', 'at', '', 'try { at = this.next(k); if (k > 5) throw new Error("x"); } catch { at = 0; }'],
};
const readers = {
	unit: 'n += "abcdef".charCodeAt(@);',
	index: 's += "abcdef"[@];',
	charAt: 's += "abcdef".charAt(@);',
	code: 's += String.fromCharCode(@);n += s.length;s = "";',
	list: 'n += numbers[@];',
	put: 'numbers[@] = @ * 5;n += numbers[2];',
	view: 'n += small[@];',
	poke: 'large[@] = @;n += large[3];',
	push: 'const made: i32[] = [];made.push(@);n += made[0];',
	get: 'n += places.get(@) ?? 50;',
	add: 'const seen = new Set<i32>();seen.add(@);if (seen.has(2)) n += 7;',
	make: 'const made = { a: @, b: s };n += made.a;',
	store: 'box.last = @;n += box.last;',
	text: 's += `<${@}>`;',
	compare: 'if (@ > 1) n += 3;',
	half: 'x += f32(@) * 0.5;',
	call: 'n += mix(@, k);',
	at: 'n += numbers.at(-@) ?? 9;',
};
function program(names) {
	const methods = [], calls = [];
	for (const name of names) for (const [reader, body] of Object.entries(readers)) {
		const [before, value, after, first = ''] = producers[name];
		methods.push(`	${name}_${reader}(count: i32): void { let n: i32 = 0; let s = ''; let x: f32 = 0; ${before}
		for (let k: i32 = 0; k < count; k++) { ${first} ${body.replaceAll('@', value)} ${after} }
		console.log('${name} ${reader}', n, s, x); }`);
		calls.push(`{ const probe = new Probe(); probe.${name}_${reader}(1); probe.at = 1; reset(); probe.${name}_${reader}(3); reset(); }`);
	}
	return `
const order: i32[] = [1, 2, 3], numbers: i32[] = [10, 20, 30, 40, 50, 60], places = new Map<i32, i32>(), small = new Uint8Array(8), large = new Int32Array(8);
const box = { at: 1, last: 0 };
let shared: i32 = 1;
function reset(): void { box.at = 1; box.last = 0; shared = 1; for (let i: i32 = 0; i < 6; i++) numbers[i] = i * 10 + 10; large.fill(0); }
for (let i: i32 = 0; i < 6; i++) { places.set(i, i + 1); small[i] = u8(i + 1); }
function mix(a: i32, b: i32): i32 { return a * 10 + b; }
class Probe {
	at: i32 = 1;
	next(k: i32): i32 { box.last = k; return k + 1; }
${methods.join('\n')}
}
${calls.join('\n')}`;
}
function expected(names) {
	const logs = [], number = value => String(value);
	for (const name of names) for (const reader of Object.keys(readers)) for (const count of [1, 3]) {
		let n = 0, s = '', x = 0;
		const numbers = [10, 20, 30, 40, 50, 60], large = Array(8).fill(0);
		for (let k = 0; k < count; k++) {
			const at = k + 1;
			if (reader === 'unit') n += 97 + at;
			else if (reader === 'index' || reader === 'charAt') s += 'abcdef'[at];
			else if (reader === 'code') n += 1;
			else if (reader === 'list') n += numbers[at];
			else if (reader === 'put') { numbers[at] = at * 5; n += numbers[2]; }
			else if (reader === 'view') n += at + 1;
			else if (reader === 'poke') { large[at] = at; n += large[3]; }
			else if (reader === 'push' || reader === 'make' || reader === 'store') n += at;
			else if (reader === 'get') n += at + 1;
			else if (reader === 'add') n += at === 2 ? 7 : 0;
			else if (reader === 'text') s += `<${at}>`;
			else if (reader === 'compare') n += at > 1 ? 3 : 0;
			else if (reader === 'half') x += at / 2;
			else if (reader === 'call') n += at * 10 + k;
			else if (reader === 'at') n += numbers.at(-at);
		}
		logs.push(`${name} ${reader} ${n} ${s} ${number(x)}`);
	}
	return logs;
}
for (const names of [['field', 'record', 'item'], ['lookup', 'bytes', 'cell'], ['global', 'method', 'caught']])
	test(`every native reader sees the value of a ${names.join(', ')}`, { timeout: 600000 },
		t => compareTyped(t, program(names), expected(names), () => {}));

test('the check finds a local that one path leaves unwritten', () => {
	const ir = body => `define i32 @f(ptr %ctx) {\nentry:\n  %r1 = alloca i32\n${body}}\n`;
	const branch = '  br i1 %c, label %left, label %right\n', load = '  %x = load i32, ptr %r1\n  ret i32 %x\n', store = '  store i32 1, ptr %r1\n';
	assert.deepEqual(unwrittenLocals(ir(store + load)), []);
	assert.deepEqual(unwrittenLocals(ir(branch + 'left:\n' + store + '  br label %end\nright:\n' + store + '  br label %end\nend:\n' + load)), []);
	assert.equal(unwrittenLocals(ir(branch + 'left:\n' + store + '  br label %end\nright:\n  br label %end\nend:\n' + load)).length, 1);

	// A flag proves the store that came before it was set.
	const flagged = (left, test) => ir('  %dirty_1 = alloca i1\n  store i1 false, ptr %dirty_1\n' + branch + 'left:\n' + left +
		'  br label %end\nright:\n  br label %end\nend:\n' + test + 'write:\n' + load + 'done:\n  ret i32 0\n');
	const dirty = '  store i1 true, ptr %dirty_1\n', set = '  %d = load i1, ptr %dirty_1\n  br i1 %d, label %write, label %done\n';
	assert.deepEqual(unwrittenLocals(flagged(store + dirty, set)), []);
	assert.equal(unwrittenLocals(flagged(dirty, set)).length, 1);
	assert.equal(unwrittenLocals(flagged(store + dirty, set.replace('%write, label %done', '%done, label %write'))).length, 1);
	const open = '  %n = load i32, ptr %dirty_1\n  %e = icmp eq i32 %n, 0\n  br i1 %e, label %done, label %write\n';
	assert.deepEqual(unwrittenLocals(flagged(store + dirty, open)), []);
	const both = '  %d = load i1, ptr %dirty_1\n  %f = and i1 %c, %d\n  br i1 %f, label %write, label %done\n';
	assert.deepEqual(unwrittenLocals(flagged(store + dirty, both)), []);
	assert.equal(unwrittenLocals(flagged(dirty, both)).length, 1);

	// A resumed frame never reaches instruction 0, and a fresh start never
	// reaches the instruction after an await.
	const frame = (fresh, restore) => ir('  br i1 %c, label %fresh_entry, label %restore_entry\nfresh_entry:\n' + fresh +
		'  br label %resume_dispatch\nrestore_entry:\n' + restore + '  br label %resume_dispatch\nresume_dispatch:\n' +
		'  switch i32 %pc, label %invalid_resume [\n    i32 0, label %pc_0\n    i32 4, label %pc_4\n  ]\ninvalid_resume:\n  ret i32 2\n' +
		'pc_0:\n' + store + '  ret i32 1\npc_4:\n' + load);
	assert.deepEqual(unwrittenLocals(frame('', store)), []);
	assert.equal(unwrittenLocals(frame(store, '')).length, 1);
	// A restore can depend on the resume point.
	const only = pc => `  %initialized_1 = icmp eq i32 %resume_pc, ${pc}\n` +
		'  br i1 %initialized_1, label %restore_1, label %restored_1\nrestore_1:\n' + store + '  br label %restored_1\nrestored_1:\n';
	assert.deepEqual(unwrittenLocals(frame('', only(4))), []);
	assert.equal(unwrittenLocals(frame('', only(9))).length, 1);
});

test('the check finds a load that a run of stores leaves marked as done', () => {
	const ir = done => `define i32 @f(ptr %ctx) {\nentry:\nrun_done_7:\n${done}  br label %pc_9\nsingle_7:\n  br label %pc_8\npc_8:\n  ; silicts-internal\n  store i1 false, ptr %staged_2\n  %x = load i32, ptr %pending\n}\n`;
	assert.deepEqual(skippedResets(ir('  store i1 false, ptr %staged_2\n')), []);
	assert.equal(skippedResets(ir('  store i1 false, ptr %staged_20\n')).length, 1);
	assert.equal(skippedResets(ir('  store i32 8, ptr %position_pc\n')).length, 1);
});
