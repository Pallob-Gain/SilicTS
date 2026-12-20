// SilicTS typed JSON compiler tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';

const compile = (source, packageVersion = 40) =>
	compileSourceArtifact(source, { fileName: 'schema.ts', packageVersion }).binary;

// These fixtures use only string, schema and nullish constants. Check the
// actual package so a missing schema constant or wrong op cannot pass silently.
function inspect(source) {
	const bytes = compile(source), schemas = [], calls = [];
	let offset = 18;
	for (let i = bytes.readUInt16LE(16); i; i--) {
		const tag = bytes[offset++];
		if (tag === 0 || tag === 4) continue;
		assert.ok(tag === 3 || tag === 10, 'unexpected fixture constant ' + tag);
		const size = bytes.readUInt32LE(offset); offset += 4;
		if (tag === 10) schemas.push([...bytes.subarray(offset, offset + size)]);
		offset += size;
	}
	offset = instructionOffset(bytes, 0);
	for (let i = bytes.readUInt32LE(offset - 4); i; i--, offset += 8) {
		if (bytes[offset] === OP.VALUE_OP) calls.push([bytes.readUInt16LE(offset + 2), bytes.readUInt16LE(offset + 6)]);
	}
	return { schemas, calls };
}

test('typed JSON emits two-argument operations, sharing strip schemas and preserving untyped parse', () => {
	const { calls, schemas } = inspect(`
		import { decode as read } from '@silicts/json';
		import * as json from '@silicts/json';
		interface Packet { i: u64; v?: string; active: boolean }
		const a = JSON.parse<Packet>('{}');
		const b = read<Packet>('{}', { unknownFields: 'strip' });
		const c = json.decode<Packet>('{}', { unknownFields: 'reject' });
		const d = JSON.parse('{}');
	`);
	assert.deepEqual(calls, [[209, 2], [210, 2], [210, 2], [129, 1]]);
	assert.deepEqual(schemas, [0, 1].map(mode => [
		1, mode, 4, 0, 4, 7, 3, 1, 15, 3, 0,
		1, 0, 105, 0, 2, 4,
		1, 0, 118, 1, 0, 131,
		6, 0, ...Buffer.from('active'), 2, 1, 5,
	]));
});

test('fresh JSON.parse literal records use exact slots without runtime parsers', () => {
	const { binary, sourceMap } = compileSourceArtifact(`
		interface Packet { id: u64; debt: i64; label: string; ready: boolean }
		function packet() {
			return JSON.parse<Packet>('{"label":"on","debt":-9223372036854775808,"id":18446744073709551615,"ready":true}');
		}
		function raw() { return JSON.parse('{"first":1,"4":-0,"1":3,"text":"hello"}'); }
		console.log(packet().id, raw() === raw());
	`, { fileName: 'schema.ts', packageVersion: 40 });
	for (const name of ['packet', 'raw']) {
		const offset = instructionOffset(binary, sourceMap.functions.find(f => f.name === name).id);
		const ops = Array.from({ length: binary.readUInt32LE(offset - 4) }, (_, i) => binary[offset + i * 8]);
		assert.equal(ops.filter(op => op === OP.STRUCT_NEW).length, 1);
		assert.ok(!ops.includes(OP.VALUE_OP));
	}
	assert.ok(binary.includes(Buffer.from([5, 7, ...Buffer.alloc(8, 255)])));
	assert.ok(binary.includes(Buffer.from([5, 8, ...Buffer.alloc(7), 128])));
	assert.ok(!binary.includes(Buffer.from('{"first"')));
});

