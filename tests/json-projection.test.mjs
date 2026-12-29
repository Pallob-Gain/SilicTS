// SilicTS compiler JSON projection proofs. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import ts from 'typescript';
import { createBuiltinRegistry } from '../compiler/builtins.mjs';
import { jsonProjection } from '../compiler/json-projection.mjs';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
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
		interface Packet { id:f64; label?:string; child:{id:f64}; items:f64[] }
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
		interface Packet { id:f64; label?:string; flag:boolean; extra:string }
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
		// Each renamed binding must preserve the actual binary64 width even
		// where the other input is an unannotated integer literal.
		assert.ok(body.some(i => i.op === OP.PRIMITIVE && (i.c & 0xffff) === (MACHINE_OP.ADD << 8)), name);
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

// Read the actual schema constants and opcodes emitted for each fixture. Its calls stay calls.
function emitted(source) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'projection.ts', packageVersion: 40, expandCalls: false });
	const schemas = [];
	let at = 18;
	for (let i = binary.readUInt16LE(16); i; i--) {
		const tag = binary[at++];
		if (tag === 0 || tag === 4) continue;
		if (tag === 1) { at += 8; continue; }
		if (tag === 2) { at++; continue; }
		if (tag === 5) { at += 9; continue; }
		if (tag === 8) {
			const header = binary[at++];
			if (header & 0x80) at += 2;
			for (let n = header & 0x7f; n; n--) at += 3 + binary.readUInt16LE(at + 1);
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
			return { op: binary[pos], b: binary.readUInt16LE(pos + 2), c: binary.readUInt32LE(pos + 4) };
		});
	}
	return { schemas, code, sourceMap };
}

