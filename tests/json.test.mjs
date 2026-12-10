// SilicTS recoverable JSON interpreter tests. Project license not selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { jsonCases } from './json-fixtures.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'json-test-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });
for (const fixture of jsonCases) test(fixture.name, () => {
	const binary = compileSource(fixture.source, { fileName: join(temporary, 'main.ts'), target: 'desktop' });
	const file = join(temporary, `${sequence++}.uvm`); writeFileSync(file, binary);
	// Debug builds and concurrent LLVM jobs are slower than deployed native code.
	// The explicit instruction budget still terminates accidental infinite loops.
	const result = spawnSync(runtime, [file, '--budget', '8000000'], { cwd: root, input: 'reset\nquit\n', encoding: 'latin1', timeout: 60000, windowsHide: true });
	assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
	const replies = decodeOutput(result.stdout);
	assert.ok(replies.every(reply => !reply.faulted), result.stdout);
	assert.deepEqual(replies[0].logs, fixture.logs);
	assert.deepEqual(replies[1].logs, fixture.logs);
});
