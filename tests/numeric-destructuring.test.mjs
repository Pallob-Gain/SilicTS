// SilicTS destructuring value-copy conversions. Project license not selected.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { execute, runtime } from './thread-fixtures.mjs';
import { compareTyped } from './typed-executors.mjs';

async function check(t, source, expected) {
	const { binary, warnings } = compileSourceArtifact(source + "\nconsole.log('done');", { target: 'desktop' });
	await mkdir('out', { recursive: true });
	const dir = await mkdtemp(join('out', 'destructure-'));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	const input = join(dir, 'app.uvm');
	await writeFile(input, binary);
	assert.deepEqual((await execute(runtime, [input])).logs, [...expected, 'done']);
	return warnings;
}

test('destructuring copies inferred u64 inputs exactly and converts only the selected destination', async t => {
	const warnings = await check(t, `
		function arrayExact() {
			let value = 0;
			[value] = [u64('9007199254740993')];
			console.log(value);
		}
		function objectExact() {
			let value = 0;
			({value} = {value: u64('9007199254740993')});
			console.log(value);
		}
		arrayExact(); objectExact();
		const source: [u64, u64] = [u64('9007199254740993'), u64('9007199254740993')];
		let small:i32 = 0, real:f64 = 0;
		const original = ([small, real] = source);
		console.log(small, real, source[0], original === source);
		({value: small} = {value: u64('9007199254740993')});
		console.log(small);
		[real] = [u64('9007199254740993')];
		console.log(real);
	`, ['9007199254740993', '9007199254740993', '1 9007199254740992 9007199254740993 true', '1', '9007199254740992']);
	assert.equal(warnings.filter(w => w.code === 98101).length, 2);
	assert.equal(warnings.filter(w => w.message.includes("from 'u64' to 'f64'")).length, 2);
});

test('present and absent machine values follow separate conversion edges and evaluate defaults lazily', async t => {
	await check(t, `
		let a:i32 = 0, b:i32 = 0;
		const values:[i32,i32] = [5,6];
		[a,b=8] = values;
		console.log(a,b);
		function choose(pair:[u64 | undefined]) {
			let count:i32 = 0, result:i32 = 0;
			function fallback(): i32 { count++; return 8; }
			[result=fallback()] = pair;
			console.log(result,count);
		}
		choose([u64('9007199254740993')]);
		choose([undefined]);
	`, ['5 6', '1 0', '8 1']);
});

test('heterogeneous tuple literals preserve each declared width and mixed passthroughs', async t => {
	await check(t, `
		const pair:[u64,i32] = [u64('9007199254740993'),6];
		let exact:u64 = u64(0), n:i32 = 0, text = '';
		[exact,n] = pair;
		console.log(exact,n);
		[n,text] = [u64('9007199254740993'),'first'];
		console.log(n,text);
		({n,text} = {n:u64('9007199254740995'),text:'second'});
		console.log(n,text);
		const fixed:[1,2] = [1,2];
		[n] = fixed;
		console.log(n);
		function optional(input:[u64|undefined]) {
			let current:i32|undefined = 0;
			[current] = input;
			console.log(current);
		}
		optional([undefined]); optional([u64('9007199254740993')]);
	`, ['9007199254740993 6', '1 first', '3 second', '1', 'undefined', '1']);
});

test('a pattern reads the length of a built-in value like a property access', t => compareTyped(t, `
	let n: int = 0, k = '', wide: f64 = 0, half: f32 = 0, small: u8 = 0;
	const log: f64[] = [], o: { n: int } = { n: 0 }, text = 'abc', list = [1, 2], bytes = new Uint8Array(4);
	const map = new Map<string, int[]>([['a', [1, 2]]]), set = new Set<string>(['b', 'cde']);
	({ length: n } = text); log.push(n);
	({ length: n } = list); log.push(n);
	({ length: n } = bytes); log.push(n);
	({ byteLength: n } = bytes.buffer); log.push(n);
	({ size: n } = map); log.push(n);
	({ size: n } = set); log.push(n);
	({ ['length']: n } = text); log.push(n);
	({ length: wide } = text); ({ length: half } = text); ({ length: small } = text); log.push(wide / 2, half / 4, small);
	for ({ length: n } of ['ab', 'cde']) log.push(n);
	for ({ length: n } of set) log.push(n);
	for ([k, { length: n }] of map) log.push(n);
	({ t: { length: n } } = { t: text }); log.push(n);
	({ length: n = 9 } = text); log.push(n);
	({ length: o.n } = text); log.push(o.n);
	const row: [string, Uint8Array] = ['ab', new Uint8Array(5)], late: { a?: string } = {};
	[{ length: n }, { byteLength: wide }] = row; log.push(n, wide);
	({ a: { length: n } = 'xy' } = late); log.push(n);
	const kept = ({ length: n } = text);
	const { size } = set, { length: count, byteOffset } = bytes, { size: pairs } = map;
	const sum = ({ size }: Set<string>, { length }: Uint8Array): int => size + length;
	log.push(size, count, byteOffset, pairs, sum(set, bytes));
	console.log(kept + k + log.join());
`, ['abca3,2,4,4,1,2,3,1.5,0.75,3,2,3,1,3,2,3,3,3,2,5,2,2,4,0,1,6'], () => {}));

test('a pattern does not read a built-in property from a union of different values', () => {
	assert.throws(() => compileSourceArtifact("let n: int = 0; function f(s: string | Uint8Array): void { ({ length: n } = s); } f('ab');", { target: 'desktop' }),
		/length is a built-in operation for some types of this value/);
});

test('destructuring does not permit incompatible shared storage or nonnumeric assignment', () => {
	for (const source of [
		'const values:[i32,...i32[]]=[1,2,3];let x:i32=0; [x]=values;',
		'let x:i32=0; const a:[string]=["bad"]; [x]=a;',
		'let x:i32=0; const a:[i32 | undefined]=[undefined]; [x]=a;',
		'let x:i32[]=[]; const a:[u64[]]=[[u64(1)]]; [x]=a;',
	]) assert.throws(() => compileSourceArtifact(source, { target: 'desktop' }), /not assignable|disjoint|storage type|variadic tuple/);
});
