// SilicTS partial-write deadlines. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

// Run the ordinary SDK adapter against a deterministic short-writing native
// boundary. Real TCP/verified TLS peers are covered by network-client.test.mjs;
// OS socket buffers cannot deterministically force one-byte partial writes.
async function socket(kind) {
	const source = await readFile(new URL(`../sdk/${kind}/index.ts`, import.meta.url), 'utf8');
	const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
	let now = 0;
	const calls = [], exports = {};
	const native = { async [`${kind}Write`](handle, bytes, timeout) { calls.push({ handle, bytes: Buffer.from(bytes), timeout }); now += 4000; return 1; } };
	const require = name => {
		if (name === '../net/native') return native;
		if (name === '../system/index') return { timer: { getMicroseconds: () => now } };
		throw new Error(`Unexpected SDK dependency ${name}`);
	};
	new Function('require', 'exports', js)(require, exports);
	return { value: new exports.Socket(1), calls };
}

for (const kind of ['tcp', 'tls']) {
	test(`${kind.toUpperCase()} partial writes share one deadline while zero retains indefinite behavior`, async () => {
		const bounded = await socket(kind);
		await assert.rejects(bounded.value.write(Buffer.from([1, 2, 3, 4, 5]), 10), /deadline exceeded/);
		assert.deepEqual(bounded.calls.map(call => call.timeout), [10, 6, 2]);
		assert.deepEqual(bounded.calls.map(call => [...call.bytes]), [[1, 2, 3, 4, 5], [2, 3, 4, 5], [3, 4, 5]]);
		const unlimited = await socket(kind);
		await unlimited.value.write(Buffer.from([1, 2, 3, 4, 5]), 0);
		assert.deepEqual(unlimited.calls.map(call => call.timeout), [0, 0, 0, 0, 0]);
		const invalid = await socket(kind);
		for (const timeout of [-1, 0.5, 60001, NaN, Infinity]) await assert.rejects(invalid.value.write(Buffer.from([1]), timeout), /timeout must be/);
		assert.equal(invalid.calls.length, 0);
	});
}
