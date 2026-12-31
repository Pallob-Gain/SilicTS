// SilicTS benchmark reference checks. Project license not selected.
// The ports verify their own results. These runs prove the case lists and
// checks on the host. They say nothing about board timing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { findClang } from '../tools/aot.mjs';
import { analyzeControl, controlJob } from '../tools/board-kit-controls.mjs';
import { readReference, referenceControls, referenceSuite, referenceSuites, referenceVariantNames } from '../tools/board-kit-references.mjs';

const directory = mkdtempSync(join(tmpdir(), 'silicts-floors-'));
test.after(() => rmSync(directory, { recursive: true, force: true }));
const floors = resolve('examples/benchmark/floors');
let clang;
try { clang = findClang(); } catch (error) {
	if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
}
const options = { skip: !clang && 'LLVM 20 is not installed', concurrency: 2 };

function build(name, variant, defines = []) {
	const { source, defines: selected, cxx } = referenceSuite(name, variant);
	const output = join(directory, name + '-' + variant + defines.length + '.exe');
	const cpp = source === '.cpp';
	const result = spawnSync(clang, [...cpp ? ['--driver-mode=g++'] : [], '-std=' + (cpp ? cxx : 'c11'),
		'-O2', '-fwrapv', '-ffp-contract=off', '-Wall', '-Wextra', '-Werror',
		...['TARGET_MICROS=50', ...selected, ...defines].map(define => '-D' + define),
		join(floors, name + source), '-o', output], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
	assert.equal(result.status, 0, result.stderr);
	return output;
}

for (const name of Object.keys(referenceSuites)) for (const variant of referenceVariantNames(name))
	test(name + ' ' + variant + ' reference verifies 27 rounds of the exact case list', options, () => {
		const result = spawnSync(build(name, variant), { windowsHide: true, timeout: 30000 });
		assert.equal(result.status, 0, String(result.stdout).slice(-200));
		const run = readReference(result.stdout, name, variant, { desktop: true });
		const { cases, forced = [], roundTime } = referenceSuites[name];
		assert.deepEqual(Object.keys(run.cases), [...cases, ...forced, ...roundTime ? ['round-ms'] : []]);
		// A desktop log must never fill a cycle column.
		assert.throws(() => readReference(result.stdout, name, variant), /instead of CYC 1/);
	});

for (const name of Object.keys(referenceControls)) for (const variant of referenceVariantNames(name))
	test(name + ' ' + variant + ' control reference matches the results of the board kit', options, () => {
		const result = spawnSync(build(name, variant), { windowsHide: true, timeout: 30000 });
		assert.equal(result.status, 0, String(result.stdout).slice(-200));
		assert.deepEqual(Object.keys(analyzeControl(result.stdout, name).cases), controlJob(name).capture.cases);
		assert.deepEqual(String(result.stdout).match(/^REFERENCE .*$/gm).map(line => line.trim()), ['REFERENCE ' + name + ' ' + variant]);
	});

test('reference case lists match the pinned SilicTS sources', () => {
	const sources = Object.fromEntries(Object.keys(referenceSuites)
		.map(name => [name, readFileSync(resolve('examples/benchmark/src/' + name + '.ts'), 'utf8')]));
	const reported = source => [...source.matchAll(/\breport\('([\w-]+)'( \+ suffix)?/g)].map(match => match[1] + (match[2] ? '*' : ''));
	const unique = list => [...new Set(list)];
	const stem = key => key.replace(/-\d+B?$/, '*');
	for (const [name, { cases, roundTime }] of Object.entries(referenceSuites))
		assert.deepEqual(unique(cases.map(name === 'extended' ? stem : key => key)).sort(),
			reported(sources[name]).filter(key => key !== 'round-ms').sort(), name);
	assert.equal(referenceSuites.main.cases.length, 25);
	assert.equal(referenceSuites.extended.cases.length, 34);
	// The work that SilicTS moves out of a loop has a plain and a forced row.
	assert.deepEqual(referenceSuites.extended.hoisted, ['class-local-read', 'generator-for-of']);
	assert.equal(referenceSuites.main.hoisted.length, 7);
	const notes = readFileSync(join(floors, 'suites.md'), 'utf8');
	for (const [name, { hoisted }] of Object.entries(referenceSuites)) if (hoisted)
		assert.ok(notes.includes('| ' + name + ' | ' + hoisted.map(key => '`' + key + '`').join(', ') + ' |'), name);
	for (const { cases, hoisted = [], forced = [] } of Object.values(referenceSuites)) {
		assert.ok(hoisted.every(key => cases.includes(key)));
		assert.deepEqual(forced.filter(key => key !== 'empty-loop+forced'), hoisted.map(key => key + '+forced'));
	}
	assert.deepEqual([...sources.extended.matchAll(/^\tcollections\((\d+)\)/gm)].map(match => match[1]), ['8', '64', '256']);
	assert.deepEqual([...sources.extended.matchAll(/^\tparseDevice\((\d+)\)/gm)].map(match => 28 + Number(match[1])), [32, 128, 1024]);
});

test('every harness counts one clock read in its cycles, as a SilicTS span does', () => {
	for (const file of ['floor.h', 'vary.h', 'strings.inc', 'dispatch.inc']) {
		const lines = readFileSync(join(floors, file), 'utf8').split(/\r?\n/)
			.filter(line => /= (?:micros|cycles)\(\)/.test(line)).map(line => /(micros|cycles)\(\)/.exec(line)[1]);
		assert.deepEqual(lines, ['micros', 'cycles', 'micros', 'cycles'], file);
	}
});

test('the pcm-level constant is the exact total of the first 64 calls', () => {
	const bytes = 1024, data = Buffer.alloc(bytes + 64);
	for (let i = 0; i < data.length; i += 2) data.writeInt16LE(((i * 977) & 0x7fff) - 16384, i);
	let total = 0;
	for (let i = 0; i < 64; i++) {
		const start = (i & 15) * 2, size = (bytes - (i & 31) * 2) / 2;
		data.writeInt16LE(((i * 40503) & 0xffff) - 32768, start);
		const step = size > 16 ? Math.trunc(size / 16) | 1 : 1;
		const read = [];
		for (let index = 0; index < size; index += step) read.push(data.readInt16LE(start + index * 2));
		const sum = read.reduce((a, b) => a + b, 0);
		total += read.reduce((a, b) => a + Math.abs(b * read.length - sum), 0) / read.length ** 2;
	}
	const source = readFileSync(join(floors, 'main.inc'), 'utf8');
	const constant = Number(/#define LEVEL_SUM ([\d.]+)/.exec(source)[1]);
	assert.ok(Math.abs(constant - total) < 1e-6, constant + ' ' + total);
});

test('a reference aborts when a result differs', options, () => {
	const result = spawnSync(build('main', 'c', ['LEVEL_SUM=1.0']), { encoding: 'utf8', windowsHide: true, timeout: 30000 });
	assert.notEqual(result.status, 0);
	assert.match(result.stdout, /Reference result differs in pcm-level/);
});
