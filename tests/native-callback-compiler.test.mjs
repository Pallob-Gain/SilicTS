// SilicTS direct synchronous native callback checks. Project license not selected.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { installedLibraries } from '../compiler/libraries.mjs';
import { declarations } from '../compiler/native-signatures.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { checkProject, formatSourceDiagnostic } from '../compiler/source-check.mjs';
import { instructionOffset } from './package-sections.mjs';

function fixture(t) {
	const root = mkdtempSync(path.join(tmpdir(), 'silicts-native-callback-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const folder = '.uvm/libraries/fixture', fileName = path.join(root, 'main.ts');
	const manifest = { format: 'uvm-native-binding-v1', id: 'fixture', module: '@silicts-libs/fixture', abiVersion: 2,
		exports: ['i32', 'void'].map((type, index) => ({
			name: index ? 'notify' : 'apply', id: 'native.fixture.' + type, version: 1,
			parameters: [{ name: 'x', type: 'i32' }, { name: 'callback', type: 'callback_i32_' + type }], result: { type },
		})) };
	const write = data => writeFileSync(path.join(root, folder, 'binding.json'), JSON.stringify(data));
	mkdirSync(path.join(root, folder), { recursive: true });
	writeFileSync(path.join(root, 'uvm.lock.json'), JSON.stringify({ format: 'uvm-libraries-v1',
		libraries: [{ id: 'fixture', manifest: folder + '/binding.json' }] }));
	write(manifest);
	writeFileSync(path.join(root, folder, 'index.d.ts'), declarations(manifest));
	const prelude = "import { apply, notify } from '@silicts-libs/fixture';\n";
	const build = body => compileSourceArtifact(prelude + body, { fileName, target: 'desktop' });
	const check = body => {
		const config = path.join(root, 'tsconfig.json');
		writeFileSync(config, JSON.stringify({ files: ['main.ts'], compilerOptions: { target: 'ES2022', module: 'ESNext',
			moduleResolution: 'Bundler', paths: { [manifest.module]: ['./' + folder + '/index.d.ts'] } } }));
		writeFileSync(fileName, prelude + body);
		return checkProject(config).map(formatSourceDiagnostic);
	};
	return { root, manifest, write, check, build };
}

test('ABI2 callback declarations and callable arguments keep the existing native call opcode', t => {
	const { manifest, build, check } = fixture(t);
	assert.match(declarations(manifest), /apply\(x: i32, callback: \(value: i32\) => i32\): i32/);
	assert.match(declarations(manifest), /notify\(x: i32, callback: \(value: i32\) => void\): void/);
	const body = `
		const plus = (x: i32): i32 => x + 1;
		const alias = plus;
		apply(2, alias);
		apply(2, x => x + 1);
		let tally = 0;
		notify(4, x => { tally += x; });`;
	assert.deepEqual(check(body), []);
	const { binary } = build(body);
	const start = instructionOffset(binary, 0), count = binary.readUInt32LE(start - 4);
	const ops = Array.from({ length: count }, (_, pc) => binary[start + pc * 8]);
	assert.equal(ops.filter(op => op === OP.NATIVE_CALL).length, 3);
	assert.ok(ops.includes(OP.CLOSURE));
});

test('native callback proof follows immutable aliases and rejects erased or adapted signatures', t => {
	const { build, check } = fixture(t);
	const erased = 'const cb: (x: i32) => void = async x => {}; notify(1, cb);';
	const diagnostic = /Native callback requires a direct synchronous/;
	assert.match(check(erased).join('\n'), diagnostic);
	for (const body of [
		erased, 'notify(1, async x => {});', 'notify(1, function*(x: i32) { yield x; });',
		'notify(1, () => {});', 'notify(1, (x: i32 = 0) => {});', 'notify(1, x => x + 1);',
		'notify(1, (x: u8) => {});', 'apply(1, (x: i32): u8 => u8(x));', 'apply(1, x => f32(x));',
		'let mutable = (x: i32): i32 => x; apply(1, mutable);',
	]) assert.throws(() => build(body), diagnostic, body);
	assert.throws(() => build(`
		let value: i32 | undefined = 1;
		if (value !== undefined) {
			notify(4, x => { value = undefined; });
			console.log(value + 1);
		}`), /narrowing is invalid after a call/);
});

test('callback imports require one trailing ABI2 callback on a free scalar binding', t => {
	const { root, manifest, write } = fixture(t);
	const [binding] = manifest.exports, [x, callback] = binding.parameters;
	for (const invalid of [
		{ abiVersion: 1 }, { className: 'Thing' },
		...[{ method: true }, { parameters: [callback, x] }, { parameters: [callback, callback] },
			{ result: callback }, { result: { type: 'buffer' } }, { parameters: [{ type: 'string' }, callback] },
			{ parameters: [x, { type: 'callback_i32_u8' }] }].map(change => ({ exports: [{ ...binding, ...change }] })),
	]) {
		write({ ...manifest, ...invalid });
		assert.throws(() => installedLibraries(root), /Invalid native binding signature/);
	}
});
