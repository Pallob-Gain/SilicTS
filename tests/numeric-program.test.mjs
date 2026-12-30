// SilicTS private machine package integration. Project license not selected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP, REP } from '../compiler/opcodes.mjs';
import { MACHINE_OP as M } from '../compiler/numeric-bytecode.mjs';
import { declarations } from '../tools/bindgen.mjs';
import { previewSdk } from '../tools/numeric-codemod.mjs';
import { instructionOffset, packageSections } from './package-sections.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-machine-program-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const sdkDirectory = path.join(root, 'sdk');
for (const [name, source] of previewSdk().files) {
	const file = path.join(sdkDirectory, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, source);
}
function compile(source, fileName = path.join(root, 'main.ts'), options = {}) {
	const { binary, sourceMap } = compileSourceArtifact(source, {
		fileName, sdkDirectory, target: 'desktop', numerics: 'machine', packageVersion: 40, ...options,
	});
	assert.equal(binary.toString('ascii', 0, 4), 'UVMe');
	assert.equal(binary.readUInt16LE(4), 40);
	assert.equal(binary.readUInt16LE(6), 40);
	let signature = packageSections(binary).signatures;
	const functions = new Map();
	for (const { name, id } of sourceMap.functions) {
		const first = instructionOffset(binary, id), arity = binary[signature];
		const code = Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const offset = first + 8 * pc, c = binary.readUInt32LE(offset + 4);
			return { op: binary[offset], a: binary[offset + 1], b: binary.readUInt16LE(offset + 2), c,
				selector: c >>> 8 & 255, kind: c & 255 };
		});
		const result = binary.readUInt16LE(signature + 2);
		const parameters = Array.from({ length: arity }, (_, i) => binary.readUInt16LE(signature + 4 + i * 2));
		functions.set(name, { result, parameters, code });
		signature += 4 + arity * 2;
	}
	return name => functions.get(name);
}

test('inferred array returns and async Set elements preserve their original numeric slots', () => {
	const body = compile(`
		const items = [1, 2];
		function values() { return items; }
		async function arrays() { for await (const n of values()) console.log(n + 1); }
		async function sets() {
			const pending = new Set([Promise.resolve(5)]);
			pending.add(Promise.resolve(7));
			for await (const n of pending) console.log(n + 1);
		}
		await arrays();
		await sets();
	`);
	for (const name of ['arrays', 'sets']) assert.ok(selects(body(name).code, M.ADD, 6), name);
	assert.throws(() => compile(`
		const pending = new Set([Promise.resolve(1)]);
		pending.add(Promise.resolve(2.5));
	`), /cannot change its fulfillment width/);
	assert.throws(() => compile(`
		function pick(flag: boolean) {
			const ints = [1, 2], floats = [0.25];
			if (flag) return ints;
			return floats;
		}
		for (const n of pick(true)) console.log(n + 1);
	`), /one array element width/);
});

test('immediate async arithmetic keeps the await boundary and escaping promises keep identity', () => {
	const fn = compile(`
		async function inc(n:i32):Promise<i32> { return n + 1; }
		async function hot(n:i32):Promise<i32> { return await inc(n); }
		async function later(n:i32):Promise<i32> { const p = inc(n); return (await p) + (await p); }
		async function risky(n:i32):Promise<i32> { return 12 / n; }
		async function guarded(n:i32):Promise<i32> { return await risky(n); }
		console.log(await hot(4), await later(7), await guarded(2));
	`);
	const count = (name, opcode) => fn(name).code.filter(x => x.op === opcode).length;
	assert.equal(count('hot', OP.ASYNC_CALL), 0);
	assert.equal(count('hot', OP.AWAIT), 1);
	assert.equal(count('later', OP.ASYNC_CALL), 1);
	assert.equal(count('later', OP.AWAIT), 2);
	// A division by zero ends the program at the same place in both forms.
	assert.equal(count('guarded', OP.ASYNC_CALL), 0);
	assert.equal(count('guarded', OP.AWAIT), 1);
});

