// SilicTS guarded reference calls. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const fixture = `
	interface Item { count: f64 }
	function check(read: Item, selected: Item) {
		if (read.count === 0) throw new Error('retry');
		return selected;
	}
	function run(first: Item, second: Item) {
		let result = first;
		let catches = 0;
		let exits = 0;
		for (let i = 0; i < 3; i++) {
			try { result = check(first, second); }
			catch (error) { catches++; first.count++; }
			finally { exits++; }
		}
		result.count++;
		console.log(catches, exits, result === second, first.count, second.count);
	}
	function snapshot(first: Item, second: Item) {
		for (let i = 0; i < 1; i++) {
			try { check(first, first = second); }
			catch (error) { console.log('before write', first === second); }
		}
	}
	const shared: Item = { count: 0 };
	run(shared, shared);
	run({ count: 0 }, { count: 4 });
	snapshot({ count: 0 }, { count: 5 });
`;

// Without the expansion of whole calls, only the guard of a callee can move.
function opcodes(source, name) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts', packageVersion: 40, expandCalls: false });
	const start = instructionOffset(binary, sourceMap.functions.find(fn => fn.name === name).id);
	return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, pc) => binary[start + 8 * pc]);
}

test('record guards move into hot callers only for bounded pure reads', () => {
	assert.ok(opcodes(fixture, 'run').includes(OP.NEW_ERROR));
	assert.ok(opcodes(fixture, 'snapshot').includes(OP.NEW_ERROR));
	const mutation = fixture.replace('read.count ===', 'read.count++ ===');
	assert.ok(!opcodes(mutation, 'run').includes(OP.NEW_ERROR));
});

test('inlined guards retain argument snapshots, alias identity and exception continuations', async t => {
	await compareTyped(t, fixture, ['1 3 true 2 2', '1 3 true 1 5', 'before write true'], () => {});
});
