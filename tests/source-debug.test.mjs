// SilicTS source map and native DWARF checks. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { packageHash, validateSourceMap, sourceLocation, annotateLlvm, firmwareDebugMap, restoreFirmwareSources, readSourceMap } from '../tools/aot-debug.mjs';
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

test('firmware DWARF is independent of the app folder and resolves duplicate source names', () => {
	const a = sourceMap();
	a.files.push({ ...a.files[0], path: resolve('out', 'nested', 'quoted "file.ts') });
	const b = { ...a, files: a.files.map(f => ({ ...f, path: f.path.replace('out', 'different-root') })) };
	const stable = firmwareDebugMap(a);
	assert.deepEqual(stable, firmwareDebugMap(b));
	assert.notEqual(stable.files[0].path, stable.files[1].path);
	for (const [i, file] of stable.files.entries()) {
		assert.equal(restoreFirmwareSources(file.path + ':8', a), a.files[i].path + ':8');
		assert.equal(restoreFirmwareSources(file.path.replaceAll('/', '\\') + ':8', b), b.files[i].path + ':8');
	}
	assert.equal(restoreFirmwareSources('silicts-ts/9/main.ts:3', a), 'silicts-ts/9/main.ts:3');
});

test('source locations preserve native alias scopes and branch weights without reusing their IDs', () => {
	const native = [
		'!0 = distinct !{!0, !"silicts-position"}',
		'!1 = distinct !{!1, !0, !"position"}',
		'!2 = !{!1}',
		'!3 = !{!"branch_weights", i32 2000, i32 1}',
	].join('\n');
	const input = [
		native,
		'define i32 @uvm_aot_fn_0(ptr %position_pc, i1 %ok) {',
		'pc_2:',
		'  store i32 2, ptr %position_pc, !alias.scope !2',
		'  br i1 %ok, label %done, label %fail, !prof !3',
		'done:',
		'  ret i32 0',
		'fail:',
		'  ret i32 2',
		'}',
	].join('\n');
	const ir = annotateLlvm(input, sourceMap());
	assert.ok(ir.startsWith(native));
	assert.match(ir, /!alias\.scope !2, !dbg !\d+/);
	assert.match(ir, /!prof !3, !dbg !\d+/);
	const ids = [...ir.matchAll(/^!(\d+) =/gm)].map(m => m[1]);
	assert.equal(ids.length, new Set(ids).size);
	assert.throws(() => annotateLlvm(ir, sourceMap()), /already contains debug metadata/);
	assert.throws(() => annotateLlvm(input + '\n!0 = !{}', sourceMap()), /Unexpected compiler metadata/);
});

test('profiling is an explicit firmware build option', () => {
	assert.equal(parseFirmware(['out/app.uvm']).profile, undefined);
	assert.equal(parseFirmware(['out/app.uvm', '--profile']).profile, true);
	assert.throws(() => parseFirmware(['out/app.uvm', '--profile', '--profile']), /Repeated/);
});

test('compact typed panic sites are opt-in and exclusive to fixed firmware', () => {
	const parse = (...args) => parseFirmware(['out/app.uvm', ...args]);
	assert.equal(parse().panicSites, 'device');
	assert.equal(parse('--panic-sites', 'host').panicSites, 'host');
	assert.equal(parse('--mode', 'vm', '--panic-sites', 'device').panicSites, 'device');
	assert.throws(() => parse('--panic-sites', 'host', '--mode', 'vm'), /requires --mode aot/);
	assert.throws(() => parse('--panic-sites', 'off'), /--panic-sites/);
	assert.throws(() => parse('--panic-sites'), /Missing/);
	assert.throws(() => parse('--panic-sites', 'host', '--panic-sites', 'device'), /Repeated/);
});

