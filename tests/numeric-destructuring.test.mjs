// SilicTS destructuring value-copy conversions. Project license not selected.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { execute, runtime } from './thread-fixtures.mjs';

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

test('destructuring does not permit incompatible shared storage or nonnumeric assignment', () => {
	for (const source of [
		'const values:[i32,...i32[]]=[1,2,3];let x:i32=0; [x]=values;',
		'let x:i32=0; const a:[string]=["bad"]; [x]=a;',
		'let x:i32=0; const a:[i32 | undefined]=[undefined]; [x]=a;',
		'let x:i32[]=[]; const a:[u64[]]=[[u64(1)]]; [x]=a;',
	]) assert.throws(() => compileSourceArtifact(source, { target: 'desktop' }), /not assignable|disjoint|storage type|variadic tuple/);
});
