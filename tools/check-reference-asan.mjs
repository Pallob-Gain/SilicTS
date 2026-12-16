// SilicTS AddressSanitizer check for generated field accesses. Project license not selected.
// Opt-in Windows x64 check. Only generated LLVM is instrumented. Leave the Rust runtime unchanged.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { borrowedSource, borrowedLogs } from '../tests/fixtures/borrowed-loads.mjs';
import { cargoNativeLinkArgs, findClang } from './aot.mjs';
import { decodeOutput } from './protocol.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target');
const release = join(target, 'release');
const rustc = process.env.RUSTC ?? 'rustc';
const triple = 'x86_64-pc-windows-msvc';
const exec = (command, args, options = {}) => execFileSync(command, args, {
	cwd: root, windowsHide: true, timeout: 120000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...options
});
if (!exec(rustc, ['-vV']).split(/\r?\n/).includes('host: ' + triple)) {
	throw new Error('This AddressSanitizer host link requires Windows x64 with MSVC');
}

const clang = findClang();
const lib = join(exec(clang, ['-print-resource-dir']).trim(), 'lib', 'windows');
const messages = exec('cargo', ['build', '--release', '-p', 'uvm-runtime', '-p', 'uvm-aot', '--message-format=json'], {
	timeout: 600000, env: { ...process.env, CARGO_PROFILE_RELEASE_LTO: 'off' }
});
const nativeArgs = await cargoNativeLinkArgs(target, { messages });
const out = join(root, 'out');
mkdirSync(out, { recursive: true });
const tmp = mkdtempSync(join(out, 'borrowed-asan-'));
try {
	const run = (command, args, options) => exec(command, args, { cwd: tmp, ...options });
	const mixed = readFileSync(join(root, 'tests/fixtures/escaping-record/main.ts'), 'utf8');
	const mixedLogs = [
		'finally a0=3', 'get scaled a0', 'a0 a0=3 6 true none',
		'finally a1=5+1', 'get scaled a1', 'a1 a1=7+1 14 true over a1',
		'finally a2=5', 'get scaled a2', 'b2 a2=5 10 false none',
		'finally a3=7+1', 'get scaled a3', 'b3 a3=9+1 18 false over a3',
		'5 42', '208',
	];
	for (const [source, expected] of [[borrowedSource, borrowedLogs], [mixed, mixedLogs]]) {
		writeFileSync(join(tmp, 'check.uvm'), compileSource(source, { fileName: 'check.ts', packageVersion: 38 }));
		run(join(release, 'uvm-aot.exe'), ['check.uvm', '--emit-llvm', 'check.ll', '--emit-host', 'check.rs',
			'--target-triple', triple, '--fixed-shape']);

		// Clang expects the frontend to mark functions eligible for instrumentation.
		const ir = readFileSync(join(tmp, 'check.ll'), 'utf8');
		writeFileSync(join(tmp, 'check.ll'), ir.replace(/^(define [^\n]+?\))([^\n]*\{)$/gm, '$1 sanitize_address$2'));
		run(clang, ['-x', 'ir', '-O1', '-fsanitize=address', '-S', '-emit-llvm', 'check.ll', '-o', 'checked.ll']);
		const checked = readFileSync(join(tmp, 'checked.ll'), 'utf8');
		const bodies = checked.split(/^define /m).filter(body => /%joined_address = (?:tail )?call ptr @uvm_aot_try_scalar_field/.test(body));
		if (source === borrowedSource) assert.equal(bodies.length, 5, 'expected five native field loads');
		for (const body of source === borrowedSource ? bodies : []) {
			const load = body.indexOf('%joined_bits = load');
			assert.ok(load > 0);
			assert.match(body.slice(body.indexOf('%joined_address ='), load), /call void @__asan_report_load/);
		}
		run(clang, ['-x', 'ir', '-O0', '-c', 'checked.ll', '-o', 'check.obj']);
		const link = ['check.obj', join(lib, 'clang_rt.asan_dynamic-x86_64.lib'),
			'/WHOLEARCHIVE:' + join(lib, 'clang_rt.asan_dynamic_runtime_thunk-x86_64.lib')];
		run(rustc, ['--edition=2021', '--crate-name', 'uvm_aot_application', 'check.rs', '--extern',
			'uvm_runtime=' + join(release, 'libuvm_runtime.rlib'), '-L', 'dependency=' + join(release, 'deps'),
			...nativeArgs, '-C', 'lto=off', '-C', 'opt-level=2', ...link.flatMap(arg => ['-C', 'link-arg=' + arg]), '-o', 'check.exe']);

		// Keep each reset batch below the simulator command queue limit.
		for (let i = 0; i < 2; i++) {
			const output = run(join(tmp, 'check.exe'), [], {
				input: 'reset\n'.repeat(10) + 'quit\n', encoding: 'latin1',
				env: { ...process.env, PATH: lib + ';' + process.env.PATH }
			});
			const frames = decodeOutput(output);
			assert.equal(frames.length, 11);
			for (const frame of frames) {
				assert.ok(!frame.faulted);
				assert.deepEqual(frame.logs, expected);
			}
		}
	}
	console.log('Generated field loads and escaping records passed AddressSanitizer across 22 starts each.');
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