test('host panic sites expand only marked fatal diagnostics at their exact PC', async t => {
	mkdirSync('out', { recursive: true });
	const directory = mkdtempSync(resolve('out', 'panic-debug-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const trace = join(directory, 'trace.log');
	const file = join(directory, 'firmware.json');
	const input = join(directory, 'application.uvm');
	const debug = () => debugFirmware([directory, '--trace', trace]);
	writeFileSync(input, binary);
	writeFileSync(file, JSON.stringify({ packageSha256: packageHash(binary), debug: { panicSites: 'host-v1' } }));
	writeFileSync(trace, 'console.error: RuntimeError: P1 (startup in sum, pc 2)\n');
	assert.match(await debug(), /panic: unwrap of null or undefined\s+sum, pc 2 \(no source map\)/);
	writeFileSync(input + '.map.json', JSON.stringify(sourceMap()));
	const messages = [
		['P1', 'unwrap of null or undefined'],
		['P2', 'reached unreachable code'],
		['P3', 'missing required key'],
		['P4', 'typed violation'],
		['P5 18446744073709551615 2', 'index 18446744073709551615 outside sequence of length 2'],
		['P5 -0.0 0', 'index -0.0 outside sequence of length 0'],
		['P5 1.5e-8 1', 'index 1.5e-8 outside sequence of length 1'],
		['P6 -inf 5', 'invalid array length -inf for length 5'],
		['P6 NaN 2', 'invalid array length NaN for length 2'],
	];
	writeFileSync(trace, messages.map(([id]) => 'console.error: RuntimeError: ' + id + ' (async in sum, pc 2)').join('\r\n'));
	const decoded = await debug();
	for (const [, message] of messages) assert.ok(decoded.includes('panic: ' + message));
	assert.equal(decoded.match(/sum \[function 0, pc 2\]\n.*file.ts:2:2/g)?.length, messages.length);
	const source = readFileSync(new URL('../runtime/src/typed/panic.rs', import.meta.url), 'utf8');
	const traps = [...source.matchAll(/diagnostic!\("C(\d+)", "([^"]+)"\)/g)];
	assert.deepEqual(traps.map(t => Number(t[1])), Array.from({ length: 51 }, (_, i) => i + 1));
	for (const [, id, message] of traps) {
		writeFileSync(trace, 'console.error: RuntimeError: C' + id + ' (startup in sum, pc 2)');
		const expanded = await debug();
		assert.ok(expanded.includes(message), expanded);
		assert.match(expanded, /sum \[function 0, pc 2\]\n.*file.ts:2:2/);
	}
	for (const code of ['C1', 'P2']) {
		writeFileSync(trace, 'console.error: RuntimeError: ' + code + ' (startup in sum, pc 2) ordinary log');
		assert.doesNotMatch(await debug(), /checkpoint|panic:/);
	}
	for (const prefix of ['Error: C1', 'RuntimeError: C1 2', 'RuntimeError: C01', 'RuntimeError: C52', 'RuntimeError: C111']) {
		writeFileSync(trace, 'console.error: ' + prefix + ' (startup in sum, pc 2)');
		assert.doesNotMatch(await debug(), /checkpoint|native|instruction pointer|invalid register|argument count/);
	}
	writeFileSync(trace, 'console.error: RuntimeError: P2 (startup in sum, pc 1)');
	assert.match(await debug(), /unreachable code\s+sum, pc 1: compiler-generated/);
	for (const prefix of ['Error: P1', 'ThrownValue: P2', 'RuntimeError: P5 not-a-number 1', 'RuntimeError: P7']) {
		writeFileSync(trace, 'console.error: ' + prefix + ' (startup in sum, pc 2)');
		assert.doesNotMatch(await debug(), /panic:/);
	}
	writeFileSync(file, JSON.stringify({ packageSha256: packageHash(binary) }));
	writeFileSync(trace, 'console.error: RuntimeError: C4 (startup in sum, pc 2)');
	assert.doesNotMatch(await debug(), /invalid native reference projection/);
	writeFileSync(trace, 'console.error: RuntimeError: P3 (startup in sum, pc 2)');
	assert.doesNotMatch(await debug(), /panic:/);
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

test('remapped Rust panic locations resolve to local repository paths', async t => {
	mkdirSync('out', { recursive: true });
	const directory = mkdtempSync(resolve('out', 'path-debug-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(join(directory, 'application.uvm'), binary);
	const prefixes = [['silicts', 'repository'], ['cargo-home', 'cargo-home'], ['cargo', 'cargo-registry'], ['rust', 'rust-src']];
	const manifest = { packageSha256: packageHash(binary), debug: { pathPrefixes: { version: 1, prefixes: prefixes.map(([virtual, kind]) => ({ virtual, kind })) } } };
	writeFileSync(join(directory, 'firmware.json'), JSON.stringify(manifest));
	const trace = join(directory, 'serial.log');
	writeFileSync(trace, "thread 'main' panicked at silicts\\runtime\\src\\lib.rs:12:5:\n");
	const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
	assert.equal(await debugFirmware([directory, '--trace', trace]), `Rust panic at ${root}\\runtime\\src\\lib.rs:12:5:`);
	// Firmware without the record keeps the reported text.
	delete manifest.debug;
	writeFileSync(join(directory, 'firmware.json'), JSON.stringify(manifest));
	assert.equal(await debugFirmware([directory, '--trace', trace]), 'Rust panic at silicts\\runtime\\src\\lib.rs:12:5:');
});

test('a real runtime failure maps its reported function and PC to the failing TS expression', async () => {
	mkdirSync('out', { recursive: true });
	const directory = mkdtempSync(resolve('out', 'failure-source-'));
	const fileName = join(directory, 'failure.ts');
	const source = 'function divide(value:u32):u32 {\n  return u32(7) / value;\n}\nconsole.log(divide(u32(0)));\n';
	const artifact = compileSourceArtifact(source, { fileName, target: 'desktop' });
	writeFileSync(fileName, source);
	const input = join(directory, 'failure.uvm'); writeFileSync(input, artifact.binary);
	const runtime = resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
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
