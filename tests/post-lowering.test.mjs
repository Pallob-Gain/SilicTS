// SilicTS reachability after inline and loop lowering. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset, packageSections } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const build = (source, prune = true, target = 'desktop') =>
	compileSourceArtifact(source, { fileName: 'main.ts', packageVersion: 38, prune, target });
const body = `
function* countOnly(limit: number): Generator<number, void, undefined> { for (let i = 0; i < limit; i++) yield i; }
function twiceOnly(n: number) { return n * 2; }
let out = 0;
for (const i of countOnly(5)) out += twiceOnly(i);
console.log(out);
`;

test('fully fused functions and their names disappear, surviving calls and closures stay addressable', () => {
	const fused = build(body);
	const control = build(body, false);
	for (const name of ['countOnly', 'twiceOnly']) {
		assert.ok(control.binary.includes(name));
		assert.ok(!fused.binary.includes(name));
	}
	assert.equal(fused.sourceMap.functions.length, 1);
	assert.ok(fused.binary.length < control.binary.length);
	const live = build(body + `
		const iter = countOnly(3);
		const saved = twiceOnly;
		console.log(iter.next().value, saved(9));
	`);
	for (const name of ['countOnly', 'twiceOnly']) assert.ok(live.binary.includes(name));
});

test('relocation preserves exceptions, switch IDs, class fields, mixed references and source positions', async t => {
	const source = body + `
	function ordinal(key: string): number {
		switch (key) {
			case 'a': return 11;
			case 'b': return 22;
			case 'c': return 33;
			case 'd': return 44;
			case 'e': return 55;
			case 'f': return 66;
			default: throw new Error('outside');
		}
	}
	class Base { read() { return ordinal('d'); } }
	class Derived extends Base { override read() { return super.read() + 1; } }
	function call(it: Base) { return it.read(); }
	function inspect(key: string) {
		try { return ordinal(key); } catch { return 99; }
	}
	const record = { tag: 'kept', level: 2 };
	record.level = call(new Derived());
	console.log(record.tag, record.level, inspect('b'), inspect('none'));
	`;
	const { binary, sourceMap } = build(source);
	const { functions } = sourceMap;
	assert.ok(!binary.includes('countOnly'));
	const ordinal = functions.find(fn => fn.name === 'ordinal');
	assert.ok(ordinal?.positions.some(p => source.split('\n')[p.line - 1].includes('return 44')));
	const first = instructionOffset(binary, ordinal.id);
	assert.ok(Array.from({length: binary.readUInt32LE(first - 4)}, (_, pc) => first + 8 * pc)
		.some(p => binary[p] === OP.VALUE_OP && binary.readUInt16LE(p + 2) === 211));
	await compareTyped(t, source, ['20', 'kept 45 22 99'], () => {});
});

test('hardware callbacks remain roots even when a lower numbered function disappears', () => {
	const { binary, sourceMap } = build(`
		import { uart } from '@silicts/hardware';
		${body}
		const port = uart.open({ port: 'UART1', pins: { tx: 17, rx: 18 }, baudRate: 115200 });
		port.onData(bytes => console.log('serial kept', bytes.length));
	`, true, 'uvm-esp32s3-reference');
	assert.ok(!binary.includes('countOnly'));
	assert.ok(binary.includes('serial kept'));
	const sections = packageSections(binary);
	assert.equal(binary.readUInt16LE(sections.dataCallbacks), 1);
	assert.equal(binary.readUInt16LE(sections.dataCallbacks + 4), sourceMap.functions.find(f => f.name === 'serial_data_0').id);
});