test('private multi-statement async leaves inline immediate results and retain caller awaits', () => {
	const fn = compile(`
		async function scale(n:i32):Promise<i32> {
			const term = n + 1;
			return term * term;
		}
		async function shared(n:i32):Promise<i32> {
			const term = n + 2;
			return term * term;
		}
		async function compute():Promise<i32> {
			const other = shared(4);
			const x = await scale(2);
			const y = await scale(3);
			const z = await shared(5);
			return x + y + z + (await other);
		}
		console.log(await compute());
	`);
	const body = fn('compute').code;
	// Only shared(4) produces a promise observed separately. Three
	// direct calculations still suspend at their original await sites.
	const transfers = body.map(i => i.op).filter(op => [OP.CALL, OP.ASYNC_CALL, OP.AWAIT].includes(op));
	assert.deepEqual(transfers, [OP.ASYNC_CALL, OP.AWAIT, OP.AWAIT, OP.AWAIT, OP.AWAIT]);
	assert.equal(body.filter(i => i.op === OP.PRIMITIVE && i.selector === M.MUL).length, 3);
});

test('local machine arrows keep a narrow result and static string choices use int lengths', () => {
	const fn = compile(`
		function narrow(n:u8):u8 { const copy = (x:u8):u8 => x; return copy(n); }
		function size(a:string, b:string, flag:boolean):int { return (flag ? a : b).length; }
		function total(n:int):int {
			let sum:int = 0;
			for (let i:int = 0; i < n; i++) sum += size("one", "four", i < 2);
			return sum;
		}
		console.log(narrow(u8(255)), total(5));
	`);
	assert.ok(!fn('narrow').code.some(i => [OP.CLOSURE, OP.INVOKE].includes(i.op)));
	assert.ok(!fn('total').code.some(i => i.op === OP.CALL));
});

function selects(code, op, kind) {
	return code.some(ins => ins.op === OP.PRIMITIVE && ins.selector === op && ins.kind === kind);
}

test('literal membership survives machine storage and imported constants at SDK boundaries', () => {
	const source = `
		import { rate } from './rate';
		type Rate = 8000 | 16000 | 48000;
		interface Options { sampleRate?: Rate }
		function open(options: Options = {}) { console.log(options.sampleRate); }
		const explicit: 16000 = 16000;
		const local = 8000;
		const selected: Rate = local;
		// A const-generic argument still has to satisfy its native constraint.
		function size<const N extends int | usize>(length: N): N { return length; }
		console.log(size(local));
		open({ sampleRate: explicit });
		open({ sampleRate: rate });
		open({ sampleRate: selected });
	`;
	const build = literal => compileSourceArtifact(source, { files: { 'rate.ts': 'export const rate = ' + literal + ';' } });
	assert.doesNotThrow(() => build('16000'));
	assert.throws(() => build('12000'), /not assignable/);
	assert.throws(() => build('int(16000)'), /not assignable/);
	assert.throws(() => compile('const value: int = 16000; const rate = value as 16000; console.log(rate);'), /Unsafe type assertion/);
	// The editor's binary64 type would incorrectly make these integers equal.
	assert.throws(() => compile('const value: 9007199254740993 = 9007199254740992; console.log(value);'), /cannot become/);
});

test('unannotated numeric default parameters use inferred storage at call sites', () => {
	const body = compile(`
		function scaled(value: int, factor = 2): int { return value * factor; }
		function gain(factor = 0.5): f32 { return f32(factor); }
		class Channel {
			private total = 0;
			add(step = 1): int { this.total += step; return this.total; }
		}
		const channel = new Channel();
		console.log(scaled(3, 7), gain(2), channel.add(), channel.add(2), channel.add(undefined));
	`);
	assert.deepEqual(body('scaled').parameters, [REP.I32, REP.I32]);
	assert.deepEqual(body('gain').parameters, [REP.F32]);
	assert.throws(() => compile('function add(step = 1) { console.log(step); } add(1.25);'), /floating argument needs an explicit type/);
});

