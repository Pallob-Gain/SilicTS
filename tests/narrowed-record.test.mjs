// SilicTS narrowed-record lowering regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compileSource, compileFile } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

test('checked JSON domain fields lower through ordinary record access', () => {
	const source = `
		function read(text: string): f64 {
			const value = JSON.parse(text);
			if (typeof value !== 'object' || value === null || !('id' in value) || typeof value.id !== 'number')
				return -1;
			const result = value.id;
			return result;
		}
		for (const text of ['{"id":7}', '{"id":"bad"}', '{}', 'null', '[]', '3'])
			console.log(read(text));
		const record: Record<'value', f64> = { value: 2 };
		record.value = 4;
		console.log(record.value);
		interface Left { left: f64 }
		interface Right { right: f64 }
		function sum(value: Left & Right) { return value.left + value.right; }
		console.log(sum({ left: 3, right: 5 }));
		// Genuine native carriers must retain their native lowering.
		const bytes = new Uint8Array([9, 10]);
		console.log(bytes[0], bytes.length);
		console.log(Number(u8(5)));
	`;
	mkdirSync(resolve('out'), { recursive: true });
	const directory = mkdtempSync(resolve('out', 'narrowed-record-'));
	const binary = join(directory, 'app.uvm');
	writeFileSync(binary, compileSource(source, { fileName: join(directory, 'main.ts') }));
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	const result = spawnSync(runtime, [binary],
		{ input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr);
	const replies = decodeOutput(result.stdout);
	assert.ok(replies.every(reply => !reply.faulted), JSON.stringify(replies));
	assert.deepEqual(replies.flatMap(reply => reply.logs ?? []), ['7', '-1', '-1', '-1', '-1', '-1', '4', '8', '9 2', '5']);
});

test('benchmark compiles with its parsed numeric result checked outside the timed loop', () => {
	assert.ok(compileFile(resolve('examples/benchmark/src/main.ts'), { target: 'ES3C28P' }).length > 0);
});
