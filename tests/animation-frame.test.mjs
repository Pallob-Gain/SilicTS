// SilicTS UVM35 animation frames: request order, one batch per frame,
// cancellation, microtasks, older-package rejection and LLVM AOT parity.
// Project license not selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(import.meta.dirname, '..');
const output = join(root, 'out');
const target = process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target');
const runtime = join(target, 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

const source = `let frames = 0;
let last: f64 = -1;
function step(time: f64): void {
	frames++;
	console.log('step ' + frames + ' ' + (time >= last ? 'later' : 'earlier'));
	last = time;
	// Requested during a frame: runs in the next one.
	if (frames < 3) requestAnimationFrame(step);
}
requestAnimationFrame(step);
requestAnimationFrame(() => {
	console.log('second');
	Promise.resolve().then(() => console.log('microtask'));
});
const cancelled = requestAnimationFrame(() => console.log('cancelled'));
cancelAnimationFrame(cancelled);
console.log('started');
`;
// Startup, then four display frames; the last has nothing to run.
const expected = [['started'], ['step 1 later', 'second', 'microtask'], ['step 2 later'], ['step 3 later'], []];

function logs(executable, input) {
	const result = spawnSync(executable, input, { cwd: root, windowsHide: true, encoding: 'latin1',
		input: 'frame\nframe\nframe\nframe\nquit\n', timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.status, 0, result.stderr);
	const snapshots = decodeOutput(result.stdout);
	for (const snapshot of snapshots) assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
	return snapshots.map(snapshot => snapshot.logs);
}

function workspace(body) {
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'animation-frame-'));
	try {
		const binary = compileSource(source, { fileName: join(directory, 'main.ts'), target: 'desktop' });
		const input = join(directory, 'app.uvm');
		writeFileSync(input, binary);
		return body(directory, input, binary);
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		rmSync(directory, { recursive: true, force: true });
	}
}

test('animation frames run in request order, one batch per frame', () => {
	workspace((directory, input, binary) => {
		assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
		assert.deepEqual(logs(runtime, [input]), expected);
	});
});

test('UVM34 packages cannot request animation frames', () => {
	workspace((directory, input, binary) => {
		const older = Buffer.from(binary);
		older.write('UVMY');
		older.writeUInt16LE(34, 4);
		older.writeUInt16LE(34, 6);
		older.writeUInt32LE(crc32(older.subarray(16)), 12);
		const file = join(directory, 'older.uvm');
		writeFileSync(file, older);
		const result = spawnSync(runtime, [file, '--inspect'], { cwd: root, windowsHide: true, encoding: 'latin1', timeout: 15000 });
		assert.notEqual(result.status, 0, result.stdout);
		assert.match(result.stderr, /invalid|instruction/i);
	});
});

test('LLVM AOT runs the same animation frames', { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 300000 }, async () => {
	assert.ok(!missing, missing);
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'animation-frame-aot-'));
	try {
		const input = join(directory, 'app.uvm');
		writeFileSync(input, compileSource(source, { fileName: join(directory, 'main.ts'), target: 'desktop' }));
		const app = await buildAot({ input, output: join(directory, `app${process.platform === 'win32' ? '.exe' : '.native'}`), clang }, { quiet: true });
		assert.deepEqual(logs(app.output ?? app, []), expected);
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		rmSync(directory, { recursive: true, force: true });
	}
});