test('only closed numeric helpers with literal defaults supply the constant at the call site', () => {
	const fn = 'function bias(x:i32,y:i32=3):i32 { return x+y; }';
	const bind = source => compile(source)('bias').code.some(i => i.op === OP.JUMP_FALSE);
	assert.equal(bind(fn+'console.log(bias(2),bias(2,6));'), false);
	assert.equal(bind(fn+'console.log(bias(2,undefined));'), true);
	assert.equal(bind(fn+'const alias=bias; console.log(alias(2,5));'), true);
	assert.equal(bind(fn.replace('=3','=x+1')+'console.log(bias(2));'), true);
});

test('UVM40 and the checked-in machine SDK are the only public build path', () => {
	const source = 'const x:int = 3; console.log(x);';
	const { binary } = compileSourceArtifact(source);
	assert.equal(binary.toString('ascii', 0, 4), 'UVMe');
	assert.equal(binary.readUInt16LE(4), 40);
	assert.deepEqual(compileSourceArtifact(source, { packageVersion: 40, numerics: 'machine', sdkDirectory }).binary, binary);
	assert.throws(() => compileSourceArtifact('const x:number = 2;'), /instead of number/);
	for (const packageVersion of [37, 38]) assert.throws(() => compileSourceArtifact(source, { packageVersion }), /Package version must be 40/);
});

test('source types drive package contracts, integer loops, narrowing and checkpoint placement', () => {
	const fn = compile(`
		function sum(n:i32):u8 {
			let total:i32=0;
			for(let i=0; i<n; i++) total+=i;
			return total;
		}
		console.log(sum(25));
	`)('sum');
	assert.equal(fn.result, REP.U8);
	assert.deepEqual(fn.parameters, [REP.I32]);
	assert.ok(selects(fn.code, M.LT, 6) && selects(fn.code, M.ADD, 6) && selects(fn.code, M.WRAP, 1));
	assert.ok(fn.code.some(ins => ins.op === OP.JUMP && fn.code[ins.c].op === OP.POLL));
	assert.ok(!fn.code.some(ins => [OP.LT, OP.ADD].includes(ins.op)));
});

test('an explicit f64 destination chooses double precision even with a single-precision argument', () => {
	const body = compile(`
		function narrow(x:f32):f32 {return Math.sqrt(x);}
		function wide(x:f32):f64 {return Math.sqrt(x);}
		console.log(narrow(2),wide(2));
	`);
	assert.ok(selects(body('narrow').code, M.SQRT, 9));
	assert.ok(selects(body('wide').code, M.SQRT, 0));
	assert.equal(body('wide').result, REP.NUMBER);
});

test('binary views distinguish element loads from explicit byte offsets', () => {
	const { code } = compile(`
		const bytes = new Uint8Array([42]);
		const view = new DataView(new ArrayBuffer(8));
		view.setUint32(0, bytes[0], true);
		const floats = new PackedArray<f64>(1);
		floats[0] = view.getUint32(0, true);
		console.log(floats[0]);
	`)('startup');
	assert.deepEqual(code.filter(ins => ins.op === OP.BUFFER_OP && ins.b >= 58).map(ins => ins.b), [58, 72, 67]);
});

test('machine console formatting preserves u64 arithmetic beyond the exact range of binary64', () => {
	const { code } = compile('let x:u64=0xfffffffffffffffe; x++; console.log(x+0);')('startup');
	assert.ok(selects(code, M.ADD, 7));
	assert.ok(!selects(code, M.CONVERT, 0));
});

test('binary width constants and inline array callbacks retain their machine result types', () => {
	const body = compile(`
		const a:i32[] = [1,2];
		const b:i32[] = a.map((v,i)=>v+i);
		const sum = b.reduce((s,v)=>s+v,0);
		console.log(sum, new Uint8Array(8).BYTES_PER_ELEMENT+1);
	`);
	assert.ok(selects(body('startup').code, M.ADD, 6));
	assert.throws(() => compile('const a:i32[]=[1,2]; const b:u8[]=a.map((v,i)=>v+i); console.log(b);'), /cannot change its numeric element/);
});