test('invalid JSON, duplicate keys, extra fields and uncertain primitive conversions retain the decoder', () => {
	const { calls } = inspect(`
		const a = JSON.parse('{"x":1,"x":2}');
		const b = JSON.parse('{"x":1,}');
		const c = JSON.parse('{"x":1e999}');
		const d = JSON.parse<{x: u8}>('{"x":-0}');
		const e = JSON.parse<{x: u64}>('{"x":18446744073709551616}');
		const f = JSON.parse<{x: i16}>('{"x":1.0}');
		const g = JSON.parse<{x: f32}>('{"x":0.1}');
		const h = JSON.parse<{x: f64}>('{"x":1,"other":2}');
		const i = JSON.parse<{x: boolean}>('{"x":0}');
		let input = '{"x":1}';
		const j = JSON.parse<{x: f64}>(input);
		const k = JSON.parse(input);
	`);
	assert.deepEqual(calls.map(([op]) => op), [129,129,129,209,209,209,209,209,209,209,129]);
});

test('immutable text aliases preserve fresh records without treating mutable producers as constants', () => {
	const { binary, sourceMap } = compileSourceArtifact(`
		interface Device {id:f64;name:string;on:boolean}
		const table={text:'{"id":7,"name":"lamp","on":true}'};
		function known(){const text=table.text; const copy=text; return JSON.parse<Device>(copy);}
		function raw(){const x='{"n":1}'; return JSON.parse(x);}
		const moving={text:'{"n":1}'};
		const saved=moving;
		function aliased(){return JSON.parse<{n:f64}>(moving.text);}
		saved.text='{"n":2}';
		let content='{"n":3}';
		function variable(){const x=content; return JSON.parse(x);}
		function shadowed(content:string){const x=content;return JSON.parse(x);}
		function bad(){const broken='{"n":2,"n":3}'; return JSON.parse<{n:f64}>(broken);}
		console.log(known(),raw(),aliased(),variable(),shadowed('null'),bad());
	`, { fileName: 'schema.ts', packageVersion: 40 });
	for (const [name, opcode] of Object.entries({ known: 0, raw: 0, aliased: 209, variable: 129, shadowed: 129, bad: 209 })) {
		const start = instructionOffset(binary, sourceMap.functions.find(f => f.name === name).id);
		const offsets = Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => start + 8 * i);
		assert.equal(offsets.filter(i => binary[i] === OP.STRUCT_NEW).length, opcode ? 0 : 1, name);
		const calls = offsets.filter(i => binary[i] === OP.VALUE_OP).map(i => binary.readUInt16LE(i + 2));
		// The alias write rules out folding. The native field read must
		// precede the decoder so it consumes the current text.
		if (name === 'aliased') {
			// The mutable alias now reads a reference slot in the native layout.
			const reads = offsets.filter(i => binary[i] === OP.FIELD_GET && binary.readUInt16LE(i + 6) === 13);
			assert.equal(reads.length, 1);
			const parse = offsets.find(i => binary[i] === OP.VALUE_OP);
			assert.ok(reads[0] < parse);
			assert.equal(binary.readUInt16LE(parse + 4), binary[reads[0] + 1]);
		}
		const expected = opcode ? [opcode] : [];
		assert.deepEqual(calls, expected, name);
	}
	assert.throws(() => compile(`
		console.log(run());
		const input='{"n":1}';
		function run(){return JSON.parse<{n:f64}>(input);}
	`), /before initialization/);
});

test('flat mixed records select slot actions and larger objects carry UTF-8 sorted dispatch', () => {
	const {schemas: [flat, indexed]} = inspect(`
		interface Device { id: f64; name: string; on: boolean; word: u64 }
		const device = JSON.parse<Device>('{}');
		type Frame = { y?: f64; b: boolean; '𐀀': f64; a: f64;
			'': f64; c: f64; z: boolean; f: f64 };
		const frame = JSON.parse<Frame>('{}');
	`);
	assert.deepEqual(flat, [
		1, 0, 5, 0, 2, 3, 1, 4, 7, 15, 4, 0,
		2, 0, ...Buffer.from('id'), 0, 0, 2,
		4, 0, ...Buffer.from('name'), 1, 1, 3,
		2, 0, ...Buffer.from('on'), 2, 2, 5,
		4, 0, ...Buffer.from('word'), 3, 3, 4,
	]);
	assert.deepEqual(indexed.slice(0, 9), [1, 0, 3, 0, 2, 1, 15, 8, 0]);
	const ordinals = [], actions = [];
	for (let i = 9; i < indexed.length;) {
		i += 2 + indexed[i] + (indexed[i + 1] << 8);
		ordinals.push(indexed[i + 1]);
		actions.push(indexed[i + 2]);
		i += 3;
	}
	assert.deepEqual(ordinals, [3, 1, 5, 7, 0, 6, 4, 2]);
	assert.deepEqual(actions, [130 | (1 << 3), 5, 2 | (3 << 3), 2, 2, 2, 5, 2]);
});

