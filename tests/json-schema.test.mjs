// SilicTS typed JSON compiler tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';

const compile = (source, packageVersion = 38) =>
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
		1, mode, 4, 0, 4, 7, 3, 1, 6, 3, 0,
		1, 0, 105, 0, 0, 0,
		1, 0, 118, 1, 0, 1,
		6, 0, ...Buffer.from('active'), 2, 0, 0,
	]));
});

test('Base64 requires the canonical SDK type and a distinct string token', () => {
	const { schemas } = inspect(`
		import type { Base64 as Binary } from '@silicts/json';
		type Link = Binary;
		const data = JSON.parse<Link>('""');
		interface Base64 { byte: number }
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
		const tuple = JSON.parse<readonly [number, false, 3.5, 'µ', null, number]>('[]');
		const dynamic = JSON.parse<JsonValue>('null');
		const object = JSON.parse<JsonObject>('{}');
		const rows = JSON.parse<Record<string, readonly number[]>>('{}');
	`);
	const sequence = Array.from({ length: 10 }, (_, i) => i);
	assert.deepEqual(schemas, [
		[1, 0, 11, 0, ...sequence.flatMap(i => [4, i + 1]), 11, 10, 0, ...sequence.flatMap(i => [i, 0])],
		[1, 0, 6, 0, 2, 12, 0, 13, 0, 0, 0, 0, 0, 0, 12, 64, 8, 2, 0, 194, 181, 0, 11, 6, 0, 0, 0, 1, 0, 2, 0, 3, 0, 4, 0, 0, 0],
		[1, 0, 1, 0, 10],
		[1, 0, 2, 0, 10, 7, 0, 0],
		[1, 0, 3, 0, 2, 5, 0, 0, 7, 1, 0],
	]);
});

test('anonymous schema sharing respects field order, optionality and primitive widths', () => {
	const { schemas: [wire] } = inspect(`
		const rows = JSON.parse<[
			{ x: number; y: boolean }[], { x: number; y: boolean }[],
			{ y: boolean; x: number }[], { x?: number; y: boolean }[],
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
		type Event = { tag: null; x: number } | { tag: null; y: boolean };
		const event = JSON.parse<Event>('{}');
	`), /one shared required field/);
});

test('unions require disjoint token kinds, distinct literals or a required discriminant', () => {
	const { schemas } = inspect(`
		type Result = { ok: true; value: number } | { ok: false; reason: string };
		const a = JSON.parse<Result>('{}');
		const b = JSON.parse<'on' | 'off' | null | boolean>('null');
	`);
	assert.equal(schemas.length, 2);
	assert.deepEqual(schemas[0].slice(-7), [9, 2, 0, 2, 0, 5, 0]);
	for (const type of ['u8 | i32', 'string[] | number[]', '{ a: number } | { b: number }', "{ k?: 'x' } | { k: 'y' }"]) {
		assert.throws(() => compile(`const a = JSON.parse<${type}>('{}');`), /ambiguous JSON union|one shared required field/);
	}
});

test('schemas reject non-data, recursive, unresolved and unbounded layouts', () => {
	for (const source of [
		"class C { x = 1 } const c = JSON.parse<C>('{}');",
		"interface A { get key(): number } const a = JSON.parse<A>('{}');",
		"interface A { next?: A } const a = JSON.parse<A>('{}');",
		"const a = JSON.parse<[number, string?]>('[]');",
		"const a = JSON.parse<Uint8Array>('[]');",
		"function f<T>() { return JSON.parse<T>('{}'); } f<number>();",
		"function f<T>() { return JSON.parse<{ [K in keyof T]: T[K] }>('{}'); } f<{ x: number }>();",
	]) assert.throws(() => compile(source), /JSON schema at/);
	const record = n => Array.from({ length: n }, (_, i) => 'k' + i + ': ' + i).join(', ');
	for (const [type, error] of [
		['{x:'.repeat(32) + 'string' + '}'.repeat(32), /nesting exceeds/],
		['{' + record(257) + '}', /more than 256 members/],
		['{' + record(256) + '}', /exceeds 256 nodes/],
		["{ '" + 'x'.repeat(4097) + "': number }", /exceeds 4096 UTF-8 bytes/],
		["'" + 'x'.repeat(65530) + "'", /exceeds 65536 bytes/],
	]) assert.throws(() => compile(`const a = JSON.parse<${type}>('{}');`), error);
});

test('typed JSON requires UVM38 and compile-time options, without dropping side effects', () => {
	assert.throws(() => compile("const a = JSON.parse<number>('1');", 37), /requires UVM38/);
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
			async function read(r:${type}) { return await r.json<number>(); }
			console.log(read(new Other()));
		`), /Call Request.json directly/);
	assert.throws(() => compile(setup + `
		function read(r:Request|Other){return (r as Request).json<number>();}
		console.log(read(new Other()));
	`), /Unsafe type assertion/);
	assert.throws(() => compile(setup + `
		async function read(r:Request){const v:Narrow=r; return await v['json']<number>();}
		console.log(read);
	`), /Call Request.json directly/);
	assert.doesNotThrow(() => compile(setup + `
		class Sub extends Request {}
		async function read(r:Sub|undefined){return await r?.json<number>();}
		console.log(read, new Other().json<number>());
	`));
});

test('HTTP body schemas use the verified decoder and a direct explicit type', () => {
	const handler = expr => "import type {Request} from '@silicts/http'; async function read(r: Request) {" + expr + "} console.log(read);";
	assert.throws(() => compile(handler("const bad: number = await r.json();")), /JsonValue/);
	assert.throws(() => compile(handler("await r.json<Date>();")), /JSON schema/);
	assert.throws(() => compile("import type {Request} from '@silicts/http'; import type {DecodeOptions} from '@silicts/json'; async function read(r:Request,opts:DecodeOptions){await r.json<number>(opts);} console.log(read);"), /literal/);
	for (const chain of ['r?.json', 'r.json?.']) {
		assert.throws(() => compile(handler('await ' + chain + '<Date>();')), /JSON schema/);
		assert.doesNotThrow(() => compile(handler('await ' + chain + '<{x:number}>();')));
	}
	assert.throws(() => compile(handler("await r.json.call(r);")), /Call Request.json directly/);
	assert.throws(() => compile(handler("await r['json']<number>();")), /Call Request.json directly/);
	assert.throws(() => compile("import {Request} from '@silicts/http'; class Other extends Request { override async json<T>(): Promise<T> { throw new Error('no'); } }"), /Request.json is an SDK/);
	assert.doesNotThrow(() => compile("class Other { json(): number { return 1; } } console.log(new Other().json());"));
});
