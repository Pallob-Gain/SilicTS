// SilicTS compiler JSON projection proofs. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import ts from 'typescript';
import { createBuiltinRegistry } from '../compiler/builtins.mjs';
import { jsonProjection } from '../compiler/json-projection.mjs';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';

// Inspect the proof before encoding so an accidental scalar selection, a
// wrong AST read site and an unnecessary whole-object escape are distinct.
const inputs = {
	immediate: 'return JSON.parse<Packet>(text).id;',
	alias: 'const p = JSON.parse<Packet>(text); const a = p; const b = a; return b.id + p["id"];',
	shadow: 'const p = JSON.parse<Packet>(text); { const p = {other:1}; consume(p); } return p.id;',
	optional: 'const p = JSON.parse<Packet>(text); return p?.label;',
	method: 'const p = JSON.parse<Packet>(text); return p.id.toString();',
	nested: 'const p = JSON.parse<Packet>(text); return p.child.id + p.items[0];',
	rebind: 'let p = JSON.parse<Packet>(text); consume(p = JSON.parse<Packet>(text)); return p.id;',
	tdz: 'consume(p.id); const p = JSON.parse<Packet>(text); return p.id;',
	repeated: 'let p = JSON.parse<Packet>(text); for(let i=0; i<2; i++) p = JSON.parse<Packet>(text); return p.id;',
	validate: 'JSON.parse<Packet>(text);',
	untyped: 'return JSON.parse(text).id;',
	extra: 'return JSON.parse<Packet>(text, text).id;',
	foreign: 'const JSON = {parse<T>(s: string) { return {id: 4}; }}; return JSON.parse<Packet>(text).id;',
};
const unsafe = [
	'return p;', 'return {p};', 'return [p];', 'consume(p);', 'return p === null;',
	'return Object.keys(p);', 'return "label" in p;', 'return p[text];', 'return p.id++;',
	'p.id = 9;', 'delete p.label;', 'p.child.id = 7;', '([p.id] = [7]);',
	'const a = p; consume(a);', 'const a = p; a.id++;', 'const a = p; return () => a.id;',
	'const a = p; return {a};', 'const a = p; return a === p;', 'return () => p.id;',
	'return p.id + p.child.id + p.items[0] + p.label;',
	'const {id, ...rest} = p; return rest;', 'const {[text]: chosen} = p; return chosen;',
];
for (const [i, use] of unsafe.entries())
	inputs['unsafe' + i] = 'const p = JSON.parse<Packet>(text); consume(p.id); ' + use;

function inspect() {
	const source = `
		interface Packet { id:number; label?:string; child:{id:number}; items:number[] }
		${Object.entries(inputs).map(([name, body]) => `function f_${name}(text:string) { ${body} }`).join('\n')}`;
	const options = { noLib: true, noEmit: true, strict: true, types: [], target: ts.ScriptTarget.ES2022 };
	const library = path.resolve('sdk/lib/silicts.d.ts'), file = path.resolve('out/json-projection.ts');
	const host = ts.createCompilerHost(options), original = host.getSourceFile.bind(host);
	host.getSourceFile = (name, version, ...rest) => path.resolve(name) === file
		? ts.createSourceFile(name, source, version, true) : original(name, version, ...rest);
	const program = ts.createProgram([library, file], options, host), checker = program.getTypeChecker();
	const compiler = {
		checker,
		builtins: createBuiltinRegistry(program, { standardLibrary: library }),
		asyncLanguage: { captured: new Set() },
		resolveSymbol: node => ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
			? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node),
	};
	const fields = ['id', 'label', 'child', 'items'].map(key => ({ key, optional: key === 'label' }));
	const plans = {};
	for (const decl of program.getSourceFile(file).statements) {
		if (!ts.isFunctionDeclaration(decl)) continue;
		const calls = plans[decl.name.text.slice(2)] = [];
		function visit(node) {
			if (ts.isCallExpression(node) && node.expression.getText() === 'JSON.parse')
				calls.push(jsonProjection(compiler, node, [{ fields }]));
			ts.forEachChild(node, visit);
		}
		visit(decl);
		assert.ok(calls.length, decl.name.text);
	}
	return plans;
}

