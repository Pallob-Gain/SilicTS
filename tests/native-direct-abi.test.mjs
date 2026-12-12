// SilicTS fixed native bridge regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { bindLibrary, nativeRegistryForProject } from '../tools/libraries.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { root } from './thread-fixtures.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

test('direct ABI2 keeps shared class state and overlapping views alongside a legacy call', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 240000,
}, async t => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'native-direct-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const file = name => join(directory, name);
	writeFileSync(file('pair.h'), `#pragma once
#include <stdint.h>
class Pair {
	uint32_t value = 0;
public:
	uint32_t total();
	uint32_t accumulate(const uint8_t* a, uint32_t n, const uint8_t* b, uint32_t m);
	uint32_t unused();
};
`);
	writeFileSync(file('pair.cpp'), `#include "pair.h"
uint32_t Pair::total() { return value; }
uint32_t Pair::accumulate(const uint8_t* a, uint32_t n, const uint8_t* b, uint32_t m) {
	for (uint32_t i = 0; i < n; ++i) value += a[i];
	for (uint32_t i = 0; i < m; ++i) value += b[i];
	return value;
}
uint32_t Pair::unused() { return 99; }
`);
	writeFileSync(file('old.h'), 'double twice(double n);\n');
	writeFileSync(file('old.cpp'), '#include "old.h"\ndouble twice(double n) { return n * 2; }\n');
	await bindLibrary(directory, { header: 'pair.h', sources: ['pair.cpp'], name: 'pair', className: 'Pair', clang });
	await bindLibrary(directory, { header: 'old.h', sources: ['old.cpp'], name: 'old', abiVersion: 1, clang });
	const input = file('app.uvm'), emitIr = file('app.ll');
	const source = `import { total, accumulate } from '@silicts-libs/pair';
import { twice } from '@silicts-libs/old';
const raw = new ArrayBuffer(3);
const left = new Uint8Array(raw, 0, 2);
const right = new Uint8Array(raw, 1, 2);
left[0] = 1; left[1] = 2; right[1] = 4;
console.log(total(), accumulate(left, right), total(), twice(5));
right[0] = 7;
console.log(accumulate(right, right), total());`;
	writeFileSync(input, compileSource(source, { fileName: file('main.ts'), target: 'desktop', packageVersion: 38 }));
	const exe = process.platform === 'win32' ? '.exe' : '';
	const app = await buildAot({ input, emitIr, output: file('run' + exe), clang, projectRoot: directory, fixedShape: true },
		{ quiet: true, build: process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
	const ir = readFileSync(emitIr, 'utf8');
	assert.equal(ir.match(/declare i32 @uvm_aot_abi2_\d+\(/g)?.length, 2);
	assert.equal(ir.match(/call i32 @uvm_aot_abi2_\d+\(/g)?.length, 5);
	assert.equal(ir.match(/call i32 @uvm_aot_native_call\(/g)?.length, 1);
	const run = spawnSync(app.output, [], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 15000 });
	assert.equal(run.status, 0, run.stderr);
	const snapshots = decodeOutput(run.stdout);
	assert.equal(snapshots.length, 2);
	for (const snapshot of snapshots) {
		assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
		assert.deepEqual(snapshot.logs, ['0 9 9 10', '31 31']);
	}

	// Reuse the exact same package and import IDs without verified typed IR.
	const { registryTsv } = await nativeRegistryForProject(directory, { directory: file('raw') });
	const emitter = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'release', 'uvm-aot' + exe);
	const raw = spawnSync(emitter, [input, '--native-registry', registryTsv, '--legacy-lowering',
		'--emit-llvm', file('raw.ll')], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
	assert.equal(raw.status, 0, raw.stderr);
	assert.doesNotMatch(readFileSync(file('raw.ll'), 'utf8'), /@uvm_aot_abi2_/);
});
