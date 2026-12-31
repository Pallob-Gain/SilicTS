// SilicTS NG3 instruction parity on the three benchmark suites. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { accountingSource, accountingCounts, analyzeCounts } from '../tools/board-kit-counts.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

function run(file, args, suite) {
	const result = spawnSync(file, args, { input: '', windowsHide: true, timeout: 30000 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr.toString());
	if (suite) {
		const capture = Buffer.concat([result.stdout, Buffer.from('console.info: test-counts done\r\n')]);
		assert.deepEqual(analyzeCounts(capture, suite), accountingCounts[suite]);
		assert.throws(() => analyzeCounts(result.stdout, suite), /mismatch/);
	}
	// Every snapshot starts a fresh counter, including the async continuation.
	return decodeOutput(result.stdout).map(({ faulted, failure, logs, metrics }) => {
		assert.equal(faulted, false, JSON.stringify(failure));
		assert.ok(metrics.instructions > 0);
		return { logs, instructions: metrics.instructions };
	});
}

for (const [suite, reports] of Object.entries({ main: 26, extended: 35, async: 3 })) {
	test('fixed AOT matches interpreter instruction counts for ' + suite, { timeout: 600000 }, async t => {
		let clang;
		try { clang = findClang(); } catch (error) {
			if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
			return t.skip('LLVM is unavailable');
		}
		await mkdir(resolve('out'), { recursive: true });
		const dir = await mkdtemp(resolve('out', 'ng3-counts-'));
		t.after(() => rm(dir, { recursive: true, force: true }));
		const fileName = resolve('examples/benchmark/src', suite + '.ts');
		const source = accountingSource(suite, await readFile(fileName, 'utf8'));
		const input = join(dir, suite + '.uvm');
		await writeFile(input, compileSource(source, { fileName, target: 'ES3C28P' }));
		const app = await buildAot({ input, clang, fixedShape: true },
			{ quiet: true, build: process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
		const expected = run(app.runtime, [input], suite);
		assert.deepEqual(expected.map(frame => frame.instructions), accountingCounts[suite]);
		const labels = expected.flatMap(frame => frame.logs);
		assert.equal(labels.length, reports);
		assert.equal(new Set(labels).size, reports);
		assert.equal(labels.at(-1), 'BENCH 1 ' + (suite === 'async' ? 'async-steady-us' : 'round-ms'));
		assert.deepEqual(run(app.output, []), expected);
	});
}