test('direct and aliased object bindings select the source keys and elide scalar lookups', () => {
	const { schemas, code } = emitted(`
		interface Packet { id:number; label?:string; flag:boolean; extra:string }
		function renamed(s:string) { const {id: extra} = (JSON.parse<Packet>(s)); return extra + 1; }
		function viaLocal(s:string) { const p = JSON.parse<Packet>(s); const {id} = p; return id + p.id; }
		function subset(s:string) {
			const p = JSON.parse<Packet>(s);
			const a = p;
			const {label: name = 'none'} = a;
			return p.flag ? name : '';
		}
		let s = '{}';
		renamed(s); viaLocal(s); subset(s);
	`);
	assert.deepEqual(schemas.map(s => [s[0], s.at(-1)]).sort(), [[2, 6], [3, 1]]);
	for (const name of ['renamed', 'viaLocal']) {
		const body = code(name);
		assert.deepEqual(body.filter(i => i.op === OP.VALUE_OP).map(i => i.b), [209], name);
		assert.ok(!body.some(i => i.op === OP.CALL || i.op === OP.FIELD_GET), name);
		assert.equal(body.filter(i => i.op === OP.UNBOX).length, 1, name);
	}
	assert.equal(code('subset').filter(i => i.op === OP.VALUE_OP && i.b === 1).length, 2);
});

const plans = inspect();
test('direct scalar reads preserve exact sites through immutable aliases and shadowing', () => {
	for (const [name, expected] of Object.entries({
		immediate: ['JSON.parse<Packet>(text).id'], alias: ['b.id', 'p["id"]'], shadow: ['p.id'],
	})) {
		const [plan] = plans[name];
		assert.deepEqual([...plan], ['id']);
		assert.deepEqual(new Set(plan.sites.map(node => node.getText())), new Set(expected));
	}
});

test('optional, nested and reassigned owners keep projected records and validate standalone calls', () => {
	assert.equal(plans.repeated.length, 2);
	for (const [name, keys] of Object.entries({
		optional: ['label'], method: ['id'], nested: ['child', 'items'], repeated: ['id'], validate: [],
	})) for (const plan of plans[name]) {
		assert.deepEqual([...plan], keys);
		assert.equal(plan.sites, undefined);
	}
});

test('observable identity, captures, writes, dynamic keys and foreign calls keep the complete decoder', () => {
	assert.deepEqual(plans.rebind, [undefined, undefined]);
	for (const name of ['untyped', 'extra', 'foreign', 'tdz']) assert.deepEqual(plans[name], [undefined], name);
	for (const [i, use] of unsafe.entries()) assert.deepEqual(plans['unsafe' + i], [undefined], use);
});

// Read the actual schema constants and opcodes emitted for each fixture.
function emitted(source) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'projection.ts', packageVersion: 38 });
	const schemas = [];
	let at = 18;
	for (let i = binary.readUInt16LE(16); i; i--) {
		const tag = binary[at++];
		if (tag === 0 || tag === 4) continue;
		if (tag === 1) { at += 8; continue; }
		if (tag === 2) { at++; continue; }
		if (tag === 5) { at += 9; continue; }
		if (tag === 8) {
			for (let n = binary[at++]; n; n--) at += 3 + binary.readUInt16LE(at + 1);
			continue;
		}
		assert.ok(tag === 3 || tag === 10, 'unexpected fixture constant ' + tag);
		const length = binary.readUInt32LE(at);
		at += 4;
		if (tag === 10) schemas.push(binary.subarray(at, at + length));
		at += length;
	}
	function code(name) {
		const start = instructionOffset(binary, sourceMap.functions.find(fn => fn.name === name).id);
		return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => {
			const pos = start + i * 8;
			return { op: binary[pos], b: binary.readUInt16LE(pos + 2) };
		});
	}
	return { schemas, code };
}

