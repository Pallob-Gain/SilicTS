// SilicTS UVM40 native module constants. Project license not selected.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';
import { root, runtime, execute } from './thread-fixtures.mjs';

// The code checks keep the calls of small functions. `check` runs the program with and without them.
function compile(source, files = {}, target = 'desktop') {
	const options = { files, target, fileName: 'literals.ts', packageVersion: 40 };
	const { binary, sourceMap } = compileSourceArtifact(source, { ...options, expandCalls: false });
	const body = name => {
		const { id } = sourceMap.functions.find(fn => fn.name === name);
		const start = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => binary[start + i * 8]);
	};
	return { binary: [binary, compileSourceArtifact(source, options).binary], body };
}

async function check(t, [binary, ...others], expected, fault = false) {
	if (others.length) await check(t, others, expected, fault);
	const out = join(root, 'out');
	await mkdir(out, { recursive: true });
	const dir = await mkdtemp(join(out, 'module-literals-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'literals.uvm');
	await writeFile(file, binary);
	const { logs, snapshots } = await execute(runtime, [file], { reset: !fault, fault });
	if (fault) {
		assert.deepEqual(logs, expected);
		assert.match(JSON.stringify(snapshots.at(-1).failure), /RangeError|out of range|cannot convert|does not fit/);
		return;
	}
	assert.deepEqual(logs, [...expected,'done',...expected,'done']);
}

test('native names, imports and aliases use exact constants without cells or per-read conversion', async t => {
	const { binary, body } = compile(`
		import { LIMIT as limit, NEG } from './values';
		import * as values from './values';
		const alias=limit, next=alias;
		function high():u64 { return next; }
		function low():i64 { return values.MIN; }
		function local():f64 { return NEG; }
		function show(){console.log(limit, values.MIN, values.FLOAT);}
		show();
		console.log(high()+u64(1),low()-i64(1),f64(1)/local());
		console.log('done');
	`, { 'values.ts': `
		export const LIMIT:u64=18446744073709551615;
		export const MIN=i64('-9223372036854775808');
		export const FLOAT=f32(16777217);
		export const NEG:f64=-0.0;
	` });
	for (const name of ['high', 'low', 'local']) assert.deepEqual(body(name), [OP.CONST, OP.RETURN]);
	assert.ok(!body('show').some(op => [OP.CELL_GET, OP.PRIMITIVE].includes(op)));
	assert.ok(!body('startup').some(op => [OP.CELL, OP.CELL_SET, OP.CLOSURE, OP.INVOKE].includes(op)));
	await check(t, binary, ['18446744073709551615 -9223372036854775808 16777216','0 9223372036854775807 -Infinity']);
});

test('native module arithmetic retains target width, f32 rounding and 64-bit equality', async t => {
	const source = `
		const width:usize=4294967295;
		const rounded:f32=16777217;
		const hi:u64=9007199254740993;
		const wrapped=width+1===0;
		const same=rounded===16777216;
		const different=hi!==9007199254740992;
		const report=different && same ? 1 : 2;
		console.log(wrapped,same,different,report);
		const copy=hi;
		const mismatch=copy===9007199254740992;
		console.log(mismatch);
		console.log('done');
	`;
	await check(t, compile(source).binary, ['false true true 1','false']);
	await check(t, compile(source, {}, 'hosyond-esp32s3-2.8cap').binary, ['true true true 1','false']);
});

test('constant string chains and immutable table projections need no cells or unused rows', async t => {
	const { binary, body } = compile(`
		import { label, column, index } from './labels';
		const rows=[{ key:'dead-label-sentinel' },{ key:'active' }] as const;
		const name=\`[\${label}]\`;
		function row(){return rows[index][column];}
		function title(){return name+'🎵';}
		console.log(row(), title());
		console.log('done');
	`, { 'labels.ts': "export const label='ready'+'!', column='key', index:i8=1;" });
	for (const name of ['row','title']) assert.deepEqual(body(name), [OP.CONST, OP.RETURN]);
	assert.ok(!body('startup').some(op => [OP.CELL, OP.CLOSURE, OP.INVOKE, OP.VALUE_OP].includes(op)));
	for (const variant of binary) assert.ok(!variant.includes(Buffer.from('dead-label-sentinel')));
	await check(t, binary, ['active [ready!]🎵']);
});

test('module folding preserves getter order, lexical shadowing and later captured bindings', async t => {
	const { binary, body } = compile(`
		const amount=u8(4);
		function shadow(amount:u8){return amount;}
		class Counter {get amount(){console.log('read');return u8(7);}}
		const counter=new Counter();
		const later=counter.amount;
		function show(){console.log(amount,later,shadow(u8(8)));}
		show();
		console.log('done');
	`);
	// The result of the getter never changes, so it arrives as a value.
	assert.ok(!body('show').includes(OP.CELL_GET));
	await check(t, binary, ['read','4 7 8']);
});

test('native constants retain TDZ, import-cycle and conversion errors', async t => {
	assert.throws(() => compile('read(); const v=u8(1); function read(){console.log(v);}'), /before initialization/);
	assert.throws(() => compile("import './a';", { 'a.ts': "import './b';", 'b.ts': "import './a';" }), /Circular/);
	// Implicit numeric conversions are legal. Explicit checked conversions
	// retain their runtime trap even if the result appears to be unused.
	const { binary, body } = compile("const v=u8(256); console.log('done');");
	assert.ok(body('startup').includes(OP.PRIMITIVE));
	await check(t, binary, [], true);
	await check(t, compile("const v=u8(255);const widened:f64=v;const wrapped:i8=v;console.log(widened, wrapped);console.log('done');").binary, ['255 -1']);
});

test('closed module objects read literals through named, namespace and re-export bindings', async t => {
	const { binary, body } = compile(`
		import { labels as settings } from './barrel';
		import * as values from './values';
		function label() { return settings['title']; }
		function wide(): u64 { return values.data.wide; }
		function enabled() { return settings.enabled; }
		function rounded(): f32 { return settings.rounded; }
		function zero() { return settings.zero; }
		function missing() { return values.data.missing; }
		console.log(label(), wide(), enabled(), rounded(), 1 / zero(), missing());
		console.log('done');
	`, {
		'values.ts': `export const data = { title: 'device', wide: u64('9007199254740993'), enabled: false,
			rounded: f32(16777217), zero: -0.0, missing: null } as const;`,
		'barrel.ts': `export { data as labels } from './values';`,
	});
	for (const name of ['label', 'wide', 'enabled', 'rounded', 'zero', 'missing'])
		assert.deepEqual(body(name), [OP.CONST, OP.RETURN], name);
	assert.ok(!body('startup').some(op => [OP.CELL, OP.CLOSURE, OP.INVOKE, OP.STRUCT_NEW, OP.VALUE_OP].includes(op)));
	await check(t, binary, ['device 9007199254740993 false 16777216 -Infinity null']);
});

test('module object reads use lexical identity and keep aliases, indirect writes and computed reads live', async t => {
	const { binary, body } = compile(`
		interface Settings { readonly value: f64 }
		const fixed: Settings = { value: 5 };
		const mutable: { value: int } = { value: 6 };
		const wrapped: { value: int } = { value: 7 };
		const pattern: { value: int } = { value: 8 };
		const dynamic: { value: int } = { value: 9 };
		const exported: { value: int } = { value: 10 };
		function stable() { return fixed.value; }
		function shadow(fixed: Settings) { return fixed.value; }
		function live() { return mutable.value; }
		function effect() { return wrapped.value; }
		function destructured() { return pattern.value; }
		function computed() { return dynamic.value; }
		function passed() { return exported.value; }
		const holder = { mutable };
		holder.mutable.value = 16;
		(wrapped.value) = 17;
		[pattern.value] = [18];
		function access(key: 'value') { return dynamic[key]; }
		function change(obj: { value: int }) { obj.value = 20; }
		change(exported);
		console.log(stable(), shadow({ value: 4 }), live(), effect(), destructured(), computed(), access('value'), passed());
		console.log('done');
	`);
	assert.deepEqual(body('stable'), [OP.CONST, OP.RETURN]);
	assert.deepEqual(body('effect'), [OP.FIELD_GET, OP.RETURN], 'Read the updated field via its native record argument');
	for (const name of ['live', 'destructured', 'computed', 'passed'])
		assert.ok(body(name).some(op => op === OP.VALUE_OP || op === OP.FIELD_GET), name);
	await check(t, binary, ['5 4 16 17 18 9 9 20']);
});

test('module data folding preserves getters, effect order, TDZ and primitive conversion errors', async t => {
	const { binary, body } = compile(`
		const object = { get rate() { console.log('getter'); return 4; } };
		function read() { return object.rate; }
		console.log(read(), read());
		console.log('done');
	`);
	// Every read still calls the property access, which runs the getter.
	assert.ok(body('read').includes(OP.CALL));
	await check(t, binary, ['getter', 'getter', '4 4']);
	assert.throws(() => compile('read(); const cfg = { rate: 2 }; function read() { return cfg.rate; }'), /before initialization/);
	const bad = compile("const cfg = { rate: u8(256) }; console.log(cfg.rate);console.log('done');");
	assert.ok(bad.body('startup').includes(OP.PRIMITIVE));
	await check(t, bad.binary, [], true);
});