test('flat plans bound numeric runs and skip optional groups using only spare action bits', () => {
	const required = Array.from({length: 19}, (_, i) => 'n' + i + ': f64').join(';');
	const {schemas: [plan]} = inspect(`
		interface Frame { id: boolean; a?: f64; b?: boolean; ${required}; note?: f64 }
		const value = JSON.parse<Frame>('{}');
	`);
	const actions = [];
	assert.deepEqual(plan.slice(6, 9), [15, 23, 0]);
	for (let i = 9; i < plan.length;) {
		i += 2 + plan[i] + (plan[i + 1] << 8);
		actions.push(plan[i + 2]);
		i += 3;
	}
	assert.deepEqual(actions, [
		5, 130 | (2 << 3), 133 | (1 << 3),
		2 | (15 << 3), ...Array(15).fill(2), 2 | (2 << 3), 2, 2,
		130,
	]);
});

test('nested required fields carry one ordered plan while pure numeric records stay packed', () => {
	const {schemas: [nested, scalar]} = inspect(`
		type Event = { x: string; y: f64[]; z: f64 };
		const event = JSON.parse<Event>('{}');
		const point = JSON.parse<{ x: f64; y: f64 }>('{}');
	`);
	assert.deepEqual(nested.slice(-21), [
		15, 3, 0, 1, 0, 120, 0, 0, 0, 1, 0, 121, 2, 1, 0, 1, 0, 122, 1, 2, 0,
	]);
	assert.equal(scalar.at(-15), 6);
});

test('nested optional records plan only a stable required prefix', () => {
	const {schemas: [nested, early, flat]} = inspect(`
		type Event = { x: string; y: f64[]; z?: f64 };
		const event = JSON.parse<Event>('{}');
		const other = JSON.parse<{ x: f64; y?: string[]; z: f64 }>('{}');
		const flat = JSON.parse<{ x: f64; y?: string; z: f64 }>('{}');
	`);
	assert.deepEqual(nested.slice(-21), [
		15, 3, 0, 1, 0, 120, 0, 0, 0, 1, 0, 121, 2, 1, 0, 1, 0, 122, 1, 2, 1,
	]);
	assert.equal(early.at(-21), 6);
	assert.deepEqual(flat.slice(-21), [
		15, 3, 0, 1, 0, 120, 0, 0, 2, 1, 0, 121, 1, 1, 131, 1, 0, 122, 0, 2, 2,
	]);
});

test('Base64 requires the canonical SDK type and a distinct string token', () => {
	const { schemas } = inspect(`
		import type { Base64 as Binary } from '@silicts/json';
		type Link = Binary;
		const data = JSON.parse<Link>('""');
		interface Base64 { byte: f64 }
		const unrelated = JSON.parse<Base64>('{}');
	`);
	assert.deepEqual(schemas[0], [1, 0, 1, 0, 14]);
	assert.deepEqual(schemas[1], [1, 0, 2, 0, 2, 6, 1, 0, 4, 0, ...Buffer.from('byte'), 0, 0, 0]);
	assert.throws(() => compile(`const x = JSON.parse<Buffer>('""');`), /JSON schema at/);
	assert.throws(() => compile(`
		import type { Base64 } from '@silicts/json';
		const x = JSON.parse<string | Base64>('""');
	`), /ambiguous JSON union/);
});