test('scalar and record projections append little-endian root masks to the complete validation schema', () => {
	const { schemas, code } = emitted(`
		interface Packet { id:f64; label:string; note?:f64; ok:boolean; x:f64; y:f64;
			zone:string; enabled:boolean; seq:f64; word:u64 }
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

test('dynamic projections span 256 fields and leave literal construction and invalid inputs intact', () => {
	const fields = n => Array.from({ length: n }, (_, i) => 'f' + i + ':f64').join(';');
	const { schemas, code } = emitted(`
		interface Small { id:f64 }
		interface Wide { ${fields(64)} }
		interface Larger { ${fields(65)} }
		interface Max { ${fields(255).replaceAll(':f64', '?:f64')}; f255:f64 }
		function small(text:string) { return JSON.parse<Small>(text).id; }
		function wide(text:string) { return JSON.parse<Wide>(text).f63; }
		function larger(text:string) { return JSON.parse<Larger>(text).f64; }
		function last(text:string) { return JSON.parse<Max>(text).f255; }
		function literal() { return JSON.parse<{id:f64; ok:boolean; label:string}>('{"id":7,"ok":true,"label":"ok"}').id; }
		function invalid() { JSON.parse<Small>('{}'); }
		let s='{}';
		small(s); wide(s); larger(s); last(s); literal(); invalid();
	`);
	const scalar = schemas.filter(schema => schema[0] === 3).sort((a, b) => a.length - b.length);
	assert.equal(scalar.length, 4);
	assert.equal(scalar[0].at(-1), 1);
	assert.deepEqual([...scalar[1].subarray(-8)], [0,0,0,0,0,0,0,128]);
	assert.deepEqual([...scalar[2].subarray(-9)], [0,0,0,0,0,0,0,0,1]);
	assert.deepEqual([...scalar[3].subarray(-32)], [...Array(31).fill(0), 128]);
	for (const name of ['larger', 'last'])
		assert.deepEqual(code(name).filter(i => i.op === OP.VALUE_OP).map(i => i.b), [209]);
	assert.equal(schemas.filter(schema => schema[0] === 1).length, 1);
	assert.equal(schemas.length, 5);
	// The compiler parses a literal text. The record that it makes needs no memory.
	assert.ok(!code('literal').some(i => [OP.STRUCT_NEW, OP.VALUE_OP].includes(i.op)));
	assert.ok(code('invalid').some(i => i.op === OP.VALUE_OP && i.b === 209));
});

test('nested required scalar paths bypass every intermediate property and inspect the leaf type', () => {
	const { schemas, code } = emitted(`
		interface Message { id:string; meta:{sensor:{id:f64; label:string}}; extra:boolean }
		function scalar(text:string) {
			const p=JSON.parse<Message>(text), alias=p;
			return p.meta.sensor.id + alias["meta"].sensor["id"];
		}
		function direct(text:string) { return JSON.parse<Message>(text).meta.sensor.id + 1; }
		function child(text:string) { const meta = JSON.parse<Message>(text).meta; return meta.sensor.id; }
		function deep(text:string) { const x = JSON.parse<Message>(text).meta.sensor; return x.id + x.id; }
		function pair(text:string) { const p=JSON.parse<Message>(text); return p.meta.sensor.id+f64(p.id.length); }
		function destructure(text:string) { const { meta:{sensor:{id}} } = JSON.parse<Message>(text); return id+1; }
		function split(text:string) {
			const {meta:m}=JSON.parse<Message>(text), {sensor}=m;
			return sensor.id + 1;
		}
		function named(text:string) {
			const p=JSON.parse<Message>(text), {meta:{sensor:s}}=p;
			const {id:code}=s;
			return code + 1;
		}
		let input='{}';
		scalar(input); direct(input); child(input); deep(input); pair(input); destructure(input); split(input); named(input);
	`);
	assert.deepEqual(schemas.map(s => [s[0], s[4], ...s.subarray(-3)]).sort(), [
		[4, 44, 1, 1, 3], [5, 44, 1, 1, 2],
	]);
	for (const name of ['scalar','direct','child','deep','destructure','split','named']) {
		const body = code(name);
		assert.deepEqual(body.filter(i => i.op === OP.VALUE_OP).map(i => i.b), [209]);
		assert.ok(!body.some(i => i.op === OP.CALL || i.op === OP.FIELD_GET));
		// The projected leaf is checked once even across repeated aliases.
		assert.equal(body.filter(i => i.op === OP.UNBOX).length, 1, name);
	}
});

test('immutable aliases can split one scalar path across several local declarations', () => {
	const { schemas, code } = emitted(`
		interface Message { meta:{child:{code:f64; ignored:boolean}; extra:string}; unused:f64 }
		function scalar(text:string) {
			const root=JSON.parse<Message>(text);
			const info=root.meta;
			const part=info["child"], same=part;
			return same.code + root.meta.child.code;
		}
		let s='{}'; scalar(s);
	`);
	assert.deepEqual(schemas.map(s => [s[0], ...s.subarray(-3)]), [[5,1,1,1]]);
	const ops = code('scalar');
	assert.deepEqual(ops.filter(i => i.op === OP.VALUE_OP).map(i => i.b), [209]);
	assert.ok(!ops.some(i => i.op === OP.CALL || i.op === OP.FIELD_GET));
	assert.equal(ops.filter(i => i.op === OP.UNBOX).length, 1);
});

test('escaping, mutable and unused child aliases retain their complete subtrees', () => {
	const { schemas } = emitted(`
		interface Child { x:f64; label:string }
		interface Pair { a:Child; b:Child; other:string }
		function escape(text:string) {
			const p=JSON.parse<Pair>(text), a=p.a, b=p.b;
			return [a.x, b];
		}
		function mutate(text:string) {
			const p=JSON.parse<Pair>(text), a=p.a;
			a.x = 12;
			return a.label;
		}
		function unused(text:string) {
			const p=JSON.parse<Pair>(text), a=p.a, copy=a;
			return p.b.x;
		}
		let s='{}'; escape(s); mutate(s); unused(s);
	`);
	assert.deepEqual(schemas.map(s => [s[0], s.at(-1)]).sort(), [[2,1],[2,3]]);
});

test('nested projections retain a high ordinal from a child beyond the compact plan', () => {
	const fields = Array.from({length: 65}, (_, i) => 'f' + i + ':f64').join(';');
	const { schemas } = emitted(`
		interface Packet { child:{ ${fields} }; extra:boolean }
		function read(text:string) { const p = JSON.parse<Packet>(text); return p.child.f64; }
		let s='{}'; read(s);
	`);
	assert.deepEqual(schemas.map(s => [s[0], ...s.subarray(-10)]), [[5,0,0,0,0,0,0,0,0,1,1]]);
});

test('shared descriptors union array and object paths and preserve escaping children and open reads', () => {
	const { schemas } = emitted(`
		interface Child { n:f64; name:string; ignored:boolean }
		interface Pair { left:Child; right:Child; raw:string }
		interface Group { left:Child; items:Child[]; raw:string }
		function together(text:string) { const p=JSON.parse<Pair>(text); return p.left.n+p.right.name.length; }
		function complete(text:string) { const p=JSON.parse<Pair>(text); return [p.left.n,p.right]; }
		function collection(text:string) { const p=JSON.parse<Group>(text); return p.items[0].ignored ? p.left.n : 0; }
		function open(text:string, key:"n"|"name") { const p=JSON.parse<Pair>(text); return p.left[key]; }
		let input='{}';
		together(input); complete(input); collection(input); open(input,"name");
	`);
	const nested = schemas.filter(s => s[0] === 4);
	assert.deepEqual(nested.map(s => [...s.subarray(-2)]).sort(), [[3,3],[5,3]]);
	assert.deepEqual(schemas.filter(s => s[0] !== 4).map(s => [s[0], s.at(-1)]).sort(), [[2,1],[2,3]]);
});

test('array and tuple projections mark only paths that keep checked element reads', () => {
	const { schemas } = emitted(`
		interface Child { id:f64; label:string; extra:boolean }
		interface Group { list:Child[]; pair:[Child,Child]; tag:string }
		function read(text:string) {
			const p=JSON.parse<Group>(text), list=p.list, rows=list, pair=p.pair;
			const first=rows[0], last=pair[1];
			return rows.length ? first.id + last.label.length : 0;
		}
		function dynamic(text:string,i:f64) {
			const p=JSON.parse<Group>(text); return p.list[i].id+p.pair[0].id;
		}
		function escape(text:string) {
			const p=JSON.parse<Group>(text), seq=p.list; return [seq[0].id, p.pair[1]];
		}
		function mutate(text:string) {
			const p=JSON.parse<Group>(text), seq=p.list;
			seq[0].id = 12; return p.pair[0].id;
		}
		let s='{}';
		read(s); dynamic(s,0); escape(s); mutate(s);
	`);
	// Child, collection, tuple and root are marked. Only the object
	// descriptors carry masks. An escaping shared child retains all keys.
	assert.deepEqual(schemas.filter(s => s[0] === 4).map(s => [s[4], ...s.subarray(-2)]), [[120,3,3]]);
	assert.deepEqual(schemas.filter(s => s[0] !== 4).map(s => [s[0], s.at(-1)]), [[2,3]]);
});

test('optional paths select objects without collapsing absent values into scalars', () => {
	const { schemas } = emitted(`
		interface Packet { child?: { code?:f64; unused:string }; marker:string }
		function read(text:string) { const x = JSON.parse<Packet>(text); return x.child?.code ?? -1; }
		function fallback(text:string) {const {child = {unused:"fallback",code:1}} = JSON.parse<Packet>(text); return child.unused;}
		let s='{}';
		read(s); fallback(s);
	`);
	assert.deepEqual(schemas.map(s=>s[0]).sort(), [2,4]);
	assert.deepEqual([...schemas.find(s=>s[0]===4).subarray(-2)], [1,1]);
});

test('real shorthand escapes and structurally compatible replacements keep their full schemas', () => {
	const { schemas } = emitted(`
		interface R { a:f64; b:f64 }
		interface S { b:f64; a:f64 }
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


const packetTypes = `
	interface Head { id:f64; label:string; drop:f64 }
	interface Packet { head:Head; ok:boolean; unused:string }
`;

test('private JSON consumers retain object calls and combine fields through aliases and forwarding', () => {
	const { schemas, code } = emitted(packetTypes + `
		function id(p:Packet) { return p.head.id; }
		function ready(p:Packet) { return p.ok; }
		function label(h:Head) { return h.label.length; }
		function forwarded(p:Packet) { const alias=p, h=alias.head; return label(h); }
		function score(p:Packet) { return p.ok ? p.head.id + p.head.label.length : 0; }
		function parse(s:string) {
			const p=JSON.parse<Packet>(s), copy=p;
			return id(copy) + forwarded(copy) + (p.ok ? 1 : 0);
		}
		let s='{}';
		console.log(JSON.parse<Packet>(s));
		id(JSON.parse<Packet>(s));
		ready(JSON.parse<Packet>(s));
		label(JSON.parse<Packet>(s).head);
		forwarded(JSON.parse<Packet>(s));
		score(JSON.parse<Packet>(s));
		parse(s);
	`);
	const full = schemas.find(s => s[0] === 1);
	assert.ok(full);
	assert.deepEqual(schemas.filter(s => s[0] === 2).map(s => s.at(-1)), [2]);
	const nested = schemas.filter(s => s[0] === 4);
	assert.deepEqual(nested.map(s => [...s.subarray(-2)]).sort(), [[1,1],[2,1],[3,3]]);
	assert.equal(schemas.length, 5);
	for (const schema of nested) {
		assert.deepEqual(schema.subarray(1,4), full.subarray(1,4));
		assert.deepEqual(schema.subarray(5,-2), full.subarray(4));
	}
	assert.equal(code('parse').filter(i => i.op === OP.CALL).length, 2);
});

test('private JSON consumers reject partial escapes, writes, computed keys, closures and open calls', () => {
	const { schemas } = emitted(packetTypes + `
		function mutate(p:Packet) { p.head.id++; return p.ok; }
		function expose(p:Packet) { return { id:p.head.id, p }; }
		function capture(p:Packet) { return () => p.head.id; }
		function child(p:Packet) { const h=p.head; return { id:h.id, h }; }
		function computed(p:Packet,k:'ok'|'unused') { return p[k]; }
		function open(p:Packet) { return p.head.id; }
		function relay(p:Packet) { return expose(p); }
		const other=open;
		let s='{}';
		mutate(JSON.parse<Packet>(s));
		expose(JSON.parse<Packet>(s));
		capture(JSON.parse<Packet>(s));
		child(JSON.parse<Packet>(s));
		computed(JSON.parse<Packet>(s),'ok');
		open(JSON.parse<Packet>(s));
		relay(JSON.parse<Packet>(s));
	`);
	assert.deepEqual(schemas.map(s => s[0]), [1]);
});

test('private JSON consumers keep escaping subtrees and stop at recursive or deep forwarding', () => {
	const { schemas } = emitted(packetTypes + `
		function id(p:Packet) { return p.head.id; }
		function keep(s:string) {
			const p=JSON.parse<Packet>(s);
			id(p);
			return p.head;
		}
		function loop(p:Packet):f64 { return p.ok ? p.head.id : loop(p); }
		function relay1(p:Packet) { return id(p); }
		function relay2(p:Packet) { return relay1(p); }
		function relay3(p:Packet) { return relay2(p); }
		function relay4(p:Packet) { return relay3(p); }
		let s='{}';
		keep(s);
		loop(JSON.parse<Packet>(s));
		relay4(JSON.parse<Packet>(s));
	`);
	assert.deepEqual(schemas.map(s => s[0]).sort(), [1,2]);
	assert.equal(schemas.find(s => s[0] === 2).at(-1), 1);
});

test('private decoders combine all callers and retain objects for named bindings and helper calls', () => {
	const { schemas, code } = emitted(packetTypes + `
		function parse(s:string) { const p=JSON.parse<Packet>(s); return p; }
		function detail(s:string) {
			const { head:{id} }=parse(s);
			const copy=parse(s), {head:h}=copy;
			return id+f64(h.label.length);
		}
		function one(s:string) { return JSON.parse<Packet>(s); }
		function consume(p:Packet) { const { head:h }=p; return h.id; }
		function nested(p:Packet) { const { head:{label} }=p; return label.length; }
		function read(s:string) { return nested(JSON.parse<Packet>(s)); }
		function ready(s:string) { return JSON.parse<Packet>(s); }
		let s='{}';
		detail(s); parse(s).ok;
		consume(one(s)); read(s);
		console.log(ready(s).ok);
	`);
	assert.deepEqual(schemas.map(s => [s[0], ...s.subarray(s[0] === 4 ? -2 : -1)]).sort(),
		[[2,2],[4,1,1],[4,2,1],[4,3,3]]);
	for (const fn of ['parse','one','ready'])
		assert.deepEqual(code(fn).filter(i => i.op === OP.VALUE_OP).map(i => i.b), [209]);
});

test('one unsafe decoder caller prevents narrowing the shared result', () => {
	const consumers = [
		'return p;', 'return {p};', 'return p.head;', 'p.head.id=7; return p.ok;',
		'return () => p.head.id;', 'const {head:h}=p; return {h};', 'return p[k];',
		'const {head:{id=0}}=p; return id;', 'return JSON.stringify(p);',
	];
	const cases = consumers.map((body,i) => `
		function decode${i}(s:string) { return JSON.parse<Packet>(s); }
		function bad${i}(s:string,k:"ok"|"unused") { const p=decode${i}(s); ${body} }
		console.log(decode${i}(s).head.id); bad${i}(s,"ok");
	`).join('\n');
	const { schemas } = emitted(packetTypes + `
		let s='{}';
		function decode(s:string) { return JSON.parse<Packet>(s); }
		const alias=decode;
		console.log(decode(s).head.id, alias(s));
		${cases}
	`);
	assert.deepEqual(schemas.map(s => s[0]), [1]);
});

test('private decoder fan-out abandons the entire projection when cumulative uses exhaust the budget', () => {
	const { schemas } = emitted(packetTypes + `
		function small(s:string) { return JSON.parse<Packet>(s); }
		function large(s:string) { return JSON.parse<Packet>(s); }
		function one(p:Packet) { return p.head.id+p.head.id+p.head.id+p.head.id; }
		function two(p:Packet) { return one(p)+one(p)+one(p)+one(p)+one(p)+one(p); }
		function few(p:Packet) { return two(p); }
		function many(p:Packet) { return two(p)+two(p)+two(p)+two(p)+two(p); }
		let s='{}';
		console.log(few(small(s)), many(large(s)));
	`);
	assert.deepEqual(schemas.map(s => s[0]).sort(), [1,4]);
	assert.deepEqual([...schemas.find(s => s[0] === 4).subarray(-2)], [1,1]);
});

test('hot scalar decoder calls retain the complete schema and a bounded inline budget', () => {
	const { schemas, code, sourceMap } = emitted(`
		interface Packet { event: { reading: f64 }; tag: string }
		function extract(text: string) { return JSON.parse<Packet>(text).event["reading"]; }
		const inputs = ['{"event":{"reading":5},"tag":"a"}','{"tag":"b","event":{"reading":9}}'];
		let sum: f64 = 0;
		for (let i = 0; i < 4; ++i) {
			sum += extract(inputs[i & 1]);
			sum += extract(inputs[0]);
			sum += extract(inputs[1]);
		}
		console.log(sum);
	`);
	assert.equal(schemas.length, 1);
	assert.equal(schemas[0][0], 5);
	const body = code('startup');
	const positions = sourceMap.functions.find(f => f.name === 'startup').positions;
	const parseLines = body.flatMap((op, pc) => op.op === OP.VALUE_OP && op.b === 209
		? [positions.findLast(p => p.pc <= pc).line] : []);
	assert.deepEqual(parseLines, [3, 3]);
	assert.equal(body.filter(i => i.op === OP.CALL).length, 1);
	assert.equal(code('extract').filter(i => i.op === OP.VALUE_OP && i.b === 209).length, 1);
});
test('hot scalar decoders follow only complete immutable chains and keep other statements', () => {
	const { schemas, code, sourceMap } = emitted(`
		interface Packet { event: { reading: f64 }; tag: string }
		function extract(text: string) {
			const p = JSON.parse<Packet>(text);
			const event = p["event"];
			const alias = event;
			return alias.reading;
		}
		function noisy(s: string) {
			const p = JSON.parse<Packet>(s);
			const unused = s.length;
			return p.event.reading;
		}
		const inputs = ['{"event":{"reading":5},"tag":"a"}','{"tag":"b","event":{"reading":9}}'];
		let sum: f64 = 0;
		for (let i = 0; i < 4; ++i) {
			sum += extract(inputs[i & 1]);
			sum += noisy(inputs[0]);
		}
		console.log(sum);
	`);
	assert.equal(schemas[0][0], 5);
	assert.equal(sourceMap.functions.some(f => f.name === 'extract'), false);
	assert.equal(sourceMap.functions.some(f => f.name === 'noisy'), true);
	assert.equal(code('startup').filter(i => i.op === OP.VALUE_OP && i.b === 209).length, 1);
	assert.equal(code('startup').filter(i => i.op === OP.CALL).length, 1);
});

test('tagged branches retain independent masks and open key lists use UTF-8 order', () => {
	const { schemas } = emitted(`
		type Sample = {kind:"a"; id:u64; x:u8} | {kind:"b"; id:u64; y:boolean};
		interface Envelope { sample: Sample; rows: Record<string,string>; ignored:string }
		function tag(s:string) {
			const t=JSON.parse<Sample>(s);
			return t.id;
		}
		function keys(s:string) {
			const r=JSON.parse<Record<string,string>>(s), alias=r;
			return r.z + alias["a"];
		}
		function nested(s:string) {
			const p=JSON.parse<Envelope>(s);
			const entries=p.rows;
			console.log(p.sample.id, entries.z);
		}
		function full(s:string, key:string) {
			const r=JSON.parse<Record<string,string>>(s);
			return r[key] + r.z;
		}
		let input="{}";
		console.log(tag(input),keys(input),full(input,"z"));
		nested(input);
	`);
	assert.ok(schemas.some(s => s[0] === 4), 'object union dependencies are marked');
	const plans = schemas.filter(s => s[0] === 6);
	assert.equal(plans.length, 2);
	assert.ok(plans.some(s => s.subarray(-8).equals(Buffer.from([2,0,1,0,97,1,0,122]))));
	assert.ok(schemas.some(s => s[0] === 1), 'unbounded reads preserve every entry');
});

test('only proven immutable string expressions can narrow computed JSON keys', () => {
	const { schemas } = emitted(`
		const key = 'sensor', id = 'id';
		interface Sample { id:u64; note:string }
		interface Envelope { readings:Record<string,u8>; status:boolean }
		function open(s:string) { return JSON.parse<Record<string,u8>>(s)[key]; }
		function nested(s:string) { return JSON.parse<Envelope>(s).readings[key+'1']; }
		function field(s:string) { return JSON.parse<Sample>(s)[id]; }
		function effect() { console.log(key); return key; }
		function full(s:string) { return JSON.parse<Record<string,u8>>(s)[effect()]; }
		let s='{}';
		console.log(open(s), nested(s), field(s), full(s));
	`);
	const keys = schemas.filter(s => s[0] === 6);
	assert.equal(keys.length, 2);
	assert.ok(keys.some(s => s.subarray(-10).equals(Buffer.from('\x01\x00\x06\x00sensor'))));
	assert.ok(keys.some(s => s.subarray(-12).equals(Buffer.from('\x01\x00\x07\x00sensor1\x01'))));
	assert.ok(schemas.some(s => s[0] === 3), 'immutable field can use a scalar projection');
	assert.ok(schemas.some(s => s[0] === 1), 'effectful key preserves the full dictionary');
});
