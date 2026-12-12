// SilicTS source map and native DWARF checks. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { packageHash, validateSourceMap, sourceLocation, annotateLlvm, readSourceMap } from '../tools/aot-debug.mjs';
import { findClang } from '../tools/aot.mjs';
import { debugFirmware } from '../tools/debug-firmware.mjs';
import { parseFirmware } from '../tools/firmware.mjs';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const binary = Buffer.from('package identity');
const source = 'function sum() {\n return 42;\n}\n';
const sourceMap = () => ({ format: 'silicts-source-map-v1', packageSha256: packageHash(binary),
	files: [{ path: resolve('out', 'quoted "file.ts'), sha256: packageHash(source) }],
	functions: [{ id: 0, name: 'sum', positions: [{ pc: 2, file: 0, line: 2, column: 2 }] }] });

test('profiling is an explicit firmware build option', () => {
	assert.equal(parseFirmware(['out/app.uvm']).profile, undefined);
	assert.equal(parseFirmware(['out/app.uvm', '--profile']).profile, true);
	assert.throws(() => parseFirmware(['out/app.uvm', '--profile', '--profile']), /Repeated/);
});

test('source maps reject stale identities and malformed positions', () => {
	assert.equal(validateSourceMap(sourceMap(), binary).functions.length, 1);
	assert.throws(() => validateSourceMap(sourceMap(), Buffer.from('another package')), /does not match/);
	const malformed = sourceMap(); malformed.functions[0].positions[0].file = 99;
	assert.throws(() => validateSourceMap(malformed, binary), /location/);
	const duplicate = sourceMap(); duplicate.functions.push(duplicate.functions[0]);
	assert.throws(() => validateSourceMap(duplicate, binary), /function/);
	assert.equal(sourceLocation(sourceMap(), 'sum', 2).line, 2);
	assert.equal(sourceLocation(sourceMap(), 0, 1), null, 'do not invent a nearby source line');
});

test('duplicate compiled names resolve only when every exact PC points to the same source', () => {
	const map = sourceMap();
	map.functions.push({ ...structuredClone(map.functions[0]), id: 1 });
	assert.deepEqual(sourceLocation(map, 'sum', 2).functionIds, [0, 1]);
	assert.equal(sourceLocation(map, 1, 2).functionId, 1);
	map.functions[1].positions[0].column++;
	assert.throws(() => sourceLocation(map, 'sum', 2), /Ambiguous/);
	map.functions[1].positions.length = 0;
	assert.throws(() => sourceLocation(map, 'sum', 2), /Ambiguous/);
});

test('firmware decoder verifies package identity and maps runtime error logs', async () => {
	mkdirSync('out', { recursive: true });
	const directory = mkdtempSync(resolve('out', 'source-debug-'));
	const input = join(directory, 'application.uvm');
	writeFileSync(input, binary);
	writeFileSync(`${input}.map.json`, JSON.stringify(sourceMap()));
	writeFileSync(join(directory, 'firmware.json'), JSON.stringify({ packageSha256: packageHash(binary) }));
	const trace = join(directory, 'serial.log');
	writeFileSync(trace, 'console.error: RuntimeError: divide by zero (startup in sum, pc 2)\n');
	assert.match(await debugFirmware([directory, '--trace', trace]), /sum \[function 0, pc 2\]/);
	assert.match(await debugFirmware([directory, '--function', '0', '--pc', '2']), /file.ts:2:2/);
	assert.equal((await readSourceMap(input, binary)).functions[0].name, 'sum');
	writeFileSync(input, 'changed');
	await assert.rejects(debugFirmware([directory, '--function', '0', '--pc', '2']), /do not match/);
});

test('a real runtime failure maps its reported function and PC to the failing TS expression', async () => {
	mkdirSync('out', { recursive: true });
	const directory = mkdtempSync(resolve('out', 'failure-source-'));
	const fileName = join(directory, 'failure.ts');
	const source = 'function divide(value:u32):u32 {\n  return u32(7) / value;\n}\nconsole.log(divide(u32(0)));\n';
	const artifact = compileSourceArtifact(source, { fileName, target: 'desktop' });
	writeFileSync(fileName, source);
	const input = join(directory, 'failure.uvm'); writeFileSync(input, artifact.binary);
	const runtime = resolve('target', 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	const run = spawnSync(runtime, [input], { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
	assert.equal(run.error, undefined, run.error?.message);
	const reply = decodeOutput(run.stdout)[0];
	assert.equal(reply.faulted, true);
	assert.match(reply.failure.message, /zero/);
	const location = sourceLocation(artifact.sourceMap, reply.failure.function, reply.failure.pc);
	assert.equal(location.path, fileName);
	assert.equal(location.line, 2);
});

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
test('LLVM accepts TS source locations including native inline kernels', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
}, () => {
	assert.ok(clang, missing);
	mkdirSync('out', { recursive: true });
	const directory = mkdtempSync(resolve('out', 'source-dwarf-'));
	const ir = annotateLlvm(`define internal i32 @uvm_aot_scalar_kernel_0(i32 %arg0) alwaysinline {
entry:
  %value = add i32 %arg0, 1
  ret i32 %value
}
define i32 @uvm_aot_fn_0(ptr %ctx) {
entry:
  switch i32 0, label %pc_2 [
    i32 1, label %pc_2
  ]
pc_2:
  %value = call i32 @uvm_aot_scalar_kernel_0(i32 41)
  br label %pc_3
pc_3:
  %unmapped = call i32 @uvm_aot_scalar_kernel_0(i32 %value)
  ret i32 %unmapped
}
`, sourceMap());
	assert.match(ir, /DILocation\(line: 2, column: 2/);
	const input = join(directory, 'application.ll'), object = join(directory, 'application.o');
	writeFileSync(input, ir);
	const result = spawnSync(clang, ['--target=x86_64-unknown-linux-gnu', '-Wno-override-module', '-x', 'ir', '-O2', '-c', input, '-o', object], { encoding: 'utf8', windowsHide: true });
	assert.equal(result.status, 0, result.stderr);
	assert.doesNotMatch(result.stderr, /invalid debug|ignoring invalid|warning:/i);
});