test('schema DAG keeps exact primitive widths, tuple literals and SDK dynamic nodes', () => {
	const { schemas } = inspect(`
		import type { JsonObject, JsonValue } from '@silicts/json';
		const widths = JSON.parse<[u8, i8, u16, i16, u32, i32, u64, i64, f32, f64]>('[]');
		const tuple = JSON.parse<readonly [f64, false, 3.5, 'µ', null, f64]>('[]');
		const dynamic = JSON.parse<JsonValue>('null');
		const object = JSON.parse<JsonObject>('{}');
		const rows = JSON.parse<Record<string, readonly f64[]>>('{}');
	`);
	const sequence = Array.from({ length: 10 }, (_, i) => i);
	assert.deepEqual(schemas, [
		[1, 0, 11, 0, ...sequence.slice(0, 9).flatMap(i => [4, i + 1]), 2, 11, 10, 0, ...sequence.flatMap(i => [i, 0])],
		[1, 0, 6, 0, 2, 12, 0, 13, 0, 0, 0, 0, 0, 0, 12, 64, 8, 2, 0, 194, 181, 0, 11, 6, 0, 0, 0, 1, 0, 2, 0, 3, 0, 4, 0, 0, 0],
		[1, 0, 1, 0, 10],
		[1, 0, 2, 0, 10, 7, 0, 0],
		[1, 0, 3, 0, 2, 5, 0, 0, 7, 1, 0],
	]);
});

test('anonymous schema sharing respects field order, optionality and primitive widths', () => {
	const { schemas: [wire] } = inspect(`
		const rows = JSON.parse<[
			{ x: f64; y: boolean }[], { x: f64; y: boolean }[],
			{ y: boolean; x: f64 }[], { x?: f64; y: boolean }[],
			{ x: u8; y: boolean }[]
		]>('[]');
	`);
	assert.deepEqual(wire.slice(0, 4), [1, 0, 12, 0]);
	assert.deepEqual(wire.slice(-13), [11, 5, 0, 3, 0, 3, 0, 5, 0, 7, 0, 10, 0]);
});

test('a required null literal is a valid distinct object discriminator', () => {
	assert.doesNotThrow(() => compile(`
		type Event = { tag: null; next: string } | { tag: 'stop' };
		const event = JSON.parse<Event>('{"tag":null,"next":"ok"}');
	`));
	assert.throws(() => compile(`
		type Event = { tag: null; x: f64 } | { tag: null; y: boolean };
		const event = JSON.parse<Event>('{}');
	`), /one shared required field/);
});

test('unions require disjoint token kinds, distinct literals or a required discriminant', () => {
	const { schemas } = inspect(`
		type Result = { ok: true; value: f64 } | { ok: false; reason: string };
		const a = JSON.parse<Result>('{}');
		const b = JSON.parse<'on' | 'off' | null | boolean>('null');
	`);
	assert.equal(schemas.length, 2);
	assert.deepEqual(schemas[0].slice(-7), [9, 2, 0, 2, 0, 5, 0]);
	assert.throws(() => compile("const a = JSON.parse<u8 | i32>('{}');"), /union cannot contain multiple machine number types/);
	for (const type of ['string[] | f64[]', '{ a: f64 } | { b: f64 }', "{ k?: 'x' } | { k: 'y' }"]) {
		assert.throws(() => compile(`const a = JSON.parse<${type}>('{}');`), /ambiguous JSON union|one shared required field/);
	}
});

