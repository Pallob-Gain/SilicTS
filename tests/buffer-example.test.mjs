// uVM executable buffer example conformance. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { compileFile } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

test('complete buffer example produces the same results as Node', () => {
	const sourcePath = join(root, 'examples/buffer/src/main.ts');
	const source = readFileSync(sourcePath, 'utf8').replace(/from ['"]@(?:silicts|uvm)\/buffer['"]/, "from 'node:buffer'");
	// Node's typed arrays provide an independent wrapping conversion.
	const prelude = `
		const u8 = value => Uint8Array.of(value)[0];
		const wrapped = Type => ({wrap: value => Type.of(value)[0]});
		const i8 = wrapped(Int8Array), i16 = wrapped(Int16Array);
		const u16 = wrapped(Uint16Array), u32 = wrapped(Uint32Array);
	`;
	const reference = ts.transpileModule(prelude + source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
	const node = spawnSync(process.execPath, ['--input-type=module'], { input: reference, encoding: 'utf8', windowsHide: true, timeout: 10000 });
	assert.equal(node.error, undefined, node.error?.message);
	assert.equal(node.status, 0, node.stderr);
	const expected = node.stdout.trim().split(/\r?\n/);
	assert.equal(expected.at(-1), 'Buffer example complete');
	mkdirSync(output, { recursive: true });
	const directory = mkdtempSync(join(output, 'buffer-example-'));
	try {
		const file = join(directory, 'buffer.uvm');
		writeFileSync(file, compileFile(sourcePath, { target: 'uvm-esp32s3-reference' }));
		const result = spawnSync(runtime, [file], { cwd: root, input: '', encoding: 'latin1', windowsHide: true, timeout: 10000 });
		assert.equal(result.error, undefined, result.error?.message);
		assert.equal(result.status, 0, result.stderr);
		const snapshots = decodeOutput(result.stdout);
		assert.ok(snapshots.every(snapshot => snapshot.faulted === false), result.stdout);
		assert.deepEqual(snapshots.flatMap(snapshot => snapshot.logs), expected);
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		rmSync(directory, { recursive: true, force: true });
	}
});
