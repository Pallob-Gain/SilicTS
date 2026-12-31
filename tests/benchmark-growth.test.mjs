// SilicTS Map growth controls. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileFile } from '../compiler/index.mjs';
import { analyzeControl, controlJob } from '../tools/board-kit-controls.mjs';
import { validateSource } from '../tools/board-kit-images.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { root, runtime } from './thread-fixtures.mjs';

const source = name => readFileSync(join(root, 'examples/benchmark/src', name), 'utf8');

/** Two rounds with small tables. The debug runtime checks every total at each step. */
function run(t, name, edit = text => text) {
	const directory = mkdtempSync(join(tmpdir(), 'silicts-growth-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const text = edit(source(name)).replace('round < 27', 'round < 2').replace('size <= 4096', 'size <= 256');
	assert.match(text, /round < 2\b/);
	assert.match(text, /size <= 256/);
	writeFileSync(join(directory, name), text);
	writeFileSync(join(directory, 'growth-cases.ts'), source('growth-cases.ts'));
	const binary = join(directory, 'growth.uvm');
	writeFileSync(binary, compileFile(join(directory, name), { target: 'ES3C28P' }));
	const result = spawnSync(runtime, [binary], { input: '', encoding: 'latin1', windowsHide: true, timeout: 120000 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	return frames.flatMap(frame => frame.logs);
}

/** A capture with every case and round, from the analysis' own expectations. */
function capture(entry, check) {
	const lines = [];
	for (let round = 1; round <= 27; round++) {
		for (const name of controlJob(entry).capture.cases) {
			lines.push(`BENCH ${round} ${name} ${round}`, `CHECK ${round} ${name} ${check(name)}`);
		}
		lines.push('ROUNDEND ' + round);
	}
	return lines.map(line => 'console.log: ' + line).join('\r\n');
}

const checks = {
	growth: name => Number(name.split('-').at(-1)) - (name.includes('-refill-') ? 1 : 0),
	'growth-memory': name => Number(name.split('-')[1]),
};

test('growth controls print each expected case once per round in the analysed order', t => {
	const probe = `const heapProbeStart = () => {}, heapProbeStop = () => {};
function heapProbePeak(external: boolean): u32 { return external ? u32(7) : u32(5); }
function heapProbeHeld(external: boolean): u32 { return external ? u32(3) : u32(2); }
function heapProbeLargest(external: boolean): u32 { return external ? u32(1) : u32(9); }`;
	for (const [entry, edit] of [
		['growth'],
		['growth-memory', text => text.replace(/^import \{ heapProbe.*$/m, probe)],
	]) {
		const logs = run(t, entry + '.ts', edit);
		const cases = controlJob(entry).capture.cases.filter(name => !/1024|4096/.test(name));
		const expected = [1, 2].flatMap(round => [
			...cases.map(name => `CHECK ${round} ${name} ${checks[entry](name)}`), 'ROUNDEND ' + round,
		]);
		assert.deepEqual(logs.filter(line => !line.startsWith('BENCH ')), expected);
		assert.deepEqual(logs.filter(line => line.startsWith('BENCH ')).map(line => line.split(' ').slice(0, 3).join(' ')),
			[1, 2].flatMap(round => cases.map(name => `BENCH ${round} ${name}`)));
	}
});

test('growth captures need every case and total', () => {
	for (const entry of ['growth', 'growth-memory']) {
		validateSource('examples/benchmark/src/' + entry + '.ts');
		const text = capture(entry, checks[entry]);
		assert.deepEqual(analyzeControl(text, entry).rounds, [2, 26]);
		assert.throws(() => analyzeControl(text.replace('CHECK 26 ', 'CHECK 27 '), entry), /Inconsistent/);
		assert.throws(() => analyzeControl(text.replace('ROUNDEND 27', ''), entry), /Inconsistent/);
	}
	assert.equal(controlJob('growth').capture.cases.length, 24);
	assert.equal(controlJob('growth-memory').capture.cases.length, 60);
});
