// SilicTS machine source expression goldens. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { check, checkFiles } from './helpers/numeric-machine.mjs';
import fixtures from './fixtures/numeric-chapters.json' with { type: 'json' };

// Source-order occurrences, including repeated literals. Declaration names
// and type syntax are excluded. Compare machine widths and comparison flags.
function snapshot(r) {
	const result = [];
	function visit(node) {
		if (ts.isTypeNode(node)) return;
		const type = r.raw.kinds.get(node) ?? r.operations.get(node)?.result;
		if (type && ts.isExpression(node) && !ts.isDeclarationName(node))
			result.push(node.getText() + ':' + type);
		ts.forEachChild(node, visit);
	}
	visit(r.source);
	return result.join(', ');
}

test('every numeric expression in the source examples for §§1–25', () => {
	assert.deepEqual(fixtures.map(([section]) => section), Array.from({length:25}, (_, i) => i + 1));
	for (const [section, text, expected, codes] of fixtures) {
		const file = section === 19 ? 'library.js' : 'app.ts';
		const r = checkFiles(file, { [file]:text });
		assert.deepEqual(r.diagnostics.map(d => d.code), codes, '§' + section + ' diagnostics');
		assert.equal(snapshot(r), expected, '§' + section + ' ' + text);
	}
});

test('§15 verified date input and method references preserve their value boundaries', () => {
	const r = check('function f(x:i64){const date=new Date(x);const read=Date.now;const now=read();}');
	assert.deepEqual(r.diagnostics.map(d => d.code), [98108]);
	assert.equal(r.bindings.read, undefined);
	assert.equal(r.bindings.now, 'i64');
	assert.equal(r.kinds['Date.now'], undefined);
});

test('§16 an integer subscript keeps its mathematical value and f64 iterators keep their width', () => {
	const r = check('function f(bytes:u8[],i:u64,x:f64,items:f64[]){const a=bytes[i];const b=bytes[0x100000000];' +
		'const c=bytes[x];for(const item of items){const wide=item+1;}}');
	assert.equal(r.kinds.i, 'u64');
	assert.equal(r.kinds['0x100000000'], 'i64');
	assert.equal(r.bindings.item, 'f64');
	assert.equal(r.bindings.wide, 'f64');
	assert.deepEqual([...r.conversions].filter(([,c]) => c.mode === 'index').map(([n]) => n.getText()), ['x']);
	assert.deepEqual(r.diagnostics.map(d => d.code), [98121]);
});

test('§19 JavaScript runs in binary64 and conversions warn only at TypeScript boundaries', () => {
	for (const ext of ['js','mjs','cjs']) {
		const file = 'lib.' + ext;
		const lib = '/** @param {number} x */ export function half(x){const v=x/2;const k=x|0;return v;} ' +
			'export function read(){const bytes=new Uint8Array(2);return bytes[0];} export const values=[1,2];';
		const prefix = 'import {half, read, values} from "./' + file + '";';
		const r = checkFiles('app.ts', { [file]:lib, 'app.ts':prefix +
			'function f(input:i64){const a=half(input);const b:i32=half(9);const v=read();const items:f64[]=values;}' });
		assert.deepEqual(r.diagnostics.map(d => d.code), [98108,98106], ext);
		assert.ok(r.diagnostics.every(d => d.file === r.source));
		for (const expr of ['x/2','x|0','bytes[0]','half(input)','read()']) assert.equal(r.kinds[expr], 'f64', expr);
		const invalid = checkFiles('app.ts', { [file]:lib, 'app.ts':prefix + 'const a:i32[]=values;' });
		assert.ok(invalid.codes.includes(98019), ext);
	}
});