test('dense arrays keep their storage across exact searches and mixed-width copies', () => {
	const { code } = compile(`
		function use() {
			const src:i32[] = [-1,300,257];
			const a = new Uint8Array((src));
			const b = Uint8Array.from(new Float32Array([1.5,2.5]));
			a.set(([300,257]));
			console.log(src.includes(257),src.indexOf(-1),src.lastIndexOf(257),
				a.includes(300),b.indexOf(1),a.lastIndexOf(44,undefined));
		}
		use();
	`)('use');
	const selectors = op => code.filter(ins => ins.op === op).map(ins => ins.b);
	for (const n of [219, 13, 12, 225]) assert.ok(selectors(OP.VALUE_OP).includes(n), 'VALUE_OP ' + n);
	for (const n of [2, 12, 78, 79, 80]) assert.ok(selectors(OP.BUFFER_OP).includes(n), 'BUFFER_OP ' + n);
	assert.equal(code.find(ins => ins.op === OP.VALUE_OP && ins.b === 225).c >>> 16, 2);
	assert.equal(code.find(ins => ins.op === OP.BUFFER_OP && ins.b === 80).c >>> 16, 3);
	assert.throws(() => compile('const a:i32[]=[1]; const b:u8[]=a; console.log(b[0]);'),
		/numeric (?:element type|kinds|storage)/i);
});

test('numeric spreads convert once into fresh list and rest storage', () => {
	const { code } = compile(`
		function accept(...items:u8[]) { console.log(items[0],items[1]); }
		function copy() {
			const items:i32[] = [300,-1];
			const bytes:u8[] = [...items,...new Uint16Array([257])];
			accept(...items);
			console.log(bytes[0],items[0]);
		}
		copy();
	`)('copy');
	assert.ok(code.some(ins => ins.op === OP.VALUE_OP && ins.b === 219));
	assert.ok(code.some(ins => ins.op === OP.BUFFER_OP && ins.b === 60));
	assert.equal(code.filter(ins => ins.op === OP.PRIMITIVE && ins.selector === M.WRAP && ins.kind === 1).length, 3);
	const literal = compile('function take(...a:u8[]){console.log(a[0]);} take(...[300,257]);')('startup');
	assert.equal(literal.code.filter(i => i.op === OP.VALUE_OP && i.b === 5).length, 1);
	assert.throws(() => compile("function bad(a:(i32|string)[]){const b:u8[]=[...a];}bad(['x']);"),
		/not assignable|incompatible/);
});

function install(type, abiVersion = 2) {
	const project = path.join(root, type);
	const dir = path.join(project, '.uvm', 'libraries', 'fixture');
	fs.mkdirSync(dir, { recursive: true });
	const binding = { format: 'uvm-native-binding-v1', id: 'fixture', module: '@silicts-libs/fixture', abiVersion,
		exports: [{ name:'echo', id:'native.fixture.echo', version:1, parameters:[{ name:'x', type }], result:{ type } }] };
	fs.writeFileSync(path.join(project, 'uvm.lock.json'), JSON.stringify({ format: 'uvm-libraries-v1',
		libraries: [{ id: 'fixture', manifest: '.uvm/libraries/fixture/binding.json' }] }));
	fs.writeFileSync(path.join(dir, 'binding.json'), JSON.stringify(binding));
	const declaration = path.join(dir, 'index.d.ts');
	fs.writeFileSync(declaration, declarations(binding));
	return { fileName: path.join(project, 'main.ts'), declaration };
}

test('library ABI controls parameter conversion and checks opaque return values before arithmetic', () => {
	const { fileName, declaration } = install('u8');
	const source = `
		import { echo } from '@silicts-libs/fixture';
		function send(x:i32):i32 { return echo(x)+1; }
		console.log(send(300));
	`;
	const { code } = compile(source, fileName)('send');
	const call = code.findIndex(ins => ins.op === OP.NATIVE_CALL);
	assert.ok(call > 0 && selects(code.slice(0,call), M.WRAP, 1));
	assert.equal(code[call+1].op, OP.UNBOX);
	assert.equal(code[call+1].b, code[call].a);
	assert.equal(code[call+1].c, REP.U8);
	assert.ok(selects(code.slice(call+2), M.ADD, 6));
	fs.writeFileSync(declaration, 'export declare function echo(x:u8):u16;');
	assert.throws(() => compile(source, fileName), /result requires u8/);
});