test('schemas reject non-data, recursive, unresolved and unbounded layouts', () => {
	for (const source of [
		"class C { x = 1 } const c = JSON.parse<C>('{}');",
		"interface A { get key(): f64 } const a = JSON.parse<A>('{}');",
		"interface A { next?: A } const a = JSON.parse<A>('{}');",
		"const a = JSON.parse<[f64, string?]>('[]');",
		"const a = JSON.parse<Uint8Array>('[]');",
		"function f<T>() { return JSON.parse<T>('{}'); } f<f64>();",
		"function f<T>() { return JSON.parse<{ [K in keyof T]: T[K] }>('{}'); } f<{ x: f64 }>();",
	]) assert.throws(() => compile(source), /JSON schema at/);
	const record = n => Array.from({ length: n }, (_, i) => 'k' + i + ': ' + i).join(', ');
	for (const [type, error] of [
		['{x:'.repeat(32) + 'string' + '}'.repeat(32), /nesting exceeds/],
		['{' + record(257) + '}', /more than 256 members/],
		['{' + record(256) + '}', /exceeds 256 nodes/],
		["{ '" + 'x'.repeat(4097) + "': f64 }", /exceeds 4096 UTF-8 bytes/],
		["'" + 'x'.repeat(65530) + "'", /exceeds 65536 bytes/],
	]) assert.throws(() => compile(`const a = JSON.parse<${type}>('{}');`), error);
});

test('typed JSON requires UVM40 and compile-time options, without dropping side effects', () => {
	assert.throws(() => compile("const a = JSON.parse<f64>('1');", 37), /Package version must be 40/);
	assert.throws(() => compile(`
		import { decode } from '@silicts/json';
		function mode(): 'strip' { console.log('effect'); return 'strip'; }
		const a = decode<string>('""', { unknownFields: mode() });
	`), /decode options require a literal/);
});

test('HTTP schemas stay private to nominal Request receivers and the trusted method', () => {
	const setup = `
		import { Request } from '@silicts/http';
		import type { DecodeOptions } from '@silicts/json';
		class Other { async json<T>(opts?:DecodeOptions): Promise<T> { console.log(opts); throw new Error('stop'); } }
		type Narrow = { readonly json: Request['json'] };
	`;
	for (const type of ['Narrow', 'Other | Request', 'Request | Other'])
		assert.throws(() => compile(setup + `
			async function read(r:${type}) { return await r.json<f64>(); }
			console.log(read(new Other()));
		`), /Call Request.json directly/);
	assert.throws(() => compile(setup + `
		function read(r:Request|Other){return (r as Request).json<f64>();}
		console.log(read(new Other()));
	`), /Unsafe type assertion/);
	assert.throws(() => compile(setup + `
		async function read(r:Request){const v:Narrow=r; return await v['json']<f64>();}
		console.log(read);
	`), /Call Request.json directly/);
	assert.doesNotThrow(() => compile(setup + `
		class Sub extends Request {}
		async function read(r:Sub|undefined){return await r?.json<f64>();}
		console.log(read, new Other().json<f64>());
	`));
});

test('HTTP body schemas use the verified decoder and a direct explicit type', () => {
	const handler = expr => "import type {Request} from '@silicts/http'; async function read(r: Request) {" + expr + "} console.log(read);";
	assert.throws(() => compile(handler("const bad: f64 = await r.json();")), /JsonValue/);
	assert.throws(() => compile(handler("await r.json<Date>();")), /JSON schema/);
	assert.throws(() => compile("import type {Request} from '@silicts/http'; import type {DecodeOptions} from '@silicts/json'; async function read(r:Request,opts:DecodeOptions){await r.json<f64>(opts);} console.log(read);"), /literal/);
	for (const chain of ['r?.json', 'r.json?.']) {
		assert.throws(() => compile(handler('await ' + chain + '<Date>();')), /JSON schema/);
		assert.doesNotThrow(() => compile(handler('await ' + chain + '<{x:f64}>();')));
	}
	assert.throws(() => compile(handler("await r.json.call(r);")), /Call Request.json directly/);
	assert.throws(() => compile(handler("await r['json']<f64>();")), /Call Request.json directly/);
	assert.throws(() => compile("import {Request} from '@silicts/http'; class Other extends Request { override async json<T>(): Promise<T> { throw new Error('no'); } }"), /Request.json is an SDK/);
	assert.doesNotThrow(() => compile("class Other { json(): f64 { return 1; } } console.log(new Other().json());"));
});