test('scalar and record projections append little-endian root masks to the complete validation schema', () => {
	const { schemas, code } = emitted(`
		interface Packet { id:number; label:string; note?:number; ok:boolean; x:number; y:number;
			zone:string; enabled:boolean; seq:number; word:u64 }
		function whole(s:string) { return JSON.parse<Packet>(s); }
		function viaAlias(s:string) { const p=JSON.parse<Packet>(s); const a=p; return a.id+p['id']; }
		function nameOf(s:string) { return JSON.parse<Packet>(s).label; }
		function isReady(s:string) { return JSON.parse<Packet>(s).ok; }
		function word(s:string) { return JSON.parse<Packet>(s)['word']; }
		function optional(s:string) { return JSON.parse<Packet>(s).note; }
		function two(s:string) { const p=JSON.parse<Packet>(s); return p.id+p.seq; }
		function validate(s:string) { JSON.parse<Packet>(s); }
		let s='{}';
		whole(s); viaAlias(s); nameOf(s); isReady(s); word(s); optional(s); two(s); validate(s);
	`);
	const full = schemas.find(schema => schema[0] === 1);
	assert.ok(full);
	const tails = [];
	for (const schema of schemas) {
		if (schema === full) continue;
		assert.deepEqual(schema.subarray(1, -2), full.subarray(1));
		tails.push([schema[0], ...schema.subarray(-2)]);
	}
	assert.deepEqual(tails.sort(), [
		[3, 1, 0], [3, 2, 0], [3, 8, 0], [3, 0, 2], [2, 4, 0], [2, 1, 1], [2, 0, 0],
	].sort());
	for (const name of ['viaAlias', 'nameOf', 'isReady', 'word', 'validate']) {
		const body = code(name);
		assert.deepEqual(body.filter(i => i.op === OP.VALUE_OP).map(i => i.b), [209], name);
		assert.ok(!body.some(i => i.op === OP.CALL || i.op === OP.FIELD_GET), name);
	}
	assert.equal(code('viaAlias').filter(i => i.op === OP.UNBOX).length, 1);
	for (const name of ['optional', 'two']) {
		const body = code(name);
		assert.ok(!body.some(i => i.op === OP.CALL), name);
		assert.equal(body.filter(i => i.op === OP.VALUE_OP && i.b === 1).length, name === 'two' ? 2 : 1);
	}
});

test('dynamic projections stop at 64 fields and leave literal construction and invalid inputs intact', () => {
	const fields = n => Array.from({ length: n }, (_, i) => 'f' + i + ':number').join(';');
	const { schemas, code } = emitted(`
		interface Small { id:number }
		interface Wide { ${fields(64)} }
		interface TooWide { ${fields(65)} }
		function small(text:string) { return JSON.parse<Small>(text).id; }
		function wide(text:string) { return JSON.parse<Wide>(text).f63; }
		function oversized(text:string) { return JSON.parse<TooWide>(text).f63; }
		function literal() { return JSON.parse<{id:number; ok:boolean; label:string}>('{"id":7,"ok":true,"label":"ok"}').id; }
		function invalid() { JSON.parse<Small>('{}'); }
		let s='{}';
		small(s); wide(s); oversized(s); literal(); invalid();
	`);
	const scalar = schemas.filter(schema => schema[0] === 3).sort((a, b) => a.length - b.length);
	assert.equal(scalar.length, 2);
	assert.equal(scalar[0].at(-1), 1);
	assert.deepEqual([...scalar[1].subarray(-8)], [0,0,0,0,0,0,0,128]);
	assert.equal(schemas.filter(schema => schema[0] === 1).length, 2);
	assert.equal(schemas.length, 4);
	assert.ok(code('literal').some(i => i.op === OP.STRUCT_NEW));
	assert.ok(code('invalid').some(i => i.op === OP.VALUE_OP && i.b === 209));
});

test('real shorthand escapes and structurally compatible replacements keep their full schemas', () => {
	const { schemas } = emitted(`
		interface R { a:number; b:number }
		interface S { b:number; a:number }
		function box(s:string) {
			const x = JSON.parse<R>(s);
			const box = {x};
			return x.a + box.x.b;
		}
		function change(s:string) {
			let x = JSON.parse<R>(s);
			x = JSON.parse<S>(s);
			return x.a;
		}
		let s='{}';
		box(s); change(s);
	`);
	assert.deepEqual(schemas.map(schema => schema[0]), [1, 1]);
});