test('ABI1 potential integer precision loss is diagnosed before the native call', () => {
	const { fileName, declaration } = install('number', 1);
	assert.throws(() => compileSourceArtifact('import { echo } from "@silicts-libs/fixture"; echo(1);', {
		fileName, sdkDirectory, numerics:'machine', packageVersion:40,
		files: { [declaration]: 'export declare function echo(x:u8):u8;' },
	}), /binding source contents were replaced/);
	const { warnings } = compileSourceArtifact(`
		import { echo } from '@silicts-libs/fixture';
		function send(x:u64):f64 {return echo(x);}
		console.log(send(18446744073709551615));
	`, { fileName, sdkDirectory, target:'desktop', numerics:'machine', packageVersion:40 });
	assert.ok(warnings.some(w => w.code === 98108));
});

test('library ABI1 number and ABI2 f64 import as binary64', () => {
	for (const [kind, abi] of [['number', 1], ['f64', 2]]) {
		const { fileName } = install(kind, abi);
		const { code } = compile(`
			import { echo } from '@silicts-libs/fixture';
			function send(x:i32):f64 {return echo(x)+1;}
			console.log(send(5));
		`, fileName)('send');
		assert.ok(code.some(ins => ins.op === OP.UNBOX && ins.c === REP.NUMBER));
		assert.ok(selects(code, M.ADD, 0));
	}
});

test('loop bounds require a scalar check and other inputs narrow only with a closed dense row proof', () => {
	function entry(before, rows = '[[1],[2],[3]]') {
		// Both slots receive the same value. Arithmetic requires an exact f64
		// bound even if the source proof fails. Logging alone needs no guard.
		const { parameters, code } = compile(
			'function count(n:f64, logged:f64) { let a:f64=0; for(let i:f64=0; i<n; i++) a+=i; console.log(logged); return a; }' +
			'function run() { const rows:f64[][]=' + rows + '; ' + before +
			' for(const [n] of rows) console.log(count(n,n)); } run();', undefined, { expandCalls: false })('count');
		assert.deepEqual(parameters, [REP.DYN, REP.DYN]);
		const checks = code.filter(ins => ins.op === OP.UNBOX);
		for (const [pc, ins] of checks.entries()) {
			assert.equal(code[pc], ins, 'argument checks precede the loop');
			// In place, or straight into the typed local.
			assert.ok(ins.a === ins.b || ins.a >= parameters.length);
			assert.equal(ins.c, REP.NUMBER);
		}
		return checks.map(ins => ins.b);
	}
	assert.deepEqual(entry(''), [0, 1]);
	assert.deepEqual(entry('rows[0]=[];'), [0]);
	assert.deepEqual(entry('const keep={rows}; keep.rows[0]=[];'), [0]);
	assert.deepEqual(entry('const indirect=count; console.log(indirect(5,5));'), [0]);
	assert.deepEqual(entry('', '[[1],[],[2]]'), [0]);
});

test('BigInt union ordering specializes only when all callers prove concrete machine values', () => {
	const body = compile(`
		function open(a:u64|bigint, b:f32) { return a < b; }
		function closed(a:u64|bigint, b:f32) { return a < b; }
		console.log(open(u64(1), f32(1.5)), open(2n, f32(1.5)), closed(u64(1), f32(1.5)));
	`);
	assert.ok(body('open').code.some(ins => ins.op === OP.LT));
	assert.ok(!body('open').code.some(ins => ins.op === OP.PRIMITIVE));
	assert.ok(body('closed').code.some(ins => ins.op === OP.PRIMITIVE && ins.selector === M.MIXED_LT && ins.kind === 7));
	assert.throws(() => compile("const s:string='1'; console.log(1n == s);"), /no overlap/);
});
