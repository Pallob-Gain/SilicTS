// SilicTS machine argument contracts at the Function.call/apply boundary.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { execute, runtime } from './thread-fixtures.mjs';

const compile = source => compileSourceArtifact(source, { target: 'desktop' });

async function run(t, source, expected) {
	const { binary, warnings } = compile(source + "\nconsole.log('done');");
	const dir = await mkdtemp(join(tmpdir(), 'silicts-indirect-'));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	const file = join(dir, 'app.uvm');
	await writeFile(file, binary);
	assert.deepEqual((await execute(runtime, [file])).logs, [...expected, 'done']);
	return warnings;
}

test('indirect arguments convert each scalar in a mixed list, including an explicit receiver', async t => {
	const warnings = await run(t, `
		function measure(this:u8, value:u8, label:string, add:boolean):string {
			const answer = add ? this + value : this - value;
			return label + String(answer);
		}
		const alias = measure;
		console.log(alias.call(300, 301, 'sum=', true), alias.apply(301, [300, 'diff=', false]));
		function read(x:u8, box:{value:i16}, a:i16[]):int { return x+box.value+a[0]; }
		console.log(read.call(null,300,{value:65535},[65534]), read.apply(null,[300,{value:65535},[65534]]));
	`, ['sum=89 diff=1', '41 41']);
	assert.equal(warnings.filter(w => w.code === 98102).length, 10);
});

test('indirect arguments preserve exact tuples and aliases, empty tails and defaults', async t => {
	await run(t, `
		function total(first=3,...tail:i16[]):int {
			let n=first;
			for(const x of tail) n+=x;
			return n;
		}
		const args:[i32,i16,i16]=[8,-1,3], alias=args;
		const values:[undefined,i16]=[undefined,-1];
		console.log(total.call(null), total.apply(null), total.apply(null,[]));
		console.log(total.call(null,undefined,65535), total.apply(null,values));
		console.log(total.call(null,...alias),total.apply(null,alias),total.apply(null,[8,65535,3]));
		function mixed(a:u8,b:string):string { return b+String(a+1); }
		const existing:[i32,string]=[300,'x'];
		console.log(mixed.apply(null,[existing[0],existing[1]]),existing[0]);
		function exact(...r:[u64,i16]):u64 {return r[0];}
		const wide:[u64,i16]=[u64('9007199254740993'),-1];
		console.log(exact.apply(null,wide));
		function optional(...r:[u8,i16?]):int {return r[0]+1;}
		console.log(optional.call(null,300),optional.apply(null,[301]));
	`, ['3 3 3', '2 2', '10 10 10', 'x45 300', '9007199254740993', '45 46']);
});

test('indirect argument lists cannot silently reinterpret existing storage', () => {
	for (const use of ['f.apply(null,alias)', 'f.call(null,...alias)']) {
		assert.throws(() => compile(`
			function f(n:u8,label:string):string{return label+String(n+1);}
			const args:[i32,string]=[300,'x'], alias=args;
			${use};
		`), /Indirect call argument storage/);
	}
	for (const source of [
		'function f(a=7){return a+1;} const x:[f64]=[5.5];f.apply(null,x);',
		'function f(...r:i16[]){return r[0]+1;} const xs:i32[]=[65535]; f.apply(null,xs);',
		'function f(a:u8,b:i16){return a+b;} const xs:[i16,u8]=[2,1]; f.apply(null,xs);',
	]) assert.throws(() => compile(source), /Indirect call argument storage/);
	assert.throws(() => compile('function f(this:{n:u8}){return this.n+1;}const box={n:300};f.call(box);'),
		/Numeric storage types differ/);
});

test('indirect arguments preserve required slots and nonnumeric contracts', () => {
	for (const use of ['f.call(null,1.5)', 'f.apply(null,[1.5])'])
		assert.throws(() => compile('function f(n=0){return n+1;}' + use + ';'), /floating argument needs an explicit type/);
	for (const use of ['f.call(null,1)', 'f.apply(null,[])', 'f.call(null,1,true)', 'f.apply(null,[1,2])'])
		assert.throws(() => compile('function f(n:u8,s:string){return s+String(n);}' + use + ';'), /Expected|not assignable/);
});

test('ordinary methods named call and apply retain their own contracts', async t => {
	await run(t, `
		class Device {
			call(command:string, n:u8) {return command+String(n+1);}
			apply(n:i16){return n+1;}
		}
		const d=new Device();
		console.log(d.call('n=',300), d.apply(65535));
	`, ['n=45 0']);
});
