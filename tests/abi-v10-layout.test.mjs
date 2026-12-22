// SilicTS AOT target layout and link identity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { buildPrelude, layoutHeader, verifyPrelude } from '../tools/aot-layout.mjs';

const root = resolve(import.meta.dirname, '..');
const emitter = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
	process.platform === 'win32' ? 'uvm-aot.exe' : 'uvm-aot');

// Independently hash the C macros in declaration order, without any host padding.
function fingerprint(words) {
	let hash = 0xcbf29ce484222325n;
	for (const word of words) {
		for (let shift = 0; shift < 32; shift += 8)
			hash = BigInt.asUintN(64, (hash ^ BigInt((word >>> shift) & 255)) * 0x100000001b3n);
	}
	return hash.toString(16).padStart(16, '0');
}

test('AOT target headers, LLVM types and Rust registrations agree on all active native layouts', async t => {
	await mkdir(join(root, 'out'), { recursive: true });
	const dir = await mkdtemp(join(root, 'out', 'abi-layout-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'input.uvm'), llvm = join(dir, 'app.ll'), rust = join(dir, 'app.rs');
	const header = join(dir, layoutHeader);
	const run = args => spawnSync(emitter, [input, ...args], { cwd: root, windowsHide: true, encoding: 'utf8' });
	const identities = new Set();
	for (const [target, source, bytes, stride] of [
		['xtensa-esp-elf', 'console.log(1)', 4, 16],
		['xtensa-esp-elf', 'console.log(42n)', 4, 24],
		['x86_64-unknown-linux-gnu', 'console.log(1)', 8, 32],
	]) {
		await writeFile(input, compileSource(source, { fileName: join(dir, 'input.ts'), target: 'desktop' }));
		const result = run(['--emit-llvm', llvm, '--target-triple', target, '--emit-layout', header, '--emit-registration', rust]);
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		const [layout, ir, registration] = await Promise.all([header, llvm, rust].map(file => readFile(file, 'utf8')));
		const fields = Object.fromEntries([...layout.matchAll(/^#define UVM_(\w+) (\d+)u$/gm)].map(([, name, n]) => [name, Number(n)]));
		const hash = fingerprint(Object.values(fields));
		identities.add(hash);
		assert.equal(fields.STRIDE, stride);
		assert.equal(fields.POINTER_BYTES, bytes);
		assert.equal(fields.INVOCATION_SIZE, 8 + 8 * bytes);
		assert.equal(fields.INVOCATION_CONTROL, 8 + 2 * bytes);
		assert.deepEqual([fields.INVOCATION_STATES, fields.INVOCATION_READS, fields.INVOCATION_WRITES], [5, 6, 7].map(n => 8 + n * bytes));
		assert.ok(ir.includes('%uvm_invocation = type { i32, i32, ptr, i32, ptr, i' + bytes * 8 + ', ptr, ptr, ptr, ptr }'));
		assert.deepEqual([fields.TAG_PRIMITIVE, fields.PRIMITIVE_KIND, fields.PRIMITIVE_BITS], [6, 1, 4]);
		assert.deepEqual([fields.HEADER_SIZE, fields.STR_SIZE, fields.SREF_SIZE], [8, 20, bytes + 8]);
		assert.ok(ir.includes('%uvm_slot = type [' + stride + ' x i8]'));
		assert.ok(ir.includes('%uvm_sref = type { i' + bytes * 8 + ', [8 x i8] }'));
		assert.ok(ir.includes('; SilicTS layout ' + hash));
		assert.ok(registration.includes('LAYOUT_FINGERPRINT == 0x' + hash + 'u64'));
		const { nativeLayout } = await buildPrelude(dir, args => assert.ok(args.includes(header)));
		assert.equal(nativeLayout.layoutFingerprint, hash);
		await verifyPrelude(nativeLayout, layout, layout, '');
		await assert.rejects(verifyPrelude({ ...nativeLayout, preludeSha256: 'bad' }, layout, layout, ''), /fingerprint/);
		await assert.rejects(verifyPrelude(nativeLayout, layout, layout + ' ', ''), /verified target/);
		await assert.rejects(verifyPrelude(nativeLayout, layout, layout, '0010 T uvm_str_eq'), /escaped/);
	}
	assert.equal(identities.size, 3);
	assert.match(run(['--emit-llvm', llvm, '--emit-layout', llvm]).stderr, /different files/);
	assert.match(run(['--emit-llvm', llvm, '--emit-layout', input]).stderr, /different files/);
	assert.match(run(['--describe', '--emit-layout', header]).stderr, /requires --emit-llvm/);
});
